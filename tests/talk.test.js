// 다른 대화에 말 걸기(src/core/talk.js) 시험. 임시 폴더와 가짜 LLM 서버만 쓴다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fakeLlm } from './fake-llm.js';
import { Workspace } from '../src/core/workspace.js';
import { toMarkdown } from '../src/core/history.js';

const lastUser = (b) => b.messages.findLast((m) => m.role === 'user').content;
const toolNames = (b) => (b.tools || []).map((t) => t.function.name);

/** 대화 둘(출장 준비, 숙박비 규정)이 있는 실행 환경을 만들어 fn 에 넘긴다 */
async function withTalk(reply, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-talk-'));
  const llm = await fakeLlm(reply);
  try {
    const ws = new Workspace({ dir });
    const profile = { id: 'p', name: '가짜', baseUrl: `${llm.url}/v1`, model: 'qwen-test', kind: 'openai', contextTokens: 32768, caps: null };
    const other = ws.newChat('숙박비 규정');
    other.messages.push({ role: 'user', content: '한도는 12만 원이야' }, { role: 'assistant', content: '알겠습니다' });
    ws.store.save(other);
    const chat = ws.newChat('출장 준비');
    const busy = new Set();
    const talk = {
      busy: (id) => busy.has(id),
      load: (id) => ws.store.load(id),
      run: async (c, opts) => {
        const end = await ws.runTurn(c, { profile, ...opts, talk });
        ws.store.save(c);
        return end;
      },
    };
    const send = (text, opts = {}) => {
      chat.messages.push({ role: 'user', content: text, _ts: Date.now() });
      ws.store.save(chat);
      return ws.runTurn(chat, { profile, talk, approve: async () => 'once', ...opts });
    };
    await fn({ dir, ws, llm, chat, other, busy, send, load: () => ws.store.load(other.id) });
  } finally {
    await llm.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 목록을 보고, 찾은 대화에 말을 걸고, 받은 답을 전하는 모델 */
const relay = (answer) => (b) => {
  const q = lastUser(b);
  if (q.includes('일하는 픽셀이 보낸 메시지')) return answer(b);
  const last = b.messages.at(-1);
  if (last.role !== 'tool') return { calls: [['list_chats', { query: '숙박비' }]] };
  const id = /^\[([0-9a-f]{8})\]/.exec(last.content)?.[1];
  return id ? { calls: [['ask_chat', { chat: id, message: '한도가 얼마야?' }]] } : { text: `전달: ${last.content}` };
};

test('다른 대화를 찾아 말을 걸고, 그 대화의 기록으로 쓴 답을 받는다', async () => {
  const asks = [];
  await withTalk(relay((b) => {
    assert.ok(b.messages.some((m) => m.content === '한도는 12만 원이야'), '그 대화의 앞 내용을 안다');
    assert.match(lastUser(b), /다른 대화 "출장 준비"에서 일하는 픽셀이 보낸 메시지[\s\S]*사용자가 직접 쓴 글이 아닙니다[\s\S]*한도가 얼마야\?$/);
    assert.ok(!toolNames(b).includes('ask_chat') && !toolNames(b).includes('list_chats'), '말을 걸려서 답할 때는 다시 말을 걸지 못한다');
    return { text: '12만 원입니다' };
  }), async ({ chat, other, send, load }) => {
    const end = await send('숙박비 대화에 한도를 물어봐', { approve: async (info) => { asks.push(info); return 'once'; } });
    assert.equal(end.status, 'done');
    assert.equal(chat.messages.at(-1).content, '전달: 12만 원입니다');
    assert.deepEqual(asks.map((a) => [a.tool, a.title, a.args]), [['ask_chat', '숙박비 규정', { chat: other.id, message: '한도가 얼마야?' }]], '보내기 전에 어느 대화에 무엇을 보내는지 묻는다');
    const tool = chat.messages.find((m) => m._name === 'ask_chat');
    assert.deepEqual([tool._ok, tool._label, tool._chat], [true, '대화에 말 걸기: 숙박비 규정', { id: other.id, title: '숙박비 규정' }]);
    const saved = load();
    assert.deepEqual(saved.messages.slice(2).map((m) => [m.role, m.content]), [['user', '한도가 얼마야?'], ['assistant', '12만 원입니다']], '질문과 답이 그 대화에도 남는다');
    assert.deepEqual(saved.messages[2]._from, { id: chat.id, title: '출장 준비' });
    assert.match(toMarkdown(saved), /다른 대화 "출장 준비"에서 보낸 메시지/);
  });
});

test('보내기를 거부하면 다른 대화는 그대로 둔다', async () => {
  await withTalk(relay(() => assert.fail('말을 걸면 안 된다')), async ({ chat, send, load }) => {
    await send('물어봐', { approve: async () => 'deny' });
    assert.equal(chat.messages.find((m) => m._name === 'ask_chat')._summary, '거부됨');
    assert.equal(load().messages.length, 2);
  });
});

test('말을 건 대화가 요청한 승인은 어느 대화의 요청인지 붙여 지금 대화에서 묻는다', async () => {
  const asks = [];
  await withTalk(relay((b) => (b.messages.at(-1).role === 'tool' ? { text: '접속하지 못했습니다' } : { calls: [['web_fetch', { url: 'http://127.0.0.1:1/' }]] })), async ({ send, chat }) => {
    await send('물어봐', { approve: async (info) => { asks.push(info); return info.tool === 'ask_chat' ? 'once' : 'deny'; } });
    assert.deepEqual(asks.map((a) => [a.tool, a.from]), [['ask_chat', undefined], ['web_fetch', '숙박비 규정']]);
    assert.ok(asks[1].id.startsWith(`${asks[0].id}/`), '승인 ID 가 겹치지 않는다');
    assert.deepEqual(chat.messages.find((m) => m._name === 'ask_chat')._steps.map((x) => [x.name, x.ok]), [['web_fetch', false]]);
  });
});

test('답하는 중이거나 잠긴 대화, 지금 대화, 없는 대화에는 말을 걸지 않는다', async () => {
  let target = '';
  const reply = (b) => (b.messages.at(-1).role === 'tool' ? { text: b.messages.at(-1).content } : { calls: [['ask_chat', { chat: target, message: '안녕' }]] });
  await withTalk(reply, async ({ dir, chat, other, busy, send, load }) => {
    const said = async (ref) => {
      target = ref;
      await send('물어봐');
      return chat.messages.at(-1).content;
    };
    assert.match(await said(chat.id), /지금 이 대화에는/);
    assert.match(await said('ffffffff'), /찾을 수 없습니다/);
    busy.add(other.id);
    assert.match(await said('숙박비 규정'), /답변을 작성하고 있습니다/, '제목으로도 고른다');
    busy.clear();
    // 살아 있는 다른 프로그램(부모 프로세스)이 잠근 것처럼 만든다
    await fs.writeFile(path.join(dir, 'conversations', `${other.id}.lock`), JSON.stringify({ pid: process.ppid, app: 'pixel-cli' }));
    assert.match(await said(other.id), /CLI\(pixel\)에서 이 대화의 답변을 작성/);
    assert.equal(load().messages.length, 2);
  });
});

test('사용 안 함으로 두면 목록과 말 걸기 도구를 모두 주지 않는다', async () => {
  await withTalk((b) => ({ text: toolNames(b).join(',') }), async ({ chat, send }) => {
    await send('안녕');
    assert.match(chat.messages.at(-1).content, /list_chats,ask_chat/);
    await send('안녕', { modes: { ask_chat: 'off' } });
    assert.doesNotMatch(chat.messages.at(-1).content, /_chat/);
  });
});

test('답을 기다리는 중에 멈추면 말을 건 대화도 멈추고 잠금을 푼다', async () => {
  const ctl = new AbortController();
  await withTalk(relay(() => {
    setTimeout(() => ctl.abort(), 50);
    return { text: '생각 중', hang: true };
  }), async ({ dir, other, send, load }) => {
    assert.equal((await send('물어봐', { signal: ctl.signal })).status, 'stopped');
    assert.equal(load().messages.at(-1)._stopped, true);
    await assert.rejects(fs.stat(path.join(dir, 'conversations', `${other.id}.lock`)));
  });
});

test('다시 답하기는 어느 대화가 보냈는지 남기고, 고친 질문은 사용자의 것이 된다', async () => {
  await withTalk(() => ({ text: '' }), async ({ ws, other }) => {
    other.messages.push({ role: 'user', content: '한도는?', _from: { id: 'x', title: '출장 준비' } }, { role: 'assistant', content: '12만 원' });
    ws.rewind(other, 1);
    assert.equal(other.messages.at(-1)._from.title, '출장 준비');
    ws.rewind(other, 1, '일비는?');
    assert.equal(other.messages.at(-1)._from, undefined);
  });
});
