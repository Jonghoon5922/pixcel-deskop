// 내장 도구. 모두 읽기 전용이고, 사용자가 지정한 폴더(root) 안에서만 동작한다.
import fs from 'node:fs/promises';
import path from 'node:path';
import { extract, DocumentError, OFFICE } from './documents.js';

export class ToolError extends Error {}

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '$recycle.bin', 'system volume information']);
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.secrets', '.azure', '.kube']);
const SECRET_FILE = /^\.env($|\.)|\.(pem|key|pfx|p12|ppk|jks|keystore|kdbx)$|^id_(rsa|dsa|ecdsa|ed25519)|^\.(npmrc|pypirc|netrc|git-credentials)$|^credentials($|\.)/i;
const SECRET_WORD = /(^|[^a-z])(secrets?|credentials?|passwords?|recovery[-_ ]?codes?|api[-_ ]?keys?)([^a-z]|$)/i;
const PLAIN = new Set(['', '.txt', '.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.bak']);

/** 인증 정보로 보이는 파일인지 (root 기준 상대 경로로 판단한다) */
export function isSecret(rel) {
  const parts = rel.split(/[\\/]/);
  const name = parts.pop();
  return (
    parts.some((p) => SECRET_DIRS.has(p.toLowerCase())) ||
    SECRET_FILE.test(name) ||
    (SECRET_WORD.test(name) && PLAIN.has(path.extname(name).toLowerCase()))
  );
}

const isOffice = (f) => OFFICE.has(path.extname(f).toLowerCase());
const slash = (p) => p.split(path.sep).join('/');
const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** 심볼릭 링크까지 푼 실제 경로로 폴더 안인지 확인한다 */
async function resolveIn(root, input) {
  let realRoot;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    throw new ToolError('열어 둔 폴더를 찾을 수 없습니다. 폴더가 옮겨졌거나 삭제되었을 수 있습니다.');
  }
  const abs = path.resolve(realRoot, String(input || '.'));
  if (!inside(realRoot, abs)) throw new ToolError('지정된 폴더 밖의 경로에는 접근할 수 없습니다.');
  // 콜론은 NTFS 대체 스트림(파일명:스트림)으로 이름 검사를 피하는 데 쓰일 수 있다
  if (path.relative(realRoot, abs).includes(':')) throw new ToolError('경로에 콜론을 쓸 수 없습니다.');
  let real;
  try {
    real = await fs.realpath(abs);
  } catch {
    throw new ToolError(`"${input}" 경로를 찾을 수 없습니다. list_files 나 find_files 로 정확한 경로를 먼저 확인하세요.`);
  }
  if (!inside(realRoot, real)) throw new ToolError('지정된 폴더 밖으로 연결된 경로에는 접근할 수 없습니다.');
  return { real, rel: slash(path.relative(realRoot, real)), realRoot };
}

/** 하위 파일을 훑는다. 링크는 따라가지 않는다 */
async function* walk(dir, signal) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const dirs = [];
  for (const e of entries) {
    signal?.throwIfAborted();
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name.toLowerCase())) dirs.push(p);
    } else if (e.isFile()) yield p;
  }
  for (const d of dirs) yield* walk(d, signal);
}

const size = (n) => (n < 1024 ? `${n}B` : n < 1048576 ? `${Math.round(n / 1024)}KB` : `${(n / 1048576).toFixed(1)}MB`);
const day = (ms) => new Date(ms).toLocaleDateString('sv');
const MAX_WALK = 20_000;
const MAX_HITS = 40;

