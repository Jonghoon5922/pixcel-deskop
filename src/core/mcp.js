// MCP 서버(이 PC 에서 실행하는 stdio, 원격 HTTP·SSE)에 연결하고 그 도구를 LLM 도구 형식으로 바꾼다. Electron 을 쓰지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, SSEClientTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';

export class McpError extends Error {}

const CONNECT_MS = 90_000; // npx, uvx 는 처음 실행할 때 패키지를 받느라 오래 걸린다
const CALL_MS = 120_000;
const STDERR_KEEP = 4000;

// ---------- 설정 붙여 넣기 ----------

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function entry(name, v) {
  if (!isObj(v)) throw new McpError(`"${name}"의 설정이 객체가 아닙니다.`);
  const clean = String(name).trim().slice(0, 40);
  if (!clean) throw new McpError('서버 이름이 비어 있습니다.');
  if (v.url !== undefined || v.serverUrl !== undefined || ['http', 'sse', 'streamable-http'].includes(v.type)) return remote(clean, v);
  const command = typeof v.command === 'string' ? v.command.trim() : '';
  if (!command) throw new McpError(`"${name}"에 실행 명령(command)이 없습니다.`);
  const args = v.args ?? [];
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new McpError(`"${name}"의 args는 문자열 배열이어야 합니다.`);
  const env = v.env ?? {};
  if (!isObj(env) || !Object.values(env).every((x) => typeof x === 'string')) throw new McpError(`"${name}"의 env는 문자열 값만 가진 객체여야 합니다.`);
  return { name: clean, command, args, env };
}

