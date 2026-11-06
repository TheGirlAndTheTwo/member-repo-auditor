import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: 'src/web',
  base: './',
  plugins: [tailwindcss()],
  build: { outDir: '../../dist-web', emptyOutDir: true },
  test: { root: '.', include: ['tests/**/*.test.ts'] },
});
