// 설정과 대화를 사용자 데이터 폴더에 JSON 으로 저장한다.
import fs from 'node:fs';
import path from 'node:path';
import { chatEntries, matchChat, searchTerms } from './history.js';

const ID = /^[0-9a-f-]{36}$/;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 쓰는 도중에 꺼져도 파일이 깨지지 않도록 임시 파일에 쓰고 바꿔치기한다 */
function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

export class Store {
  constructor(dir) {
    this.settingsFile = path.join(dir, 'settings.json');
    this.chatDir = path.join(dir, 'conversations');
    fs.mkdirSync(this.chatDir, { recursive: true });
    const saved = readJson(this.settingsFile);
    if (!saved && fs.existsSync(this.settingsFile)) {
      // 읽지 못한 설정을 덮어써서 잃지 않도록 따로 남긴다
      fs.copyFileSync(this.settingsFile, `${this.settingsFile}.broken`);
    }
    this.settings = { profiles: [], activeProfile: null, lastFolder: null, mcp: [], builtin: {}, skillsOff: [], claudeSkills: false, ...saved };
    this.index = new Map(); // 대화 ID → 요약
    this.mtimes = new Map(); // 대화 ID → 마지막으로 읽은 파일 시각
    this.texts = new Map(); // 대화 ID → { mtime, entries } 찾기용 글(바뀐 대화만 다시 읽는다)
    this.refresh();
  }

  /** 다른 프로그램(CLI 등)이 고치거나 만든 대화를 목록에 반영한다. 바뀐 파일만 다시 읽는다 */
  refresh() {
    const seen = new Set();
    for (const f of fs.readdirSync(this.chatDir)) {
      const id = f.slice(0, -5);
      if (!f.endsWith('.json') || !ID.test(id)) continue;
      seen.add(id);
      let mtime;
      try {
        mtime = fs.statSync(path.join(this.chatDir, f)).mtimeMs;
      } catch {
        continue;
      }
      if (this.mtimes.get(id) === mtime) continue;
      const c = readJson(path.join(this.chatDir, f));
      if (c?.id === id) {
        this.index.set(id, summary(c));
        this.mtimes.set(id, mtime);
      }
    }
    for (const id of this.index.keys()) if (!seen.has(id)) this.index.delete(id);
  }

  /** 마지막으로 읽거나 쓴 뒤에 다른 프로그램이 대화 파일을 바꿨는지 */
  changed(id) {
    try {
      return fs.statSync(this.file(id)).mtimeMs !== this.mtimes.get(id);
    } catch {
      return false;
    }
  }

