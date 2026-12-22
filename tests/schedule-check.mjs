// 예약 실행 점검(앱이 꺼져 있을 때): 작업 스케줄러가 앱을 띄우면 창 없이 예약을 실행하고, 결과를 남기고, 스스로 끝나는지 본다.
// node tests/schedule-check.mjs   (포장된 앱: PIXEL_APP_EXE=dist/win-unpacked/PixelDesktop.exe)
// 임시 데이터 폴더와 작업 스케줄러의 \PixelDesktopTest\ 폴더만 쓰고, 끝나면 지운다.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import electron from 'electron';
import { fakeLlm } from './fake-llm.js';
import * as winTasks from '../src/core/winTasks.js';

if (!winTasks.supported()) {
  console.log('Windows 가 아니라 건너뜁니다');
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-sched-')));
const data = path.join(base, 'data');
const work = path.join(base, '작업 폴더');
await fs.mkdir(data);
await fs.mkdir(work);
await fs.writeFile(path.join(work, '할 일.txt'), '보고서 제출');
const llm = await fakeLlm((b) => {
  const last = b.messages.at(-1);
  if (last.role === 'tool') return { text: `오늘 할 일: ${last.content.includes('보고서 제출') ? '보고서 제출' : '모름'}` };
  if (!b.tools) return { text: '확인' };
  return { calls: [['read_document', { path: '할 일.txt' }]] };
});
const settingsFile = path.join(data, 'settings.json');
const read = async () => JSON.parse(await fs.readFile(settingsFile, 'utf8'));
const created = new Date(2026, 0, 1).getTime();
await fs.writeFile(
  settingsFile,
  JSON.stringify({
    profiles: [{ id: 'p1', name: '시험', baseUrl: llm.url, model: 'qwen-test', contextWindow: 32768 }],
    activeProfile: 'p1',
    schedules: [{ id: 'chk00001', name: '아침 할 일', prompt: '할 일 파일을 읽고 알려 줘', folder: work, profile: null, repeat: 'daily', time: '03:00', date: null, days: [], every: 0, chat: 'same', auto: false, enabled: true, created, chatId: null, last: null }],
  }),
);

const exe = process.env.PIXEL_APP_EXE;
const env = { ...process.env, PIXEL_NO_UPDATE: '1', PIXEL_SCHEDULE_LINGER_MS: '0' };
delete env.PIXEL_DESKTOP_DATA;
/** 작업 스케줄러와 같은 모양으로 앱을 띄운다 */
const launch = () =>
  new Promise((resolve) => {
    const p = spawn(exe || electron, [...(exe ? [] : ['.']), '--run-schedule=chk00001', `--pixel-data=${data}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => p.kill(), 60_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });

try {
  // 1) 앱이 꺼져 있을 때: 창 없이 실행하고 끝낸다
  const t0 = Date.now();
  const r = await launch();
  assert.equal(r.code, 0, r.out.slice(-1500));
  let [sc] = (await read()).schedules;
  assert.equal(sc.last?.status, 'done', JSON.stringify(sc.last));
  assert.ok(sc.last.at >= t0);
  const chatFile = path.join(data, 'conversations', `${sc.last.chatId}.json`);
  let chat = JSON.parse(await fs.readFile(chatFile, 'utf8'));
  assert.equal(chat.title, '[예약] 아침 할 일');
  assert.equal(chat.folder, work);
  assert.equal(chat.messages.at(-1).content, '오늘 할 일: 보고서 제출');
  assert.equal(sc.chatId, sc.last.chatId, '같은 대화에 이어 쓰도록 대화를 기억한다');
  await assert.rejects(fs.stat(path.join(data, 'conversations', `${sc.last.chatId}.lock`)), '끝나면 잠금을 푼다');
  console.log(`창 없이 실행: ${Date.now() - t0}ms`);

  // 2) 두 번째 실행은 같은 대화에 잇는다
  await launch();
  [sc] = (await read()).schedules;
  chat = JSON.parse(await fs.readFile(chatFile, 'utf8'));
  assert.equal(chat.messages.filter((m) => m.role === 'user').length, 2, '같은 대화에 이어서');

  // 3) 다른 프로그램(CLI)이 그 대화를 쓰는 중이면 건너뛴다
  await fs.writeFile(chatFile.replace(/\.json$/, '.lock'), JSON.stringify({ pid: process.pid, app: 'pixel-cli', at: Date.now() }));
  await launch();
  [sc] = (await read()).schedules;
  assert.equal(sc.last.status, 'locked');
  assert.match(sc.last.error, /CLI/);
  await fs.rm(chatFile.replace(/\.json$/, '.lock'));

  // 4) 실제 작업 스케줄러로: 앱이 켜질 때 등록하는 것과 같은 XML 로 등록해 즉시 실행한다
  const { taskXml } = await import('../src/core/schedule.js');
  const q = (x) => `"${x}"`;
  const args = [...(exe ? [] : [q(path.resolve('.'))]), '--run-schedule=chk00001', q(`--pixel-data=${data}`)].join(' ');
  await winTasks.registerTask('PixelDesktopTest', 'chk00001', taskXml(sc, { command: exe ? path.resolve(exe) : electron, args }));
  const before = sc.last.at;
  await winTasks.runTask('PixelDesktopTest', 'chk00001');
  for (let i = 0; i < 300 && (await read()).schedules[0].last.at === before; i++) await sleep(200);
  [sc] = (await read()).schedules;
  assert.notEqual(sc.last.at, before, '작업 스케줄러가 앱을 띄워 예약을 실행한다');
  assert.equal(sc.last.status, 'done');
  console.log('예약 점검 통과');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await winTasks.removeTask('PixelDesktopTest', 'chk00001').catch(() => {});
  await winTasks.removeFolder('PixelDesktopTest').catch(() => {});
  await sleep(1500);
  await llm.close();
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((e) => console.error('임시 폴더를 지우지 못했습니다:', e.message));
}
