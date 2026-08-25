import React, { useState, useEffect } from 'react';

/* 렌더링 오류가 나도 화면이 하얗게 죽지 않게 하는 안전망 */
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  render() {
    if (this.state.err) {
      return (
        <div className="wrap">
          <section className="panel warn">
            <strong>⚠ 화면 렌더링 오류</strong>
            <div>{String(this.state.err?.message || this.state.err)}</div>
            <div>결과 데이터에 비정상 항목이 있음. 로그를 캡처해서 개발 세션에 전달해라. 새로고침하면 입력부터 다시 시작된다.</div>
          </section>
        </div>
      );
    }
    return this.props.children;
  }
}

/* 라벨(한 줄 고정) + 선택적 힌트. 예시는 각 입력칸의 placeholder로 표시 */
function Field({ label, hint, children }) {
  return (
    <div className="field">
      <div className="flabel">{label}{hint ? <span className="fex">{hint}</span> : null}</div>
      {children}
    </div>
  );
}

/* ================= 상수 ================= */
const GEN_MODEL = 'gemini-3.6-flash';
const VERIFY_MODELS = ['gemini-3-pro', 'gemini-3.6-flash'];
const deadModels = new Set(); // 이 세션에서 404가 난 모델은 다시 시도하지 않음
const MARKERS = 'ⓐⓑⓒⓓⓔⓕⓖⓗ';
const MIN_RATIO = 0.85;
const MAX_FIX_ROUNDS = 3;

/* ================= 문장 처리 유틸 ================= */
const ABBREV = ['U.S.', 'U.K.', 'a.m.', 'p.m.', 'Mr.', 'Mrs.', 'Ms.', 'Dr.', 'St.', 'etc.', 'e.g.', 'i.e.', 'vs.', 'No.'];

function protectAbbrev(t) {
  let out = t;
  ABBREV.forEach((a) => { out = out.split(a).join(a.split('.').join('¤')); });
  return out;
}
function restoreAbbrev(t) { return t.split('¤').join('.'); }

