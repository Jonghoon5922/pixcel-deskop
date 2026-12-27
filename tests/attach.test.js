// 길어서 잘린 첨부 문서의 나머지를 모델이 읽을 수 있는지 시험한다.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fakeLlm } from './fake-llm.js';
import { addAttachment } from '../src/core/attach.js';
import { runAgent } from '../src/core/agent.js';
import { LlmClient } from '../src/core/llm.js';
import { runTool } from '../src/core/tools.js';

let dir;
before(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-attach-')); });
after(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {}));
const CAPS = { stream: true, usage: true, tools: true, streamTools: true };
const LONG = `${'앞부분 글입니다.\n'.repeat(30_000)}마지막 조항: 위약금은 7%다.`;
const attach = (name, text) => addAttachment(dir, { name, data: Buffer.from(text) });

async function talk(reply, history, caps = CAPS) {
  const s = await fakeLlm(reply);
  try {
    await runAgent({ client: new LlmClient({ baseUrl: s.url, model: 'm' }), caps, history, root: null });
    return s.requests;
  } finally {
    await s.close();
  }
}

test('긴 첨부는 앞부분만 보내고, 모델이 나머지를 찾아 이어서 읽는다', async () => {
  const doc = await attach('계약서.txt', LONG);
  const history = [{ role: 'user', content: '위약금은?', _attachments: [doc] }];
  const reqs = await talk((b, n) => {
    if (n === 1) return { calls: [['read_attachment', { name: '계약서.txt', query: '위약금' }]] };
    if (n === 2) return { calls: [['read_attachment', { name: '계약서.txt', offset: Number(b.messages.at(-1).content.match(/offset=(\d+)/)[1]) }]] };
    return { text: b.messages.at(-1).content.includes('위약금은 7%다') ? '7%입니다' : '모름' };
  }, history);
  assert.ok(reqs[0].body.tools.some((t) => t.function.name === 'read_attachment'));
  assert.match(reqs[0].body.messages[0].content, /붙인 문서: 계약서\.txt/);
  const [, offset] = reqs[0].body.messages[1].content.match(/read_attachment 를 name="계약서.txt", offset=(\d+)/);
  assert.equal(history.at(-1).content, '7%입니다');
  // 안내한 offset 은 보낸 글의 바로 다음 글자다
  const next = await runTool('read_attachment', { name: '계약서.txt', offset: Number(offset) }, { attachments: [doc], maxChars: 50 });
  assert.ok(next.text.includes(`\n\n${LONG.slice(Number(offset), Number(offset) + 50)}`));
});

test('도구를 쓸 수 없는 모델과 첨부가 없는 대화에는 첨부 도구를 말하지 않는다', async () => {
  const doc = await attach('계약서.txt', LONG);
  const [a] = await talk(() => ({ text: '네' }), [{ role: 'user', content: 'x', _attachments: [doc] }], { ...CAPS, tools: false });
  assert.ok(!JSON.stringify(a.body).includes('read_attachment'));
  assert.match(a.body.messages[1].content, /뒷부분을 생략했습니다/);
  const [b] = await talk(() => ({ text: '네' }), [{ role: 'user', content: 'x' }]);
  assert.ok(!JSON.stringify(b.body).includes('read_attachment'));
});

test('이름이 같은 첨부는 ID 로 가리키고, 없는 이름이면 붙인 문서를 알려 준다', async () => {
  const one = await attach('표.csv', '하나');
  const two = await attach('표.csv', '둘');
  const attachments = [one, two];
  const read = async (name) => (await runTool('read_attachment', { name }, { attachments })).text;
  assert.match(await read(one.id), /하나$/);
  assert.match(await read('표.csv'), /둘$/, '이름만 적으면 나중에 붙인 것');
  await assert.rejects(read('없음'), new RegExp(`${one.id}, ${two.id}`));
});
