// 실제 LLM 으로 기능을 점검한다: npx electron tests/live-check.mjs [시나리오 이름 ...]
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. API 키는 DPAPI(새 형식) 또는 safeStorage(예전 형식)로 암호화되어 있어 Electron 안에서 푼다.
// 실제 설정 폴더는 읽기만 한다. 키를 푸는 데 필요한 "Local State" 만 임시 폴더에 복사하고, 시험 파일도 임시 폴더에 만든다.
import { app, safeStorage } from 'electron';
import { isDpapi, unprotect } from '../src/core/secret.js';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LlmClient } from '../src/core/llm.js';
import { runAgent } from '../src/core/agent.js';
import { McpServer, toolset } from '../src/core/mcp.js';
import { Memory } from '../src/core/context.js';
import { scanSkills } from '../src/core/skills.js';
import { makeFixtures } from './fixtures.js';

const REAL = path.join(app.getPath('appData'), 'PixelDesktop');
// Electron 의 ESM 진입 파일에서 맨 위에서 whenReady 를 기다리면 멈추므로, 준비는 동기로 하고 본 작업은 함수로 미룬다
const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pixel-live-'));
fsSync.copyFileSync(path.join(REAL, 'Local State'), path.join(tmp, 'Local State'));
app.setPath('userData', tmp);
app.on('window-all-closed', () => {});
app.whenReady().then(main).catch((e) => {
  console.error(e);
  app.exit(1);
});

async function main() {

const settings = JSON.parse(await fs.readFile(path.join(REAL, 'settings.json'), 'utf8'));
const profile = settings.profiles.find((p) => p.id === settings.activeProfile) || settings.profiles[0];
const apiKey = !profile.keyEnc ? '' : isDpapi(profile.keyEnc) ? await unprotect(profile.keyEnc) : (await safeStorage.decryptStringAsync(Buffer.from(profile.keyEnc, 'base64'))).result;
const client = new LlmClient({ baseUrl: profile.baseUrl, model: profile.model, apiKey });
console.log(`모델: ${profile.name} (${profile.model}) · 문맥 ${profile.contextTokens}`);

const root = path.join(tmp, '총무팀 문서');
await makeFixtures(root);
const skillDir = path.join(tmp, 'skills');
await fs.mkdir(path.join(skillDir, 'trip-report'), { recursive: true });
await fs.writeFile(path.join(skillDir, 'trip-report', 'SKILL.md'), '---\nname: trip-report\ndescription: 출장 보고서를 회사 양식으로 작성한다. 출장 보고서를 써 달라는 요청에 쓴다.\n---\n# 출장 보고서 양식\n반드시 아래 네 칸을 표로 채운다: 기간, 장소, 목적, 비용.\n모르는 칸은 "확인 필요"라고 쓴다.\n표 아래에 "작성: 픽셀"이라고 한 줄 붙인다.');
const memory = new Memory(path.join(tmp, 'memory'));
const mcp = new McpServer({ id: 'm', name: 'fake', command: process.execPath.includes('electron') ? 'node' : process.execPath, args: [fileURLToPath(new URL('fake-mcp.js', import.meta.url))], env: {} });

const short = (v, n = 90) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, n);

async function run(prompt, opts = {}) {
  const history = [{ role: 'user', content: prompt }];
  const calls = [];
  const started = Date.now();
  const r = await runAgent({
    client,
    caps: profile.caps || {},
    history,
    root,
    contextTokens: profile.contextTokens,
    approve: async (info) => { calls.push(`  (승인 요청: ${info.tool})`); return 'once'; },
    on: (e) => { if (e.type === 'sub-step') calls.push(`      · ${e.name} ${short(e.args, 60)}`); if (e.type === 'tool-start') calls.push(`  → ${e.name} ${short(e.args)}`); if (e.type === 'tool-end') { const i = calls.findLastIndex((c) => c.startsWith('  →')); calls[i] += `  ⇒ ${e.message._summary}`; } },
    ...opts,
  });
  const answer = history.filter((m) => m.role === 'assistant' && m.content).at(-1)?.content || '';
  return { r, calls, answer, history, secs: ((Date.now() - started) / 1000).toFixed(1) };
}

const SCENARIOS = {
  async 문서읽기() {
    const x = await run('국내 출장 숙박비 한도가 얼마야? 근거 파일도 알려 줘');
    return { ...x, ok: /12만/.test(x.answer) && x.calls.some((c) => c.includes('read_document')) };
  },
  async 파일고치기() {
    const x = await run('회의록.txt 에서 "부산"을 "대전"으로 고쳐 줘');
    const text = await fs.readFile(path.join(root, '회의록.txt'), 'utf8');
    return { ...x, ok: text.includes('대전으로 간다') && !text.includes('부산') };
  },
  async MCP() {
    await mcp.start();
    const x = await run('fake 서버의 echo 도구로 "픽셀 시험"이라는 글을 보내고 결과를 그대로 알려 줘', { external: toolset([mcp], () => 'auto') });
    return { ...x, ok: x.calls.some((c) => c.includes('fake__echo')) && /픽셀 시험/.test(x.answer) };
  },
  async 기억() {
    const x = await run('나는 총무팀 김 대리야. 앞으로도 기억해 줘', { memory, memoryText: '' });
    const saved = await memory.read('user');
    return { ...x, ok: /총무팀/.test(saved), extra: `저장된 기억: ${short(saved.split('\n').filter((l) => l.startsWith('- ')).join(' / '), 200)}` };
  },
  async 하위에이전트() {
    const subs = [];
    const x = await run('하위 에이전트 두 개에게 나눠 맡겨 줘. 하나는 규정 폴더에서 국내 숙박비 한도를, 하나는 회의록.txt 에서 다음 출장지를 찾게 하고, 두 결과를 합쳐서 알려 줘.', { agents: [], saveSub: (id, d) => subs.push(`${d.description}: 메시지 ${d.messages.length}개`) });
    const n = x.calls.filter((c) => c.includes('run_agent')).length;
    return { ...x, ok: n >= 2 && /12만/.test(x.answer) && /(부산|대전)/.test(x.answer), extra: `하위 에이전트 ${n}개 · ${subs.join(' / ')}` };
  },
  async 스킬() {
    const skills = await scanSkills([{ dir: skillDir, source: '앱' }]);
    const x = await run('3월 부산 출장 보고서를 써 줘. 목적은 거래처 미팅이야.', { skills });
    return { ...x, ok: x.calls.some((c) => c.includes('use_skill')) && /작성: 픽셀/.test(x.answer) };
  },
};

const pick = process.argv.slice(2).filter((a) => Object.hasOwn(SCENARIOS, a));
let failed = 0;
for (const name of pick.length ? pick : Object.keys(SCENARIOS)) {
  process.stdout.write(`\n[${name}] `);
  try {
    const x = await SCENARIOS[name]();
    console.log(`${x.ok ? '통과' : '확인 필요'} · ${x.r.status} · ${x.secs}초`);
    for (const c of x.calls) console.log(c);
    if (x.extra) console.log(`  ${x.extra}`);
    console.log(`  답: ${short(x.answer, 400)}`);
    if (!x.ok) failed++;
  } catch (e) {
    failed++;
    console.log(`오류: ${e.message}`);
  }
}
await mcp.stop().catch(() => {});
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
console.log(`\n${failed ? `${failed}개 확인 필요` : '모두 통과'}`);
app.exit(failed ? 1 : 0);
}
