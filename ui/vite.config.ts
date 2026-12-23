import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // `pnpm dev` serves the UI with hot reload and forwards API calls to a
  // running core service.
  server: {
    proxy: { '/api': 'http://127.0.0.1:4780' },
  },
  build: { outDir: 'dist' },
});
