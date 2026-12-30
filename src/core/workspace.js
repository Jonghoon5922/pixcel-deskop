// 데스크탑 앱과 CLI(pixel)가 함께 쓰는 실행 환경.
// 사용자 데이터 폴더(설정, 대화, 지침, 기억, 스킬, 하위 에이전트, 훅)를 읽고, 대화 한 턴을 실행한다.
// 창·화면·승인 방식처럼 실행하는 쪽마다 다른 것은 함수로 받는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.js';
import { findProfile, normalizeBaseUrl } from './llm.js';
import { runAgent } from './agent.js';
import { createClient } from './anthropic.js';
import { McpServer, McpError, toolset } from './mcp.js';
import { parseHooks, runHooks } from './hooks.js';
import { modeOf } from './tools.js';
import { loadInstructions, Memory } from './context.js';
import { scanSkills, scanAgents, skillBody, slashOf } from './skills.js';
import { makeTitle } from './title.js';
import { isDpapi, unprotect } from './secret.js';
import { Browser } from './browser.js';
import { compactChat, compactPolicy, cutPoint, tailCost } from './compact.js';
import { addAttachment, removeAttachment } from './attach.js';
import { Checkpoints } from './checkpoint.js';
import { ensureGuard, guardBaseUrl, guardSettings, guardTarget } from './guard.js';

/** 데스크탑 앱의 사용자 데이터 폴더(Electron 의 appData/PixelDesktop). PIXEL_DESKTOP_DATA 가 있으면 그것을 쓴다 */
export function dataDir(env = process.env) {
  if (env.PIXEL_DESKTOP_DATA) return env.PIXEL_DESKTOP_DATA;
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'PixelDesktop');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'PixelDesktop');
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'PixelDesktop');
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(n)));
const NO_HOOKS = { block: null, decision: null, context: [], updatedInput: null, stop: null, runs: [] };

/** DPAPI 형식만 푼다. CLI 처럼 safeStorage 를 쓸 수 없는 곳의 기본값 */
async function dpapiOnly(value) {
  if (isDpapi(value)) return unprotect(value);
  throw new Error('예전 형식으로 저장된 값입니다. 픽셀 데스크탑을 한 번 켜면 새 형식으로 옮겨집니다.');
}

export class Workspace {
  /**
   * dir: 사용자 데이터 폴더
   * app: 훅에 넘기는 앱 이름(pixel-desktop | pixel-cli)
   * fetch: LLM·원격 MCP 요청에 쓸 fetch (데스크탑은 Chromium 네트워크)
   * unseal(value, resave): 암호문 풀기 (기본: DPAPI 만)
   * onMcp(): MCP 서버 상태가 바뀔 때, onHookRun(run): 훅을 실행할 때
   */
  constructor({ dir = dataDir(), app = 'pixel-desktop', fetch = globalThis.fetch, unseal = dpapiOnly, onMcp = () => {}, onHookRun = () => {} } = {}) {
    this.dir = dir;
    this.app = app;
    this.fetch = fetch;
    this.unseal = unseal;
    this.onMcp = onMcp;
    this.onHookRun = onHookRun;
    this.store = new Store(dir);
    this.memory = new Memory(path.join(dir, 'memory'));
    this.checkpoints = new Checkpoints(this.store.chatDir); // 파일 변경 되돌리기
    this.guardOpts = {}; // 시험에서 가드를 켜는 방법과 기다리는 시간을 바꾼다
    this.servers = new Map(); // MCP 설정 ID → McpServer
    this.hookCache = { mtime: -1, config: {}, error: '' };
    // 인터넷 작업용 브라우저(픽셀 전용 프로필). 처음 쓸 때 띄운다
    this.browser = new Browser({ dir: path.join(dir, 'browser') });
  }

  get settings() {
    return this.store.settings;
  }

  // ---------- LLM 연결 ----------

