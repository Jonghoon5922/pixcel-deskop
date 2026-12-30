// PixelCli 의 터미널 화면: 데스크탑과 같은 색(비니 주황, 작업복 파랑)과 크루 도트 그림, 진행 표시, 마크다운 그리기.
// 색은 터미널이 지원하는 만큼만 쓴다(트루컬러 → 16색 → 없음). NO_COLOR 를 따른다.
import { styleText } from 'node:util';

const stdout = process.stdout;
const TTY = Boolean(stdout.isTTY);
const NO_COLOR = 'NO_COLOR' in process.env || process.env.TERM === 'dumb';
const COLOR = !NO_COLOR && (TTY ? stdout.hasColors?.() !== false : Boolean(process.env.FORCE_COLOR));
const TRUE = COLOR && (TTY ? stdout.hasColors?.(2 ** 24) : process.env.FORCE_COLOR === '3');

// 어두운 터미널 배경에서 읽히도록 데스크탑 색을 밝힌 값. [트루컬러, 16색 이름]
const PALETTE = {
  beanie: ['#f3af40', 'yellow'],
  suit: ['#7fa6dd', 'blue'],
  soft: ['#8a97a8', 'gray'],
  bad: ['#e2736a', 'red'],
  good: ['#7cc98a', 'green'],
  ink: ['#e6ebf1', 'white'],
};

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const fgSeq = (hex) => `\x1b[38;2;${rgb(hex).join(';')}m`;
const bgSeq = (hex) => `\x1b[48;2;${rgb(hex).join(';')}m`;

/** 색 하나로 칠한다 */
export function color(name, s) {
  if (!COLOR || !s) return s;
  const [hex, basic] = PALETTE[name];
  return TRUE ? `${fgSeq(hex)}${s}\x1b[39m` : styleText(basic, s, { validateStream: false });
}
export const bold = (s) => (COLOR && s ? `\x1b[1m${s}\x1b[22m` : s);
export const dim = (s) => (COLOR && s ? `\x1b[2m${s}\x1b[22m` : s);
export const soft = (s) => color('soft', s);

