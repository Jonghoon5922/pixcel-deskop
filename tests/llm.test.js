// LLM 클라이언트가 잠깐 난 오류와 답변 길이 한도의 이름을 다루는 방식을 시험한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fakeLlm } from './fake-llm.js';
import { LlmClient, probe, retryWait } from '../src/core/llm.js';

const ask = [{ role: 'user', content: '안녕' }];

async function withLlm(reply, fn) {
  const s = await fakeLlm(reply, { delay: 20 }); // 끊기 전에 답변의 첫 조각이 닿게 한다
  try {
    return await fn(new LlmClient({ baseUrl: s.url, model: 'qwen-test', idleMs: 3000, retryWaits: [5, 5] }), s.requests);
  } finally {
    await s.close();
  }
}

test('서버가 잠깐 바쁘면 두 번까지 다시 보내고, 그래도 안 되면 오류를 알린다', async () => {
  await withLlm((b, n) => (n < 3 ? { status: 503, error: 'busy' } : { text: '네' }), async (c, reqs) => {
    assert.equal((await c.chat({ messages: ask })).text, '네');
    assert.equal(reqs.length, 3);
  });
  await withLlm(() => ({ status: 503, error: 'busy' }), async (c, reqs) => {
    await assert.rejects(c.chat({ messages: ask }), /HTTP 503/);
    assert.equal(reqs.length, 3);
  });
});

test('다시 보내도 소용없는 오류와 답변 도중의 오류는 한 번만 보낸다', async () => {
  for (const r of [{ status: 500, error: 'x' }, { status: 400, error: 'x' }, { status: 401, error: 'x' }, { status: 429, error: 'You exceeded your current quota' }, { text: '반쯤 온 답', cut: true }]) {
    await withLlm(() => r, async (c, reqs) => {
      await assert.rejects(c.chat({ messages: ask }));
      assert.equal(reqs.length, 1, JSON.stringify(r));
    });
  }
});

test('답변 전에 연결이 끊기면 다시 보낸다', async () => {
  let n = 0;
  const srv = http.createServer((req, res) => {
    if (++n === 1) return req.socket.destroy();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'a' }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const c = new LlmClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, model: 'a', retryWaits: [5] });
    assert.equal((await c.listModels())[0].id, 'a');
    assert.equal(n, 2);
  } finally {
    srv.close();
  }
});

test('기다리는 시간은 서버가 정한 값을 따르되 20초가 넘으면 다시 보내지 않는다', () => {
  const e = { kind: 'http', status: 429, again: true };
  assert.equal(retryWait(e, 0), 1000);
  assert.equal(retryWait({ ...e, retryAfter: 7000 }, 0), 7000);
  assert.equal(retryWait({ ...e, retryAfter: 60_000 }, 0), null);
  assert.equal(retryWait(e, 2), null);
});

test('다시 보내기를 기다리는 중에도 바로 멈춘다', async () => {
  const s = await fakeLlm(() => ({ status: 503, error: 'busy' }));
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const t = Date.now();
  await assert.rejects(new LlmClient({ baseUrl: s.url, model: 'x', retryWaits: [10_000] }).chat({ messages: ask, signal: ctl.signal }), { name: 'AbortError' });
  assert.ok(Date.now() - t < 5000);
  await s.close();
});

test('max_tokens 를 거절하는 모델에는 max_completion_tokens 로 보내 연결 시험을 통과한다', async () => {
  const reply = (b) => {
    if ('max_tokens' in b) return { status: 400, error: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." };
    return b.tools ? { calls: [['get_office_code', { office: '서울' }]] } : { text: '확인' };
  };
  await withLlm(reply, async (c, reqs) => {
    assert.deepEqual(await probe(c), { stream: true, usage: true, tools: true, streamTools: true, toolNote: '' });
    assert.equal(reqs.filter((r) => 'max_tokens' in r.body).length, 1, '한 번 거절당하면 다음부터 바로 바꿔 보낸다');
    assert.equal(reqs.at(-1).body.max_completion_tokens, 2048);
  });
  await withLlm(() => ({ text: '확인' }), async (c, reqs) => {
    await c.chat({ messages: ask, maxTokens: 10 });
    assert.equal(reqs[0].body.max_tokens, 10, '받아 주는 서버에는 그대로 보낸다');
  });
});
