// CLI(pixel)를 가짜 LLM 서버로 처음부터 끝까지 점검한다: node tests/cli-check.mjs
// 포장된 앱으로 점검: PIXEL_APP_EXE=dist/win-unpacked/PixelDesktop.exe node tests/cli-check.mjs (앱 실행 파일의 Node 모드로 실행)
// 임시 폴더만 쓰므로 실제 설정과 대화는 건드리지 않는다.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import readline from 'node:readline';
import { fakeLlm } from './fake-llm.js';
import { dpapiAvailable, protect } from '../src/core/secret.js';
import { Browser, findBrowser } from '../src/core/browser.js';

const APP = process.env.PIXEL_APP_EXE ? path.resolve(process.env.PIXEL_APP_EXE) : null;
const CLI = APP ? path.join(path.dirname(APP), 'resources', 'app', 'src', 'cli', 'pixel.js') : path.join(import.meta.dirname, '..', 'src', 'cli', 'pixel.js');
const RUNNER = APP || process.execPath;
const data = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-cli-data-'));
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-cli-work-'));
await fs.writeFile(path.join(work, '메모.txt'), '회의는 3시입니다.\n');

const llm = await fakeLlm((b) => {
  const last = b.messages.at(-1);
  if (b.messages[0].content.includes('대화 기록을 요약하는 도우미')) return { text: '요약: 인사를 나눴다' };
  if (b.messages[0].content.includes('지금은 계획 단계입니다')) return { text: '계획: 1. 메모를 읽습니다 2. 결과를 씁니다' };
  const users = b.messages.filter((m) => m.role === 'user');
  const q = users.at(-1).content;
  if (typeof last.content === 'string' && last.content.includes('<attachment name="메모.txt">')) return { text: `첨부를 읽었습니다: ${/회의는 \d시/.exec(last.content)[0]}` };
  if (Array.isArray(last.content)) return { text: `이미지 ${last.content.length - 1}장을 받았습니다.` };
  if (last.role === 'tool') return { text: `도구 결과를 봤습니다: ${String(last.content).slice(0, 40)}` };
  if (q.includes('기록')) return { text: `질문 ${users.length}개를 받았습니다.` };
  if (q.includes('메모')) return { calls: [['read_document', { path: '메모.txt' }]] };
  if (q.includes('웹 페이지')) return { calls: [['browser_open', { url: `${llm.url}/v1/models` }]] };
  if (q.includes('쓰기')) return { calls: [['write_file', { path: '결과.txt', content: '완료' }]] };
  return { reasoning: '인사한다.', text: '안녕하세요, 픽셀입니다.' };
});

