import { execSync, spawnSync } from 'node:child_process';

function resolveBuildSha() {
  const ciSha = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA;
  if (ciSha) return ciSha.slice(0, 7);
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'dev';
  }
}

const buildSha = resolveBuildSha();
const args = process.argv.slice(2);
const result = spawnSync(
  'wrangler',
  [...args, '--define', `__BUILD_SHA__:${JSON.stringify(buildSha)}`],
  { stdio: 'inherit', shell: process.platform === 'win32' },
);

process.exit(result.status ?? 1);
