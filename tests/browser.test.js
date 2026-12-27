// 요소가 많은 페이지와 안쪽 화면(iframe)을 실제 Edge·Chrome 으로 읽고 조작해 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Browser, findBrowser } from '../src/core/browser.js';
import { runTool } from '../src/core/tools.js';

const PAGES = {
  '/many': '<title>많음</title>' + Array.from({ length: 200 }, (_, i) => `<button onclick="document.title='누름 ${i + 1}'">단추 ${i + 1}</button>`).join(''),
  '/frames': (port) => `<title>포털</title><h1>바깥 글</h1><button>바깥 단추</button><div style="height:1500px"></div>
    <iframe name=near src="/inner" style="margin:40px;width:400px;height:200px"></iframe>
    <iframe src="http://localhost:${port}/other" style="margin:40px;width:500px;height:400px"></iframe>
    <iframe src="/inner?hidden" style="display:none"></iframe><iframe src="/inner?unseen" style="visibility:hidden"></iframe>
    <a href="/after" target=near>안쪽에서 열기</a>`,
  '/inner': '<p>같은 사이트 글</p><button onclick="this.textContent=\'눌린 단추\'">안쪽 단추</button><a href="/after">안쪽 링크</a>',
  '/other': (port) => `<p>다른 사이트 글</p><form action="/found"><input name=q placeholder="상품" value="옛값"><button>찾기</button></form><iframe src="http://127.0.0.1:${port}/deep" style="margin:30px;border:5px solid"></iframe>`,
  '/deep': '<select aria-label="지역"><option>서울</option><option>부산</option></select><button onclick="this.textContent=\'깊이 눌림\'">깊은 단추</button>',
  '/after': '<p>바뀐 안쪽 글</p>',
};

test('요소가 많은 페이지와 안쪽 화면을 끝까지 보고 조작한다', { skip: !findBrowser() }, async () => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const page = PAGES[u.pathname];
    const body = u.pathname === '/found' ? `<p>찾은 것: ${u.searchParams.get('q')}</p>` : typeof page === 'function' ? page(srv.address().port) : page || '';
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html>${body}`);
  });
  await new Promise((r) => srv.listen(0, r));
  const site = `http://127.0.0.1:${srv.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-frames-'));
  const browser = new Browser({ dir, headless: true });
  const run = async (name, args) => (await runTool(name, args, { browser })).text;
  const ref = (t, name) => Number(t.match(new RegExp(`\\[(\\d+)\\] [^\\n]*${name}`))[1]);
  try {
    let t = await run('browser_open', { url: `${site}/many` });
    assert.match(t, /\[120\] 단추 "단추 120"/);
    assert.ok(!t.includes('[121]'));
    assert.match(t, /요소 200개 중 1~120번입니다. 더 보려면 browser_read 를 ref_from=121/);
    t = await run('browser_read', { ref_from: 121 });
    assert.match(t, /\[121\] 단추 "단추 121"[\s\S]*\[200\] 단추 "단추 200"\n\(요소 200개 중 121~200번입니다\.\)/);
    assert.match(await run('browser_click', { ref: 180 }), /제목: 누름 180/, '목록에 보이지 않는 번호도 누른다');

    t = await run('browser_open', { url: `${site}/frames` });
    assert.match(t, /바깥 글[\s\S]*같은 사이트 글[\s\S]*다른 사이트 글/);
    assert.match(t, /"깊은 단추" \(안쪽 화면 3\)/);
    assert.ok(!/hidden|unseen/.test(t), '보이지 않는 안쪽 화면은 뺀다');
    t = await run('browser_click', { ref: ref(t, '안쪽 단추') });
    assert.match(t, /눌린 단추/);
    t = await run('browser_click', { ref: ref(t, '깊은 단추') });
    assert.match(t, /깊이 눌림/);
    t = await run('browser_type', { ref: ref(t, '지역'), text: '부산' });
    assert.match(t, /지역" = 부산/);
    t = await run('browser_type', { ref: ref(t, '상품'), text: '사과', submit: true });
    assert.match(t, /찾은 것: 사과/, '다른 사이트의 안쪽 화면에도 입력한다');
    const old = ref(t, '안쪽 링크');
    t = await run('browser_click', { ref: old });
    assert.match(t, /주소: [^\n]*\/frames\n[\s\S]*바뀐 안쪽 글/, '안쪽 링크는 안쪽에서 열린다');
    t = await run('browser_open', { url: `${site}/frames` });
    t = await run('browser_click', { ref: ref(t, '안쪽에서 열기') });
    assert.match(t, /주소: [^\n]*\/frames\n[\s\S]*바뀐 안쪽 글/, '안쪽 화면을 가리키는 링크도 그 화면에서 열린다');
  } finally {
    await browser.quit();
    srv.closeAllConnections();
    srv.close();
    await new Promise((r) => setTimeout(r, 1000));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
  }
});
