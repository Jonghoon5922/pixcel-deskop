// PixelCrew 연동 점검: node tests/pixelcrew-check.mjs [PixelCrew 폴더]
// PixelCrew 의 커넥터로 훅을 연결하고, PixelCrew 서버와 실제 앱(가짜 LLM)을 띄워 대화 한 번을 보낸 뒤
// 서버가 픽셀 데스크탑 세션을 받아 상태·도구·토큰·하위 에이전트 수를 채우는지 확인한다.
// 끝으로 CLI(pixel)를 PixelCrew 앱 안 터미널에서 띄운 것처럼(PIXELCREW_PTY) 실행해, 서버가 그 세션을 그 터미널에 잇는지 본다.
// 임시 폴더만 쓰므로(APPDATA·PIXELCREW_HOME 을 바꾼다) 실제 설정은 건드리지 않는다.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import electron from 'electron';
import { fakeLlm } from './fake-llm.js';
import { makeFixtures } from './fixtures.js';

const crewDir = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..', '..', 'PixelCrew'));
const CDP_PORT = 9338;
const CREW_PORT = 4599;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-crew-'));
const appData = path.join(base, 'appdata');
const data = path.join(appData, 'PixelDesktop');
const work = path.join(base, '총무팀 문서');
await makeFixtures(work);
await fs.mkdir(data, { recursive: true });
await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ lastFolder: work }));
const env = { ...process.env, APPDATA: appData, PIXELCREW_PORT: String(CREW_PORT), PIXELCREW_HOME: path.join(base, 'crew-home') };

const procs = [];
const run = (cmd, args, opts) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  p.out = '';
  p.stdout.on('data', (d) => { p.out += d; });
  p.stderr.on('data', (d) => { p.out += d; });
  procs.push(p);
  return p;
};

const llm = await fakeLlm((b) => {
  const last = b.messages.at(-1);
  if (b.tools?.[0].function.name === 'get_office_code') return { calls: [['get_office_code', { office: '서울' }]] };
  if (last.content?.includes('"확인"')) return { text: '확인' };
  if (b.messages[0].content.includes('하위 에이전트("')) {
    return last.role === 'tool' ? { text: '조사했습니다.' } : { calls: [['list_files', {}]] };
  }
  const turn = b.messages.slice(b.messages.findLastIndex((m) => m.role === 'user')).filter((m) => m.role === 'assistant').length;
  if (turn === 0) return { calls: [['search_text', { query: '숙박비' }]] };
  if (turn === 1) return { calls: [['run_agent', { description: '규정 조사', prompt: '규정 폴더를 조사하라' }], ['run_agent', { description: '회의록 조사', prompt: '회의록을 조사하라' }]] };
  return { text: '숙박비는 1박 12만 원까지입니다.' };
}, { delay: 400 });