  activeProfile() {
    return this.settings.profiles.find((p) => p.id === this.settings.activeProfile) || null;
  }

  /** 이름(표시 이름, 모델명)으로 연결을 찾는다 */
  profileNamed(name) {
    return findProfile(this.settings.profiles, name);
  }

  async decryptKey(p) {
    if (!p?.keyEnc) return '';
    try {
      return await this.unseal(p.keyEnc, (v) => { p.keyEnc = v; });
    } catch (e) {
      throw new Error(`저장된 API 키를 풀 수 없습니다. ${/예전 형식/.test(e.message) ? e.message : '설정에서 키를 다시 넣어 주세요.'}`);
    }
  }

  /** 픽셀 가드를 거치는 연결인지 */
  guardOf(p) {
    return Boolean(p?.guard);
  }

  /**
   * 가드를 거치는 연결이면 요청마다 가드가 켜져 있는지 확인하고, 서버 주소가 같은 목적지를 가드에서 찾아 그 주소로 보낸다.
   * 꺼져 있으면 켠다. 켜지 못하거나 같은 주소의 목적지가 없으면 보내지 않는다. API 키는 가드가 목적지로 전달한다
   */
  clientFor(p, apiKey, idleMs) {
    if (!this.guardOf(p)) return createClient({ kind: p.kind, baseUrl: p.baseUrl, model: p.model, apiKey, fetch: this.fetch, idleMs });
    // Claude API 연결은 주소를 비워 두면 기본 주소를 쓴다
    const baseUrl = p.kind === 'anthropic' && !String(p.baseUrl || '').trim() ? '' : normalizeBaseUrl(p.baseUrl);
    const target = guardTarget(p.kind, baseUrl);
    const route = async () => {
      const g = guardSettings(this.settings);
      const st = await ensureGuard({ port: g.port, path: g.path, baseUrl: target, ...this.guardOpts });
      return guardBaseUrl(g.port, st.upstream.name, p.kind);
    };
    return createClient({ kind: p.kind, baseUrl, model: p.model, apiKey, fetch: this.fetch, idleMs, headers: { 'X-Pixel-Client': this.app }, route });
  }

  /** 하위 에이전트가 model 로 고른 연결 */
  async modelFor(name) {
    const p = this.profileNamed(name);
    if (!p) return null;
    return { client: this.clientFor(p, await this.decryptKey(p)), caps: p.caps || {}, contextTokens: p.contextTokens, name: p.name };
  }

  // ---------- MCP ----------

  mcpConfigs() {
    return this.settings.mcp;
  }

  /** field: envEnc(환경 변수) 또는 headersEnc(원격 서버 헤더) */
  async decryptEnv(c, field = 'envEnc') {
    if (!c[field]) return {};
    try {
      return JSON.parse(await this.unseal(c[field], (v) => { c[field] = v; }));
    } catch {
      throw new McpError('저장된 환경 변수를 풀 수 없습니다. 이 서버를 지우고 다시 등록해 주세요.');
    }
  }

  async startServer(c) {
    let s = this.servers.get(c.id);
    let env;
    let headers;
    try {
      env = await this.decryptEnv(c);
      headers = await this.decryptEnv(c, 'headersEnc');
    } catch (e) {
      s ||= new McpServer({ id: c.id, name: c.name, command: c.command, args: c.args, env: {} }, this.onMcp);
      this.servers.set(c.id, s);
      return s.set('error', e.message);
    }
    const cfg = { id: c.id, name: c.name, command: c.command, args: c.args, env, url: c.url, transport: c.transport, headers, fetch: c.url ? this.fetch : undefined };
    if (s) s.cfg = cfg;
    else this.servers.set(c.id, (s = new McpServer(cfg, this.onMcp)));
    s.start();
  }

  startServers() {
    return Promise.all(this.mcpConfigs().filter((c) => c.enabled).map((c) => this.startServer(c)));
  }

