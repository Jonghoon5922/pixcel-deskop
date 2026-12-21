import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeLlm } from './fake-llm.js';
import { makeFixtures } from './fixtures.js';
import { LlmClient, ThinkSplitter, normalizeBaseUrl, probe } from '../src/core/llm.js';
import { runTool, parseCall, isSecret } from '../src/core/tools.js';
import { runAgent, buildMessages } from '../src/core/agent.js';
import { McpServer, parseConfig, resultText, toolset, commandLine } from '../src/core/mcp.js';
import { parseHooks, runHooks } from '../src/core/hooks.js';

let base;
let root;
before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-desktop-')));
  root = path.join(base, 'work');
  await makeFixtures(root);
  await fs.mkdir(path.join(base, 'work-other'));
  await fs.writeFile(path.join(base, 'work-other', 'outside.txt'), '밖의 파일');
});
after(() => fs.rm(base, { recursive: true, force: true }));

const CAPS = { stream: true, usage: true, tools: true, streamTools: true };
async function withLlm(reply, fn, opts) {
  const s = await fakeLlm(reply, opts);
  try {
    return await fn(s, new LlmClient({ baseUrl: s.url, model: 'qwen-test', idleMs: 3000 }));
  } finally {
    await s.close();
  }
}
const ask = (text) => [{ role: 'user', content: text }];

test('서버 주소를 /v1 기본 주소로 맞춘다', () => {
  assert.equal(normalizeBaseUrl('10.0.0.5:8000'), 'http://10.0.0.5:8000/v1');
  assert.equal(normalizeBaseUrl('http://a.b/v1/chat/completions'), 'http://a.b/v1');
  assert.equal(normalizeBaseUrl('https://a.b/compatible-mode/v1/'), 'https://a.b/compatible-mode/v1');
  assert.throws(() => normalizeBaseUrl('file:///c:/x'));
  assert.throws(() => normalizeBaseUrl(''));
});

test('잘려 온 <think> 태그를 생각과 답변으로 나눈다', () => {
  const s = new ThinkSplitter();
  const out = { text: '', reasoning: '' };
  for (const p of ['<th', 'ink>생', '각</thi', 'nk>\n답 <think> 설명']) { const d = s.push(p); out.text += d.text; out.reasoning += d.reasoning; }
  const d = s.push('', true);
  assert.equal(out.reasoning + d.reasoning, '생각');
  assert.equal((out.text + d.text).trim(), '답 <think> 설명');
});

test('문서 형식별로 텍스트를 읽는다', async () => {
  const read = async (p) => (await runTool('read_document', { path: p }, { root })).text;
  const docx = await read('규정/출장비 규정.docx');
  assert.match(docx, /숙박비는 1박 12만 원까지 지급한다\./);
  assert.match(docx, /사원 & 대리 +\| 30,000/);
  const xlsx = await read('규정/출장 내역.xlsx');
  assert.match(xlsx, /\[시트 출장내역\]/);
  assert.match(xlsx, /날짜 \|  \| 금액/);
  assert.match(xlsx, /2026-01-01 \| 부산 \| 120000/);
  assert.match(await read('규정/travel-policy.pdf'), /\[2쪽\]\nLodging limit is 120 USD/);
  assert.match(await read('옛메모.txt'), /출장 메모/);
  await assert.rejects(read('규정/scan.pdf'), /스캔한 문서/);
});

test('파일 이름 검색은 최근에 수정한 순서로 날짜와 함께 보여 준다', async () => {
  await fs.utimes(path.join(root, '회의록.txt'), new Date('2025-03-02'), new Date('2025-03-02T12:00:00'));
  const { text, summary } = await runTool('find_files', { name: '*.txt' }, { root });
  assert.equal(summary, '2개');
  assert.match(text.split('\n')[1], /^회의록\.txt \(수정 2025-03-02\)$/);
});

test('긴 문서를 빠짐없이 나누어 읽는다', async () => {
  let offset = 0;
  let total = 0;
  for (let i = 0; i < 10; i++) {
    const { text } = await runTool('read_document', { path: '긴문서.md', offset }, { root, maxChars: 12_000 });
    total += text.split('\n\n')[1].length;
    const next = /offset=(\d+)\]/.exec(text);
    if (!next) break;
    offset = Number(next[1]);
  }
  assert.equal(total, 30_000);
});

