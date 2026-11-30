import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// @ts-expect-error plain ESM module without types
import { createApiHandler } from './server/api.mjs';

// In dev, the local git API is mounted straight into the Vite server,
// so `npm run dev` gives you both the UI and local-repo access.
export default defineConfig({
  base: './',
  plugins: [
    react(),
    {
      name: 'git-jares-local-api',
      configureServer(server) {
        server.middlewares.use(createApiHandler());
      },
      configurePreviewServer(server) {
        server.middlewares.use(createApiHandler());
      },
    },
  ],
  server: { port: 5173, host: 'localhost' },
});
