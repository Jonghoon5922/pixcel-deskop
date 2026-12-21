// 시험용 가짜 원격 MCP 서버. 두 방식을 함께 연다.
//   /mcp     StreamableHTTP: POST 로 JSON-RPC 를 받고 JSON 으로 답한다(세션 ID 를 준다)
//   /legacy  예전 SSE 방식: POST 는 405 로 거절하고, GET 으로 이벤트 스트림을 열어 보낼 주소를 알려 준 뒤 답을 스트림으로 보낸다
// token 을 주면 Authorization: Bearer <token> 이 없는 요청을 401 로 거절한다
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { respond } from './fake-mcp-core.js';

export async function fakeHttpMcp({ token } = {}) {
  const streams = new Map();
  const seen = { headers: [] };
  const body = (req) => new Promise((r) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => r(b)); });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.headers.push(req.headers);
    if (token && req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
    if (url.pathname === '/mcp') {
      if (req.method === 'GET') return res.writeHead(405).end();
      if (req.method === 'DELETE') return res.writeHead(200).end();
      const m = JSON.parse(await body(req));
      const list = Array.isArray(m) ? m : [m];
      const out = list.map(respond).filter(Boolean);
      if (!out.length) return res.writeHead(202).end();
      const headers = { 'content-type': 'application/json' };
      if (list.some((x) => x.method === 'initialize')) headers['mcp-session-id'] = randomUUID();
      return res.writeHead(200, headers).end(JSON.stringify(Array.isArray(m) ? out : out[0]));
    }
    if (url.pathname === '/legacy') {
      if (req.method !== 'GET') return res.writeHead(405).end();
      const id = randomUUID();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`event: endpoint\ndata: /legacy/messages?session=${id}\n\n`);
      streams.set(id, res);
      req.on('close', () => streams.delete(id));
      return;
    }
    if (url.pathname === '/legacy/messages' && req.method === 'POST') {
      const s = streams.get(url.searchParams.get('session'));
      if (!s) return res.writeHead(404).end();
      const r = respond(JSON.parse(await body(req)));
      res.writeHead(202).end();
      if (r) s.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${base}/mcp`,
    legacyUrl: `${base}/legacy`,
    seen,
    close: () => { for (const s of streams.values()) s.end(); server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}
