// 실제 픽셀 가드와 맞물리는지 확인한다. 가드의 소스 폴더(기본: ../pixel-guard, PIXEL_GUARD_DIR 로 변경)가 없으면 건너뛴다.
// 가드는 임시 폴더의 설정으로 임의의 포트에 띄우므로, 사용자의 가드 설정과 기록은 건드리지 않는다.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fakeLlm } from './fake-llm.js';
import { fakeAnthropic } from './fake-anthropic.js';
import { Workspace } from '../src/core/workspace.js';
import { guardStatus } from '../src/core/guard.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const guardDir = process.env.PIXEL_GUARD_DIR || path.resolve(here, '..', '..', 'pixel-guard');
const entry = path.join(guardDir, 'src', 'index.js');
if (!fs.existsSync(entry)) {
  console.log(`건너뜀: 픽셀 가드의 소스가 없습니다 (${guardDir})`);
  process.exit(0);
}
const { startGateway } = await import(pathToFileURL(entry).href);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-guard-check-'));
const KEY = `sk-ant-api03-${'A1b2C3d4'.repeat(12)}`; // 형식만 맞춘 가짜 키
const reply = (body) => {
  const last = body.messages.at(-1);
  if (last.role === 'tool') return { text: '도구 결과를 받았습니다' };
  if (/위험/.test(last.content)) return { calls: [['run_command', { command: 'rm -rf /' }]] };
  return { text: `받은 글: ${last.content}` };
};
// 목적지는 주소로 고르므로 내부용과 외부용 서버를 따로 띄운다
const llm = await fakeLlm(reply);
const ext = await fakeLlm(reply);
// Claude API 방식의 외부 목적지
const claude = await fakeAnthropic((body) => {
  const last = body.messages.at(-1).content;
  const text = typeof last === 'string' ? last : last.map((b) => b.text || '').join('');
  if (last.some?.((b) => b.type === 'tool_result')) return { text: '도구 결과를 받았습니다' };
  if (/위험/.test(text)) return { text: '실행하겠습니다.', calls: [['run_command', { command: 'rm -rf /' }]] };
  return { thinking: '그대로 되돌려 말한다', text: `받은 글: ${text}` };
});
const urls = { inner: `${llm.url}/v1`, outer: `${ext.url}/v1`, nope: 'http://127.0.0.1:7/v1' };
const gw = await startGateway({
  config: {
    port: 0,
    upstreams: [
      { name: 'inner', baseUrl: `${llm.url}/v1`, zone: 'internal' },
      { name: 'outer', baseUrl: urls.outer, zone: 'external' },
      { name: 'claude', baseUrl: `${claude.url}/v1`, zone: 'external' },
    ],
  },
  baseDir: path.join(tmp, 'guard'),
});