function splitSentences(text) {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const prot = protectAbbrev(cleaned);
  const parts = prot.match(/[^.!?]+[.!?]+[”"'’]*/g) || [prot];
  return parts.map((s) => restoreAbbrev(s.trim())).filter(Boolean);
}

function wordParts(token) {
  const lead = (token.match(/^[^A-Za-z0-9]+/) || [''])[0];
  const rest = token.slice(lead.length);
  const trail = (rest.match(/[^A-Za-z0-9]+$/) || [''])[0];
  const word = rest.slice(0, rest.length - trail.length);
  return { lead, word, trail };
}

function posOf(b) { return b.type === 'insert' ? b.afterWordIndex + 0.5 : b.wordIndex; }

function sortAndMark(blanks) {
  const sorted = [...blanks].sort((a, b) => posOf(a) - posOf(b));
  sorted.forEach((b, i) => { b.marker = MARKERS[i] || '?'; });
  return sorted;
}

function assembleSentence(sentence, blanks, renderBlank) {
  const tokens = sentence.split(' ');
  const sorted = sortAndMark(blanks);
  const out = [];
  tokens.forEach((tok, i) => {
    sorted.filter((b) => b.type === 'insert' && b.afterWordIndex === i - 1)
      .forEach((b) => out.push(renderBlank(b, '', '')));
    const wb = sorted.find((b) => b.type === 'word' && b.wordIndex === i);
    if (wb) {
      const p = wordParts(tok);
      out.push(renderBlank(wb, p.lead, p.trail));
    } else out.push(tok);
  });
  sorted.filter((b) => b.type === 'insert' && b.afterWordIndex === tokens.length - 1)
    .forEach((b) => out.push(renderBlank(b, '', '')));
  return out.join(' ');
}

function answerDisplay(b) {
  const alt = (b.altAnswers || []).filter(Boolean);
  return alt.length ? `${b.answer}(또는 ${alt.join(', ')})` : b.answer;
}

/* ================= 자동 교정 (API 호출 없음) ================= */
/* word형: 지정 인덱스의 단어가 정답과 다르면, 정답 단어를 가진 토큰을 역탐색해 인덱스를 교정 */
function autoRepair(sentences, items, log) {
  items.forEach((it) => {
    const s = sentences[it.sentenceIndex - 1];
    if (!s) return;
    const tokens = s.split(' ');
    (it.blanks || []).forEach((b) => {
      if (b.type !== 'word') return;
      const ans = String(b.answer || '').trim();
      const cur = tokens[b.wordIndex] !== undefined ? wordParts(tokens[b.wordIndex]).word : null;
      if (cur === ans) return;
      const matches = tokens
        .map((t, i) => ({ i, w: wordParts(t).word }))
        .filter((x) => x.w === ans);
      if (matches.length >= 1) {
        const near = matches.reduce((a, c) => (
          Math.abs(c.i - b.wordIndex) < Math.abs(a.i - b.wordIndex) ? c : a));
        log && log(`자동교정: S${it.sentenceIndex} wordIndex ${b.wordIndex} → ${near.i} ('${ans}')`);
        b.wordIndex = near.i;
      }
    });
    // 같은 토큰에 빈칸이 겹치면 하나만 남김
    const used = new Set();
    it.blanks = (it.blanks || []).filter((b) => {
      const key = b.type === 'word' ? `w${b.wordIndex}` : `i${b.afterWordIndex}`;
      if (used.has(key)) return false;
      used.add(key);
      return true;
    });
  });
  return items;
}

/* ================= 자동 검증 → [{sIdx, msg}] ================= */
function validatePassage(sentences, items, excluded, opts) {
  const v = [];
  const push = (sIdx, msg) => v.push({ sIdx, msg });
  if (!Array.isArray(items)) { push(null, 'items 배열이 없음 — JSON 스키마 위반'); return v; }
  const n = sentences.length;

  const seen = new Set();
  items.forEach((it) => {
    if (seen.has(it.sentenceIndex)) push(it.sentenceIndex, '동일 문장 이중 출제');
    seen.add(it.sentenceIndex);
  });

  const ratio = items.length / n;
  if (ratio < MIN_RATIO) {
    const missing = [];
    for (let i = 1; i <= n; i += 1) if (!seen.has(i)) missing.push(i);
    push(null, `선별률 ${Math.round(ratio * 100)}% < 85%. 미선별 문장: ${missing.map((i) => `S${i}`).join(', ')} — 어법 요소(과거시제·수일치 포함)가 있으면 추가 선별하라`);
  }

  items.forEach((it) => {
    const s = sentences[it.sentenceIndex - 1];
    const si = it.sentenceIndex;
    if (!s) { push(si, '존재하지 않는 문장 번호'); return; }
    if (!it.koreanTranslation || !it.koreanTranslation.trim()) push(si, '한글 해석 누락');
    const bl = it.blanks || [];
    if (bl.length < 1 || bl.length > 4) push(si, `빈칸 ${bl.length}개 (1~4개 위반)`);
    const tokens = s.split(' ');
    bl.forEach((b) => {
      const gp = b.grammarPoint || '';
      const ex = b.explanation || '';
      if (b.type === 'word') {
        const tok = tokens[b.wordIndex];
        if (tok === undefined) { push(si, `wordIndex ${b.wordIndex} 범위 초과`); return; }
        const w = wordParts(tok).word;
        if (w !== String(b.answer || '').trim()) {
          push(si, `문장에 정답 단어 '${b.answer}'가 없음 (wordIndex ${b.wordIndex}='${w}') — 빈칸 위치나 정답을 다시 정하라`);
        }
      } else if (b.type === 'insert') {
        if (!(b.afterWordIndex >= -1 && b.afterWordIndex <= tokens.length - 1)) push(si, `insert afterWordIndex ${b.afterWordIndex} 범위 초과`);
        if (!b.answer || /\s/.test(String(b.answer).trim())) push(si, `insert형 정답은 관계사 한 단어여야 함 ('${b.answer}')`);
      } else {
        push(si, `알 수 없는 blank type '${b.type}'`);
      }
      if (!gp.includes('(')) push(si, `어법명 '${gp}'에 괄호로 공식/뜻 병기 누락`);
      ['역할을 한다', '세트 표현', '숙어 표현', '관용 표현', '*', '후착'].forEach((bad) => {
        if (gp.includes(bad) || ex.includes(bad)) {
          const hint = bad === '후착' ? " ('후치수식'이 올바른 용어)" : '';
          push(si, `금지 표현 '${bad}' 사용${hint}`);
        }
      });
      const paren = gp.match(/\(([^)]*)\)/);
      if (paren && paren[1].includes('세트 구조')) push(si, `어법명 괄호 안에는 뜻/공식을 써라 — '(세트 구조이다)' 금지. 예: in order to V(~하기 위하여)`);
      if (/주체이므로/.test(ex) && /수동/.test(ex)) push(si, `해설 논리 모순: '주체이므로 수동태'는 성립 불가 — 수동태의 근거는 '대상'이다`);
      if (/대상이므로/.test(ex) && /능동|현재분사가 쓰/.test(ex) && !/수동|과거분사/.test(ex)) push(si, `해설 논리 확인: '대상'인데 능동/현재분사 근거로 서술됨`);
      if (/관계/.test(gp)) {
        if (!/불완전|완전/.test(ex)) push(si, '관계사 해설: 완전/불완전 여부 누락');
        if (!/선행사/.test(ex) && !/what/.test(gp)) push(si, '관계사 해설: 선행사 누락');
        if (!/대체|복원|생략/.test(ex)) push(si, '관계사 해설: 대체/복원/생략 정보 누락');
      }
      if (/with/i.test(gp) && /분사/.test(gp)) {
        if (gp.includes('분사구문')) push(si, 'with+명사+분사를 분사구문으로 표기 금지 (부대상황 구문)');
        if (!ex.includes('부대상황')) push(si, "with+명사+분사 해설에 '부대상황' 명시 누락");
      } else if (gp.includes('분사구문')) {
        if (!/(전환|바꾸|바꿔|고치|고쳐)/.test(ex)) push(si, "분사구문 해설에 접속사절 전환문 누락 — '접속사절로 전환하면 `...`이 된다' 문장을 포함하라");
      }
    });
  });

  if (opts.isTextbook && opts.coreList.length) {
    opts.coreList.forEach((cg) => {
      const hit = items.some((it) => (it.blanks || []).some(
        (b) => b.isCore && b.coreLabel === cg && (b.explanation || '').includes('※'),
      ));
      if (!hit) push(null, `핵심 어법 '${cg}' 문항 누락 또는 ※ 트리거 누락 (isCore=true, coreLabel='${cg}', 해설 끝 ※ 트리거 필수)`);
    });
  }
  return v;
}

/* ================= Gemini 호출 ================= */
async function callGemini(apiKey, model, prompt) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 65536, responseMimeType: 'application/json' },
      }),
    },
  );
  if (!res.ok) throw new Error(`${model} HTTP ${res.status}`);
  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  const clean = text.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  return JSON.parse(clean);
}

