import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const clientPort = Number(process.env.CLIENT_PORT ?? 5273);
const serverPort = Number(process.env.PORT ?? 3001);

function resolveBuildSha(): string {
  const ciSha = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA;
  if (ciSha) return ciSha.slice(0, 7);
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  plugins: [react()],
  define: {
    __BUILD_SHA__: JSON.stringify(resolveBuildSha()),
  },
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
