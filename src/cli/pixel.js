#!/usr/bin/env node
// PixelCli: 픽셀 데스크탑과 같은 엔진·설정·대화 기록을 쓰는 터미널 프로그램.
//   pixel                         대화형
//   pixel -p "질문"               한 번 묻고 답을 출력한 뒤 끝낸다
//   pixel -c | --resume <ID>      이어서 하기
//   pixel --input-format stream-json --output-format stream-json   다른 프로그램이 띄워 JSON 줄로 주고받는다
//   pixel list [--json]           대화 목록
//   pixel search <낱말...>        지난 대화 찾기
//   pixel export <ID> [파일]      대화를 Markdown 으로 내보내기
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { Workspace, dataDir } from '../core/workspace.js';
import { choiceOf } from '../core/tools.js';
import { sizeText } from '../core/attach.js';
import { exportName, searchTerms, toMarkdown } from '../core/history.js';
import { Markdown, Screen, bold, color, dim as faint, rule, soft, userBlock, welcome, width } from './ui.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const HELP = `PixelCli ${VERSION} — 픽셀 데스크탑의 터미널판

사용법
  pixel [질문]                  대화형으로 시작합니다(질문을 주면 그것부터 보냅니다)
  pixel -p "질문"               답을 출력하고 끝냅니다
  pixel list [--json]           최근 대화 목록을 봅니다
  pixel search <낱말...> [--json]  지난 대화에서 찾습니다(제목, 질문, 답). --here 는 이 폴더의 대화만
  pixel export <ID> [파일]      대화를 Markdown 으로 내보냅니다(파일을 안 주면 화면에 출력)

옵션
  -p, --print                   한 번만 답하고 끝냅니다
  -c, --continue                이 폴더에서 마지막으로 나눈 대화를 이어 갑니다
  -r, --resume <ID>             그 대화를 이어 갑니다(ID 앞부분만 줘도 됩니다)
  -m, --model <이름>            쓸 LLM 연결(연결 이름이나 모델명). 없으면 데스크탑에서 고른 연결
      --cwd <폴더>              작업 폴더(기본: 지금 폴더)
      --no-folder               폴더 없이 대화합니다(파일 도구를 쓰지 않음)
      --yes                     승인이 필요한 도구를 묻지 않고 실행합니다(-p, stream-json 에서)
      --no-mcp                  MCP 서버를 켜지 않습니다
      --output-format <형식>    text(기본) | json | stream-json
      --input-format <형식>     text(기본) | stream-json
  -v, --version                 버전
  -h, --help                    이 도움말

