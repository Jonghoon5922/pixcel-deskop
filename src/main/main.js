import { app, BrowserWindow, dialog, ipcMain, Menu, net, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from './store.js';
import { findProfile, isLoopback, normalizeBaseUrl, probe } from '../core/llm.js';
import { runAgent } from '../core/agent.js';
import { createClient, normalizeAnthropicUrl } from '../core/anthropic.js';
import { dpapiAvailable, isDpapi, protect, unprotect } from '../core/secret.js';
import { McpServer, McpError, commandLine, parseConfig, toolset } from '../core/mcp.js';
import { EVENTS, HookConfigError, parseHooks, runHooks } from '../core/hooks.js';
import { CHOICES, modeOf } from '../core/tools.js';
import { loadInstructions, Memory, MemoryError, INSTRUCTION_FILES } from '../core/context.js';
import { scanSkills, scanAgents, skillBody, slashOf } from '../core/skills.js';
import { installUpdate, startUpdates, updateStatus } from './updater.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, '../ui/index.html');
const PAGE_URL = pathToFileURL(PAGE).href;

// 시험할 때는 실제 설정과 섞이지 않게 다른 폴더를 쓴다
app.setPath('userData', process.env.PIXEL_DESKTOP_DATA || path.join(app.getPath('appData'), 'PixelDesktop'));
app.setAppUserModelId('local.pixel-desktop');

let win = null;
let store;
let memory;
const chats = new Map(); // 열어 본 대화. 실행 중인 대화와 화면이 같은 객체를 쓴다
const running = new Map(); // 대화 ID → AbortController
const servers = new Map(); // MCP 설정 ID → McpServer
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

async function decryptKey(p) {
  if (!p?.keyEnc) return '';
  try {
    return await unseal(p.keyEnc, (v) => { p.keyEnc = v; });
  } catch {
    throw new Error('저장된 API 키를 풀 수 없습니다. 설정에서 키를 다시 넣어 주세요.');
  }
}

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
const clientFor = (p, apiKey, idleMs) => createClient({ kind: p.kind, baseUrl: p.baseUrl, model: p.model, apiKey, fetch: chromiumFetch, idleMs });

// ---------- MCP ----------

const mcpConfigs = () => store.settings.mcp;

/** 환경 변수에는 토큰이 들어가는 경우가 많아 키와 같이 암호화해 둔다 */
async function encryptEnv(env) {
  if (!Object.keys(env).length) return undefined;
  return seal(JSON.stringify(env), '환경 변수가 있는 서버');
}
/** field: envEnc(환경 변수) 또는 headersEnc(원격 서버 헤더) */
async function decryptEnv(c, field = 'envEnc') {
  if (!c[field]) return {};
  try {
    return JSON.parse(await unseal(c[field], (v) => { c[field] = v; }));
  } catch {
    throw new McpError('저장된 환경 변수를 풀 수 없습니다. 이 서버를 지우고 다시 등록해 주세요.');
  }
}

const mcpNotify = () => send('mcp', mcpState());

async function startServer(c) {
  let s = servers.get(c.id);
  let env;
  let headers;
  try {
    env = await decryptEnv(c);
    headers = await decryptEnv(c, 'headersEnc');
  } catch (e) {
    s ||= new McpServer({ id: c.id, name: c.name, command: c.command, args: c.args, env: {} }, mcpNotify);
    servers.set(c.id, s);
    return s.set('error', e.message);
  }
  // 원격 서버는 LLM 연결과 같은 Chromium 네트워크(시스템 프록시·인증서)를 쓴다
  const cfg = { id: c.id, name: c.name, command: c.command, args: c.args, env, url: c.url, transport: c.transport, headers, fetch: c.url ? chromiumFetch : undefined };
  if (s) s.cfg = cfg;
  else servers.set(c.id, (s = new McpServer(cfg, mcpNotify)));
  s.start();
}

const policy = (id, tool) => mcpConfigs().find((c) => c.id === id)?.tools?.[tool] || 'ask';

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

function askApproval(chat, info, signal) {
  info = { ...info, noAlways: Boolean(info.builtin && NO_ALWAYS.has(info.tool)) };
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
const builtinState = () => Object.entries(CHOICES).map(([name, c]) => ({ name, title: c.title, mode: modeOf(name, store.settings.builtin) }));

// ---------- 지침과 기억 ----------

const userInstructionsFile = () => path.join(app.getPath('userData'), 'instructions.md');
function userInstructions() {
  try {
    return fs.readFileSync(userInstructionsFile(), 'utf8');
  } catch {
    return '';
  }
}
const memoryOn = () => modeOf('save_memory', store.settings.builtin) !== 'off';
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(n)));

