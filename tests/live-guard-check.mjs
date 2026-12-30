// 실제 LLM 을 실제 픽셀 가드에 거쳐서 점검한다: node tests/live-guard-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 하고, 임시 폴더에서 돈다.
// 가드는 그 소스(기본: ../pixel-guard, PIXEL_GUARD_DIR 로 변경)를 임시 설정과 임의의 포트로 띄운다. 사용자의 가드 설정과 기록은 건드리지 않는다.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataDir, Workspace } from '../src/core/workspace.js';
import { normalizeBaseUrl } from '../src/core/llm.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const guardDir = process.env.PIXEL_GUARD_DIR || path.resolve(here, '..', '..', 'pixel-guard');
const entry = path.join(guardDir, 'src', 'index.js');
if (!existsSync(entry)) {
  console.log(`건너뜀: 픽셀 가드의 소스가 없습니다 (${guardDir})`);
  process.exit(0);
}
const { startGateway } = await import(pathToFileURL(entry).href);

const real = JSON.parse(await fs.readFile(path.join(dataDir(), 'settings.json'), 'utf8'));
const picked = real.profiles.find((p) => p.id === real.activeProfile) || real.profiles[0];
if (picked.kind === 'anthropic') {
  console.log('건너뜀: 선택된 연결이 Claude API 입니다. 가드는 아직 OpenAI 호환 방식만 받습니다.');
  process.exit(0);
}
const profile = { ...picked, guard: true };
const baseUrl = normalizeBaseUrl(profile.baseUrl);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-live-guard-'));
const work = path.join(tmp, 'work');
await fs.mkdir(work);
await fs.writeFile(path.join(work, 'notice.txt'), '사내 공지\n다음 회의는 목요일 오후 3시, 장소는 7층 회의실입니다.\n');
const PHONE = '010-2345-6789'; // 지어낸 번호
console.log(`모델: ${profile.name} (${profile.model})`);

const fails = [];
const check = (ok, what) => {
  console.log(`  ${ok ? '통과' : '실패'}: ${what}`);
  if (!ok) fails.push(what);
};

/** zone 을 바꿔 가며 가드를 띄우고 fn 을 돌린다 */
async function withGuard(zone, fn) {
  const home = path.join(tmp, `guard-${zone}`);
  const gw = await startGateway({ config: { port: 0, upstreams: [{ name: 'live', baseUrl, zone }] }, baseDir: home });
  await fs.mkdir(path.join(tmp, `pixel-${zone}`), { recursive: true });
  await fs.writeFile(path.join(tmp, `pixel-${zone}`, 'settings.json'), JSON.stringify({ profiles: [profile], activeProfile: profile.id, mcp: [], builtin: {}, guard: { port: gw.port } }));
  const ws = new Workspace({ dir: path.join(tmp, `pixel-${zone}`), app: 'pixel-cli' });
  ws.guardOpts = { waitMs: 300, launch: () => false };
  const turn = async (content, folder) => {
    const chat = { id: crypto.randomUUID(), title: '가드 점검', created: Date.now(), messages: [{ role: 'user', content, _ts: Date.now() }], folder };
    const tools = [];
    const t = Date.now();
    const end = await ws.runTurn(chat, { profile, approve: async () => 'once', on: (e) => { if (e.type === 'tool-start') tools.push(e.name); } });
    console.log(`  ${((Date.now() - t) / 1000).toFixed(1)}초  상태 ${end.status}${end.error ? ` (${end.error})` : ''}  도구: ${tools.join(', ') || '(없음)'}`);
    return { end, chat, tools, answer: chat.messages.at(-1) };
  };
  const records = async () => {
    await gw.audit.flush();
    return gw.audit.list({ limit: 50 });
  };
  try {
    await fn({ gw, turn, records });
  } finally {
    await gw.close().catch(() => {});
  }
}

console.log('\n[1] 내부 목적지: 가드를 거쳐 답을 받고, 도구를 써서 파일을 읽는다');
await withGuard('internal', async ({ turn, records }) => {
  const a = await turn('"확인했습니다"라고만 답해 줘.');
  check(a.end.status === 'done' && /확인/.test(a.answer.content || ''), '가드를 거쳐 답을 받았다');
  check(Boolean(a.answer._guard?.id), '답에 가드의 기록 번호가 남았다');
  check(!/<think>/.test(a.answer.content || ''), '답에 생각 태그가 섞이지 않았다');
  const b = await turn('notice.txt 를 읽고 다음 회의가 무슨 요일 몇 시인지 알려 줘.', work);
  console.log(`  답: ${(b.answer.content || '').replace(/\s+/g, ' ').slice(0, 120)}`);
  check(b.end.status === 'done' && b.tools.includes('read_document'), '가드를 거쳐도 도구 호출이 된다');
  check(/목요일/.test(b.answer.content || '') && /3\s*시/.test(b.answer.content || ''), '읽은 내용으로 답했다');
  const recs = await records();
  const chats = recs.filter((r) => /chat\/completions/.test(r.path || ''));
  check(chats.length >= 3 && chats.every((r) => r.upstream === 'live' && r.client === 'pixel-cli'), `가드의 기록에 요청이 남았다 (${chats.length}건)`);
  check(recs.some((r) => r.id === b.answer._guard?.id), '답의 번호로 가드의 기록을 찾을 수 있다');
});

console.log('\n[2] 외부 목적지로 등록했을 때: 개인 정보를 가려서 보내고, 답에서는 되돌린다');
await withGuard('external', async ({ turn, records }) => {
  const a = await turn(`아래 문장을 한 글자도 바꾸지 말고 그대로 한 번만 다시 적어 줘.\n담당자 연락처는 ${PHONE} 입니다.`);
  console.log(`  답: ${(a.answer.content || '').replace(/\s+/g, ' ').slice(0, 60)}…`);
  const rec = (await records()).find((r) => r.id === a.answer._guard?.id);
  const masked = rec?.findings?.some((f) => f.direction === 'out' && f.action === 'mask');
  check(a.end.status === 'done', '답을 받았다');
  check(Boolean(masked), '가드가 나가는 전화번호를 가렸다');
  check(!JSON.stringify(rec?.request || '').includes(PHONE), '가드의 기록에 전화번호가 남지 않았다');
  check((a.answer.content || '').includes(PHONE), '모델은 자리 표시만 받았는데, 답에는 원래 값이 돌아왔다');
});

await fs.rm(tmp, { recursive: true, force: true });
console.log(fails.length ? `\n실패 ${fails.length}건: ${fails.join(' / ')}` : '\n모든 확인을 통과했습니다.');
process.exit(fails.length ? 1 : 0);
