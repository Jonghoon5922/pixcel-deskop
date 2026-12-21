import { app, BrowserWindow, dialog, ipcMain, Menu, net, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from './store.js';
import { LlmClient, isLoopback, normalizeBaseUrl, probe } from '../core/llm.js';
import { runAgent } from '../core/agent.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, '../ui/index.html');
const PAGE_URL = pathToFileURL(PAGE).href;

// 시험할 때는 실제 설정과 섞이지 않게 다른 폴더를 쓴다
app.setPath('userData', process.env.PIXEL_DESKTOP_DATA || path.join(app.getPath('appData'), 'PixelDesktop'));
app.setAppUserModelId('local.pixel-desktop');

let win = null;
let store;
const chats = new Map(); // 열어 본 대화. 실행 중인 대화와 화면이 같은 객체를 쓴다
const running = new Map(); // 대화 ID → AbortController

// ---------- LLM 등록 정보 ----------

const activeProfile = () => store.settings.profiles.find((p) => p.id === store.settings.activeProfile) || null;

/** 화면에는 키를 넘기지 않고 있는지만 알린다 */
const publicProfile = ({ keyEnc, ...p }) => ({ ...p, hasKey: Boolean(keyEnc), local: isLoopback(p.baseUrl), plain: p.baseUrl.startsWith('http:') && !isLoopback(p.baseUrl) });

function decryptKey(p) {
  if (!p?.keyEnc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(p.keyEnc, 'base64'));
  } catch {
    throw new Error('저장된 API 키를 풀 수 없습니다. 설정에서 키를 다시 넣어 주세요.');
  }
}

/** 입력한 키가 없으면 저장된 키를 쓴다. 단, 서버가 바뀌면 다른 곳으로 키가 나가지 않도록 쓰지 않는다 */
function keyFor(draft) {
  if (draft.apiKey) return String(draft.apiKey).trim();
  const old = store.settings.profiles.find((p) => p.id === draft.id);
  if (!old?.keyEnc || draft.clearKey) return '';
  if (new URL(old.baseUrl).origin !== new URL(normalizeBaseUrl(draft.baseUrl)).origin) return '';
  return decryptKey(old);
}

// 시스템 프록시와 윈도 인증서 저장소를 따르도록 Chromium 의 네트워크를 쓴다
const chromiumFetch = (url, init) => net.fetch(url, { ...init, credentials: 'omit', cache: 'no-store' });
const clientFor = (p, apiKey, idleMs) => new LlmClient({ baseUrl: p.baseUrl, model: p.model, apiKey, fetch: chromiumFetch, idleMs });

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
    running: [...running.keys()],
  };
}

async function runChat(chat, profile) {
  const ctl = new AbortController();
  running.set(chat.id, ctl);
  const emit = (e) => {
    if (chats.get(chat.id) !== chat) return; // 실행 중에 지운 대화를 되살리지 않는다
    if (e.type === 'message' || e.type === 'tool-end') store.save(chat);
    send('agent', { chat: chat.id, ...e });
  };
  let end;
  try {
    const r = await runAgent({
      client: clientFor(profile, decryptKey(profile)),
      caps: profile.caps || {},
      history: chat.messages,
      root: chat.folder,
      contextTokens: profile.contextTokens,
      signal: ctl.signal,
      on: emit,
    });
    chat.usage = { input: (chat.usage?.input || 0) + r.usage.input, output: (chat.usage?.output || 0) + r.usage.output };
    end = { type: 'end', status: r.status, usage: chat.usage };
  } catch (e) {
    end = { type: 'end', status: 'error', error: e.message, kind: e.kind };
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

  handle('models', (draft) => clientFor({ ...draft, model: '' }, keyFor(draft), 15_000).listModels());

  handle('probe', async (draft) => {
    const client = clientFor(draft, keyFor(draft), 120_000);
    if (!client.model) throw new Error('모델명을 넣어 주세요.');
    return probe(client);
  });

  handle('save-profile', (draft) => {
    const baseUrl = normalizeBaseUrl(draft.baseUrl);
    const model = String(draft.model || '').trim();
    if (!model) throw new Error('모델명을 넣어 주세요.');
    const contextTokens = Math.round(Number(draft.contextTokens) || 32_768);
    if (contextTokens < 4096 || contextTokens > 2_000_000) throw new Error('문맥 길이는 4,096 이상이어야 합니다.');
    const apiKey = keyFor(draft);
    if (apiKey && !safeStorage.isEncryptionAvailable()) throw new Error('이 PC에서 키 암호화를 쓸 수 없어 저장하지 않았습니다.');
    const id = store.settings.profiles.some((p) => p.id === draft.id) ? draft.id : randomUUID();
    const profile = {
      id,
      name: String(draft.name || '').trim() || model.split('/').pop(),
      baseUrl,
      model,
      contextTokens,
      keyEnc: apiKey ? safeStorage.encryptString(apiKey).toString('base64') : undefined,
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
    return { ...chat, running: running.has(id) };
  });

  handle('delete-chat', (id) => {
    running.get(id)?.abort();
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
    const chat = id ? getChat(id) : { id: randomUUID(), title: content.replace(/\s+/g, ' ').slice(0, 40), created: Date.now(), messages: [] };
    chats.set(chat.id, chat);
    // 폴더 경로는 화면이 보낸 값이 아니라 선택 창에서 고른 값만 쓴다
    chat.folder = useFolder ? state().lastFolder : null;
    chat.messages.push({ role: 'user', content });
    chat.lastError = undefined;
    store.save(chat);
    runChat(chat, profile);
    return { id: chat.id, title: chat.title, folder: chat.folder };
  });

  handle('stop', (id) => running.get(id)?.abort());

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
    registerIpc();
    createWindow();
  });
  app.on('window-all-closed', () => {
    for (const c of running.values()) c.abort();
    app.quit();
  });
}