/** 화면에 보이는 폭(한글·한자·전각은 2칸) */
export function width(s) {
  let w = 0;
  for (const ch of String(s).replace(/\x1b\[[0-9;]*m/g, '')) {
    const c = ch.codePointAt(0);
    if (c < 32 || (c >= 0x300 && c < 0x370) || c === 0x200b) continue;
    w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
  }
  return w;
}
const columns = () => Math.max(40, Math.min(stdout.columns || 80, 160));

// ---------- 시작 화면 ----------

/** 보이는 폭이 w 를 넘으면 앞쪽을 줄이고 … 를 붙인다(경로는 뒤가 중요하다) */
export function clipStart(s, w) {
  s = String(s);
  if (width(s) <= w) return s;
  let out = '';
  for (const ch of [...s].reverse()) {
    if (width(out) + width(ch) > w - 1) break;
    out = ch + out;
  }
  return `…${out}`;
}

/** 둥근 테두리 상자. lines 는 [보일 글, 칠한 글] 짝(폭은 보일 글로 잰다) */
export function box(lines) {
  const inner = Math.min(columns() - 4, Math.max(...lines.map(([plain]) => width(plain))) + 2);
  const edge = (l, r) => soft(`${l}${'─'.repeat(inner + 2)}${r}`);
  const rows = lines.map(([plain, painted]) => `${soft('│')}  ${painted}${' '.repeat(Math.max(0, inner - width(plain)))}${soft('│')}`);
  return [edge('╭', '╮'), ...rows, edge('╰', '╯')].join('\n');
}

/** 시작할 때 한 번 보이는 상자 */
export function welcome({ version, profile, model, folder, resumed, guard = false }) {
  const max = Math.min(columns() - 12, 70);
  const rows = [
    [`✻ 픽셀 데스크탑 CLI  v${version}`, `${color('beanie', '✻')} ${bold('픽셀 데스크탑 CLI')}  ${soft(`v${version}`)}`],
    ['', ''],
    [`  모델  ${profile} · ${model}${guard ? ' · 가드 경유' : ''}`, `  ${soft('모델')}  ${profile} ${soft(`· ${model}${guard ? ' · 가드 경유' : ''}`)}`],
  ];
  const f = folder ? clipStart(folder, max - 8) : '폴더 없이 대화합니다';
  rows.push([`  폴더  ${f}`, `  ${soft('폴더')}  ${folder ? f : soft(f)}`]);
  if (resumed) {
    const t = clipStart(resumed, max - 8);
    rows.push([`  이어서  ${t}`, `  ${soft('이어서')}  ${t}`]);
  }
  return `${box(rows)}\n  ${soft('/help 명령 · /model 연결 바꾸기 · Ctrl+C 멈추기')}\n\n`;
}

/** 입력 칸 위의 가는 선 */
export const rule = () => soft('─'.repeat(columns()));

/** 보낸 질문을 옅은 바탕 띠로 다시 그린다 */
export function userBlock(text) {
  const cols = columns();
  return `${String(text)
    .split('\n')
    .map((l, i) => {
      const body = `${i === 0 ? '› ' : '  '}${l}`;
      if (!COLOR) return body;
      const w = width(body);
      const pad = cols - (w % cols || cols);
      const bg = TRUE ? bgSeq('#262d38') : '\x1b[100m';
      return `${bg}${color('beanie', body.slice(0, 2))}${color('ink', body.slice(2))}${' '.repeat(pad)}\x1b[49m`;
    })
    .join('\n')}\n`;
}

// ---------- 출력과 진행 표시 ----------

const FRAMES = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

/** 줄 단위 출력. 진행 표시(한 줄)가 떠 있으면 지우고 쓴 뒤 다시 그린다 */
export class Screen {
  constructor() {
    this.spin = null; // { text, start }
    this.timer = null;
    this.shown = false;
    this.i = 0;
  }

  write(s) {
    if (!s) return;
    this.clear();
    stdout.write(s);
    if (this.spin) this.draw();
  }

  clear() {
    if (this.shown) {
      stdout.write('\r\x1b[2K');
      this.shown = false;
    }
  }

  draw() {
    if (!TTY || !this.spin) return;
    const sec = Math.floor((Date.now() - this.spin.start) / 1000);
    const line = `${color('beanie', FRAMES[this.i++ % FRAMES.length])} ${color('beanie', this.spin.text)} ${soft(`(${sec ? `${sec}초 · ` : ''}Ctrl+C 멈춤)`)}`;
    stdout.write(`\r\x1b[2K${line}`);
    this.shown = true;
  }

  /** 진행 표시를 켜거나 문구를 바꾼다. 시간은 처음 켠 때부터 센다 */
  status(text) {
    if (!TTY) return;
    if (!this.spin) this.spin = { text, start: Date.now() };
    else this.spin.text = text;
    this.timer ||= setInterval(() => this.draw(), 120);
    this.draw();
  }

  /** 진행 표시를 끈다. 지금까지 걸린 시간(ms)을 돌려준다 */
  done() {
    const ms = this.spin ? Date.now() - this.spin.start : 0;
    clearInterval(this.timer);
    this.timer = null;
    this.spin = null;
    this.clear();
    return ms;
  }
}

// ---------- 마크다운 ----------

function inline(s) {
  if (!COLOR) return s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
  return s
    .replace(/`([^`]+)`/g, (_m, c) => color('beanie', c))
    .replace(/\*\*(.+?)\*\*/g, (_m, b) => bold(b))
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, (_m, a, i) => `${a}\x1b[3m${i}\x1b[23m`)
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_m, t, u) => `${color('suit', t)} ${soft(`(${u})`)}`);
}

function table(rows) {
  const cells = rows.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)).map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim())));
  const n = Math.max(...cells.map((r) => r.length));
  const w = Array.from({ length: n }, (_, i) => Math.max(...cells.map((r) => width(r[i] || ''))));
  const fit = (s, k) => s + ' '.repeat(Math.max(0, k - width(s)));
  const line = (l, m, r) => soft(`  ${l}${w.map((k) => '─'.repeat(k + 2)).join(m)}${r}`);
  const out = [line('┌', '┬', '┐')];
  cells.forEach((r, i) => {
    out.push(`  ${soft('│')}${w.map((k, j) => ` ${i === 0 ? bold(fit(r[j] || '', k)) : fit(r[j] || '', k)} `).join(soft('│'))}${soft('│')}`);
    if (i === 0 && cells.length > 1) out.push(line('├', '┼', '┤'));
  });
  out.push(line('└', '┴', '┘'));
  return out.join('\n');
}

/**
 * 받은 글을 줄 단위로 모아 마크다운을 터미널 모양으로 바꾼다.
 * push(조각) → 다 찬 줄들의 출력 문자열, end() → 남은 것
 */
export class Markdown {
  constructor({ first = '', rest = '  ' } = {}) {
    this.buf = '';
    this.code = false;
    this.tableRows = [];
    this.first = first; // 첫 줄 앞에 붙일 표식
    this.rest = rest;
    this.started = false;
  }

  push(text) {
    this.buf += text;
    let out = '';
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      out += this.line(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
    return out;
  }

  end() {
    let out = this.buf ? this.line(this.buf) : '';
    this.buf = '';
    out += this.flushTable();
    return out;
  }

  pending() {
    return this.buf.length;
  }

  emit(s) {
    const lead = this.started ? this.rest : this.first || this.rest;
    this.started = true;
    return `${s.split('\n').map((l, k) => (k === 0 ? lead : this.rest) + l).join('\n')}\n`;
  }

  flushTable() {
    if (!this.tableRows.length) return '';
    const t = table(this.tableRows);
    this.tableRows = [];
    // 표는 자체 들여쓰기가 있다
    const lead = this.started ? '' : this.first ? `${this.first}\n` : '';
    this.started = true;
    return `${lead}${t}\n`;
  }

  line(raw) {
    const l = raw.replace(/\r$/, '');
    if (/^\s*```/.test(l)) {
      const pre = this.flushTable();
      this.code = !this.code;
      const lang = l.trim().slice(3);
      return pre + this.emit(soft(this.code ? `╭─${lang ? ` ${lang}` : ''}` : '╰─'));
    }
    if (this.code) return this.emit(`${soft('│')} ${color('ink', l)}`);
    if (/^\s*\|.*\|\s*$/.test(l)) {
      this.tableRows.push(l);
      return '';
    }
    let out = this.flushTable();
    let m;
    if (!l.trim()) {
      if (!this.started) return out;
      return `${out}\n`;
    }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) out += this.emit(m[1].length <= 2 ? bold(color('beanie', m[2].replace(/\*\*/g, ''))) : bold(m[2].replace(/\*\*/g, '')));
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) out += this.emit(soft('─'.repeat(Math.min(40, columns() - 4))));
    else if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(l))) out += this.emit(`${m[1]}${color('suit', '•')} ${inline(m[2])}`);
    else if ((m = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(l))) out += this.emit(`${m[1]}${color('suit', `${m[2]}.`)} ${inline(m[3])}`);
    else if ((m = /^\s*>\s?(.*)$/.exec(l))) out += this.emit(`${soft('▌')} ${soft(inline(m[1]))}`);
    else out += this.emit(inline(l));
    return out;
  }
}

export { COLOR, TRUE, TTY };
