// 스킬: SKILL.md 로 작업 방법을 묶어 둔 폴더. 형식은 Agent Skills(Claude Code 의 스킬)와 같다.
//
//   스킬폴더/
//     SKILL.md        --- 로 둘러싼 머리말(name, description 등)과 본문
//     그 밖의 파일     본문이 가리키는 참고 문서, 스크립트, 서식
//
// 시스템 프롬프트에는 이름과 설명만 넣고, 모델이 use_skill 로 부를 때 본문을 준다(필요할 때만 읽어 문맥을 아낀다).
// 사용자는 "/이름 할 일" 로 직접 부른다.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError, isSecret } from './tools.js';

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_MAX = 256 * 1024;
const FILE_MAX = 512 * 1024;
const TEXT_EXT = /\.(md|markdown|txt|json|ya?ml|toml|csv|tsv|xml|html?|css|js|mjs|cjs|ts|py|ps1|sh|bat|cmd|sql|ini|cfg)$/i;

/** 머리말의 YAML 에서 우리가 쓰는 모양(키: 값, 따옴표, >·| 여러 줄)만 읽는다 */
export function parseSkill(text) {
  const src = text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) return { meta: {}, body: src.trim() };
  const meta = {};
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let [, key, value] = kv;
    if (/^[>|][+-]?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      value = value[0] === '>' ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    meta[key] = value === 'true' ? true : value === 'false' ? false : value;
  }
  return { meta, body: m[2].trim() };
}

/** dirs: [{ dir, source }] 앞의 것이 우선한다. 이름이 같으면 앞의 것만 쓴다 */
export async function scanSkills(dirs, { off = [] } = {}) {
  const out = [];
  const seen = new Set();
  for (const { dir, source } of dirs) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const folder = path.join(dir, e.name);
      const file = path.join(folder, 'SKILL.md');
      let text;
      try {
        const st = await fs.stat(file);
        if (st.size > SKILL_MAX) continue;
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const { meta } = parseSkill(text);
      const name = String(meta.name || e.name).trim().toLowerCase();
      const problem = !NAME.test(name) ? '이름은 영문 소문자, 숫자, -로 64자까지입니다' : !String(meta.description || '').trim() ? 'description이 없습니다' : '';
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        description: String(meta.description || '').replace(/\s+/g, ' ').trim().slice(0, 1024),
        dir: folder,
        source,
        problem,
        enabled: !off.includes(name) && !problem,
        // Claude Code 와 같은 이름의 머리말: 모델이 스스로 부르지 않게, 또는 / 목록에 보이지 않게 한다
        model: meta['disable-model-invocation'] !== true,
        user: meta['user-invocable'] !== false,
      });
    }
  }
  return out;
}

/** 시스템 프롬프트에 넣을 스킬 목록. 길면 뒤의 것을 줄인다 */
export function skillList(skills, maxChars = 4000) {
  const lines = [];
  let n = 0;
  for (const s of skills.filter((x) => x.enabled && x.model)) {
    const line = `- ${s.name}: ${s.description}`;
    if (n + line.length > maxChars) {
      lines.push(`- (스킬 ${skills.length - lines.length}개를 더 넣지 못했습니다)`);
      break;
    }
    lines.push(line);
    n += line.length + 1;
  }
  return lines.join('\n');
}

