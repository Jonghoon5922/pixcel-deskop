// 예전 판(safeStorage)으로 저장한 키와 MCP 환경 변수를, 앱을 켜면 DPAPI 형식으로 옮기는지 확인한다: node tests/migrate-check.mjs
// 임시 폴더만 쓰므로 실제 설정은 건드리지 않는다.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import electron from 'electron';
import { unprotect } from '../src/core/secret.js';

if (process.platform !== 'win32') {
  console.log('Windows 에서만 확인합니다');
  process.exit(0);
}
const data = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-migrate-'));
const env = { ...process.env, PIXEL_DESKTOP_DATA: data, PIXEL_NO_UPDATE: '1' };
const root = path.join(import.meta.dirname, '..');
spawnSync(electron, [path.join(root, 'tests/migrate-seed.mjs')], { env, stdio: 'inherit' });
const read = async () => JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8'));
assert.ok(!(await read()).profiles[0].keyEnc.startsWith('dpapi:'), '처음에는 예전 형식이다');

const app = spawn(electron, [root], { env, stdio: 'ignore' });
try {
  let s;
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 250));
    s = await read().catch(() => null);
    if (s?.profiles[0].keyEnc.startsWith('dpapi:') && s.mcp[0].envEnc.startsWith('dpapi:')) break;
  }
  assert.ok(s.profiles[0].keyEnc.startsWith('dpapi:'), 'API 키를 옮긴다');
  assert.ok(s.mcp[0].envEnc.startsWith('dpapi:'), 'MCP 환경 변수를 옮긴다');
  assert.equal(await unprotect(s.profiles[0].keyEnc), 'sk-old-key');
  assert.deepEqual(JSON.parse(await unprotect(s.mcp[0].envEnc)), { TOKEN: 'old-env' });
  console.log('옮기기 점검 통과');
} finally {
  app.kill();
  await new Promise((r) => setTimeout(r, 1000));
  await fs.rm(data, { recursive: true, force: true }).catch(() => {});
}
