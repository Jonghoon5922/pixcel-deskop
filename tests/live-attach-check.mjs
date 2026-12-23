// 실제 LLM 으로 첨부를 점검한다: node tests/live-attach-check.mjs
// 앱에 등록해 둔 LLM(선택된 것)을 쓴다. 실제 설정 폴더는 읽기만 하고, 대화와 첨부는 임시 폴더에 둔다.
// 1) 글자를 그린 이미지를 읽는지 2) 붙인 문서(docx)의 내용으로 답하는지 본다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dataDir, Workspace } from '../src/core/workspace.js';
import { makeFixtures } from './fixtures.js';

const real = JSON.parse(await fs.readFile(path.join(dataDir(), 'settings.json'), 'utf8'));
const profile = real.profiles.find((p) => p.id === real.activeProfile) || real.profiles[0];
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-live-attach-'));
await fs.writeFile(path.join(tmp, 'settings.json'), JSON.stringify({ profiles: [profile], activeProfile: profile.id, mcp: [], builtin: {} }));
const ws = new Workspace({ dir: tmp, app: 'pixel-cli' });
console.log(`모델: ${profile.name} (${profile.model})`);

// 글자를 그린 시험 이미지(화면을 찍지 않는다)
const png = path.join(tmp, '영수증.png');
const ps = `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap 520,200; $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::White); $f = New-Object System.Drawing.Font('Malgun Gothic', 26); $g.DrawString('택시 영수증', $f, [System.Drawing.Brushes]::Black, 20, 20); $g.DrawString('합계 23,700원', $f, [System.Drawing.Brushes]::Black, 20, 100); $b.Save('${png.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`;
spawnSync('powershell.exe', ['-NoProfile', '-Command', ps]);
const docs = path.join(tmp, 'docs');
await makeFixtures(docs);

let ok = true;
const ask = async (text, file, expect) => {
  const att = await ws.attach({ file });
  const chat = { id: crypto.randomUUID(), title: text, created: Date.now(), messages: [{ role: 'user', content: text, _attachments: [att] }], folder: null };
  const t = Date.now();
  const end = await ws.runTurn(chat, { profile: { ...profile, caps: { ...profile.caps, tools: false } } });
  const answer = chat.messages.at(-1).content || end.error || '';
  const pass = end.status === 'done' && expect.test(answer);
  ok &&= pass;
  console.log(`${pass ? '통과' : '실패'} (${((Date.now() - t) / 1000).toFixed(1)}초) ${path.basename(file)}: ${answer.replace(/\s+/g, ' ').slice(0, 200)}`);
};
await ask('이 영수증의 합계 금액만 숫자로 알려 줘.', png, /23,?700/);
await ask('붙인 규정에서 국내 출장 숙박비 한도를 한 줄로 알려 줘.', path.join(docs, '규정', '출장비 규정.docx'), /12만/);
await fs.rm(tmp, { recursive: true, force: true });
console.log(ok ? '실제 모델 첨부 점검 통과' : '실제 모델 첨부 점검 실패');
process.exit(ok ? 0 : 1);
