import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const clientPort = Number(process.env.CLIENT_PORT ?? 5273);
const serverPort = Number(process.env.PORT ?? 3001);

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: clientPort,
    strictPort: true,
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/ws': {
        target: `ws://127.0.0.1:${serverPort}`,
        ws: true,
      },
      '/health': {
        target: `http://127.0.0.1:${serverPort}`,
      },
    },
  },
});