/** 원격 서버: { "type": "http" | "sse", "url": "...", "headers": { ... } }. type 이 없으면 HTTP 를 먼저 시도하고 SSE 로 넘어간다 */
function remote(name, v) {
  const raw = String(v.url ?? v.serverUrl ?? '').trim();
  if (!raw) throw new McpError(`"${name}"에 서버 주소(url)가 없습니다.`);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new McpError(`"${name}"의 주소가 올바르지 않습니다: ${raw}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new McpError(`"${name}"의 주소는 http 나 https 여야 합니다.`);
  if (u.username || u.password) throw new McpError(`"${name}"의 주소에 계정 정보를 넣지 말고 headers 에 토큰을 넣어 주세요.`);
  const headers = v.headers ?? {};
  if (!isObj(headers) || !Object.values(headers).every((x) => typeof x === 'string')) throw new McpError(`"${name}"의 headers는 문자열 값만 가진 객체여야 합니다.`);
  const transport = v.type === 'sse' ? 'sse' : v.type === 'http' || v.type === 'streamable-http' ? 'http' : 'auto';
  return { name, url: u.href, transport, headers, command: '', args: [], env: {} };
}

/**
 * Claude Desktop 등에서 쓰는 설정을 읽는다. 다음 모양을 모두 받는다.
 * { "mcpServers": { 이름: {...} } } / { 이름: {...} } / "이름": {...} / { "command": ... } (이름은 명령에서 만든다)
 */
export function parseConfig(text) {
  const src = String(text || '').trim();
  if (!src) throw new McpError('설정을 붙여 넣어 주세요.');
  let v;
  try {
    v = JSON.parse(src);
  } catch {
    try {
      v = JSON.parse(`{${src.replace(/,\s*$/, '')}}`);
    } catch {
      throw new McpError('JSON 형식이 올바르지 않습니다. 쉼표와 따옴표를 확인해 주세요.');
    }
  }
  if (!isObj(v)) throw new McpError('설정은 JSON 객체여야 합니다.');
  if (isObj(v.mcpServers)) v = v.mcpServers;
  else if (isObj(v.servers)) v = v.servers;
  if (typeof v.command === 'string') {
    const guess = [...(v.args || [])].reverse().find((a) => typeof a === 'string' && !a.startsWith('-') && !/[\\/:]/.test(a)) || v.command;
    return [entry(guess.replace(/@[^@]*$/, '').split('/').pop() || 'mcp', v)];
  }
  const list = Object.entries(v).map(([name, cfg]) => entry(name, cfg));
  if (!list.length) throw new McpError('등록할 서버가 없습니다.');
  return list;
}

/** 승인 화면에 보여 줄 실행 명령. 공백이 있는 인자는 따옴표로 감싼다 */
export const commandLine = ({ command, args = [], url, transport }) => url ? `${url} (${transport === 'sse' ? 'SSE' : transport === 'http' ? 'HTTP' : 'HTTP, 안 되면 SSE'})` : [command, ...args].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');

// ---------- 결과 바꾸기 ----------

/** MCP 결과를 LLM 에 돌려줄 글로 바꾼다. 그림과 소리는 보낼 수 없어 무엇이 있었는지만 적는다 */
export function resultText(r) {
  const parts = [];
  for (const c of r?.content || []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'image' || c.type === 'audio') parts.push(`[${c.type === 'image' ? '그림' : '소리'} ${c.mimeType || ''}: 이 앱은 아직 전달하지 못합니다]`);
    else if (c.type === 'resource') parts.push(c.resource?.text ?? `[자료: ${c.resource?.uri || ''}]`);
    else if (c.type === 'resource_link') parts.push(`[자료 링크: ${c.name || ''} ${c.uri || ''}]`.trim());
  }
  if (!parts.length && r?.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent, null, 1));
  return parts.join('\n\n') || '(결과 없음)';
}

// ---------- 서버 하나 ----------

/** 실행할 프로그램을 PATH 에서 찾는다. 없으면 연결이 끊겼다는 알기 어려운 오류만 나오기 때문이다 */
export function findCommand(command, env = process.env) {
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT || env.Pathext || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  const has = (p) => exts.some((e) => { try { return fs.statSync(p + e).isFile(); } catch { return false; } });
  if (path.isAbsolute(command) || /[\\/]/.test(command)) return has(path.resolve(os.homedir(), command));
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  return dirs.some((d) => has(path.join(d.replace(/^"|"$/g, ''), command)));
}

export class McpServer {
  /** cfg: { id, name, command, args, env } */
  constructor(cfg, onChange = () => {}) {
    this.cfg = cfg;
    this.onChange = onChange;
    this.status = 'stopped'; // stopped | starting | ready | error
    this.error = '';
    this.log = '';
    this.tools = [];
    this.client = null;
    this.gen = 0; // 다시 연결하면 이전 연결의 늦은 소식을 무시한다
  }

  set(status, error = '') {
    this.status = status;
    this.error = error;
    this.onChange(this);
  }

  async start() {
    await this.stop(true);
    const gen = ++this.gen;
    this.log = '';
    this.tools = [];
    this.set('starting');
    if (this.cfg.url) {
      // 방식을 정하지 않았으면 HTTP(StreamableHTTP)를 먼저 시도하고, 예전 SSE 방식으로 넘어간다
      const kinds = this.cfg.transport === 'auto' ? ['http', 'sse'] : [this.cfg.transport || 'http'];
      let last;
      for (const kind of kinds) {
        if (gen !== this.gen) return;
        try {
          return await this.connect(this.remoteTransport(kind), gen);
        } catch (e) {
          last = e;
          if (isAuthError(e)) break; // 인증이 문제면 다른 방식도 같다
        }
      }
      if (gen !== this.gen) return;
      return this.set('error', explainRemote(last));
    }
    const env = { ...getDefaultEnvironment(), ...this.cfg.env };
    if (!findCommand(this.cfg.command, env)) return this.set('error', explain({ code: 'ENOENT' }, this.cfg.command));
    const transport = new StdioClientTransport({
      command: this.cfg.command,
      args: this.cfg.args,
      env,
      cwd: os.homedir(),
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (d) => {
      this.log = (this.log + d).slice(-STDERR_KEEP);
    });
    try {
      await this.connect(transport, gen);
    } catch (e) {
      if (gen !== this.gen) return;
      this.set('error', /Connection closed/i.test(e?.message) ? '서버 프로그램이 시작하자마자 종료되었습니다. 아래의 서버 메시지를 확인해 주세요.' : explain(e, this.cfg.command));
    }
  }

  /** 원격 연결. 헤더(토큰)는 요청마다 붙이고, 앱이 준 fetch(시스템 프록시·인증서)를 쓴다 */
  remoteTransport(kind) {
    const headers = this.cfg.headers || {};
    const base = this.cfg.fetch || fetch;
    const withHeaders = (url, init = {}) => {
      const h = new Headers(init.headers);
      for (const [k, v] of Object.entries(headers)) h.set(k, v);
      return base(url, { ...init, headers: h });
    };
    const url = new URL(this.cfg.url);
    if (kind === 'sse') return new SSEClientTransport(url, { fetch: withHeaders, eventSourceInit: { fetch: withHeaders } });
    return new StreamableHTTPClientTransport(url, { fetch: withHeaders });
  }

  /** 연결하고 도구 목록을 받는다. 실패하면 던진다 */
  async connect(transport, gen) {
    const remote = Boolean(this.cfg.url);
    const client = new Client({ name: 'pixel-desktop', version: '0.1.0' }, { capabilities: {} });
    this.client = client;
    let ready = false;
    client.onclose = () => {
      if (gen !== this.gen || !ready) return;
      this.client = null;
      this.set('error', remote ? '원격 서버와의 연결이 끊어졌습니다. 다시 연결해 주세요.' : '서버 프로그램이 종료되었습니다. 다시 연결해 주세요.');
    };
    let timer;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise((_, j) => { timer = setTimeout(() => j(new McpError(`${CONNECT_MS / 1000}초 안에 연결되지 않았습니다.`)), remote ? 30_000 : CONNECT_MS); }),
      ]);
      const tools = [];
      let cursor;
      do {
        const r = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...r.tools);
        cursor = r.nextCursor;
      } while (cursor && tools.length < 500);
      if (gen !== this.gen) {
        client.close().catch(() => {});
        return;
      }
      ready = true;
      this.tools = tools.map((t) => ({ name: t.name, title: t.title || t.annotations?.title || '', description: t.description || '', inputSchema: t.inputSchema }));
      this.set('ready');
    } catch (e) {
      if (this.client === client) this.client = null;
      client.close().catch(() => {});
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(quiet) {
    this.gen++;
    const c = this.client;
    this.client = null;
    this.tools = [];
    if (!quiet) this.set('stopped');
    await c?.close().catch(() => {});
  }

  async call(tool, args, signal) {
    if (this.status !== 'ready' || !this.client) throw new McpError(`"${this.cfg.name}" 서버가 연결되어 있지 않습니다.`);
    try {
      const r = await this.client.callTool({ name: tool, arguments: args }, { signal, timeout: CALL_MS, resetTimeoutOnProgress: true });
      return { text: resultText(r), ok: !r.isError };
    } catch (e) {
      if (signal?.aborted) throw Object.assign(new Error('멈춤'), { name: 'AbortError' });
      throw new McpError(e.message || String(e));
    }
  }
}

function explain(e, command) {
  const m = e?.message || String(e);
  if (e?.code === 'ENOENT' || /ENOENT|not found|not recognized/i.test(m)) {
    return `"${command}" 프로그램을 찾을 수 없습니다. 설치되어 있는지, PATH에 있는지 확인해 주세요.${/^(npx|node)$/i.test(command) ? ' (Node.js 필요)' : /^(uvx|uv)$/i.test(command) ? ' (uv 필요)' : ''}`;
  }
  return m;
}

const isAuthError = (e) => /\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`);

function explainRemote(e) {
  const m = e?.message || String(e);
  if (isAuthError(e)) return '원격 서버가 인증을 요구합니다. 서버 안내에 따라 headers 에 토큰을 넣어 주세요(예: "Authorization": "Bearer …"). OAuth 로그인은 아직 지원하지 않습니다.';
  if (/\b404\b/.test(m)) return '그 주소에서 MCP 서버를 찾지 못했습니다(404). 주소 끝의 경로(/mcp, /sse 등)를 확인해 주세요.';
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ERR_NAME|ERR_CONNECTION|ERR_INTERNET|network/i.test(m)) return '원격 서버에 연결할 수 없습니다. 주소와 네트워크를 확인해 주세요.';
  return m;
}