  /** 켜 둔 서버가 모두 준비되거나 실패할 때까지 기다린다(최대 ms) */
  async serversSettled(ms = 20_000) {
    const end = Date.now() + ms;
    const busy = () => [...this.servers.values()].some((s) => s.status === 'starting');
    while (busy() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  }

  stopServers(force = true) {
    this.browser.disconnect();
    return Promise.all([...this.servers.values()].map((s) => s.stop(force)));
  }

  policy(id, tool) {
    return this.mcpConfigs().find((c) => c.id === id)?.tools?.[tool] || 'ask';
  }

  externalTools() {
    const on = this.mcpConfigs().filter((c) => c.enabled);
    return toolset([...this.servers.values()].filter((s) => on.some((c) => c.id === s.cfg.id)), (id, tool) => this.policy(id, tool));
  }

  // ---------- 지침과 기억 ----------

  userInstructionsFile() {
    return path.join(this.dir, 'instructions.md');
  }

  userInstructions() {
    try {
      return fs.readFileSync(this.userInstructionsFile(), 'utf8');
    } catch {
      return '';
    }
  }

  memoryOn() {
    return modeOf('save_memory', this.settings.builtin) !== 'off';
  }

  /** 대화 하나를 시작할 때 넣을 지침과 기억. 문맥이 짧은 모델은 적게 넣는다 */
  async contextFor(chat, profile) {
    const tokens = profile?.contextTokens || 32_768;
    const ins = await loadInstructions({ root: chat.folder, userText: this.userInstructions(), maxChars: clamp(tokens * 0.15, 1500, 20_000) });
    const mem = this.memoryOn() ? await this.memory.prompt(chat.folder, clamp(tokens * 0.08, 800, 6000)) : { text: '', count: 0 };
    return { ins, mem };
  }

  // ---------- 스킬과 하위 에이전트 ----------

  appSkillsDir() {
    return path.join(this.dir, 'skills');
  }

  appAgentsDir() {
    return path.join(this.dir, 'agents');
  }

  /** 앞의 것이 우선한다: 앱의 스킬 → 열린 폴더의 스킬 → (켰으면) Claude Code 개인 스킬 */
  skillDirs(folder) {
    const dirs = [{ dir: this.appSkillsDir(), source: '앱' }];
    if (folder) dirs.push({ dir: path.join(folder, '.claude', 'skills'), source: '폴더' }, { dir: path.join(folder, '.agents', 'skills'), source: '폴더' });
    if (this.settings.claudeSkills) dirs.push({ dir: path.join(os.homedir(), '.claude', 'skills'), source: 'Claude Code' });
    return dirs;
  }

  skillsFor(folder) {
    return scanSkills(this.skillDirs(folder), { off: this.settings.skillsOff });
  }

  // 하위 에이전트 종류: 앱의 agents 폴더와 열린 폴더의 .claude/agents (Claude Code 개인 스킬을 켰으면 ~/.claude/agents 도)
  agentsFor(folder) {
    // 이름이 같으면 열린 폴더(프로젝트)의 것을 쓴다
    const dirs = [];
    if (folder) dirs.push({ dir: path.join(folder, '.claude', 'agents'), source: '폴더' });
    dirs.push({ dir: this.appAgentsDir(), source: '앱' });
    if (this.settings.claudeSkills) dirs.push({ dir: path.join(os.homedir(), '.claude', 'agents'), source: 'Claude Code' });
    return scanAgents(dirs);
  }

  // ---------- 훅 ----------

  hooksFile() {
    return path.join(this.dir, 'hooks.json');
  }

  /** 다른 프로그램(PixelCrew 등)이 파일을 고쳐도 바로 반영되도록 바뀌었을 때만 다시 읽는다 */
  hookConfig() {
    let mtime = 0;
    try {
      mtime = fs.statSync(this.hooksFile()).mtimeMs;
    } catch { /* 파일이 없으면 훅이 없다 */ }
    if (mtime !== this.hookCache.mtime) {
      try {
        this.hookCache = { mtime, config: mtime ? parseHooks(fs.readFileSync(this.hooksFile(), 'utf8')) : {}, error: '' };
      } catch (e) {
        this.hookCache = { mtime, config: {}, error: `hooks.json을 읽지 못해 훅을 실행하지 않습니다: ${e.message}` };
      }
    }
    return this.hookCache;
  }

  /** 대화 하나에 대한 훅 실행기. 넘기는 값은 Claude Code 훅 입력과 같은 이름을 쓴다 */
  hooksFor(chat, profile) {
    const cwd = chat.folder && fs.existsSync(chat.folder) ? chat.folder : os.homedir();
    return (event, payload = {}, target) => {
      const { config } = this.hookConfig();
      if (!config[event]?.length) return Promise.resolve(NO_HOOKS);
      const base = { session_id: chat.id, transcript_path: this.store.file(chat.id), cwd, permission_mode: 'default', app: this.app, model: profile?.model || '', ts: Date.now() };
      const env = { PIXEL_DESKTOP: '1', CLAUDE_PROJECT_DIR: cwd };
      if (this.app === 'pixel-cli') env.PIXEL_CLI = '1';
      return runHooks(config, event, { ...base, ...payload }, { target, cwd, env, log: this.onHookRun });
    };
  }

  // ---------- 첨부 ----------

  attachDir() {
    return path.join(this.dir, 'attachments');
  }

  /** 파일(file) 또는 내용(data, name)을 붙인다. 돌려준 기록을 질문의 _attachments 에 넣는다 */
  attach(src) {
    return addAttachment(this.attachDir(), src);
  }

  /** 첨부를 지운다. 대화를 지울 때는 그 대화의 첨부를 모두 지운다 */
  async dropAttachments(list = []) {
    for (const a of list) await removeAttachment(this.attachDir(), a);
  }

  chatAttachments(chat) {
    return (chat?.messages || []).flatMap((m) => m._attachments || []);
  }

  // ---------- 대화 ----------

  /** 새 대화 객체(아직 저장하지 않음) */
  newChat(text, folder) {
    return { id: crypto.randomUUID(), title: String(text).replace(/\s+/g, ' ').trim().slice(0, 40), created: Date.now(), messages: [], folder: folder || null };
  }

  /**
   * 첫 답이 끝난 대화에 모델이 제목을 짓게 한다. 사용자가 이름을 붙였거나(named) 이미 지었으면(titled) 하지 않는다.
   * 연결 설정에서 껐으면(autoTitle: false) 하지 않는다. 바꿨으면 새 제목을, 아니면 '' 를 돌려준다. 실패해도 오류를 던지지 않는다
   */
  async autoTitle(chat, { profile, signal } = {}) {
    if (!profile || profile.autoTitle === false || chat.named || chat.titled) return '';
    const turns = this.turnIndexes(chat);
    const answer = chat.messages.findLast((m) => m.role === 'assistant' && m.content);
    if (turns.length !== 1 || !answer) return '';
    try {
      const title = await makeTitle({ client: this.clientFor(profile, await this.decryptKey(profile), 30_000), caps: profile.caps || {}, question: chat.messages[turns[0]].content, answer: answer.content, signal });
      if (!title || chat.named) return '';
      chat.title = title;
      chat.titled = true;
      return title;
    } catch {
      return '';
    }
  }

  /** 사람이 보낸 질문의 위치들(훅이 넣은 메시지는 뺀다). 화면의 n번째 질문이 메시지 배열의 어디인지 찾는 데 쓴다 */
  turnIndexes(chat) {
    return (chat?.messages || []).flatMap((m, i) => (m.role === 'user' && !m._hook ? [i] : []));
  }

  /**
   * n번째 질문(0부터)으로 돌아간다. 그 뒤의 메시지를 지우고, text 를 주면 질문 글을 바꾼다(첨부는 그대로 둔다).
   * 다시 답하기(text 없음)와 질문 고치기에 함께 쓴다. 이어서 runTurn 을 부르면 그 질문에 새로 답한다.
   * 지운 메시지에 붙어 있던 첨부 기록을 돌려준다(파일을 지우는 일은 부른 쪽이 한다).
   */
  rewind(chat, turn, text) {
    const idx = this.turnIndexes(chat)[turn];
    if (idx === undefined) throw new Error('고칠 질문을 찾을 수 없습니다.');
    const old = chat.messages[idx];
    const content = text === undefined || text === null ? old.content : String(text).trim();
    if (!content && !old._attachments?.length) throw new Error('보낼 내용을 입력해 주세요.');
    const removed = chat.messages.splice(idx + 1);
    // 훅이 붙인 문맥, 막힘 표시, 고른 스킬은 새 질문에서 다시 정한다
    const prompt = { role: 'user', content, _ts: Date.now() };
    if (old._attachments?.length) prompt._attachments = old._attachments;
    if (old._plan) prompt._plan = true; // 계획을 먼저 보겠다고 한 질문은 다시 답할 때도 계획부터 낸다
    chat.messages[idx] = prompt;
    // 요약이 이 질문이나 그 뒤를 담고 있으면 더는 맞지 않으므로 버린다(필요하면 답하기 전에 다시 요약한다)
    if (chat.compact && chat.compact.upto > idx) delete chat.compact;
    // 사용자가 직접 붙인 이름은 그대로 둔다
    if (turn === 0 && content && !chat.named) {
      chat.title = content.replace(/\s+/g, ' ').slice(0, 40);
      delete chat.titled;
    }
    chat.lastError = undefined;
    return removed.flatMap((m) => m._attachments || []);
  }

  // ---------- 파일 변경 되돌리기 ----------

  /** n번째 질문부터의 턴 ID 들(되돌리거나 기록을 버릴 때 쓴다). only 면 그 질문 하나만 */
  turnIds(chat, turn, only = false) {
    const ids = this.turnIndexes(chat).map((i) => chat.messages[i]._turn);
    return (only ? ids.slice(turn, turn + 1) : ids.slice(turn)).filter(Boolean);
  }

  /** 화면에 보일 요약: 질문마다 그 답이 바꾼 파일. [{ turn: 몇 번째 질문, files: [상대 경로] }] */
  changeSummary(chat) {
    if (!chat?.changes?.length) return [];
    return this.turnIndexes(chat).flatMap((i, turn) => {
      const files = [...new Set(chat.changes.filter((r) => r.turn && r.turn === chat.messages[i]._turn).map((r) => r.rel))];
      return files.length ? [{ turn, files }] : [];
    });
  }

  /**
   * n번째 질문의 답이 바꾼 파일을 되돌린다(from 이면 그 질문부터 끝까지). { restored, skipped } 를 돌려준다.
   * 다음 질문 때 모델이 알 수 있게 대화에 적어 둔다.
   */
  async undoChanges(chat, turn, { from = false } = {}) {
    const r = await this.checkpoints.undo(chat, this.turnIds(chat, turn, !from));
    if (r.restored.length) chat.undoNote = [...new Set([...(chat.undoNote || []), ...r.restored])];
    return r;
  }

  /**
   * 질문으로 돌아가(rewind) 지운 답들의 파일 변경을 정리한다. ids 는 rewind 전에 turnIds(chat, turn) 로 받아 둔 것이다.
   * undo 면 되돌리고, 아니면 파일은 그대로 둔다. 어느 쪽이든 그 기록은 버린다(지운 질문의 변경은 더 되돌릴 수 없다).
   */
  async settleChanges(chat, ids, undo = false) {
    const r = undo ? await this.checkpoints.undo(chat, ids) : { restored: [], skipped: [] };
    await this.checkpoints.drop(chat, ids);
    return r;
  }

  /**
   * 마지막 사용자 메시지에 대한 답을 만든다. 실행 기록은 on(e) 으로 알리고, 끝나면 end 이벤트를 돌려준다.
   * opts: { profile, isNew, firstInSession, signal, on, approve(info, signal), modes, alive() }
   * alive() 가 false 면 하위 에이전트 기록을 저장하지 않는다(실행 중에 지운 대화).
   * modes 를 주면 설정의 내장 도구 모드 대신 그것을 쓴다(CLI 의 이번 실행 동안만 허용 등).
   */
  async runTurn(chat, { profile, isNew = false, firstInSession = true, signal, on = () => {}, approve, modes, alive = () => true }) {
    const hook = this.hooksFor(chat, profile);
    const builtin = modes || this.settings.builtin;
    try {
      const prompt = chat.messages.at(-1);
      prompt._turn ||= crypto.randomUUID().slice(0, 8); // 이 질문의 답이 바꾼 파일을 묶는 이름
      const plan = Boolean(prompt._plan);
      const context = [];
      if (chat.undoNote?.length) {
        context.push(`사용자가 앞의 답에서 바꾼 다음 파일을 바꾸기 전 상태로 되돌렸습니다. 지금 내용이 필요하면 다시 읽어 확인합니다: ${chat.undoNote.join(', ')}`);
        delete chat.undoNote;
      }
      if (firstInSession) {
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
      const { ins, mem } = await this.contextFor(chat, profile);
      if (ins.files.length || mem.count || ins.notes.length) on({ type: 'context', files: ins.files.map((f) => f.label), memories: mem.count, notes: ins.notes, cut: ins.cut });
      const skills = await this.skillsFor(chat.folder);
      // "/이름 할 일" 로 사용자가 고른 스킬은 그 질문에 붙여 둔다. 이어지는 대화에서도 같은 안내를 보게 된다
      const slash = slashOf(prompt.content);
      const picked = slash && skills.find((x) => x.name === slash.name && x.enabled && x.user);
      if (picked && !prompt._skill) {
        prompt._skill = picked.name;
        prompt._skillText = await skillBody(picked, slash.args);
        on({ type: 'skill', name: picked.name });
      }
      const client = this.clientFor(profile, await this.decryptKey(profile));
      // 어느 연결이 쓴 답인지 남긴다(대화 도중 연결을 바꿀 수 있다)
      const tagged = (e) => {
        if (e.type === 'message' && e.message.role === 'assistant') e.message._model = profile.name || profile.model;
        // 가드를 거친 답에는 가드의 기록 번호를 남긴다. 가드가 내부 모델로 돌렸으면 그 목적지 이름도 남긴다
        if (e.type === 'message' && e.message.role === 'assistant' && client.last) e.message._guard = { ...client.last };
        on(e);
      };
      await this.compact(chat, { profile, client, signal, on, hook, trigger: 'auto' });
      const run = async () => runAgent({
        client,
        caps: profile.caps || {},
        history: chat.messages,
        root: chat.folder,
        contextTokens: profile.contextTokens,
        signal,
        on: tagged,
        external: this.externalTools(),
        approve: (info, sig) => {
          hook('Notification', { message: `픽셀이 도구 실행 승인을 기다립니다: ${info.label}`, notification_type: 'permission_prompt' }, 'permission_prompt');
          return approve(info, sig);
        },
        hook,
        modes: builtin,
        fetch: this.fetch,
        browser: this.browser,
        instructions: ins.text,
        memoryText: mem.text,
        memory: this.memoryOn() ? this.memory : null,
        skills,
        agents: modeOf('run_agent', builtin) === 'off' ? null : await this.agentsFor(chat.folder),
        models: (name) => this.modelFor(name),
        saveSub: (agentId, data) => {
          if (alive()) this.store.saveSub(chat.id, agentId, data);
        },
        from: chat.compact?.upto || 0,
        summary: chat.compact?.summary || '',
        keep: chat.folder ? this.checkpoints.keeper(chat, prompt._turn) : null,
        plan,
      });
      let r;
      try {
        r = await run();
      } catch (e) {
        // 어림값보다 실제 대화가 길어 서버가 거절하면, 앞부분을 요약하고 한 번 더 해 본다
        if (e.kind !== 'context' || !(await this.compact(chat, { profile, client, signal, on, hook, trigger: 'auto', force: true }))) throw e;
        r = await run();
      }
      chat.usage = { input: (chat.usage?.input || 0) + r.usage.input, output: (chat.usage?.output || 0) + r.usage.output };
      if (r.usage.last) chat.context = r.usage.last;
      chat.model = profile.model;
      // 계획만 낸 답에는 표시를 남겨, 화면이 "이 계획대로 진행"을 보여 주게 한다
      const last = chat.messages.at(-1);
      const planned = plan && r.status === 'done' && last?.role === 'assistant' && Boolean(last.content);
      if (planned) last._plan = true;
      return { type: 'end', status: r.status, usage: chat.usage, context: chat.context, reason: r.reason, changes: this.changeSummary(chat), plan: planned };
    } catch (e) {
      return { type: 'end', status: 'error', error: e.message, kind: e.kind, blocked: chat.messages.at(-1)?._blocked, changes: this.changeSummary(chat) };
    }
  }

  /**
   * 긴 대화의 앞부분을 요약한다(compact.js). trigger: 'auto'(답하기 전에 길면) | 'manual'(사용자가 직접)
   * on 으로 { type: 'compact', phase: 'start' | 'end' | 'error', ... } 를 알린다. 요약했으면 결과를, 아니면 null 을 돌려준다.
   * 자동 요약이 실패하면 예전처럼 오래된 메시지를 빼고 이어 간다. 직접 요약이 실패하면 오류를 던진다.
   */
  async compact(chat, { profile, client, signal, on = () => {}, hook, trigger = 'manual', force = trigger === 'manual', focus = '' }) {
    const policy = compactPolicy(profile);
    if ((!policy.auto || this.settings.autoCompact === false) && !force) return null;
    const tokens = profile?.contextTokens || 32_768;
    if (!force && tailCost(chat) < tokens * policy.at) return null;
    if (cutPoint(chat.messages, chat.compact?.upto || 0, Math.floor(tokens * 0.2)) < 0) return null;
    const pre = await (hook || this.hooksFor(chat, profile))('PreCompact', { trigger, custom_instructions: focus }, trigger);
    if (pre.block || pre.stop) {
      on({ type: 'compact', phase: 'error', trigger, error: `훅이 요약을 막았습니다: ${pre.block || pre.stop}` });
      if (trigger === 'manual') throw Object.assign(new Error(`훅이 요약을 막았습니다: ${pre.block || pre.stop}`), { kind: 'hook' });
      return null;
    }
    on({ type: 'compact', phase: 'start', trigger });
    try {
      const r = await compactChat(chat, { client: client || this.clientFor(profile, await this.decryptKey(profile)), caps: profile?.caps || {}, contextTokens: tokens, signal, force: true, focus });
      if (r) {
        this.store.save(chat);
        on({ type: 'compact', phase: 'end', trigger, ...r, upto: chat.compact.upto, summary: chat.compact.summary });
      }
      return r;
    } catch (e) {
      if (e.name === 'AbortError' || signal?.aborted || trigger === 'manual') throw e;
      on({ type: 'compact', phase: 'error', trigger, error: e.message });
      return null;
    }
  }

  /** 세션을 끝낼 때 SessionEnd 훅을 보낸다 */
  endSession(chat, profile, reason = 'prompt_input_exit') {
    return this.hooksFor(chat, profile)('SessionEnd', { reason }, reason);
  }
}
