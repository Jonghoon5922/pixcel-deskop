// 실제 LLM 으로 CLI(pixel)를 점검한다: npx electron tests/live-cli-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 한다.
// 키를 Electron 안에서 풀어 임시 데이터 폴더에 DPAPI 형식으로 넣고, 그 폴더로 CLI 를 실행한다.
import { app, safeStorage } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDpapi, protect, unprotect } from '../src/core/secret.js';
import { makeFixtures } from './fixtures.js';
import { Browser, findBrowser } from '../src/core/browser.js';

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

  // 인터넷 작업: 따로 띄운 시험 페이지를 브라우저(창 없이)로 열고, 입력하고, 결과를 읽는다
  if (findBrowser()) {
    const serverJs = path.join(tmp, 'site.cjs');
    await fs.writeFile(serverJs, `require('http').createServer((q, s) => { s.setHeader('content-type', 'text/html; charset=utf-8'); const u = new URL(q.url, 'http://x'); s.end(u.pathname === '/search' ? '<title>결과</title><h1>' + u.searchParams.get('q') + ' 검색 결과 7건</h1>' : '<title>사내 포털</title><form action="/search"><label>검색어 <input name=q></label><button>찾기</button></form>'); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`);
    const site = spawn(process.execPath, [serverJs], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise((r) => site.stdout.once('data', (d) => r(String(d).trim())));
    const env = { PIXEL_BROWSER_HEADLESS: '1' };
    const t3 = Date.now();
    const r3 = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli', 'pixel.js'), '-p', `브라우저로 http://127.0.0.1:${port}/ 사내 포털을 열고, 검색어 칸에 출장비를 넣어 검색한 다음 검색 결과가 몇 건인지 알려줘`, '--yes', '--output-format', 'json'], { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PIXEL_DESKTOP_DATA: data, NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 300_000 });
    const j3 = JSON.parse(r3.stdout || '{}');
    const chat = JSON.parse(await fs.readFile(path.join(data, 'conversations', `${j3.session_id}.json`), 'utf8').catch(() => '{}'));
    const used = (chat.messages || []).flatMap((m) => m.tool_calls || []).map((c) => c.function.name);
    console.log(`[브라우저] ${((Date.now() - t3) / 1000).toFixed(1)}초 · 상태 ${j3.status} · 도구 ${used.join(' → ')}\n${j3.text}\n${r3.stderr}`);
    ok &&= j3.status === 'done' && /7/.test(j3.text || '') && used.includes('browser_type');
    site.kill();
    await new Browser({ dir: path.join(data, 'browser'), headless: true }).quit().catch(() => {});
    await new Promise((r) => setTimeout(r, 1000));
  }

  console.log(ok ? '실제 LLM CLI 점검 통과' : '실제 LLM CLI 점검 실패');
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  app.exit(ok ? 0 : 1);
}
