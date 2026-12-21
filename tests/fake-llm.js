// 시험용 가짜 LLM 서버. reply(body) 가 { text, reasoning, calls, status, error, hang, cut } 를 돌려주면 OpenAI 형식으로 보낸다.
import http from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pieces = (s, n) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) || [];

export async function fakeLlm(reply, { delay = 0, port = 0, models = [{ id: 'qwen-test', max_model_len: 32768 }] } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const json = (code, v) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/v1/models') return json(200, { data: models });
    if (req.url !== '/v1/chat/completions') return json(404, { detail: 'Not Found' });
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    requests.push({ body, auth: req.headers.authorization });
    const r = await reply(body, requests.length);
    if (r.status) return json(r.status, { error: { message: r.error } });
    const calls = (r.calls || []).map(([name, args], i) => ({
      id: `c${requests.length}_${i}`,
      type: 'function',
      function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
    }));
    const finish = calls.length ? 'tool_calls' : 'stop';
    const usage = { prompt_tokens: 100, completion_tokens: 20 };
    if (!body.stream) {
      return json(200, { choices: [{ message: { role: 'assistant', content: r.text || null, reasoning_content: r.reasoning, tool_calls: calls }, finish_reason: finish }], usage });
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    for (const p of pieces(r.reasoning || '', 6)) { send({ reasoning_content: p }); if (delay) await sleep(delay); }
    for (const p of pieces(r.text || '', 5)) { if (res.destroyed) return; send({ content: p }); if (delay) await sleep(delay); }
    if (r.hang) return;
    if (r.cut) return res.destroy();
    calls.forEach((c, index) => {
      send({ tool_calls: [{ index, id: c.id, type: 'function', function: { name: c.function.name, arguments: '' } }] });
      for (const p of pieces(c.function.arguments, 7)) send({ tool_calls: [{ index, function: { arguments: p } }] });
    });
    send({}, finish);
    if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}