async function filesIn(dir, depth = 0, base = dir, out = []) {
  if (depth > 3 || out.length >= 60) return out;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await filesIn(p, depth + 1, base, out);
    else if (e.isFile() && e.name !== 'SKILL.md') out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** 스킬 본문. 사용자가 /이름 으로 불렀으면 args 를 $ARGUMENTS 에 넣는다 */
export async function skillBody(skill, args = null) {
  const { body } = parseSkill(await fs.readFile(path.join(skill.dir, 'SKILL.md'), 'utf8'));
  let text = body.replaceAll('${CLAUDE_SKILL_DIR}', skill.dir).replaceAll('${SKILL_DIR}', skill.dir);
  if (args !== null) {
    if (text.includes('$ARGUMENTS')) text = text.replaceAll('$ARGUMENTS', args);
    else if (args) text += `\n\nARGUMENTS: ${args}`;
  }
  const files = await filesIn(skill.dir);
  const tail = files.length ? `\n\n[이 스킬의 다른 파일(use_skill 의 file 로 읽는다): ${files.join(', ')}]` : '';
  return `스킬 폴더: ${skill.dir}\n\n${text}${tail}`;
}

/** 스킬 폴더 안의 텍스트 파일 하나를 읽는다 */
export async function skillFile(skill, rel, maxChars = 12_000) {
  const realDir = await fs.realpath(skill.dir);
  const abs = path.resolve(realDir, String(rel));
  const real = await fs.realpath(abs).catch(() => null);
  const r = real && path.relative(realDir, real);
  if (!real || r.startsWith('..') || path.isAbsolute(r)) throw new ToolError(`스킬 폴더에 "${rel}" 파일이 없습니다.`);
  if (isSecret(r) || !TEXT_EXT.test(real)) throw new ToolError('스킬 폴더의 텍스트 파일만 읽을 수 있습니다.');
  const st = await fs.stat(real);
  if (!st.isFile() || st.size > FILE_MAX) throw new ToolError('파일이 아니거나 너무 큽니다.');
  const text = await fs.readFile(real, 'utf8');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[길어서 뒷부분을 생략했습니다.]` : text;
}

/** "/이름 할 일" → { name, args } */
export function slashOf(text) {
  const m = /^\/([a-z0-9][a-z0-9-]{0,63})(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
  return m ? { name: m[1], args: (m[2] || '').trim() } : null;
}

// ---------- 하위 에이전트 종류 ----------
// Claude Code 의 .claude/agents/*.md 와 같은 모양: 머리말(name, description, tools)과 역할을 적은 본문.
// tools 는 쉼표로 나눈 도구 이름이다. 픽셀의 이름(read_document)과 Claude Code 의 이름(Read)을 모두 받는다.
// model 은 아직 읽지 않는다. 하위 에이전트는 지금 대화와 같은 모델을 쓴다.

/** dirs: [{ dir, source }] 앞의 것이 우선한다 */
export async function scanAgents(dirs) {
  const out = [];
  const seen = new Set(['general']);
  for (const { dir, source } of dirs) {
    let names;
    try {
      names = (await fs.readdir(dir)).filter((n) => n.toLowerCase().endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      let text;
      try {
        const file = path.join(dir, n);
        if ((await fs.stat(file)).size > SKILL_MAX) continue;
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const { meta, body } = parseSkill(text);
      const name = String(meta.name || n.slice(0, -3)).trim().toLowerCase();
      if (!NAME.test(name) || seen.has(name) || !body) continue;
      seen.add(name);
      const tools = typeof meta.tools === 'string' && meta.tools.trim() ? meta.tools.split(/[,\s]+/).filter(Boolean) : null;
      // model: 등록한 LLM 연결의 표시 이름이나 모델명. inherit 이나 빈 값이면 맡긴 쪽과 같은 모델
      const model = typeof meta.model === 'string' && meta.model.trim() && meta.model.trim().toLowerCase() !== 'inherit' ? meta.model.trim() : null;
      out.push({ name, description: String(meta.description || '').replace(/\s+/g, ' ').trim().slice(0, 1024), tools, model, prompt: body, source, file: path.join(dir, n) });
    }
  }
  return out;
}

/** 창에서 고를 수 있는 도구 묶음. tools 머리말에는 names 를 쉼표로 이어 적는다 */
export const AGENT_TOOL_GROUPS = [
  { key: 'read', label: '파일 보기·읽기', names: ['list_files', 'find_files', 'search_text', 'read_document'] },
  { key: 'write', label: '파일 만들기·고치기', names: ['write_file', 'edit_file'] },
  { key: 'command', label: '명령 실행', names: ['run_command'] },
  { key: 'web', label: '웹 페이지 가져오기', names: ['web_fetch'] },
  { key: 'browser', label: '브라우저 조작', names: ['browser_open', 'browser_read', 'browser_click', 'browser_type', 'browser_back'] },
  { key: 'skill', label: '스킬 쓰기', names: ['use_skill'] },
];

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** 에이전트 정의를 확인하고 .md 파일 내용으로 만든다. tools 가 null 이면 맡긴 대화와 같은 도구를 쓴다 */
export function agentText({ name, description, tools = null, model = '', prompt }) {
  const n = oneLine(name).toLowerCase();
  if (!NAME.test(n)) throw new Error('이름은 영문 소문자, 숫자, 하이픈(-)으로 64자까지 씁니다. 예: contract-checker');
  if (n === 'general') throw new Error('general 은 기본 하위 에이전트의 이름이라 쓸 수 없습니다.');
  const desc = oneLine(description).replace(/^[>|"'\s]+/, '').slice(0, 1024);
  if (!desc) throw new Error('언제 이 에이전트에게 맡길지 설명을 적어 주세요.');
  const body = String(prompt ?? '').replace(/\r\n/g, '\n').trim();
  if (!body) throw new Error('에이전트의 역할을 적어 주세요.');
  if (body.length > 20_000) throw new Error('역할은 20,000자까지 적습니다.');
  const list = tools === null ? null : [...new Set((Array.isArray(tools) ? tools : String(tools).split(/[,\s]+/)).map((t) => String(t).trim()).filter((t) => /^[\w.:-]{1,100}$/.test(t)))];
  if (list && !list.length) throw new Error('쓸 도구를 하나 이상 고르거나, "맡긴 대화와 같은 도구"를 고르세요.');
  const m = oneLine(model);
  const head = [`name: ${n}`, `description: ${desc}`];
  if (list) head.push(`tools: ${list.join(', ')}`);
  if (m && m.toLowerCase() !== 'inherit') head.push(`model: ${m.replace(/^[>|"'\s]+/, '')}`);
  return { name: n, text: `---\n${head.join('\n')}\n---\n\n${body}\n` };
}

/** dir 에 <이름>.md 로 저장한다. oldFile 은 고치는 에이전트의 원래 파일(이름을 바꾸면 지운다). 다른 에이전트의 파일은 덮어쓰지 않는다 */
export async function saveAgent(dir, def, oldFile = '') {
  const { name, text } = agentText(def);
  const file = path.join(dir, `${name}.md`);
  const old = oldFile && path.dirname(path.resolve(oldFile)) === path.resolve(dir) ? path.resolve(oldFile) : '';
  await fs.mkdir(dir, { recursive: true });
  if (path.resolve(file) !== old && (await fs.stat(file).catch(() => null))) throw new Error(`"${name}" 에이전트가 이미 있습니다. 다른 이름을 쓰세요.`);
  await fs.writeFile(file, text, 'utf8');
  if (old && old !== path.resolve(file)) await fs.rm(old, { force: true });
  return file;
}

/** dir 에 있는 에이전트를 이름으로 찾아 지운다 */
export async function removeAgent(dir, name) {
  const found = (await scanAgents([{ dir, source: '앱' }])).find((a) => a.name === name);
  if (!found) throw new Error('에이전트를 찾을 수 없습니다.');
  await fs.rm(found.file, { force: true });
}
