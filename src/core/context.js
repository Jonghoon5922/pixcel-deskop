// 지침과 기억. 대화를 시작할 때 시스템 프롬프트에 넣을 글을 모은다. Electron 을 쓰지 않는다.
//
// 지침: 사용자가 앱에서 쓰는 "내 지침"과, 열린 폴더와 그 위 폴더들에 있는 지침 파일.
//   위 폴더의 것부터 넣으므로 가까운 폴더의 지침이 나중에(더 구체적으로) 온다.
//   파일 안의 "@경로" 는 Claude Code 처럼 그 파일을 가져온다. 단, 지침 파일이 있는 폴더 아래의 텍스트 파일만 가져온다.
// 기억: 모델이 save_memory 로 남기는 짧은 메모. 사용자 전체(user)와 폴더별(folder) 두 가지가 있다.
//   폴더 기억도 사용자 데이터 폴더에 두어, 사용자의 폴더에 파일을 만들지 않는다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isSecret, ToolError } from './tools.js';

export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'PIXEL.md', 'CLAUDE.local.md'];
const FILE_MAX = 64 * 1024;
const IMPORT_DEPTH = 4;
const IMPORT_EXT = new Set(['.md', '.txt', '.markdown']);

async function readText(file) {
  try {
    const st = await fs.stat(file);
    if (!st.isFile() || st.size > FILE_MAX) return null;
    return (await fs.readFile(file, 'utf8')).replace(/^\ufeff/, '');
  } catch {
    return null;
  }
}

