// 지난 대화 찾기와 내보내기. 데스크탑과 CLI 가 함께 쓴다.
// 찾기는 제목, 사람이 보낸 질문, 모델의 답(글), 첨부 이름을 본다. 도구 결과와 생각 과정은 보지 않는다(양이 많고 사람이 쓴 글이 아니다).

const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text || '').join(' ') : '');

/** 답의 Markdown 기호(굵게, 코드, 제목, 표 줄)를 빼서 읽는 글만 남긴다 */
const plain = (s) => String(s || '')
  .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, ' ') // 표 구분 줄
  .replace(/^#{1,6}\s+/gm, '')
  .replace(/(\*\*|__|~~|`+)/g, '')
  .replace(/^[ \t]*\|/gm, '')
  .replace(/\|[ \t]*$/gm, '')
  .replace(/[ \t]*\|[ \t]*/g, ' · ');

/** 찾을 수 있는 글 조각: [{ i(메시지 위치, 제목은 -1), role, text }] */
export function chatEntries(chat) {
  const out = [{ i: -1, role: 'title', text: flat(chat.title) }];
  (chat.messages || []).forEach((m, i) => {
    if (m.role === 'user' && !m._hook) {
      const names = (m._attachments || []).map((a) => a.name).join(' ');
      out.push({ i, role: 'user', text: flat(`${textOf(m.content)} ${names}`) });
    } else if (m.role === 'assistant' && textOf(m.content).trim()) out.push({ i, role: 'assistant', text: flat(plain(textOf(m.content))) });
  });
  return out;
}

/** 검색어를 낱말로 나눈다. 모든 낱말이 들어 있는 대화를 찾는다(대소문자 무시) */
export const searchTerms = (query) => [...new Set(flat(query).toLowerCase().split(' ').filter(Boolean))].slice(0, 8);

/** 낱말이 처음 나온 자리 앞뒤를 잘라 보여 줄 한 줄 */
function snippet(text, term) {
  const at = text.toLowerCase().indexOf(term);
  if (at < 0) return text.slice(0, 90);
  const from = Math.max(0, at - 30);
  const to = Math.min(text.length, at + term.length + 60);
  return `${from ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
}

/**
 * 대화 하나가 검색어에 맞는지 본다. 맞으면 { role, snippet, hits(맞은 메시지 수), at(처음 맞은 메시지 위치) }, 아니면 null.
 * 모든 낱말이 대화 어딘가에 있어야 맞는다. 보여 줄 조각은 낱말이 가장 많이 든 메시지에서 고른다.
 */
export function matchChat(entries, terms) {
  if (!terms.length) return null;
  const low = entries.map((e) => e.text.toLowerCase());
  if (!terms.every((t) => low.some((x) => x.includes(t)))) return null;
  let best = -1;
  let score = 0;
  let hits = 0;
  low.forEach((x, k) => {
    const n = terms.filter((t) => x.includes(t)).length;
    if (n && entries[k].role !== 'title') hits++;
    // 제목만 맞으면 제목을 보여 주고, 본문도 맞으면 본문을 보여 준다
    if (n > score || (n === score && n && best >= 0 && entries[best].role === 'title')) {
      best = k;
      score = n;
    }
  });
  const e = entries[best];
  const term = terms.find((t) => low[best].includes(t));
  return { role: e.role, snippet: snippet(e.text, term), hits, at: e.i };
}

// ---------- 내보내기 ----------

const stamp = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const quote = (s) => String(s).split('\n').map((l) => `> ${l}`).join('\n');
const oneLine = (s, n = 160) => {
  const x = flat(s);
  return x.length > n ? `${x.slice(0, n)}…` : x;
};

/** 파일 이름으로 쓸 수 있게 제목을 다듬는다 */
export function exportName(chat) {
  const base = flat(chat.title || '대화').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 60) || '대화';
  return `${base}.md`;
}

/**
 * 대화를 Markdown 문서로 만든다. 질문과 답은 그대로, 도구 사용은 한 줄씩 남긴다.
 * 생각 과정과 도구 결과의 원문은 넣지 않는다(길고, 파일 내용이나 비밀이 섞일 수 있다). 이미지는 이름만 적는다.
 */
export function toMarkdown(chat, { version = '' } = {}) {
  const lines = [`# ${flat(chat.title) || '대화'}`, ''];
  const meta = [
    chat.created && `- 시작: ${stamp(chat.created)}`,
    chat.updated && `- 마지막: ${stamp(chat.updated)}`,
    chat.model && `- 모델: ${chat.model}`,
    chat.folder && `- 폴더: \`${chat.folder}\``,
  ].filter(Boolean);
  if (meta.length) lines.push(...meta, '');
  const calls = new Map(); // 도구 호출 ID → 이름과 입력
  let turn = 0;
  for (const [i, m] of (chat.messages || []).entries()) {
    if (chat.compact?.upto && i === chat.compact.upto) lines.push('---', '', '_(여기까지의 대화는 모델에게 요약해서 보냈습니다)_', '', quote(chat.compact.summary || ''), '');
    if (m.role === 'user' && m._hook) {
      lines.push(quote(`훅: ${m.content}`), '');
    } else if (m.role === 'user') {
      turn++;
      lines.push('---', '', `## 질문 ${turn}`, '');
      if (m._from) lines.push(`_(다른 대화 "${flat(m._from.title)}"에서 보낸 메시지)_`, '');
      const text = textOf(m.content).trim();
      if (text) lines.push(text, '');
      if (m._attachments?.length) lines.push(`첨부: ${m._attachments.map((a) => `${a.name}${a.kind === 'image' ? '(이미지)' : ''}`).join(', ')}`, '');
      if (m._blocked) lines.push(quote(`훅이 이 요청을 막았습니다: ${m._blocked}`), '');
    } else if (m.role === 'assistant') {
      for (const c of m.tool_calls || []) calls.set(c.id, c.function);
      const text = textOf(m.content).trim();
      if (text) lines.push(m.tool_calls?.length ? quote(text) : text, '');
      if (m._stopped) lines.push('_(여기서 멈췄습니다)_', '');
    } else if (m.role === 'tool') {
      const f = calls.get(m.tool_call_id);
      let args = '';
      try {
        args = f ? oneLine(JSON.stringify(JSON.parse(f.arguments || '{}')), 120) : '';
      } catch {
        args = oneLine(f?.arguments || '', 120);
      }
      lines.push(`- 도구 \`${m._name || f?.name || '?'}\`${args && args !== '{}' ? ` ${'`'}${args.replace(/`/g, "'")}${'`'}` : ''} → ${m._ok === false ? '실패' : '성공'}${m._summary ? `: ${oneLine(m._summary, 100)}` : ''}`, '');
    }
  }
  if (chat.lastError) lines.push(quote(`오류: ${chat.lastError}`), '');
  lines.push('---', '', `_픽셀 데스크탑${version ? ` ${version}` : ''}에서 ${stamp(Date.now())}에 내보냈습니다._`, '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}