test('내용 검색은 문서를 함께 찾고 인증 정보는 건너뛴다', async () => {
  const { text } = await runTool('search_text', { query: '출장' }, { root });
  for (const f of ['출장비 규정.docx', '회의록.txt · 2행', '옛메모.txt']) assert.ok(text.includes(f), f);
  assert.doesNotMatch(text, /비밀|PRIVATE/);
  assert.match(text, /scan\.pdf/);
});

test('폴더 밖과 인증 정보 파일은 읽지 않는다', async () => {
  const read = (p) => runTool('read_document', { path: p }, { root });
  await assert.rejects(read('../work-other/outside.txt'), /폴더 밖/);
  await assert.rejects(read(path.join(base, 'work-other', 'outside.txt')), /폴더 밖/);
  await assert.rejects(read('C:/Windows/win.ini'), /폴더 밖/);
  await assert.rejects(read('.env'), /인증 정보/);
  await assert.rejects(read('.ENV'), /인증 정보/);
  await assert.rejects(read('.env::$DATA'), /콜론/);
  await assert.rejects(read('server.pem'), /인증 정보/);
  // 정션은 관리자 권한 없이 만들 수 있으므로 실제 우회 경로가 된다
  await fs.symlink(path.join(base, 'work-other'), path.join(root, 'link'), 'junction');
  await assert.rejects(read('link/outside.txt'), /폴더 밖/);
  await assert.rejects(runTool('list_files', { path: 'link' }, { root }), /폴더 밖/);
  await fs.unlink(path.join(root, 'link'));
  assert.ok(isSecret('npm_recovery_codes.txt') && isSecret('.secrets/a.txt') && isSecret('tokenbill-secret-backup.txt'));
  assert.ok(!isSecret('규정/password-policy.docx') && !isSecret('src/keyboard.js'));
});

test('도구 입력을 검증한다', () => {
  assert.deepEqual(parseCall('read_document', '{"path":"a","offset":"5","x":1}'), { path: 'a', offset: 5 });
  assert.throws(() => parseCall('read_document', '{}'), /"path"/);
  assert.throws(() => parseCall('constructor', '{}'), /없습니다/);
  assert.throws(() => parseCall('list_files', '{bad'), /JSON/);
});

