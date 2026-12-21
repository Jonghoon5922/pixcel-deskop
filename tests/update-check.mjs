// 자동 업데이트 점검: node tests/update-check.mjs <옛 설치 파일> <새 버전 폴더(latest.yml 과 설치 파일)>
// 옛 버전을 이 PC 사용자 폴더에 조용히 설치하고, 새 버전 폴더를 로컬 HTTP 서버로 열어 PIXEL_UPDATE_URL 로 가리킨 뒤
// 앱이 새 버전을 받아 "다시 시작해 업데이트" 단추를 띄우고, 누르면 새 버전으로 바뀌어 다시 켜지는지 본다. 끝나면 제거한다.
// 앱 데이터는 임시 폴더를 쓴다(실제 설정은 건드리지 않는다).
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const [oldSetup, newDir] = process.argv.slice(2).map((p) => path.resolve(p));
assert.ok(oldSetup && newDir, '사용법: node tests/update-check.mjs <옛 설치 파일> <새 버전 폴더>');
const want = /version:\s*(\S+)/.exec(fs.readFileSync(path.join(newDir, 'latest.yml'), 'utf8'))[1];
const installDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'pixel-desktop');
const exe = path.join(installDir, 'PixelDesktop.exe');
const CDP = 9340;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (file, args) => new Promise((r) => spawn(file, args, { stdio: 'ignore' }).on('exit', r));
// Windows 는 파일 버전을 네 자리(0.1.1.0)로 적으므로 끝의 .0 을 뗀다
const versionOf = () => execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/\.0$/, '');
const kill = () => { try { execFileSync('taskkill', ['/F', '/IM', 'PixelDesktop.exe'], { stdio: 'ignore' }); } catch {} };

const server = http.createServer((req, res) => {
  const file = path.join(newDir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(newDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'content-length': fs.statSync(file).size });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-update-'));
let ok = false;
let ws;
try {
  assert.ok(!fs.existsSync(exe), `이미 설치되어 있습니다: ${installDir}. 먼저 제거하세요`);
  await run(oldSetup, ['/S']);
  kill(); // 원클릭 설치는 끝나면 앱을 켤 수 있다
  const before = versionOf();
  console.log(`설치한 버전: ${before} → 기대하는 새 버전: ${want}`);
  assert.notEqual(before, want);

  spawn(exe, [`--remote-debugging-port=${CDP}`], {
    env: { ...process.env, PIXEL_DESKTOP_DATA: data, PIXEL_UPDATE_URL: `http://127.0.0.1:${server.address().port}/` },
    stdio: 'ignore',
    detached: true,
  }).unref();
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(500);
    page = await fetch(`http://127.0.0.1:${CDP}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
  }
  assert.ok(page, '앱이 뜨지 않았습니다');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let n = 0;
  const waits = new Map();
  ws.onmessage = ({ data: raw }) => { const m = JSON.parse(raw); if (m.id) waits.get(m.id)?.(m); };
  const js = (expression) => new Promise((r) => { waits.set(++n, (m) => r(m.result?.result?.value)); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); });
  let seen = '';
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(500)) {
    seen = await js(`(() => { const b = document.getElementById('update'); return b && !b.hidden ? b.textContent : ''; })()`);
    if (seen?.includes('다시 시작해 업데이트')) break;
  }
  console.log(`화면의 단추: ${seen}`);
  assert.match(seen || '', new RegExp(`새 버전 ${want.replace(/\./g, '\\.')} · 다시 시작해 업데이트`));
  await js(`document.getElementById('update').click()`);
  ws.close();
  ws = null;

  // 설치 파일이 옛 앱을 끝내고 새 버전을 깐 뒤 다시 켠다
  let after = before;
  for (const end = Date.now() + 120_000; Date.now() < end && after !== want; await sleep(1000)) {
    try { after = versionOf(); } catch {}
  }
  console.log(`업데이트 뒤 버전: ${after}`);
  assert.equal(after, want);
  let relaunched = false;
  for (const end = Date.now() + 30_000; Date.now() < end && !relaunched; await sleep(1000)) {
    relaunched = execFileSync('tasklist', ['/FI', 'IMAGENAME eq PixelDesktop.exe'], { encoding: 'utf8' }).includes('PixelDesktop.exe');
  }
  console.log(`다시 켜짐: ${relaunched}`);
  assert.ok(relaunched, '업데이트 뒤 앱이 다시 켜지지 않았습니다');
  ok = true;
  console.log('\n자동 업데이트 점검 통과');
} catch (e) {
  console.error(e);
} finally {
  ws?.close();
  kill();
  await sleep(1000);
  const un = path.join(installDir, 'Uninstall PixelDesktop.exe');
  if (fs.existsSync(un)) await run(un, ['/S']);
  // 제거 프로그램은 자기를 임시 폴더로 옮겨 다시 실행하므로 곧바로 끝난다. 파일이 사라질 때까지 기다린다
  for (let i = 0; i < 30 && fs.existsSync(exe); i++) await sleep(1000);
  fs.rmSync(path.join(process.env.LOCALAPPDATA, 'pixel-desktop-updater'), { recursive: true, force: true });
  console.log(`제거: ${!fs.existsSync(exe)}`);
  server.close();
  fs.rmSync(data, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}