const str = (description) => ({ type: 'string', description });
const def = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const TOOLS = {
  list_files: {
    def: def('list_files', '폴더 바로 아래에 있는 파일과 하위 폴더의 목록을 본다. 파일의 크기와 수정일을 함께 알려 준다.', {
      path: str('폴더의 상대 경로. 생략하면 열린 폴더의 맨 위'),
    }),
    async run({ path: p }, { root }) {
      const { real, rel } = await resolveIn(root, p);
      let entries;
      try {
        entries = await fs.readdir(real, { withFileTypes: true });
      } catch {
        throw new ToolError('폴더가 아니거나 열 수 없습니다. 파일의 내용은 read_document 로 읽으세요.');
      }
      entries.sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name, 'ko'));
      const lines = [];
      for (const e of entries.slice(0, 200)) {
        const name = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) lines.push(`[폴더] ${name}/`);
        else if (e.isFile()) {
          const st = await fs.stat(path.join(real, e.name)).catch(() => null);
          lines.push(st ? `${name} (${size(st.size)}, 수정 ${day(st.mtimeMs)})` : name);
        }
      }
      if (entries.length > 200) lines.push(`… ${entries.length - 200}개를 더 표시하지 않았습니다. find_files 로 좁혀 찾으세요.`);
      return { text: lines.join('\n') || '빈 폴더입니다.', summary: `${entries.length}개` };
    },
  },

  find_files: {
    def: def('find_files', '파일 이름으로 하위 폴더까지 찾는다. 최근에 수정한 파일부터 수정일과 함께 알려 준다. 파일의 내용은 찾지 않는다.', {
      name: str('파일 이름에 들어 있는 글자. 예: 출장비, .xlsx'),
    }, ['name']),
    async run({ name }, { root, signal }) {
      const words = name.toLowerCase().normalize('NFC').replace(/\*/g, ' ').split(/\s+/).filter(Boolean);
      if (!words.length) throw new ToolError('찾을 이름을 넣어 주세요.');
      const { realRoot } = await resolveIn(root, '');
      const hits = [];
      let seen = 0;
      for await (const f of walk(realRoot, signal)) {
        if (++seen > MAX_WALK || hits.length >= 1000) break;
        const base = path.basename(f).toLowerCase().normalize('NFC');
        if (words.every((w) => base.includes(w))) {
          const st = await fs.stat(f).catch(() => null);
          hits.push({ ms: st?.mtimeMs || 0, rel: slash(path.relative(realRoot, f)) });
        }
      }
      hits.sort((a, b) => b.ms - a.ms);
      const many = hits.length > 100;
      const note = seen > MAX_WALK ? `\n(파일이 많아 ${MAX_WALK}개까지만 확인했습니다.)` : many ? '\n(최근에 수정한 100개만 표시했습니다.)' : '';
      return {
        text: (hits.slice(0, 100).map((h) => `${h.rel} (수정 ${day(h.ms)})`).join('\n') || '이름이 일치하는 파일이 없습니다. search_text 로 내용에서 찾아보세요.') + note,
        summary: many ? '100개 이상' : `${hits.length}개`,
      };
    },
  },

  search_text: {
    def: def('search_text', '문서의 내용에서 단어를 찾는다. 텍스트, PDF, Word(docx), Excel(xlsx)을 지원한다. 문장보다 핵심 단어 한두 개로 찾는 것이 좋다.', {
      query: str('찾을 단어. 띄어 쓰면 모두 들어 있는 줄을 찾는다'),
      path: str('찾을 폴더의 상대 경로. 생략하면 전체'),
    }, ['query']),
    async run({ query, path: p }, { root, signal }) {
      const words = query.toLowerCase().normalize('NFC').split(/\s+/).filter(Boolean);
      if (!words.length) throw new ToolError('찾을 단어를 넣어 주세요.');
      const { real, realRoot } = await resolveIn(root, p);
      if (!(await fs.stat(real)).isDirectory()) throw new ToolError('path 에는 폴더를 넣으세요. 파일 하나의 내용은 read_document 로 읽습니다.');
      const full = [];
      const partial = [];
      const skipped = [];
      let seen = 0;
      let cut = false;
      const until = Date.now() + 60_000;
      for await (const f of walk(real, signal)) {
        if (++seen > MAX_WALK || full.length >= MAX_HITS || Date.now() > until) {
          cut = true;
          break;
        }
        const rel = slash(path.relative(realRoot, f));
        if (isSecret(rel)) continue;
        let segments;
        try {
          if (!isOffice(f) && (await fs.stat(f)).size > 3 * 1048576) {
            skipped.push(`${rel} (3MB를 넘는 텍스트)`);
            continue;
          }
          segments = await extract(f);
        } catch (e) {
          if (isOffice(f)) skipped.push(`${rel} (${e instanceof DocumentError ? e.message : '열 수 없음'})`);
          continue;
        }
        let inFile = 0;
        for (const s of segments) {
          const lines = s.text.split('\n');
          for (let i = 0; i < lines.length && inFile < 5; i++) {
            const low = lines[i].toLowerCase().normalize('NFC');
            const found = words.filter((w) => low.includes(w));
            const all = found.length === words.length;
            if (!found.length || (!all && partial.length >= MAX_HITS)) continue;
            const at = low.indexOf(found[0]);
            const shown = lines[i].slice(Math.max(0, at - 80), at + 160).trim();
            (all ? full : partial).push(`${rel} · ${s.loc || `${i + 1}행`}: ${shown}`);
            if (all) inFile++;
          }
        }
      }
      const hits = full.length ? full : partial.slice(0, 20);
      let text = hits.join('\n') || '일치하는 내용이 없습니다. 다른 단어로 찾아보세요.';
      if (!full.length && hits.length) text = `모든 단어가 함께 있는 줄은 없어, 일부만 일치하는 줄입니다.\n${text}`;
      if (cut) text += '\n(결과나 파일이 많아 일부만 확인했습니다. path 로 범위를 좁히세요.)';
      if (skipped.length) text += `\n읽지 못한 파일 ${skipped.length}개: ${skipped.slice(0, 5).join(', ')}`;
      return { text, summary: hits.length ? `${hits.length}곳` : '없음' };
    },
  },

  read_document: {
    def: def('read_document', '파일의 내용을 읽는다. 텍스트, PDF, Word(docx), Excel(xlsx)을 지원한다. 길면 나누어 주므로, 안내된 offset 으로 이어서 읽는다.', {
      path: str('파일의 상대 경로'),
      offset: { type: 'integer', description: '읽기 시작할 글자 위치. 처음에는 생략한다' },
    }, ['path']),
    async run({ path: p, offset = 0 }, { root, maxChars = 12_000 }) {
      const { real, rel } = await resolveIn(root, p);
      if (isSecret(rel)) throw new ToolError('인증 정보가 들어 있을 수 있는 파일이라 읽지 않습니다.');
      if (/\.(doc|xls|ppt|pptx|hwp|hwpx)$/i.test(rel)) throw new ToolError('아직 지원하지 않는 형식입니다. PDF, docx, xlsx 로 저장한 파일이 필요합니다.');
      const segments = await extract(real);
      const all = segments.map((s) => (s.loc ? `[${s.loc}]\n${s.text}` : s.text)).join('\n\n');
      const from = Math.max(0, offset);
      if (from >= all.length) throw new ToolError(`문서의 끝을 넘었습니다. 전체 길이는 ${all.length}자입니다.`);
      const end = Math.min(all.length, from + maxChars);
      const whole = from === 0 && end === all.length;
      const ko = (n) => n.toLocaleString('ko');
      return {
        text:
          `파일: ${rel} (전체 ${all.length}자 중 ${from}~${end}자)\n\n${all.slice(from, end)}` +
          (end < all.length ? `\n\n[이어서 읽으려면 offset=${end}]` : ''),
        summary: whole ? `${ko(all.length)}자` : `${ko(from)}~${ko(end)}자 / 전체 ${ko(all.length)}자`,
      };
    },
  },
};

