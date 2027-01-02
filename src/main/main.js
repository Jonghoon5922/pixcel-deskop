// 픽셀 데스크탑 Electron 앱의 메인 프로세스: 창을 띄우고, 화면의 요청(IPC)을 받아 src/core 의 실행기·저장·도구에 넘긴다.
// 승인 창, 예약 실행, 예전 키 옮기기, 업데이트도 여기서 잇는다.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isLoopback, normalizeBaseUrl, probe } from '../core/llm.js';
import { normalizeAnthropicUrl } from '../core/anthropic.js';
import { dpapiAvailable, isDpapi, protect, unprotect } from '../core/secret.js';
import { commandLine, parseConfig } from '../core/mcp.js';
import { EVENTS, HookConfigError, parseHooks } from '../core/hooks.js';
import { CHOICES, choiceOf, modeOf } from '../core/tools.js';
import { loadInstructions, MemoryError, INSTRUCTION_FILES } from '../core/context.js';
import { Workspace } from '../core/workspace.js';
import { inside, MAX_FILES } from '../core/attach.js';
import { exportName, toMarkdown } from '../core/history.js';
import { AGENT_TOOL_GROUPS, removeAgent, saveAgent, scanAgents } from '../core/skills.js';
import { shimText, userPath } from '../core/userpath.js';
import { describe as describeSchedule, nextRun, normalizeSchedule, ScheduleError, taskXml } from '../core/schedule.js';
import * as winTasks from '../core/winTasks.js';
import { guardSettings, guardStatus, guardTarget, matchUpstream, startGuard } from '../core/guard.js';
import { installUpdate, startUpdates, updateStatus } from './updater.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, '../ui/index.html');
const PAGE_URL = pathToFileURL(PAGE).href;

// 명령줄 값: --run-schedule <ID>(작업 스케줄러가 예약을 실행할 때), --pixel-data=<폴더>(시험용 데이터 폴더)
const argOf = (argv, name) => {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1] || '';
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) || null;
};
const DATA_ARG = argOf(process.argv, '--pixel-data');
const CUSTOM_DATA = process.env.PIXEL_DESKTOP_DATA || DATA_ARG || null;
// 시험할 때는 실제 설정과 섞이지 않게 다른 폴더를 쓴다
app.setPath('userData', CUSTOM_DATA || path.join(app.getPath('appData'), 'PixelDesktop'));
const RUN_SCHEDULE = argOf(process.argv, '--run-schedule');
app.setAppUserModelId('local.pixel-desktop');

let win = null;
let store;
let memory;
const chats = new Map(); // 열어 본 대화. 실행 중인 대화와 화면이 같은 객체를 쓴다
const running = new Map(); // 대화 ID → AbortController
const staged = new Map(); // 붙였지만 아직 보내지 않은 첨부 ID → 기록
let servers; // MCP 설정 ID → McpServer (ws.servers)
let ws; // 데스크탑과 CLI 가 함께 쓰는 실행 환경
const approvals = new Map(); // 도구 호출 ID → { chat, info, done }
const sessions = new Set(); // 이번에 실행한 뒤로 SessionStart 를 보낸 대화
const hookLog = []; // 최근 훅 실행 기록

// ---------- LLM 등록 정보 ----------

const activeProfile = () => store.settings.profiles.find((p) => p.id === store.settings.activeProfile) || null;

/** 화면에는 키를 넘기지 않고 있는지만 알린다 */
const publicProfile = ({ keyEnc, ...p }) => ({ ...p, hasKey: Boolean(keyEnc), local: isLoopback(p.baseUrl), plain: p.baseUrl.startsWith('http:') && !isLoopback(p.baseUrl) });

// ---------- 암호화 ----------
// Windows 에서는 DPAPI(src/core/secret.js)로 암호화해 CLI(pixel)도 같은 값을 풀 수 있게 한다.
// 예전 판이 safeStorage 로 암호화한 값은 그대로 풀고, 풀린 김에 DPAPI 형식으로 옮겨 저장한다.
// 다른 운영체제에서는 safeStorage 를 그대로 쓴다(CLI 는 환경 변수로 키를 받는다).

const opened = new Map(); // 암호문 → 푼 값. PowerShell 을 매번 띄우지 않도록 실행하는 동안 기억한다

async function seal(text, what) {
  if (dpapiAvailable()) {
    try {
      const v = await protect(text);
      opened.set(v, text);
      return v;
    } catch {
      throw new Error(`이 PC에서 암호화를 쓸 수 없어 ${what}을(를) 저장하지 않았습니다.`);
    }
  }
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error(`이 PC에서 암호화를 쓸 수 없어 ${what}을(를) 저장하지 않았습니다.`);
  return (await safeStorage.encryptStringAsync(text)).toString('base64');
}

/** 암호문을 푼다. 형식을 바꿔 다시 저장해야 하면 resave(새 암호문)를 부른다 */
async function unseal(value, resave) {
  if (opened.has(value)) return opened.get(value);
  if (isDpapi(value)) {
    const text = await unprotect(value);
    opened.set(value, text);
    return text;
  }
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'));
  if (dpapiAvailable() || shouldReEncrypt) {
    try {
      const next = dpapiAvailable() ? await protect(result) : (await safeStorage.encryptStringAsync(result)).toString('base64');
      opened.set(next, result);
      resave(next);
      store.saveSettings();
    } catch {
      // 다시 암호화하지 못해도 이번에 푼 값은 쓴다
    }
  }
  return result;
}

/** 예전 형식(safeStorage)으로 저장된 비밀 값을 켤 때 모두 DPAPI 형식으로 옮긴다. CLI 가 바로 풀 수 있게 하려는 것이다 */
async function migrateSecrets() {
  if (!dpapiAvailable()) return;
  const jobs = [];
  for (const p of store.settings.profiles) if (p.keyEnc && !isDpapi(p.keyEnc)) jobs.push([p, 'keyEnc']);
  for (const c of store.settings.mcp) for (const f of ['envEnc', 'headersEnc']) if (c[f] && !isDpapi(c[f])) jobs.push([c, f]);
  for (const [o, f] of jobs) {
    try {
      await unseal(o[f], (v) => { o[f] = v; });
    } catch {
      // 풀리지 않는 값은 그대로 두고, 쓰는 때에 다시 넣으라고 안내한다
    }
  }
}

const decryptKey = (p) => ws.decryptKey(p);

/** 입력한 키가 없으면 저장된 키를 쓴다. 단, 서버가 바뀌면 다른 곳으로 키가 나가지 않도록 쓰지 않는다 */
async function keyFor(draft) {
  if (draft.apiKey) return String(draft.apiKey).trim();
  const old = store.settings.profiles.find((p) => p.id === draft.id);
  if (!old?.keyEnc || draft.clearKey) return '';
  if (new URL(old.baseUrl).origin !== new URL(normalizeBaseUrl(draft.baseUrl)).origin) return '';
  return decryptKey(old);
}

// 시스템 프록시와 윈도 인증서 저장소를 따르도록 Chromium 의 네트워크를 쓴다
const chromiumFetch = (url, init) => net.fetch(url, { ...init, credentials: 'omit', cache: 'no-store' });
const clientFor = (p, apiKey, idleMs) => ws.clientFor(p, apiKey, idleMs);