  /**
   * 답변하는 동안 대화를 잠근다. 다른 프로그램이 잠가 두었으면 오류를 던진다. 돌려준 함수로 푼다.
   * 잠근 프로그램이 죽었으면(pid 가 없으면) 잠금을 무시한다.
   */
  lock(id, app) {
    const file = `${this.file(id).slice(0, -5)}.lock`;
    const held = readJson(file);
    if (held && held.pid !== process.pid && alive(held.pid)) {
      throw Object.assign(new Error(`${held.app === 'pixel-cli' ? 'CLI(pixel)' : '픽셀 데스크탑'}에서 이 대화의 답변을 작성하고 있습니다. 끝난 뒤에 보내 주세요.`), { kind: 'locked' });
    }
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, app, at: Date.now() }));
    return () => {
      try {
        if (readJson(file)?.pid === process.pid) fs.rmSync(file, { force: true });
      } catch { /* 이미 지워졌다 */ }
    };
  }

  saveSettings() {
    writeJson(this.settingsFile, this.settings);
  }

  file(id) {
    if (!ID.test(id)) throw new Error('잘못된 대화 ID입니다.');
    return path.join(this.chatDir, `${id}.json`);
  }

  /** 하위 에이전트의 대화. Claude Code 처럼 <대화 파일 이름>/subagents/ 에 둔다(PixelCrew 가 일하는 하위 에이전트 수를 셀 수 있게) */
  saveSub(id, agentId, data) {
    if (!/^[0-9a-f]{8}$/.test(agentId)) return;
    const dir = path.join(this.chatDir, id, 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, `${agentId}.json`), { ...data, saved: Date.now() });
  }

  list() {
    this.refresh();
    return [...this.index.values()].sort((a, b) => b.updated - a.updated);
  }

  /**
   * 지난 대화를 찾는다. 모든 낱말이 든 대화를 최근 순으로 돌려준다:
   * [{ id, title, updated, folder, role, snippet, hits, at }] (history.js 의 matchChat)
   */
  search(query, limit = 50, { folder } = {}) {
    const terms = searchTerms(query);
    if (!terms.length) return [];
    const out = [];
    const only = folder ? sameFolder(folder) : null; // 폴더를 주면 그 폴더(프로젝트)의 대화에서만 찾는다
    for (const c of this.list()) {
      if (only && !only(c.folder)) continue;
      let mtime;
      try {
        mtime = fs.statSync(this.file(c.id)).mtimeMs;
      } catch {
        continue;
      }
      let t = this.texts.get(c.id);
      if (t?.mtime !== mtime) {
        const chat = readJson(this.file(c.id));
        if (!chat) continue;
        t = { mtime, entries: chatEntries(chat) };
        this.texts.set(c.id, t);
      }
      const hit = matchChat(t.entries, terms);
      if (hit) out.push({ ...c, ...hit });
      if (out.length >= limit) break;
    }
    for (const id of this.texts.keys()) if (!this.index.has(id)) this.texts.delete(id);
    return out;
  }

  load(id) {
    const file = this.file(id);
    const c = readJson(file);
    if (c) {
      try {
        this.mtimes.set(id, fs.statSync(file).mtimeMs);
      } catch { /* 방금 지워졌다 */ }
    }
    return c;
  }

  /** touch: false 이면 마지막으로 쓴 시각을 바꾸지 않는다(이름만 바꿀 때 목록 순서가 바뀌지 않게) */
  save(chat, { touch = true } = {}) {
    if (touch || !chat.updated) chat.updated = Date.now();
    writeJson(this.file(chat.id), chat);
    this.index.set(chat.id, summary(chat));
    try {
      this.mtimes.set(chat.id, fs.statSync(this.file(chat.id)).mtimeMs);
    } catch { /* 저장 직후 지워졌다 */ }
  }

  /**
   * 대화 이름을 바꾼다. 빈 이름은 받지 않는다. 다른 프로그램이 답하는 중이면 lock 이 오류를 던진다.
   * chat 을 주면(이 프로그램이 들고 있는 대화) 그 객체를 고친다.
   */
  rename(id, title, opts) {
    const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) throw new Error('대화 이름을 입력해 주세요.');
    return this.patch(id, { title: name, named: true }, opts);
  }

  /** 대화를 목록 위에 고정하거나 푼다 */
  pin(id, on, opts) {
    return this.patch(id, { pinned: on ? true : undefined }, opts);
  }

  /** 대화를 보관함에 넣거나 꺼낸다. 보관하면 고정은 푼다 */
  archive(id, on, opts) {
    return this.patch(id, on ? { archived: true, pinned: undefined } : { archived: undefined }, opts);
  }

  /** 대화의 겉 정보(이름, 고정, 보관)만 고친다. 마지막으로 쓴 시각은 그대로 둔다 */
  patch(id, fields, { chat, app = 'pixel-desktop', locked = false } = {}) {
    const release = locked ? () => {} : this.lock(id, app);
    try {
      const c = chat || this.load(id);
      if (!c) throw new Error('대화를 찾을 수 없습니다.');
      Object.assign(c, fields);
      this.save(c, { touch: false });
      return c;
    } finally {
      release();
    }
  }

  remove(id) {
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(path.join(this.chatDir, id), { recursive: true, force: true });
    this.index.delete(id);
    this.mtimes.delete(id);
    fs.rmSync(`${this.file(id).slice(0, -5)}.lock`, { force: true });
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const summary = ({ id, title, updated, folder, pinned, archived }) => ({ id, title, updated, folder, ...(pinned ? { pinned: true } : {}), ...(archived ? { archived: true } : {}) });

/** 같은 폴더인지(Windows 는 대소문자와 구분자를 가리지 않는다) */
function sameFolder(folder) {
  const norm = (p) => {
    const r = path.resolve(String(p)).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const want = norm(folder);
  return (other) => Boolean(other) && norm(other) === want;
}
