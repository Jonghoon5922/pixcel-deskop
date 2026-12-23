// 실제 LLM 으로 긴 대화 요약을 점검한다: node tests/live-compact-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 하고, 대화는 임시 폴더에 둔다.
// 앞부분에만 나오는 사실(호텔 이름, 금액, 사번)을 요약한 뒤에도 답할 수 있는지 본다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir, Workspace } from '../src/core/workspace.js';

const real = JSON.parse(await fs.readFile(path.join(dataDir(), 'settings.json'), 'utf8'));
const profile = real.profiles.find((p) => p.id === real.activeProfile) || real.profiles[0];
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-live-compact-'));
await fs.writeFile(path.join(tmp, 'settings.json'), JSON.stringify({ profiles: [profile], activeProfile: profile.id, mcp: [], builtin: {} }));
const ws = new Workspace({ dir: tmp, app: 'pixel-cli' });
console.log(`모델: ${profile.name} (${profile.model}), 문맥 ${profile.contextTokens}`);

const filler = (topic) => `${topic}에 대해 정리하면 다음과 같습니다. ${'관련 규정과 절차를 확인했고, 담당 부서와 일정도 함께 검토했습니다. '.repeat(40)}`;
const messages = [
  { role: 'user', content: '다음 주 부산 출장 준비를 도와줘. 내 사번은 A-20417 이야.' },
  { role: 'assistant', content: '네, 사번 A-20417 로 부산 출장 준비를 돕겠습니다. 날짜와 숙소를 알려 주세요.' },
  { role: 'user', content: '숙소는 해운대 블루오션 호텔로 정했고, 1박에 13만 5천 원이야. 2박 할 거야.' },
  { role: 'assistant', content: `해운대 블루오션 호텔, 1박 13만 5천 원, 2박으로 기록했습니다. ${filler('숙박비 한도')}` },
];
for (let i = 1; i <= 6; i++) messages.push({ role: 'user', content: `출장 준비 ${i}단계도 확인해 줘.` }, { role: 'assistant', content: filler(`준비 ${i}단계`) });
messages.push({ role: 'user', content: '내 사번과 호텔 이름, 1박 금액을 한 줄로 다시 알려 줘.' });
const chat = { id: crypto.randomUUID(), title: '부산 출장', created: Date.now(), messages, folder: null };

let ok = true;
const events = [];
const t = Date.now();
const r = await ws.compact(chat, { profile, trigger: 'manual', on: (e) => events.push(e) });
console.log(`요약: ${((Date.now() - t) / 1000).toFixed(1)}초, 메시지 ${r?.count}개, 약 ${r?.before} → ${r?.after} 토큰`);
console.log(`--- 요약 ---\n${chat.compact?.summary}\n------------`);
for (const fact of ['A-20417', '블루오션']) {
  if (!chat.compact?.summary.includes(fact)) {
    ok = false;
    console.log(`실패: 요약에 "${fact}"가 없습니다`);
  }
}
const end = await ws.runTurn(chat, { profile, on: () => {} });
const answer = chat.messages.at(-1).content || '';
console.log(`답(${end.status}): ${answer}`);
for (const fact of ['A-20417', '블루오션', /13만\s*5천|135,?000/]) {
  if (typeof fact === 'string' ? !answer.includes(fact) : !fact.test(answer)) {
    ok = false;
    console.log(`실패: 답에 ${fact} 가 없습니다`);
  }
}
await fs.rm(tmp, { recursive: true, force: true });
console.log(ok ? '실제 모델 요약 점검 통과' : '실제 모델 요약 점검 실패');
process.exit(ok ? 0 : 1);
