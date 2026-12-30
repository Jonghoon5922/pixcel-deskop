// 실제 앱을 띄워 가짜 LLM 서버로 처음부터 끝까지 써 본다: node tests/app-check.mjs [화면을 저장할 폴더]
// 포장된 앱 점검: PIXEL_APP_EXE=dist/win-unpacked/PixelDesktop.exe node tests/app-check.mjs
// 임시 폴더만 쓰므로 실제 설정과 대화는 건드리지 않는다.
import { unprotect } from '../src/core/secret.js';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import electron from 'electron';
import { fakeLlm } from './fake-llm.js';
import { fakeHttpMcp } from './fake-mcp-http.js';
import { fakeAnthropic } from './fake-anthropic.js';
import { fakeGuard } from './fake-guard.js';
import { makeFixtures } from './fixtures.js';
import { fileURLToPath } from 'node:url';
import * as winTasks from '../src/core/winTasks.js';
import http from 'node:http';
import { Browser, findBrowser } from '../src/core/browser.js';

const shots = process.argv[2];
const PORT = 9337;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-app-'));
const data = path.join(base, 'data');
const work = path.join(base, '총무팀 문서');
await makeFixtures(work);
await fs.writeFile(path.join(work, 'AGENTS.md'), '총무팀 폴더 규칙: 금액에는 단위를 붙인다');
await fs.mkdir(data);
await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ lastFolder: work }));
await fs.mkdir(path.join(data, 'skills', 'trip-report'), { recursive: true });
await fs.writeFile(path.join(data, 'skills', 'trip-report', 'SKILL.md'), '---\nname: trip-report\ndescription: 출장 보고서를 회사 양식으로 정리한다\n---\n보고서 대상: $ARGUMENTS\n표로 정리한다.');
await fs.mkdir(path.join(data, 'agents'));
await fs.writeFile(path.join(data, 'agents', 'checker.md'), '---\nname: checker\ndescription: 회의록을 확인한다\nmodel: qwen-test\n---\n회의록만 본다.');
if (shots) await fs.mkdir(shots, { recursive: true });

const ANSWER = `국내 출장의 숙박비는 **1박 12만 원**까지 지급됩니다.

| 직급 | 일비 |
|---|---|
| 사원·대리 | 30,000원 |

- 근거: \`규정/출장비 규정.docx\`
- 해외 출장은 \`travel-policy.pdf\` 2쪽에 1박 120달러로 적혀 있습니다.

<img src="http://127.0.0.1:1/leak.png"><script>window.hacked = 1</script>`;
const llmPort = () => new URL(llm.url).port;
// 브라우저 조작을 시험할 페이지
const site = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/search') return res.end(`<title>결과</title><h1>검색 결과: ${u.searchParams.get('q')} 3건</h1>`);
  res.end('<title>사내 포털</title><h1>사내 포털</h1><form action="/search"><label>검색어 <input name=q></label><button>찾기</button></form>');
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${site.address().port}/`;
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let redo = 0; // 질문 고치기·다시 답하기에서 받은 답의 차례
const llm = await fakeLlm((b) => {
  const last = b.messages.at(-1);
  if (Array.isArray(last.content)) return { text: `그림을 봤습니다 (${last.content.length - 1}장)` };
  if (b.messages[0].content.includes('대화 제목을 짓는 도우미')) return { text: '**"픽셀이 지은 제목"**.' };
  if (b.messages[0].content.includes('대화 기록을 요약하는 도우미')) return { text: '요약: 국내 출장 규정을 물었다' };
  if (b.tools?.[0].function.name === 'get_office_code') return { calls: [['get_office_code', { office: '서울' }]] };
  if (last.content?.includes('"확인"')) return { text: '확인' };
  const asked = b.messages.findLast((m) => m.role === 'user').content;
  // 계획 먼저 보기: 계획 단계에서는 계획만 내고, 승인하면 파일을 만든 뒤 코드 블록이 든 답을 한다
  if (b.messages[0].content.includes('지금은 계획 단계입니다')) return { text: '1. 설정.txt 를 만듭니다\n2. 내용을 확인합니다' };
  if (asked.includes('이 계획대로')) return last.role === 'tool' ? { text: '만들었습니다.\n\n```ini\n모드=1\n```' } : { calls: [['write_file', { path: '설정.txt', content: '모드=1\n' }]] };
  if (asked.includes('예약 기록')) return last.role === 'tool' ? { text: `예약 끝: ${last.content.slice(0, 40)}` } : { calls: [['run_command', { command: 'echo yeyak-ok' }]] };
  if (asked.includes('포털에서')) {
    if (last.role !== 'tool') return { calls: [['browser_open', { url: siteUrl }]] };
    const ref = last.content.match(/\[(\d+)\] 입력 칸 "검색어"/);
    if (ref) return { calls: [['browser_type', { ref: Number(ref[1]), text: '출장비', element: '검색어 칸', submit: true }]] };
    return { text: `포털 검색: ${last.content.match(/검색 결과: [^\n]+/)?.[0] || '못 찾음'}` };
  }
  if (asked.includes('옮겨')) {
    const done = b.messages.filter((m) => m.role === 'tool').length;
    if (done < 2) return { calls: [['fake__move_file', { from: `보고서${done + 1}.docx`, to: '보관/' }]] };
    return { text: '옮겼습니다.' };
  }
  if (b.messages[0].content.includes('하위 에이전트("')) {
    if (last.role === 'tool') return { text: `조사 결과: ${asked.slice(0, 10)}` };
    return { calls: [['list_files', {}]] };
  }
  if (asked.includes('나눠서')) {
    return last.role === 'tool' ? { text: '두 가지를 모두 조사했습니다.' } : { calls: [['run_agent', { description: '규정 조사', prompt: '규정 폴더를 조사하라' }], ['run_agent', { description: '회의록 조사', prompt: '회의록을 조사하라', agent: 'checker' }]] };
  }
  if (asked.includes('형식별')) {
    // 포장된 앱에서도 PDF(pdfjs)·xlsx 를 읽는지 본다
    if (last.role === 'tool') return { text: b.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n---\n') };
    return { calls: [['read_document', { path: '규정/travel-policy.pdf' }], ['read_document', { path: '규정/출장 내역.xlsx' }]] };
  }
  if (asked.startsWith('/trip-report')) return { text: '양식대로 정리했습니다.' };
  if (asked.includes('기억해')) return last.role === 'tool' ? { text: '기억해 두겠습니다.' } : { calls: [['save_memory', { text: '사용자는 총무팀 소속' }]] };
  if (asked.includes('모델 목록')) {
    return last.role === 'tool' ? { text: `목록: ${last.content.includes('qwen-test') ? 'qwen-test' : '없음'}` } : { calls: [['web_fetch', { url: `http://127.0.0.1:${llmPort()}/v1/models` }]] };
  }
  if (asked.includes('메모')) {
    const done = b.messages.slice(b.messages.findLastIndex((m) => m.role === 'user')).filter((m) => m.role === 'tool').length;
    const steps = [
      ['write_file', { path: '메모/회의.txt', content: '회의 9시\n장소 3층\n' }],
      ['edit_file', { path: '메모/회의.txt', old_text: '회의 9시', new_text: '회의 10시' }],
      ['run_command', { command: process.platform === 'win32' ? 'Get-Content -Encoding UTF8 메모/회의.txt' : 'cat 메모/회의.txt' }],
    ];
    return done < steps.length ? { calls: [steps[done]] } : { text: '회의 메모를 만들고 시간을 고쳤습니다.' };
  }
  if (last.content?.startsWith?.('다시 물음')) return { text: `새 답 ${++redo}: ${last.content}` };
  if (last.content?.includes('길게')) return { text: '아주 긴 답변입니다. '.repeat(200) };
  if (last.content?.includes('고장')) return { status: 500, error: 'CUDA out of memory' };
  const turn = b.messages.slice(b.messages.findLastIndex((m) => m.role === 'user')).filter((m) => m.role === 'assistant').length;
  if (turn === 0) return { reasoning: '숙박비 규정을 먼저 찾아본다.', calls: [['search_text', { query: '숙박비' }]] };
  if (turn === 1) return { calls: [['read_document', { path: '규정/출장비 규정.docx' }], ['read_document', { path: '규정/없는 파일.pdf' }]] };
  return { text: ANSWER };
}, { delay: 15 });

