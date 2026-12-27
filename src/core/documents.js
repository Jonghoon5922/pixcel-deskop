// 파일에서 텍스트를 뽑는다. 결과는 [{ loc, text }] 이고 loc 는 "3쪽"·"시트 매출" 같은 위치다(없으면 빈 문자열).
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateSync, unzipSync } from 'fflate';
import { decodeCp949 } from './encoding.js';

const MAX_FILE = 50 * 1024 * 1024;
const MAX_UNZIPPED = 150 * 1024 * 1024;
export const OFFICE = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.hwpx', '.hwp']);

export class DocumentError extends Error {}

export function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  if (buf.subarray(0, 8192).includes(0)) throw new DocumentError('텍스트가 아닌 파일이라 읽을 수 없습니다.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return decodeCp949(buf); // 한국어 윈도의 옛 텍스트 파일(CP949)
  }
}

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescapeXml = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] !== '#') return ENT[e] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });
const attr = (tag, name) => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1]) : '';
};

function unzip(buf, want) {
  let total = 0;
  try {
    const files = unzipSync(buf, {
      filter: (f) => {
        if (!want(f.name)) return false;
        total += f.originalSize;
        if (total > MAX_UNZIPPED) throw new DocumentError('압축을 푼 크기가 너무 커서 읽지 않았습니다.');
        return true;
      },
    });
    const dec = new TextDecoder();
    const get = (name) => (files[name] ? dec.decode(files[name]) : '');
    get.names = Object.keys(files);
    return get;
  } catch (e) {
    if (e instanceof DocumentError) throw e;
    throw new DocumentError('파일이 손상되었거나 암호로 보호되어 있어 읽을 수 없습니다.');
  }
}

