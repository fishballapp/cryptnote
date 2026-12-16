import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: './dist',
  server: {
    cors: false,
    port: Number(process.env.CRYPTNOTE_WORKER_PORT ?? 8792),
    strictPort: true,
  },
  plugins: [
    cloudflare({
      inspectorPort: Number(process.env.CRYPTNOTE_WORKER_INSPECTOR_PORT ?? 9243),
      experimental: { headersAndRedirectsDevModeSupport: true },
    }),
  ],
});
