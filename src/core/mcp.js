// MCP 서버(stdio)를 실행하고 그 도구를 LLM 도구 형식으로 바꾼다. Electron 을 쓰지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';

export class McpError extends Error {}

const CONNECT_MS = 90_000; // npx, uvx 는 처음 실행할 때 패키지를 받느라 오래 걸린다
const CALL_MS = 120_000;
const STDERR_KEEP = 4000;

// ---------- 설정 붙여 넣기 ----------

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function entry(name, v) {
  if (!isObj(v)) throw new McpError(`"${name}"의 설정이 객체가 아닙니다.`);
  if (v.url || v.type === 'http' || v.type === 'sse' || v.type === 'streamable-http') {
    throw new McpError(`"${name}"은(는) 원격(HTTP) MCP 서버입니다. 지금은 이 PC에서 실행하는(stdio) 서버만 등록할 수 있습니다.`);
  }
  const command = typeof v.command === 'string' ? v.command.trim() : '';
  if (!command) throw new McpError(`"${name}"에 실행 명령(command)이 없습니다.`);
  const args = v.args ?? [];
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new McpError(`"${name}"의 args는 문자열 배열이어야 합니다.`);
  const env = v.env ?? {};
  if (!isObj(env) || !Object.values(env).every((x) => typeof x === 'string')) throw new McpError(`"${name}"의 env는 문자열 값만 가진 객체여야 합니다.`);
  const clean = String(name).trim().slice(0, 40);
  if (!clean) throw new McpError('서버 이름이 비어 있습니다.');
  return { name: clean, command, args, env };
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
export const commandLine = ({ command, args = [] }) => [command, ...args].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');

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
    const client = new Client({ name: 'pixel-desktop', version: '0.1.0' }, { capabilities: {} });
    this.client = client;
    client.onclose = () => {
      if (gen !== this.gen) return;
      this.client = null;
      this.set('error', this.status === 'starting' ? '서버 프로그램이 시작하자마자 종료되었습니다.' : '서버 프로그램이 종료되었습니다. 다시 연결해 주세요.');
    };
    let timer;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise((_, j) => { timer = setTimeout(() => j(new McpError(`${CONNECT_MS / 1000}초 안에 연결되지 않았습니다.`)), CONNECT_MS); }),
      ]);
      const tools = [];
      let cursor;
      do {
        const r = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...r.tools);
        cursor = r.nextCursor;
      } while (cursor && tools.length < 500);
      if (gen !== this.gen) return;
      this.tools = tools.map((t) => ({ name: t.name, title: t.title || t.annotations?.title || '', description: t.description || '', inputSchema: t.inputSchema }));
      this.set('ready');
    } catch (e) {
      if (gen !== this.gen) return;
      this.client = null;
      client.close().catch(() => {});
      this.set('error', /Connection closed/i.test(e?.message) ? '서버 프로그램이 시작하자마자 종료되었습니다. 아래의 서버 메시지를 확인해 주세요.' : explain(e, this.cfg.command));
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