test('도구를 호출하고 결과로 답한다', async () => {
  const reply = (b, n) => n === 1 ? { reasoning: '찾아보자', calls: [['search_text', { query: '숙박비' }]] } : { text: `답: ${b.messages.at(-1).content.includes('12만 원') ? '12만 원' : '모름'}` };
  await withLlm(reply, async (s, client) => {
    const history = ask('숙박비 한도는?');
    const events = [];
    const r = await runAgent({ client, caps: CAPS, history, root, on: (e) => events.push(e.type) });
    assert.equal(r.status, 'done');
    assert.deepEqual(r.usage, { input: 200, output: 40 });
    assert.deepEqual(history.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(history.at(-1).content, '답: 12만 원');
    assert.equal(history[1]._reasoning, '찾아보자');
    assert.ok(events.includes('tool-start') && events.includes('tool-end'));
    assert.ok(!JSON.stringify(s.requests[1].body.messages).includes('_reasoning'));
  });
});

test('호출 한도에 닿으면 도구 없이 마무리하게 한다', async () => {
  await withLlm((b) => (b.tools ? { calls: [['list_files', {}], ['list_files', {}]] } : { text: '정리' }), async (s, client) => {
    const history = ask('계속');
    const r = await runAgent({ client, caps: CAPS, history, root, maxToolCalls: 3 });
    assert.equal(r.status, 'limit');
    assert.equal(history.filter((m) => m._ok).length, 3);
    assert.equal(history.at(-1).content, '정리');
    const ids = history.flatMap((m) => m.tool_calls?.map((c) => c.id) || []);
    assert.deepEqual(history.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ids);
  });
});

test('잘못된 호출이 세 번 이어지면 멈춘다', async () => {
  await withLlm((b) => (b.tools ? { calls: [['nope', '{bad']] } : { text: '끝' }), async (s, client) => {
    const history = ask('x');
    const r = await runAgent({ client, caps: CAPS, history, root });
    assert.equal(r.status, 'bad-tools');
    assert.equal(s.requests.length, 4);
    assert.equal(history[1].tool_calls[0].function.arguments, '{}');
  });
});

test('답변 도중에 멈추면 받은 데까지 남긴다', async () => {
  await withLlm(() => ({ text: '여기까지', hang: true }), async (s, client) => {
    const history = ask('x');
    const ctl = new AbortController();
    const r = await runAgent({ client, caps: CAPS, history, root, signal: ctl.signal, on: (e) => e.type === 'delta' && history.length === 1 && setTimeout(() => ctl.abort(), 100) });
    assert.equal(r.status, 'stopped');
    assert.equal(history[1].content, '여기까지');
    assert.equal(history[1]._stopped, true);
  });
});

test('오류의 원인을 구분한다', async () => {
  const kind = (reply) => withLlm(reply, (s, c) => c.chat({ messages: ask('x') }).then(() => 'ok', (e) => e.kind));
  assert.equal(await kind(() => ({ status: 401, error: 'Unauthorized' })), 'auth');
  assert.equal(await kind(() => ({ status: 404, error: 'model not found' })), 'model');
  assert.equal(await kind(() => ({ status: 400, error: "This model's maximum context length is 4096 tokens" })), 'context');
  assert.equal(await kind(() => ({ status: 400, error: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set' })), 'tools');
  assert.equal(await kind(() => ({ text: '잘림', cut: true })), 'connect');
  assert.equal(await kind(() => ({ text: '느림', hang: true })), 'timeout');
  await assert.rejects(new LlmClient({ baseUrl: 'http://127.0.0.1:1', model: 'x' }).chat({ messages: ask('x') }), (e) => e.kind === 'connect');
});

test('연결 시험이 되는 기능을 구분한다', async () => {
  const call = { calls: [['get_office_code', { office: '서울' }]] };
  const run = (reply) => withLlm(reply, (s, c) => probe(c));
  assert.deepEqual(await run((b) => (b.tools ? call : { text: '확인' })), { stream: true, usage: true, tools: true, streamTools: true, toolNote: '' });
  const noStream = await run((b) => (b.tools ? (b.stream ? { text: '<tool_call>' } : call) : { text: '확인' }));
  assert.equal(noStream.tools, true);
  assert.equal(noStream.streamTools, false);
  const off = await run((b) => (b.tools ? { status: 400, error: 'auto tool choice requires --enable-auto-tool-choice' } : { text: '확인' }));
  assert.equal(off.tools, false);
  assert.match(off.toolNote, /tool-call-parser/);
  const noUsage = await run((b) => (b.stream_options ? { status: 400, error: 'unknown field stream_options' } : b.tools ? call : { text: '확인' }));
  assert.equal(noUsage.usage, false);
});

test('문맥을 줄여도 도구 호출과 결과의 짝이 맞는다', () => {
  const history = [];
  for (let i = 0; i < 12; i++) {
    history.push({ role: 'user', content: `질문 ${i}` });
    history.push({ role: 'assistant', content: '', tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'list_files', arguments: '{}' } }] });
    history.push({ role: 'tool', tool_call_id: `t${i}`, content: '가'.repeat(3000) }, { role: 'assistant', content: '답'.repeat(200) });
  }
  const out = buildMessages('시스템', history, 5000);
  assert.equal(out[1].role, 'user');
  assert.equal(out.at(-1).content, history.at(-1).content);
  const calls = new Set(out.flatMap((m) => m.tool_calls?.map((c) => c.id) || []));
  for (const m of out) if (m.role === 'tool') assert.ok(calls.has(m.tool_call_id));
  assert.equal(history[2].content.length, 3000);
});

// ---------- MCP ----------

const FAKE_MCP = fileURLToPath(new URL('fake-mcp.js', import.meta.url));

test('여러 모양의 MCP 설정을 읽는다', () => {
  const full = parseConfig('{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{"GITHUB_TOKEN":"x"}}}}');
  assert.deepEqual(full, [{ name: 'github', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'x' } }]);
  assert.equal(parseConfig('"서재": { "command": "uvx", "args": ["seojae-mcp", "serve", "C:/내 서재"] },')[0].name, '서재');
  assert.equal(parseConfig('{"command":"npx","args":["-y","tokenbill-mcp@latest"]}')[0].name, 'tokenbill-mcp');
  assert.equal(commandLine(parseConfig('{"a":{"command":"uvx","args":["serve","C:/내 서재"]}}')[0]), 'uvx serve "C:/내 서재"');
  assert.throws(() => parseConfig('{"remote":{"url":"https://x.dev/mcp"}}'), /원격/);
  assert.throws(() => parseConfig('{"a":{"command":"x","args":"y"}}'), /문자열 배열/);
  assert.throws(() => parseConfig('{"a":'), /JSON/);
});

test('MCP 결과를 글로 바꾼다', () => {
  assert.equal(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'image', mimeType: 'image/png', data: '' }] }), 'a\n\n[그림 image/png: 이 앱은 아직 전달하지 못합니다]');
  assert.equal(resultText({ content: [], structuredContent: { n: 1 } }), '{\n "n": 1\n}');
  assert.equal(resultText({}), '(결과 없음)');
});