/* ================= 공통 규칙 블록 ================= */
function rulesBlock(opts) {
  const coreBlock = opts.isTextbook && opts.coreList.length
    ? `\n[핵심 어법 — 각각 최소 1문항 필수]\n${opts.coreList.map((c) => `- ${c}`).join('\n')}\n핵심 어법 빈칸은 isCore=true, coreLabel에 위 문자열을 그대로 넣고, explanation 맨 끝에 "※ ${opts.lessonLabel ? opts.lessonLabel + ' ' : ''}핵심 어법: (한 줄 요약)"을 붙여라.\n`
    : '';
  return `[빈칸 규칙]
- 영어 문장은 절대 다시 쓰지 않는다. "몇 번 문장의 몇 번째 토큰"만 지정한다.
- 빈칸은 문장당 1~4개, 내신 출제 가치가 있는 어법 위치만.
- type "word": wordIndex = 토큰 번호. answer = 그 토큰에서 앞뒤 구두점을 뗀 단어와 대소문자까지 정확히 일치.
- type "insert": 원문에서 생략된 목적격 관계대명사를 끄집어내 빈칸으로 만들 때만 사용. afterWordIndex = 삽입 위치 바로 앞 토큰 번호(문장 맨 앞이면 -1). answer는 복원 관계사, altAnswers에 대체 관계사. 생략된 관계대명사가 있는 문장은 반드시 insert형으로 출제.

[선별 대상 어법]
과별 핵심 문법 / 관계대명사·관계부사·관계대명사 what / 목적격 관계대명사 생략 / 명사절 접속사 that·whether·의문사절 / 간접의문문 / 분사(현재·과거) / 분사구문 / 접속사가 남아있는 분사구문 / with+명사+분사 / 수동태 / 현재완료·현재완료수동·현재완료진행 / 과거완료 / 조동사+수동태 / to부정사 / 동명사 / 4형식·5형식 / 사역·지각동사 / 병렬구조 / 주어-동사 수일치 / 도치구문 / 가주어-진주어 / 비교급·최상급·one of the+복수명사 / 관용표현(세트 구조)

[어법명·해설 규칙]
- grammarPoint 괄호에 반드시 뜻 또는 공식 병기. 예: "수동태 be + p.p.(~되다)", "주어-동사 수일치(단수 주어 + is)", "may have p.p.(과거에 ~했을지도 모른다)", "in order to V(~하기 위하여)". 괄호 안에 '세트 구조이다' 같은 메타 문구 금지.
- 수일치는 공식까지. to부정사는 용법+세부 역할. 동명사는 쓰인 자리 명시.
- 명사 수식 분사는 '후치수식'으로 표기한다. '후착'이라는 용어는 존재하지 않는다.
- 능동/수동 근거: 수식·서술 대상이 동작을 당하는 "대상"이면 과거분사/수동태, 동작을 하는 "주체"이면 현재분사/능동. 절대 반대로 쓰지 마라.
- 관용표현은 본문 설명에서 "~라는 세트 구조이다"로 서술. "세트 표현/숙어 표현/관용 표현" 문구 금지.
- 관계사 해설 4요소 필수: ①선행사 ②관계사절의 완전/불완전 ③빠진 성분 ④대체 가능 관계사와 생략 가능 여부. "역할을 한다" 표현 금지.
- 분사구문은 접속사절 전환문 병기 — 반드시 "접속사절로 전환하면 \`...\`이 된다" 문구로 서술하라. 전환문은 원래 시제와 be동사를 정확히 복원하라(진행 중이던 동작이면 was/were + v-ing). with+명사+분사는 "부대상황 구문"으로 설명(분사구문 표기 금지).
- 5형식은 목적어·목적격보어 명시, 5형식 수동태는 능동태 구조 병기.
- 별표(*) 금지.
${coreBlock}`;
}

const SCHEMA = `{"items":[{"sentenceIndex":1,"koreanTranslation":"...","blanks":[{"type":"word","wordIndex":3,"answer":"that","altAnswers":[],"grammarPoint":"명사절 접속사 that(S + V 내용절)","explanation":"...","isCore":false,"coreLabel":""}]}]}`;

