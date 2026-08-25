import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// GitHub Pages 배포용 — 리포 이름을 바꾸면 base도 같이 바꿔야 한다
export default defineConfig({
  plugins: [react()],
  base: '/optimum-grammar-worksheet/',
});