// ---------- 여러 서버의 도구를 LLM 도구로 ----------

const safe = (s) => s.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');

/**
 * servers: McpServer[] (연결된 것만 쓴다), policy(serverId, toolName) → 'off' | 'ask' | 'auto'
 * 돌려주는 값: { defs, find(name) → { server, tool, label, auto } | null }
 * OpenAI 도구 이름은 영문·숫자·_- 64자까지라서, 서버 이름을 붙여 바꾸고 짝을 기억한다.
 */
export function toolset(servers, policy) {
  const defs = [];
  const map = new Map();
  for (const [i, s] of servers.entries()) {
    if (s.status !== 'ready') continue;
    const prefix = safe(s.cfg.name).slice(0, 20) || `mcp${i + 1}`;
    for (const t of s.tools) {
      const mode = policy(s.cfg.id, t.name);
      if (mode === 'off') continue;
      let name = `${prefix}__${safe(t.name)}`.slice(0, 64);
      for (let i = 2; map.has(name); i++) name = `${name.slice(0, 60)}_${i}`;
      map.set(name, { server: s, tool: t.name, label: `${s.cfg.name} · ${t.title || t.name}`, auto: mode === 'auto' });
      const schema = isObj(t.inputSchema) ? { ...t.inputSchema, type: 'object' } : { type: 'object', properties: {} };
      schema.properties ||= {};
      defs.push({ type: 'function', function: { name, description: `[${s.cfg.name}] ${t.description}`.slice(0, 1024), parameters: schema } });
    }
  }
  return { defs, find: (name) => map.get(name) || null };
}