// ---------- 문맥 길이 확인 ----------
// 연결 설정의 문맥 길이를 따른다. 서버가 알려 주는 값(vLLM 의 max_model_len 등)과 다르면 화면에 알리고 맞출지 묻는다.
// 서버를 --max-model-len 을 바꿔 다시 띄우면 저장한 값이 어긋나기 때문이다. 알려 주지 않는 서버는 확인하지 않는다.

let ctxNotice = null; // { id, name, model, saved, server }

async function checkContext() {
  const p = activeProfile();
  if (!p) return null;
  try {
    const list = await clientFor({ ...p, model: '' }, await ws.decryptKey(p), 10_000).listModels();
    const server = list.find((m) => m.id === p.model)?.contextTokens;
    const ignored = store.settings.ctxIgnored?.[p.id];
    const now = activeProfile();
    if (now?.id !== p.id) return null; // 확인하는 사이에 연결을 바꿨다
    ctxNotice = server && server !== p.contextTokens && server !== ignored ? { id: p.id, name: p.name, model: p.model, saved: p.contextTokens, server } : null;
  } catch {
    ctxNotice = null; // 서버가 꺼져 있으면 알리지 않는다. 보낼 때 오류로 알게 된다
  }
  send('context-notice', ctxNotice);
  return ctxNotice;
}

// ---------- MCP ----------

const mcpConfigs = () => ws.mcpConfigs();

/** 환경 변수에는 토큰이 들어가는 경우가 많아 키와 같이 암호화해 둔다 */
async function encryptEnv(env) {
  if (!Object.keys(env).length) return undefined;
  return seal(JSON.stringify(env), '환경 변수가 있는 서버');
}
const mcpNotify = () => send('mcp', mcpState());

const startServer = (c) => ws.startServer(c);
const policy = (id, tool) => ws.policy(id, tool);

function mcpState() {
  return mcpConfigs().map((c) => {
    const s = servers.get(c.id);
    return {
      id: c.id,
      name: c.name,
      command: commandLine(c),
      envKeys: c.envKeys || [],
      remote: Boolean(c.url),
      headerKeys: c.headerKeys || [],
      enabled: c.enabled,
      status: c.enabled ? s?.status || 'stopped' : 'stopped',
      error: c.enabled ? s?.error || '' : '',
      log: s?.log || '',
      tools: (s?.tools || []).map((t) => ({ name: t.name, title: t.title, description: t.description.slice(0, 300), mode: policy(c.id, t.name) })),
    };
  });
}

// ---------- 알림 ----------
// 창을 보고 있지 않을 때 답이 끝나거나 승인이 필요해지면 Windows 알림으로 알린다. 누르면 그 대화를 연다.
// 시험에서는 PIXEL_NOTIFY_FILE 에 한 줄씩 적는다(실제 알림을 띄우지 않는다).

const watching = () => Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused());

function notifyChat(chat, title, body) {
  if (store.settings.notify === false) return;
  const test = CUSTOM_DATA && process.env.PIXEL_NOTIFY_FILE;
  if (watching() && !test) return;
  const text = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (test) return void fs.appendFileSync(test, `${JSON.stringify({ chat: chat.id, title, body: text })}\n`);
  if (!Notification.isSupported() || process.env.PIXEL_NO_NOTIFY) return;
  const n = new Notification({ title, body: text });
  n.on('click', () => {
    showWindow();
    openChatWhenReady(chat.id);
  });
  n.show();
}

function askApproval(chat, info, signal) {
  info = { ...info, noAlways: Boolean(info.builtin && NO_ALWAYS.has(info.tool)) };
  notifyChat(chat, `승인을 기다립니다: ${chat.title}`, info.agent ? `하위 작업 "${info.agent}" · ${info.label}` : info.label);
  return new Promise((resolve) => {
    const done = (answer) => {
      if (!approvals.has(info.id)) return;
      approvals.delete(info.id);
      signal?.removeEventListener('abort', stopped);
      send('agent', { chat: chat.id, type: 'approval-end', id: info.id, answer });
      resolve(answer);
    };
    const stopped = () => done('stopped');
    if (signal?.aborted) return resolve('stopped');
    signal?.addEventListener('abort', stopped, { once: true });
    approvals.set(info.id, { chat: chat.id, info, done });
    send('agent', { chat: chat.id, type: 'approval', ...info });
  });
}

// ---------- 내장 도구 ----------

// 명령 실행은 매번 내용이 달라 "항상 허용"을 승인 창에서 주지 않는다. 설정에서 직접 바꿀 수는 있다
const NO_ALWAYS = new Set(['run_command']);
const builtinState = () =>
  Object.entries(CHOICES).map(([name, c]) => ({ name, title: c.title, mode: modeOf(name, store.settings.builtin), note: name === 'browser' && !ws.browser.available ? '이 PC에서 Edge나 Chrome을 찾지 못해 쓸 수 없습니다' : '' }));

// ---------- 지침과 기억 ----------

const userInstructionsFile = () => ws.userInstructionsFile();
const userInstructions = () => ws.userInstructions();
const memoryOn = () => ws.memoryOn();

async function contextState() {
  const folder = state().lastFolder;
  const found = folder ? await loadInstructions({ root: folder, maxChars: 1e9 }) : { files: [], notes: [] };
  return {
    userFile: userInstructionsFile(),
    userText: userInstructions(),
    fileNames: INSTRUCTION_FILES.map((n) => n.split(path.sep).join('/')),
    folder,
    files: found.files.map((f) => ({ path: f.path, chars: f.chars })),
    notes: found.notes,
    memoryOn: memoryOn(),
    memory: { user: await memory.read('user'), folder: folder ? await memory.read('folder', folder) : null },
  };
}

// ---------- 스킬 ----------

const appSkillsDir = () => ws.appSkillsDir();
const appAgentsDir = () => ws.appAgentsDir();
const skillsFor = (folder) => ws.skillsFor(folder);
const agentsFor = (folder) => ws.agentsFor(folder);

async function skillState() {
  const folder = state().lastFolder;
  return {
    dir: appSkillsDir(),
    agentsDir: appAgentsDir(),
    folder,
    claude: Boolean(store.settings.claudeSkills),
    skills: (await skillsFor(folder)).map(({ dir, ...x }) => ({ ...x, path: dir })),
    agents: (await agentsFor(folder)).map(({ prompt, ...x }) => x),
    toolGroups: AGENT_TOOL_GROUPS,
    models: store.settings.profiles.map((p) => p.name),
  };
}

// ---------- 훅 ----------

const hooksFile = () => ws.hooksFile();
const hookConfig = () => ws.hookConfig();
const hooksFor = (chat, profile) => ws.hooksFor(chat, profile);

function hookState() {
  const { config, error } = hookConfig();
  let text = '';
  try {
    text = fs.readFileSync(hooksFile(), 'utf8');
  } catch { /* 없음 */ }
  return { file: hooksFile(), text, error, count: Object.values(config).reduce((n, g) => n + g.reduce((m, x) => m + x.hooks.length, 0), 0), events: EVENTS, log: hookLog };
}