const keyEnc = dpapiAvailable() ? await protect('sk-cli-secret') : undefined;
await fs.writeFile(
  path.join(data, 'settings.json'),
  JSON.stringify({
    profiles: [
      { id: 'p1', name: '가짜', baseUrl: `${llm.url}/v1`, model: 'qwen-test', kind: 'openai', contextTokens: 32768, caps: null, keyEnc },
      { id: 'p2', name: '둘째', baseUrl: `${llm.url}/v1`, model: 'other-model', kind: 'openai', contextTokens: 32768, caps: null },
    ],
    activeProfile: 'p1',
    mcp: [],
    builtin: {},
  }),
);
// 훅이 CLI 에서 온 것인지 알 수 있는지 본다
const hookOut = path.join(work, 'hook.jsonl');
const hookScript = path.join(data, 'hook.js');
await fs.writeFile(hookScript, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').appendFileSync(${JSON.stringify(hookOut)}, JSON.stringify({...JSON.parse(s), env: process.env.PIXEL_CLI})+'\\n'))`);
await fs.writeFile(path.join(data, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node "${hookScript}"` }] }] } }));

const env = { ...process.env, PIXEL_DESKTOP_DATA: data, NO_COLOR: '1', PIXEL_BROWSER_HEADLESS: '1', ...(APP ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
function run(args, { input } = {}) {
  return new Promise((resolve) => {
    const p = spawn(RUNNER, [CLI, ...args], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.stdin.end(input ?? '');
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

try {
  // 1. 한 번 묻기
  let r = await run(['-p', '안녕']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), '안녕하세요, 픽셀입니다.', '-p 는 답만 출력한다(생각 과정은 빼고)');
  if (keyEnc) assert.equal(llm.requests.at(-1).auth, 'Bearer sk-cli-secret', 'DPAPI 로 저장한 키를 풀어 쓴다');
  const hook = JSON.parse((await fs.readFile(hookOut, 'utf8')).trim().split('\n').at(-1));
  assert.equal(hook.app, 'pixel-cli');
  assert.equal(hook.env, '1');
  assert.equal(path.resolve(hook.cwd), path.resolve(work), '지금 폴더가 작업 폴더다');

  // 2. 읽기 도구는 묻지 않고 쓴다, json 출력
  r = await run(['-p', '메모 요약', '--output-format', 'json']);
  const j = JSON.parse(r.stdout);
  assert.equal(j.status, 'done');
  assert.match(j.text, /회의는 3시/);

  // 3. 승인이 필요한 도구: 그냥은 거부, --yes 면 실행
  r = await run(['-p', '파일 쓰기']);
  assert.match(r.stderr, /승인이 필요한 도구를 실행하지 않았습니다/);
  await assert.rejects(fs.stat(path.join(work, '결과.txt')));
  r = await run(['-p', '파일 쓰기', '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await fs.readFile(path.join(work, '결과.txt'), 'utf8'), '완료');

  // 3-1. 브라우저 조작도 승인이 필요하고, 끝나면 브라우저 연결을 끊고 끝난다(창은 남는다)
  if (findBrowser()) {
    r = await run(['-p', '웹 페이지 열어 줘']);
    assert.match(r.stderr, /승인이 필요한 도구를 실행하지 않았습니다: browser_open/);
    r = await run(['-p', '웹 페이지 열어 줘', '--yes']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /도구 결과를 봤습니다: 주소: http:\/\/127\.0\.0\.1/);
  }

  // 3b. @경로로 파일과 이미지를 붙인다. 없는 경로(메일 주소)는 글로 둔다
  await fs.writeFile(path.join(work, '화면.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  r = await run(['-p', '@메모.txt 를 a@b.com 에게 보낼 수 있게 요약해 줘']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), '첨부를 읽었습니다: 회의는 3시');
  r = await run(['-p', '이건 뭐야? @화면.png']);
  assert.equal(r.stdout.trim(), '이미지 1장을 받았습니다.');
  r = await run(['-p', '@화면.png', '--output-format', 'json']);
  assert.equal(JSON.parse(r.stdout).text, '이미지 1장을 받았습니다.', '글 없이 첨부만 보내도 된다');
  const pdf = path.join(work, '깨진.pdf');
  await fs.writeFile(pdf, 'not a pdf');
  r = await run(['-p', '@깨진.pdf 읽어 줘']);
  assert.equal(r.code, 2, '붙이지 못하면 보내지 않는다');
  assert.match(r.stderr, /깨진\.pdf: PDF를 읽을 수 없습니다/);
  await fs.rm(pdf);
  await fs.rm(path.join(work, '화면.png'));

  // 4. 목록과 이어서 하기(ID 앞부분, -c)
  r = await run(['list', '--json']);
  const list = JSON.parse(r.stdout);
  assert.equal(list.length, findBrowser() ? 9 : 7);
  assert.ok(list.every((c) => path.resolve(c.folder) === path.resolve(work)));
  const first = list.find((c) => c.title === '안녕');
  r = await run(['-p', '기록 확인', '-r', first.id.slice(0, 8)]);
  assert.equal(r.stdout.trim(), '질문 2개를 받았습니다.', '--resume 은 앞 대화를 이어 간다');
  r = await run(['-p', '기록 확인', '-c']);
  assert.equal(r.stdout.trim(), '질문 3개를 받았습니다.', '-c 는 이 폴더의 마지막 대화(방금 이어 간 대화)를 이어 간다');
  r = await run(['-p', '기록 확인', '-r', 'zzzz']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /대화를 찾을 수 없습니다/);

  // 5. 다른 연결 고르기
  r = await run(['-p', '안녕', '-m', 'other-model']);
  assert.equal(llm.requests.at(-1).body.model, 'other-model');
  r = await run(['-p', '안녕', '-m', '없는것']);
  assert.match(r.stderr, /연결이 없습니다/);

  // 6. 다른 곳에서 답하는 중인 대화는 잠겨 있다
  const lockFile = path.join(data, 'conversations', `${first.id}.lock`);
  await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, app: 'pixel-desktop', at: Date.now() }));
  r = await run(['-p', '기록 확인', '-r', first.id]);
  assert.match(r.stderr, /픽셀 데스크탑에서 이 대화의 답변을 작성하고 있습니다/);
  await fs.rm(lockFile);
  // 죽은 프로그램이 남긴 잠금은 무시한다
  await fs.writeFile(lockFile, JSON.stringify({ pid: 999999, app: 'pixel-desktop', at: Date.now() }));
  r = await run(['-p', '기록 확인', '-r', first.id]);
  assert.equal(r.code, 0, r.stderr);
  await assert.rejects(fs.stat(lockFile), '끝나면 잠금을 푼다');

  // 7. stream-json: 다른 프로그램이 띄워 JSON 줄로 주고받는다(승인 포함)
  await fs.rm(path.join(work, '결과.txt'));
  const p = spawn(RUNNER, [CLI, '--input-format', 'stream-json', '--output-format', 'stream-json'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = [];
  const lines = readline.createInterface({ input: p.stdout });
  // n 번째(1부터)로 조건에 맞는 이벤트를 기다린다
  const waiters = [];
  const waitFor = (pred, n = 1) =>
    new Promise((resolve) => {
      const check = () => {
        const hits = events.filter(pred);
        if (hits.length < n) return false;
        resolve(hits[n - 1]);
        return true;
      };
      if (!check()) waiters.push(check);
    });
  lines.on('line', (l) => {
    events.push(JSON.parse(l));
    for (const w of [...waiters]) if (w()) waiters.splice(waiters.indexOf(w), 1);
  });
  const init = await waitFor((e) => e.type === 'init');
  assert.equal(init.model, 'qwen-test');
  p.stdin.write(`${JSON.stringify({ type: 'user', text: '안녕' })}\n`);
  let end = await waitFor((e) => e.type === 'end');
  assert.equal(end.status, 'done');
  assert.ok(events.some((e) => e.type === 'delta' && e.text));
  p.stdin.write(`${JSON.stringify({ type: 'user', text: '파일 쓰기' })}\n`);
  const ap = await waitFor((e) => e.type === 'approval');
  assert.equal(ap.tool, 'write_file');
  assert.equal(ap.session_id, init.session_id);
  p.stdin.write(`${JSON.stringify({ type: 'approval', id: ap.id, answer: 'once' })}\n`);
  end = await waitFor((e) => e.type === 'end', 2);
  assert.equal(end.status, 'done');
  assert.equal(await fs.readFile(path.join(work, '결과.txt'), 'utf8'), '완료');
  // 앞의 대화를 요약한다
  p.stdin.write(`${JSON.stringify({ type: 'compact' })}\n`);
  const compacted = await waitFor((e) => e.type === 'compact' && e.phase === 'end');
  assert.equal(compacted.summary, '요약: 인사를 나눴다');
  assert.equal(compacted.trigger, 'manual');
  // 마지막 질문을 고쳐서 다시 보내고(edit), 같은 질문에 다시 답하게 한다(retry)
  p.stdin.write(`${JSON.stringify({ type: 'edit', text: '기록 몇 개야' })}\n`);
  const resent = await waitFor((e) => e.type === 'resend');
  assert.equal(resent.text, '기록 몇 개야');
  end = await waitFor((e) => e.type === 'end', 3);
  assert.equal(end.status, 'done');
  p.stdin.write(`${JSON.stringify({ type: 'retry' })}\n`);
  end = await waitFor((e) => e.type === 'end', 4);
  assert.equal(end.status, 'done');
  assert.equal(events.filter((e) => e.type === 'resend').at(-1).text, '기록 몇 개야');
  p.stdin.end();
  assert.equal(await new Promise((r2) => p.on('close', r2)), 0);
  const saved = JSON.parse(await fs.readFile(path.join(data, 'conversations', `${init.session_id}.json`), 'utf8'));
  assert.equal(saved.messages.filter((m) => m.role === 'user').length, 2, '대화를 데스크탑과 같은 곳에 저장한다');
  assert.equal(saved.compact?.summary, '요약: 인사를 나눴다', '요약도 대화 파일에 남긴다');
  assert.equal(saved.messages.filter((m) => m.role === 'user').at(-1).content, '기록 몇 개야', '고친 질문을 저장한다');
  assert.equal(saved.messages.filter((m) => m.role === 'assistant' && /질문 \d+개를 받았습니다/.test(m.content)).length, 1, '다시 답하면 지난 답은 지운다');

  // 8. 대화형: 표준 입력으로 줄을 넣는다
  r = await run([], { input: '안녕\n/compact\n안녕\n/compact\n/model\n/exit\n' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /요약할 만큼 앞의 대화가 없습니다/);
  assert.match(r.stdout, /앞의 대화\(메시지 2개\)를 요약했습니다/);
  assert.match(r.stdout, /안녕하세요, 픽셀입니다/);
  assert.match(r.stdout, /● 가짜 \(qwen-test\)/);
  // 대화형 /retry, /edit
  r = await run([], { input: '/retry\n안녕\n/retry\n/edit\n/edit 기록 보여줘\n/exit\n' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /아직 보낸 질문이 없습니다/);
  assert.match(r.stdout, /마지막 질문에 답을 새로 받습니다/);
  assert.match(r.stdout, /고친 질문을 함께 적어 주세요/);
  assert.match(r.stdout, /마지막 질문을 고쳐서 다시 보냅니다/);
  assert.match(r.stdout, /질문 1개를 받았습니다/, '고친 질문이 앞의 질문을 대신한다');

  // 대화 찾기와 내보내기
  r = await run(['search', '기록', '몇']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^[0-9a-f]{8} .*\n +질문 +기록 몇 개야/m, '찾은 대화와 낱말이 든 질문을 보여 준다');
  r = await run(['search', '--json', '기록 몇']);
  const found = JSON.parse(r.stdout);
  assert.ok(found.length >= 1 && found[0].role === 'user');
  r = await run(['search', '없는낱말xyz']);
  assert.match(r.stdout, /들어 있는 대화가 없습니다/);
  r = await run(['search']);
  assert.equal(r.code, 2);
  r = await run(['export', found[0].id.slice(0, 8)]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^# .+\n[\s\S]*## 질문 \d+\n\n기록 몇 개야/);
  // --here 는 지금 폴더(프로젝트)의 대화만 찾는다
  r = await run(['search', '기록', '--here', '--json']);
  assert.ok(JSON.parse(r.stdout).length >= 1 && JSON.parse(r.stdout).every((h) => h.folder));
  r = await run(['search', '기록', '--here', '--cwd', os.tmpdir()]);
  assert.match(r.stdout, /이 폴더에 없습니다/);
  r = await run(['export', found[0].id.slice(0, 8), '내보내기.md']);
  assert.match(await fs.readFile(path.join(work, '내보내기.md'), 'utf8'), /기록 몇 개야/);
  r = await run(['export', 'ffffffff']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /대화를 찾을 수 없습니다/);
  r = await run([], { input: '/export\n안녕\n/export\n/export\n/export 내 대화.md\n/exit\n' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /아직 내보낼 대화가 없습니다/);
  assert.match(r.stdout, /내보냈습니다: .+안녕\.md/);
  assert.match(r.stdout, /내보냈습니다: .+안녕 \(2\)\.md/, '있는 파일은 덮어쓰지 않는다');
  assert.match(await fs.readFile(path.join(work, '내 대화.md'), 'utf8'), /## 질문 1\n\n안녕\n\n안녕하세요, 픽셀입니다\./);

  // 대화형 /rename: 저장 전 대화는 첫 질문과 함께, 저장한 대화는 바로 이름을 바꾼다
  r = await run([], { input: '/rename\n/rename 인사 모음\n안녕\n/rename  두 번째   이름 \n/exit\n' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /지금 이름: \(아직 없음\)/);
  assert.match(r.stdout, /대화 이름을 바꿨습니다: 인사 모음/);
  assert.match(r.stdout, /대화 이름을 바꿨습니다: 두 번째 이름/);
  r = await run(['list']);
  assert.match(r.stdout, /두 번째 이름/);
  assert.doesNotMatch(r.stdout, /인사 모음/);

  // /undo: 가장 최근 답이 바꾼 파일을 되돌린다. /plan: 파일을 바꾸지 않고 계획만 받는다
  await fs.rm(path.join(work, '결과.txt'), { force: true });
  r = await run(['-p', '파일 쓰기', '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await fs.readFile(path.join(work, '결과.txt'), 'utf8'), '완료');
  r = await run(['-c'], { input: '/undo\n/undo\n/plan\n/plan 메모를 정리할 계획을 세워 줘\n/exit\n' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /되돌렸습니다: 결과\.txt/);
  assert.match(r.stdout, /되돌릴 파일 변경이 없습니다/);
  await assert.rejects(fs.stat(path.join(work, '결과.txt')), '만든 파일을 지운다');
  assert.match(r.stdout, /계획을 받을 일을 함께 적어 주세요/);
  assert.match(r.stdout, /계획: 1\. 메모를 읽습니다/);
  const planned = llm.requests.findLast((q) => q.body.messages[0].content.includes('지금은 계획 단계입니다')).body;
  assert.ok(!planned.tools.some((t) => ['write_file', 'edit_file', 'run_command'].includes(t.function.name)), '계획 단계에는 읽기 도구만 준다');
  assert.match(planned.messages.at(-1).content, /메모를 정리할 계획을 세워 줘[\s\S]*되돌렸습니다[\s\S]*결과\.txt/, '되돌린 사실을 다음 질문과 함께 알린다');

  console.log('CLI 점검 통과');
} finally {
  await new Browser({ dir: path.join(data, 'browser'), headless: true }).quit().catch(() => {});
  llm.close?.();
  await fs.rm(data, { recursive: true, force: true }).catch(() => {});
  await fs.rm(work, { recursive: true, force: true }).catch(() => {});
}
