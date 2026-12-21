// 파일에서 텍스트를 뽑는다. 결과는 [{ loc, text }] 이고 loc 는 "3쪽"·"시트 매출" 같은 위치다(없으면 빈 문자열).
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';

const MAX_FILE = 50 * 1024 * 1024;
const MAX_UNZIPPED = 150 * 1024 * 1024;
export const OFFICE = new Set(['.pdf', '.docx', '.xlsx']);

export class DocumentError extends Error {}

export function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  if (buf.subarray(0, 8192).includes(0)) throw new DocumentError('텍스트가 아닌 파일이라 읽을 수 없습니다.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('euc-kr').decode(buf); // 한국어 윈도의 옛 텍스트 파일(CP949)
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
    return (name) => (files[name] ? dec.decode(files[name]) : '');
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
