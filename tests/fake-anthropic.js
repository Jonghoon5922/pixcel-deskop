// Anthropic Messages API 를 흉내 내는 시험용 서버. reply(body, req) 가 돌려준 내용을 실제 API 와 같은 SSE 이벤트로 보낸다.
// reply 가 돌려주는 값: { text, thinking, calls: [[name, input], ...], stop, refusal, status, error, splitJson }
import http from 'node:http';

export async function fakeAnthropic(reply, { models = [{ id: 'claude-test', max_input_tokens: 1_000_000, max_tokens: 128_000, adaptive: true }] } = {}) {
  const requests = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const headers = req.headers;
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      requests.push({ path: url.pathname, headers });
      return json(res, 200, { data: models.map(model), has_more: false, first_id: null, last_id: null });
    }
    const one = url.pathname.match(/^\/v1\/models\/(.+)$/);
    if (req.method === 'GET' && one) {
      requests.push({ path: url.pathname, headers });
      const m = models.find((x) => x.id === decodeURIComponent(one[1]));
      return m ? json(res, 200, model(m)) : json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'model not found' } });
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/messages') return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'no route' } });
    const body = JSON.parse(raw);
    requests.push({ path: url.pathname, headers, body });
    // SDK 1.x 는 API 키를 Authorization: Bearer 로 보낸다. 예전 방식(x-api-key)도 받는다
    const key = headers['x-api-key'] || String(headers.authorization || '').replace(/^Bearer /, '');
    if (key !== 'sk-ant-test') return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    if (!models.some((m) => m.id === body.model)) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `model: ${body.model}` } });
    const r = await reply(body, requests.at(-1));
    if (r.status) return json(res, r.status, { type: 'error', error: { type: 'api_error', message: r.error || 'error' } });

    const content = [];
    if (r.thinking) content.push({ type: 'thinking', thinking: r.thinking, signature: `sig-${++n}` });
    if (r.text) content.push({ type: 'text', text: r.text });
    for (const [name, input] of r.calls || []) content.push({ type: 'tool_use', id: `toolu_${++n}`, name, input });
    const stop = r.refusal ? 'refusal' : r.stop || (r.calls?.length ? 'tool_use' : 'end_turn');
    const usage = { input_tokens: 10, cache_creation_input_tokens: 80, cache_read_input_tokens: 10, output_tokens: 20 };
    const msg = { id: `msg_${++n}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stop, stop_sequence: null, stop_details: r.refusal ? { type: 'refusal', category: 'cyber', explanation: null } : null, usage };
    if (!body.stream) return json(res, 200, msg);

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { ...msg, content: [], stop_reason: null, stop_details: null, usage: { ...usage, output_tokens: 1 } } });
    content.forEach((b, index) => {
      if (b.type === 'thinking') {
        send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
        send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: b.thinking } });
        send('content_block_delta', { index, delta: { type: 'signature_delta', signature: b.signature } });
      } else if (b.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } });
        for (const part of b.text.match(/[\s\S]{1,5}/g)) send('content_block_delta', { index, delta: { type: 'text_delta', text: part } });
      } else {
        send('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
        const s = r.badJson ? '{"path": "a' : JSON.stringify(b.input);
        for (const part of s.match(/[\s\S]{1,7}/g) || []) send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: part } });
      }
      send('content_block_stop', { index });
    });
    send('message_delta', { delta: { stop_reason: stop, stop_sequence: null, stop_details: msg.stop_details }, usage: { output_tokens: usage.output_tokens } });
    send('message_stop', {});
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

function model(m) {
  return {
    type: 'model', id: m.id, display_name: m.id, created_at: '2026-01-01T00:00:00Z',
    max_input_tokens: m.max_input_tokens, max_tokens: m.max_tokens,
    capabilities: { thinking: { supported: Boolean(m.adaptive), types: { adaptive: { supported: Boolean(m.adaptive) }, enabled: { supported: !m.adaptive } } } },
  };
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
}
