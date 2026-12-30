// 파일 변경 되돌리기. write_file·edit_file 이 파일을 바꾸기 전에 원래 내용을 대화 폴더에 보관해 두고,
// 질문(턴) 단위로 되돌린다. 기록은 chat.changes 에 남긴다:
//   { id, turn, rel, file, existed, after, at }
//   turn: 그 변경을 만든 질문의 _turn, existed: 바꾸기 전에 파일이 있었는지, after: 바꾼 직후 내용의 해시
// 명령 실행(run_command)은 실행 전에 폴더의 파일을 훑어 두고, 실행 뒤에 달라진 파일을 같은 기록으로 남긴다(watch).
// 폴더가 너무 크거나, 큰 파일이거나, 건너뛰는 폴더(node_modules 등) 안의 파일은 되돌리지 못한다. MCP 도구가 바꾼 파일도 알 수 없다.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_RECORDS = 300; // 대화 하나에 남기는 기록 수. 넘으면 오래된 것부터 버린다
// 명령 실행 전에 훑는 범위. 넘으면 그 명령의 변경은 기록하지 않는다
export const WATCH = { files: 4000, fileBytes: 2 * 1024 * 1024, totalBytes: 40 * 1024 * 1024, changes: 100 };
// 의존성이나 빌드 결과물이 들어가는 폴더. 명령이 많은 파일을 만들고, 되돌릴 대상도 아니다
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.gradle', '.idea', 'coverage']);
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** 폴더의 파일을 훑는다: Map(절대 경로 → { mtimeMs, size }). 파일이 너무 많으면 null */
async function walk(root) {
  const out = new Map();
  const todo = [root];
  while (todo.length) {
    const dir = todo.pop();
    let list;
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of list) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) todo.push(full);
      } else if (e.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (!st) continue;
        out.set(full, { mtimeMs: st.mtimeMs, size: st.size });
        if (out.size > WATCH.files) return null;
      }
    }
  }
  return out;
}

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
    // 마지막으로 훑은 폴더의 내용. 명령을 이어서 실행할 때 바뀐 파일만 다시 읽는다: { root, files: Map(경로 → { mtimeMs, size, buf }) }
    this.snap = null;
  }

  /** 폴더의 지금 내용을 기억한다. 범위를 넘으면 null */
  async #snapshot(root) {
    const now = await walk(root);
    if (!now) return null;
    const old = this.snap?.root === root ? this.snap.files : new Map();
    const files = new Map();
    let total = 0;
    for (const [file, st] of now) {
      const was = old.get(file);
      let buf = was && was.mtimeMs === st.mtimeMs && was.size === st.size ? was.buf : undefined;
      if (buf === undefined) buf = st.size <= WATCH.fileBytes ? await fs.readFile(file).catch(() => null) : null;
      total += buf?.length || 0;
      if (total > WATCH.totalBytes) return null;
      files.set(file, { ...st, buf }); // buf 가 null 이면 내용을 보관하지 못한 파일이다(너무 큼)
    }
    this.snap = { root, files };
    return files;
  }

  /**
   * 명령 실행이 바꾼 파일을 기록한다. 실행 전에 watch(root) 를 부르고, 실행 뒤에 돌려받은 함수를 부른다.
   * 돌려받은 함수는 기록한 파일의 상대 경로들을 돌려준다. 폴더가 범위를 넘으면 아무것도 하지 않는 함수를 준다.
   */
  watcher(chat, turn) {
    return async (root) => {
      const before = await this.#snapshot(root);
      if (!before) return async () => [];
      return async () => {
        const after = await walk(root);
        if (!after) return [];
        const found = [];
        for (const [file, was] of before) {
          const st = after.get(file);
          if (st && st.mtimeMs === was.mtimeMs && st.size === was.size) continue;
          if (!was.buf) continue; // 원래 내용을 보관하지 못했다
          const now = st ? await fs.readFile(file).catch(() => null) : null;
          if (now && now.equals(was.buf)) continue;
          found.push({ file, existed: true, buf: was.buf, after: now ? sha(now) : null });
        }
        for (const [file, st] of after) {
          if (before.has(file) || st.size > WATCH.fileBytes) continue;
          const now = await fs.readFile(file).catch(() => null);
          if (now) found.push({ file, existed: false, after: sha(now) });
        }
        // 파일을 아주 많이 바꾼 명령(빌드, 설치)은 되돌릴 대상으로 보지 않는다
        if (!found.length || found.length > WATCH.changes) return [];
        const dir = this.dir(chat.id);
        await fs.mkdir(dir, { recursive: true });
        const list = [...(chat.changes || [])];
        for (const f of found) {
          const id = randomUUID().slice(0, 12);
          if (f.existed) await fs.writeFile(path.join(dir, id), f.buf);
          list.push({ id, turn, rel: path.relative(root, f.file).split(path.sep).join('/'), file: f.file, existed: f.existed, after: f.after, at: Date.now(), by: 'command' });
        }
        const old = list.splice(0, Math.max(0, list.length - MAX_RECORDS));
        chat.changes = list;
        await this.forget(chat.id, old);
        return found.map((f) => path.relative(root, f.file).split(path.sep).join('/'));
      };
    };
  }

  dir(chatId) {
    return path.join(this.chatDir, chatId, 'checkpoints');
  }

  /**
   * 한 턴 동안 쓸 보관 함수를 만든다. 도구는 파일을 바꾸기 직전에 keep({ real, rel, exists }) 를 부르고,
   * 바꾼 뒤에 돌려받은 함수를 불러 기록을 확정한다. 쓰기에 실패하면 확정하지 않는다.
   */
  keeper(chat, turn) {
    const keep = async ({ real, rel, exists }) => {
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
    // 명령 실행 도구는 keep.watch 를 쓴다
    keep.watch = this.watcher(chat, turn);
    return keep;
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
      if (now !== r.after) why = now === null ? '파일이 지워졌습니다' : r.after === null ? '그 뒤에 파일이 다시 생겼습니다' : '그 뒤에 내용이 바뀌었습니다';
      else {
        try {
          // 명령이 폴더째 지운 파일도 되살린다
          if (r.existed) await fs.mkdir(path.dirname(r.file), { recursive: true }).then(() => fs.copyFile(backup, r.file));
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