const inside = (dir, p) => {
  const rel = path.relative(dir, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** "@경로" 를 찾는다. 코드 블록과 `코드` 안, 메일 주소는 건너뛴다 */
function importsOf(text) {
  const out = [];
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const plain = line.replace(/`[^`]*`/g, '');
    for (const m of plain.matchAll(/(^|\s)@((?:~[\\/]|\.{0,2}[\\/]?)?[^\s@]+)/g)) out.push(m[2].replace(/[),.;:]+$/, ''));
  }
  return out;
}

/** 파일 하나와 그 파일이 가져오는 파일들. base 밖이나 인증 정보 파일은 가져오지 않는다 */
async function expand(file, base, seen, depth, notes) {
  const real = await fs.realpath(file).catch(() => null);
  if (!real || seen.has(real.toLowerCase())) return '';
  seen.add(real.toLowerCase());
  const text = await readText(real);
  if (text === null) return '';
  if (depth >= IMPORT_DEPTH) return text;
  const parts = [text.trim()];
  for (const ref of importsOf(text)) {
    const target = ref.startsWith('~') ? path.join(os.homedir(), ref.slice(2)) : path.resolve(path.dirname(real), ref);
    const rel = path.relative(base, target);
    if (!inside(base, target) || isSecret(rel) || !IMPORT_EXT.has(path.extname(target).toLowerCase())) {
      if (/[\\/.]/.test(ref)) notes.push(`${ref}: 지침 파일이 있는 폴더 밖이거나 가져올 수 없는 파일이라 넣지 않았습니다`);
      continue;
    }
    const got = await expand(target, base, seen, depth + 1, notes);
    if (got) parts.push(`[가져온 파일: ${rel.split(path.sep).join('/')}]\n${got.trim()}`);
  }
  return parts.join('\n\n');
}

/** 폴더에서 맨 위까지 올라가며 지침 파일 후보를 모은다. 위쪽 것이 앞에 온다 */
function ancestors(root) {
  const dirs = [];
  for (let d = path.resolve(root); ; d = path.dirname(d)) {
    dirs.unshift(d);
    if (path.dirname(d) === d) break;
  }
  return dirs;
}

/**
 * 돌려주는 값: { text, files: [{ path, label, chars }], notes: [] , cut }
 * userText: 사용자가 앱에서 쓴 내 지침. maxChars 를 넘으면 가까운 폴더의 것을 남기고 먼 것부터 줄인다.
 */
export async function loadInstructions({ root, userText = '', maxChars = 12_000 } = {}) {
  const blocks = [];
  const notes = [];
  if (userText.trim()) blocks.push({ path: '', label: '내 지침', text: userText.trim() });
  if (root) {
    const seen = new Set();
    for (const dir of ancestors(root)) {
      for (const name of INSTRUCTION_FILES) {
        const file = path.join(dir, name);
        const text = await expand(file, dir, seen, 0, notes);
        if (text.trim()) blocks.push({ path: file, label: file, text: text.trim() });
      }
    }
  }
  // 넘치면 내 지침과 가장 가까운 폴더의 것을 지키고, 먼 위 폴더의 것부터 뺀다
  let cut = false;
  const size = () => blocks.reduce((n, b) => n + b.text.length + b.label.length + 20, 0);
  while (size() > maxChars && blocks.length > 1) {
    const i = blocks.findIndex((b) => b.path);
    if (i < 0 || i === blocks.length - 1) break;
    blocks.splice(i, 1);
    cut = true;
  }
  const last = blocks.at(-1);
  if (last && size() > maxChars) {
    last.text = `${last.text.slice(0, Math.max(500, maxChars - (size() - last.text.length)))}\n[지침이 길어 뒷부분을 생략했습니다.]`;
    cut = true;
  }
  return {
    text: blocks.map((b) => `<instructions source="${b.label}">\n${b.text}\n</instructions>`).join('\n\n'),
    files: blocks.map((b) => ({ path: b.path, label: b.label, chars: b.text.length })),
    notes,
    cut,
  };
}

// ---------- 기억 ----------

// 모델이 도구로 부를 때 그대로 결과 문구가 되도록 도구 오류를 쓴다
export const MemoryError = ToolError;
const ENTRY_MAX = 500;
const FILE_LIMIT = 20_000;
const HEAD = '# 픽셀의 기억\n\n';

const folderKey = (root) => createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 16);
const linesOf = (text) => text.split('\n').filter((l) => /^- /.test(l));

export class Memory {
  constructor(dir) {
    this.dir = dir;
  }

  file(scope, root) {
    if (scope === 'folder') {
      if (!root) throw new MemoryError('열린 폴더가 없어 폴더 기억을 쓸 수 없습니다. scope 를 user 로 하세요.');
      return path.join(this.dir, 'folders', `${folderKey(root)}.md`);
    }
    return path.join(this.dir, 'user.md');
  }

  async read(scope, root) {
    try {
      return await fs.readFile(this.file(scope, root), 'utf8');
    } catch (e) {
      if (e instanceof MemoryError) throw e;
      return '';
    }
  }

  /** 사용자가 화면에서 고친 내용을 그대로 저장한다. 폴더 기억에는 어느 폴더인지 적어 둔다 */
  async write(scope, root, text) {
    const file = this.file(scope, root);
    const body = String(text ?? '').trim();
    if (body.length > FILE_LIMIT) throw new MemoryError(`기억은 ${FILE_LIMIT.toLocaleString('ko')}자까지 저장합니다.`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (!body) return fs.rm(file, { force: true });
    const head = scope === 'folder' && !body.startsWith('<!--') ? `<!-- 폴더: ${path.resolve(root)} -->\n` : '';
    await fs.writeFile(file, `${head}${body}\n`, 'utf8');
  }

  async add(scope, root, text) {
    const entry = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!entry) throw new MemoryError('기억할 내용을 넣어 주세요.');
    if (entry.length > ENTRY_MAX) throw new MemoryError(`한 번에 ${ENTRY_MAX}자까지 기억합니다. 짧게 요약해 주세요.`);
    const old = await this.read(scope, root);
    if (linesOf(old).some((l) => l.slice(2).replace(/ \(\d{4}-\d\d-\d\d\)$/, '') === entry)) return { added: false };
    const body = old.trim() ? old.trimEnd() : `${scope === 'folder' ? `<!-- 폴더: ${path.resolve(root)} -->\n` : ''}${HEAD.trim()}`;
    const next = `${body}\n- ${entry} (${new Date().toLocaleDateString('sv')})\n`;
    if (next.length > FILE_LIMIT) throw new MemoryError('기억이 가득 찼습니다. delete_memory 로 필요 없는 것을 지우거나, 사용자에게 정리해 달라고 하세요.');
    await fs.mkdir(path.dirname(this.file(scope, root)), { recursive: true });
    await fs.writeFile(this.file(scope, root), next, 'utf8');
    return { added: true };
  }

  /** text 가 들어 있는 줄을 지운다. 여러 줄이 맞으면 지우지 않고 후보를 알려 준다 */
  async remove(scope, root, text) {
    const needle = String(text ?? '').trim().toLowerCase();
    if (!needle) throw new MemoryError('지울 기억의 내용을 넣어 주세요.');
    const old = await this.read(scope, root);
    const hits = linesOf(old).filter((l) => l.toLowerCase().includes(needle));
    if (!hits.length) throw new MemoryError('그런 기억이 없습니다.');
    if (hits.length > 1) throw new MemoryError(`${hits.length}개가 맞습니다. 하나만 가리키도록 더 길게 넣으세요:\n${hits.join('\n')}`);
    await fs.writeFile(this.file(scope, root), old.split('\n').filter((l) => l !== hits[0]).join('\n'), 'utf8');
    return hits[0].slice(2);
  }

  /** 시스템 프롬프트에 넣을 글. 사용자가 화면에서 자유롭게 고쳤을 수 있으므로 줄 전체를 쓰고, 길면 최근 것(아래쪽)을 남긴다 */
  async prompt(root, maxChars = 6000) {
    const out = [];
    let count = 0;
    for (const [scope, title] of [['user', '사용자에 관한 기억'], ['folder', '이 폴더에 관한 기억']]) {
      if (scope === 'folder' && !root) continue;
      let lines = (await this.read(scope, root)).split('\n').filter((l) => l.trim() && !/^<!--.*-->$/.test(l.trim()) && l.trim() !== HEAD.trim());
      count += linesOf(lines.join('\n')).length;
      const budget = Math.floor(maxChars / (root ? 2 : 1));
      let cut = false;
      while (lines.join('\n').length > budget && lines.length) {
        lines = lines.slice(1);
        cut = true;
      }
      if (lines.length) out.push(`[${title}]${cut ? ' (오래된 것은 생략)' : ''}\n${lines.join('\n')}`);
    }
    return { text: out.join('\n\n'), count };
  }
}
