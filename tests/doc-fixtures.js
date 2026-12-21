// 문서 형식 시험용 파일을 만든다: pptx, hwpx(zip 안의 XML), hwp(OLE 복합 문서 안의 레코드)
import { deflateSync, strToU8, zipSync } from 'fflate';

const zip = (files) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

/** 슬라이드 순서가 파일 번호와 다르고(slide2 가 먼저), 첫 슬라이드에 발표자 노트가 있다 */
export const pptx = () =>
  zip({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId2" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="x/slide" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>출장 정책 개요</a:t></a:r></a:p><a:p><a:r><a:t>숙박비 &amp; 일비</a:t></a:r><a:br/><a:r><a:t>둘째 줄</a:t></a:r></a:p><a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:sld>',
    'ppt/slides/_rels/slide2.xml.rels': '<Relationships><Relationship Id="rId1" Type="http://x/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
    'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>발표할 때 숙박비를 강조한다</a:t></a:r></a:p></p:notes>',
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>질문과 답변</a:t></a:r></a:p></p:sld>',
  });

/** 구역 두 개. spine 순서가 파일 번호와 다르다. 글 안에 탭·줄바꿈 요소가 섞여 있다 */
export const hwpx = () =>
  zip({
    'Contents/content.hpf': '<opf:package><opf:manifest><opf:item id="s0" href="Contents/section0.xml"/><opf:item id="s1" href="Contents/section1.xml"/></opf:manifest><opf:spine><opf:itemref idref="s1"/><opf:itemref idref="s0"/></opf:spine></opf:package>',
    'Contents/section1.xml': '<hs:sec><hp:p><hp:run><hp:t>국내 출장<hp:tab width="100"/>숙박비 12만 원</hp:t></hp:run></hp:p><hp:p><hp:run><hp:t>사원 &amp; 대리<hp:lineBreak/>일비 3만 원</hp:t></hp:run></hp:p><hp:p><hp:run><hp:t/></hp:run></hp:p></hs:sec>',
    'Contents/section0.xml': '<hs:sec><hp:p><hp:run><hp:t>부록</hp:t></hp:run></hp:p></hs:sec>',
  });

// ---------- hwp ----------

const u16 = (s) => Buffer.from(s, 'utf16le');
const record = (tag, data, level = 0) => {
  if (data.length < 0xfff) {
    const h = Buffer.alloc(4);
    h.writeUInt32LE((tag | (level << 10) | (data.length << 20)) >>> 0);
    return Buffer.concat([h, data]);
  }
  const h = Buffer.alloc(8);
  h.writeUInt32LE((tag | (level << 10) | (0xfff << 20)) >>> 0);
  h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data]);
};
const PARA_HEADER = 0x10 + 50;
const PARA_TEXT = 0x10 + 51;
/** 조절 문자 c 는 글자 8개를 차지한다(코드, 정보 6글자, 다시 코드) */
const control = (c) => Buffer.concat([u16(String.fromCharCode(c)), Buffer.alloc(12, 0x41), u16(String.fromCharCode(c))]);
const para = (...parts) => Buffer.concat([record(PARA_HEADER, Buffer.alloc(22)), record(PARA_TEXT, Buffer.concat([...parts.map((p) => (typeof p === 'number' ? control(p) : u16(p))), u16('\r')]), 1)]);