let ws;
let ok = false;
try {
  // 1. PixelCrew 커넥터로 hooks.json 을 만든다(사용자가 PixelCrew 앱에서 "연결"을 누른 것과 같다)
  const connect = run(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(path.join(crewDir, 'connectors.js')).href)}); m.pixelDesktop.connect(); console.log(JSON.stringify(m.pixelDesktop.status()));`], { env, cwd: crewDir });
  await new Promise((r) => connect.on('exit', r));
  const status = JSON.parse(connect.out.trim().split('\n').at(-1));
  assert.ok(status.connected, `커넥터 연결 실패: ${connect.out}`);
  const hooks = JSON.parse(await fs.readFile(path.join(data, 'hooks.json'), 'utf8')).hooks;
  console.log(`커넥터: ${status.detail} · ${Object.keys(hooks).join(', ')}`);

  // 2. PixelCrew 서버
  const server = run(process.execPath, ['server.js'], { env, cwd: crewDir });
  const crew = `http://127.0.0.1:${CREW_PORT}`;
  for (let i = 0; i < 80; i++) {
    if (await fetch(`${crew}/hook`).then((r) => r.ok).catch(() => false)) break;
    await sleep(250);
  }
  assert.ok(await fetch(`${crew}/hook`).then((r) => r.ok).catch(() => false), `PixelCrew 서버가 뜨지 않았습니다\n${server.out}`);
  const connectors = await fetch(`${crew}/api/connectors`).then((r) => r.json());
  const mine = connectors.find((c) => c.name === 'pixel-desktop');
  assert.ok(mine?.connected && mine.installed, `서버가 보는 커넥터 상태: ${JSON.stringify(mine)}`);

  // 3. 픽셀 데스크탑
  const app = run(electron, ['.', `--remote-debugging-port=${CDP_PORT}`], { env: { ...env, PIXEL_DESKTOP_DATA: data, PIXEL_NO_UPDATE: '1' }, cwd: path.join(import.meta.dirname, '..') });
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(250);
    page = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
  }
  assert.ok(page, `앱이 뜨지 않았습니다\n${app.out}`);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let n = 0;
  const waits = new Map();
  ws.onmessage = ({ data: raw }) => { const m = JSON.parse(raw); if (m.id) waits.get(m.id)(m); };
  const cdp = (method, params = {}) => new Promise((r) => { waits.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const js = async (expression) => {
    const { result } = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  const until = async (expr, what, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) if (await js(expr)) return;
    throw new Error(`기다렸지만 되지 않음: ${what}\n화면: ${await js('document.body.innerText')}`);
  };
  const type = (id, v) => js(`{ const e = document.getElementById('${id}'); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); }`);
  const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
  await cdp('Runtime.enable');
  await until(`document.querySelector('.hello h1')`, '첫 화면');
  await click('#server');
  await type('f-url', llm.url);
  await click('#load-models');
  await until(`document.getElementById('f-model').value === 'qwen-test'`, '모델 불러오기');
  await click('#test');
  await until(`document.getElementById('result').textContent.includes('도구 호출도 됩니다')`, '연결 시험');
  await click('#save');
  await until(`document.querySelectorAll('.try').length === 3`, '폴더를 연 첫 화면');

  // 4. 대화 한 번: 검색 → 하위 에이전트 둘 → 답
  // 스냅숏은 세션마다 최근 이벤트 12개만 주므로, 보는 동안 받은 이벤트를 모두 모은다
  const seen = new Map();
  const state = async () => {
    const list = (await fetch(`${crew}/api/state`).then((r) => r.json())).sessions.filter((x) => x.agent === 'pixel-desktop');
    for (const x of list) for (const e of x.events) seen.set(`${e.ts}:${e.type}:${e.tool || ''}:${e.detail || ''}`, e);
    return list;
  };
  await type('input', '국내 출장 숙박비 한도가 얼마야?');
  await click('#submit');
  let busy = null;
  let maxSubs = 0;
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) {
    const [s] = await state();
    if (s && !busy && s.status !== 'idle' && s.status !== 'done') busy = s.status;
    maxSubs = Math.max(maxSubs, s?.subagents || 0);
    if (await js(`document.getElementById('status').textContent === '다 했습니다'`)) break;
  }
  // 하위 에이전트 수는 서버가 5초마다 세고, 기록이 20초 안에 고쳐졌으면 일하는 중으로 본다
  for (const end = Date.now() + 8_000; Date.now() < end && !maxSubs; await sleep(300)) maxSubs = Math.max(maxSubs, (await state())[0]?.subagents || 0);
  await sleep(2_500); // 토큰은 Stop 뒤 1.5초에 읽는다

  const [s] = await state();
  assert.ok(s, `PixelCrew 가 픽셀 데스크탑 세션을 받지 못했습니다\n${server.out}`);
  const all = [...seen.values()].sort((a, b) => a.ts - b.ts);
  const types = all.map((e) => e.type);
  console.log(`세션: 상태 ${s.status} · 일하던 상태 ${busy} · 제목 "${s.title}" · 모델 ${s.model}`);
  console.log(`  토큰 ${JSON.stringify(s.tokens)} · 문맥 ${s.context} · 응답 ${s.replies} · 하위 에이전트 최대 ${maxSubs}`);
  console.log(`  이벤트: ${all.map((e) => `${e.type}${e.tool ? `(${e.tool})` : ''}`).join(' → ')}`);
  console.log(`  마지막 응답: ${s.lastText}`);
  assert.ok(busy, '일하는 동안의 상태를 보지 못했습니다');
  for (const t of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) assert.ok(types.includes(t), `${t} 이벤트가 없습니다`);
  assert.ok(all.some((e) => e.tool === 'Grep'), '내장 도구가 Claude Code 이름(Grep)으로 오지 않았습니다');
  assert.ok(all.some((e) => e.tool === 'Agent'), 'run_agent 가 Agent 로 오지 않았습니다');
  assert.equal(s.model, 'qwen-test');
  assert.ok(s.tokens?.input > 0 && s.tokens.output > 0, '토큰을 읽지 못했습니다');
  assert.ok(s.context > 0, '문맥 크기를 읽지 못했습니다');
  assert.match(s.lastText || '', /12만 원/);
  assert.ok(maxSubs >= 1, '하위 에이전트 수를 세지 못했습니다');

  // 대화 보기: PixelCrew 가 픽셀 데스크탑의 JSON 기록을 대화 항목으로 내준다
  const chatUrl = (q = '') => `${crew}/api/chat?key=${encodeURIComponent(`pixel-desktop:${s.id}`)}${q}`;
  const view = await fetch(chatUrl()).then((r) => r.json());
  assert.ok(!view.unsupported && !view.none, `대화 보기를 받지 못했습니다: ${JSON.stringify(view).slice(0, 300)}`);
  const shown = view.items.filter((x) => x.role && !x.patch);
  console.log(`  대화 보기: ${shown.map((x) => (x.role === 'tool' ? `${x.name}${x.done ? '✓' : '…'}` : x.role)).join(' → ')}`);
  assert.equal(shown[0].role, 'user');
  assert.match(shown[0].text, /숙박비 한도/);
  assert.ok(shown[0].ts > 0, '메시지 시각이 없습니다');
  assert.ok(shown.some((x) => x.role === 'tool' && x.name === 'run_agent' && x.done && x.output), '하위 에이전트 호출과 결과가 짝지어지지 않았습니다');
  assert.match(shown.findLast((x) => x.role === 'assistant').text, /12만 원/);
  assert.equal(view.meta.model, 'qwen-test');
  assert.deepEqual((await fetch(chatUrl(`&after=${view.end}`)).then((r) => r.json())).items, [], '새로 붙은 것이 없으면 빈 목록');

  // 5. 앱을 닫으면 SessionEnd 가 간다
  await js('window.close()').catch(() => {});
  await new Promise((r) => { app.on('exit', r); setTimeout(r, 8_000); });
  for (const end = Date.now() + 5_000; Date.now() < end; await sleep(200)) if ((await state())[0]?.events.some((e) => e.type === 'SessionEnd')) break;
  const ended = (await state())[0];
  console.log(`앱을 닫은 뒤: 상태 ${ended?.status}`);
  assert.ok(ended?.events.some((e) => e.type === 'SessionEnd'), 'SessionEnd 이벤트가 없습니다');

  // 6. CLI: PixelCrew 터미널(PIXELCREW_PTY)에서 띄운 pixel 의 세션은 SessionStart 가 전달 스크립트로 가서 터미널과 이어진다
  const pty = `t${Date.now().toString(36)}cli`;
  const cli = run(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli', 'pixel.js'), '-p', '숙박비 한도 알려줘'], { env: { ...env, PIXEL_DESKTOP_DATA: data, PIXELCREW_PTY: pty, NO_COLOR: '1' }, cwd: work });
  const cliCode = await new Promise((r) => cli.on('exit', r));
  assert.equal(cliCode, 0, cli.out);
  let linked;
  for (const end = Date.now() + 8_000; Date.now() < end && !linked?.events.some((e) => e.type === 'SessionEnd'); await sleep(200)) linked = (await state()).find((x) => x.pty === pty);
  if (!linked) console.log(JSON.stringify((await state()).map((x) => ({ id: x.id, pty: x.pty, st: x.status, ev: x.events.map((e) => e.type) })), null, 1), JSON.stringify(JSON.parse(await fs.readFile(path.join(data, "hooks.json"), "utf8")).hooks.SessionStart));
  console.log(`CLI 세션: 터미널 ${linked?.pty} · 상태 ${linked?.status} · 이벤트 ${linked?.events.map((e) => e.type).join(' → ')}`);
  assert.ok(linked, `PixelCrew 가 CLI 세션을 터미널(${pty})과 잇지 못했습니다`);
  assert.match(linked.lastText || '', /12만 원/);
  assert.ok(linked.events.some((e) => e.type === 'SessionEnd'), 'CLI 를 끝내면 SessionEnd 가 간다');
  ok = true;
  console.log('\nPixelCrew 연동 점검 통과');
} catch (e) {
  console.error(e);
  for (const p of procs) if (p.out.trim()) console.error(`--- ${p.spawnargs.slice(0, 2).join(' ')} ---\n${p.out.slice(-3000)}`);
} finally {
  ws?.close();
  for (const p of procs) if (p.exitCode === null) p.kill();
  await llm.close?.();
  await sleep(500);
  await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  process.exit(ok ? 0 : 1);
}