// ---------- 대화 ----------

function getChat(id) {
  // CLI 가 이어서 쓴 대화는 다시 읽는다(이 앱에서 답하는 중인 대화는 메모리의 것이 최신이다)
  if (!chats.has(id) || (!running.has(id) && store.changed(id))) {
    const c = store.load(id);
    if (!c) throw new Error('대화를 찾을 수 없습니다.');
    chats.set(id, c);
  }
  return chats.get(id);
}

const send = (channel, data) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
};

// 글자 크기(창 전체의 확대 비율). 70%~160% 를 10% 단위로 바꾼다
const zoomOf = () => {
  const z = Number(store.settings.zoom);
  return z >= 0.7 && z <= 1.6 ? z : 1;
};

function state() {
  return {
    profiles: store.settings.profiles.map(publicProfile),
    activeProfile: store.settings.activeProfile,
    lastFolder: store.settings.lastFolder && fs.existsSync(store.settings.lastFolder) ? store.settings.lastFolder : null,
    chats: store.list(),
    foldedGroups: store.settings.foldedGroups || [],
    notify: store.settings.notify !== false,
    zoom: zoomOf(),
    running: [...running.keys()],
    mcpReady: mcpState().filter((m) => m.status === 'ready').length,
    hookCount: hookState().count,
    hasInstructions: Boolean(userInstructions().trim()),
    memoryCount: memoryOn() ? (fs.existsSync(memory.file('user')) ? fs.readFileSync(memory.file('user'), 'utf8').split('\n').filter((l) => l.startsWith('- ')).length : 0) : -1,
    mcpCount: mcpConfigs().length,
    scheduleCount: (store.settings.schedules || []).filter((x) => x.enabled).length,
  };
}

async function runChat(chat, profile, isNew, { approve, quiet = false } = {}) {
  const ctl = new AbortController();
  running.set(chat.id, ctl);
  const alive = () => chats.get(chat.id) === chat; // 실행 중에 지운 대화를 되살리지 않는다
  const emit = (e) => {
    if (!alive()) return;
    if (e.type === 'message' || e.type === 'tool-end') store.save(chat);
    send('agent', { chat: chat.id, ...e });
  };
  const firstInSession = !sessions.has(chat.id);
  sessions.add(chat.id);
  const end = await ws.runTurn(chat, { profile, isNew, firstInSession, signal: ctl.signal, on: emit, approve: approve || ((info, signal) => askApproval(chat, info, signal)), alive });
  running.delete(chat.id);
  if (!alive()) return end;
  chat.lastError = end.status === 'error' ? end.error : undefined;
  store.save(chat);
  emit(end);
  // 예약 실행은 따로 알린다(quiet). 사용자가 멈춘 것은 알리지 않는다
  if (!quiet && end.status !== 'stopped') {
    const answer = chat.messages.findLast((m) => m.role === 'assistant' && m.content)?.content || '';
    if (end.status === 'error') notifyChat(chat, `문제가 생겼습니다: ${chat.title}`, end.error);
    else notifyChat(chat, `${end.plan ? '계획을 냈습니다' : '답이 끝났습니다'}: ${chat.title}`, answer || '답이 없습니다.');
  }
  return end;
}

/** 첫 답이 끝났으면 모델에게 제목을 받는다. 답은 이미 화면에 나갔으므로 기다리게 하지 않는다 */
async function titleAfter(chat, profile, end) {
  if (end?.status !== 'done') return;
  const title = await ws.autoTitle(chat, { profile });
  if (!title || chats.get(chat.id) !== chat) return;
  try {
    // 그 사이 다음 질문에 답하기 시작했으면 그 답과 함께 저장된다
    if (!running.has(chat.id)) store.patch(chat.id, {}, { chat });
  } catch { /* CLI 가 이어 쓰는 중이면 제목은 다음에 저장된다 */ }
  send('agent', { chat: chat.id, type: 'title', title });
}

// ---------- 예약 실행 ----------
// 작업 스케줄러가 "PixelDesktop.exe --run-schedule <ID>"를 실행한다. 앱이 켜져 있으면 단일 실행 잠금으로 켜진 앱이 받아 실행하고,
// 꺼져 있으면 창 없이 실행한 뒤 끝낸다. 설정을 쓰는 프로그램은 늘 하나다.
// 사람이 없을 때 도는 일이라 승인이 필요한 도구는 예약에서 "승인 없이 실행"을 켠 경우에만 실행한다.

const schedules = () => (store.settings.schedules ||= []);
const TASK_FOLDER = CUSTOM_DATA ? 'PixelDesktopTest' : 'PixelDesktop';
const scheduleRuns = new Set(); // 지금 실행 중인 예약 ID
const q = (x) => `"${String(x).replace(/"/g, '')}"`;

/** 작업 스케줄러가 실행할 프로그램과 인자 */
function taskCommand(id) {
  const args = [...(app.isPackaged ? [] : [q(app.getAppPath())]), `--run-schedule=${id}`, ...(CUSTOM_DATA ? [q(`--pixel-data=${app.getPath('userData')}`)] : [])];
  return { command: process.execPath, args: args.join(' ') };
}

async function registerSchedule(sc) {
  if (!winTasks.supported()) return;
  await winTasks.registerTask(TASK_FOLDER, sc.id, taskXml(sc, taskCommand(sc.id)));
}

/** 켤 때마다 모든 예약을 다시 등록한다(업데이트로 실행 파일 위치가 바뀌어도 맞게). 설정에 없는 작업은 지운다 */
async function syncSchedules() {
  if (!winTasks.supported()) return;
  for (const sc of schedules()) await registerSchedule(sc).catch(() => {});
  const known = new Set(schedules().map((x) => x.id));
  for (const id of await winTasks.listTasks(TASK_FOLDER)) if (!known.has(id)) await winTasks.removeTask(TASK_FOLDER, id).catch(() => {});
}

function scheduleState() {
  const now = new Date();
  return {
    supported: winTasks.supported(),
    list: schedules().map((sc) => ({ ...sc, when: describeSchedule(sc), next: nextRun(sc, now)?.getTime() || null, running: scheduleRuns.has(sc.id) })),
    profiles: store.settings.profiles.map((p) => ({ id: p.id, name: p.name, model: p.model })),
  };
}

const sendState = () => send('state', state());