function tokenLines(sentences, idxs) {
  return idxs
    .map((i) => `S${i}: ${sentences[i - 1].split(' ').map((t, j) => `${j}:${t}`).join(' ')}`)
    .join('\n');
}

/* ================= 프롬프트: 최초 생성 ================= */
function buildGenPrompt(sentences, translation, opts) {
  const all = Array.from({ length: sentences.length }, (_, i) => i + 1);
  return `너는 고등학교 영어 내신 어법 워크시트 출제 AI다. 아래 문장 목록에서 어법 요소가 있는 문장을 선별하고 빈칸을 설계하라.

[선별 규칙]
- 전체 ${sentences.length}문장 중 85% 이상 선별. 과거시제·수일치·to부정사 같은 기본 어법도 선별 대상. 어법 요소가 정말 없는 문장만 제외. 문항 수를 임의 목표치에 맞추지 마라.
- koreanTranslation: 한글 해석 전문이 주어지면 해당 문장의 해석을 그대로 사용, 없으면 자연스럽게 작성.

${rulesBlock(opts)}
[출력 JSON — 이 형식만]
${SCHEMA}

[문장 목록 — 토큰 번호 포함]
${tokenLines(sentences, all)}

${translation ? `[한글 해석 전문]\n${translation}\n` : ''}`;
}

/* ================= 프롬프트: 부분 수정 ================= */
function buildFixPrompt(sentences, targetItems, notes, addIdxs, translation, opts) {
  const idxs = [...new Set([...targetItems.map((t) => t.sentenceIndex), ...addIdxs])].sort((a, b) => a - b);
  return `너는 어법 워크시트 교정 AI다. 아래 지적 사항이 있는 문항만 문항 단위로 교정해 다시 출력하라. 지적되지 않은 문항은 출력하지 마라.

[지적 사항]
${notes.join('\n')}

${addIdxs.length ? `[추가 선별할 문장 — 새 문항으로 생성하라]\n${addIdxs.map((i) => `S${i}`).join(', ')}\n` : ''}
[교정 대상 현재 상태]
${JSON.stringify({ items: targetItems }, null, 1)}

${rulesBlock(opts)}
[출력 JSON — 교정/추가된 문항만, 이 형식만]
${SCHEMA}

[해당 문장 토큰 목록]
${tokenLines(sentences, idxs)}

${translation ? `[한글 해석 전문]\n${translation}\n` : ''}`;
}

/* ================= 프롬프트: 2차 검증 ================= */
function buildVerifyPrompt(rows) {
  return `너는 고등 영어 어법 검수 전문가다. 아래 각 빈칸 문항에 대해 ①빈칸 선정이 어법 학습에 적절한지 ②어법명이 정확한지 ③해설이 문법적으로 정확한지(특히 능동/수동·주체/대상 논리, 용어, 오탈자) ④문장 안에 생략된 목적격 관계대명사가 있는데 빈칸으로 출제되지 않았는지(있다면 그 문장의 아무 빈칸에나 ISSUE로 지적하고 comment에 "생략 관계대명사 insert형 출제 필요: 삽입 위치"를 명시) 재판정하라.
문제가 없으면 verdict "OK", 하나라도 문제가 있으면 "ISSUE"와 함께 comment에 구체적 사유를 한 문장으로 써라.

[출력 JSON — 이 형식만]
{"results":[{"no":1,"marker":"ⓐ","verdict":"OK","comment":""}]}

[검수 대상]
${JSON.stringify(rows, null, 1)}`;
}

/* ================= 크래시 방지 정화 ================= */
/* 문장이 없거나 빈칸이 비정상인 문항은 렌더링 전에 걸러낸다 (화면 먹통 방지) */
function sanitizeItems(sentences, items, log) {
  const clean = [];
  (items || []).forEach((it) => {
    const s = sentences[it?.sentenceIndex - 1];
    if (!s) { log && log(`⚠ 정화: 문장 번호 불명 문항 제거 (S${it?.sentenceIndex})`); return; }
    let bl = Array.isArray(it.blanks) ? it.blanks : [];
    bl = bl.filter((b) => {
      if (!b || (b.type !== 'word' && b.type !== 'insert')) return false;
      if (b.type === 'word' && !(Number.isInteger(b.wordIndex))) return false;
      if (b.type === 'insert' && !(Number.isInteger(b.afterWordIndex))) return false;
      return true;
    }).map((b) => ({
      ...b,
      answer: String(b.answer ?? ''),
      altAnswers: Array.isArray(b.altAnswers) ? b.altAnswers.map((a) => String(a)) : [],
      grammarPoint: String(b.grammarPoint ?? ''),
      explanation: String(b.explanation ?? ''),
    }));
    if (!bl.length) { log && log(`⚠ 정화: S${it.sentenceIndex} 유효한 빈칸 없음 → 문항 제거`); return; }
    clean.push({ ...it, koreanTranslation: String(it.koreanTranslation ?? ''), blanks: bl });
  });
  return clean.sort((a, b) => a.sentenceIndex - b.sentenceIndex);
}