/** 대화 하나를 시작할 때 넣을 지침과 기억. 문맥이 짧은 모델은 적게 넣는다 */
async function contextFor(chat, profile) {
  const tokens = profile?.contextTokens || 32_768;
  const ins = await loadInstructions({ root: chat.folder, userText: userInstructions(), maxChars: clamp(tokens * 0.15, 1500, 20_000) });
  const mem = memoryOn() ? await memory.prompt(chat.folder, clamp(tokens * 0.08, 800, 6000)) : { text: '', count: 0 };
  return { ins, mem };
}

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

const appSkillsDir = () => path.join(app.getPath('userData'), 'skills');

/** 앞의 것이 우선한다: 앱의 스킬 → 열린 폴더의 스킬 → (켰으면) Claude Code 개인 스킬 */
function skillDirs(folder) {
  const dirs = [{ dir: appSkillsDir(), source: '앱' }];
  if (folder) dirs.push({ dir: path.join(folder, '.claude', 'skills'), source: '폴더' }, { dir: path.join(folder, '.agents', 'skills'), source: '폴더' });
  if (store.settings.claudeSkills) dirs.push({ dir: path.join(os.homedir(), '.claude', 'skills'), source: 'Claude Code' });
  return dirs;
}
const skillsFor = (folder) => scanSkills(skillDirs(folder), { off: store.settings.skillsOff });

async function modelFor(name) {
  const p = findProfile(store.settings.profiles, name);
  if (!p) return null;
  return { client: clientFor(p, await decryptKey(p)), caps: p.caps || {}, contextTokens: p.contextTokens, name: p.name };
}

// 하위 에이전트 종류: 앱의 agents 폴더와 열린 폴더의 .claude/agents (Claude Code 개인 스킬을 켰으면 ~/.claude/agents 도)
const appAgentsDir = () => path.join(app.getPath('userData'), 'agents');
function agentsFor(folder) {
  const dirs = [{ dir: appAgentsDir(), source: '앱' }];
  if (folder) dirs.push({ dir: path.join(folder, '.claude', 'agents'), source: '폴더' });
  if (store.settings.claudeSkills) dirs.push({ dir: path.join(os.homedir(), '.claude', 'agents'), source: 'Claude Code' });
  return scanAgents(dirs);
}

async function skillState() {
  const folder = state().lastFolder;
  return {
    dir: appSkillsDir(),
    agentsDir: appAgentsDir(),
    folder,
    claude: Boolean(store.settings.claudeSkills),
    skills: (await skillsFor(folder)).map(({ dir, ...x }) => ({ ...x, path: dir })),
    agents: (await agentsFor(folder)).map(({ prompt, ...x }) => x),
  };
}

// ---------- 훅 ----------

const hooksFile = () => path.join(app.getPath('userData'), 'hooks.json');
let hookCache = { mtime: -1, config: {}, error: '' };

/** 다른 프로그램(PixelCrew 등)이 파일을 고쳐도 바로 반영되도록 바뀌었을 때만 다시 읽는다 */
function hookConfig() {
  let mtime = 0;
  try {
    mtime = fs.statSync(hooksFile()).mtimeMs;
  } catch { /* 파일이 없으면 훅이 없다 */ }
  if (mtime !== hookCache.mtime) {
    try {
      hookCache = { mtime, config: mtime ? parseHooks(fs.readFileSync(hooksFile(), 'utf8')) : {}, error: '' };
    } catch (e) {
      hookCache = { mtime, config: {}, error: `hooks.json을 읽지 못해 훅을 실행하지 않습니다: ${e.message}` };
    }
  }
  return hookCache;
}

/** 대화 하나에 대한 훅 실행기. 넘기는 값은 Claude Code 훅 입력과 같은 이름을 쓴다 */
function hooksFor(chat, profile) {
  const cwd = chat.folder && fs.existsSync(chat.folder) ? chat.folder : os.homedir();
  return (event, payload = {}, target) => {
    const { config } = hookConfig();
    if (!config[event]?.length) return Promise.resolve({ block: null, decision: null, context: [], updatedInput: null, stop: null, runs: [] });
    const base = { session_id: chat.id, transcript_path: store.file(chat.id), cwd, permission_mode: 'default', app: 'pixel-desktop', model: profile?.model || '', ts: Date.now() };
    return runHooks(config, event, { ...base, ...payload }, {
      target,
      cwd,
      env: { PIXEL_DESKTOP: '1', CLAUDE_PROJECT_DIR: cwd },
      log: (run) => {
        hookLog.unshift(run);
        hookLog.length = Math.min(hookLog.length, 50);
        send('hooks', hookState());
      },
    });
  };
}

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
  if (!chats.has(id)) {
    const c = store.load(id);
    if (!c) throw new Error('대화를 찾을 수 없습니다.');
    chats.set(id, c);
  }
  return chats.get(id);
}