/** 예약 하나를 실행한다. 결과는 대화로 남기고 예약의 last 에 적는다 */
async function runSchedule(id) {
  const sc = schedules().find((x) => x.id === id);
  if (!sc || scheduleRuns.has(id)) return null;
  scheduleRuns.add(id);
  send('schedules', scheduleState());
  const record = (last) => {
    sc.last = { at: Date.now(), ...last };
    if (sc.repeat === 'once' && last.status !== 'locked') sc.enabled = false;
    store.saveSettings();
    if (sc.repeat === 'once') registerSchedule(sc).catch(() => {});
  };
  try {
    const profile = (sc.profile && store.settings.profiles.find((p) => p.id === sc.profile)) || activeProfile();
    if (!profile) {
      record({ status: 'error', error: 'LLM 연결이 없습니다.' });
      return null;
    }
    await ws.serversSettled();
    const same = sc.chat === 'same' && sc.chatId && store.load(sc.chatId) ? sc.chatId : null;
    const chat = same ? getChat(same) : { id: randomUUID(), title: `[예약] ${sc.name}`, created: Date.now(), messages: [] };
    let release;
    try {
      release = store.lock(chat.id, 'pixel-desktop');
    } catch (e) {
      record({ status: 'locked', error: e.message, chatId: chat.id });
      return null;
    }
    try {
      if (running.has(chat.id)) throw new Error('이 대화는 이미 답하는 중입니다.');
      chats.set(chat.id, chat);
      chat.folder = sc.folder && fs.existsSync(sc.folder) ? sc.folder : null;
      chat.scheduled = { id: sc.id, name: sc.name };
      chat.messages.push({ role: 'user', content: sc.prompt, _ts: Date.now(), _scheduled: true });
      chat.lastError = undefined;
      store.save(chat);
      if (sc.chat === 'same') sc.chatId = chat.id;
      sendState();
      const skipped = [];
      const end = await runChat(chat, profile, !same, {
        quiet: true,
        approve: async (info) => {
          if (sc.auto) return 'once';
          skipped.push(info.label);
          return 'deny';
        },
      });
      const status = end?.status || 'error';
      record({ status, error: end?.error, chatId: chat.id, skipped });
      const answer = [...chat.messages].reverse().find((m) => m.role === 'assistant' && m.content)?.content || '';
      if (Notification.isSupported() && !process.env.PIXEL_NO_NOTIFY) {
        const n = new Notification({
          title: `예약 실행${status === 'done' ? '' : ' (문제 있음)'}: ${sc.name}`,
          body: (status === 'error' ? end.error : answer || '답이 없습니다.').replace(/\s+/g, ' ').slice(0, 180) + (skipped.length ? ` · 승인이 필요해 건너뛴 도구 ${skipped.length}개` : ''),
        });
        n.on('click', () => {
          showWindow();
          openChatWhenReady(chat.id);
        });
        n.show();
      }
      return end;
    } finally {
      release();
    }
  } finally {
    scheduleRuns.delete(id);
    send('schedules', scheduleState());
    sendState();
  }
}

function showWindow() {
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

/** 창이 막 만들어졌으면 화면이 준비된 뒤에 대화를 연다 */
function openChatWhenReady(id) {
  if (!win) return;
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => send('open', id));
  else send('open', id);
}

// ---------- 터미널 명령(pixel) ----------
// 앱을 켤 때마다 사용자 데이터 폴더의 bin\pixel.cmd 를 지금 실행 파일 위치로 다시 쓴다(업데이트로 경로가 바뀌어도 맞게).
// PATH 에는 사용자가 켤 때만 넣는다.

const cliDir = () => path.join(app.getPath('userData'), 'bin');
const cliScript = () => path.join(app.getAppPath(), 'src', 'cli', 'pixel.js');

function writeShim() {
  if (process.platform !== 'win32') return;
  try {
    fs.mkdirSync(cliDir(), { recursive: true });
    const text = shimText({ exe: process.execPath, script: cliScript() });
    const file = path.join(cliDir(), 'pixel.cmd');
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
    // 다른 프로그램(PixelCrew)이 pixel.cmd 를 거치지 않고 node 로 바로 띄울 수 있게 위치를 알려 준다
    const info = `${JSON.stringify({ script: cliScript(), exe: process.execPath, version: app.getVersion() }, null, 2)}\n`;
    const infoFile = path.join(cliDir(), 'pixel.json');
    if (!fs.existsSync(infoFile) || fs.readFileSync(infoFile, 'utf8') !== info) fs.writeFileSync(infoFile, info);
  } catch {
    // 못 써도 앱은 쓸 수 있다
  }
}

async function cliState() {
  const win32 = process.platform === 'win32';
  return { supported: win32, shim: path.join(cliDir(), 'pixel.cmd'), dir: cliDir(), onPath: win32 ? await userPath('check', cliDir()).catch(() => false) : false };
}

// ---------- IPC ----------

