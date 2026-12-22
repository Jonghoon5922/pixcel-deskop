// 실제 LLM 으로 CLI(pixel)를 점검한다: npx electron tests/live-cli-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 한다.
// 키를 Electron 안에서 풀어 임시 데이터 폴더에 DPAPI 형식으로 넣고, 그 폴더로 CLI 를 실행한다.
import { app, safeStorage } from 'electron';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDpapi, protect, unprotect } from '../src/core/secret.js';
import { makeFixtures } from './fixtures.js';

const REAL = path.join(app.getPath('appData'), 'PixelDesktop');
const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pixel-live-cli-'));
fsSync.copyFileSync(path.join(REAL, 'Local State'), path.join(tmp, 'Local State'));
app.setPath('userData', tmp);
app.on('window-all-closed', () => {});
app.whenReady().then(main).catch((e) => {
  console.error(e);
  app.exit(1);
});

async function main() {
  const settings = JSON.parse(await fs.readFile(path.join(REAL, 'settings.json'), 'utf8'));
  const profile = settings.profiles.find((p) => p.id === settings.activeProfile) || settings.profiles[0];
  const key = !profile.keyEnc ? '' : isDpapi(profile.keyEnc) ? await unprotect(profile.keyEnc) : (await safeStorage.decryptStringAsync(Buffer.from(profile.keyEnc, 'base64'))).result;
  const data = path.join(tmp, 'data');
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ profiles: [{ ...profile, keyEnc: key ? await protect(key) : undefined }], activeProfile: profile.id, mcp: [], builtin: {} }));
  const root = path.join(tmp, '총무팀 문서');
  await makeFixtures(root);
  console.log(`모델: ${profile.name} (${profile.model})`);

  // 실행 파일이 Electron 이므로 Node 로 동작하게 한다
  const cli = (args) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli', 'pixel.js'), ...args], { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PIXEL_DESKTOP_DATA: data, NO_COLOR: '1' }, encoding: 'utf8', timeout: 300_000 });
  let ok = true;
  const t = Date.now();
  const r = cli(['-p', '출장비 규정에서 숙박비 한도를 찾아서 한 줄로 알려줘', '--output-format', 'json']);
  const j = JSON.parse(r.stdout || '{}');
  console.log(`\n[-p json] ${((Date.now() - t) / 1000).toFixed(1)}초 · 상태 ${j.status}\n${j.text}\n${r.stderr}`);
  ok &&= j.status === 'done' && /\d/.test(j.text || '');

  const r2 = cli(['-p', '방금 찾은 금액을 다시 말해줘', '-c']);
  console.log(`[-c] ${r2.stdout.trim()}\n${r2.stderr}`);
  ok &&= r2.status === 0 && r2.stdout.trim().length > 0;

  const stream = cli(['--input-format', 'stream-json', '--output-format', 'stream-json', '--yes']);
  void stream; // 입력 없이 열고 닫혀도 정상 종료하는지만 본다
  ok &&= stream.status === 0;

  console.log(ok ? '실제 LLM CLI 점검 통과' : '실제 LLM CLI 점검 실패');
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  app.exit(ok ? 0 : 1);
}
