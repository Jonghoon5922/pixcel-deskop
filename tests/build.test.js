// 설치 파일 만들기(scripts/build.js) 시험. 실제로 빌드하지는 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInfo, releaseCommand, stripCreds } from '../scripts/build.js';

test('저장소 주소에서 계정과 토큰을 뗀다', () => {
  assert.equal(stripCreds('https://user:token@github.com/a/b.git\n'), 'https://github.com/a/b.git');
  assert.equal(stripCreds('https://github.com/a/b.git'), 'https://github.com/a/b.git');
  assert.equal(stripCreds('git@github.com:a/b.git'), 'git@github.com:a/b.git');
  assert.equal(stripCreds(undefined), '');
});

test('빌드 정보에 만든 커밋과 시각을 적는다', () => {
  const info = buildInfo();
  assert.match(info.commit, /^([0-9a-f]{40})?$/);
  assert.equal(typeof info.dirty, 'boolean');
  assert.ok(!Number.isNaN(Date.parse(info.at)));
});

test('릴리스 명령은 만든 커밋에 태그를 달고 업데이트에 필요한 세 파일을 올린다', () => {
  assert.equal(releaseCommand('0.5.0', 'abc123'), 'gh release create v0.5.0 dist/PixelDesktop-Setup-0.5.0.exe dist/PixelDesktop-Setup-0.5.0.exe.blockmap dist/latest.yml --target abc123 --title v0.5.0');
});