/** 우리 화면에서 온 요청만 받고, 오류는 문구로 돌려준다 */
function handle(name, fn) {
  ipcMain.handle(name, async (e, ...args) => {
    if (!win || e.sender !== win.webContents || e.senderFrame?.url.split(/[?#]/)[0] !== PAGE_URL) return { error: '허용되지 않은 요청입니다.' };
    try {
      return { value: await fn(...args) };
    } catch (err) {
      return { error: err.message, kind: err.kind };
    }
  });
}

/** 화면에 넘길 대화. 바꾼 파일은 요약만 넘기고(실제 경로와 보관본 이름은 넘기지 않는다), 계획을 내고 기다리는 중인지 알린다 */
const view = (chat) => {
  const { changes, undoNote, ...rest } = chat;
  return { ...rest, changes: ws.changeSummary(chat), planReady: Boolean(chat.messages.at(-1)?._plan) };
};

function registerIpc() {
  handle('state', () => state());

  handle('update-state', () => updateStatus());
  handle('update-install', () => {
    if (running.size) throw new Error('답변이 끝난 뒤에 다시 눌러 주세요.');
    return installUpdate(shutdown);
  });

  handle('models', async (draft) => clientFor({ ...draft, model: '' }, await keyFor(draft), 15_000).listModels());

  handle('probe', async (draft) => {
    const client = clientFor(draft, await keyFor(draft), 120_000);
    if (!client.model) throw new Error('모델명을 넣어 주세요.');
    return probe(client);
  });

  handle('save-profile', async (draft) => {
    const kind = draft.kind === 'anthropic' ? 'anthropic' : 'openai';
    const baseUrl = kind === 'anthropic' ? normalizeAnthropicUrl(draft.baseUrl) : normalizeBaseUrl(draft.baseUrl);
    const model = String(draft.model || '').trim();
    if (!model) throw new Error('모델명을 넣어 주세요.');
    const contextTokens = Math.round(Number(draft.contextTokens) || 32_768);
    if (contextTokens < 4096 || contextTokens > 2_000_000) throw new Error('문맥 길이는 4,096 이상이어야 합니다.');
    const compactAtOf = (v) => {
      if (v === '' || v === null || v === undefined) return null; // 비우면 기본값(45%)
      const n = Math.round(Number(v));
      if (!(n >= 20 && n <= 90)) throw new Error('요약 시작 기준은 20에서 90 사이의 % 값으로 넣어 주세요.');
      return n;
    };
    const apiKey = await keyFor(draft);
    const keyEnc = apiKey ? await seal(apiKey, '키') : undefined;
    // 픽셀 가드를 거칠지
    const guard = Boolean(draft.guard);
    const id = store.settings.profiles.some((p) => p.id === draft.id) ? draft.id : randomUUID();
    const profile = {
      id,
      name: String(draft.name || '').trim() || model.split('/').pop(),
      kind,
      baseUrl,
      model,
      contextTokens,
      keyEnc,
      caps: draft.caps || null,
      autoCompact: draft.autoCompact !== false,
      autoTitle: draft.autoTitle !== false,
      compactAt: compactAtOf(draft.compactAt),
      guard,
    };
    const list = store.settings.profiles.filter((p) => p.id !== id);
    store.settings.profiles = [...list, profile];
    store.settings.activeProfile = id;
    store.saveSettings();
    checkContext();
    return state();
  });

  handle('select-profile', (id) => {
    if (store.settings.profiles.some((p) => p.id === id)) store.settings.activeProfile = id;
    store.saveSettings();
    checkContext();
    return state();
  });

  handle('context-check', () => checkContext());
  handle('context-notice', () => ctxNotice);
  // 서버 값으로 맞추거나, 이 값은 묻지 않도록 기억한다
  handle('context-answer', ({ id, apply } = {}) => {
    const p = store.settings.profiles.find((x) => x.id === id);
    if (!p || !ctxNotice || ctxNotice.id !== id) return state();
    if (apply) p.contextTokens = ctxNotice.server;
    else (store.settings.ctxIgnored ||= {})[id] = ctxNotice.server;
    store.saveSettings();
    ctxNotice = null;
    send('context-notice', null);
    return state();
  });

  handle('delete-profile', (id) => {
    store.settings.profiles = store.settings.profiles.filter((p) => p.id !== id);
    if (store.settings.activeProfile === id) store.settings.activeProfile = store.settings.profiles[0]?.id || null;
    store.saveSettings();
    return state();
  });

  handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { title: '픽셀이 읽을 폴더', properties: ['openDirectory'], defaultPath: store.settings.lastFolder || undefined });
    if (r.canceled) return null;
    store.settings.lastFolder = r.filePaths[0];
    store.saveSettings();
    return r.filePaths[0];
  });

  handle('open-chat', (id) => {
    const chat = getChat(id);
    // 그 대화에서 보던 폴더로 돌아간다
    if (chat.folder && fs.existsSync(chat.folder)) store.settings.lastFolder = chat.folder;
    return { ...view(chat), running: running.has(id), approvals: [...approvals.values()].filter((a) => a.chat === id).map((a) => a.info) };
  });

  handle('rename-chat', ({ id, title }) => {
    // 이 앱에서 답하는 중이면 메모리의 대화를 고친다(잠금은 이미 이 앱이 쥐고 있다)
    const live = running.has(id);
    const c = store.rename(id, title, live ? { chat: chats.get(id), locked: true } : {});
    chats.set(id, c);
    return state();
  });

  handle('pin-chat', ({ id, on }) => {
    const live = running.has(id);
    chats.set(id, store.pin(id, Boolean(on), live ? { chat: chats.get(id), locked: true } : {}));
    return state();
  });

  handle('archive-chat', ({ id, on }) => {
    const live = running.has(id);
    chats.set(id, store.archive(id, Boolean(on), live ? { chat: chats.get(id), locked: true } : {}));
    return state();
  });

  // 목록의 프로젝트(폴더)에서 새 대화를 시작한다. 이미 대화에 쓰인 폴더만 받는다
  handle('use-folder', (folder) => {
    const known = store.list().some((c) => c.folder === folder);
    if (!known || !fs.existsSync(folder)) throw new Error('폴더를 찾을 수 없습니다. 폴더 열기로 다시 골라 주세요.');
    store.settings.lastFolder = folder;
    store.saveSettings();
    return state();
  });

  handle('delete-chat', (id) => {
    running.get(id)?.abort();
    ws.dropAttachments(ws.chatAttachments(chats.get(id) || store.load(id)));
    if (sessions.delete(id) && chats.has(id)) hooksFor(chats.get(id), activeProfile())('SessionEnd', { reason: 'clear' }, 'clear');
    chats.delete(id);
    store.remove(id);
    return state();
  });

  handle('send', ({ id, text, useFolder, keepFolder, files = [], plan = false }) => {
    const content = String(text || '').trim();
    // 첨부는 화면이 준 ID 로 이 프로그램이 받아 둔 기록만 쓴다(경로를 화면에서 받지 않는다)
    const attachments = (Array.isArray(files) ? files : []).map((f) => staged.get(f)).filter(Boolean);
    if (!content && !attachments.length) throw new Error('보낼 내용을 입력해 주세요.');
    const profile = activeProfile();
    if (!profile) throw new Error('먼저 LLM을 연결해 주세요.');
    if (id && running.has(id)) throw new Error('아직 답변을 작성하고 있습니다.');
    const isNew = !id;
    const chat = id ? getChat(id) : { id: randomUUID(), title: (content || attachments.map((a) => a.name).join(', ')).replace(/\s+/g, ' ').slice(0, 40), created: Date.now(), messages: [] };
    const release = store.lock(chat.id, 'pixel-desktop'); // CLI 가 같은 대화에 답하는 중이면 여기서 멈춘다
    chats.set(chat.id, chat);
    // 폴더 경로는 화면이 보낸 값이 아니라 선택 창에서 고른 값만 쓴다
    // 미리 적어 둔 질문은 대화의 폴더를 그대로 둔다(그사이 다른 폴더를 열었을 수 있다)
    if (!(keepFolder && id)) chat.folder = useFolder ? state().lastFolder : null;
    const prompt = { role: 'user', content, _ts: Date.now() };
    if (attachments.length) prompt._attachments = attachments;
    if (plan) prompt._plan = true; // 계획 먼저 보기: 이번 답은 읽기만 하고 계획을 낸다
    for (const a of attachments) staged.delete(a.id);
    chat.messages.push(prompt);
    chat.lastError = undefined;
    delete chat.archived; // 보관한 대화에 다시 물으면 보관함에서 꺼낸다
    store.save(chat);
    runChat(chat, profile, isNew).finally(release).then((end) => titleAfter(chat, profile, end));
    return { id: chat.id, title: chat.title, folder: chat.folder };
  });

  // 보낸 질문을 고치거나(text) 같은 질문에 다시 답하게 한다(text 없음). turn 은 화면의 몇 번째 질문인지(0부터)다.
  // 그 질문 뒤의 대화는 지운다. 바뀐 대화를 돌려주어 화면이 다시 그린다
  handle('resend', async ({ id, turn, text, undo = false } = {}) => {
    const profile = activeProfile();
    if (!profile) throw new Error('먼저 LLM을 연결해 주세요.');
    if (running.has(id)) throw new Error('아직 답변을 작성하고 있습니다.');
    if (!Number.isInteger(turn) || turn < 0) throw new Error('고칠 질문을 찾을 수 없습니다.');
    const chat = getChat(id);
    const release = store.lock(chat.id, 'pixel-desktop');
    let dropped;
    let undone;
    try {
      const gone = ws.turnIds(chat, turn);
      dropped = ws.rewind(chat, turn, typeof text === 'string' ? text : undefined);
      // 지운 답이 바꾼 파일: undo 면 되돌리고, 아니면 그대로 둔다
      undone = await ws.settleChanges(chat, gone, Boolean(undo));
    } catch (e) {
      release();
      throw e;
    }
    store.save(chat);
    ws.dropAttachments(dropped);
    runChat(chat, profile, false).finally(release).then((end) => titleAfter(chat, profile, end));
    return { ...view(chat), running: true, approvals: [], undone };
  });

  // n번째 질문의 답이 바꾼 파일을 바꾸기 전 상태로 되돌린다. 대화는 그대로 둔다
  handle('undo-changes', async ({ id, turn } = {}) => {
    if (running.has(id)) throw new Error('답변이 끝난 뒤에 되돌려 주세요.');
    if (!Number.isInteger(turn) || turn < 0) throw new Error('되돌릴 답을 찾을 수 없습니다.');
    const chat = getChat(id);
    const release = store.lock(chat.id, 'pixel-desktop');
    try {
      const r = await ws.undoChanges(chat, turn);
      store.save(chat, { touch: false });
      return { ...r, changes: ws.changeSummary(chat) };
    } finally {
      release();
    }
  });

  // 픽셀 가드: 켜져 있는지와 등록된 목적지를 알려 주고, 포트와 위치를 저장하고, 꺼져 있으면 켠다
  // baseUrl 을 주면 주소가 같은 목적지(match)를 함께 알려 준다
  const guardView = async (baseUrl, kind = 'openai') => {
    const g = guardSettings(store.settings);
    const st = await guardStatus(g.port);
    let match = null;
    try {
      if (st.on && (baseUrl || kind === 'anthropic')) match = matchUpstream(st, guardTarget(kind, baseUrl ? normalizeBaseUrl(baseUrl) : ''));
    } catch { /* 주소를 입력하는 중이다 */ }
    return { ...g, ...st, match };
  };
  handle('guard-status', (q) => (typeof q === 'string' ? guardView(q) : guardView(typeof q?.baseUrl === 'string' ? q.baseUrl : '', q?.kind === 'anthropic' ? 'anthropic' : 'openai')));
  handle('guard-set', ({ port, path: target } = {}) => {
    const n = port === '' || port == null ? null : Number(port);
    if (n !== null && !(Number.isInteger(n) && n > 0 && n < 65536)) throw new Error('포트는 1에서 65535 사이의 숫자로 넣어 주세요.');
    const where = String(target || '').trim();
    if (where && !fs.existsSync(where)) throw new Error('픽셀 가드의 위치를 찾을 수 없습니다. 실행 파일이나 소스 폴더의 경로를 넣어 주세요.');
    store.settings.guard = { ...(n ? { port: n } : {}), ...(where ? { path: where } : {}) };
    store.saveSettings();
    return guardView();
  });
  handle('guard-start', async () => {
    const g = guardSettings(store.settings);
    if ((await guardStatus(g.port)).on) return guardView();
    if (!g.path) throw new Error('설치한 픽셀 가드를 찾지 못했습니다. 픽셀 가드의 위치를 넣어 주세요.');
    if (!startGuard(g.path)) throw new Error('그 위치에서 픽셀 가드를 켜지 못했습니다. 실행 파일이나, npm install 을 마친 소스 폴더인지 확인해 주세요.');
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 400));
      if ((await guardStatus(g.port)).on) break;
    }
    return guardView();
  });

  handle('notify', (on) => {
    store.settings.notify = Boolean(on);
    store.saveSettings();
    return state();
  });

  // dir: 1(크게), -1(작게), 0(원래대로)
  handle('zoom', (dir) => {
    const next = dir === 0 ? 1 : Math.min(1.6, Math.max(0.7, Math.round((zoomOf() + (dir > 0 ? 0.1 : -0.1)) * 10) / 10));
    store.settings.zoom = next;
    store.saveSettings();
    win.webContents.setZoomFactor(next);
    return next;
  });

  handle('stop', (id) => running.get(id)?.abort());

  // 지난 대화 찾기(제목, 질문, 답, 첨부 이름)
  // here 면 지금 연 폴더(프로젝트)의 대화에서만 찾는다
  handle('search-chats', (arg) => {
    const { q, here } = typeof arg === 'string' ? { q: arg } : arg || {};
    const folder = here ? state().lastFolder : null;
    return store.search(String(q || '').slice(0, 200), 50, folder ? { folder } : {});
  });

  // 대화를 Markdown 파일로 내보낸다. 저장할 곳은 저장 창에서 고른다(시험에서는 PIXEL_SAVE_AS 로 정한다)
  handle('export-chat', async (id) => {
    const chat = getChat(id);
    const where = CUSTOM_DATA && process.env.PIXEL_SAVE_AS
      ? process.env.PIXEL_SAVE_AS
      : (await dialog.showSaveDialog(win, {
        title: '대화 내보내기',
        defaultPath: path.join(chat.folder && fs.existsSync(chat.folder) ? chat.folder : app.getPath('documents'), exportName(chat)),
        filters: [{ name: 'Markdown', extensions: ['md'] }, { name: '텍스트', extensions: ['txt'] }],
      })).filePath;
    if (!where) return null;
    await fs.promises.writeFile(where, toMarkdown(chat, { version: app.getVersion() }), 'utf8');
    exported = where;
    return { path: where };
  });
  // 방금 내보낸 파일만 탐색기에서 보여 준다(화면이 아무 경로나 열게 하지 않는다)
  let exported = null;
  handle('show-file', () => {
    if (exported && fs.existsSync(exported)) shell.showItemInFolder(exported);
  });

  // ---------- 첨부 ----------
  // 끌어 놓은 파일의 경로는 preload 가 File 에서 얻는다(화면이 경로를 지어낼 수 없다). 붙여 넣은 이미지는 내용을 받는다.
  const pub = (a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.size, chars: a.chars });
  const attachMany = async (srcs) => {
    const out = [];
    const errors = [];
    for (const src of srcs.slice(0, MAX_FILES)) {
      try {
        const a = await ws.attach(src);
        staged.set(a.id, a);
        out.push(pub(a));
      } catch (e) {
        errors.push(e.message);
      }
    }
    if (srcs.length > MAX_FILES) errors.push(`한 번에 ${MAX_FILES}개까지 붙일 수 있습니다.`);
    return { added: out, errors };
  };
  handle('attach-pick', async () => {
    const r = await dialog.showOpenDialog(win, { title: '붙일 파일', properties: ['openFile', 'multiSelections'], defaultPath: state().lastFolder || undefined });
    return r.canceled ? { added: [], errors: [] } : attachMany(r.filePaths.map((file) => ({ file })));
  });
  handle('attach-paths', (paths) => attachMany((Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && path.isAbsolute(p)).map((file) => ({ file }))));
  handle('attach-data', ({ name, data } = {}) => attachMany([{ name: String(name || '붙여넣은 이미지.png'), data: Buffer.from(data || []) }]));
  handle('attach-remove', async (id) => {
    const a = staged.get(id);
    staged.delete(id);
    if (a) await ws.dropAttachments([a]);
  });
  // 대화에 그려 넣을 이미지 미리보기. 첨부 폴더 안의 이미지만 읽는다
  handle('attach-thumb', ({ chat: chatId, id } = {}) => {
    const a = staged.get(id) || ws.chatAttachments(chats.get(chatId) || store.load(chatId)).find((x) => x.id === id);
    if (!a || a.kind !== 'image' || !inside(ws.attachDir(), a.path)) return null;
    const img = nativeImage.createFromPath(a.path);
    if (img.isEmpty()) return null;
    const { width } = img.getSize();
    return (width > 480 ? img.resize({ width: 480 }) : img).toDataURL();
  });
  handle('attach-open', ({ chat: chatId, id } = {}) => {
    const a = ws.chatAttachments(chats.get(chatId) || store.load(chatId)).find((x) => x.id === id);
    if (a && inside(ws.attachDir(), a.path)) shell.openPath(a.path);
  });

  // 앞의 대화를 직접 요약한다. 요약하는 동안은 답하는 중과 같이 다룬다(멈추기 단추로 멈춘다)
  handle('compact', async ({ id, focus } = {}) => {
    const profile = activeProfile();
    if (!profile) throw new Error('먼저 LLM을 연결해 주세요.');
    if (running.has(id)) throw new Error('아직 답변을 작성하고 있습니다.');
    const chat = getChat(id);
    const release = store.lock(chat.id, 'pixel-desktop');
    const ctl = new AbortController();
    running.set(chat.id, ctl);
    try {
      const r = await ws.compact(chat, { profile, signal: ctl.signal, on: (e) => send('agent', { chat: chat.id, ...e }), trigger: 'manual', focus: String(focus || '') });
      return r && { ...r, compact: chat.compact };
    } catch (e) {
      if (e.name === 'AbortError' || ctl.signal.aborted) return { stopped: true };
      throw e;
    } finally {
      running.delete(chat.id);
      release();
    }
  });

  handle('schedule-state', () => scheduleState());
  handle('schedule-save', async (draft) => {
    const old = schedules().find((x) => x.id === draft?.id) || null;
    let sc;
    try {
      sc = normalizeSchedule(draft || {}, { old, newId: () => randomUUID().slice(0, 8) });
    } catch (e) {
      throw new Error(e instanceof ScheduleError ? e.message : '예약을 저장하지 못했습니다.');
    }
    if (sc.profile && !store.settings.profiles.some((p) => p.id === sc.profile)) sc.profile = null;
    await registerSchedule(sc).catch((e) => {
      throw new Error(`작업 스케줄러에 등록하지 못했습니다: ${e.message}`);
    });
    store.settings.schedules = [...schedules().filter((x) => x.id !== sc.id), sc];
    store.saveSettings();
    return scheduleState();
  });
  handle('schedule-delete', async (id) => {
    if (winTasks.supported()) await winTasks.removeTask(TASK_FOLDER, String(id)).catch(() => {});
    store.settings.schedules = schedules().filter((x) => x.id !== id);
    store.saveSettings();
    return scheduleState();
  });
  handle('schedule-run', (id) => {
    if (!schedules().some((x) => x.id === id)) throw new Error('예약을 찾을 수 없습니다.');
    runSchedule(id).catch(() => {});
    return scheduleState();
  });
  handle('schedule-folder', async () => {
    const r = await dialog.showOpenDialog(win, { title: '예약이 쓸 폴더', properties: ['openDirectory'], defaultPath: store.settings.lastFolder || undefined });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('cli-state', () => cliState());
  handle('cli-path', async (on) => {
    writeShim();
    await userPath(on ? 'add' : 'remove', cliDir());
    return cliState();
  });

  handle('approve', ({ id, answer }) => {
    const a = approvals.get(id);
    if (!a || !['once', 'always', 'deny'].includes(answer)) return;
    if (answer === 'always' && a.info.builtin) {
      if (NO_ALWAYS.has(a.info.tool)) return;
      store.settings.builtin = { ...store.settings.builtin, [choiceOf(a.info.tool)]: 'auto' };
      store.saveSettings();
      send('builtin', builtinState());
    } else if (answer === 'always') {
      const c = mcpConfigs().find((x) => x.name === a.info.server);
      if (c) {
        c.tools = { ...c.tools, [a.info.tool]: 'auto' };
        store.saveSettings();
        mcpNotify();
      }
    }
    a.done(answer);
  });

  handle('mcp-state', () => mcpState());

  handle('builtin-state', () => builtinState());

  handle('context-state', () => contextState());

  handle('skill-state', () => skillState());

  handle('skill-toggle', ({ name, on }) => {
    const off = new Set(store.settings.skillsOff);
    if (on) off.delete(name);
    else off.add(String(name));
    store.settings.skillsOff = [...off];
    store.saveSettings();
    return skillState();
  });

  // 대화 목록에서 접어 둔 프로젝트(폴더)
  handle('fold-group', ({ key, folded } = {}) => {
    const set = new Set(store.settings.foldedGroups || []);
    if (folded) set.add(String(key ?? ''));
    else set.delete(String(key ?? ''));
    // 지운 폴더의 기록이 쌓이지 않게, 대화가 남아 있는 폴더만 둔다
    const live = new Set(store.list().map((c) => c.folder || ''));
    store.settings.foldedGroups = [...set].filter((k) => live.has(k));
    store.saveSettings();
    return state();
  });

  handle('skill-claude', (on) => {
    store.settings.claudeSkills = Boolean(on);
    store.saveSettings();
    return skillState();
  });

  handle('skill-open', async (which) => {
    const dir = which === 'agents' ? appAgentsDir() : appSkillsDir();
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
  });

  // 창에서 만든 하위 에이전트는 앱의 에이전트 폴더(모든 대화)나 지금 연 폴더의 .claude/agents(그 프로젝트만)에 둔다.
  // 폴더 경로는 화면이 보낸 값이 아니라 지금 고른 폴더만 쓴다
  const agentDir = (scope) => {
    if (scope !== 'folder') return { dir: appAgentsDir(), source: '앱' };
    const folder = state().lastFolder;
    if (!folder) throw new Error('열린 폴더가 없습니다. 폴더를 연 뒤에 프로젝트 에이전트를 만드세요.');
    return { dir: path.join(folder, '.claude', 'agents'), source: '폴더' };
  };
  const findAgent = async (name, scope) => (await scanAgents([agentDir(scope)])).find((a) => a.name === name);
  handle('agent-read', async ({ name, scope } = {}) => {
    const a = await findAgent(String(name), scope);
    if (!a) throw new Error('에이전트를 찾을 수 없습니다.');
    return { name: a.name, description: a.description, tools: a.tools, model: a.model || '', prompt: a.prompt, scope: scope === 'folder' ? 'folder' : 'app' };
  });
  handle('agent-save', async ({ def, was, wasScope, scope } = {}) => {
    const old = was ? await findAgent(String(was), wasScope) : null;
    if (was && !old) throw new Error('고칠 에이전트를 찾을 수 없습니다.');
    const { dir } = agentDir(scope);
    const moved = old && path.resolve(path.dirname(old.file)) !== path.resolve(dir);
    await saveAgent(dir, def || {}, moved ? '' : old?.file);
    if (moved) await fs.promises.rm(old.file, { force: true }); // 저장할 곳을 바꿨으면 옛 파일을 지운다
    return skillState();
  });
  handle('agent-delete', async ({ name, scope } = {}) => {
    await removeAgent(agentDir(scope).dir, String(name));
    return skillState();
  });

  handle('instructions-save', async (text) => {
    const body = String(text ?? '').trim();
    if (body.length > 20_000) throw new Error('내 지침은 20,000자까지 저장합니다.');
    if (body) fs.writeFileSync(userInstructionsFile(), `${body}\n`);
    else fs.rmSync(userInstructionsFile(), { force: true });
    return contextState();
  });

  // 폴더 기억은 화면이 보낸 경로가 아니라 지금 고른 폴더에만 쓴다
  handle('memory-save', async ({ scope, text }) => {
    const folder = state().lastFolder;
    if (scope === 'folder' && !folder) throw new Error('열린 폴더가 없습니다.');
    try {
      await memory.write(scope === 'folder' ? 'folder' : 'user', folder, text);
    } catch (e) {
      throw new Error(e instanceof MemoryError ? e.message : `저장하지 못했습니다: ${e.message}`);
    }
    return contextState();
  });

  handle('builtin-mode', ({ tool, mode }) => {
    if (Object.hasOwn(CHOICES, tool) && ['off', 'ask', 'auto'].includes(mode)) {
      store.settings.builtin = { ...store.settings.builtin, [tool]: mode };
      store.saveSettings();
    }
    return builtinState();
  });

  handle('hook-state', () => hookState());

  handle('hook-save', (text) => {
    const src = String(text || '');
    try {
      if (src.trim()) parseHooks(src);
    } catch (e) {
      throw new Error(e instanceof HookConfigError ? e.message : `JSON 형식이 올바르지 않습니다: ${e.message}`);
    }
    fs.writeFileSync(hooksFile(), src.trim() ? `${src.trim()}\n` : '{ "hooks": {} }\n');
    return hookState();
  });

  // 등록하기 전에 실행될 명령을 보여 주기 위해 읽기만 한다
  handle('mcp-preview', (text) => parseConfig(text).map((e) => ({ name: e.name, command: commandLine(e), remote: Boolean(e.url), envKeys: Object.keys(e.env), headerKeys: Object.keys(e.headers || {}), replaces: mcpConfigs().some((c) => c.name === e.name) })));

  handle('mcp-add', async (text) => {
    for (const e of parseConfig(text)) {
      const old = mcpConfigs().find((c) => c.name === e.name);
      const c = { id: old?.id || randomUUID(), name: e.name, command: e.command, args: e.args, envEnc: await encryptEnv(e.env), envKeys: Object.keys(e.env), enabled: true, tools: old?.tools || {} };
      if (e.url) Object.assign(c, { url: e.url, transport: e.transport, headersEnc: await encryptEnv(e.headers), headerKeys: Object.keys(e.headers) });
      store.settings.mcp = [...mcpConfigs().filter((x) => x.id !== c.id), c];
      store.saveSettings();
      await startServer(c);
    }
    return mcpState();
  });

  handle('mcp-enable', async ({ id, enabled }) => {
    const c = mcpConfigs().find((x) => x.id === id);
    if (!c) return mcpState();
    c.enabled = Boolean(enabled);
    store.saveSettings();
    if (c.enabled) await startServer(c);
    else servers.get(id)?.stop();
    return mcpState();
  });

  handle('mcp-restart', async (id) => {
    const c = mcpConfigs().find((x) => x.id === id);
    if (c?.enabled) await startServer(c);
    return mcpState();
  });

  handle('mcp-remove', (id) => {
    servers.get(id)?.stop(true);
    servers.delete(id);
    store.settings.mcp = mcpConfigs().filter((x) => x.id !== id);
    store.saveSettings();
    return mcpState();
  });

  handle('mcp-tool', ({ id, tool, mode }) => {
    const c = mcpConfigs().find((x) => x.id === id);
    if (c && ['off', 'ask', 'auto'].includes(mode)) {
      c.tools = { ...c.tools, [tool]: mode };
      store.saveSettings();
    }
    return mcpState();
  });

  handle('open-link', async (url) => {
    if (!/^https?:\/\//i.test(url)) return;
    // 문서에 숨은 지시로 만들어진 링크일 수 있으므로 주소 전체를 보여 주고 확인받는다
    const { response } = await dialog.showMessageBox(win, { type: 'question', buttons: ['열기', '취소'], defaultId: 1, cancelId: 1, message: '브라우저에서 이 주소를 열까요?', detail: url.slice(0, 1000) });
    if (response === 0) await shell.openExternal(url);
  });
}

// ---------- 창 ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 720,
    minHeight: 520,
    title: '픽셀 데스크탑',
    icon: path.join(HERE, 'icon.png'),
    backgroundColor: '#e9edf2',
    show: false,
    webPreferences: { preload: path.join(HERE, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(zoomOf()));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, permission, done) => done(permission === 'clipboard-sanitized-write'));
  win.on('closed', () => { win = null; });
  win.loadFile(PAGE);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    // 작업 스케줄러가 예약을 실행하려고 띄운 것이면 이 앱이 대신 실행한다
    const id = argOf(argv, '--run-schedule');
    if (id) runSchedule(id).catch(() => {});
    else showWindow();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    ws = new Workspace({
      dir: app.getPath('userData'),
      app: 'pixel-desktop',
      fetch: chromiumFetch,
      unseal,
      onMcp: () => mcpNotify(),
      onHookRun: (run) => {
        hookLog.unshift(run);
        hookLog.length = Math.min(hookLog.length, 50);
        send('hooks', hookState());
      },
    });
    store = ws.store;
    memory = ws.memory;
    servers = ws.servers;
    registerIpc();
    const ready = migrateSecrets().finally(() => {
      for (const c of mcpConfigs()) if (c.enabled) startServer(c);
    });
    if (RUN_SCHEDULE) {
      // 창 없이 예약 하나를 실행하고 끝낸다. 그 사이에 사용자가 앱을 켜면 창을 띄우고 그대로 둔다
      // 끝나면 알림을 누를 수 있게 잠시(1분) 기다렸다가 끝낸다
      const linger = process.env.PIXEL_SCHEDULE_LINGER_MS ? Number(process.env.PIXEL_SCHEDULE_LINGER_MS) : 60_000;
      ready
        .then(() => runSchedule(RUN_SCHEDULE))
        .catch(() => {})
        .then(() => new Promise((r) => setTimeout(r, Notification.isSupported() && !process.env.PIXEL_NO_NOTIFY ? linger : 0)))
        .then(() => {
          if (!win) shutdown().finally(() => app.quit());
        });
      return;
    }
    createWindow();
    ready.then(() => checkContext());
    writeShim();
    syncSchedules().catch(() => {});
    startUpdates({ app, send });
  });
  app.on('window-all-closed', () => shutdown().finally(() => app.quit()));
}

/** 끝내기 전 정리: 답변을 멈추고, 서버 프로그램이 남지 않도록 닫고, 열었던 대화의 SessionEnd 훅을 보낸다(최대 3초) */
let shutting = null;
function shutdown() {
  shutting ||= (() => {
    for (const c of running.values()) c.abort();
    ws.dropAttachments([...staged.values()]); // 붙였지만 보내지 않은 첨부
    const ends = [...sessions].filter((id) => chats.has(id)).map((id) => hooksFor(chats.get(id), activeProfile())('SessionEnd', { reason: 'prompt_input_exit' }, 'prompt_input_exit'));
    return Promise.race([Promise.all([...servers.values()].map((s) => s.stop(true)).concat(ends)), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
  })();
  return shutting;
}