test('MCP 서버에 연결해 도구를 부르고, 꺼진 도구는 넘기지 않는다', async () => {
  const s = new McpServer({ id: 'a', name: '내 도구', command: process.execPath, args: [FAKE_MCP], env: { SECRET_TOKEN: 't' } });
  await s.start();
  try {
    assert.equal(s.status, 'ready', s.error);
    assert.deepEqual(s.tools.map((t) => t.name), ['echo', 'move_file', 'broken']);
    assert.match(s.log, /SECRET_TOKEN=set/);
    assert.deepEqual(await s.call('echo', { text: '안녕' }), { text: 'echo: 안녕', ok: true });
    assert.deepEqual(await s.call('broken', {}), { text: 'disk is full', ok: false });
    const set = toolset([s], (id, tool) => (tool === 'broken' ? 'off' : tool === 'echo' ? 'auto' : 'ask'));
    // 이름이 한글뿐이면 순번으로 접두어를 만든다
    assert.deepEqual(set.defs.map((d) => d.function.name), ['mcp1__echo', 'mcp1__move_file']);
    assert.equal(set.find('mcp1__echo').auto, true);
    assert.equal(set.find('mcp1__move_file').label, '내 도구 · move_file');
  } finally {
    await s.stop();
  }
  assert.equal(s.status, 'stopped');
});

test('MCP 서버가 바로 죽으면 이유를 남긴다', async () => {
  const s = new McpServer({ id: 'b', name: 'x', command: process.execPath, args: [FAKE_MCP, '--crash'], env: {} });
  await s.start();
  assert.equal(s.status, 'error');
  assert.match(s.log, /cannot open database/);
  const missing = new McpServer({ id: 'c', name: 'y', command: 'no-such-program-xyz', args: [], env: {} });
  await missing.start();
  assert.equal(missing.status, 'error');
  assert.match(missing.error, /찾을 수 없습니다/);
});

