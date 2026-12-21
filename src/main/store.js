// 설정과 대화를 사용자 데이터 폴더에 JSON 으로 저장한다.
import fs from 'node:fs';
import path from 'node:path';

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
    this.index = new Map();
    for (const f of fs.readdirSync(this.chatDir)) {
      if (!f.endsWith('.json')) continue;
      const c = readJson(path.join(this.chatDir, f));
      if (c?.id && `${c.id}.json` === f) this.index.set(c.id, summary(c));
    }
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
    return [...this.index.values()].sort((a, b) => b.updated - a.updated);
  }

  load(id) {
    return readJson(this.file(id));
  }

  save(chat) {
    chat.updated = Date.now();
    writeJson(this.file(chat.id), chat);
    this.index.set(chat.id, summary(chat));
  }

  remove(id) {
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(path.join(this.chatDir, id), { recursive: true, force: true });
    this.index.delete(id);
  }
}

const summary = ({ id, title, updated, folder }) => ({ id, title, updated, folder });