function readDocx(buf) {
  const xml = unzip(buf, (n) => n === 'word/document.xml')('word/document.xml');
  if (!xml) throw new DocumentError('문서 본문을 찾을 수 없습니다.');
  let out = '';
  let cell = 0;
  const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<(\/?)w:(tc|tr|p|tab|br|cr)(?=[\s>/])[^>]*?(\/?)>/g;
  for (const [, text, close, tag, self] of xml.matchAll(re)) {
    if (text !== undefined) out += unescapeXml(text);
    else if (tag === 'tab') out += '\t';
    else if (tag === 'br' || tag === 'cr') out += '\n';
    else if (tag === 'tc') {
      cell += close ? -1 : 1;
      if (close) out += ' | ';
    } else if (tag === 'tr') {
      if (close) out += '\n';
    } else if (close || self) out += cell > 0 ? ' ' : '\n';
  }
  return [{ loc: '', text: out.replace(/ +\| *\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() }];
}

function excelDate(serial, base1904) {
  const d = new Date(Math.round((serial - (base1904 ? 24107 : 25569)) * 86400) * 1000);
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  if (serial < 1) return iso.slice(11, 16);
  return serial % 1 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

function readXlsx(buf) {
  const get = unzip(buf, (n) => /^xl\/(workbook\.xml|sharedStrings\.xml|styles\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(n));
  const book = get('xl/workbook.xml');
  if (!book) throw new DocumentError('통합 문서의 내용을 찾을 수 없습니다.');

  // rPh 는 일본어 윗주라서 뺀다
  const textOf = (x) => [...x.replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => unescapeXml(m[1])).join('');
  const shared = [...get('xl/sharedStrings.xml').matchAll(/<si\s*\/>|<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1] || ''));

  // 날짜는 일련번호로 저장되므로 셀 서식을 보고 바꾼다
  const styles = get('xl/styles.xml');
  const custom = new Map([...styles.matchAll(/<numFmt\s([^>]*)>/g)].map((m) => [Number(attr(m[1], 'numFmtId')), attr(m[1], 'formatCode')]));
  const isDate = (id) =>
    (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58) ||
    /[ymdh]/i.test((custom.get(id) || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  const cellXfs = /<cellXfs[\s\S]*?<\/cellXfs>/.exec(styles)?.[0] || '';
  const dateStyle = [...cellXfs.matchAll(/<xf\s([^>]*)>/g)].map((m) => isDate(Number(attr(m[1], 'numFmtId'))));
  const base1904 = /date1904="(1|true)"/.test(book);

  const rels = new Map([...get('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s([^>]*)>/g)].map((m) => [attr(m[1], 'Id'), attr(m[1], 'Target')]));
  const out = [];
  for (const m of book.matchAll(/<sheet\s([^>]*)>/g)) {
    const target = rels.get(attr(m[1], 'r:id')) || '';
    const xml = get(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    const lines = [];
    for (const row of xml.matchAll(/<row[\s>][\s\S]*?<\/row>/g)) {
      const cells = [];
      for (const c of row[0].matchAll(/<c((?:\s[^>]*?)?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const inner = c[2] || '';
        const type = attr(c[1], 't');
        const raw = unescapeXml(/<v(?:\s[^>]*)?>([^<]*)<\/v>/.exec(inner)?.[1] || '');
        let v = raw;
        if (type === 's') v = shared[Number(raw)] ?? '';
        else if (type === 'inlineStr') v = textOf(inner);
        else if (type === 'b') v = raw === '1' ? 'TRUE' : 'FALSE';
        else if ((!type || type === 'n') && raw && dateStyle[Number(attr(c[1], 's'))]) v = excelDate(Number(raw), base1904);
        // 빈 칸은 저장되지 않으므로 열 이름으로 제자리를 맞춘다
        const col = /^[A-Z]+/.exec(attr(c[1], 'r'))?.[0];
        const i = col ? [...col].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (i < 16384) cells[i] = v.replace(/\s*\n\s*/g, ' ');
      }
      const line = Array.from(cells, (v) => v ?? '').join(' | ');
      if (line.replace(/[\s|]/g, '')) lines.push(line);
    }
    out.push({ loc: `시트 ${attr(m[1], 'name')}`, text: lines.join('\n') });
  }
  return out;
}

// ---------- PowerPoint (pptx) ----------

/** DrawingML 글: 단락(a:p)마다 줄을 바꾼다. 슬라이드 번호 같은 필드(a:fld)는 뺀다 */
function drawingText(xml) {
  let out = '';
  for (const [, text, tag] of xml.replace(/<a:fld\b[\s\S]*?<\/a:fld>/g, '').matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|<(\/a:p|a:br|a:tab)\b[^>]*>/g)) {
    if (text !== undefined) out += unescapeXml(text);
    else out += tag === 'a:tab' ? '\t' : '\n';
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

const relsOf = (xml) => new Map([...xml.matchAll(/<Relationship\s([^>]*)>/g)].map((m) => [attr(m[1], 'Id'), { target: attr(m[1], 'Target'), type: attr(m[1], 'Type') }]));
const joinPath = (dir, target) => {
  const parts = (target.startsWith('/') ? target.slice(1) : `${dir}/${target}`).split('/');
  const out = [];
  for (const x of parts) x === '..' ? out.pop() : x && x !== '.' && out.push(x);
  return out.join('/');
};

function readPptx(buf) {
  const get = unzip(buf, (n) => /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels|notesSlides\/notesSlide\d+\.xml)$/.test(n));
  const pres = get('ppt/presentation.xml');
  if (!pres) throw new DocumentError('프레젠테이션의 내용을 찾을 수 없습니다.');
  const rels = relsOf(get('ppt/_rels/presentation.xml.rels'));
  // 슬라이드 순서는 presentation.xml 의 목록을 따른다(파일 이름의 번호와 다를 수 있다)
  const slides = [...pres.matchAll(/<p:sldId\s([^>]*)>/g)].map((m) => rels.get(attr(m[1], 'r:id'))?.target).filter(Boolean).map((t) => joinPath('ppt', t));
  return slides.map((file, i) => {
    const name = file.split('/').pop();
    const notesRel = [...relsOf(get(`ppt/slides/_rels/${name}.rels`)).values()].find((r) => r.type.endsWith('/notesSlide'));
    const notes = notesRel ? drawingText(get(joinPath('ppt/slides', notesRel.target))) : '';
    const text = drawingText(get(file));
    return { loc: `${i + 1}번 슬라이드`, text: notes ? `${text}\n\n(발표자 노트)\n${notes}` : text };
  });
}

// ---------- 한글 (hwpx: OWPML, zip 안의 XML) ----------

/** 한글 문서는 표·빈 단락 때문에 공백만 있는 줄이 많다 */
const tidy = (t) => t.replace(/^[ \t\u3000]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

function readHwpx(buf) {
  const get = unzip(buf, (n) => /^Contents\/(content\.hpf|section\d+\.xml)$/.test(n));
  // 구역 순서는 content.hpf 의 spine 을 따르고, 없으면 파일 번호 순서
  const hpf = get('Contents/content.hpf');
  const hrefs = new Map([...hpf.matchAll(/<(?:\w+:)?item\s([^>]*)>/g)].map((m) => [attr(m[1], 'id'), attr(m[1], 'href')]));
  let sections = [...hpf.matchAll(/<(?:\w+:)?itemref\s([^>]*)>/g)].map((m) => hrefs.get(attr(m[1], 'idref'))).filter((h) => /section\d+\.xml$/.test(h || '')).map((h) => joinPath('', h));
  if (!sections.length) sections = get.names.filter((n) => /^Contents\/section\d+\.xml$/.test(n)).sort((a, b) => Number(/\d+/.exec(a)) - Number(/\d+/.exec(b)));
  if (!sections.length) throw new DocumentError('한글 문서의 본문을 찾을 수 없습니다.');
  return sections.map((file, i) => {
    let out = '';
    let inText = false;
    // 글(hp:t) 안에는 탭·줄바꿈 같은 요소가 섞여 있다
    for (const [, open, close, tag, text] of get(file).matchAll(/(<hp:t(?:\s[^>]*)?(?<!\/)>)|(<\/hp:t>)|<(\/hp:p|hp:tab|hp:lineBreak)\b[^>]*>|([^<]+)/g)) {
      if (open) inText = true;
      else if (close) inText = false;
      else if (tag) out += tag === 'hp:tab' ? '\t' : '\n';
      else if (text && inText) out += unescapeXml(text);
    }
    return { loc: sections.length > 1 ? `${i + 1}구역` : '', text: tidy(out) };
  });
}

// ---------- 한글 (hwp 5.0: OLE 복합 문서 안의 압축된 레코드) ----------

/** OLE 복합 문서(CFB)에서 스트림을 꺼낸다. 경로는 ['BodyText', 'Section0'] 처럼 준다 */
function readCfb(buf) {
  if (buf.length < 512 || buf.readUInt32LE(0) !== 0xe011cfd0 || buf.readUInt32LE(4) !== 0xe11ab1a1) throw new DocumentError('한글 문서 형식이 아니거나 파일이 손상되었습니다.');
  const END = 0xfffffffa;
  const ss = 1 << buf.readUInt16LE(30);
  const ms = 1 << buf.readUInt16LE(32);
  const sectors = Math.floor(buf.length / ss) - 1;
  const sector = (i) => {
    if (i >= sectors) throw new DocumentError('파일이 손상되어 읽을 수 없습니다.');
    return buf.subarray((i + 1) * ss, (i + 2) * ss);
  };
  const difat = [];
  for (let k = 0; k < 109; k++) difat.push(buf.readUInt32LE(76 + 4 * k));
  for (let d = buf.readUInt32LE(68), n = 0; d < END && n < sectors; n++) {
    const s = sector(d);
    for (let k = 0; k < ss / 4 - 1; k++) difat.push(s.readUInt32LE(4 * k));
    d = s.readUInt32LE(ss - 4);
  }
  const fat = [];
  for (const f of difat.filter((x) => x < END)) {
    const s = sector(f);
    for (let k = 0; k < ss / 4; k++) fat.push(s.readUInt32LE(4 * k));
  }
  const chain = (start, table, limit) => {
    const out = [];
    for (let i = start; i < END; i = table[i]) {
      if (out.length > limit || i >= table.length) throw new DocumentError('파일이 손상되어 읽을 수 없습니다.');
      out.push(i);
    }
    return out;
  };
  const big = (start) => Buffer.concat(chain(start, fat, sectors).map(sector));
  const dir = big(buf.readUInt32LE(48));
  const entries = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const len = dir.readUInt16LE(o + 64);
    entries.push({ name: dir.subarray(o, o + Math.max(0, len - 2)).toString('utf16le'), type: dir[o + 66], left: dir.readUInt32LE(o + 68), right: dir.readUInt32LE(o + 72), child: dir.readUInt32LE(o + 76), start: dir.readUInt32LE(o + 116), size: dir.readUInt32LE(o + 120) });
  }
  const root = entries[0];
  if (!root) throw new DocumentError('파일이 손상되어 읽을 수 없습니다.');
  const cutoff = buf.readUInt32LE(56);
  let mini = null;
  const miniParts = () => {
    if (mini) return mini;
    const table = big(buf.readUInt32LE(60));
    const miniFat = Array.from({ length: table.length / 4 }, (_, k) => table.readUInt32LE(4 * k));
    mini = { fat: miniFat, data: root.start < END ? big(root.start) : Buffer.alloc(0) };
    return mini;
  };
  const kids = (idx) => {
    const out = [];
    const walk = (i, depth) => {
      if (i >= entries.length || depth > entries.length) return;
      const e = entries[i];
      walk(e.left, depth + 1);
      out.push(e);
      walk(e.right, depth + 1);
    };
    walk(entries[idx].child, 0);
    return out;
  };
  const find = (names) => {
    let idx = 0;
    for (const n of names) {
      const hit = kids(idx).find((e) => e.name.toLowerCase() === n.toLowerCase());
      if (!hit) return null;
      idx = entries.indexOf(hit);
    }
    return entries[idx];
  };
  const read = (e) => {
    if (e.size > MAX_UNZIPPED) throw new DocumentError('문서가 너무 커서 읽지 않았습니다.');
    if (e.size >= cutoff) return big(e.start).subarray(0, e.size);
    const m = miniParts();
    const parts = chain(e.start, m.fat, m.fat.length).map((i) => m.data.subarray(i * ms, (i + 1) * ms));
    return Buffer.concat(parts).subarray(0, e.size);
  };
  return {
    get: (names) => {
      const e = find(names);
      return e && e.type === 2 ? read(e) : null;
    },
    list: (names) => {
      const e = find(names);
      return e ? kids(entries.indexOf(e)).filter((x) => x.type === 2).map((x) => x.name) : [];
    },
  };
}

const HWPTAG_PARA_TEXT = 0x10 + 51;
// 글자 8개(16바이트)를 차지하는 조절 문자(인라인·확장). 9 는 탭이다
const WIDE_CONTROL = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);

function hwpParagraph(data) {
  let out = '';
  for (let i = 0; i + 1 < data.length; i += 2) {
    const c = data.readUInt16LE(i);
    if (c >= 32) out += String.fromCharCode(c);
    else if (WIDE_CONTROL.has(c)) {
      if (c === 9) out += '\t';
      i += 14;
    } else if (c === 10) out += '\n';
    else if (c === 24) out += '-';
    else if (c === 30 || c === 31) out += ' ';
  }
  return out;
}

function readHwp(buf) {
  const cfb = readCfb(buf);
  const header = cfb.get(['FileHeader']);
  if (!header || !header.subarray(0, 17).toString('latin1').startsWith('HWP Document File')) throw new DocumentError('한글 문서 형식이 아니거나 파일이 손상되었습니다.');
  const flags = header.readUInt32LE(36);
  if (flags & 2) throw new DocumentError('암호로 보호된 한글 문서라 읽을 수 없습니다.');
  if (flags & 4) throw new DocumentError('배포용 한글 문서라 내용을 읽을 수 없습니다. 한글에서 일반 문서나 hwpx·PDF로 저장한 파일이 필요합니다.');
  const names = cfb.list(['BodyText']).filter((n) => /^Section\d+$/.test(n)).sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
  if (!names.length) throw new DocumentError('한글 문서의 본문을 찾을 수 없습니다.');
  return names.map((name, k) => {
    let data = cfb.get(['BodyText', name]);
    if (flags & 1) {
      try {
        data = Buffer.from(inflateSync(data));
      } catch {
        throw new DocumentError('한글 문서의 본문을 풀 수 없습니다. 파일이 손상되었을 수 있습니다.');
      }
    }
    if (data.length > MAX_UNZIPPED) throw new DocumentError('압축을 푼 크기가 너무 커서 읽지 않았습니다.');
    const paras = [];
    for (let o = 0; o + 4 <= data.length; ) {
      const h = data.readUInt32LE(o);
      let size = h >>> 20;
      o += 4;
      if (size === 0xfff) {
        if (o + 4 > data.length) break;
        size = data.readUInt32LE(o);
        o += 4;
      }
      if ((h & 0x3ff) === HWPTAG_PARA_TEXT) paras.push(hwpParagraph(data.subarray(o, o + size)));
      o += size;
    }
    return { loc: names.length > 1 ? `${k + 1}구역` : '', text: tidy(paras.join('\n')) };
  });
}

// ---------- PDF ----------

async function readPdf(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0 });
  try {
    const doc = await task.promise;
    const out = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      out.push({ loc: `${i}쪽`, text: items.map((t) => (t.str ?? '') + (t.hasEOL ? '\n' : '')).join('').trim() });
      page.cleanup();
    }
    return out;
  } catch (e) {
    throw new DocumentError(e?.name === 'PasswordException' ? '암호로 보호된 PDF라 읽을 수 없습니다.' : 'PDF를 읽을 수 없습니다. 파일이 손상되었을 수 있습니다.');
  } finally {
    await task.destroy();
  }
}

const cache = new Map();

export async function extract(file) {
  const st = await fs.stat(file);
  if (!st.isFile()) throw new DocumentError('파일이 아닙니다.');
  if (st.size > MAX_FILE) throw new DocumentError('파일이 50MB를 넘어 읽지 않았습니다.');
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.segments;

  const buf = await fs.readFile(file);
  const ext = path.extname(file).toLowerCase();
  let segments;
  if (ext === '.pdf') segments = await readPdf(buf);
  else if (ext === '.docx') segments = readDocx(buf);
  else if (ext === '.xlsx') segments = readXlsx(buf);
  else if (ext === '.pptx') segments = readPptx(buf);
  else if (ext === '.hwpx') segments = readHwpx(buf);
  else if (ext === '.hwp') segments = readHwp(buf);
  else segments = [{ loc: '', text: decodeText(buf).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') }];

  if (!segments.some((s) => s.text.trim())) {
    throw new DocumentError(ext === '.pdf' ? '텍스트가 없는 PDF입니다. 스캔한 문서라면 내용을 읽을 수 없습니다.' : '파일에 텍스트가 없습니다.');
  }
  if (OFFICE.has(ext)) {
    cache.set(file, { key, segments });
    if (cache.size > 60) cache.delete(cache.keys().next().value);
  }
  return segments;
}