/* ================= 문항 병합 / 번호 부여 ================= */
function mergeItems(items, fixed, sentences) {
  const map = new Map(items.map((it) => [it.sentenceIndex, it]));
  (fixed || []).forEach((f) => {
    if (!sentences[f.sentenceIndex - 1]) return;
    map.set(f.sentenceIndex, f);
  });
  return [...map.values()].sort((a, b) => a.sentenceIndex - b.sentenceIndex);
}

function assignNumbers(results) {
  let no = 0;
  results.forEach((p) => p.items.forEach((it) => { no += 1; it.no = no; }));
}

/* ================= 마크다운 / EXAM STUDIO ================= */
function buildMarkdown(passages, meta) {
  const total = passages.reduce((a, p) => a + p.items.length, 0);
  let md = '';
  md += '========================================\n';
  md += `📘 ${meta.title || '어법 분석 워크시트'}\n`;
  md += `범위: ${meta.scope || '-'}\n`;
  if (meta.core) md += `주요 어법: ${meta.core}\n`;
  md += `선별 문장 수: ${total}개\n`;
  md += '========================================\n\n## 학생용 워크시트\n\n';

  passages.forEach((p) => {
    if (p.source) md += `◆ [${p.source}]\n\n`;
    p.items.forEach((it) => {
      const sent = p.sentences[it.sentenceIndex - 1];
      const body = assembleSentence(sent, it.blanks, (b, lead, trail) => `${lead}${b.marker}________${trail}`);
      md += `[${it.no}] ${it.koreanTranslation}\n\n${body}\n\n`;
      sortAndMark(it.blanks).forEach((b) => {
        md += `${b.marker} 단어: _____________ / 어법: _____________\n`;
      });
      md += '\n';
    });
  });

  md += '\n## 해설지\n\n';
  passages.forEach((p) => {
    if (p.source) md += `◆ [${p.source}]\n\n`;
    p.items.forEach((it) => {
      md += `[${it.no}]\n`;
      sortAndMark(it.blanks).forEach((b) => {
        md += `${b.marker} ${answerDisplay(b)} — ${b.grammarPoint}\n${b.explanation}\n\n`;
      });
    });
  });
  return md;
}

function buildExamStudio(passages, meta) {
  const worksheetItems = [];
  passages.forEach((p) => {
    p.items.forEach((it) => {
      const sorted = sortAndMark(it.blanks);
      const ids = sorted.map((b, i) => `${it.no}-${i + 1}`);
      const englishSentence = assembleSentence(
        p.sentences[it.sentenceIndex - 1], it.blanks,
        (b, lead, trail) => `${lead}⟦BLANK:${ids[sorted.indexOf(b)]}⟧${trail}`,
      );
      worksheetItems.push({
        id: `item-${it.no}`,
        koreanTranslation: p.source ? `[${p.source}] ${it.koreanTranslation}` : it.koreanTranslation,
        englishSentence,
        blanks: sorted.map((b, i) => ({
          id: ids[i],
          marker: b.marker,
          answer: answerDisplay(b),
          grammarPoint: b.grammarPoint,
          explanation: b.explanation,
        })),
      });
    });
  });
  return {
    type: 'exam-studio-library',
    version: 2,
    exportedAt: new Date().toISOString(),
    papers: [{
      id: `grammar-${Date.now()}`,
      mode: 'worksheet',
      worksheetType: 'grammar',
      header: {
        academyName: '옵티멈N스터디 영어학원',
        grade: meta.grade || '',
        title: meta.title || '어법확인 워크시트',
        scope: meta.scope || '',
      },
      worksheetItems,
    }],
  };
}

