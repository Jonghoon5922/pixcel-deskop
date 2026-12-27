// 텍스트 파일의 인코딩을 지키는지 시험한다.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decodeExact, encodeText } from '../src/core/encoding.js';
import { parseCall, runTool } from '../src/core/tools.js';

let root;
before(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-enc-'))); });
after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}));
const run = (name, args) => runTool(name, parseCall(name, JSON.stringify(args)), { root });
const put = (name, data) => fs.writeFile(path.join(root, name), data);
const get = (name) => fs.readFile(path.join(root, name));
const HANGUL = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]); // "한글" 을 CP949 로 저장한 것

test('인코딩을 알아내고 같은 바이트로 되돌린다', () => {
  assert.deepEqual(encodeText('한글', 'cp949'), HANGUL);
  assert.deepEqual(decodeExact(HANGUL), { text: '한글', encoding: 'cp949' });
  // 완성형에 없는 글자(확장 완성형)와 한자, 기호
  assert.deepEqual(decodeExact(encodeText('똠방각하 뷁 社 ※ A', 'cp949')), { text: '똠방각하 뷁 社 ※ A', encoding: 'cp949' });
  assert.equal(encodeText('똠', 'cp949').toString('hex'), '8c63');
  for (const enc of ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be']) assert.deepEqual(decodeExact(encodeText('한글 😀', enc)), { text: '한글 😀', encoding: enc });
  assert.throws(() => encodeText('한글 😀', 'cp949'), /😀/);
  assert.equal(decodeExact(Buffer.from([0x61, 0, 0x62])), null);
  assert.equal(decodeExact(Buffer.from([0xff, 0x80, 0x41])), null);
});

test('완성형에 없는 한글이 든 옛 파일도 깨지지 않게 읽는다', async () => {
  await put('뷁.txt', Buffer.concat([HANGUL, Buffer.from([0x8c, 0x63, 0x94, 0xee, 0xa2, 0xe6])]));
  assert.match((await run('read_document', { path: '뷁.txt' })).text, /한글똠뷁€/);
});

test('edit_file 은 CP949 파일을 고쳐도 CP949 로 둔다', async () => {
  await put('옛.txt', Buffer.concat([HANGUL, Buffer.from('\r\nb = 1\r\n')]));
  const r = await run('edit_file', { path: '옛.txt', old_text: 'b = 1', new_text: '숙박비 = 2' });
  assert.match(r.text, /CP949/);
  assert.deepEqual(await get('옛.txt'), encodeText('한글\r\n숙박비 = 2\r\n', 'cp949'));
  await assert.rejects(run('edit_file', { path: '옛.txt', old_text: '한글', new_text: '😀' }), /쓰지 않았습니다.*😀/);
  assert.deepEqual(await get('옛.txt'), encodeText('한글\r\n숙박비 = 2\r\n', 'cp949'), '담을 수 없는 글자면 파일을 그대로 둔다');
  await put('모름.txt', Buffer.from([0xff, 0x80, 0x41]));
  await assert.rejects(run('edit_file', { path: '모름.txt', old_text: 'A', new_text: 'B' }), /인코딩을 알 수 없는/);
});

test('write_file 은 있던 파일의 인코딩과 BOM 을 지키고, 정해 주면 바꾼다', async () => {
  await put('표.csv', encodeText('이름,값\n', 'cp949'));
  assert.match((await run('write_file', { path: '표.csv', content: '이름,금액\n' })).text, /CP949/);
  assert.deepEqual(await get('표.csv'), encodeText('이름,금액\n', 'cp949'));
  await run('write_file', { path: '표.csv', content: '이름,금액\n', encoding: 'utf-8' });
  assert.equal(await fs.readFile(path.join(root, '표.csv'), 'utf8'), '이름,금액\n');
  await put('bom.csv', encodeText('가\n', 'utf-8-bom'));
  await run('write_file', { path: 'bom.csv', content: '\ufeff나\n' });
  assert.equal(await fs.readFile(path.join(root, 'bom.csv'), 'utf8'), '\ufeff나\n', 'BOM 을 한 번만 붙인다');
  await run('write_file', { path: '새.txt', content: '한글' });
  assert.equal(await fs.readFile(path.join(root, '새.txt'), 'utf8'), '한글');
  await put('모름2.txt', Buffer.from([0xff, 0x80, 0x41]));
  assert.match((await run('write_file', { path: '모름2.txt', content: 'A' })).text, /알 수 없어 UTF-8로/);
});
