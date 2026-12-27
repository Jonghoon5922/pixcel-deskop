// 텍스트 파일의 인코딩을 알아내고 같은 인코딩으로 다시 쓴다. 한국어 윈도의 옛 파일(CP949)을 UTF-8 로 바꿔 놓지 않기 위해서다.
// Node 는 CP949 로 쓰지 못하고, 읽을 때도 완성형 2,350자 밖의 한글(똠, 뷁 등)을 풀지 못한다. 그래서 표를 직접 만든다.

export class EncodingError extends Error {}

export const ENCODING_NAMES = { 'utf-8': 'UTF-8', 'utf-8-bom': 'UTF-8(BOM)', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16', cp949: 'CP949' };

/** 앞 바이트와 뒤 바이트의 자리 */
const TRAIL = [[0x41, 0x5a], [0x61, 0x7a], [0x81, 0xfe]].flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i));

let table = null; // { chars: 두 바이트 → 글자, codes: 글자 → 두 바이트 }

/**
 * CP949 표. 완성형(KS X 1001) 자리는 Node 의 euc-kr 로 풀고, 거기에 없는 한글 8,822자는
 * 유니코드 순서대로 0x8141 부터 채워진 규칙으로 만든다. 뒤에 더해진 유로와 등록 상표 기호는 따로 넣는다.
 */
function cp949() {
  if (table) return table;
  const chars = new Map([[0xa2e6, '€'], [0xa2e7, '®']]);
  const dec = new TextDecoder('euc-kr');
  for (let hi = 0xa1; hi <= 0xfe; hi++) {
    for (let lo = 0xa1; lo <= 0xfe; lo++) {
      const ch = dec.decode(Uint8Array.of(hi, lo));
      if (ch.length === 1 && ch !== '\ufffd') chars.set((hi << 8) | lo, ch);
    }
  }
  const basic = new Set(chars.values());
  let next = 0xac00;
  for (let hi = 0x81; hi <= 0xc6; hi++) {
    for (const lo of TRAIL) {
      if (hi > 0xa0 && lo > 0xa0) break;
      while (basic.has(String.fromCharCode(next))) next++;
      if (next > 0xd7a3) break;
      chars.set((hi << 8) | lo, String.fromCharCode(next++));
    }
  }
  table = { chars, codes: new Map([...chars].map(([code, ch]) => [ch, code])) };
  return table;
}

/** CP949 바이트를 글로 푼다. 풀 수 없는 바이트는 \ufffd 로 둔다 */
export function decodeCp949(buf) {
  const { chars } = cp949();
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] < 0x80) {
      out.push(String.fromCharCode(buf[i]));
      continue;
    }
    const ch = chars.get((buf[i] << 8) | buf[i + 1]);
    out.push(ch || '\ufffd');
    if (ch) i++;
  }
  return out.join('');
}

function toCp949(text) {
  const { codes } = cp949();
  const out = Buffer.alloc(text.length * 2);
  const bad = new Set();
  let n = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) out[n++] = code;
    else if (codes.has(ch)) n = out.writeUInt16BE(codes.get(ch), n);
    else bad.add(ch);
  }
  if (bad.size) throw new EncodingError(`CP949로 쓸 수 없는 글자가 있습니다: ${[...bad].slice(0, 10).join(' ')}`);
  return out.subarray(0, n);
}

/** 글을 정한 인코딩의 바이트로 바꾼다. BOM 이 있는 인코딩이면 앞에 붙인다 */
export function encodeText(text, encoding = 'utf-8') {
  if (encoding === 'cp949') return toCp949(text);
  if (encoding === 'utf-8') return Buffer.from(text);
  const bytes = Buffer.from(`\ufeff${text}`, encoding === 'utf-8-bom' ? 'utf8' : 'utf16le');
  return encoding === 'utf-16be' ? bytes.swap16() : bytes;
}

/** 바이트를 글과 인코딩으로 푼다(BOM 은 뺀다). 다시 썼을 때 원래 바이트가 되지 않으면 null 이다 */
export function decodeExact(buf) {
  let encoding;
  if (buf[0] === 0xff && buf[1] === 0xfe) encoding = 'utf-16le';
  else if (buf[0] === 0xfe && buf[1] === 0xff) encoding = 'utf-16be';
  else if (buf.includes(0)) return null;
  else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) encoding = 'utf-8-bom';
  for (const enc of encoding ? [encoding] : ['utf-8', 'cp949']) {
    try {
      const text = enc === 'cp949' ? decodeCp949(buf) : new TextDecoder(enc === 'utf-8-bom' ? 'utf-8' : enc, { fatal: true }).decode(buf);
      if (encodeText(text, enc).equals(buf)) return { text, encoding: enc };
    } catch {
      // 이 인코딩이 아니다
    }
  }
  return null;
}