/* ================= 메인 컴포넌트 ================= */
export default function App() {
  const [apiKey, setApiKey] = useState('');
  const [mode, setMode] = useState('textbook');
  const [grade, setGrade] = useState('');
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState('');
  const [core, setCore] = useState('');
  const [passages, setPassages] = useState([{ source: '', raw: '', translation: '', split: '', splitDirty: false }]);
  const [status, setStatus] = useState([]);
  const [violations, setViolations] = useState([]);
  const [verifyIssues, setVerifyIssues] = useState([]);
  const [results, setResults] = useState(null);
  const [tab, setTab] = useState('md');
  const [busy, setBusy] = useState(false);

  useEffect(() => { setApiKey(localStorage.getItem('gemini_api_key') || ''); }, []);
  const saveKey = (k) => { setApiKey(k); localStorage.setItem('gemini_api_key', k); };

  /* 범위에서 "N과" 자동 추출 → ※ 트리거 라벨 (별도 입력 없음) */
  const lessonMatch = scope.match(/(\d+)\s*과/);
  const lessonLabel = lessonMatch ? `${lessonMatch[1]}과` : '';

  const log = (m) => setStatus((s) => [...s, m]);

  const updatePassage = (i, patch) => setPassages((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  /* 원문 입력 시 문장 분할 자동 갱신 (사용자가 분할 칸을 직접 고친 뒤에는 멈춤) */
  const updateRaw = (i, raw) => setPassages((ps) => ps.map((p, j) => (
    j === i ? { ...p, raw, split: p.splitDirty ? p.split : splitSentences(raw).join('\n') } : p)));
  const updateSplit = (i, split) => setPassages((ps) => ps.map((p, j) => (
    j === i ? { ...p, split, splitDirty: true } : p)));
  const resplitAll = () => setPassages((ps) => ps.map((p) => (
    { ...p, split: splitSentences(p.raw).join('\n'), splitDirty: false })));
  const addPassage = () => setPassages((ps) => [...ps, { source: '', raw: '', translation: '', split: '', splitDirty: false }]);
  const removePassage = (i) => setPassages((ps) => ps.filter((_, j) => j !== i));
  const lineCount = (t) => t.split('\n').map((s) => s.trim()).filter(Boolean).length;

  /* --- 정량 파이프라인 (한 지문): 생성 → 자동교정 → 검증 → 부분수정 루프 --- */
  const runQuantPipeline = async (label, sentences, translation, opts) => {
    log(`[${label}] 1차 생성 호출...`);
    const gen = await callGemini(apiKey, GEN_MODEL, buildGenPrompt(sentences, translation, opts));
    let items = (gen.items || []).filter((it) => sentences[it.sentenceIndex - 1]);
    autoRepair(sentences, items, (m) => log(`[${label}] ${m}`));
    let vio = validatePassage(sentences, items, gen.excluded, opts);

    for (let round = 1; round <= MAX_FIX_ROUNDS && vio.length; round += 1) {
      const targetIdxs = [...new Set(vio.filter((x) => x.sIdx).map((x) => x.sIdx))];
      const ratioVio = vio.find((x) => x.sIdx === null && x.msg.includes('선별률'));
      const addIdxs = ratioVio
        ? (ratioVio.msg.match(/S(\d+)/g) || []).map((s) => parseInt(s.slice(1), 10))
        : [];
      const coreVio = vio.filter((x) => x.sIdx === null && x.msg.includes('핵심 어법'));
      const targetItems = items.filter((it) => targetIdxs.includes(it.sentenceIndex));
      const notes = vio.map((x) => (x.sIdx ? `S${x.sIdx}: ${x.msg}` : x.msg));
      log(`[${label}] 위반 ${vio.length}건 → 부분수정 ${round}차 (대상 ${targetItems.length}문항${addIdxs.length ? ` + 추가선별 ${addIdxs.length}문장` : ''})`);
      if (!targetItems.length && !addIdxs.length && !coreVio.length) break;
      const fix = await callGemini(apiKey, GEN_MODEL, buildFixPrompt(sentences, targetItems, notes, addIdxs, translation, opts));
      items = mergeItems(items, fix.items, sentences);
      autoRepair(sentences, items, (m) => log(`[${label}] ${m}`));
      vio = validatePassage(sentences, items, null, opts);
    }
    items = sanitizeItems(sentences, items, log);
    if (!vio.length) log(`[${label}] 정량 검증 전부 통과 ✅ (${items.length}문항)`);
    else log(`[${label}] 잔여 위반 ${vio.length}건 ⚠`);
    return { items, vio };
  };

  /* --- 2차 AI 검증 + 지적 문항 자동 반영 --- */
  const runVerifyAndFix = async (out, passageMeta, opts) => {
    const collectRows = () => {
      const rows = [];
      out.forEach((p) => p.items.forEach((it) => {
        sortAndMark(it.blanks).forEach((b) => rows.push({
          no: it.no, marker: b.marker, sentence: p.sentences[it.sentenceIndex - 1],
          answer: answerDisplay(b), grammarPoint: b.grammarPoint, explanation: b.explanation,
        }));
      }));
      return rows;
    };
    const callVerify = async (rows) => {
      for (const m of VERIFY_MODELS) {
        if (deadModels.has(m)) continue;
        try { log(`2차 AI 검증: ${m} 호출...`); return await callGemini(apiKey, m, buildVerifyPrompt(rows)); }
        catch (e) {
          if (String(e.message).includes('404')) {
            deadModels.add(m);
            log(`${m}: 이 API 키에서 미지원(404) — 이후 자동으로 건너뜀`);
          } else log(`${m} 실패 (${e.message}) → 폴백`);
        }
      }
      throw new Error('2차 검증 모델 전부 실패');
    };

    let data = await callVerify(collectRows());
    let issues = (data.results || []).filter((r) => r.verdict !== 'OK');
    if (!issues.length) { log('2차 AI 검증 — 전 문항 일치 ✅'); return []; }

    log(`2차 AI 검증 — 지적 ${issues.length}건 → 자동 반영`);
    for (let pi = 0; pi < out.length; pi += 1) {
      const p = out[pi];
      const hitItems = p.items.filter((it) => issues.some((r) => r.no === it.no));
      if (!hitItems.length) continue;
      const notes = issues
        .filter((r) => hitItems.some((it) => it.no === r.no))
        .map((r) => {
          const it = hitItems.find((x) => x.no === r.no);
          return `S${it.sentenceIndex} ${r.marker}: ${r.comment}`;
        });
      const fix = await callGemini(apiKey, GEN_MODEL, buildFixPrompt(passageMeta[pi].sentences, hitItems, notes, [], passageMeta[pi].translation, opts));
      p.items = mergeItems(p.items, fix.items, passageMeta[pi].sentences);
      autoRepair(passageMeta[pi].sentences, p.items, (m) => log(m));
      p.items = sanitizeItems(passageMeta[pi].sentences, p.items, log);
      const vio = validatePassage(passageMeta[pi].sentences, p.items, null, opts);
      vio.forEach((x) => log(`⚠ 2차 반영 후 정량 위반: ${x.sIdx ? `S${x.sIdx} ` : ''}${x.msg}`));
    }
    assignNumbers(out);

    data = await callVerify(collectRows());
    issues = (data.results || []).filter((r) => r.verdict !== 'OK');
    log(issues.length ? `재검증 — 잔여 지적 ${issues.length}건 ⚠ (직접 확인 필요)` : '재검증 — 전 문항 일치 ✅');
    return issues;
  };

  /* --- 원클릭 실행 --- */
  const runAll = async () => {
    if (!apiKey) { alert('API 키를 먼저 입력해라.'); return; }
    const usable = passages.filter((p) => p.split.trim());
    if (!usable.length) { alert('영어 원문을 붙여넣으면 문장 분할이 자동으로 채워진다. 원문부터 입력해라.'); return; }
    const isTextbook = mode === 'textbook';
    if (isTextbook && !core.trim()) {
      const go = window.confirm('핵심 어법이 비어 있다. 이대로 돌리면 ※ 핵심 어법 트리거와 핵심 어법 검증이 꺼진다. 그래도 진행할까?');
      if (!go) return;
    }
    setBusy(true); setStatus([]); setViolations([]); setVerifyIssues([]); setResults(null);

    const opts = {
      isTextbook,
      coreList: isTextbook ? core.split(',').map((s) => s.trim()).filter(Boolean) : [],
      lessonLabel,
    };
    const out = [];
    const passageMeta = [];
    const allVio = [];

    try {
      for (let pi = 0; pi < usable.length; pi += 1) {
        const p = usable[pi];
        const sentences = p.split.split('\n').map((s) => s.trim()).filter(Boolean);
        const label = p.source || `지문 ${pi + 1}`;
        log(`[${label}] 문장 ${sentences.length}개 — 파이프라인 시작`);
        const { items, vio } = await runQuantPipeline(label, sentences, p.translation, opts);
        vio.forEach((x) => allVio.push(`[${label}] ${x.sIdx ? `S${x.sIdx} ` : ''}${x.msg}`));
        out.push({ source: mode === 'exam' ? label : '', items, sentences });
        passageMeta.push({ sentences, translation: p.translation });
      }
      assignNumbers(out);
      const issues = await runVerifyAndFix(out, passageMeta, opts);
      assignNumbers(out);
      setResults([...out]);
      setViolations(allVio);
      setVerifyIssues(issues);
      log(allVio.length || issues.length ? '완료 — ⚠ 항목만 확인해라' : '완료 — 정량·AI 검증 전부 통과 ✅ 바로 사용 가능');
    } catch (e) {
      log(`오류: ${e.message}`);
    } finally { setBusy(false); }
  };

  const meta = { title, scope, grade, core: mode === 'textbook' ? core : '' };
  let md = '';
  let es = '';
  let buildErr = '';
  if (results) {
    try {
      md = buildMarkdown(results, meta);
      es = JSON.stringify(buildExamStudio(results, meta), null, 2);
    } catch (e) { buildErr = `출력 조립 오류: ${e.message}`; }
  }

  const copy = (t) => navigator.clipboard.writeText(t).then(() => alert('복사됨'));
  const download = (t, name) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([t], { type: 'text/plain' }));
    a.download = name; a.click();
  };

  return (
    <ErrorBoundary>
    <div className="wrap">
      <header>
        <h1>optimum<span className="dot">.</span> 어법 워크시트 생성기</h1>
      </header>

      <section className="panel">
        <div className="steptitle"><span className="stepno">1</span>기본 설정</div>
        <div className="grid2">
          <Field label="Gemini API 키" hint="자동 저장">
            <input type="password" placeholder="API 키 붙여넣기" value={apiKey} onChange={(e) => saveKey(e.target.value)} />
          </Field>
          <Field label="작업 유형">
            <div className="seg">
              <button type="button" className={mode === 'textbook' ? 'on' : ''} onClick={() => setMode('textbook')}>교과서 (한 과)</button>
              <button type="button" className={mode === 'exam' ? 'on' : ''} onClick={() => setMode('exam')}>모의고사·외부지문 (여러 지문)</button>
            </div>
          </Field>
        </div>
      </section>

      <section className="panel">
        <div className="steptitle"><span className="stepno">2</span>시험 정보</div>
        <div className="grid3">
          <Field label="학교·학년">
            <input placeholder="예: 수남고 1학년" value={grade} onChange={(e) => setGrade(e.target.value)} />
          </Field>
          <Field label="워크시트 제목">
            <input placeholder="예: 공통영어2 천재(조) 어법확인 워크시트" value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="범위" hint='"N과"를 쓰면 ※ 트리거에 자동 반영'>
            <input placeholder="예: 4과" value={scope} onChange={(e) => setScope(e.target.value)} />
          </Field>
        </div>
        {mode === 'textbook' && (
          <Field label="핵심 어법 (콤마 구분)" hint="매번 해당 과의 것을 새로 입력 — 학년·과 섞임 방지">
            <input placeholder="예: may have p.p., 부사절의 주어+be동사 생략" value={core} onChange={(e) => setCore(e.target.value)} />
          </Field>
        )}
        <div className="preview">
          <div className="pvtitle">헤더 미리보기 — 입력한 그대로 산출물에 찍힌다</div>
          <div>📘 {title || <span className="mut">워크시트 제목</span>}{grade ? <span className="mut"> · {grade}</span> : null}</div>
          <div>범위: {scope || <span className="mut">-</span>}</div>
          {mode === 'textbook' && (
            <div>주요 어법: {core || <span className="mut">(미입력 — 핵심 어법 검증 꺼짐)</span>}
              {core ? <span className="mut"> · 해설 표기: ※ {lessonLabel ? `${lessonLabel} ` : ''}핵심 어법</span> : null}
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="steptitle"><span className="stepno">3</span>지문 입력</div>
        {passages.map((p, i) => (
          <div className="passage" key={i}>
            {mode === 'exam' && (
              <div className="row between">
                <Field label={`지문 ${i + 1} 출처 라벨`} hint="문항 앞에 ◆로 표기">
                  <input placeholder="예: 2026 6월 모평 21번" value={p.source} onChange={(e) => updatePassage(i, { source: e.target.value })} />
                </Field>
                {passages.length > 1 && <button className="ghost" onClick={() => removePassage(i)}>지문 삭제</button>}
              </div>
            )}
            <Field label="영어 원문" hint="붙여넣으면 아래 문장 분할이 자동으로 채워짐">
              <textarea rows={6} placeholder="본문을 그대로 붙여넣기 (줄바꿈 상관없음)" value={p.raw} onChange={(e) => updateRaw(i, e.target.value)} />
            </Field>
            <Field label="한글 해석 (선택)">
              <textarea rows={3} placeholder="자습서 해석 붙여넣기 — 있으면 그대로 사용, 없으면 AI가 작성" value={p.translation} onChange={(e) => updatePassage(i, { translation: e.target.value })} />
            </Field>
            <Field
              label={`문장 분할 확인 — ${lineCount(p.split)}문장${p.splitDirty ? ' (수동 수정됨)' : ' (자동)'}`}
              hint="한 줄 = 한 문장 · 잘못 쪼개졌으면 직접 수정"
            >
              <textarea rows={6} className="split" placeholder="원문을 붙여넣으면 자동으로 채워진다" value={p.split} onChange={(e) => updateSplit(i, e.target.value)} />
            </Field>
          </div>
        ))}
        {mode === 'exam' && <button className="ghost" onClick={addPassage}>+ 지문 추가</button>}
      </section>

      {status.length > 0 && (
        <section className="panel log">{status.map((s, i) => <div key={i}>{s}</div>)}</section>
      )}

      {violations.length > 0 && (
        <section className="panel warn">
          <strong>⚠ 잔여 정량 위반 {violations.length}건</strong>
          {violations.map((v, i) => <div key={i}>{v}</div>)}
        </section>
      )}

      {verifyIssues.length > 0 && (
        <section className="panel warn">
          <strong>⚠ 2차 AI 검증 잔여 지적 {verifyIssues.length}건 — 이 문항만 직접 확인</strong>
          {verifyIssues.map((r, i) => <div key={i}>[{r.no}] {r.marker} — {r.comment}</div>)}
        </section>
      )}

      {buildErr && (
        <section className="panel warn"><strong>⚠ {buildErr}</strong></section>
      )}

      {results && !buildErr && (
        <section className="panel">
          <div className="row">
            <button className={tab === 'md' ? 'tab on' : 'tab'} onClick={() => setTab('md')}>마크다운</button>
            <button className={tab === 'es' ? 'tab on' : 'tab'} onClick={() => setTab('es')}>EXAM STUDIO JSON</button>
            <span className="spacer" />
            <button onClick={() => copy(tab === 'md' ? md : es)}>복사</button>
            <button onClick={() => download(tab === 'md' ? md : es, tab === 'md' ? 'worksheet.md' : 'exam-studio.json')}>다운로드</button>
          </div>
          <pre className="out">{tab === 'md' ? md : es}</pre>
        </section>
      )}

      <div className="runbar">
        <button onClick={resplitAll} disabled={busy}>문장 다시 분할</button>
        <button className="primary big grow" onClick={runAll} disabled={busy}>
          {busy ? '실행 중...' : '일괄 생성 — 자동교정 · 부분수정 · 2차 AI 검증'}
        </button>
      </div>
    </div>
    </ErrorBoundary>
  );
}