const step = (name) => console.log(`✔ ${name}`);
try {
  const ws = new Workspace({ dir: path.join(tmp, 'pixel'), app: 'pixel-desktop', unseal: async (v) => v });
  ws.settings.guard = { port: gw.port };
  ws.guardOpts = { waitMs: 300, launch: () => false };
  const profile = (guard) => ({ id: guard, name: guard, kind: 'openai', baseUrl: urls[guard], model: 'qwen-test', contextTokens: 32768, caps: { stream: true, usage: true, tools: true, streamTools: true }, guard: true });
  const run = (guard, text, folder) => {
    const chat = { id: crypto.randomUUID(), title: '가드', messages: [{ role: 'user', content: text }], folder };
    return ws.runTurn(chat, { profile: profile(guard), approve: async () => 'once' }).then((end) => ({ end, chat }));
  };
  const last = async () => {
    await gw.audit.flush();
    return (await gw.audit.list({ limit: 1 }))[0];
  };

  const st = await guardStatus(gw.port);
  assert.equal(st.on, true);
  assert.deepEqual(st.upstreams.map((u) => `${u.name}:${u.zone}:${u.baseUrl}`), [`inner:internal:${urls.inner}`, `outer:external:${urls.outer}`, `claude:external:${claude.url}/v1`]);
  step(`가드 상태 확인 (${st.version})`);

  // 내부 목적지: 그대로 전달하고 기록한다
  const a = await run('inner', '안녕하세요');
  assert.equal(a.end.status, 'done', a.end.error);
  assert.equal(a.chat.messages.at(-1).content, '받은 글: 안녕하세요');
  const ra = await last();
  assert.equal(ra.upstream, 'inner');
  assert.equal(ra.client, 'pixel-desktop');
  assert.equal(a.chat.messages.at(-1)._guard.id, ra.id, '답에 남긴 번호가 가드의 기록 번호와 같다');
  step('내부 목적지로 스트리밍 답을 받고, 가드의 기록에 클라이언트 이름이 남는다');

  // 외부 목적지: 비밀 값은 가려서 보내고, 답에서는 원래 값으로 되돌린다
  const b = await run('outer', `이 키를 기억해 줘: ${KEY}`);
  assert.equal(b.end.status, 'done', b.end.error);
  const sent = ext.requests.at(-1).body.messages.at(-1).content;
  assert.equal((await last()).upstream, 'outer', '주소가 같은 목적지를 고른다');
  assert.ok(!sent.includes(KEY), '외부로는 비밀 값을 보내지 않는다');
  assert.match(sent, /\[PG_/);
  assert.ok(b.chat.messages.at(-1).content.includes(KEY), '답에서는 원래 값으로 되돌린다');
  step('외부 목적지로 가는 비밀 값을 가리고, 답에서 되돌린다');

  // 모델이 위험한 명령을 요청하면 가드가 도구 호출을 빼고 안내로 바꾼다
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  let asked = 0;
  const chat = { id: crypto.randomUUID(), title: '위험', messages: [{ role: 'user', content: '위험한 명령을 실행해 줘' }], folder: work };
  const c = await ws.runTurn(chat, { profile: profile('inner'), approve: async () => { asked++; return 'deny'; } });
  assert.equal(c.status, 'done', c.error);
  assert.equal(asked, 0, '차단된 도구 호출은 픽셀에 오지 않는다');
  assert.ok(!chat.messages.some((m) => m.tool_calls?.length));
  assert.match(chat.messages.at(-1).content, /픽셀 가드/);
  step('위험한 도구 호출을 가드가 차단하면 픽셀은 실행하지 않는다');

  // Claude API 연결: 가드를 거쳐 스트리밍으로 답을 받고, 가린 값을 되돌리고, 위험한 도구 호출은 오지 않는다
  const cp = { id: 'claude', name: 'claude', kind: 'anthropic', baseUrl: claude.url, model: 'claude-test', contextTokens: 200000, caps: { stream: true, usage: true, tools: true, streamTools: true }, guard: true, keyEnc: 'sk-ant-test' };
  const EMAIL = 'hong.gildong@corp.example.com';
  const chatC = { id: crypto.randomUUID(), title: 'claude', messages: [{ role: 'user', content: `담당자 메일은 ${EMAIL} 입니다` }] };
  let endC = await ws.runTurn(chatC, { profile: cp, approve: async () => 'once' });
  assert.equal(endC.status, 'done', endC.error);
  const post = () => claude.requests.filter((q) => q.body).at(-1);
  const sentC = JSON.stringify(post().body.messages);
  assert.ok(!sentC.includes(EMAIL) && /\[PG_EMAIL_1\]/.test(sentC), '외부로는 메일 주소를 보내지 않는다');
  assert.equal(post().headers['x-pixel-client'], 'pixel-desktop');
  assert.equal(chatC.messages.at(-1).content, `받은 글: 담당자 메일은 ${EMAIL} 입니다`, '답에서는 원래 값으로 되돌린다');
  const rc = await last();
  assert.deepEqual([rc.upstream, rc.path, rc.masked, rc.response.reasoning], ['claude', '/v1/messages', 1, '그대로 되돌려 말한다']);
  assert.equal(chatC.messages.at(-1)._guard.id, rc.id, '답에 남긴 번호가 가드의 기록 번호와 같다');
  // 이어지는 질문: 생각 블록을 서명째 돌려보내도 가드가 바꾸지 않는다
  chatC.messages.push({ role: 'user', content: '다시 말해 줘' });
  endC = await ws.runTurn(chatC, { profile: cp, approve: async () => 'once' });
  assert.equal(endC.status, 'done', endC.error);
  const think = post().body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'thinking');
  assert.deepEqual([think?.thinking, typeof think?.signature], ['그대로 되돌려 말한다', 'string']);
  step('Claude 연결: 가드를 거쳐 답을 받고, 메일 주소를 가렸다가 되돌린다');

  let askedC = 0;
  const chatD = { id: crypto.randomUUID(), title: 'claude 위험', messages: [{ role: 'user', content: '위험한 명령을 실행해 줘' }], folder: work };
  const endD = await ws.runTurn(chatD, { profile: cp, approve: async () => { askedC++; return 'deny'; } });
  assert.equal(endD.status, 'done', endD.error);
  assert.equal(askedC, 0, '차단된 도구 호출은 픽셀에 오지 않는다');
  assert.match(chatD.messages.at(-1).content, /픽셀 가드\] 모델이 요청한 도구 호출을 차단/);
  step('Claude 연결: 위험한 도구 호출을 가드가 차단하면 픽셀은 실행하지 않는다');

  gw.config.policy.types = { email: 'block' };
  const chatE = { id: crypto.randomUUID(), title: 'claude 차단', messages: [{ role: 'user', content: `메일 ${EMAIL}` }] };
  const endE = await ws.runTurn(chatE, { profile: cp, approve: async () => 'once' });
  gw.config.policy.types = {};
  assert.equal(endE.kind, 'guard', endE.error);
  assert.match(endE.error, /픽셀 가드가 이 요청을 차단했습니다[\s\S]*가드 기록 번호: /);
  step('Claude 연결: 가드가 요청을 차단하면 가드의 안내와 기록 번호를 보인다');

  // 등록하지 않은 주소
  const d = await run('nope', '보내 줘');
  assert.equal(d.end.kind, 'guard');
  assert.match(d.end.error, /목적지로 등록되어 있지 않습니다/);
  step('가드에 등록되지 않은 주소로는 보내지 않는다');

  // 가드를 끄면 실제 주소로 돌려 보내지 않는다
  const count = llm.requests.length;
  await gw.close();
  const e = await run('inner', '가드가 꺼졌을 때');
  assert.equal(e.end.kind, 'guard');
  assert.match(e.end.error, /픽셀 가드가 꺼져 있습니다/);
  assert.equal(llm.requests.length, count);
  step('가드가 꺼지면 보내지 않는다');
  console.log('\n모든 확인을 통과했습니다.');
} finally {
  await gw.close().catch(() => {});
  await llm.close();
  await ext.close();
  await claude.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
