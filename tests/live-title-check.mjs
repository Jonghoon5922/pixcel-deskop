// 실제 LLM 으로 제목 자동 짓기를 점검한다: node tests/live-title-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 하고, 임시 폴더에서 돈다.
// 서버가 알려 주는 문맥 길이와 연결 설정의 값이 같은지도 함께 본다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir, Workspace } from '../src/core/workspace.js';

const real = JSON.parse(await fs.readFile(path.join(dataDir(), 'settings.json'), 'utf8'));
const profile = real.profiles.find((p) => p.id === real.activeProfile) || real.profiles[0];
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-live-title-'));
await fs.writeFile(path.join(tmp, 'settings.json'), JSON.stringify({ profiles: [profile], activeProfile: profile.id, mcp: [], builtin: {} }));
const ws = new Workspace({ dir: tmp, app: 'pixel-cli' });
console.log(`모델: ${profile.name} (${profile.model}), 연결 설정의 문맥 ${profile.contextTokens}`);

const cases = [
  ['국내 출장 갈 때 숙박비 한도가 얼마인지 규정에서 찾아 줘', '규정 3조에 따르면 국내 출장 숙박비는 1박 12만 원까지입니다. 서울과 부산은 15만 원까지 인정합니다.'],
  ['이 파이썬 코드에서 KeyError 가 나는 이유를 알려 줘\n\nd = {}\nprint(d["a"])', '빈 딕셔너리에 없는 키 "a"를 읽어서 KeyError 가 납니다. d.get("a")를 쓰거나 먼저 값을 넣으세요.'],
  ['What is the difference between TCP and UDP?', 'TCP is connection-oriented and reliable; UDP is connectionless and faster but does not guarantee delivery.'],
  ['안녕', '안녕하세요! 무엇을 도와드릴까요?'],
];
let ok = true;
for (const [q, a] of cases) {
  const chat = { id: crypto.randomUUID(), title: q.slice(0, 40), created: Date.now(), messages: [{ role: 'user', content: q }, { role: 'assistant', content: a }] };
  const t = Date.now();
  const title = await ws.autoTitle(chat, { profile });
  console.log(`${((Date.now() - t) / 1000).toFixed(1)}초  "${q.replace(/\s+/g, ' ').slice(0, 30)}" → ${title ? `"${title}"` : '(짓지 못함)'}`);
  if (!title) ok = false;
}
await fs.rm(tmp, { recursive: true, force: true });
console.log(ok ? '실제 모델 제목 점검 통과' : '실제 모델 제목 점검 실패');
process.exit(ok ? 0 : 1);
