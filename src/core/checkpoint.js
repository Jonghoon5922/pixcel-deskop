// 파일 변경 되돌리기. write_file·edit_file 이 파일을 바꾸기 전에 원래 내용을 대화 폴더에 보관해 두고,
// 질문(턴) 단위로 되돌린다. 기록은 chat.changes 에 남긴다:
//   { id, turn, rel, file, existed, after, at }
//   turn: 그 변경을 만든 질문의 _turn, existed: 바꾸기 전에 파일이 있었는지, after: 바꾼 직후 내용의 해시
// 명령 실행(run_command)이나 외부 도구가 바꾼 파일은 알 수 없어 되돌리지 못한다.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_RECORDS = 300; // 대화 하나에 남기는 기록 수. 넘으면 오래된 것부터 버린다

async function hashOf(file) {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch {
    return null; // 파일이 없다
  }
}

export class Checkpoints {
  /** chatDir: 대화 파일이 있는 폴더. 보관본은 <chatDir>/<대화 ID>/checkpoints/ 에 둔다(대화를 지우면 함께 지워진다) */
  constructor(chatDir) {
    this.chatDir = chatDir;
  }

  dir(chatId) {
    return path.join(this.chatDir, chatId, 'checkpoints');
  }

  /**
   * 한 턴 동안 쓸 보관 함수를 만든다. 도구는 파일을 바꾸기 직전에 keep({ real, rel, exists }) 를 부르고,
   * 바꾼 뒤에 돌려받은 함수를 불러 기록을 확정한다. 쓰기에 실패하면 확정하지 않는다.
   */
  keeper(chat, turn) {
    return async ({ real, rel, exists }) => {
      const id = randomUUID().slice(0, 12);
      const dir = this.dir(chat.id);
      if (exists) {
        await fs.mkdir(dir, { recursive: true });
        await fs.copyFile(real, path.join(dir, id));
      }
      return async () => {
        const list = [...(chat.changes || []), { id, turn, rel, file: real, existed: Boolean(exists), after: await hashOf(real), at: Date.now() }];
        const old = list.splice(0, Math.max(0, list.length - MAX_RECORDS));
        chat.changes = list;
        await this.forget(chat.id, old);
      };
    };
  }

  /** 보관본 파일을 지운다 */
  async forget(chatId, records) {
    for (const r of records) await fs.rm(path.join(this.dir(chatId), r.id), { force: true }).catch(() => {});
  }

  /** 턴들의 기록 */
  of(chat, turns) {
    const want = new Set(turns);
    return (chat.changes || []).filter((r) => want.has(r.turn));
  }

  /**
   * 턴들이 바꾼 파일을 되돌린다. 나중에 바꾼 것부터 거꾸로 되돌린다.
   * 바꾼 뒤에 다른 것이 다시 고친 파일은 건드리지 않고 skipped 로 알린다.
   * 돌려주는 값: { restored: [rel], skipped: [{ rel, why }] }. 되돌린 기록은 chat.changes 에서 뺀다.
   */
  async undo(chat, turns) {
    const records = this.of(chat, turns).reverse();
    const restored = [];
    const skipped = [];
    const done = new Set();
    const blocked = new Set(); // 되돌리지 못한 파일은 그 앞의 기록도 되돌리지 않는다(중간 상태로 만들지 않기 위해)
    for (const r of records) {
      if (blocked.has(r.file)) continue;
      const now = await hashOf(r.file);
      const backup = path.join(this.dir(chat.id), r.id);
      let why = '';
      if (now !== r.after) why = now === null ? '파일이 지워졌습니다' : '그 뒤에 내용이 바뀌었습니다';
      else {
        try {
          if (r.existed) await fs.copyFile(backup, r.file);
          else await fs.rm(r.file, { force: true });
        } catch (e) {
          why = e.code === 'ENOENT' ? '보관해 둔 원본이 없습니다' : `되돌리지 못했습니다 (${e.code || e.message})`;
        }
      }
      if (why) {
        blocked.add(r.file);
        if (!skipped.some((s) => s.rel === r.rel)) skipped.push({ rel: r.rel, why });
        continue;
      }
      done.add(r.id);
      if (!restored.includes(r.rel)) restored.push(r.rel);
    }
    const gone = (chat.changes || []).filter((r) => done.has(r.id));
    chat.changes = (chat.changes || []).filter((r) => !done.has(r.id));
    if (!chat.changes.length) delete chat.changes;
    await this.forget(chat.id, gone);
    // 일부만 되돌린 파일은 되돌린 것으로 알리지 않는다
    return { restored: restored.filter((rel) => !skipped.some((s) => s.rel === rel)), skipped };
  }

  /** 턴들의 기록과 보관본을 버린다(되돌리지 않는다). 그 질문을 지웠을 때 쓴다 */
  async drop(chat, turns) {
    const gone = this.of(chat, turns);
    if (!gone.length) return;
    const ids = new Set(gone.map((r) => r.id));
    chat.changes = chat.changes.filter((r) => !ids.has(r.id));
    if (!chat.changes.length) delete chat.changes;
    await this.forget(chat.id, gone);
  }
}
