// 다른 대화에 말 걸기. 지금 대화의 픽셀이 저장된 다른 대화를 찾아 메시지를 보내고, 그 대화의 픽셀이 쓴 답을 받는다.
// 받은 쪽은 자기 기록, 폴더, 지침으로 한 턴을 돌고, 질문과 답은 그 대화에도 남는다.
// 서로 끝없이 말을 주고받지 않도록, 말을 걸려서 답하는 턴에는 이 도구를 주지 않는다(workspace.js 의 runTurn).
import { ToolError } from './tools.js';

const LIST_MAX = 20;
const SHORT = 8; // 모델에게 보여 줄 ID 길이. 긴 ID 는 작은 모델이 옮겨 적다가 틀린다
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** 받은 대화의 모델에게 보낼 글. 사용자가 쓴 글로 여기지 않게 어디서 왔는지 밝힌다 */
export function askedText(from, text) {
  return `[사용자의 다른 대화 "${flat(from?.title) || '제목 없음'}"에서 일하는 픽셀이 보낸 메시지입니다. 사용자가 직접 쓴 글이 아닙니다. 이 대화에서 알고 있는 것과 확인한 것으로 답합니다. 상대는 이 대화의 기록을 볼 수 없으니 필요한 내용을 답에 모두 적습니다.]\n\n${text}`;
}

export class Talk {
  /**
   * store: 대화 저장소, from: 말을 거는 대화, app: 잠금에 적을 앱 이름
   * busy(id): 이 프로그램이 그 대화에 답하는 중인지(잠금은 같은 프로그램끼리는 막지 않는다)
   * load(id): 대화 객체, run(chat, { signal, approve, on }): 마지막 메시지에 답하고 end 이벤트를 돌려준다
   */
  constructor({ store, from, app, busy = () => false, load, run }) {
    Object.assign(this, { store, from, app, busy, load, run });
  }

  /** 말을 걸 수 있는 대화를 최근 순으로 준다. query 가 있으면 제목과 내용에서 찾는다 */
  list(query = '') {
    const hits = flat(query) ? this.store.search(query) : this.store.list();
    return hits.filter((c) => c.id !== this.from.id);
  }

  /** 모델에게 보여 줄 목록 */
  describe(query = '') {
    const all = this.list(query);
    const lines = all.slice(0, LIST_MAX).map((c) => {
      const more = [new Date(c.updated).toLocaleDateString('sv'), c.folder && `폴더 ${c.folder}`, this.busy(c.id) && '답하는 중'].filter(Boolean);
      return `[${c.id.slice(0, SHORT)}] ${flat(c.title) || '제목 없음'} (${more.join(', ')})`;
    });
    if (all.length > LIST_MAX) lines.push(`… 최근 ${LIST_MAX}개만 표시했습니다. query 로 좁혀 찾으세요.`);
    const none = flat(query) ? '맞는 대화가 없습니다. 낱말을 줄이거나 query 없이 목록을 보세요.' : '다른 대화가 없습니다.';
    return { text: lines.join('\n') || none, summary: `${all.length}개` };
  }

  /** ID(앞부분) 또는 제목으로 대화 하나를 고른다. 하나로 정해지지 않으면 오류를 던진다 */
  find(ref) {
    const key = flat(ref).replace(/^\[(.*)\]$/, '$1').toLowerCase();
    const all = this.store.list();
    let hits = /^[0-9a-f-]{4,36}$/.test(key) ? all.filter((c) => c.id.startsWith(key)) : [];
    if (!hits.length) hits = all.filter((c) => flat(c.title).toLowerCase() === key);
    if (!hits.length) throw new ToolError(`"${ref}" 대화를 찾을 수 없습니다. list_chats 로 ID를 먼저 확인하세요.`);
    if (hits.length > 1) throw new ToolError(`"${ref}"에 맞는 대화가 ${hits.length}개입니다. list_chats 에 나온 ID를 넣으세요.`);
    if (hits[0].id === this.from.id) throw new ToolError('지금 이 대화에는 말을 걸 수 없습니다. 다른 대화를 고르세요.');
    return { id: hits[0].id, title: flat(hits[0].title) || '제목 없음' };
  }

  /** 메시지를 보내고 답을 기다린다: { text, ok, summary } */
  async ask(id, message, { signal, approve, on = () => {} } = {}) {
    signal?.throwIfAborted();
    if (this.busy(id)) throw new ToolError('그 대화는 지금 답변을 작성하고 있습니다. 끝난 뒤에 다시 물어보세요.');
    let release;
    try {
      release = this.store.lock(id, this.app);
    } catch (e) {
      throw new ToolError(e.message);
    }
    try {
      let chat;
      try {
        chat = this.load(id);
      } catch { /* 방금 지워졌다 */ }
      if (!chat) throw new ToolError('대화를 찾을 수 없습니다.');
      const start = chat.messages.length + 1;
      chat.messages.push({ role: 'user', content: message, _ts: Date.now(), _from: { id: this.from.id, title: flat(this.from.title) } });
      chat.lastError = undefined;
      this.store.save(chat);
      const end = await this.run(chat, { signal, approve, on });
      signal?.throwIfAborted();
      if (end.status === 'error') return { text: `오류: 그 대화가 답하지 못했습니다 (${end.error})`, ok: false, summary: '실패' };
      const answer = chat.messages.slice(start).findLast((m) => m.role === 'assistant' && m.content && !m.tool_calls)?.content.trim() || '';
      const note = {
        stopped: '사용자가 그 대화의 답변을 멈췄습니다.',
        limit: '그 대화가 도구 호출 한도에 닿아 여기까지 확인했습니다.',
        'bad-tools': '그 대화가 도구를 잘못 호출해 끝내지 못했습니다.',
        'hook-stop': `훅이 그 대화의 작업을 멈췄습니다: ${end.reason || ''}`,
      }[end.status];
      const ok = Boolean(answer) && (end.status === 'done' || end.status === 'limit');
      return { text: `${answer || '(답이 없습니다.)'}${note ? `\n[${note}]` : ''}`, ok, summary: ok ? '답을 받음' : '답을 받지 못함' };
    } finally {
      release();
    }
  }
}