// PIXEL_APP_EXE 에 포장된 exe(dist/win-unpacked/PixelDesktop.exe)를 주면 그 앱을 점검한다
const exe = process.env.PIXEL_APP_EXE;
const app = spawn(exe || electron, [...(exe ? [] : ['.']), `--remote-debugging-port=${PORT}`], { env: { ...process.env, PIXEL_DESKTOP_DATA: data, PIXEL_NO_UPDATE: '1', PIXEL_NO_NOTIFY: '1', PIXEL_GUARD_APP: '', PIXEL_NOTIFY_FILE: path.join(base, 'notify.log'), PIXEL_BROWSER_HEADLESS: '1', PIXEL_SAVE_AS: path.join(base, '내보낸 대화.md') }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
app.stdout.on('data', (d) => { output += d; });
app.stderr.on('data', (d) => { output += d; });

let ws;
try {
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(250);
    page = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
  }
  assert.ok(page, '앱이 뜨지 않았습니다');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let n = 0;
  const waits = new Map();
  const problems = [];
  ws.onmessage = ({ data: raw }) => {
    const m = JSON.parse(raw);
    if (m.id) return waits.get(m.id)(m);
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') problems.push(m.params.entry.text);
  };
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
  const shot = async (name) => {
    if (!shots) return;
    const { result } = await cdp('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(shots, `${name}.png`), Buffer.from(result.data, 'base64'));
  };
  const look = (scheme) => cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
  const type = (id, v) => js(`{ const e = document.getElementById('${id}'); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); }`);
  const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
  await cdp('Runtime.enable');
  await cdp('Log.enable');
  await look('light');

  await until(`document.querySelector('.hello h1')?.textContent.includes('LLM')`, '첫 화면');
  await shot('1-첫화면');

  assert.deepEqual(await js(`[...document.querySelectorAll('.steps li')].map((l) => l.className)`), ['now', 'done', ''], '첫 실행: LLM 연결이 지금 할 일(시험은 폴더를 미리 정해 둔다)');
  await click('#server');
  await click('#presets button:nth-child(2)');
  assert.equal(await js(`document.getElementById('f-url').value`), 'http://localhost:11434/v1', '서버 종류(Ollama)로 주소를 채운다');
  assert.match(await js(`document.getElementById('result').textContent`), /API 키는 비워/);
  await shot('2a-서버종류');
  await type('f-url', llm.url);
  await type('f-key', 'sk-test-secret');
  await click('#load-models');
  await until(`document.getElementById('f-model').value === 'qwen-test'`, '모델 불러오기');
  assert.equal(await js(`document.getElementById('f-ctx').value`), '32768');
  await click('#test');
  await until(`document.getElementById('result').textContent.includes('도구 호출도 됩니다')`, '연결 시험');
  // 제목 자동 짓기는 따로 시험한다. 여기서 꺼 두어 다른 단계의 요청 순서가 바뀌지 않게 한다
  assert.equal(await js(`document.getElementById('f-autotitle').checked`), true, '제목 자동 짓기는 기본으로 켠다');
  await click('#f-autotitle');
  await shot('2-연결설정');
  await click('#save');
  await until(`!document.getElementById('settings').open`, '저장');
  await until(`document.querySelectorAll('.try').length === 3`, '폴더를 연 첫 화면');
  await shot('3-폴더');
  assert.deepEqual(await js(`[...document.querySelectorAll('.steps li')].map((l) => l.className)`), ['done', 'done', 'now'], '연결과 폴더를 마치면 질문하기 차례');

  await type('input', '국내 출장 숙박비 한도가 얼마야?');
  await js(`document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))`);
  assert.equal(await js(`document.querySelectorAll('.user').length`), 0, '한글 조합 중 Enter 는 보내지 않는다');
  await js(`document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  await until(`document.querySelector('.answer')`, '답변 시작');
  await shot('4-답변중');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '답변 끝');
  assert.match(await js(`document.getElementById('log').innerText`), /12만 원/);
  assert.equal(await js(`document.querySelectorAll('#log details.tool').length`), 3);
  assert.equal(await js(`document.querySelectorAll('#log .fail').length`), 1);
  // 생각 과정과 도구 호출 3번은 접힌 작업 묶음 하나에 들어가고, 최종 답은 묶음 밖에 있다
  assert.equal(await js(`document.querySelectorAll('#log details.work').length`), 1);
  assert.match(await js(`document.querySelector('#log details.work > summary').textContent`), /^작업 \d+초 · 도구 3번 · 실패 1$/);
  assert.equal(await js(`document.querySelector('#log details.work').open`), false, '답이 끝나면 묶음을 접는다');
  assert.equal(await js(`document.querySelectorAll('#log .work-body details.tool, #log .work-body details.think').length`), 4);
  assert.equal(await js(`document.querySelectorAll('#log > .answer').length`), 1, '최종 답은 묶음 밖에 둔다');
  assert.equal(await js(`document.querySelectorAll('#log img, #log script').length`), 0, '답변의 그림과 스크립트를 막는다');
  assert.equal(await js(`window.hacked`), undefined);
  await shot('5-답변');
  await look('dark');
  await shot('6-어두운화면');
  await look('light');

  await type('input', '길게 써 줘');
  await click('#submit');
  await until(`document.querySelectorAll('.user').length === 2 && document.getElementById('status').textContent === '답변을 쓰고 있습니다'`, '긴 답변');
  await click('#submit');
  await until(`document.getElementById('submit').textContent === '보내기'`, '멈추기');
  assert.match(await js(`document.getElementById('log').innerText`), /여기서 멈췄습니다/);

  await type('input', '고장 내 줘');
  await click('#submit');
  await until(`document.querySelector('.problem')`, '오류 표시');
  assert.match(await js(`document.querySelector('.problem').textContent`), /CUDA out of memory/);
  await shot('7-오류');

  await click('#new-chat');
  assert.equal(await js(`document.querySelectorAll('.user').length`), 0);
  await click('.chat .open');
  await until(`document.querySelectorAll('.user').length === 3`, '대화 다시 열기');
  assert.equal(await js(`document.querySelectorAll('#log details.tool').length`), 3);
  assert.match(await js(`document.querySelector('#log details.work > summary').textContent`), /^작업 \d+초 · 도구 3번 · 실패 1$/, '다시 열어도 같은 묶음으로 그린다');

  // 질문 고치기: 오류가 난 마지막 질문을 그 자리에서 고쳐 다시 보낸다. 앞의 질문을 고치면 뒤의 대화가 지워진다고 알린다
  assert.ok(await js(`document.querySelector('.problem .retry')`), '오류가 난 마지막 질문에는 다시 답하기가 있다');
  await js(`document.querySelectorAll('.user .edit-q')[1].click()`);
  assert.match(await js(`document.querySelector('.edit-box small').textContent`), /질문 1개와 그 답\)가 지워집니다/);
  assert.equal(await js(`document.querySelector('.edit-box textarea').value`), '길게 써 줘');
  await shot('7c-질문고치기');
  await click('.edit-box .quiet'); // 취소
  assert.ok(await js(`!document.querySelector('.edit-box') && document.querySelectorAll('.user p')[1].hidden === false`));
  await js(`document.querySelectorAll('.user .edit-q')[2].click()`);
  await js(`document.querySelector('.edit-box textarea').value = '다시 물음 하나'`);
  await click('.edit-box .primary');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '고친 질문의 답');
  assert.equal(await js(`document.querySelectorAll('.user').length`), 3);
  assert.equal(await js(`document.querySelectorAll('.user p')[2].textContent`), '다시 물음 하나');
  assert.ok(await js(`!document.querySelector('.problem')`), '고친 질문의 지난 오류는 지운다');
  assert.match(await js(`document.getElementById('log').innerText`), /새 답 1: 다시 물음 하나/);
  // 다시 답하기: 같은 질문에 새 답을 받고, 지난 답은 남기지 않는다
  assert.equal(await js(`document.querySelectorAll('.retry').length`), 1, '다시 답하기는 마지막 답에만 있다');
  await click('.tail .retry');
  await until(`document.getElementById('status').textContent === '다 했습니다' && document.getElementById('log').innerText.includes('새 답 2')`, '다시 답하기');
  assert.ok(!(await js(`document.getElementById('log').innerText`)).includes('새 답 1'));
  assert.equal(await js(`document.querySelectorAll('.user').length`), 3);
  await js(`document.getElementById('log').scrollTop = 1e9`);
  await shot('7d-다시답하기');
  const kept = JSON.parse(await fs.readFile(path.join(data, 'conversations', (await fs.readdir(path.join(data, 'conversations'))).find((f) => f.endsWith('.json'))), 'utf8'));
  assert.equal(kept.messages.at(-1).content, '새 답 2: 다시 물음 하나', '고친 대화를 저장한다');
  assert.equal(kept.messages.filter((m) => m.role === 'user').length, 3);

  // 대화 찾기: Ctrl+K 로 찾기 칸에 가서 낱말을 적으면 목록 대신 찾은 대화와 그 대목이 나온다. 고르면 그 자리를 칠한다
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`);
  assert.equal(await js(`document.activeElement.id`), 'chat-search');
  await type('chat-search', '없는낱말 12만');
  await until(`document.querySelector('#chats .empty-list')?.textContent.includes('없습니다')`, '찾은 대화 없음');
  await type('chat-search', '12만 숙박비');
  await until(`document.querySelector('#chats .found-row')`, '대화 찾기');
  assert.match(await js(`document.querySelector('#chats h3').textContent`), /찾은 대화 1개/);
  // 폴더를 열어 두었으면 그 프로젝트에서 먼저 찾고, '전체'로 넓힐 수 있다
  assert.equal(await js(`document.querySelector('.find-scope [data-scope="here"]').getAttribute('aria-pressed')`), 'true');
  assert.ok(!(await js(`document.querySelector('.found-row small').textContent`)).includes('총무팀 문서'));
  await click('.find-scope [data-scope="all"]');
  await until(`document.querySelector('.found-row small')?.textContent.includes('총무팀 문서')`, '전체에서 찾기');
  await click('.find-scope [data-scope="here"]');
  await until(`document.querySelector('.find-scope [data-scope="here"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('.found-row')`, '이 프로젝트에서 찾기');
  assert.deepEqual(await js(`[...document.querySelectorAll('.found-row mark')].map((m) => m.textContent)`), ['숙박비', '숙박비', '12만'], '제목과 대목의 낱말을 칠한다');
  await click('#new-chat');
  await click('.found-row');
  await until(`document.querySelector('#log .found mark')`, '찾은 대화 열기');
  assert.ok(await js(`[...document.querySelectorAll('#log .answer.found')].some((n) => n.textContent.includes('12만 원'))`));
  await shot('7e-대화찾기');
  await js(`document.getElementById('chat-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await until(`document.querySelector('#chats .chat') && !document.querySelector('#log mark')`, '찾기 지우기');

  // 내보내기: 대화를 Markdown 파일로 저장한다(시험에서는 저장 창 대신 PIXEL_SAVE_AS)
  assert.equal(await js(`document.getElementById('export').hidden`), false);
  await click('#export');
  await until(`[...document.querySelectorAll('.ctx-note')].some((n) => n.textContent.includes('내보냈습니다'))`, '내보내기');
  const md = await fs.readFile(path.join(base, '내보낸 대화.md'), 'utf8');
  assert.match(md, /^# 국내 출장 숙박비 한도가 얼마야\?/);
  assert.match(md, /## 질문 3\n\n다시 물음 하나\n\n[\s\S]*새 답 2: 다시 물음 하나/);
  assert.match(md, /- 도구 `read_document`/);

  // 실행 중에 지운 대화가 되살아나지 않는다
  await click('#new-chat');
  await type('input', '길게 한 번 더');
  await click('#submit');
  await until(`document.getElementById('status').textContent === '답변을 쓰고 있습니다'`, '지울 대화');
  await js(`{ const d = document.querySelector('.chat.on .del'); d.click(); d.click(); }`);
  await until(`document.querySelectorAll('.chat').length === 1`, '대화 삭제');
  await sleep(500);
  assert.equal((await fs.readdir(path.join(data, 'conversations'))).length, 1);

  const saved = await fs.readFile(path.join(data, 'settings.json'), 'utf8');
  assert.ok(!saved.includes('sk-test-secret'), '키를 평문으로 저장하지 않는다');
  // CLI(pixel)도 풀 수 있도록 Windows 에서는 DPAPI 형식으로 저장한다
  if (process.platform === 'win32') {
    const keyEnc = JSON.parse(saved).profiles[0].keyEnc;
    assert.ok(keyEnc.startsWith('dpapi:'));
    assert.equal(await unprotect(keyEnc), 'sk-test-secret');
  }
  assert.ok(!(await js(`window.pixel.state().then(JSON.stringify)`)).includes('keyEnc'), '화면에 키를 넘기지 않는다');
  assert.ok(llm.requests.every((r) => r.auth === 'Bearer sk-test-secret'));
  await click('#server');
  await type('f-url', 'http://127.0.0.1:9/v1');
  assert.match(await js(`document.getElementById('url-note').textContent`), /키를 다시/);
  await js(`document.getElementById('cancel').click()`);

  // 연결 설정의 요약 기준과 문맥 길이. 서버 값(32768)과 다르면 맞출지 묻는다
  const saveServer = async (ctx, at) => {
    await click('#server');
    await type('f-ctx', String(ctx));
    await type('f-compact-at', String(at));
    await click('#save');
    await until(`!document.getElementById('settings').open`, '연결 저장');
  };
  await saveServer(16384, 60);
  await until(`!document.getElementById('ctx-alert').hidden`, '문맥 길이 어긋남 알림');
  assert.match(await js(`document.getElementById('ctx-alert').textContent`), /서버의 문맥 길이\(32,768\)[\s\S]*\(16,384\)/);
  await shot('7a-문맥알림');
  await click('#ctx-alert .btn.primary');
  await until(`document.getElementById('ctx-alert').hidden`, '서버 값에 맞추기');
  let prof = JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8')).profiles[0];
  assert.equal(prof.contextTokens, 32768);
  assert.equal(prof.compactAt, 60);
  assert.equal(prof.autoCompact, true);
  await saveServer(16384, '');
  await until(`!document.getElementById('ctx-alert').hidden`, '다시 어긋남 알림');
  await click('#ctx-alert .quiet');
  await until(`document.getElementById('ctx-alert').hidden`, '그대로 두기');
  prof = JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8')).profiles[0];
  assert.equal(prof.contextTokens, 16384);
  assert.equal(prof.compactAt, null, '비우면 기본값(45%)을 쓴다');
  await js(`window.pixel.contextCheck()`);
  await sleep(300);
  assert.ok(await js(`document.getElementById('ctx-alert').hidden`), '그대로 두기로 한 값은 다시 묻지 않는다');
  await click('#server');
  assert.equal(await js(`document.getElementById('f-compact-at').placeholder`), '45 (기본)');
  await type('f-compact-at', '95');
  assert.equal(await js(`document.getElementById('f-compact-at').checkValidity()`), false, '20~90 밖의 값은 저장하지 않는다');
  await assert.rejects(js(`window.pixel.saveProfile({ id: 'x', kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', compactAt: 95 }).then((r) => { if (r.error) throw new Error(r.error); })`), /20에서 90 사이/);
  await type('f-ctx', '32768');
  await type('f-compact-at', '');
  await click('#save');
  await until(`!document.getElementById('settings').open`, '연결 되돌리기');

  // MCP 서버를 붙여 넣어 등록하고, 승인한 뒤에만 실행되는지 본다
  const mcpConfig = JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fileURLToPath(new URL('fake-mcp.js', import.meta.url))], env: { SECRET_TOKEN: 'mcp-secret-value' } } } });
  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open`, 'MCP 창');
  await type('mcp-text', mcpConfig);
  await click('#mcp-check');
  await until(`!document.getElementById('mcp-add').hidden`, '실행 명령 미리 보기');
  assert.match(await js(`document.getElementById('mcp-preview').textContent`), /fake-mcp\.js[\s\S]*SECRET_TOKEN/);
  await click('#mcp-add');
  await until(`document.querySelector('.srv .lamp.ready')`, 'MCP 연결');
  await js(`document.querySelector('.srv details').open = true`);
  await shot('9-MCP');
  await click('#mcp-close');
  assert.match(await js(`document.getElementById('tools').textContent`), /1개 연결됨/);
  const withMcp = await fs.readFile(path.join(data, 'settings.json'), 'utf8');
  assert.ok(!withMcp.includes('mcp-secret-value'), 'MCP 환경 변수를 평문으로 저장하지 않는다');

  // 훅을 저장해 두고, 이어지는 MCP 작업에서 PixelCrew 가 받을 이벤트가 나가는지 본다
  const hookLog = path.join(base, 'hook-events.jsonl');
  const hookCmd = (mode) => `node "${fileURLToPath(new URL('fake-hook.js', import.meta.url))}" ${mode} "${hookLog}"`;
  const all = (mode) => [{ hooks: [{ type: 'command', command: hookCmd(mode) }] }];
  const hooksJson = { hooks: { SessionStart: all('log'), UserPromptSubmit: all('guard'), PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: hookCmd('log') }] }], PostToolUse: all('log'), PostToolUseFailure: all('log'), Notification: all('log'), Stop: all('log') } };
  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open`, '도구와 훅 창');
  // 터미널 명령: 앱을 켜면 pixel.cmd 를 만든다. 체크박스는 실제 사용자 PATH 를 고치므로 누르지 않는다
  if (process.platform === 'win32') {
    await until(`document.getElementById('cli-shim').textContent.endsWith('pixel.cmd')`, '터미널 명령 파일 경로');
    const shim = await fs.readFile(path.join(data, 'bin', 'pixel.cmd'), 'utf8');
    assert.match(shim, /src[\\/]cli[\\/]pixel\.js/);
    const info = JSON.parse(await fs.readFile(path.join(data, 'bin', 'pixel.json'), 'utf8'));
    assert.ok(info.script.endsWith('pixel.js') && info.version);
  }
  await type('hook-text', '{"hooks":{"PreTooluse":[]}}');
  await click('#hook-save');
  await until(`document.getElementById('hook-result').textContent.includes('지원하지 않는 이벤트')`, '잘못된 훅 설정 알림');
  await type('hook-text', JSON.stringify(hooksJson, null, 2));
  await click('#hook-save');
  await until(`document.getElementById('hook-result').textContent.includes('훅 7개')`, '훅 저장');
  await click('#mcp-close');
  assert.match(await js(`document.getElementById('tools').textContent`), /훅 7개/);

  await click('#new-chat');
  await click('#folder-off');
  await type('input', '보고서를 보관 폴더로 옮겨 줘');
  await click('#submit');
  await until(`document.querySelector('.approve')`, '첫 번째 승인 요청');
  assert.match(await js(`document.querySelector('.approve').innerText`), /fake 서버의 move_file[\s\S]*보고서1\.docx/);
  assert.equal(await js(`document.getElementById('status').textContent`), '실행해도 되는지 기다리고 있습니다');
  await shot('10-승인');
  await click('.approve .quiet.danger');
  await until(`document.querySelectorAll('.approve').length === 0 || document.querySelector('.approve pre').textContent.includes('보고서2')`, '거부');
  await until(`document.querySelector('.approve pre')?.textContent.includes('보고서2')`, '두 번째 승인 요청');
  await click('.approve .btn:not(.primary)'); // 항상 허용
  await until(`document.getElementById('status').textContent === '다 했습니다'`, 'MCP 답변 끝');
  const rows = await js(`[...document.querySelectorAll('#log details.tool')].map((d) => d.className + ':' + d.querySelector('.got').textContent)`);
  assert.deepEqual(rows, ['tool fail:거부됨', 'tool:완료']);
  assert.match(await js(`[...document.querySelectorAll('#log details pre')].at(-1).textContent`), /moved 보고서2\.docx -> 보관/);
  const events = (await fs.readFile(hookLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const names = events.map((e) => e.hook_event_name + (e.tool_name ? `:${e.tool_name}` : '') + (e.notification_type ? `:${e.notification_type}` : ''));
  assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'PreToolUse:mcp__fake__move_file', 'Notification:permission_prompt', 'PostToolUseFailure:mcp__fake__move_file', 'PreToolUse:mcp__fake__move_file', 'Notification:permission_prompt', 'PostToolUse:mcp__fake__move_file', 'Stop']);
  assert.ok(events.every((e) => e.session_id === events[0].session_id && e.app === 'pixel-desktop' && e.cwd));
  assert.equal(events[0].source, 'startup');

  await type('input', '금지된 내용을 알려 줘');
  await click('#submit');
  await until(`document.querySelector('.user.blocked')`, '훅이 막은 질문');
  assert.match(await js(`document.getElementById('log').innerText`), /훅이 이 요청을 막았습니다: 금지어가 들어 있습니다/);
  await until(`document.getElementById('submit').textContent === '보내기'`, '막힌 뒤 입력 가능');
  await shot('11-훅');

  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open && document.querySelector('.srv select')`, '도구 목록');
  // 창을 열면 목록을 다시 그리므로, 이전에 그려 둔 목록이 아니라 새 목록을 기다린다
  await until(`[...document.querySelectorAll('.srv select')].map((s) => s.value).join() === 'ask,auto,ask'`, '항상 허용을 저장한다');
  await js(`document.getElementById('hook-log-box').open = true`);
  assert.ok(await js(`document.querySelectorAll('.hook-run').length >= 9`), '훅 실행 기록');
  assert.match(await js(`document.getElementById('hook-log').innerText`), /막음/);
  await shot('12-훅기록');
  await click('#mcp-close');

  // 파일을 만들고 고치고 명령을 실행하는 도구는 승인을 받고, 훅에는 Claude Code 이름으로 나간다
  await js(`[...document.querySelectorAll('.chat .open')].find((b) => b.textContent.includes('국내')).click()`);
  await until(`document.querySelectorAll('.user').length === 3`, '폴더를 쓴 대화 열기');
  // 대화 요약: 앞의 대화를 요약해 두고, 화면의 메시지는 그대로 둔다. 다시 열어도 요약한 자리가 보인다
  await until(`!document.getElementById('compact').hidden`, '대화 요약 단추');
  await click('#compact');
  await until(`document.querySelector('.compact-note')`, '대화 요약');
  assert.equal(await js(`document.querySelector('.compact-note .compact-body').textContent`), '요약: 국내 출장 규정을 물었다');
  assert.equal(await js(`document.querySelectorAll('.user').length`), 3);
  await js(`[...document.querySelectorAll('.chat .open')].find((b) => b.textContent.includes('국내')).click()`);
  await until(`document.querySelectorAll('.user').length === 3 && document.querySelector('.compact-note')`, '요약한 대화 다시 열기');
  assert.ok(await js(`document.querySelector('.compact-note').nextElementSibling?.classList.contains('user')`), '요약한 자리는 남긴 질문 바로 앞이다');
  await click('#new-chat');
  await until(`!document.getElementById('folder-off').hidden`, '폴더 다시 쓰기');
  await type('input', '회의 메모 파일을 만들어 줘');
  await click('#submit');
  await until(`document.querySelector('.approve')`, '파일 쓰기 승인 요청');
  assert.match(await js(`document.querySelector('.approve').innerText`), /이 작업을 실행할까요\?[\s\S]*파일 만들기[\s\S]*메모\/회의\.txt[\s\S]*장소 3층/);
  await click('.approve .btn.primary');
  await until(`document.querySelector('.approve pre.diff')`, '파일 고치기 승인 요청');
  assert.equal(await js(`document.querySelector('.approve pre.diff').innerText`), '- 회의 9시\n+ 회의 10시\n');
  await shot('13-수정승인');
  await click('.approve .btn.primary');
  await until(`document.querySelector('.approve pre.cmd')`, '명령 실행 승인 요청');
  assert.deepEqual(await js(`[...document.querySelectorAll('.approve button')].map((b) => b.textContent)`), ['이번만 허용', '거부'], '명령 실행은 항상 허용을 주지 않는다');
  await click('.approve .btn.primary');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '작업 도구 답변 끝');
  assert.equal(await fs.readFile(path.join(work, '메모', '회의.txt'), 'utf8'), '회의 10시\n장소 3층\n');
  const cmdOut = await js(`[...document.querySelectorAll('#log details pre')].at(-1).textContent`);
  assert.match(cmdOut, /종료 코드: 0[\s\S]*회의 10시/);
  const toolEvents = (await fs.readFile(hookLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.hook_event_name === 'PostToolUse').slice(-3);
  assert.deepEqual(toolEvents.map((e) => e.tool_name), ['Write', 'Edit', 'Bash']);
  assert.equal(toolEvents[0].tool_input.file_path, path.join(work, '메모', '회의.txt'));
  await shot('14-작업도구');
  await type('input', '모델 목록을 웹에서 가져와 줘');
  await click('#submit');
  await until(`document.querySelector('.approve')`, '웹 가져오기 승인 요청');
  assert.match(await js(`document.querySelector('.approve').innerText`), /이 주소에 접속해[\s\S]*\/v1\/models/);
  await click('.approve .btn.primary');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '웹 가져오기 끝');
  assert.match(await js(`document.getElementById('log').innerText`), /목록: qwen-test/);

  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open && document.querySelectorAll('#builtin-list select').length === 7`, '내장 도구 설정');
  await js(`{ const s = document.querySelector('#builtin-list select'); s.value = 'auto'; s.dispatchEvent(new Event('change')); }`);
  await sleep(300);
  assert.match(await fs.readFile(path.join(data, 'settings.json'), 'utf8'), /"write_file": "auto"/);
  await shot('15-내장도구');
  await click('#mcp-close');

  // 지침과 기억: 폴더의 AGENTS.md 와 내 지침을 적용하고, 모델이 남긴 기억을 다음 대화에 넣는다
  await click('#context');
  await until(`document.getElementById('ctx-dlg').open && document.querySelector('#ins-files .tool')`, '지침과 기억 창');
  assert.match(await js(`document.getElementById('ins-files').innerText`), /AGENTS\.md/);
  await type('ins-text', '답은 존댓말로 짧게');
  await click('#ins-save');
  await until(`document.getElementById('ins-result').textContent.includes('저장했습니다')`, '내 지침 저장');
  await type('mem-user', '- 엑셀 파일을 자주 씀');
  await click('#mem-save');
  await until(`document.getElementById('mem-result').textContent.includes('저장했습니다')`, '기억 저장');
  await shot('16-지침과기억');
  await click('#ctx-close');
  assert.match(await js(`document.getElementById('context').textContent`), /내 지침 있음 · 기억 1개/);
  await click('#new-chat');
  await type('input', '나는 총무팀이야. 기억해 줘');
  await click('#submit');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '기억 답변 끝');
  assert.match(await js(`document.querySelector('.ctx-note').textContent`), /지침: 내 지침, .*AGENTS\.md · 기억 1개/);
  const sys = llm.requests.at(-2).body.messages[0].content;
  assert.match(sys, /답은 존댓말로 짧게[\s\S]*금액에는 단위를 붙인다[\s\S]*엑셀 파일을 자주 씀/);
  assert.match(await fs.readFile(path.join(data, 'memory', 'user.md'), 'utf8'), /- 사용자는 총무팀 소속/);
  assert.match(await js(`document.getElementById('context').textContent`), /기억 2개/);
  await shot('17-기억');

  // 스킬: 도구와 훅 창에 보이고, / 로 골라 보내면 본문이 그 질문에 붙는다
  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open && document.querySelector('#skill-list .tool')`, '스킬 목록');
  await js(`document.getElementById('skill-list').scrollIntoView()`);
  await shot('18-스킬목록');
  assert.match(await js(`document.getElementById('skill-list').innerText`), /\/trip-report[\s\S]*출장 보고서를 회사 양식으로/);
  assert.match(await js(`document.getElementById('agent-list').innerText`), /checker[\s\S]*모델 qwen-test · 앱/);
  await click('#mcp-close');
  await click('#new-chat');
  await type('input', '/tr');
  await until(`!document.getElementById('slash').hidden && document.querySelector('#slash button')`, '스킬 후보');
  await shot('19-스킬고르기');
  await js(`document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`);
  assert.equal(await js(`document.getElementById('input').value`), '/trip-report ');
  await js(`{ const e = document.getElementById('input'); e.value += '3월 부산'; }`);
  await click('#submit');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '스킬 답변 끝');
  assert.match(await js(`document.getElementById('log').innerText`), /스킬 적용: trip-report[\s\S]*양식대로 정리했습니다/);
  const skillMsg = llm.requests.at(-1).body.messages.at(-1).content;
  assert.match(skillMsg, /^\/trip-report 3월 부산\n\n<skill name="trip-report">[\s\S]*보고서 대상: 3월 부산/);
  assert.match(llm.requests.at(-1).body.messages[0].content, /- trip-report: 출장 보고서를/);
  await shot('20-스킬');

  // 하위 에이전트: 두 일을 동시에 맡기고, 한 일을 펼쳐 볼 수 있으며, 대화 기록이 따로 저장된다
  await click('#new-chat');
  await type('input', '규정과 회의록을 나눠서 조사해 줘');
  await click('#submit');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '하위 에이전트 답변 끝');
  const subRows = await js(`[...document.querySelectorAll('#log details.tool')].map((d) => d.querySelector('.what').textContent + ':' + d.querySelector('.got').textContent)`);
  assert.equal(subRows[0], '하위 작업: 규정 조사:도구 1회');
  assert.match(subRows[1], /^하위 작업: 회의록 조사 \(checker\):도구 1회 · qwen-test$/, '에이전트 정의의 model 로 등록된 연결을 찾는다');
  await js(`document.querySelector('#log details.tool').open = true`);
  assert.match(await js(`document.querySelector('#log details pre').textContent`), /한 일:\n- 폴더 보기: 맨 위 \(\d+개\)[\s\S]*결과:\n조사 결과: 규정 폴더를/);
  await shot('21-하위에이전트');
  // 대화마다 딸린 폴더에는 하위 에이전트 기록(subagents)이나 파일 보관본(checkpoints)이 들어 있다
  const chatDirs = (await fs.readdir(path.join(data, 'conversations'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => path.join(data, 'conversations', d.name));
  const subDirs = [];
  for (const d of chatDirs) if ((await fs.readdir(d)).includes('subagents')) subDirs.push(d);
  assert.equal(subDirs.length, 1);
  assert.equal((await fs.readdir(path.join(subDirs[0], 'subagents'))).length, 2, '하위 에이전트 대화를 따로 저장한다');

  // 원격 MCP 서버(HTTP): 토큰 헤더를 암호화해 저장하고 연결한다
  const remote = await fakeHttpMcp({ token: 'remote-secret-token' });
  try {
    await click('#tools');
    await until(`document.getElementById('mcp-dlg').open`, 'MCP 창(원격)');
    await type('mcp-text', JSON.stringify({ mcpServers: { cloud: { type: 'http', url: remote.url, headers: { Authorization: 'Bearer remote-secret-token' } } } }));
    await click('#mcp-check');
    await until(`!document.getElementById('mcp-add').hidden`, '원격 서버 미리 보기');
    assert.match(await js(`document.getElementById('mcp-preview').textContent`), /원격 서버의 도구를 부르면[\s\S]*원격 서버: http:\/\/127\.0\.0\.1:\d+\/mcp \(HTTP\)[\s\S]*헤더: Authorization/);
    await click('#mcp-add');
    await until(`document.querySelectorAll('.srv .lamp.ready').length === 2`, '원격 MCP 연결');
    assert.match(await js(`document.getElementById('mcp-list').innerText`), /cloud[\s\S]*헤더: Authorization \(암호화해 저장\)/);
    await shot('9a-원격MCP');
    await click('#mcp-close');
    assert.match(await js(`document.getElementById('tools').textContent`), /2개 연결됨/);
    assert.ok(!(await fs.readFile(path.join(data, 'settings.json'), 'utf8')).includes('remote-secret-token'), '원격 서버 토큰을 평문으로 저장하지 않는다');
  } finally {
    await remote.close();
  }

  // 대화 목록을 폴더별로 묶고 접는다. 고른 보기는 설정에 남는다
  const dated = await js(`document.querySelectorAll('#chats .chat').length`);
  assert.equal(await js(`document.getElementById('chat-sort')`), null, '보기는 프로젝트별 하나다');
  assert.match(await js(`document.querySelector('#chats .chat .when').textContent`), /^(방금|\d+분 전)$/, '대화 줄에 마지막으로 쓴 때를 보인다');
  await until(`document.querySelector('#chats .group')`, '폴더별 목록');
  assert.deepEqual(await js(`[...document.querySelectorAll('#chats .group')].map((g) => g.querySelector('.name').textContent + ':' + g.querySelector('.n').textContent)`), [`총무팀 문서:${dated - 1}`, '폴더 없이 나눈 대화:1'], '연 폴더별로 묶고, 폴더를 닫고 나눈 대화는 맨 아래에 둔다');
  await shot('9b-폴더별');
  await click('#chats .group');
  await until(`document.querySelector('#chats .group.shut')`, '폴더 접기');
  assert.equal(await js(`document.querySelectorAll('#chats .chat').length`), 1, '접은 폴더의 대화만 숨긴다');
  assert.match(await fs.readFile(path.join(data, 'settings.json'), 'utf8'), /"foldedGroups"/, '접은 폴더는 설정에 남는다');
  await click('#chats .group');
  await until(`document.querySelectorAll('#chats .chat').length === ${dated}`, '폴더 펼치기');

  // 대화 이름 바꾸기: '이름'을 누르면 칸이 열리고, Esc 는 취소, Enter 는 저장. 목록 순서는 그대로다
  const order = await js(`[...document.querySelectorAll('#chats .chat .open')].map((b) => b.textContent)`);
  await js(`[...document.querySelectorAll('#chats .chat')].at(-1).querySelector('.ren').click()`);
  await until(`document.activeElement?.classList.contains('rename')`, '이름 칸');
  assert.equal(await js(`document.activeElement.value`), order.at(-1));
  const key = (k) => js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true }))`);
  await js(`document.activeElement.value = '취소할 이름'`);
  await key('Escape');
  await until(`!document.querySelector('#chats .rename')`, '이름 칸 닫기');
  assert.deepEqual(await js(`[...document.querySelectorAll('#chats .chat .open')].map((b) => b.textContent)`), order, 'Esc 는 바꾸지 않는다');
  await js(`[...document.querySelectorAll('#chats .chat')].at(-1).querySelector('.ren').click()`);
  await until(`document.activeElement?.classList.contains('rename')`, '이름 칸 다시 열기');
  await js(`document.activeElement.value = '  내가 붙인   이름 '`);
  await shot('9c-이름바꾸기');
  await key('Enter');
  await until(`[...document.querySelectorAll('#chats .chat .open')].some((b) => b.textContent === '내가 붙인 이름')`, '바꾼 이름');
  assert.deepEqual(await js(`[...document.querySelectorAll('#chats .chat .open')].map((b) => b.textContent)`), [...order.slice(0, -1), '내가 붙인 이름'], '목록 순서는 그대로다');
  assert.match(await js(`document.getElementById('status').textContent`), /대화 이름을 바꿨습니다/);

  // 대화 고정: 고정한 대화는 맨 위의 '고정' 묶음으로 올라가고, 풀면 제자리로 돌아간다
  const titles = () => js(`[...document.querySelectorAll('#chats .chat .open')].map((b) => b.textContent)`);
  await js(`[...document.querySelectorAll('#chats .chat')].at(-1).querySelector('.pin').click()`);
  await until(`document.querySelector('#chats h3.pinned')`, '고정 묶음');
  assert.equal((await titles())[0], '내가 붙인 이름', '고정한 대화가 맨 위에 온다');
  assert.equal(await js(`document.querySelectorAll('#chats .group').length`), 1, '고정한 대화는 원래 묶음에서 뺀다');
  assert.match(await fs.readFile(path.join(data, 'conversations', (await fs.readdir(path.join(data, 'conversations'))).find((f) => f.endsWith('.json'))), 'utf8'), /"messages"/);
  await shot('9d-고정');
  assert.equal(await js(`document.querySelector('#chats .chat .pin').textContent`), '고정 해제');
  await click('#chats .chat .pin');
  await until(`!document.querySelector('#chats h3.pinned')`, '고정 풀기');
  assert.deepEqual(await titles(), [...order.slice(0, -1), '내가 붙인 이름'], '풀면 제자리로 돌아간다');

  // 대화 메뉴와 보관함: ⋯ 를 누르면 메뉴가 열리고, 보관한 대화는 맨 아래의 접힌 보관함으로 간다
  const lastRow = `[...document.querySelectorAll('#chats .chat')].at(-1)`;
  assert.equal(await js(`${lastRow}.querySelector('.menu').hidden`), true);
  await js(`${lastRow}.querySelector('.more').click()`);
  await until(`document.querySelector('#chats .chat.menu-open .menu:not([hidden])')`, '대화 메뉴');
  assert.deepEqual(await js(`[...document.querySelectorAll('#chats .chat.menu-open .menu button')].map((b) => b.textContent)`), ['맨 위에 고정', '이름 바꾸기', '보관함에 넣기', '삭제']);
  await shot('9g-대화메뉴');
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await until(`!document.querySelector('#chats .chat.menu-open')`, 'Esc 로 메뉴 닫기');
  await js(`${lastRow}.querySelector('.arc').click()`);
  await until(`document.querySelector('#chats .group.archive.shut')`, '보관함');
  assert.equal(await js(`document.querySelector('#chats .group.archive').textContent`), '보관함1');
  assert.deepEqual(await titles(), order.slice(0, -1), '보관한 대화는 목록에서 빠진다');
  await click('#chats .group.archive');
  await until(`${lastRow}.querySelector('.open').textContent === '내가 붙인 이름'`, '보관함 펴기');
  assert.deepEqual(await js(`[...${lastRow}.querySelectorAll('.menu button')].map((b) => b.textContent)`), ['보관함에서 꺼내기', '이름 바꾸기', '삭제']);
  await shot('9h-보관함');
  await js(`${lastRow}.querySelector('.arc').click()`);
  await until(`!document.querySelector('#chats .group.archive')`, '보관함에서 꺼내기');
  assert.deepEqual(await titles(), [...order.slice(0, -1), '내가 붙인 이름']);

  // 프로젝트 묶음의 ＋ 로 그 폴더에서 새 대화를 시작한다
  await js(`[...document.querySelectorAll('#chats .group-new')].at(-1).click()`);
  await until(`document.getElementById('folder').textContent === '폴더 열기' && document.querySelector('.hello')`, '폴더 없이 새 대화');
  await click('#chats .group-new');
  await until(`document.getElementById('folder').textContent === '폴더: 총무팀 문서'`, '프로젝트에서 새 대화');
  assert.ok(await js(`Boolean(document.querySelector('.hello'))`));

  // 문서 형식: PDF 와 xlsx 를 실제로 읽는다(포장된 앱에서 라이브러리 경로가 깨지지 않았는지)
  await click('#new-chat');
  await type('input', '형식별로 읽어 줘');
  await click('#submit');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '문서 형식 답변 끝');
  assert.equal(await js(`document.querySelectorAll('#log .fail').length`), 0, 'PDF·xlsx 읽기 실패');
  assert.match(await js(`document.getElementById('log').innerText`), /Lodging limit is 120 USD/);

  // 답하는 동안 적은 질문은 맡아 두었다가 답이 끝나면 이어서 보낸다
  await click('#new-chat');
  await type('input', '길게 미리 적기');
  await click('#submit');
  await until(`document.getElementById('status').textContent === '답변을 쓰고 있습니다'`, '긴 답변 시작');
  assert.equal(await js(`document.getElementById('submit').textContent`), '멈추기');
  await type('input', '다시 물음 취소할 것');
  assert.equal(await js(`document.getElementById('submit').textContent`), '다음에 보내기');
  await click('#submit');
  await until(`!document.getElementById('queued').hidden`, '미리 적은 질문');
  assert.match(await js(`document.getElementById('queued').textContent`), /답이 끝나면 보냅니다다시 물음 취소할 것취소/);
  assert.equal(await js(`document.getElementById('input').value`), '');
  assert.equal(await js(`document.getElementById('submit').textContent`), '멈추기');
  await click('#queued button');
  assert.equal(await js(`document.getElementById('input').value`), '다시 물음 취소할 것', '취소하면 입력 칸에 돌려놓는다');
  assert.ok(await js(`document.getElementById('queued').hidden`));
  await type('input', '다시 물음 미리 적은 것');
  await js(`document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  await until(`!document.getElementById('queued').hidden`, 'Enter 로 미리 적기');
  await shot('9e-미리적기');
  await until(`/새 답 \\d+: 다시 물음 미리 적은 것/.test(document.getElementById('log').innerText)`, '미리 적은 질문에 답함', 30_000);
  assert.ok(await js(`document.getElementById('queued').hidden`));
  assert.equal(await js(`document.querySelectorAll('#log .user').length`), 2);

  // 계획 먼저 보기: 켜고 보내면 파일을 바꾸지 않고 계획만 낸다. "이 계획대로 진행"을 누르면 실행한다
  await click('#chats .group-new');
  await until(`document.getElementById('folder').textContent === '폴더: 총무팀 문서' && document.querySelector('.hello')`, '프로젝트의 새 대화');
  assert.ok(await js(`document.getElementById('model-pick').hidden`), '연결이 하나면 연결 고르기를 숨긴다');
  await click('#plan');
  assert.equal(await js(`document.getElementById('plan').getAttribute('aria-pressed')`), 'true');
  await type('input', '설정 파일을 만들어 줘');
  await click('#submit');
  await until(`document.querySelector('.plan-go')`, '계획');
  assert.match(await js(`document.getElementById('log').innerText`), /설정\.txt 를 만듭니다/);
  assert.match(await js(`document.getElementById('status').textContent`), /계획을 냈습니다/);
  const planReq = llm.requests.findLast((r) => r.body.messages[0].content.includes('지금은 계획 단계입니다')).body;
  assert.ok(planReq.tools.some((t) => t.function.name === 'read_document') && !planReq.tools.some((t) => ['write_file', 'edit_file', 'run_command'].includes(t.function.name)), '계획 단계에는 읽기 도구만 준다');
  await assert.rejects(fs.stat(path.join(work, '설정.txt')), '계획 단계에서는 파일을 만들지 않는다');
  await shot('9i-계획먼저');
  await click('.plan-go');
  await until(`document.querySelector('.approve') || document.querySelector('.changes')`, '계획 실행');
  if (await js(`Boolean(document.querySelector('.approve'))`)) await click('.approve .btn.primary');
  await until(`document.querySelector('.changes') && document.getElementById('status').textContent === '다 했습니다'`, '계획대로 실행 끝');
  assert.equal(await js(`document.getElementById('plan').getAttribute('aria-pressed')`), 'false', '진행하면 계획 먼저 보기가 꺼진다');
  assert.ok(!(await js(`Boolean(document.querySelector('.plan-go'))`)));
  assert.equal(await fs.readFile(path.join(work, '설정.txt'), 'utf8'), '모드=1\n');

  // 답이 바꾼 파일을 알리고, 코드 블록에는 복사 단추가 붙고, 문맥 사용량을 보인다
  assert.equal(await js(`document.querySelector('.changes .what').textContent`), '바꾼 파일 1개: 설정.txt');
  assert.equal(await js(`document.querySelectorAll('#log > .answer .code .code-copy').length`), 1);
  assert.equal(await js(`document.querySelector('#log > .answer .code pre').textContent.trim()`), '모드=1');
  assert.match(await js(`document.getElementById('usage').textContent`), /^문맥 \d+% · 입력 /);
  assert.match(await js(`document.getElementById('usage').title`), /문맥 길이 32,768 토큰 중[\s\S]*45%를 넘으면/);
  // 질문을 고칠 때는 지워질 답이 바꾼 파일도 되돌릴지 고를 수 있다
  await js(`[...document.querySelectorAll('.user .edit-q')].at(-1).click()`);
  assert.match(await js(`document.querySelector('.edit-box .undo-pick').textContent`), /바꾼 파일 1개도 바꾸기 전으로 되돌리기/);
  assert.equal(await js(`document.querySelector('.edit-box .undo-pick input').checked`), false, '고르지 않으면 파일은 그대로 둔다');
  await js(`document.querySelector('.edit-box .quiet').click()`);
  await shot('9j-바꾼파일');
  // 되돌리기: 한 번 더 눌러 확인하면 만든 파일이 지워진다
  await click('.changes .undo');
  assert.equal(await js(`document.querySelector('.changes .undo').textContent`), '정말 되돌리기');
  assert.ok(await fs.stat(path.join(work, '설정.txt')));
  await click('.changes .undo');
  await until(`!document.querySelector('.changes') && document.querySelector('.undo-note')`, '되돌리기');
  assert.equal(await js(`document.querySelector('.undo-note').textContent`), '바꾸기 전으로 되돌렸습니다: 설정.txt');
  await assert.rejects(fs.stat(path.join(work, '설정.txt')), '만든 파일을 지운다');
  await shot('9k-되돌리기');

  // 알림: 계획을 냈을 때와 답이 끝났을 때 알린다(시험에서는 파일에 적는다). 설정에서 끌 수 있다
  const notes = (await fs.readFile(path.join(base, 'notify.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(notes.some((x) => x.title.startsWith('계획을 냈습니다: ') && x.body.includes('설정.txt 를 만듭니다')));
  assert.ok(notes.some((x) => x.title.startsWith('답이 끝났습니다: ')));
  assert.ok(notes.some((x) => x.title.startsWith('승인을 기다립니다: ')));
  assert.ok(!notes.some((x) => x.title.includes('멈')), '사용자가 멈춘 답은 알리지 않는다');
  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open`, '도구 창(알림)');
  assert.equal(await js(`document.getElementById('notify-on').checked`), true, '알림은 기본으로 켠다');
  await click('#notify-on');
  await until(`window.pixel.state().then((r) => r.value.notify === false)`, '알림 끄기');
  await click('#notify-on');
  await until(`window.pixel.state().then((r) => r.value.notify === true)`, '알림 켜기');
  await click('#mcp-close');

  // 글자 크기: Ctrl 과 +, 0 으로 바꾸고 설정에 남긴다
  const zoomKey = (k) => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ctrlKey: true, bubbles: true, cancelable: true }))`);
  await zoomKey('=');
  await until(`document.getElementById('status').textContent === '글자 크기 110%'`, '글자 크게');
  assert.equal(JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8')).zoom, 1.1);
  await zoomKey('0');
  await until(`document.getElementById('status').textContent === '글자 크기 100%'`, '글자 크기 원래대로');

  // 픽셀 가드: 포트를 저장하고, 연결 설정에서 목적지를 고르면 가드를 거쳐 보낸다. 가드가 막거나 꺼지면 그 안내를 보여 준다
  const guard = await fakeGuard({ main: `${llm.url}/v1` });
  try {
    const savedGuard = async () => JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8'));
    await click('#tools');
    await until(`document.getElementById('mcp-dlg').open`, '도구 창(가드)');
    await type('guard-port', String(guard.port));
    await click('#guard-save');
    await until(`/켜져 있습니다.*목적지: main/.test(document.getElementById('guard-state').textContent)`, '가드 상태');
    assert.equal(await js(`document.getElementById('guard-start').hidden`), true, '켜져 있으면 켜기 단추를 숨긴다');
    assert.equal((await savedGuard()).guard.port, guard.port);
    await type('guard-path', path.join(base, '없는 가드'));
    await click('#guard-save');
    await until(`document.getElementById('guard-state').textContent.includes('위치를 찾을 수 없습니다')`, '없는 위치 거절');
    await click('#mcp-close');

    await click('#server');
    await until(`document.getElementById('settings').open`, '연결 창(가드)');
    assert.equal(await js(`document.getElementById('f-guard').checked`), false, '기본은 가드를 거치지 않는다');
    await click('#f-guard');
    await until(`document.getElementById('guard-note').textContent.includes('가드의 목적지 "main"(내부)로 보냅니다')`, '주소가 같은 목적지 찾기');
    await shot('9l-가드연결');
    // Claude API 연결에서도 가드를 켤 수 있다. 주소는 /v1 을 붙여서 대조한다
    const setKind = (k) => js(`(() => { const s = document.getElementById('f-kind'); s.value = '${k}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await setKind('anthropic');
    await until(`!document.getElementById('f-guard').disabled && document.getElementById('f-guard').checked && document.getElementById('guard-note').textContent.includes('가드의 목적지 "main"')`, 'Claude 연결의 가드 안내');
    await setKind('openai');
    await until(`document.getElementById('guard-note').textContent.includes('가드의 목적지 "main"(내부)로 보냅니다')`, '연결 종류 되돌리기');
    await click('#save');
    await until(`!document.getElementById('settings').open`, '가드 연결 저장(가드를 거쳐 시험)');
    const mine = (await savedGuard()).profiles.find((p) => p.model === 'qwen-test');
    assert.equal(mine.guard, true);
    assert.equal(new URL(mine.baseUrl).origin, llm.url, '저장한 서버 주소는 실제 주소 그대로 둔다');
    assert.ok(guard.seen.length > 0 && guard.seen.every((x) => x.client === 'pixel-desktop' && x.upstream === 'main'), '연결 시험도 가드를 거친다');
    await until(`document.getElementById('guard-badge').textContent === '가드 경유' && !document.getElementById('guard-badge').hidden`, '창 위쪽의 가드 표시');

    await click('#new-chat');
    const seen = guard.seen.length;
    await type('input', '다시 물음 가드 경유');
    await click('#submit');
    await until(`document.getElementById('log').innerText.includes('다시 물음 가드 경유') && document.getElementById('status').textContent === '다 했습니다'`, '가드를 거친 답');
    assert.ok(guard.seen.slice(seen).some((x) => x.path === '/v1/chat/completions'));
    assert.equal(await js(`document.querySelector('#log .tail .guard-by').textContent`), '가드 경유');
    assert.match(await js(`document.querySelector('#log .tail .guard-by').title`), /기록 번호: rec-\d+/);
    await type('input', '다시 물음 내부로돌려');
    await click('#submit');
    await until(`[...document.querySelectorAll('#log .tail .guard-by')].some((e) => e.textContent === '가드가 내부 모델(inner)로 돌림')`, '내부 모델로 돌린 답 표시');

    const direct = llm.requests.length;
    await type('input', '다시 물음 차단어');
    await click('#submit');
    await until(`[...document.querySelectorAll('.problem')].some((e) => e.textContent.includes('픽셀 가드가 이 요청을 차단했습니다') && /가드 기록 번호: rec-[0-9]+/.test(e.textContent))`, '가드의 차단 안내와 기록 번호');
    assert.equal(llm.requests.length, direct, '차단된 요청은 모델에 가지 않는다');
    await shot('9m-가드차단');

    await guard.close();
    await type('input', '다시 물음 가드 꺼짐');
    await click('#submit');
    await until(`[...document.querySelectorAll('.problem')].some((e) => e.textContent.includes('픽셀 가드가 꺼져 있습니다'))`, '가드가 꺼졌을 때의 안내');
    assert.equal(llm.requests.length, direct, '가드가 꺼지면 실제 주소로 돌려 보내지 않는다');
    await until(`document.getElementById('guard-badge').textContent === '가드 꺼짐' && document.getElementById('guard-badge').classList.contains('warn')`, '꺼진 가드 표시');

    // 다음 단계를 위해 가드를 거치지 않게 되돌린다
    await click('#server');
    await until(`document.getElementById('guard-note').textContent.includes('픽셀 가드가 꺼져 있습니다')`, '꺼진 가드 안내');
    assert.equal(await js(`document.getElementById('f-guard').checked`), true);
    await click('#f-guard');
    await click('#save');
    await until(`!document.getElementById('settings').open`, '가드 끄고 저장');
    assert.equal((await savedGuard()).profiles.find((p) => p.model === 'qwen-test').guard, false);
    await until(`document.getElementById('guard-badge').hidden`, '가드 표시 숨기기');
    await js(`{ const d = document.querySelector('.chat.on .del'); d.click(); d.click(); }`);
    await until(`!document.querySelector('.user')`, '가드 대화 지우기');
  } finally {
    await guard.close().catch(() => {});
  }

  // 제목 자동 짓기: 연결 설정에서 켜면 첫 답이 끝난 뒤 모델이 지은 제목이 목록에 나온다
  await click('#server');
  await click('#f-autotitle');
  await click('#save');
  await until(`!document.getElementById('settings').open`, '제목 짓기 켜기');
  await click('#new-chat');
  await type('input', '다시 물음 제목 시험');
  await click('#submit');
  await until(`[...document.querySelectorAll('#chats .chat .open')].some((b) => b.textContent === '픽셀이 지은 제목')`, '지은 제목');
  assert.ok(!(await titles()).includes('다시 물음 제목 시험'));
  await click('#server');
  await click('#f-autotitle');
  await click('#save');
  await until(`!document.getElementById('settings').open`, '제목 짓기 끄기');

  // 에이전트 만들기: 창에서 만들고, 고치고, 지운다. 파일은 앱의 에이전트 폴더에 Claude Code 형식으로 남는다
  await click('#tools');
  await until(`document.getElementById('mcp-dlg').open`, '도구 창');
  await click('#agent-new');
  await type('a-name', 'Doc Checker');
  await type('a-desc', '규정 문서에서 한도를 찾을 때');
  await type('a-prompt', '당신은 규정 담당자입니다.\n한도를 표로 정리합니다.');
  await click('#agent-save');
  await until(`document.getElementById('agent-result').textContent.includes('영문 소문자')`, '이름 확인');
  await type('a-name', 'doc-checker');
  await click('#a-all');
  assert.equal(await js(`document.getElementById('a-tool-box').hidden`), false);
  await click('#agent-save');
  await until(`document.getElementById('agent-result').textContent.includes('하나 이상')`, '도구 확인');
  await click('#a-tools [data-group="read"]');
  await type('a-extra', 'fake__move_file');
  await js(`document.getElementById('agent-form').scrollIntoView({ block: 'center' })`);
  await shot('9f-에이전트만들기');
  await click('#agent-save');
  await until(`document.getElementById('agent-form').hidden`, '에이전트 저장');
  assert.match(await js(`document.getElementById('agent-list').innerText`), /doc-checker[\s\S]*규정 문서에서 한도를 찾을 때[\s\S]*도구 5개 · 앱/);
  assert.equal(await fs.readFile(path.join(data, 'agents', 'doc-checker.md'), 'utf8'), '---\nname: doc-checker\ndescription: 규정 문서에서 한도를 찾을 때\ntools: list_files, find_files, search_text, read_document, fake__move_file\n---\n\n당신은 규정 담당자입니다.\n한도를 표로 정리합니다.\n');
  await js(`[...document.querySelectorAll('#agent-list .tool')].find((r) => r.textContent.includes('doc-checker')).querySelector('button').click()`);
  await until(`!document.getElementById('agent-form').hidden && document.getElementById('a-name').value === 'doc-checker'`, '에이전트 고치기');
  assert.equal(await js(`document.querySelector('#a-tools [data-group="read"]').checked`), true);
  assert.equal(await js(`document.getElementById('a-extra').value`), 'fake__move_file');
  assert.equal(await js(`document.getElementById('a-all').checked`), false);
  await type('a-name', 'limit-finder');
  await js(`document.getElementById('a-model').value = 'qwen-test'`);
  await click('#agent-save');
  await until(`document.getElementById('agent-form').hidden`, '고친 에이전트 저장');
  assert.deepEqual((await fs.readdir(path.join(data, 'agents'))).sort(), ['checker.md', 'limit-finder.md'], '이름을 바꾸면 옛 파일을 지운다');
  assert.match(await fs.readFile(path.join(data, 'agents', 'limit-finder.md'), 'utf8'), /model: qwen-test/);
  // 저장할 곳을 "이 프로젝트만"으로 바꾸면 열린 폴더의 .claude/agents 로 옮긴다
  const openLimit = () => js(`[...document.querySelectorAll('#agent-list .tool')].find((r) => r.textContent.includes('limit-finder')).querySelector('button').click()`);
  await openLimit();
  await until(`!document.getElementById('agent-form').hidden && document.getElementById('a-scope').value === 'app'`, '옮길 에이전트');
  assert.match(await js(`document.getElementById('a-scope').textContent`), /이 프로젝트만 \(총무팀 문서/);
  await js(`document.getElementById('a-scope').value = 'folder'`);
  await click('#agent-save');
  await until(`document.getElementById('agent-form').hidden`, '프로젝트로 옮기기');
  assert.deepEqual(await fs.readdir(path.join(data, 'agents')), ['checker.md']);
  assert.deepEqual(await fs.readdir(path.join(work, '.claude', 'agents')), ['limit-finder.md']);
  assert.match(await js(`document.getElementById('agent-list').innerText`), /limit-finder[\s\S]*열린 폴더/);
  await openLimit();
  await until(`!document.getElementById('agent-form').hidden && document.getElementById('a-scope').value === 'folder'`, '지울 에이전트');
  await click('#agent-delete');
  await click('#agent-delete');
  await until(`!document.getElementById('agent-list').innerText.includes('limit-finder')`, '에이전트 지우기');
  assert.deepEqual(await fs.readdir(path.join(work, '.claude', 'agents')), []);
  await click('#mcp-close');

  // 예약 실행: 창에서 만들고, 작업 스케줄러에 등록하고, 지금 실행과 작업 스케줄러 실행(두 번째 실행 → 켜진 앱이 받음)을 해 본다
  if (winTasks.supported()) {
    const settings = async () => JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8'));
    await click('#sched');
    await until(`document.getElementById('sched-dlg').open`, '예약 창');
    assert.match(await js(`document.getElementById('sched-list').textContent`), /아직 예약이 없습니다/);
    await type('s-name', '메모 남기기');
    await type('s-prompt', '예약 기록을 남겨 줘');
    await type('s-repeat', 'weekly');
    assert.equal(await js(`document.getElementById('s-days').hidden`), false, '매주를 고르면 요일 칸을 보인다');
    await js(`document.querySelector('#s-days input[value="3"]').click()`);
    await type('s-time', '06:30');
    await click('#sched-save');
    await until(`document.getElementById('sched-result').textContent.startsWith('저장했습니다')`, '예약 저장');
    assert.match(await js(`document.getElementById('sched-list').textContent`), /메모 남기기매주 월·수 06:30 · 다음 /);
    let [sc] = (await settings()).schedules;
    assert.equal(sc.folder, work, '예약 폴더는 지금 연 폴더로 채운다');
    assert.equal(sc.auto, false);
    assert.ok((await winTasks.listTasks('PixelDesktopTest')).includes(sc.id), '작업 스케줄러에 등록');
    await shot('10-예약');

    await js(`[...document.querySelectorAll('#sched-list button')].find((b) => b.textContent === '지금 실행').click()`);
    await until(`document.getElementById('sched-list').textContent.includes('마침')`, '지금 실행');
    assert.match(await js(`document.getElementById('sched-list').textContent`), /건너뛴 도구 1개/, '승인 없이 실행을 끄면 승인이 필요한 도구를 건너뛴다');
    assert.match(await js(`document.getElementById('sched').textContent`), /켜진 예약 1개/);
    [sc] = (await settings()).schedules;
    assert.equal(sc.last.status, 'done');
    assert.deepEqual(sc.last.skipped, ['run_command']);
    const firstChat = sc.last.chatId;
    await js(`[...document.querySelectorAll('#sched-list button')].find((b) => b.textContent === '결과 보기').click()`);
    await until(`!document.getElementById('sched-dlg').open && document.querySelectorAll('.user').length === 1`, '결과 보기');
    assert.match(await js(`document.getElementById('log').innerText`), /예약 기록을 남겨 줘[\s\S]*예약 끝/);
    assert.match(await js(`document.getElementById('chats').textContent`), /\[예약\] 메모 남기기/);

    // 고쳐서 승인 없이 실행을 켜고, 작업 스케줄러로 실행한다. 두 번째 실행은 켜진 앱이 받아 처리한다
    await click('#sched');
    await until(`document.getElementById('sched-dlg').open`, '예약 창 다시');
    await js(`[...document.querySelectorAll('#sched-list button')].find((b) => b.textContent === '고치기').click()`);
    assert.equal(await js(`document.getElementById('s-prompt').value`), '예약 기록을 남겨 줘');
    await js(`document.getElementById('s-auto').click()`);
    await click('#sched-save');
    await until(`document.getElementById('sched-result').textContent.startsWith('저장했습니다')`, '예약 고치기');
    await winTasks.runTask('PixelDesktopTest', sc.id);
    for (let i = 0; i < 150 && (await settings()).schedules[0].last.chatId === firstChat; i++) await sleep(200);
    [sc] = (await settings()).schedules;
    assert.notEqual(sc.last.chatId, firstChat, '작업 스케줄러 실행으로 새 대화');
    assert.equal(sc.last.status, 'done');
    assert.deepEqual(sc.last.skipped, []);
    assert.match(await fs.readFile(path.join(data, 'conversations', `${sc.last.chatId}.json`), 'utf8'), /예약 끝: [^"]*yeyak-ok/, '승인 없이 실행을 켜면 명령을 실행한다');
    await until(`document.getElementById('sched-list').textContent.includes('건너뛴') === false && document.getElementById('sched-list').textContent.includes('마침')`, '목록 갱신');

    await js(`window.confirm = () => true; [...document.querySelectorAll('#sched-list button')].find((b) => b.textContent === '지우기').click()`);
    await until(`document.getElementById('sched-list').textContent.includes('아직 예약이 없습니다')`, '예약 지우기');
    assert.ok(!(await winTasks.listTasks('PixelDesktopTest')).includes(sc.id), '작업 스케줄러에서도 지운다');
    await click('#sched-close');
  }

  // 인터넷 작업: 브라우저 창(시험에서는 창 없이)을 열고, 승인을 거쳐 입력하고 검색 결과를 읽는다
  if (findBrowser()) {
    await click('#new-chat');
    await type('input', '사내 포털에서 출장비를 검색해 줘');
    await click('#submit');
    await until(`document.querySelector('.approve')?.textContent.includes('브라우저 창에서 이 주소를 엽니다')`, '브라우저 열기 승인');
    assert.match(await js(`document.querySelector('.approve pre').textContent`), /127\.0\.0\.1/);
    await click('.approve .btn.primary');
    await until(`document.querySelector('.approve')?.textContent.includes('검색어 칸')`, '브라우저 입력 승인', 30_000);
    assert.match(await js(`document.querySelector('.approve').textContent`), /입력 칸에 이 글을 넣습니다\(넣은 뒤 Enter\)[\s\S]*출장비/);
    await shot('11-브라우저승인');
    await click('.approve .btn:not(.primary)'); // 항상 허용
    await until(`document.getElementById('status').textContent === '다 했습니다'`, '브라우저 답변 끝', 30_000);
    assert.match(await js(`document.getElementById('log').innerText`), /포털 검색: 검색 결과: 출장비 3건/);
    assert.match(await fs.readFile(path.join(data, 'settings.json'), 'utf8'), /"browser":\s*"auto"/, '항상 허용은 브라우저 조작 전체에 적용한다');
    assert.ok(await js(`[...document.querySelectorAll('#log .tool .what')].some((x) => x.textContent === '브라우저 입력: 검색어 칸 (Enter)')`));
  }

  // 첨부: 입력 칸에 이미지를 붙여 넣고 보내면 모델에 이미지가 가고, 대화에 미리보기가 남는다
  await click('#new-chat');
  await js(`{ const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' })); document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }`);
  await until(`document.querySelectorAll('#attached .chip.image').length === 1`, '붙여 넣은 이미지');
  assert.match(await js(`document.querySelector('#attached .chip').textContent`), /붙여넣은 이미지\.png/);
  await until(`document.querySelector('#attached .chip img')?.src.startsWith('data:image/png')`, '첨부 미리보기');
  await type('input', '이 그림 설명해 줘');
  await click('#submit');
  await until(`document.getElementById('status').textContent === '다 했습니다'`, '이미지 질문 답');
  assert.match(await js(`document.getElementById('log').innerText`), /그림을 봤습니다/);
  assert.ok(await js(`document.getElementById('attached').hidden`), '보낸 뒤에는 첨부 칸을 비운다');
  const sentPic = llm.requests.at(-1).body.messages.at(-1).content;
  assert.ok(Array.isArray(sentPic) && sentPic[1].image_url.url.startsWith('data:image/png;base64,'));
  await until(`document.querySelector('.user .user-files .chip.image img')?.src.startsWith('data:')`, '대화의 이미지 미리보기');
  await shot('7b-이미지첨부');
  // 지우면 첨부 파일도 지운다
  assert.equal((await fs.readdir(path.join(data, 'attachments'))).length, 1);
  await js(`{ const d = document.querySelector('.chat.on .del'); d.click(); d.click(); }`);
  await until(`!document.querySelector('.user')`, '첨부한 대화 지우기');
  await sleep(300);
  assert.equal((await fs.readdir(path.join(data, 'attachments'))).length, 0);

  // Claude API(Anthropic 형식) 연결: 종류를 고르고, 시험하고, 생각과 도구 호출을 거쳐 답한다
  const claude = await fakeAnthropic((b) => {
    if (b.tools?.[0]?.name === 'get_office_code') return { calls: [['get_office_code', { office: '서울' }]] };
    if (b.messages.at(-1).content.some((x) => x.type === 'tool_result')) return { thinking: '규정 폴더가 보인다', text: '클로드가 폴더를 확인했습니다.' };
    if (!b.tools) return { text: '확인' };
    return { thinking: '폴더부터 본다', calls: [['list_files', {}]] };
  });
  try {
    await click('#server');
    await until(`document.getElementById('settings').open`, '연결 창(Claude)');
    await js(`[...document.querySelectorAll('#profile-tabs button')].at(-1).click()`);
    await js(`[...document.querySelectorAll('#presets button')].find((b) => b.textContent === 'Claude').click()`);
    assert.equal(await js(`document.getElementById('f-kind').value`), 'anthropic', 'Claude 버튼은 API 형식을 Anthropic 으로 바꾼다');
    assert.equal(await js(`document.getElementById('f-url').value`), 'https://api.anthropic.com');
    assert.match(await js(`document.getElementById('result').textContent`), /Console에서 발급한 API 키/);
    await type('f-url', claude.url);
    await type('f-key', 'sk-ant-test');
    await click('#load-models');
    await until(`document.getElementById('f-model').value === 'claude-test'`, 'Claude 모델 불러오기');
    assert.equal(await js(`document.getElementById('f-ctx').value`), '1000000');
    await click('#test');
    await until(`document.getElementById('result').textContent.includes('도구 호출도 됩니다')`, 'Claude 연결 시험');
    await shot('2b-Claude연결');
    await click('#f-autotitle'); // 아래에서 요청 수를 세므로 제목 짓기는 끈다
    await click('#save');
    await until(`!document.getElementById('settings').open`, 'Claude 저장');
    const saved = await fs.readFile(path.join(data, 'settings.json'), 'utf8');
    assert.match(saved, /"kind":\s*"anthropic"/);
    assert.ok(!saved.includes('sk-ant-test'), 'Claude API 키를 평문으로 저장하지 않는다');

    await click('#new-chat');
    await type('input', '클로드로 폴더를 봐 줘');
    await click('#submit');
    await until(`document.getElementById('status').textContent === '다 했습니다'`, 'Claude 답변 끝');
    const log = await js(`document.getElementById('log').innerText`);
    assert.match(log, /클로드가 폴더를 확인했습니다/);
    assert.ok(await js(`document.querySelectorAll('#log details.think').length >= 1`), '생각 요약을 보여 준다');
    const posts = claude.requests.filter((q) => q.body?.messages.some((m) => JSON.stringify(m).includes('클로드로')));
    assert.equal(posts.length, 2);
    assert.match(posts[1].body.messages[1].content[0].signature, /^sig-/, '포장된 앱에서도 생각 블록을 서명째 돌려보낸다');
    await shot('2c-Claude답변');
    // 연결이 둘이면 위쪽에서 바로 바꿀 수 있고, 답 아래에 어느 연결이 쓴 답인지 보인다
    assert.equal(await js(`document.getElementById('model-pick').hidden`), false);
    assert.equal(await js(`document.getElementById('model-pick').options.length`), 2);
    assert.equal(await js(`[...document.querySelectorAll('#log .tail .by')].at(-1).textContent`), 'claude-test');
    await js(`{ const s = document.getElementById('model-pick'); s.value = s.options[0].value; s.dispatchEvent(new Event('change')); }`);
    await until(`document.getElementById('status').textContent.endsWith('연결이 답합니다')`, '연결 바꾸기');
    assert.equal(await js(`window.pixel.state().then((r) => r.value.profiles.find((p) => p.id === r.value.activeProfile).model)`), 'qwen-test');
  } finally {
    await claude.close();
  }

  await cdp('Emulation.setDeviceMetricsOverride', { width: 720, height: 520, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  assert.ok(await js(`document.documentElement.scrollWidth <= innerWidth`), '가장 작은 창에서 가로로 넘치지 않는다');
  assert.ok(await js(`document.getElementById('composer').getBoundingClientRect().bottom <= innerHeight`), '가장 작은 창에서도 입력 칸이 보인다');
  await shot('8-작은창');
  assert.deepEqual(problems, [], '화면 오류');
  console.log('앱 점검 통과');
} catch (e) {
  console.error(e, output.slice(-1500));
  process.exitCode = 1;
} finally {
  ws?.close();
  await winTasks.removeFolder('PixelDesktopTest').catch(() => {});
  if (findBrowser()) await new Browser({ dir: path.join(data, 'browser'), headless: true }).quit().catch(() => {});
  site.close();
  const gone = new Promise((r) => app.once('exit', r));
  app.kill();
  await Promise.race([gone, sleep(3000)]);
  await llm.close();
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((e) => console.error('임시 폴더를 지우지 못했습니다:', e.message));
}
