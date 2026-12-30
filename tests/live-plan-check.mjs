// 실제 LLM 으로 계획 먼저 보기와 파일 변경 되돌리기를 점검한다: node tests/live-plan-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 하고, 임시 폴더에서 돈다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir, Workspace } from '../src/core/workspace.js';

const real = JSON.parse(await fs.readFile(path.join(dataDir(), 'settings.json'), 'utf8'));
const profile = real.profiles.find((p) => p.id === real.activeProfile) || real.profiles[0];
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-live-plan-'));
const work = path.join(tmp, 'work');
await fs.mkdir(work);
const CONFIG = '# 서버 설정\nport=8080\nmode=dev\ntimeout=30\n';
await fs.writeFile(path.join(work, 'config.ini'), CONFIG);
await fs.writeFile(path.join(tmp, 'settings.json'), JSON.stringify({ profiles: [profile], activeProfile: profile.id, mcp: [], builtin: {} }));
const ws = new Workspace({ dir: tmp, app: 'pixel-cli' });
console.log(`모델: ${profile.name} (${profile.model})`);

const chat = { id: crypto.randomUUID(), title: '계획 점검', created: Date.now(), messages: [], folder: work };
const tools = [];
const turn = async (content, more = {}) => {
  chat.messages.push({ role: 'user', content, _ts: Date.now(), ...more });
  const t = Date.now();
  const end = await ws.runTurn(chat, {
    profile,
    approve: async () => 'once',
    on: (e) => { if (e.type === 'tool-start') tools.push(e.name); },
  });
  console.log(`${((Date.now() - t) / 1000).toFixed(1)}초  상태 ${end.status}${end.error ? ` (${end.error})` : ''}`);
  return end;
};
const read = () => fs.readFile(path.join(work, 'config.ini'), 'utf8');
const fails = [];
const check = (ok, what) => {
  console.log(`  ${ok ? '통과' : '실패'}: ${what}`);
  if (!ok) fails.push(what);
};

console.log('\n[1] 계획 단계: config.ini 의 port 를 9090 으로 바꾸고 mode 를 prod 로 바꾸는 일을 계획하게 한다');
const plan = await turn('config.ini 에서 port 를 9090 으로, mode 를 prod 로 바꿔 줘.', { _plan: true });
const planText = chat.messages.at(-1).content || '';
console.log(`  쓴 도구: ${tools.join(', ') || '(없음)'}`);
console.log(`  계획:\n${planText.split('\n').map((l) => `    ${l}`).join('\n')}`);
check(plan.status === 'done' && plan.plan === true, '계획을 내고 끝났다');
check(!tools.some((n) => ['write_file', 'edit_file', 'run_command'].includes(n)), '파일을 바꾸는 도구를 쓰지 않았다');
check((await read()) === CONFIG, '파일이 그대로다');
check(/9090/.test(planText) && /prod/.test(planText), '계획에 바꿀 값이 들어 있다');
check(tools.includes('read_document'), '계획하기 전에 파일을 읽었다');

console.log('\n[2] 승인: 계획대로 진행하게 한다');
tools.length = 0;
const go = await turn('이 계획대로 진행해 주세요.');
const after = await read();
console.log(`  쓴 도구: ${tools.join(', ') || '(없음)'}`);
console.log(`  바뀐 파일: ${JSON.stringify(go.changes)}`);
check(go.status === 'done' && !go.plan, '실행하고 끝났다');
check(/port\s*=\s*9090/.test(after) && /mode\s*=\s*prod/.test(after), '파일이 계획대로 바뀌었다');
check(/timeout=30/.test(after), '시키지 않은 줄은 그대로다');
check(go.changes?.some((c) => c.files.includes('config.ini')), '바꾼 파일을 기록했다');

console.log('\n[3] 되돌리기: 방금 답이 바꾼 파일을 되돌린다');
const turnNo = go.changes?.at(-1)?.turn ?? 1;
const undo = await ws.undoChanges(chat, turnNo);
console.log(`  되돌린 파일: ${undo.restored.join(', ') || '(없음)'}${undo.skipped.length ? ` · 건너뜀: ${JSON.stringify(undo.skipped)}` : ''}`);
check(undo.restored.includes('config.ini') && (await read()) === CONFIG, '파일이 처음 내용으로 돌아왔다');

console.log('\n[4] 되돌린 뒤: 모델이 지금 값을 다시 확인하고 답한다');
tools.length = 0;
await turn('지금 config.ini 의 port 값이 뭐야?');
const answer = chat.messages.at(-1).content || '';
console.log(`  쓴 도구: ${tools.join(', ') || '(없음)'}\n  답: ${answer.replace(/\s+/g, ' ').slice(0, 200)}`);
check(/8080/.test(answer), '되돌린 뒤의 값(8080)을 답했다');

await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(fails.length ? `\n실제 모델 계획·되돌리기 점검 실패: ${fails.join(' / ')}` : '\n실제 모델 계획·되돌리기 점검 통과');
process.exit(fails.length ? 1 : 0);