export const toolDefs = Object.values(TOOLS).map((t) => t.def);

/** 모델이 보낸 입력을 확인한다. 작은 모델이 자주 틀리므로 무엇을 고칠지 알려 준다 */
export function parseCall(name, json) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) throw new ToolError(`"${name}" 도구는 없습니다. 쓸 수 있는 도구: ${Object.keys(TOOLS).join(', ')}`);
  let args;
  try {
    args = JSON.parse(json || '{}');
  } catch {
    throw new ToolError('입력값이 올바른 JSON이 아닙니다.');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('입력값은 JSON 객체여야 합니다.');
  const { properties, required } = tool.def.function.parameters;
  const out = {};
  for (const [k, spec] of Object.entries(properties)) {
    let v = args[k];
    if (v === undefined || v === null || v === '') {
      if (required.includes(k)) throw new ToolError(`필수 입력값 "${k}"이(가) 없습니다.`);
      continue;
    }
    if (spec.type === 'integer') {
      v = Number(v);
      if (!Number.isInteger(v)) throw new ToolError(`"${k}"은(는) 정수여야 합니다.`);
    } else if (typeof v !== 'string') throw new ToolError(`"${k}"은(는) 문자열이어야 합니다.`);
    out[k] = v;
  }
  return out;
}

export async function runTool(name, args, ctx) {
  try {
    return await TOOLS[name].run(args, ctx);
  } catch (e) {
    if (e instanceof ToolError || e instanceof DocumentError || e.name === 'AbortError') throw e;
    throw new ToolError(`파일을 처리하지 못했습니다 (${e.code || e.message}).`);
  }
}