const send = (channel, data) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
};

function state() {
  return {
    profiles: store.settings.profiles.map(publicProfile),
    activeProfile: store.settings.activeProfile,
    lastFolder: store.settings.lastFolder && fs.existsSync(store.settings.lastFolder) ? store.settings.lastFolder : null,
    chats: store.list(),
    chatGroup: store.settings.chatGroup === 'folder' ? 'folder' : 'date',
    foldedGroups: store.settings.foldedGroups || [],
    running: [...running.keys()],
    mcpReady: mcpState().filter((m) => m.status === 'ready').length,
    hookCount: hookState().count,
    hasInstructions: Boolean(userInstructions().trim()),
    memoryCount: memoryOn() ? (fs.existsSync(memory.file('user')) ? fs.readFileSync(memory.file('user'), 'utf8').split('\n').filter((l) => l.startsWith('- ')).length : 0) : -1,
    mcpCount: mcpConfigs().length,
  };
}

async function runChat(chat, profile, isNew) {
  const ctl = new AbortController();
  running.set(chat.id, ctl);
  const emit = (e) => {
    if (chats.get(chat.id) !== chat) return; // 실행 중에 지운 대화를 되살리지 않는다
    if (e.type === 'message' || e.type === 'tool-end') store.save(chat);
    send('agent', { chat: chat.id, ...e });
  };
  const hook = hooksFor(chat, profile);
  let end;
  try {
    const prompt = chat.messages.at(-1);
    const context = [];
    if (!sessions.has(chat.id)) {
      sessions.add(chat.id);
      const r = await hook('SessionStart', { source: isNew ? 'startup' : 'resume' }, isNew ? 'startup' : 'resume');
      context.push(...r.context);
    }
    const sub = await hook('UserPromptSubmit', { prompt: prompt.content });
    context.push(...sub.context);
    if (context.length) prompt._context = context.join('\n\n');
    if (sub.block || sub.stop) {
      prompt._blocked = sub.block || sub.stop;
      throw Object.assign(new Error(`훅이 이 요청을 막았습니다: ${prompt._blocked}`), { kind: 'hook' });
    }
    const { ins, mem } = await contextFor(chat, profile);
    if (ins.files.length || mem.count || ins.notes.length) emit({ type: 'context', files: ins.files.map((f) => f.label), memories: mem.count, notes: ins.notes, cut: ins.cut });
    const skills = await skillsFor(chat.folder);
    // "/이름 할 일" 로 사용자가 고른 스킬은 그 질문에 붙여 둔다. 이어지는 대화에서도 같은 안내를 보게 된다
    const slash = slashOf(prompt.content);
    const picked = slash && skills.find((x) => x.name === slash.name && x.enabled && x.user);
    if (picked && !prompt._skill) {
      prompt._skill = picked.name;
      prompt._skillText = await skillBody(picked, slash.args);
      emit({ type: 'skill', name: picked.name });
    }
    const r = await runAgent({
      client: clientFor(profile, await decryptKey(profile)),
      caps: profile.caps || {},
      history: chat.messages,
      root: chat.folder,
      contextTokens: profile.contextTokens,
      signal: ctl.signal,
      on: emit,
      external: toolset([...servers.values()].filter((s) => mcpConfigs().some((c) => c.id === s.cfg.id && c.enabled)), policy),
      approve: (info, signal) => {
        hook('Notification', { message: `픽셀이 도구 실행 승인을 기다립니다: ${info.label}`, notification_type: 'permission_prompt' }, 'permission_prompt');
        return askApproval(chat, info, signal);
      },
      hook,
      modes: store.settings.builtin,
      fetch: chromiumFetch,
      instructions: ins.text,
      memoryText: mem.text,
      memory: memoryOn() ? memory : null,
      skills,
      agents: modeOf('run_agent', store.settings.builtin) === 'off' ? null : await agentsFor(chat.folder),
      models: modelFor,
      saveSub: (agentId, data) => {
        if (chats.get(chat.id) === chat) store.saveSub(chat.id, agentId, data);
      },
    });
    chat.usage = { input: (chat.usage?.input || 0) + r.usage.input, output: (chat.usage?.output || 0) + r.usage.output };
    if (r.usage.last) chat.context = r.usage.last;
    chat.model = profile.model;
    end = { type: 'end', status: r.status, usage: chat.usage, reason: r.reason };
  } catch (e) {
    end = { type: 'end', status: 'error', error: e.message, kind: e.kind, blocked: chat.messages.at(-1)?._blocked };
  }
  running.delete(chat.id);
  if (chats.get(chat.id) !== chat) return;
  chat.lastError = end.status === 'error' ? end.error : undefined;
  store.save(chat);
  emit(end);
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
    const apiKey = await keyFor(draft);
    const keyEnc = apiKey ? await seal(apiKey, '키') : undefined;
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
    };
    const list = store.settings.profiles.filter((p) => p.id !== id);
    store.settings.profiles = [...list, profile];
    store.settings.activeProfile = id;
    store.saveSettings();
    return state();
  });

  handle('select-profile', (id) => {
    if (store.settings.profiles.some((p) => p.id === id)) store.settings.activeProfile = id;
    store.saveSettings();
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
    return { ...chat, running: running.has(id), approvals: [...approvals.values()].filter((a) => a.chat === id).map((a) => a.info) };
  });

  handle('delete-chat', (id) => {
    running.get(id)?.abort();
    if (sessions.delete(id) && chats.has(id)) hooksFor(chats.get(id), activeProfile())('SessionEnd', { reason: 'clear' }, 'clear');
    chats.delete(id);
    store.remove(id);
    return state();
  });

  handle('send', ({ id, text, useFolder }) => {
    const content = String(text || '').trim();
    if (!content) throw new Error('보낼 내용을 입력해 주세요.');
    const profile = activeProfile();
    if (!profile) throw new Error('먼저 LLM을 연결해 주세요.');
    if (id && running.has(id)) throw new Error('아직 답변을 작성하고 있습니다.');
    const isNew = !id;
    const chat = id ? getChat(id) : { id: randomUUID(), title: content.replace(/\s+/g, ' ').slice(0, 40), created: Date.now(), messages: [] };
    chats.set(chat.id, chat);
    // 폴더 경로는 화면이 보낸 값이 아니라 선택 창에서 고른 값만 쓴다
    chat.folder = useFolder ? state().lastFolder : null;
    chat.messages.push({ role: 'user', content, _ts: Date.now() });
    chat.lastError = undefined;
    store.save(chat);
    runChat(chat, profile, isNew);
    return { id: chat.id, title: chat.title, folder: chat.folder };
  });

  handle('stop', (id) => running.get(id)?.abort());

  handle('approve', ({ id, answer }) => {
    const a = approvals.get(id);
    if (!a || !['once', 'always', 'deny'].includes(answer)) return;
    if (answer === 'always' && a.info.builtin) {
      if (NO_ALWAYS.has(a.info.tool)) return;
      store.settings.builtin = { ...store.settings.builtin, [a.info.tool]: 'auto' };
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

  // 대화 목록을 날짜별·폴더별로 묶는 방식과 접어 둔 폴더
  handle('chat-group', (mode) => {
    store.settings.chatGroup = mode === 'folder' ? 'folder' : 'date';
    store.saveSettings();
    return state();
  });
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
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, permission, done) => done(permission === 'clipboard-sanitized-write'));
  win.on('closed', () => { win = null; });
  win.loadFile(PAGE);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    store = new Store(app.getPath('userData'));
    memory = new Memory(path.join(app.getPath('userData'), 'memory'));
    registerIpc();
    createWindow();
    migrateSecrets().finally(() => {
      for (const c of mcpConfigs()) if (c.enabled) startServer(c);
    });
    startUpdates({ app, send });
  });
  app.on('window-all-closed', () => shutdown().finally(() => app.quit()));
}

/** 끝내기 전 정리: 답변을 멈추고, 서버 프로그램이 남지 않도록 닫고, 열었던 대화의 SessionEnd 훅을 보낸다(최대 3초) */
let shutting = null;
function shutdown() {
  shutting ||= (() => {
    for (const c of running.values()) c.abort();
    const ends = [...sessions].filter((id) => chats.has(id)).map((id) => hooksFor(chats.get(id), activeProfile())('SessionEnd', { reason: 'prompt_input_exit' }, 'prompt_input_exit'));
    return Promise.race([Promise.all([...servers.values()].map((s) => s.stop(true)).concat(ends)), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
  })();
  return shutting;
}
