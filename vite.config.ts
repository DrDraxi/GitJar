import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The UI is plain static files. Local-repo access comes from the Rust backend:
// directly inside the desktop app, or over HTTP from `git-jares --serve`
// (port 7420) when the UI runs in a normal browser — `npm run dev:browser`.
export default defineConfig({
  base: './',
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    host: 'localhost',
    proxy: { '/api': 'http://127.0.0.1:7420' },
  },
  preview: {
    proxy: { '/api': 'http://127.0.0.1:7420' },
  },
});
