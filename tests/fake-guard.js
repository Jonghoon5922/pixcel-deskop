// 시험용 가짜 픽셀 가드. 실제 가드와 같은 주소 규칙(/guard/health, /u/<이름>/v1/…)으로 받아서 목적지로 넘긴다.
// 상태 응답은 실제 가드처럼 목적지의 주소(baseUrl)를 알려 준다. 본문에 "차단어"가 있으면 실제 가드처럼 HTTP 400 과 pixel_guard_error 를 돌려준다.
import http from 'node:http';

export async function fakeGuard(upstreams, { port = 0, name = 'pixel-guard', baseUrls = true } = {}) {
  let seq = 0;
  const seen = []; // { upstream, path, client, auth }
  const server = http.createServer(async (req, res) => {
    const json = (code, v) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    const fail = (code, id, message) => res.writeHead(code, { 'Content-Type': 'application/json', 'x-pixel-guard-id': `rec-${++seq}` }).end(JSON.stringify({ error: { message, type: 'pixel_guard_error', code: id } }));
    if (req.url === '/guard/health') return json(200, { ok: true, name, version: '0.0.0-test', paused: false, upstreams: Object.keys(upstreams).map((n) => ({ name: n, zone: 'internal', ...(baseUrls ? { baseUrl: upstreams[n] } : {}) })) });
    const m = /^\/u\/([^/]+)(\/.*)$/.exec(req.url);
    const target = m && upstreams[decodeURIComponent(m[1])];
    if (!target) return fail(404, 'unknown_upstream', `등록하지 않은 목적지입니다: ${req.url}`);
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({ upstream: decodeURIComponent(m[1]), path: m[2], client: req.headers['x-pixel-client'], auth: req.headers.authorization });
    if (raw.includes('차단어')) return fail(400, 'blocked_by_policy', '픽셀 가드가 이 요청을 차단했습니다. 차단 대상(시험)이 있습니다.');
    const headers = { 'content-type': req.headers['content-type'] || 'application/json' };
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    const up = await fetch(target + m[2].replace(/^\/v1/, ''), { method: req.method, headers, body: req.method === 'GET' ? undefined : raw });
    // 본문에 "돌리기"가 있으면 내부 모델로 돌린 것처럼 알린다
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json', 'x-pixel-guard-id': `rec-${++seq}`, ...(raw.includes("내부로돌려") ? { 'x-pixel-guard-rerouted': 'inner' } : {}) });
    res.end(Buffer.from(await up.arrayBuffer()));
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    port: server.address().port,
    seen,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}