/** OLE 복합 문서(CFB v3, 섹터 512, 작은 섹터 64)를 만든다. tree: { 이름: Buffer | { 하위 } } */
function cfb(tree) {
  const SS = 512, MS = 64, CUTOFF = 4096, FREE = 0xffffffff, END = 0xfffffffe, FATSECT = 0xfffffffd;
  const entries = [{ name: 'Root Entry', type: 5, child: FREE, right: FREE, start: END, size: 0 }];
  const add = (node) => {
    let first = FREE, prev = null;
    for (const [name, v] of Object.entries(node)) {
      const e = Buffer.isBuffer(v) ? { name, type: 2, data: v, child: FREE, right: FREE } : { name, type: 1, child: FREE, right: FREE, start: 0, size: 0 };
      const i = entries.push(e) - 1;
      if (!Buffer.isBuffer(v)) e.child = add(v);
      if (prev) prev.right = i;
      else first = i;
      prev = e;
    }
    return first;
  };
  entries[0].child = add(tree);
  const streams = entries.filter((e) => e.type === 2);
  // 작은 스트림은 미니 스트림에
  const miniFat = [];
  const miniParts = [];
  for (const e of streams.filter((x) => x.data.length < CUTOFF)) {
    const n = Math.max(1, Math.ceil(e.data.length / MS));
    e.start = miniFat.length;
    e.size = e.data.length;
    for (let k = 0; k < n; k++) miniFat.push(k === n - 1 ? END : miniFat.length + 1);
    const padded = Buffer.alloc(n * MS);
    e.data.copy(padded);
    miniParts.push(padded);
  }
  const miniStream = Buffer.concat(miniParts);
  // 큰 섹터에 놓을 것: 큰 스트림, 미니 스트림, 미니 FAT, 디렉터리
  const blobs = [];
  for (const e of streams.filter((x) => x.data.length >= CUTOFF)) blobs.push({ data: e.data, set: (s) => { e.start = s; e.size = e.data.length; } });
  if (miniStream.length) blobs.push({ data: miniStream, set: (s) => { entries[0].start = s; entries[0].size = miniStream.length; } });
  const miniFatBuf = Buffer.alloc(Math.ceil((miniFat.length * 4) / SS) * SS, 0xff);
  miniFat.forEach((v, i) => miniFatBuf.writeUInt32LE(v, i * 4));
  let miniFatStart = END;
  if (miniFat.length) blobs.push({ data: miniFatBuf, set: (s) => { miniFatStart = s; } });
  const dirBuf = Buffer.alloc(Math.ceil((entries.length * 128) / SS) * SS);
  let dirStart = 0;
  blobs.push({ data: dirBuf, set: (s) => { dirStart = s; }, dir: true });
  const fat = [];
  const sectorsData = [];
  for (const b of blobs) {
    const n = Math.max(1, Math.ceil(b.data.length / SS));
    b.first = fat.length;
    b.set(b.first);
    for (let k = 0; k < n; k++) fat.push(k === n - 1 ? END : fat.length + 1);
  }
  const fatSectors = Math.ceil((fat.length + Math.ceil(fat.length / 127) + 1) / 128);
  const fatIds = [];
  for (let k = 0; k < fatSectors; k++) fatIds.push(fat.push(FATSECT) - 1);
  // 디렉터리 채우기(시작 섹터가 정해진 뒤)
  entries.forEach((e, i) => {
    const o = i * 128;
    const name = u16(e.name);
    name.copy(dirBuf, o);
    dirBuf.writeUInt16LE(name.length + 2, o + 64);
    dirBuf[o + 66] = e.type;
    dirBuf[o + 67] = 1;
    dirBuf.writeUInt32LE(FREE, o + 68);
    dirBuf.writeUInt32LE(e.right, o + 72);
    dirBuf.writeUInt32LE(e.child, o + 76);
    dirBuf.writeUInt32LE(e.type === 1 ? 0 : e.start ?? END, o + 116);
    dirBuf.writeUInt32LE(e.type === 1 ? 0 : e.size ?? 0, o + 120);
  });
  for (const b of blobs) {
    const n = Math.max(1, Math.ceil(b.data.length / SS));
    const padded = Buffer.alloc(n * SS);
    b.data.copy(padded);
    sectorsData.push(padded);
  }
  const fatBuf = Buffer.alloc(fatSectors * SS, 0xff);
  fat.forEach((v, i) => fatBuf.writeUInt32LE(v, i * 4));
  const header = Buffer.alloc(512);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(header, 0);
  header.writeUInt16LE(0x3e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(fatSectors, 44);
  header.writeUInt32LE(dirStart, 48);
  header.writeUInt32LE(CUTOFF, 56);
  header.writeUInt32LE(miniFatStart, 60);
  header.writeUInt32LE(miniFat.length ? miniFatBuf.length / SS : 0, 64);
  header.writeUInt32LE(END, 68);
  header.writeUInt32LE(0, 72);
  for (let k = 0; k < 109; k++) header.writeUInt32LE(k < fatIds.length ? fatIds[k] : FREE, 76 + k * 4);
  return Buffer.concat([header, ...sectorsData, fatBuf]);
}

const fileHeader = (flags) => {
  const h = Buffer.alloc(256);
  h.write('HWP Document File', 0, 'latin1');
  h.writeUInt32LE(0x05000300, 32);
  h.writeUInt32LE(flags, 36);
  return h;
};

/**
 * compressed: 본문을 압축하고 작은 스트림(미니 스트림)에 둔다.
 * 압축하지 않으면 둘째 구역을 4KB 넘게 만들어 큰 섹터 경로를 시험한다. flags 로 암호(2)·배포용(4)을 흉내 낸다
 */
export function hwp({ compressed = true, flags = 0 } = {}) {
  const s0 = Buffer.concat([para('출장비 규정'), para('국내 숙박비', 9, '12만 원'), para('표', 11, ' 다음 글'), para('특수', String.fromCharCode(30), '공백', String.fromCharCode(24), '줄표')]);
  const s1 = Buffer.concat([para('둘째 구역'), para('가'.repeat(2500))]);
  const pack = (b) => (compressed ? Buffer.from(deflateSync(b)) : b);
  return cfb({ FileHeader: fileHeader((compressed ? 1 : 0) | flags), BodyText: { Section0: pack(s0), Section1: pack(s1) } });
}
