// 대화에 붙인 파일과 이미지. 데스크탑과 CLI가 함께 쓴다.
// 붙인 파일은 사용자 데이터 폴더의 attachments/<ID>/ 로 복사해 둔다. 원본을 옮기거나 지워도 대화를 다시 보낼 수 있게 하기 위해서다.
// 문서는 붙일 때 글을 뽑아 옆에 <이름>.pixel.txt 로 둔다. 메시지의 _attachments 에는 기록만 넣고, 모델에 보낼 때 읽어 붙인다.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { extract } from './documents.js';

export const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_FILE = 50 * 1024 * 1024;
const MAX_TEXT = 5_000_000; // 뽑아 둘 글의 최대 길이(자)
const MAX_COST = 200_000; // 문서 하나를 어림잡는 토큰 수의 한도. 보낼 때는 문맥에 맞게 자른다
export const IMAGE_COST = 800; // 이미지 한 장을 어림잡는 토큰 수
export const MAX_FILES = 10;

export class AttachError extends Error {}

/** 파일 이름에서 경로와 Windows 가 받지 않는 글자를 뺀다 */
function safeName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return base.slice(0, 120) || '첨부';
}

/** 이미지인지 파일 첫 바이트로 확인한다. 확장자만 바꾼 파일을 이미지로 보내지 않기 위해서다 */
function imageMime(buf) {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * 파일(file 경로) 또는 내용(data, name)을 첨부 폴더로 복사하고 기록을 돌려준다.
 * 기록: { id, name, kind: 'image' | 'file', mime?, path, textPath?, size, chars? }
 */
export async function addAttachment(dir, { file, data, name }) {
  name = safeName(name || file);
  let buf;
  if (file) {
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      throw new AttachError(`${name}: 파일을 찾을 수 없습니다.`);
    }
    if (!st.isFile()) throw new AttachError(`${name}: 폴더는 붙일 수 없습니다. 파일을 골라 주세요.`);
    if (st.size > MAX_FILE) throw new AttachError(`${name}: 50MB가 넘는 파일은 붙일 수 없습니다.`);
    buf = await fsp.readFile(file);
  } else {
    buf = Buffer.from(data || []);
    if (buf.length > MAX_FILE) throw new AttachError(`${name}: 50MB가 넘는 파일은 붙일 수 없습니다.`);
  }
  if (!buf.length) throw new AttachError(`${name}: 빈 파일입니다.`);
  const id = randomUUID().slice(0, 12);
  const folder = path.join(dir, id);
  const dest = path.join(folder, name);
  await fsp.mkdir(folder, { recursive: true });
  try {
    await fsp.writeFile(dest, buf);
    const ext = path.extname(name).toLowerCase();
    const mime = imageMime(buf);
    if (mime) {
      if (buf.length > MAX_IMAGE) throw new AttachError(`${name}: 10MB가 넘는 이미지는 붙일 수 없습니다.`);
      return { id, name, kind: 'image', mime, path: dest, size: buf.length };
    }
    if (IMAGE_TYPES[ext]) throw new AttachError(`${name}: 이미지 파일이 손상되었거나 형식이 맞지 않습니다.`);
    let segments;
    try {
      segments = await extract(dest);
    } catch (e) {
      throw new AttachError(`${name}: ${e.message}`);
    }
    let text = segments.map((s) => (s.loc ? `[${s.loc}]\n${s.text}` : s.text)).join('\n\n').trim();
    const chars = text.length;
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n[파일이 길어 뒷부분을 생략했습니다.]`;
    const textPath = `${dest}.pixel.txt`;
    await fsp.writeFile(textPath, text, 'utf8');
    return { id, name, kind: 'file', path: dest, textPath, size: buf.length, chars };
  } catch (e) {
    await fsp.rm(folder, { recursive: true, force: true }).catch(() => {});
    throw e instanceof AttachError ? e : new AttachError(`${name}: 붙이지 못했습니다. ${e.message}`);
  }
}

/** 첨부 폴더 안의 기록인지 확인한다. 화면이나 대화 파일이 준 경로를 그대로 읽지 않기 위해서다 */
export function inside(dir, p) {
  const rel = path.relative(path.resolve(dir), path.resolve(String(p || '')));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 첨부를 지운다(대화를 지울 때, 보내기 전에 뺄 때) */
export async function removeAttachment(dir, a) {
  if (!a?.path || !inside(dir, a.path)) return;
  await fsp.rm(path.dirname(a.path), { recursive: true, force: true }).catch(() => {});
}

/** 첨부를 어림잡은 토큰 수 */
export function attachmentCost(list = []) {
  return list.reduce((n, a) => n + (a.kind === 'image' ? IMAGE_COST : Math.min(a.chars || 0, MAX_COST)), 0);
}

/** 모델이 붙인 파일을 가리키는 이름. 같은 이름이 여럿이면 ID 를 쓴다 */
export const attachmentRef = (a, all) => (all.filter((x) => x.name === a.name).length > 1 ? a.id : a.name);

/** 모델이 적은 이름이나 ID 로 붙인 파일을 찾는다. 이름이 같으면 나중에 붙인 것을 쓴다 */
export function findAttachment(all, ref) {
  const same = (x) => String(x).normalize('NFC').trim();
  return all.findLast((a) => a.id === same(ref) || same(a.name) === same(ref)) || null;
}

/** 붙인 문서에서 뽑아 둔 글 */
export const attachmentText = (a) => fs.readFileSync(a.textPath, 'utf8');

const readText = (a) => {
  try {
    return attachmentText(a);
  } catch {
    return '[첨부 파일을 찾을 수 없습니다. 지워졌을 수 있습니다.]';
  }
};

/**
 * 모델에 보낼 질문 내용. 문서는 <attachment> 로 글에 붙이고, 이미지는 OpenAI 형식의 image_url 조각으로 붙인다.
 * images 가 false 면 이미지 대신 이름만 적는다(오래된 질문의 이미지로 문맥을 채우지 않게). maxChars 는 문서 글 전체의 한도다.
 * refOf 를 주면 잘린 문서의 나머지를 read_attachment 로 읽는 법을 적는다.
 */
export function withAttachments(text, list = [], { images = true, maxChars = 50_000, refOf = null } = {}) {
  const files = list.filter((a) => a.kind === 'file');
  const pics = list.filter((a) => a.kind === 'image');
  let out = text || '';
  const each = Math.max(500, Math.floor(maxChars / Math.max(1, files.length)));
  for (const f of files) {
    let body = readText(f);
    if (body.length > each) {
      const more = refOf ? `. 이어서 읽으려면 read_attachment 를 name="${refOf(f)}", offset=${each} 로 부릅니다` : '';
      body = `${body.slice(0, each)}\n[문맥 길이 때문에 뒷부분을 생략했습니다. 전체 ${f.chars?.toLocaleString('ko') || body.length}자${more}]`;
    }
    out += `${out ? '\n\n' : ''}<attachment name="${f.name}">\n${body}\n</attachment>`;
  }
  if (!pics.length) return out;
  if (!images) return `${out}${pics.map((a) => `\n[첨부 이미지: ${a.name} (앞선 질문이라 이미지는 다시 보내지 않았습니다)]`).join('')}`;
  const parts = [{ type: 'text', text: out || '(이미지를 보냈습니다)' }];
  for (const a of pics) {
    try {
      parts.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${fs.readFileSync(a.path).toString('base64')}` } });
    } catch {
      parts[0].text += `\n[첨부 이미지 ${a.name}을(를) 찾을 수 없습니다.]`;
    }
  }
  return parts;
}

/** 크기를 읽기 쉽게 */
export function sizeText(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}
