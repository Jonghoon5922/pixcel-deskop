// PixelCli 의 터미널 화면: 데스크탑과 같은 색(비니 주황, 작업복 파랑)과 크루 도트 그림, 진행 표시, 마크다운 그리기.
// 색은 터미널이 지원하는 만큼만 쓴다(트루컬러 → 16색 → 없음). NO_COLOR 를 따른다.
import fs from 'node:fs';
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

// ---------- 크루 도트 그림 ----------

let artCache;
/** 데스크탑의 크루 그림(src/ui/crew-art.js)을 절반으로 줄여 ▀▄ 블록 줄로 만든다. 트루컬러가 아니면 null */
export function crewArt(frame = 'stand') {
  if (!TRUE) return null;
  if (artCache !== undefined) return artCache;
  try {
    const src = fs.readFileSync(new URL('../ui/crew-art.js', import.meta.url), 'utf8');
    const A = JSON.parse(src.match(/const CREW_ART = (\{[\s\S]*?\n\});/)[1]);
    const f = A.frames[frame];
    const S = 2;
    // 2x2 칸마다 가장 많은 색(절반 이상 칠해진 칸만)
    const grid = [];
    for (let y = 0; y < f.length; y += S) {
      const row = [];
      for (let x = 0; x < Math.max(...f.map((r) => r.length)); x += S) {
        const count = new Map();
        let n = 0;
        for (let dy = 0; dy < S; dy++) {
          for (let dx = 0; dx < S; dx++) {
            const ch = (f[y + dy] || '')[x + dx] || '.';
            if (ch === '.') continue;
            n++;
            count.set(ch, (count.get(ch) || 0) + 1);
          }
        }
        row.push(n * 2 >= S * S ? A.palette[A.keys.indexOf([...count].sort((a, b) => b[1] - a[1])[0][0])][0] : null);
      }
      grid.push(row);
    }
    // 빈 줄과 빈 열을 잘라 낸다
    while (grid.length && grid[0].every((c) => !c)) grid.shift();
    while (grid.length && grid.at(-1).every((c) => !c)) grid.pop();
    const used = (x) => grid.some((r) => r[x]);
    let left = 0;
    let right = grid[0].length - 1;
    while (left < right && !used(left)) left++;
    while (right > left && !used(right)) right--;
    const rows = grid.map((r) => r.slice(left, right + 1));
    if (rows.length % 2) rows.push(rows[0].map(() => null));
    const lines = [];
    for (let y = 0; y < rows.length; y += 2) {
      let line = '';
      for (let x = 0; x < rows[y].length; x++) {
        const top = rows[y][x];
        const bottom = rows[y + 1][x];
        if (top && bottom) line += `${fgSeq(top)}${bgSeq(bottom)}▀\x1b[0m`;
        else if (top) line += `${fgSeq(top)}▀\x1b[0m`;
        else if (bottom) line += `${fgSeq(bottom)}▄\x1b[0m`;
        else line += ' ';
      }
      lines.push(line);
    }
    artCache = { lines, width: rows[0].length };
  } catch {
    artCache = null;
  }
  return artCache;
}

// 5x5 도트 글꼴로 "PIXEL" 을 ▀▄ 블록 3줄로 쓴다
const FONT = {
  P: ['####.', '#...#', '####.', '#....', '#....'],
  I: ['###', '.#.', '.#.', '.#.', '###'],
  X: ['#...#', '.#.#.', '..#..', '.#.#.', '#...#'],
  E: ['####', '#...', '###.', '#...', '####'],
  L: ['#...', '#...', '#...', '#...', '####'],
};
export function logo(word = 'PIXEL') {
  const rows = [0, 1, 2, 3, 4, 5].map((y) => [...word].map((ch) => (FONT[ch][y] || '.'.repeat(FONT[ch][0].length)) + '.').join(''));
  const lines = [];
  for (let y = 0; y < 6; y += 2) {
    let line = '';
    for (let x = 0; x < rows[0].length; x++) {
      const t = rows[y][x] === '#';
      const b = rows[y + 1][x] === '#';
      line += t && b ? '█' : t ? '▀' : b ? '▄' : ' ';
    }
    lines.push(color('beanie', line.trimEnd()));
  }
  return lines;
}

/** 시작 화면: 왼쪽에 크루, 오른쪽에 로고와 정보 줄 */
export function banner(info) {
  const art = TTY && (stdout.rows || 40) >= 24 && columns() >= 60 ? crewArt() : null;
  const right = [...(COLOR ? logo() : [bold('PIXEL')]), '', ...info];
  if (!art) return `${right.join('\n')}\n\n`;
  const pad = ' '.repeat(art.width);
  const top = Math.max(0, Math.floor((art.lines.length - right.length) / 2));
  const n = Math.max(art.lines.length, right.length + top);
  const out = [];
  for (let i = 0; i < n; i++) out.push(`  ${art.lines[i] || pad}   ${right[i - top] ?? ''}`.trimEnd());
  return `${out.join('\n')}\n\n`;
}

// ---------- 출력과 진행 표시 ----------

const FRAMES = ['▖', '▘', '▝', '▗'];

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
    const line = `  ${color('beanie', FRAMES[this.i++ % FRAMES.length])} ${soft(`${this.spin.text}${sec ? ` · ${sec}초` : ''}`)}`;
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