대화형 명령: /help, /new, /model [이름], /plan 할 일, /undo, /retry, /edit, /compact, /export [파일], /rename 이름, /exit
설정·대화 기록 폴더: ${dataDir()}
`;

// 화면(src/ui/app.js)과 같은 문구
const LABEL = {
  list_files: (a) => `폴더 보기: ${a.path || '맨 위'}`,
  find_files: (a) => `파일 찾기: ${a.name || ''}`,
  search_text: (a) => `내용 찾기: ${a.query || ''}${a.path ? ` (${a.path})` : ''}`,
  read_document: (a) => `읽기: ${a.path || ''}`,
  write_file: (a) => `파일 쓰기: ${a.path || ''}`,
  edit_file: (a) => `파일 고치기: ${a.path || ''}`,
  run_command: (a) => `명령 실행: ${String(a.command || '').split('\n')[0].slice(0, 60)}`,
  web_fetch: (a) => `웹 가져오기: ${a.url || ''}`,
  run_agent: (a) => `하위 작업: ${a.description || ''}${a.agent && a.agent !== 'general' ? ` (${a.agent})` : ''}`,
  use_skill: (a) => `스킬: ${a.name || ''}${a.file ? ` · ${a.file}` : ''}`,
  save_memory: (a) => `기억하기: ${a.text || ''}`,
  delete_memory: (a) => `기억 지우기: ${a.text || ''}`,
  browser_open: (a) => `브라우저 열기: ${a.url || ''}`,
  browser_read: () => '브라우저 다시 읽기',
  browser_click: (a) => `브라우저 누르기: ${a.element || `${a.ref}번`}`,
  browser_type: (a) => `브라우저 입력: ${a.element || `${a.ref}번`}${a.submit ? ' (Enter)' : ''}`,
  browser_back: () => '브라우저 뒤로',
};
const toolLabel = (name, args, label) => label || (Object.hasOwn(LABEL, name) ? LABEL[name](args || {}) : name);
// 명령 실행은 매번 내용이 달라 "항상 허용"을 주지 않는다(데스크탑과 같다)
const NO_ALWAYS = new Set(['run_command']);

class CliError extends Error {}

function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'string', short: 'r' },
      model: { type: 'string', short: 'm' },
      cwd: { type: 'string' },
      'no-folder': { type: 'boolean' },
      yes: { type: 'boolean' },
      'no-mcp': { type: 'boolean' },
      json: { type: 'boolean' },
      here: { type: 'boolean' },
      'output-format': { type: 'string', default: 'text' },
      'input-format': { type: 'string', default: 'text' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (!['text', 'json', 'stream-json'].includes(values['output-format'])) throw new CliError('--output-format 은 text, json, stream-json 중 하나입니다.');
  if (!['text', 'stream-json'].includes(values['input-format'])) throw new CliError('--input-format 은 text, stream-json 중 하나입니다.');
  if (values['input-format'] === 'stream-json' && values['output-format'] !== 'stream-json') throw new CliError('--input-format stream-json 은 --output-format stream-json 과 함께 씁니다.');
  return { opts: values, words: positionals };
}

// ---------- 출력 ----------

const out = (s) => process.stdout.write(s);
const err = (s) => process.stderr.write(s);
const dim = (s) => soft(s);
const PAINT = { red: 'bad', yellow: 'beanie', green: 'good', cyan: 'suit' };
const paint = (fmt, s, stream = process.stdout) => (stream === process.stdout || stream.isTTY ? (fmt === 'bold' ? bold(s) : color(PAINT[fmt] || 'ink', s)) : s);

function approvalText(a) {
  const x = a.args || {};
  if (!a.builtin) return `${a.server} 서버의 ${a.tool}\n${JSON.stringify(x, null, 2)}`;
  if (a.tool === 'write_file') return `파일 만들기(있으면 덮어쓰기): ${x.path}\n${String(x.content || '(빈 파일)').split('\n').slice(0, 30).join('\n')}`;
  if (a.tool === 'run_command') return `작업 폴더에서 이 명령을 실행합니다\n${x.command}`;
  if (a.tool === 'web_fetch') return `이 주소에 접속해 내용을 가져옵니다\n${x.url}`;
  if (a.tool === 'browser_open') return `브라우저 창에서 이 주소를 엽니다\n${x.url}`;
  if (a.tool === 'browser_click') return `브라우저 창에서 이것을 누릅니다\n${x.element || ''} (${x.ref}번)`;
  if (a.tool === 'browser_type') return `브라우저 창의 입력 칸에 이 글을 넣습니다${x.submit ? '(넣은 뒤 Enter)' : ''}\n${x.element || ''} (${x.ref}번)\n${x.text}`;
  if (a.tool === 'browser_back') return '브라우저 창에서 이전 페이지로 돌아갑니다';
  if (a.tool === 'edit_file') {
    const lines = [];
    for (const [mark, text] of [['-', x.old_text], ['+', x.new_text]]) for (const l of String(text ?? '').split('\n')) lines.push(`${mark} ${l}`);
    return `파일 고치기: ${x.path}\n${lines.join('\n')}`;
  }
  return `${a.label}\n${JSON.stringify(x, null, 2)}`;
}

// ---------- 대화형 화면 ----------

/** 답변 하나를 그린다: 진행 표시, 생각 과정(접어서), 도구 줄, 마크다운 답, 끝난 뒤 시간·토큰 */
/** 요약을 마쳤을 때 남기는 한 줄 */
const compactLine = (e) => `${color('beanie', '✻')} ${soft(`앞의 대화(메시지 ${e.count}개)를 요약했습니다 · 약 ${Math.round(e.before / 1000)}k → ${Math.max(1, Math.round(e.after / 1000))}k 토큰`)}`;

class TurnView {
  constructor(screen, { think = false, usage = null, contextTokens = 0 } = {}) {
    this.screen = screen;
    this.think = think;
    this.usageBefore = usage;
    this.contextTokens = contextTokens;
    this.start = Date.now();
    this.before = null;
    this.md = null;
    this.thinkMd = null;
    this.thinkChars = 0;
    this.thinkStart = 0;
    this.streamed = false;
    this.paused = false;
    this.tools = new Map(); // 실행 중인 도구 ID → { label, steps }
    this.screen.write('\n');
    this.fresh = true; // 아직 아무것도 그리지 않았는지(빈 줄을 겹치지 않게)
    this.screen.status('생각하는 중');
  }

  write(s) {
    if (s) this.fresh = false;
    this.screen.write(s);
  }

  /** 생각을 마쳤으면 한 줄로 알린다 */
  endThink() {
    if (!this.thinkStart) return;
    if (this.thinkMd) this.write(this.thinkMd.end());
    const sec = Math.max(1, Math.round((Date.now() - this.thinkStart) / 1000));
    if (!this.think) this.write(`${soft(`✻ ${sec}초 동안 생각했습니다 · /think 로 펼쳐 봅니다`)}\n`);
    this.thinkStart = 0;
    this.thinkMd = null;
    this.thinkChars = 0;
  }

  answer() {
    if (!this.md) {
      if (this.toolsShown) this.write('\n');
      this.toolsShown = false;
      this.md = new Markdown({ first: `${color('ink', '●')} `, rest: '  ' });
    }
    return this.md;
  }

  endAnswer() {
    if (this.md) {
      this.write(this.md.end());
      this.md = null;
      this.write('\n');
    }
  }

  on(e) {
    if (e.type === 'delta') {
      if (e.reasoning) {
        if (!this.thinkStart) this.thinkStart = Date.now();
        this.thinkChars += e.reasoning.length;
        if (this.think) {
          this.thinkMd ||= new Markdown({ first: `${color('beanie', '✻')} `, rest: `${soft('│')} ` });
          this.write(faint(this.thinkMd.push(e.reasoning)));
        } else this.status(`생각하는 중 · ${this.thinkChars.toLocaleString('ko')}자`);
      }
      if (e.text) {
        this.endThink();
        this.write(this.answer().push(e.text));
        this.streamed = true;
        this.status('답을 쓰는 중');
      }
    } else if (e.type === 'message' && e.message.role === 'assistant') {
      this.endThink();
      if (!this.streamed && e.message.content) this.write(this.answer().push(e.message.content));
      this.endAnswer();
      this.streamed = false;
      if (e.message.tool_calls?.length) this.status('도구를 쓰는 중');
    } else if (e.type === 'message' && e.message._hook) {
      this.write(`${soft(`✦ ${e.message.content}`)}\n`);
    } else if (e.type === 'tool-start') {
      this.endThink();
      this.endAnswer();
      const label = toolLabel(e.name, e.args, e.label);
      this.tools.set(e.id, { label, steps: [] });
      this.status(label);
    } else if (e.type === 'tool-end') {
      // 끝난 뒤에 한 번에 그린다: ● 도구 줄(성공 초록, 실패 빨강)과 ⎿ 결과 줄
      const m = e.message;
      const t = this.tools.get(m.tool_call_id) || { label: toolLabel(m._name, {}, m._label), steps: [] };
      this.tools.delete(m.tool_call_id);
      const [name, ...rest] = t.label.split(': ');
      const head = rest.length ? `${bold(name)}${soft('(')}${rest.join(': ')}${soft(')')}` : bold(t.label);
      const lines = [`${color(m._ok ? 'good' : 'bad', '●')} ${head}`];
      for (const step of t.steps) lines.push(`  ${soft('⎿')}  ${soft(step)}`);
      lines.push(`  ${soft('⎿')}  ${m._ok ? soft(m._summary || '완료') : color('bad', m._summary || '실패')}`);
      this.write(`${lines.join('\n')}\n`);
      this.toolsShown = true;
      this.status(this.tools.size ? [...this.tools.values()].at(-1).label : '생각하는 중');
    } else if (e.type === 'sub-step') {
      const label = toolLabel(e.name, e.args, e.label);
      this.tools.get(e.parent)?.steps.push(label);
      this.status(label);
    } else if (e.type === 'compact') {
      if (e.phase === 'start') this.status('앞의 대화를 요약하는 중');
      else if (e.phase === 'end') this.write(`${compactLine(e)}\n`);
      else this.write(`${soft(`✦ 요약하지 못해 오래된 메시지를 빼고 이어 갑니다: ${e.error}`)}\n`);
    } else if (e.type === 'skill') {
      this.write(`${soft(`✦ 스킬 적용: ${e.name}`)}\n`);
    } else if (e.type === 'context') {
      const files = e.files.map((f) => (f === '내 지침' ? f : f.split(/[\\/]/).slice(-2).join('/')));
      const what = [...files, e.memories ? `기억 ${e.memories}개` : ''].filter(Boolean).join(', ');
      if (what) this.write(`${soft(`✦ 적용: ${what}`)}\n`);
    }
  }

  status(text) {
    if (!this.paused) this.screen.status(text);
  }

  /** 승인을 물을 때 진행 표시를 멈춘다 */
  pause() {
    this.endThink();
    if (this.md) this.write(this.md.end());
    this.md = null;
    this.paused = true;
    this.screen.done();
  }

  resume() {
    this.paused = false;
    this.screen.status('도구를 쓰는 중');
  }

  finish(end, chat) {
    this.endThink();
    this.endAnswer();
    this.screen.done();
    const sec = ((Date.now() - this.start) / 1000).toFixed(1);
    const parts = [`${sec}초`];
    const u = end.usage;
    if (u && this.usageBefore) {
      const i = u.input - this.usageBefore.input;
      const o = u.output - this.usageBefore.output;
      if (i || o) parts.push(`입력 ${i.toLocaleString('ko')} · 출력 ${o.toLocaleString('ko')} 토큰`);
    }
    if (chat.context && this.contextTokens && chat.context / this.contextTokens >= 0.01) parts.push(`문맥 ${Math.round((chat.context / this.contextTokens) * 100)}%`);
    const note = endNote(end);
    if (note) this.write(`${color(end.status === 'error' ? 'bad' : 'beanie', `${end.status === 'error' ? '✕' : '■'} ${note}`)}\n`);
    this.write(`${soft(`  ${parts.join(' · ')}`)}\n\n`);
  }

  close() {
    this.screen.done();
  }
}

// ---------- 실행 ----------

class Session {
  constructor({ ws, profile, chat, isNew, opts, ask }) {
    this.ws = ws;
    this.profile = profile;
    this.chat = chat;
    this.isNew = isNew;
    this.opts = opts;
    this.ask = ask; // 대화형 승인 질문(없으면 묻지 않는다)
    this.started = false; // SessionStart 를 보냈는지
    this.allowed = new Set(); // 이번 실행 동안 "항상 허용"한 도구
    this.screen = new Screen();
    this.think = false; // 생각 과정을 펼쳐 보일지(/think)
    this.ctl = null;
    this.approvals = new Map(); // stream-json 에서 답을 기다리는 승인 ID → resolve
  }

  get format() {
    return this.opts['output-format'];
  }

  emit(e) {
    if (this.format === 'stream-json') out(`${JSON.stringify({ ...e, session_id: this.chat.id })}\n`);
  }

  async approve(info, signal) {
    const key = info.builtin ? `픽셀:${choiceOf(info.tool)}` : `${info.server}:${info.tool}`;
    if (this.allowed.has(key)) return 'once';
    if (this.opts.yes) return 'once';
    if (this.format === 'stream-json') {
      // 띄운 프로그램이 {"type":"approval","id":...,"answer":...} 로 답한다
      this.emit({ type: 'approval', ...info, noAlways: Boolean(info.builtin && NO_ALWAYS.has(info.tool)) });
      const answer = await new Promise((resolve) => {
        const stop = () => resolve('stopped');
        if (signal?.aborted) return stop();
        signal?.addEventListener('abort', stop, { once: true });
        this.approvals.set(info.id, (a) => {
          signal?.removeEventListener('abort', stop);
          resolve(a);
        });
      });
      this.approvals.delete(info.id);
      this.emit({ type: 'approval-end', id: info.id, answer });
      if (answer === 'always' && !(info.builtin && NO_ALWAYS.has(info.tool))) this.allowed.add(key);
      return answer;
    }
    if (!this.ask) {
      err(paint('yellow', `승인이 필요한 도구를 실행하지 않았습니다: ${info.label} (--yes 를 주면 실행합니다)\n`, process.stderr));
      return 'deny';
    }
    const noAlways = info.builtin && NO_ALWAYS.has(info.tool);
    this.view?.pause();
    const bar = color('beanie', '│');
    const body = approvalText(info)
      .split('\n')
      .map((l, i) => (i === 0 ? bold(l) : info.tool === 'edit_file' && /^[-+] /.test(l) ? color(l[0] === '-' ? 'bad' : 'good', l) : l));
    out(`${this.view && !this.view.fresh ? '\n' : ''}${bar} ${color('beanie', bold('승인이 필요합니다'))}${info.agent ? dim(`  하위 작업: ${info.agent}`) : ''}\n${body.map((l) => `${bar} ${l}`).join('\n')}\n`);
    const key2 = (k, t) => `${color('beanie', `[${k}]`)} ${t}`;
    const choices = noAlways ? `${key2('y', '실행')}  ${key2('n', '거부')}` : `${key2('y', '한 번')}  ${key2('a', '이번 실행 동안 항상')}  ${key2('n', '거부')}`;
    out(`${bar} ${choices}\n`);
    const pick = async () => {
      for (;;) {
        const raw = await this.ask(`${bar} ${color('beanie', '›')} `, signal);
        if (raw === null || signal?.aborted) return 'stopped';
        const a = raw.trim().toLowerCase();
        if (a === 'y' || a === 'ㅛ') return 'once';
        if ((a === 'a' || a === 'ㅁ') && !noAlways) {
          this.allowed.add(key);
          return 'always';
        }
        if (a === 'n' || a === 'ㅜ' || a === '') return 'deny';
      }
    };
    const answer = await pick();
    out(`${bar} ${answer === 'deny' ? color('bad', '거부했습니다') : answer === 'stopped' ? soft('멈췄습니다') : color('good', answer === 'always' ? '이번 실행 동안 항상 허용합니다' : '허용했습니다')}\n\n`);
    this.view?.resume();
    return answer;
  }

  /** 질문 하나를 보내고 답이 끝날 때까지 기다린다. end 이벤트를 돌려준다 */
  /** 질문의 @경로 와 따로 받은 파일을 붙인다. 하나라도 못 붙이면 보내지 않는다 */
  async attachAll(content, files = []) {
    const base = this.chat.folder || process.cwd();
    const want = [...new Set([...files.map((f) => path.resolve(base, String(f))), ...mentionedFiles(content, base)])];
    const out = [];
    try {
      for (const file of want) out.push(await this.ws.attach({ file }));
    } catch (e) {
      await this.ws.dropAttachments(out);
      throw new CliError(e.message);
    }
    return out;
  }

  async send(text, files = [], { plan = false } = {}) {
    const content = String(text || '').trim();
    if (!content && !files.length) throw new CliError('보낼 내용이 비어 있습니다.');
    const attachments = await this.attachAll(content, files);
    const release = this.ws.store.lock(this.chat.id, 'pixel-cli');
    this.ctl = new AbortController();
    try {
      const prompt = { role: 'user', content, _ts: Date.now() };
      if (plan) prompt._plan = true; // 이번 답은 읽기만 하고 계획을 낸다(/plan)
      if (attachments.length) {
        prompt._attachments = attachments;
        this.emit({ type: 'attached', files: attachments.map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.size, chars: a.chars })) });
        if (this.format === 'text' && !this.opts.print) out(attachments.map((a) => `  ${soft('⎿')}  ${soft(`첨부: ${a.name} (${a.kind === 'image' ? `이미지 ${sizeText(a.size)}` : `${(a.chars || 0).toLocaleString('ko')}자`})`)}`).join('\n') + '\n');
      }
      this.chat.messages.push(prompt);
      this.chat.title ||= (content || attachments.map((a) => a.name).join(', ')).replace(/\s+/g, ' ').slice(0, 40);
      this.chat.lastError = undefined;
      this.ws.store.save(this.chat);
      return await this.reply();
    } finally {
      this.ctl = null;
      release();
    }
  }

  /**
   * 마지막 질문을 고쳐서(text) 또는 그대로 다시 보내 답을 새로 받는다(/retry, /edit).
   * 마지막 질문 뒤의 답과 도구 기록은 지운다. end 이벤트를 돌려준다
   */
  async resend(text) {
    const turns = this.ws.turnIndexes(this.chat);
    if (!turns.length) throw new CliError('아직 보낸 질문이 없습니다.');
    const release = this.ws.store.lock(this.chat.id, 'pixel-cli');
    this.ctl = new AbortController();
    try {
      // 다른 곳(데스크탑)에서 이어 쓴 대화일 수 있으니 최신 기록에서 고친다
      if (this.ws.store.changed(this.chat.id)) this.chat = this.ws.store.load(this.chat.id) || this.chat;
      const last = this.ws.turnIndexes(this.chat).length - 1;
      const gone = this.ws.turnIds(this.chat, last);
      const dropped = this.ws.rewind(this.chat, last, text);
      await this.ws.settleChanges(this.chat, gone); // 지운 답이 바꾼 파일은 그대로 두고 기록만 버린다(되돌리려면 먼저 /undo)
      this.ws.store.save(this.chat);
      await this.ws.dropAttachments(dropped);
      this.emit({ type: 'resend', text: this.chat.messages.at(-1).content });
      return await this.reply();
    } catch (e) {
      throw e instanceof CliError || e.name === 'AbortError' ? e : new CliError(e.message);
    } finally {
      this.ctl = null;
      release();
    }
  }

  /** 가장 최근에 파일을 바꾼 답의 변경을 되돌린다(/undo). { restored, skipped } 를 돌려준다 */
  async undo() {
    const release = this.ws.store.lock(this.chat.id, 'pixel-cli');
    try {
      if (this.ws.store.changed(this.chat.id)) this.chat = this.ws.store.load(this.chat.id) || this.chat;
      const last = this.ws.changeSummary(this.chat).at(-1);
      if (!last) throw new CliError('되돌릴 파일 변경이 없습니다.');
      const r = await this.ws.undoChanges(this.chat, last.turn);
      this.ws.store.save(this.chat, { touch: false });
      return r;
    } finally {
      release();
    }
  }

  /** 대화의 마지막 질문에 답한다. 잠금과 this.ctl 은 부른 쪽이 잡는다 */
  async reply() {
    try {
      let streamed = false; // 이번 답을 조각으로 이미 출력했는지
      const talk = this.format === 'text' && !this.opts.print; // 대화형은 화면(TurnView)이 그린다
      if (talk) this.view = new TurnView(this.screen, { think: this.think, usage: { ...(this.chat.usage || { input: 0, output: 0 }) }, contextTokens: this.profile.contextTokens });
      const on = (e) => {
        if (e.type === 'message' || e.type === 'tool-end') this.ws.store.save(this.chat);
        this.emit(e);
        if (this.format === 'stream-json') return;
        if (talk) return this.view.on(e);
        // -p: 답만 그대로 출력한다
        if (e.type === 'delta' && e.text) {
          if (this.format === 'text') out(e.text);
          streamed = true;
        } else if (e.type === 'message' && e.message.role === 'assistant') {
          if (!streamed && e.message.content && this.format === 'text') out(e.message.content);
          if ((streamed || e.message.content) && this.format === 'text') out('\n');
          streamed = false;
        }
      };
      const end = await this.ws.runTurn(this.chat, {
        profile: this.profile,
        isNew: this.isNew,
        firstInSession: !this.started,
        signal: this.ctl.signal,
        on,
        approve: (info, signal) => this.approve(info, signal),
      });
      if (talk) this.view.finish(end, this.chat);
      this.started = true;
      this.isNew = false;
      this.chat.lastError = end.status === 'error' ? end.error : undefined;
      this.ws.store.save(this.chat);
      this.emit(end);
      return end;
    } finally {
      this.view?.close();
      this.view = null;
    }
  }

  /** 앞의 대화를 직접 요약한다(/compact). 요약할 것이 없으면 null */
  async compact(focus = '') {
    const release = this.ws.store.lock(this.chat.id, 'pixel-cli');
    this.ctl = new AbortController();
    try {
      const r = await this.ws.compact(this.chat, {
        profile: this.profile,
        signal: this.ctl.signal,
        trigger: 'manual',
        focus,
        on: (e) => {
          this.emit(e);
          if (e.type === 'compact' && e.phase === 'start' && this.format === 'text') this.screen.status('앞의 대화를 요약하는 중');
        },
      });
      return r;
    } finally {
      this.screen.done();
      this.ctl = null;
      release();
    }
  }

  stop() {
    this.ctl?.abort();
  }

  answer(id, answer) {
    this.approvals.get(id)?.(['once', 'always', 'deny'].includes(answer) ? answer : 'deny');
  }

  async close() {
    if (this.started) await Promise.race([this.ws.endSession(this.chat, this.profile), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
  }
}

/** 질문 속 @경로(공백이 있으면 @"경로")가 가리키는 파일. 없는 경로(메일 주소 등)는 건너뛴다 */
function mentionedFiles(text, base) {
  const out = [];
  for (const m of String(text || '').matchAll(/(?:^|\s)@(?:"([^"]+)"|(\S+))/g)) {
    const raw = (m[1] || m[2]).replace(/[,.;:!?)]+$/, '');
    const file = path.resolve(base, raw);
    try {
      if (fs.statSync(file).isFile()) out.push(file);
    } catch { /* 파일이 아니면 글로 둔다 */ }
  }
  return out;
}

const lastText = (chat) => [...chat.messages].reverse().find((m) => m.role === 'assistant' && m.content)?.content || '';

function endNote(end) {
  if (end.status === 'error') return `오류: ${end.error}`;
  if (end.status === 'stopped') return '멈췄습니다.';
  if (end.status === 'limit') return '도구를 너무 많이 불러 여기서 멈췄습니다.';
  if (end.status === 'hook-stop') return `훅이 멈췄습니다${end.reason ? `: ${end.reason}` : ''}`;
  if (end.status === 'bad-tools') return '모델이 도구를 올바르게 부르지 못해 멈췄습니다.';
  return '';
}

/** 대화를 고르거나 새로 만든다 */
function openChat(ws, opts) {
  const folderOf = () => (opts['no-folder'] ? null : path.resolve(opts.cwd || process.cwd()));
  if (opts.resume) {
    const hits = ws.store.list().filter((c) => c.id.startsWith(opts.resume));
    if (hits.length !== 1) throw new CliError(hits.length ? `"${opts.resume}"로 시작하는 대화가 ${hits.length}개입니다. ID를 더 길게 주세요.` : `대화를 찾을 수 없습니다: ${opts.resume}`);
    const chat = ws.store.load(hits[0].id);
    if (opts.cwd) chat.folder = folderOf();
    else if (chat.folder && !fs.existsSync(chat.folder)) chat.folder = null;
    return { chat, isNew: false };
  }
  if (opts.continue) {
    const folder = folderOf();
    const hit = ws.store.list().find((c) => (c.folder || null) === folder);
    if (!hit) throw new CliError('이 폴더에서 나눈 대화가 없습니다.');
    return { chat: ws.store.load(hit.id), isNew: false };
  }
  return { chat: null, isNew: true, folder: folderOf() };
}

function pickProfile(ws, name) {
  if (!ws.settings.profiles.length) throw new CliError('등록된 LLM 연결이 없습니다. 픽셀 데스크탑에서 먼저 연결해 주세요.');
  if (!name) {
    const p = ws.activeProfile();
    if (!p) throw new CliError('고른 LLM 연결이 없습니다. --model 로 연결 이름을 주세요.');
    return p;
  }
  const p = ws.profileNamed(name);
  if (!p) throw new CliError(`"${name}" 연결이 없습니다. 있는 연결: ${ws.settings.profiles.map((x) => x.name).join(', ')}`);
  return p;
}

function listChats(ws, json) {
  const list = ws.store.list();
  if (json) return out(`${JSON.stringify(list)}\n`);
  if (!list.length) return out('대화가 없습니다.\n');
  for (const c of list.slice(0, 30)) {
    const when = new Date(c.updated).toLocaleString('ko', { dateStyle: 'short', timeStyle: 'short' });
    out(`${color('beanie', c.id.slice(0, 8))}  ${dim(when.padEnd(16))}  ${c.title}${c.archived ? dim(' (보관)') : ''}${c.folder ? dim(`  ${c.folder}`) : ''}\n`);
  }
  if (process.stdout.isTTY) out(dim(`\n이어서 하기: pixel -r <ID 앞부분>   이 폴더의 마지막 대화: pixel -c\n`));
}

function searchChats(ws, query, json, folder = null) {
  if (!searchTerms(query).length) throw new CliError('찾을 낱말을 주세요. 예: pixel search 숙박비 한도');
  const hits = ws.store.search(query, 50, folder ? { folder } : {});
  if (json) return out(`${JSON.stringify(hits)}\n`);
  if (!hits.length) return out(`"${query}"이(가) 들어 있는 대화가 ${folder ? '이 폴더에 ' : ''}없습니다.\n`);
  const terms = searchTerms(query);
  const shine = (t) => (process.stdout.isTTY ? terms.reduce((x, w) => x.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => color('beanie', m)), t) : t);
  for (const h of hits.slice(0, 30)) {
    const when = new Date(h.updated).toLocaleString('ko', { dateStyle: 'short', timeStyle: 'short' });
    out(`${color('beanie', h.id.slice(0, 8))}  ${dim(when.padEnd(16))}  ${shine(h.title)}\n`);
    if (h.role !== 'title') out(`          ${dim(h.role === 'user' ? '질문' : '답')}  ${shine(h.snippet)}\n`);
  }
  if (process.stdout.isTTY) out(dim(`\n이어서 하기: pixel -r <ID 앞부분>   내보내기: pixel export <ID 앞부분> 파일.md\n`));
}

/** ID 앞부분으로 대화 하나를 고른다 */
function chatById(ws, prefix) {
  if (!prefix) throw new CliError('대화 ID(앞부분)를 주세요. ID는 pixel list 나 pixel search 로 봅니다.');
  const hits = ws.store.list().filter((c) => c.id.startsWith(prefix));
  if (hits.length !== 1) throw new CliError(hits.length ? `"${prefix}"로 시작하는 대화가 ${hits.length}개입니다. ID를 더 길게 주세요.` : `대화를 찾을 수 없습니다: ${prefix}`);
  return ws.store.load(hits[0].id);
}

/** 같은 이름의 파일이 있으면 "이름 (2).md" 처럼 비어 있는 이름을 찾는다 */
function freeName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, -ext.length || undefined);
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    if (!fs.existsSync(file)) return file;
  }
}

function exportChat(ws, prefix, file) {
  const chat = chatById(ws, prefix);
  const md = toMarkdown(chat, { version: VERSION });
  if (!file) return out(md);
  const where = path.resolve(file);
  fs.writeFileSync(where, md, 'utf8');
  out(`내보냈습니다: ${where}\n`);
}

async function main(argv) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new CliError(`Node.js 22 이상이 필요합니다(지금 ${process.versions.node}).`);
  const { opts, words } = parse(argv);
  if (opts.help) return out(HELP);
  if (opts.version) return out(`${VERSION}\n`);

  const ws = new Workspace({ app: 'pixel-cli' });
  if (words.length === 1 && words[0] === 'list' && !opts.print) return listChats(ws, opts.json);
  if (words[0] === 'search' && !opts.print) return searchChats(ws, words.slice(1).join(' '), opts.json, opts.here ? path.resolve(opts.cwd || process.cwd()) : null);
  if (words[0] === 'export' && !opts.print) return exportChat(ws, words[1], words.slice(2).join(' '));

  const profile = pickProfile(ws, opts.model);
  const picked = openChat(ws, opts);
  const streamIn = opts['input-format'] === 'stream-json';
  const interactive = !opts.print && !streamIn && opts['output-format'] === 'text';
  // 앱 실행 파일(Electron)의 Node 모드는 콘솔 프로그램이 아니라서 키보드 입력을 받지 못한다
  if (interactive && process.versions.electron && !process.stdin.isTTY && process.stdout.isTTY) {
    throw new CliError('이 PC에 Node.js 22 이상이 없어 픽셀 데스크탑 실행 파일로 실행했습니다. 이 방식은 키보드 입력을 받지 못해 대화형으로 쓸 수 없습니다.\nNode.js 22 이상을 설치하거나, pixel -p "질문" 처럼 한 번씩 물어 주세요.');
  }
  let prompt = words.join(' ').trim();
  if (opts.print && !prompt && !process.stdin.isTTY) prompt = (await readAll(process.stdin)).trim();
  if (opts.print && !prompt) throw new CliError('-p 에 보낼 질문을 주세요.');

  if (!opts['no-mcp']) ws.startServers().catch(() => {});
  const newChat = () => ws.newChat('', picked.folder ?? null);

  // 대화형 입력: 받은 줄을 쌓아 두고 꺼내 쓴다. 파이프로 여러 줄을 한꺼번에 넣어도 잃지 않는다
  let rl = null;
  let closed = false;
  const queue = [];
  let waiter = null;
  const lineOf = (q, signal) =>
    new Promise((resolve) => {
      if (queue.length) return resolve(queue.shift());
      if (closed) return resolve(null);
      rl.setPrompt(q);
      rl.prompt();
      waiter = resolve;
      signal?.addEventListener('abort', () => {
        if (waiter === resolve) {
          waiter = null;
          resolve(null);
        }
      }, { once: true });
    });
  const ask = interactive ? lineOf : null;

  const session = new Session({ ws, profile, chat: picked.chat || newChat(), isNew: picked.isNew, opts, ask });
  const waitMcp = async () => {
    if (opts['no-mcp'] || !ws.mcpConfigs().some((c) => c.enabled)) return;
    if (interactive) session.screen.status('MCP 서버를 켜는 중');
    await ws.serversSettled();
    if (interactive) session.screen.done();
  };
  const sendOne = async (text, files, more) => {
    await waitMcp();
    return session.send(text, files, more);
  };

  const finish = async (code) => {
    await session.close();
    await Promise.race([ws.stopServers(true), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
    rl?.close();
    return code;
  };

  // ----- 한 번만 답하기 -----
  if (opts.print && !streamIn) {
    session.emit({ type: 'init', version: VERSION, profile: profile.name, model: profile.model, cwd: session.chat.folder });
    const end = await sendOne(prompt);
    if (opts['output-format'] === 'json') out(`${JSON.stringify({ session_id: session.chat.id, status: end.status, text: lastText(session.chat), usage: end.usage, error: end.error })}\n`);
    const note = endNote(end);
    if (note && opts['output-format'] === 'text') err(`${note}\n`);
    return finish(end.status === 'error' ? 1 : 0);
  }

  // ----- 다른 프로그램이 JSON 줄로 주고받기 -----
  if (streamIn) {
    session.emit({ type: 'init', version: VERSION, profile: profile.name, model: profile.model, cwd: session.chat.folder });
    let turn = prompt ? sendOne(prompt) : null;
    const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        session.emit({ type: 'error', error: '올바른 JSON 줄이 아닙니다.' });
        continue;
      }
      if (msg.type === 'user') {
        if (session.ctl) {
          session.emit({ type: 'error', error: '아직 답변을 작성하고 있습니다.' });
          continue;
        }
        turn = sendOne(msg.text, Array.isArray(msg.files) ? msg.files : []).catch((e) => session.emit({ type: 'error', error: e.message }));
      } else if (msg.type === 'compact') {
        if (session.ctl) {
          session.emit({ type: 'error', error: '아직 답변을 작성하고 있습니다.' });
          continue;
        }
        turn = session.compact(String(msg.focus || '')).then(
          (r) => { if (!r) session.emit({ type: 'compact', phase: 'none', trigger: 'manual' }); },
          (e) => session.emit({ type: 'compact', phase: 'error', trigger: 'manual', error: e.message }),
        );
      } else if (msg.type === 'retry' || msg.type === 'edit') {
        if (session.ctl) {
          session.emit({ type: 'error', error: '아직 답변을 작성하고 있습니다.' });
          continue;
        }
        turn = waitMcp().then(() => session.resend(msg.type === 'edit' ? String(msg.text ?? '') : undefined)).catch((e) => session.emit({ type: 'error', error: e.message }));
      } else if (msg.type === 'approval') session.answer(msg.id, msg.answer);
      else if (msg.type === 'interrupt') session.stop();
      else session.emit({ type: 'error', error: `모르는 type: ${msg.type}` });
    }
    await turn;
    return finish(0);
  }

  // ----- 대화형 -----
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY, historySize: 200 });
  rl.on('line', (l) => {
    const w = waiter;
    waiter = null;
    if (w) w(l);
    else queue.push(l);
  });
  rl.on('close', () => {
    closed = true;
    const w = waiter;
    waiter = null;
    w?.(null);
  });
  let quitAsked = false;
  rl.on('SIGINT', () => {
    if (session.ctl) {
      session.stop();
      return;
    }
    if (quitAsked) rl.close();
    quitAsked = true;
    out(`\n  ${soft('끝내려면 Ctrl+C 를 한 번 더 누르거나 /exit 를 입력하세요.')}\n`);
    rl.prompt();
  });
  out(welcome({ version: VERSION, profile: profile.name, model: profile.model, folder: session.chat.folder, resumed: picked.isNew ? '' : session.chat.title, guard: ws.guardOf(profile) }));
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  /** 입력한 줄이 화면에서 차지한 줄 수 */
  const rowsOf = (lines) => lines.reduce((n, l) => n + Math.max(1, Math.ceil((2 + width(l)) / (process.stdout.columns || 80))), 0);

  let next = prompt;
  for (;;) {
    let text = next;
    next = '';
    if (!text) {
      if (tty) out(`${rule()}\n`);
      text = await lineOf(`${color('beanie', '›')} `);
      if (text === null) break;
      const typed = [text];
      // 줄 끝 \ 로 여러 줄 입력
      while (text.endsWith('\\')) {
        const more = await lineOf(`${color('beanie', '·')} `);
        if (more === null) break;
        typed.push(more);
        text = `${text.slice(0, -1)}\n${more}`;
      }
      // 선과 입력 줄을 지우고, 보낸 질문을 옅은 바탕 띠로 다시 그린다
      if (tty && text.trim()) out(`\x1b[${rowsOf(typed) + 1}A\r\x1b[J${userBlock(text)}`);
      else if (tty) out(`\x1b[${rowsOf(typed) + 1}A\r\x1b[J`);
    } else if (tty) out(userBlock(text));
    quitAsked = false;
    const t = text.trim();
    if (!t) continue;
    if (t === '/exit' || t === '/quit') break;
    if (t === '/help') {
      const rows = [
        ['/new', '새 대화를 시작합니다'],
        ['/model [이름]', '연결을 보거나 바꿉니다'],
        ['/compact [내용]', '앞의 대화를 요약해 문맥을 비웁니다'],
        ['/export [파일]', '이 대화를 Markdown 파일로 저장합니다'],
        ['/rename 이름', '이 대화의 이름을 바꿉니다'],
        ['/plan 할 일', '파일을 바꾸지 않고 계획을 먼저 받습니다'],
        ['/undo', '가장 최근 답이 바꾼 파일을 되돌립니다'],
        ['/retry', '마지막 질문에 답을 새로 받습니다'],
        ['/edit 새 질문', '마지막 질문을 고쳐서 다시 보냅니다'],
        ['/think', `생각 과정을 ${session.think ? '접습니다' : '펼쳐 보입니다'}`],
        ['/<스킬> 할 일', '스킬을 골라 시킵니다'],
        ['@경로', '파일이나 이미지를 붙입니다(공백이 있으면 @"경로")'],
        ['/exit', '끝냅니다'],
        ['Ctrl+C', '답변을 멈춥니다(두 번 누르면 끝냅니다)'],
        ['줄 끝 \\', '다음 줄로 이어 씁니다'],
      ];
      out(`\n${rows.map(([k, v]) => `  ${color('beanie', k.padEnd(16))}${v}`).join('\n')}\n\n`);
      continue;
    }
    if (t === '/think') {
      session.think = !session.think;
      out(`  ${color('beanie', '✻')} ${soft(session.think ? '생각 과정을 펼쳐 보입니다.' : '생각 과정을 한 줄로 접습니다.')}\n\n`);
      continue;
    }
    if (t === '/compact' || t.startsWith('/compact ')) {
      try {
        const r = await session.compact(t.slice(8).trim());
        out(r ? `  ${compactLine(r)}\n\n` : `  ${soft('요약할 만큼 앞의 대화가 없습니다.')}\n\n`);
      } catch (e) {
        out(`  ${e.name === 'AbortError' ? soft('요약을 멈췄습니다.') : color('bad', `✕ 요약하지 못했습니다: ${e.message}`)}\n\n`);
      }
      continue;
    }
    if (t === '/retry' || t === '/edit' || t.startsWith('/edit ')) {
      const edit = t.startsWith('/edit');
      const fixed = edit ? text.trim().slice(5).trim() : undefined;
      if (edit && !fixed) {
        out(`  ${soft('고친 질문을 함께 적어 주세요. 예: /edit 서울 날씨 알려줘')}\n\n`);
        continue;
      }
      try {
        await waitMcp();
        if (!session.ws.turnIndexes(session.chat).length) throw new CliError('아직 보낸 질문이 없습니다.');
        out(`  ${soft('⎿')}  ${soft(edit ? '마지막 질문을 고쳐서 다시 보냅니다.' : '마지막 질문에 답을 새로 받습니다.')}\n`);
        await session.resend(fixed);
      } catch (e) {
        session.view?.close();
        out(`  ${color('bad', `✕ ${e.message}`)}\n\n`);
      }
      if (closed && !queue.length) break;
      continue;
    }
    if (t === '/undo') {
      try {
        const r = await session.undo();
        for (const rel of r.restored) out(`  ${color('good', '●')} ${soft(`되돌렸습니다: ${rel}`)}\n`);
        for (const x of r.skipped) out(`  ${color('bad', '✕')} ${soft(`되돌리지 않았습니다: ${x.rel} (${x.why})`)}\n`);
        out('\n');
      } catch (e) {
        out(`  ${color('bad', `✕ ${e.message}`)}\n\n`);
      }
      continue;
    }
    if (t === '/plan' || t.startsWith('/plan ')) {
      const what = text.trim().slice(5).trim();
      if (!what) {
        out(`  ${soft('계획을 받을 일을 함께 적어 주세요. 예: /plan 설정 파일을 YAML 로 옮겨 줘')}\n\n`);
        continue;
      }
      try {
        out(`  ${soft('⎿')}  ${soft('파일을 바꾸지 않고 계획을 먼저 냅니다. 계획이 마음에 들면 "진행해"라고 답하세요.')}\n`);
        await sendOne(what, [], { plan: true });
      } catch (e) {
        session.view?.close();
        out(`  ${color('bad', `✕ ${e.message}`)}\n\n`);
      }
      if (closed && !queue.length) break;
      continue;
    }
    if (t === '/export' || t.startsWith('/export ')) {
      if (!session.chat.messages.length) {
        out(`  ${soft('아직 내보낼 대화가 없습니다.')}\n\n`);
        continue;
      }
      try {
        const given = t.slice(7).trim().replace(/^"(.*)"$/, '$1');
        const where = given ? path.resolve(session.chat.folder || process.cwd(), given) : freeName(session.chat.folder || process.cwd(), exportName(session.chat));
        fs.writeFileSync(where, toMarkdown(session.chat, { version: VERSION }), 'utf8');
        out(`  ${color('good', '●')} ${soft(`내보냈습니다: ${where}`)}\n\n`);
      } catch (e) {
        out(`  ${color('bad', `✕ 내보내지 못했습니다: ${e.message}`)}\n\n`);
      }
      continue;
    }
    if (t === '/rename' || t.startsWith('/rename ')) {
      const name = t.slice(7).replace(/\s+/g, ' ').trim();
      if (!name) {
        out(`  ${soft(`지금 이름: ${session.chat.title || '(아직 없음)'}  · 바꾸려면 /rename 새 이름`)}\n\n`);
        continue;
      }
      try {
        if (session.chat.messages.length) session.ws.store.rename(session.chat.id, name, { chat: session.chat, app: 'pixel-cli' });
        else Object.assign(session.chat, { title: name.slice(0, 80), named: true }); // 아직 저장 전인 대화는 첫 질문과 함께 저장된다
        out(`  ${color('good', '●')} ${soft(`대화 이름을 바꿨습니다: ${session.chat.title}`)}\n\n`);
      } catch (e) {
        out(`  ${color('bad', `✕ ${e.message}`)}\n\n`);
      }
      continue;
    }
    if (t === '/new') {
      await session.close();
      Object.assign(session, { chat: newChat(), isNew: true, started: false });
      out(`  ${color('suit', '●')} ${soft('새 대화를 시작합니다.')}\n\n`);
      continue;
    }
    if (t === '/model' || t.startsWith('/model ')) {
      const name = t.slice(6).trim();
      if (!name) {
        out(ws.settings.profiles.map((p) => `  ${p.id === session.profile.id ? color('beanie', '●') : ' '} ${p.name} ${soft(`(${p.model})${ws.guardOf(p) ? ' · 가드 경유' : ''}`)}`).join('\n') + '\n\n');
        continue;
      }
      try {
        session.profile = pickProfile(ws, name);
        out(`  ${color('beanie', '●')} ${soft(`이제 ${session.profile.name} (${session.profile.model}) 로 답합니다.${ws.guardOf(session.profile) ? ' 픽셀 가드를 거칩니다.' : ''}`)}\n\n`);
      } catch (e) {
        out(`  ${color('bad', `✕ ${e.message}`)}\n\n`);
      }
      continue;
    }
    try {
      await sendOne(text);
    } catch (e) {
      session.view?.close();
      out(`  ${color('bad', `✕ ${e.message}`)}\n\n`);
    }
    if (closed && !queue.length) break;
  }
  return finish(0);
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const parts = [];
    stream.on('data', (c) => parts.push(c));
    stream.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    stream.on('error', reject);
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = typeof code === 'number' ? code : 0;
  },
  (e) => {
    err(`${e instanceof CliError || e.code?.startsWith?.('ERR_PARSE_ARGS') ? '' : '오류: '}${e.message}\n`);
    process.exitCode = 2;
  },
);
