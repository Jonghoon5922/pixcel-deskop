// 대화 저장소(src/core/store.js) 시험. 임시 폴더만 쓴다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';

test('목록만 새로 고쳐도 다른 프로그램이 바꾼 대화를 다시 읽어야 하는 줄 안다', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pixel-store-'));
  try {
    const id = crypto.randomUUID();
    const mine = new Store(dir);
    mine.save({ id, title: '대화', messages: [] });
    const theirs = new Store(dir);
    await new Promise((r) => setTimeout(r, 20));
    theirs.save({ ...theirs.load(id), messages: [{ role: 'user', content: '새 글' }] });
    mine.list();
    assert.equal(mine.changed(id), true);
    assert.equal(mine.load(id).messages.length, 1);
    assert.equal(mine.changed(id), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