test('외부 도구는 승인을 받은 뒤에만 실행한다', async () => {
  const s = new McpServer({ id: 'a', name: 'files', command: process.execPath, args: [FAKE_MCP], env: {} });
  await s.start();
  try {
    const reply = (b, n) => (n === 1 ? { calls: [['files__move_file', { from: 'a.txt', to: 'b/' }], ['files__echo', { text: 'hi' }]] } : { text: '끝' });
    for (const [answer, ok] of [['deny', false], ['once', true]]) {
      await withLlm(reply, async (llm, client) => {
        const history = ask('옮겨 줘');
        const asked = [];
        const r = await runAgent({
          client, caps: CAPS, history, root: null,
          external: toolset([s], (id, tool) => (tool === 'echo' ? 'auto' : 'ask')),
          approve: async (info) => { asked.push(info); return answer; },
        });
        assert.equal(r.status, 'done');
        assert.deepEqual(asked.map((a) => [a.server, a.tool, a.args]), [['files', 'move_file', { from: 'a.txt', to: 'b/' }]], '자동 허용한 도구는 묻지 않는다');
        const [move, echo] = history.filter((m) => m.role === 'tool');
        assert.equal(move._ok, ok);
        assert.equal(move._approval, answer);
        assert.match(move.content, ok ? /moved a.txt -> b\// : /거부/);
        assert.equal(echo.content, 'echo: hi');
        assert.equal(echo._label, 'files · echo');
        // 폴더가 없으면 폴더 도구는 넘기지 않는다
        assert.deepEqual(llm.requests[0].body.tools.map((t) => t.function.name), ['files__echo', 'files__move_file', 'files__broken']);
        assert.match(llm.requests[0].body.messages[0].content, /외부 도구/);
      });
    }
  } finally {
    await s.stop();
  }
});

test('승인을 기다리는 중에 멈추면 실행하지 않는다', async () => {
  const s = new McpServer({ id: 'a', name: 'files', command: process.execPath, args: [FAKE_MCP], env: {} });
  await s.start();
  try {
    await withLlm(() => ({ calls: [['files__move_file', { from: 'a', to: 'b' }]] }), async (llm, client) => {
      const ctl = new AbortController();
      const history = ask('옮겨 줘');
      const r = await runAgent({
        client, caps: CAPS, history, signal: ctl.signal,
        external: toolset([s], () => 'ask'),
        approve: (info, signal) => new Promise((res) => { signal.addEventListener('abort', () => res('stopped')); setTimeout(() => ctl.abort(), 50); }),
      });
      assert.equal(r.status, 'stopped');
      assert.equal(history.at(-1).content, '사용자가 작업을 멈췄습니다.');
      assert.equal(llm.requests.length, 1);
    });
  } finally {
    await s.stop();
  }
});

// ---------- 훅 ----------

const FAKE_HOOK = fileURLToPath(new URL('fake-hook.js', import.meta.url));
const hookCmd = (mode, logFile = '') => `node "${FAKE_HOOK}" ${mode} ${logFile ? `"${logFile}"` : ''}`;
const hooksOf = (spec) => parseHooks({ hooks: Object.fromEntries(Object.entries(spec).map(([ev, list]) => [ev, list.map(([matcher, mode, file]) => ({ matcher, hooks: [{ type: 'command', command: hookCmd(mode, file), timeout: 2 }] }))])) });
const hookRunner = (config, cwd) => (event, payload, target) => runHooks(config, event, { session_id: 's1', cwd, ...payload }, { target, cwd });
const readLog = async (f) => (await fs.readFile(f, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('훅 설정을 확인한다', () => {
  assert.throws(() => parseHooks('{"hooks":{"PreTooluse":[]}}'), /지원하지 않는 이벤트/);
  assert.throws(() => parseHooks({ hooks: { Stop: [{ hooks: [{ type: 'prompt' }] }] } }), /type/);
  assert.throws(() => parseHooks({ hooks: { PreToolUse: [{ matcher: '(', hooks: [] }] } }), /정규식/);
  assert.deepEqual(parseHooks(''), {});
  assert.equal(parseHooks({ Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] }).Stop[0].hooks[0].timeout, 60);
});

test('훅의 종료 코드와 JSON 출력을 Claude Code 와 같게 읽는다', async () => {
  const log = path.join(base, 'hook-a.jsonl');
  const config = hooksOf({ PreToolUse: [['read_.*', 'block', log], ['list_files', 'allow'], ['mcp__a__.*', 'deny']], UserPromptSubmit: [['', 'context']], Stop: [['', 'crash']] });
  const run = hookRunner(config, base);
  const blocked = await run('PreToolUse', { tool_name: 'read_document', tool_input: { path: 'a.pdf' } }, 'read_document');
  assert.equal(blocked.block, '위험한 작업입니다');
  const [ev] = await readLog(log);
  assert.equal(ev.hook_event_name, 'PreToolUse');
  assert.deepEqual(ev.tool_input, { path: 'a.pdf' });
  assert.equal((await run('PreToolUse', { tool_name: 'list_files' }, 'list_files')).decision, 'allow');
  assert.equal((await run('PreToolUse', { tool_name: 'mcp__a__b' }, 'mcp__a__b')).block, '정책상 금지');
  assert.equal((await run('PreToolUse', { tool_name: 'search_text' }, 'search_text')).runs.length, 0, 'matcher 는 전체 일치로 본다');
  assert.deepEqual((await run('UserPromptSubmit', { prompt: 'x' })).context, ['참고: 회사 규정 v3 기준으로 답할 것']);
  const crashed = await run('Stop', {}, '');
  assert.equal(crashed.block, null, '종료 코드 1은 막지 않는다');
  assert.equal(crashed.runs[0].code, 1);
});

test('오래 걸리는 훅은 시간 제한에서 끊는다', async () => {
  const r = await hookRunner(hooksOf({ Stop: [['', 'slow']] }), base)('Stop', {}, '');
  assert.equal(r.runs[0].code, -1);
  assert.match(r.runs[0].stderr, /2초/);
});

test('도구 훅이 막고, 입력을 바꾸고, 승인을 요구한다', async () => {
  const s = new McpServer({ id: 'a', name: 'files', command: process.execPath, args: [FAKE_MCP], env: {} });
  await s.start();
  const log = path.join(base, 'hook-b.jsonl');
  try {
    const config = hooksOf({
      PreToolUse: [['mcp__files__echo', 'rewrite', log], ['mcp__files__move_file', 'allow'], ['search_text', 'block'], ['list_files', 'ask']],
      PostToolUse: [['mcp__files__echo', 'post-note', log]],
    });
    const reply = (b, n) => (n === 1 ? { calls: [['files__echo', { text: '원래 글' }], ['files__move_file', { from: 'a', to: 'b' }], ['search_text', { query: 'x' }], ['list_files', {}]] } : { text: '끝' });
    await withLlm(reply, async (llm, client) => {
      const history = ask('해 줘');
      const asked = [];
      await runAgent({
        client, caps: CAPS, history, root,
        external: toolset([s], (id, tool) => (tool === 'echo' ? 'auto' : 'ask')),
        approve: async (info) => { asked.push(info.tool); return 'deny'; },
        hook: hookRunner(config, root),
      });
      const [echo, move, search, list] = history.filter((m) => m.role === 'tool');
      assert.match(echo.content, /^echo: 훅이 바꾼 글\n\n\[훅이 남긴 내용\]\n결과를 표로 정리할 것$/);
      assert.equal(move.content, 'moved a -> b', '훅이 allow 를 주면 묻지 않는다');
      assert.match(search.content, /훅이 이 도구의 실행을 막았습니다: 위험한 작업입니다/);
      assert.equal(search._summary, '훅이 막음');
      assert.deepEqual(asked, ['list_files'], '훅이 ask 를 주면 내장 도구도 묻는다');
      assert.equal(list._summary, '거부됨');
      const events = await readLog(log);
      assert.deepEqual(events.map((e) => [e.hook_event_name, e.tool_name]), [['PreToolUse', 'mcp__files__echo'], ['PostToolUse', 'mcp__files__echo']]);
      assert.equal(events[1].tool_response.content, 'echo: 훅이 바꾼 글');
      assert.equal(events[1].tool_response.is_error, false);
    });
  } finally {
    await s.stop();
  }
});

test('Stop 훅이 막으면 한 번 더 일하고, continue:false 면 멈춘다', async () => {
  await withLlm((b, n) => ({ text: `답 ${n}` }), async (llm, client) => {
    const history = ask('써 줘');
    const r = await runAgent({ client, caps: CAPS, history, root, hook: hookRunner(hooksOf({ Stop: [['', 'stop-once']] }), root) });
    assert.equal(r.status, 'done');
    assert.deepEqual(history.map((m) => [m.role, m.content]), [['user', '써 줘'], ['assistant', '답 1'], ['user', '[훅의 요청] 요약을 한 줄 더 붙여 주세요'], ['assistant', '답 2']]);
    assert.equal(history[2]._hook, true);
  });
  await withLlm((b) => (b.tools ? { calls: [['list_files', {}], ['list_files', {}]] } : { text: '끝' }), async (llm, client) => {
    const history = ask('봐 줘');
    const r = await runAgent({ client, caps: CAPS, history, root, hook: hookRunner(hooksOf({ PostToolUse: [['', 'halt']] }), root) });
    assert.equal(r.status, 'hook-stop');
    assert.equal(r.reason, '근무 시간이 끝났습니다');
    assert.equal(llm.requests.length, 1);
    assert.match(history.at(-1).content, /훅이 작업을 멈춰 실행하지 않았습니다/);
  });
});

test('UserPromptSubmit 훅의 참고 내용은 그 질문과 함께 보내고, 막힌 질문은 보내지 않는다', () => {
  const msgs = buildMessages('sys', [
    { role: 'user', content: '막힌 질문', _blocked: '금지' },
    { role: 'user', content: '질문', _context: '참고 내용' },
  ], 10_000);
  assert.deepEqual(msgs.slice(1), [{ role: 'user', content: '질문\n\n<hook-context>\n참고 내용\n</hook-context>' }]);
});
