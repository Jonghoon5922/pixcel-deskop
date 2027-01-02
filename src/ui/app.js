// 채팅 화면: 대화와 목록 그리기, 질문 보내기, 첨부, 설정 창(연결·MCP·지침·예약 등). 앱에는 window.pixel(preload.cjs)로 부탁한다.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const ko = (n) => n.toLocaleString('ko');

let state;
let chat = null; // 화면에 보이는 대화 { id, title, folder, messages, usage }
let useFolder = true;
let busy = new Set();
let live = null; // 받는 중인 답변 { text, reasoning, box, think }
let toolRows = new Map(); // 도구 호출 ID → 화면의 줄
// 답변 하나에서 도구를 쓰면 생각 과정·도구 호출·중간 설명을 접히는 묶음 하나에 모은다. 최종 답은 묶음 밖에 둔다
let work = null; // 지금 답변의 작업 묶음 { row, body, tools, fails, start }
let loose = []; // 아직 묶음이 없을 때 그린 생각 과정. 도구를 쓰기 시작하면 묶음으로 옮긴다
let turnStart = 0; // 지금 답변을 시작한 시각(질문을 보낸 때)
let toolArgs = new Map(); // 도구 호출 ID → 입력값

/** IPC 호출. 실패하면 문구를 담은 Error 를 던진다 */
async function ask(name, ...args) {
  const r = await window.pixel[name](...args);
  if (r.error) throw Object.assign(new Error(r.error), { kind: r.kind });
  return r.value;
}

// ---------- 글 그리기 ----------

DOMPurify.addHook('afterSanitizeAttributes', (n) => {
  if (n.tagName === 'A') n.title = n.getAttribute('href') || '';
});
/** 그림을 막는다. 문서에 숨은 지시가 그림 주소에 내용을 실어 밖으로 보낼 수 있기 때문이다 */
const markdown = (text) =>
  DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['img', 'picture', 'source', 'video', 'audio', 'form', 'input', 'button', 'textarea', 'select', 'style', 'details', 'summary'],
    FORBID_ATTR: ['style', 'class', 'id'],
  });

const log = $('log');
const nearEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 90;
/** 사용자가 위로 올려 읽는 중이면 따라 내려가지 않는다 */
function append(node, force) {
  const stick = force || nearEnd();
  log.append(node);
  if (stick) log.scrollTop = log.scrollHeight;
  return node;
}

/** 첨부 하나를 나타내는 조각. 이미지는 미리보기를 불러와 넣는다 */
function attachChip(a, chatId, onRemove) {
  const chip = el(onRemove ? 'span' : 'button', `chip ${a.kind}`);
  if (!onRemove) chip.type = 'button';
  chip.title = a.name;
  if (a.kind === 'image') {
    const img = el('img');
    img.alt = a.name;
    chip.append(img);
    ask('attachThumb', { chat: chatId, id: a.id }).then((src) => { if (src) img.src = src; }, () => {});
  } else chip.append(el('b', '', '문서'));
  chip.append(el('span', 'chip-name', a.name), el('small', '', a.kind === 'image' ? sizeText(a.size) : `${(a.chars || 0).toLocaleString('ko')}자`));
  if (onRemove) {
    const x = el('button', 'chip-x', '×');
    x.type = 'button';
    x.title = '빼기';
    x.onclick = onRemove;
    chip.append(x);
  } else if (a.kind === 'file') chip.onclick = () => ask('attachOpen', { chat: chatId, id: a.id }).catch(() => {});
  return chip;
}
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : n >= 1024 ? `${Math.round(n / 1024)}KB` : `${n}B`);

function addUser(text, blocked, attachments, chatId = chat?.id) {
  const row = el('div', blocked ? 'user blocked' : 'user');
  if (attachments?.length) {
    const files = el('div', 'user-files');
    files.append(...attachments.map((a) => attachChip(a, chatId)));
    row.append(files);
  }
  if (text) row.append(el('p', '', text));
  const edit = el('button', 'quiet edit-q', '고치기');
  edit.type = 'button';
  edit.title = '이 질문을 고쳐서 다시 보냅니다';
  edit.onclick = () => editQuestion(row);
  row.append(edit);
  append(row, true);
  if (blocked) addHookNote(`훅이 이 요청을 막았습니다: ${blocked}`);
}

// ---------- 질문 고치기와 다시 답하기 ----------
// 화면의 n번째 질문 줄이 대화의 n번째 질문이다(훅이 넣은 메시지는 질문 줄로 그리지 않는다)
const turnOf = (row) => [...log.querySelectorAll('.user')].indexOf(row);

/** 질문을 바꿔 다시 보내거나(text) 같은 질문에 새로 답하게 한다. 그 뒤의 대화는 지워지고 화면을 다시 그린다 */
async function resend(turn, text, undo = false) {
  if (!chat?.id || isBusy() || turn < 0) return;
  try {
    const c = await ask('resend', { id: chat.id, turn, undo, ...(text === undefined ? {} : { text }) });
    busy.add(c.id);
    chat = c;
    renderLog();
    undoNotes(c.undone);
    turnStart = Date.now();
    say(text === undefined ? '같은 질문에 다시 답하고 있습니다' : '고친 질문에 답하고 있습니다', 'type');
    state = await ask('state');
  } catch (e) {
    say(e.message, 'stuck', 6000);
  }
  renderChrome();
}

/** 질문 글을 그 자리에서 고치는 칸으로 바꾼다 */
function editQuestion(row) {
  if (isBusy() || row.querySelector('.edit-box')) return;
  const turn = turnOf(row);
  const p = row.querySelector('p');
  const box = el('form', 'edit-box');
  const area = el('textarea');
  area.value = p?.textContent || '';
  area.rows = Math.min(10, Math.max(2, area.value.split('\n').length));
  const later = [...log.querySelectorAll('.user')].length - 1 - turn;
  const note = el('small', '', later > 0 ? `보내면 이 질문 뒤의 대화(질문 ${later}개와 그 답)가 지워집니다.` : '보내면 이 질문의 답을 새로 받습니다.');
  const ok = el('button', 'btn primary', '보내기');
  const cancel = el('button', 'quiet', '취소');
  cancel.type = 'button';
  const row2 = el('div', 'row');
  row2.append(note, cancel, ok);
  box.append(area);
  // 지워질 답이 바꾼 파일이 있으면 함께 되돌릴지 고른다. 고르지 않으면 파일은 그대로 둔다
  const touched = [...new Set((chat.changes || []).filter((c) => c.turn >= turn).flatMap((c) => c.files))];
  const undo = el('input');
  undo.type = 'checkbox';
  if (touched.length) {
    const pick = el('label', 'check undo-pick');
    pick.title = touched.join('\n');
    pick.append(undo, el('span', '', ` 지워지는 답이 바꾼 파일 ${touched.length}개도 바꾸기 전으로 되돌리기`));
    box.append(pick);
  }
  box.append(row2);
  const close = () => {
    box.remove();
    if (p) p.hidden = false;
    row.querySelector('.edit-q').hidden = false;
  };
  cancel.onclick = close;
  box.onsubmit = (e) => {
    e.preventDefault();
    close();
    resend(turn, area.value, undo.checked);
  };
  area.onkeydown = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      box.requestSubmit();
    }
  };
  if (p) p.hidden = true;
  row.querySelector('.edit-q').hidden = true;
  row.append(box);
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

/** 마지막 질문의 답(또는 오류) 아래에만 "다시 답하기"를 둔다 */
function markRetry() {
  for (const b of log.querySelectorAll('.retry, .retry-tail')) b.remove();
  if (!chat?.id || isBusy()) return;
  const lastUser = [...log.querySelectorAll('.user')].at(-1);
  if (!lastUser) return;
  let spot = [...log.querySelectorAll(':scope > .tail, :scope > .problem')].at(-1);
  // 답 없이 멈췄거나 훅이 막았으면 질문 아래에 따로 둔다
  if (!spot || !(lastUser.compareDocumentPosition(spot) & Node.DOCUMENT_POSITION_FOLLOWING)) spot = append(el('div', 'tail retry-tail'));
  // 계획을 내고 기다리는 중이면 그대로 진행하는 단추를 먼저 둔다. 고칠 점이 있으면 입력 칸에 적어 보낸다
  if (chat.planReady && !spot.classList.contains('problem')) {
    const go = el('button', 'btn primary retry plan-go', '이 계획대로 진행');
    go.type = 'button';
    go.title = '계획을 승인하고 실행하게 합니다. 고칠 점이 있으면 입력 칸에 적어 보내세요';
    go.onclick = () => {
      planMode = false;
      syncPlan();
      deliver(chat, '이 계획대로 진행해 주세요.', [], false, false);
    };
    spot.append(go);
  }
  const b = el('button', spot.classList.contains('problem') ? 'btn retry' : 'quiet retry', '다시 답하기');
  b.type = 'button';
  b.title = '같은 질문에 답을 새로 받습니다';
  b.onclick = () => resend(turnOf(lastUser));
  spot.append(b);
}
/** 이번 답변에 적용한 지침 파일과 기억을 알려 준다. 폴더에 있던 지침 파일이 모르게 적용되지 않도록 한다 */
function addContextNote(e) {
  const names = e.files.map((f) => (f === '내 지침' ? f : f.split(/[\\/]/).slice(-2).join('/')));
  const parts = [];
  if (names.length) parts.push(`지침: ${names.join(', ')}${e.cut ? ' (길어서 일부 생략)' : ''}`);
  if (e.memories) parts.push(`기억 ${e.memories}개`);
  const row = el('div', 'ctx-note', parts.join(' · '));
  row.title = [...e.files, ...e.notes].join('\n');
  append(row);
}
/** 앞의 대화를 요약한 자리. 눌러서 요약 내용을 펼쳐 본다 */
function compactNote(summary, before) {
  const box = el('details', 'compact-note');
  box.append(el('summary', '', '✻ 여기까지의 대화를 요약해 두었습니다. 모델은 이 요약과 그 뒤의 대화를 봅니다.'), el('div', 'compact-body', summary || ''));
  if (before) log.insertBefore(box, before);
  else append(box);
  return box;
}
/** 훅이 모델에게 더 하라고 요청했거나 무언가를 막았을 때 보여 준다 */
const addHookNote = (text) => (work ? inWork(el('div', 'hook-note', text)) : append(el('div', 'hook-note', text)));

const seconds = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}분 ${Math.round((ms % 60_000) / 1000)}초` : `${Math.max(1, Math.round(ms / 1000))}초`);
function labelWork(end) {
  const parts = [end && work.start ? `작업 ${seconds(end - work.start)}` : end ? '작업' : '작업 중', `도구 ${work.tools}번`];
  if (work.fails) parts.push(`실패 ${work.fails}`);
  work.row.querySelector('.what').textContent = parts.join(' · ');
  work.row.classList.toggle('bad', work.fails > 0);
}
/** 이번 답변의 작업 묶음. 없으면 만들고, 먼저 그려 둔 생각 과정을 그 안으로 옮긴다 */
function workBody() {
  if (work) return work.body;
  const row = el('details', 'work');
  row.open = Boolean(busy.size && chat?.id && busy.has(chat.id)); // 일하는 동안에는 펼쳐 두고, 끝나면 접는다
  const sum = el('summary');
  sum.append(el('span', 'what', ''));
  const body = el('div', 'work-body');
  row.append(sum, body);
  const first = loose.find((n) => n.isConnected);
  if (first) log.insertBefore(row, first);
  else append(row);
  for (const n of loose) if (n.isConnected) body.append(n);
  loose = [];
  work = { row, body, tools: 0, fails: 0, start: turnStart };
  labelWork();
  return body;
}
function inWork(node) {
  const stick = nearEnd();
  workBody().append(node);
  if (stick) log.scrollTop = log.scrollHeight;
  return node;
}
/** 답변이 끝나면 묶음을 접고 걸린 시간을 적는다 */
function closeWork(end) {
  if (work) {
    labelWork(end || Date.now());
    work.row.open = false;
  }
  work = null;
  loose = [];
}

const LABEL = {
  list_files: (a) => `폴더 보기: ${a.path || '맨 위'}`,
  find_files: (a) => `파일 찾기: ${a.name || ''}`,
  search_text: (a) => `내용 찾기: ${a.query || ''}${a.path ? ` (${a.path})` : ''}`,
  read_document: (a) => `읽기: ${a.path || ''}`,
  write_file: (a) => `파일 쓰기: ${a.path || ''}`,
  edit_file: (a) => `파일 고치기: ${a.path || ''}`,
  run_command: (a) => `명령 실행: ${String(a.command || '').split('\n')[0].slice(0, 60)}`,
  web_fetch: (a) => `웹 가져오기: ${a.url || ''}`,
  run_agent: (a) => `하위 작업: ${a.description || ''}${a.agent && a.agent !== 'general' ? ` (${a.agent})` : ''}`,
  use_skill: (a) => `스킬: ${a.name || ''}${a.file ? ` · ${a.file}` : ''}`,
  save_memory: (a) => `기억하기: ${a.text || ''}`,
  delete_memory: (a) => `기억 지우기: ${a.text || ''}`,
  browser_open: (a) => `브라우저 열기: ${a.url || ''}`,
  browser_read: () => '브라우저 다시 읽기',
  browser_click: (a) => `브라우저 누르기: ${a.element || `${a.ref}번`}`,
  browser_type: (a) => `브라우저 입력: ${a.element || `${a.ref}번`}${a.submit ? ' (Enter)' : ''}`,
  browser_back: () => '브라우저 뒤로',
};
// 무언가를 바꾸거나 밖으로 나가는 내장 도구. 입력값을 펼쳐 볼 수 있게 하고, 캐릭터는 망치질을 한다
const ACTION = new Set(['write_file', 'edit_file', 'run_command', 'web_fetch', 'run_agent', 'browser_open', 'browser_click', 'browser_type', 'browser_back']);
const toolLabel = (name, args, label) => label || (Object.hasOwn(LABEL, name) ? LABEL[name](args || {}) : `알 수 없는 도구: ${name}`);

function addTool(id, name, args, label) {
  const row = el('details', 'tool wait');
  const sum = el('summary');
  sum.append(el('span', 'what', toolLabel(name, args, label)), el('span', 'got', ''));
  // 외부 도구와 작업 도구는 무엇을 넘겼는지도 펼쳐 볼 수 있게 한다
  if ((label || ACTION.has(name)) && args && Object.keys(args).length) row.dataset.args = JSON.stringify(args, null, 1);
  row.append(sum, el('pre'));
  toolRows.set(id, row);
  inWork(row);
  work.tools += 1;
  labelWork();
  return row;
}
function endTool(m) {
  const row = toolRows.get(m.tool_call_id) || addTool(m.tool_call_id, m._name, toolArgs.get(m.tool_call_id), m._label);
  row.className = m._ok ? 'tool' : 'tool fail';
  if (!m._ok && work && work.body.contains(row)) {
    work.fails += 1;
    labelWork();
  }
  row.querySelector('.got').textContent = m._summary || '';
  // 하위 에이전트는 무엇을 했는지 먼저 보여 준다
  const steps = m._steps?.length ? `한 일:\n${m._steps.map((x) => `- ${toolLabel(x.name, x.args, x.label)}${x.summary ? ` (${x.summary})` : ''}`).join('\n')}\n\n` : '';
  row.querySelector('pre').textContent = row.dataset.args ? `입력:\n${row.dataset.args}\n\n${steps}결과:\n${m.content}` : steps + m.content;
}

/** 외부 도구를 실행해도 되는지 묻는다. 모델이 정한 입력값을 빠짐없이 보여 준다 */
/** 내장 작업 도구는 무엇이 바뀌는지 알아보기 쉽게 보여 준다 */
function approvalBody(a) {
  const x = a.args || {};
  if (!a.builtin) return [`${a.server} 서버의 ${a.tool}`, el('pre', '', JSON.stringify(x, null, 2))];
  if (a.tool === 'write_file') return [`파일 만들기(있으면 덮어쓰기): ${x.path}`, el('pre', '', x.content || '(빈 파일)')];
  if (a.tool === 'run_command') return ['열린 폴더에서 이 명령을 실행합니다', el('pre', 'cmd', x.command)];
  if (a.tool === 'web_fetch') return ['이 주소에 접속해 내용을 가져옵니다', el('pre', '', x.url)];
  if (a.tool === 'browser_open') return ['브라우저 창에서 이 주소를 엽니다', el('pre', '', x.url)];
  if (a.tool === 'browser_click') return ['브라우저 창에서 이것을 누릅니다', el('pre', '', `${x.element || ''} (${x.ref}번)`)];
  if (a.tool === 'browser_type') return [`브라우저 창의 입력 칸에 이 글을 넣습니다${x.submit ? '(넣은 뒤 Enter)' : ''}`, el('pre', '', `${x.element || ''} (${x.ref}번)\n${x.text}`)];
  if (a.tool === 'browser_back') return ['브라우저 창에서 이전 페이지로 돌아갑니다', el('pre', '', '뒤로')];
  if (a.tool === 'edit_file') {
    const pre = el('pre', 'diff');
    for (const [cls, mark, text] of [['del', '-', x.old_text], ['add', '+', x.new_text]]) {
      for (const line of String(text ?? '').split('\n')) pre.append(el('span', cls, `${mark} ${line}\n`));
    }
    return [`파일 고치기${x.replace_all ? '(모든 곳)' : ''}: ${x.path}`, pre];
  }
  return [a.tool, el('pre', '', JSON.stringify(x, null, 2))];
}

function addApproval(a) {
  const box = el('div', 'approve');
  box.dataset.id = a.id;
  const [what, body] = approvalBody(a);
  box.append(el('b', '', a.builtin ? '이 작업을 실행할까요?' : '이 도구를 실행할까요?'), el('p', '', a.agent ? `하위 작업 "${a.agent}"의 요청 · ${what}` : what), body);
  const row = el('div', 'row');
  const answers = [['once', '이번만 허용', 'btn primary'], ['always', a.builtin ? '이 도구는 항상 허용' : '항상 허용', 'btn'], ['deny', '거부', 'quiet danger']].filter(([k]) => !(k === 'always' && a.noAlways));
  for (const [answer, text, cls] of answers) {
    const b = el('button', cls, text);
    b.onclick = () => {
      for (const x of row.querySelectorAll('button')) x.disabled = true;
      ask('approve', { id: a.id, answer });
    };
    row.append(b);
  }
  box.append(row);
  append(box, true);
  row.querySelector('button').focus();
}

function addThink(text) {
  const row = el('details', 'think');
  const sum = el('summary');
  sum.append(el('span', '', '생각 과정'));
  row.append(sum, el('pre', '', text));
  if (work) return inWork(row);
  loose.push(row);
  return append(row);
}

function finishAnswer(m, box) {
  if (!m.content) return box?.remove();
  // 도구를 부르며 쓴 중간 설명은 작업 묶음에 넣는다
  if (m.tool_calls) box = inWork(box || el('div', 'answer'));
  else closeWork(m._ts);
  box ||= append(el('div', 'answer'));
  box.innerHTML = markdown(m.content);
  codeCopy(box);
  if (m.tool_calls) return;
  const tail = el('div', 'tail');
  const copy = el('button', 'quiet', '복사');
  copy.onclick = async () => {
    await navigator.clipboard.writeText(m.content);
    copy.textContent = '복사됨';
    setTimeout(() => { copy.textContent = '복사'; }, 1500);
  };
  tail.append(copy);
  if (m._plan) tail.append(el('span', 'plan-mark', '계획'));
  // 연결이 여러 개면 어느 연결이 쓴 답인지 보인다
  if (m._model && state.profiles.length > 1) tail.append(el('span', 'by', m._model));
  if (m._guard?.id) {
    const g = el('span', 'by guard-by', m._guard.rerouted ? `가드가 내부 모델(${m._guard.rerouted})로 돌림` : '가드 경유');
    g.title = `픽셀 가드의 기록 번호: ${m._guard.id}`;
    tail.append(g);
  }
  if (m._stopped) tail.append(el('span', '', '여기서 멈췄습니다'));
  if (m._truncated) tail.append(el('span', '', '서버의 출력 길이 제한으로 잘렸습니다'));
  append(tail);
}

/** 코드 블록마다 복사 단추를 붙인다 */
function codeCopy(box) {
  for (const pre of box.querySelectorAll('pre')) {
    pre.tabIndex = 0;
    const wrap = el('div', 'code');
    pre.replaceWith(wrap);
    const b = el('button', 'quiet code-copy', '복사');
    b.type = 'button';
    b.title = '이 코드를 복사합니다';
    b.onclick = async () => {
      await navigator.clipboard.writeText(pre.textContent.replace(/\n$/, ''));
      b.textContent = '복사됨';
      setTimeout(() => { b.textContent = '복사'; }, 1500);
    };
    wrap.append(pre, b);
  }
}

// ---------- 파일 변경 되돌리기 ----------
// 답이 파일을 만들거나 고쳤으면 그 답 아래에 알리고, 바꾸기 전 상태로 되돌리는 단추를 둔다(chat.changes: [{ turn, files }])

function markChanges() {
  for (const n of log.querySelectorAll('.changes')) n.remove();
  if (!chat?.changes?.length) return;
  const users = [...log.querySelectorAll(':scope > .user')];
  for (const c of chat.changes) {
    if (!users[c.turn]) continue;
    const box = el('div', 'changes');
    const names = c.files.map(baseName);
    const text = el('span', 'what', `바꾼 파일 ${c.files.length}개: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` 외 ${names.length - 3}개` : ''}`);
    text.title = c.files.join('\n');
    const b = el('button', 'quiet undo', '되돌리기');
    b.type = 'button';
    b.title = '이 답이 만들거나 고친 파일을 바꾸기 전 상태로 되돌립니다. 명령 실행으로 바뀐 것은 되돌리지 못합니다';
    b.onclick = () => {
      if (!b.classList.contains('sure')) {
        b.classList.add('sure');
        b.textContent = '정말 되돌리기';
        setTimeout(() => { b.classList.remove('sure'); b.textContent = '되돌리기'; }, 2500);
        return;
      }
      undoTurn(c.turn);
    };
    box.append(text, b);
    // 그 질문의 답이 끝나는 자리(다음 질문 앞)에 둔다
    log.insertBefore(box, users[c.turn + 1] || null);
  }
}

/** 되돌린 결과를 알린다 */
function undoNotes(r) {
  if (!r) return;
  if (r.restored.length) append(el('div', 'ctx-note undo-note', `바꾸기 전으로 되돌렸습니다: ${r.restored.join(', ')}`), true);
  for (const x of r.skipped) append(el('div', 'ctx-note undo-note bad', `되돌리지 않았습니다: ${x.rel} (${x.why})`), true);
}

async function undoTurn(turn) {
  if (!chat?.id || isBusy()) return;
  try {
    const r = await ask('undoChanges', { id: chat.id, turn });
    chat.changes = r.changes;
    markChanges();
    undoNotes(r);
    say(r.restored.length ? `파일 ${r.restored.length}개를 되돌렸습니다` : '되돌린 파일이 없습니다', r.restored.length ? 'flag' : 'stuck', 5000);
  } catch (e) {
    say(e.message, 'stuck', 6000);
  }
}

function addProblem(text) {
  const box = el('div', 'problem', text);
  const again = el('button', 'btn', '설정 열기');
  again.onclick = () => openSettings();
  box.append(el('br'), again);
  append(box, true);
}

/** 처음 쓰는 사람에게 보이는 세 단계. 대화를 한 번이라도 나누면 숨긴다 */
function steps() {
  const done = [state.profiles.length > 0, Boolean(folder()), false];
  const now = done.indexOf(false);
  const list = el('ol', 'steps');
  ['LLM 연결', '폴더 열기 (선택)', '질문하기'].forEach((t, i) => {
    const li = el('li', done[i] ? 'done' : i === now ? 'now' : '', t);
    if (done[i]) li.setAttribute('aria-label', `${t}: 마침`);
    if (i === now) li.setAttribute('aria-current', 'step');
    list.append(li);
  });
  return list;
}

function hello() {
  const box = el('div', 'hello');
  if (!state.chats.length) box.append(steps());
  if (!state.profiles.length) {
    box.append(el('h1', '', '먼저 LLM을 연결해 주세요'), el('p', '', 'vLLM, Ollama처럼 이미 실행 중인 모델의 주소나 업체 API의 주소를 등록하면 바로 쓸 수 있습니다. 준비할 것은 서버 주소와 모델 이름이고, 업체 API라면 API 키도 필요합니다.'));
    const b = el('button', 'btn primary', 'LLM 연결하기');
    b.onclick = () => openSettings();
    box.append(b);
  } else if (!folder()) {
    box.append(el('h1', '', '어떤 폴더를 볼까요?'), el('p', '', '폴더를 열면 안에 있는 PDF, Word, Excel, PowerPoint, 한글, 텍스트 문서를 찾아 읽고 답합니다. 폴더 밖은 보지 않습니다. 폴더 없이 대화만 해도 됩니다.'));
    const b = el('button', 'btn primary', '폴더 열기');
    b.onclick = pickFolder;
    box.append(b);
  } else {
    box.append(el('h1', '', `${baseName(folder())} 폴더를 보고 있어요`), el('p', '', '문서를 찾아 읽고, 어느 파일의 어디에 있는 내용인지 함께 알려 드립니다.'));
    for (const t of ['이 폴더에 어떤 문서가 있는지 정리해 줘', '최근에 작성한 회의록을 찾아서 결정 사항만 뽑아 줘', '규정 문서에서 신청 기한이 있는 항목을 표로 만들어 줘']) {
      const b = el('button', 'try', t);
      b.onclick = () => { $('input').value = t; fit(); $('input').focus(); };
      box.append(b);
    }
  }
  append(box);
}

// ---------- 화면 전체 ----------

const baseName = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const folder = () => (useFolder ? state.lastFolder : null);
const active = () => state.profiles.find((p) => p.id === state.activeProfile);
const isBusy = () => Boolean(chat?.id && busy.has(chat.id));

/** 마지막으로 쓴 때를 짧게: 방금, 12분 전, 3시간 전, 어제, 4일 전, 12월 3일 */
function ago(t, now = Date.now()) {
  const min = Math.floor((now - t) / 60_000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
  if (days <= 0) return `${Math.floor(min / 60)}시간 전`;
  if (days === 1) return '어제';
  if (days < 7) return `${days}일 전`;
  const d = new Date(t);
  return d.getFullYear() === new Date(now).getFullYear() ? `${d.getMonth() + 1}월 ${d.getDate()}일` : `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}

/** 대화 목록의 한 줄. 오른쪽에는 마지막으로 쓴 때가 보이고, 마우스를 올리면 ⋯ 단추가 나와 메뉴(고정, 이름 바꾸기, 보관, 삭제)를 연다 */
let menuFor = null; // 메뉴를 열어 둔 대화 ID
function closeMenu() {
  if (!menuFor) return;
  menuFor = null;
  renderChrome();
}
document.addEventListener('click', (e) => {
  if (menuFor && !e.target.closest?.('.chat .menu, .chat .more')) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && menuFor) closeMenu();
});
$('chats').addEventListener('scroll', closeMenu);
window.addEventListener('resize', closeMenu);

/** 열린 메뉴를 ⋯ 단추 아래에 둔다. 목록에 잘리지 않게 창 기준으로 놓고, 아래에 자리가 없으면 위로 연다 */
function placeMenu() {
  const row = document.querySelector('#chats .chat.menu-open');
  if (!row) return;
  const menu = row.querySelector('.menu');
  const at = row.querySelector('.more').getBoundingClientRect();
  const size = menu.getBoundingClientRect();
  const top = at.bottom + size.height + 8 > innerHeight ? at.top - size.height - 2 : at.bottom + 2;
  menu.style.top = `${Math.max(4, top)}px`;
  menu.style.left = `${Math.max(4, Math.min(at.right - size.width, innerWidth - size.width - 4))}px`;
}

function chatRow(c) {
  const row = el('div', `chat${c.id === chat?.id ? ' on' : ''}${busy.has(c.id) ? ' busy' : ''}${menuFor === c.id ? ' menu-open' : ''}`);
  const open = el('button', 'open', c.title);
  open.title = c.title;
  open.onclick = () => openChat(c.id);
  const change = async (name, arg, done) => {
    menuFor = null;
    try {
      state = await ask(name, arg);
      if (done) say(done, 'idle', 3000);
    } catch (e) {
      say(e.message, 'stuck', 6000);
    }
    renderChrome();
  };
  const item = (cls, text, fn) => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.onclick = fn;
    return b;
  };
  const pin = item('pin', c.pinned ? '고정 해제' : '맨 위에 고정', () => change('pinChat', { id: c.id, on: !c.pinned }));
  const ren = item('ren', '이름 바꾸기', () => {
    menuFor = null;
    renameRow(row, c);
  });
  const arc = item('arc', c.archived ? '보관함에서 꺼내기' : '보관함에 넣기', () => change('archiveChat', { id: c.id, on: !c.archived }, c.archived ? '보관함에서 꺼냈습니다' : '보관함에 넣었습니다'));
  const del = item('del', '삭제', async () => {
    if (!del.classList.contains('sure')) {
      del.classList.add('sure');
      del.textContent = '정말 삭제';
      setTimeout(() => { del.classList.remove('sure'); del.textContent = '삭제'; }, 2500);
      return;
    }
    menuFor = null;
    state = await ask('deleteChat', c.id);
    busy.delete(c.id);
    queued.delete(c.id);
    if (chat?.id === c.id) newChat();
    else renderChrome();
  });
  const menu = el('div', 'menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = menuFor !== c.id;
  menu.append(...(c.archived ? [arc, ren, del] : [pin, ren, arc, del]));
  const more = el('button', 'more', '⋯');
  more.type = 'button';
  more.title = '고정, 이름 바꾸기, 보관, 삭제';
  more.setAttribute('aria-label', `${c.title} 메뉴`);
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', String(menuFor === c.id));
  more.onclick = () => {
    menuFor = menuFor === c.id ? null : c.id;
    renderChrome();
  };
  const when = el('span', 'when', ago(c.updated));
  when.title = new Date(c.updated).toLocaleString('ko', { dateStyle: 'medium', timeStyle: 'short' });
  row.append(open, when, more, menu);
  return row;
}

/** 목록의 한 줄을 이름 칸으로 바꾼다. Enter·칸 밖 누르기는 저장, Esc 는 취소 */
let renaming = null; // 이름을 고치고 있는 대화 ID

function renameRow(row, c) {
  if (renaming) return;
  renaming = c.id;
  const input = el('input', 'rename');
  input.value = c.title;
  input.maxLength = 80;
  input.setAttribute('aria-label', '대화 이름');
  row.classList.add('renaming');
  row.replaceChildren(input);
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const name = input.value.replace(/\s+/g, ' ').trim();
    if (save && name && name !== c.title) {
      try {
        state = await ask('renameChat', { id: c.id, title: name });
        if (chat?.id === c.id) chat.title = name;
        say('대화 이름을 바꿨습니다', 'idle', 3000);
      } catch (e) {
        say(e.message, 'stuck', 6000);
      }
    }
    renaming = null;
    renderChrome();
  };
  input.onkeydown = (e) => {
    if (e.isComposing) return; // 한글 조합 중의 Enter 는 넘긴다
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  };
  input.onblur = () => finish(true);
  input.focus();
  input.select();
}

const NO_FOLDER = '';
/** 대화 목록: 프로젝트(대화를 나눈 폴더)별로 묶는다. 최근에 쓴 프로젝트가 위에 오고, 머리를 눌러 접는다 */
function renderChats(nav) {
  // 고정한 대화는 맨 위에 둔다
  const archived = state.chats.filter((c) => c.archived);
  const pinned = state.chats.filter((c) => c.pinned && !c.archived);
  const rest = state.chats.filter((c) => !c.pinned && !c.archived);
  if (pinned.length) {
    nav.append(el('h3', 'pinned', '고정'));
    for (const c of pinned) nav.append(chatRow(c));
  }
  const groups = new Map();
  for (const c of rest) {
    const key = c.folder || NO_FOLDER;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  // 폴더 없이 나눈 대화는 맨 아래에 둔다
  const keys = [...groups.keys()].sort((x, y) => (x === NO_FOLDER) - (y === NO_FOLDER));
  const folded = new Set(state.foldedGroups || []);
  for (const key of keys) {
    const list = groups.get(key);
    const shut = folded.has(key);
    const live = list.filter((c) => busy.has(c.id)).length;
    const line = el('div', 'group-line');
    const head = el('button', `group${shut ? ' shut' : ''}`);
    head.append(el('span', 'name', key ? baseName(key) : '폴더 없이 나눈 대화'), el('span', 'n', live && shut ? `${list.length} · 일하는 중 ${live}` : String(list.length)));
    head.title = key || '폴더를 열지 않고 나눈 대화';
    head.setAttribute('aria-expanded', String(!shut));
    head.onclick = async () => {
      state = await ask('foldGroup', { key, folded: !shut });
      renderChrome();
    };
    // 이 프로젝트(폴더)에서 바로 새 대화를 시작한다
    const add = el('button', 'group-new', '＋');
    add.title = key ? `${baseName(key)}에서 새 대화` : '폴더 없이 새 대화';
    add.setAttribute('aria-label', add.title);
    add.onclick = async () => {
      try {
        if (key) state = await ask('useFolder', key);
        useFolder = Boolean(key);
        newChat();
      } catch (e) {
        say(e.message, 'stuck', 6000);
      }
    };
    line.append(head, add);
    nav.append(line);
    if (!shut) for (const c of list) nav.append(chatRow(c));
  }
  // 보관함: 맨 아래에 접어 둔다. 지금 보는 대화가 보관함에 있으면 펴 둔다
  if (archived.length) {
    const openBox = showArchive || archived.some((c) => c.id === chat?.id || c.id === menuFor);
    const head = el('button', `group archive${openBox ? '' : ' shut'}`);
    head.append(el('span', 'name', '보관함'), el('span', 'n', String(archived.length)));
    head.title = '보관한 대화. 찾기에는 그대로 나옵니다';
    head.setAttribute('aria-expanded', String(openBox));
    head.onclick = () => {
      showArchive = !openBox;
      renderChrome();
    };
    nav.append(head);
    if (openBox) for (const c of archived) nav.append(chatRow(c));
  }
}
let showArchive = false;

// ---------- 대화 찾기 ----------
// 왼쪽 위 칸에 적으면 목록 대신 찾은 대화를 보여 준다. 고르면 그 대화를 열고 찾은 낱말을 칠한다

let finding = { q: '', hits: [], terms: [] };
const termsOf = (q) => [...new Set(q.toLowerCase().replace(/\s+/g, ' ').trim().split(' ').filter(Boolean))].slice(0, 8);

/** 글에서 낱말을 <mark> 로 칠한 조각들(innerHTML 을 쓰지 않는다) */
function marked_(text, terms) {
  const frag = document.createDocumentFragment();
  const low = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    let at = -1;
    let len = 0;
    for (const t of terms) {
      const j = low.indexOf(t, i);
      if (j >= 0 && (at < 0 || j < at || (j === at && t.length > len))) {
        at = j;
        len = t.length;
      }
    }
    if (at < 0) break;
    if (at > i) frag.append(text.slice(i, at));
    frag.append(el('mark', '', text.slice(at, at + len)));
    i = at + len;
  }
  if (i < text.length) frag.append(text.slice(i));
  return frag;
}

/** 찾는 범위: 폴더(프로젝트)를 열어 두었으면 그 프로젝트의 대화에서 먼저 찾는다 */
let findAll = false;
const findHere = () => Boolean(folder()) && !findAll;
function findScope() {
  const box = el('div', 'seg find-scope');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', '찾는 범위');
  for (const [all, text] of [[false, '이 프로젝트'], [true, '전체']]) {
    const b = el('button', '', text);
    b.type = 'button';
    b.dataset.scope = all ? 'all' : 'here';
    b.setAttribute('aria-pressed', String(findAll === all));
    if (!all) b.title = folder();
    b.onclick = () => {
      findAll = all;
      runFind();
    };
    box.append(b);
  }
  return box;
}

function renderFound(nav) {
  if (folder()) nav.append(findScope());
  if (!finding.hits.length) {
    nav.append(el('p', 'empty-list', `"${finding.q}"이(가) 들어 있는 대화가 ${finding.here ? '이 프로젝트에 ' : ''}없습니다.`));
    return;
  }
  nav.append(el('h3', '', `찾은 대화 ${finding.hits.length}개`));
  for (const h of finding.hits) {
    const row = el('button', `found-row${h.id === chat?.id ? ' on' : ''}`);
    row.type = 'button';
    const title = el('b');
    title.append(marked_(h.title || '(제목 없음)', finding.terms));
    const snip = el('span');
    if (h.role !== 'title') snip.append(marked_(h.snippet, finding.terms));
    const when = new Date(h.updated).toLocaleDateString('ko', { month: 'short', day: 'numeric' });
    // 전체에서 찾을 때는 어느 프로젝트의 대화인지도 보인다
    const where = `${!finding.here && h.folder ? ` · ${baseName(h.folder)}` : ''}${h.archived ? ' · 보관함' : ''}`;
    row.append(title, snip, el('small', '', `${when}${h.hits ? ` · ${h.hits}곳` : ''}${where}`));
    row.onclick = () => openFound(h);
    nav.append(row);
  }
}

let findTimer = 0;
async function runFind() {
  const q = $('chat-search').value.trim();
  const terms = termsOf(q);
  if (!terms.length) {
    finding = { q: '', hits: [], terms: [] };
    unmark();
    return renderChrome();
  }
  const here = findHere();
  const hits = await ask('searchChats', { q, here }).catch(() => []);
  if ($('chat-search').value.trim() !== q) return; // 그사이 더 적었다
  finding = { q, hits, terms, here };
  renderChrome();
}
$('chat-search').oninput = () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(runFind, 150);
};
$('chat-search').onkeydown = (e) => {
  if (e.key === 'Escape') {
    $('chat-search').value = '';
    runFind();
    input.focus();
  } else if (e.key === 'Enter' && finding.hits.length) {
    e.preventDefault();
    openFound(finding.hits.find((h) => h.id !== chat?.id) || finding.hits[0]);
  }
};
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    $('chat-search').focus();
    $('chat-search').select();
  }
});

/** 찾은 대화를 열고, 낱말이 든 질문과 답을 칠한 뒤 가장 잘 맞는 곳으로 내린다 */
async function openFound(h) {
  await openChat(h.id);
  const terms = finding.terms;
  let best = null;
  let score = 0;
  for (const node of log.querySelectorAll(':scope > .user p, :scope > .answer')) {
    const low = node.textContent.toLowerCase();
    const n = terms.filter((t) => low.includes(t)).length;
    if (!n) continue;
    node.classList.add('found');
    markIn(node, terms);
    if (n > score) {
      best = node;
      score = n;
    }
  }
  best?.scrollIntoView({ block: 'center' });
}

/** 그려 둔 글 안의 낱말을 칠한다(글자 마디만 바꾸고 구조는 그대로 둔다) */
function markIn(root, terms) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walk.nextNode()) nodes.push(walk.currentNode);
  for (const t of nodes) {
    const low = t.nodeValue.toLowerCase();
    if (!terms.some((x) => low.includes(x)) || t.parentElement.closest('mark')) continue;
    t.replaceWith(marked_(t.nodeValue, terms));
  }
}
function unmark() {
  for (const m of log.querySelectorAll('mark')) m.replaceWith(m.textContent);
  for (const n of log.querySelectorAll('.found')) {
    n.classList.remove('found');
    n.normalize();
  }
}

// ---------- 내보내기 ----------

$('export').onclick = async () => {
  if (!chat?.id) return;
  try {
    const r = await ask('exportChat', chat.id);
    if (!r) return;
    const name = r.path.split(/[\\/]/).pop();
    say(`대화를 내보냈습니다: ${name}`, 'flag', 6000);
    const note = el('div', 'ctx-note', `내보냈습니다: ${r.path} `);
    const show = el('button', 'quiet', '폴더에서 보기');
    show.type = 'button';
    show.onclick = () => ask('showFile').catch(() => {});
    note.append(show);
    append(note, true);
  } catch (e) {
    say(`내보내지 못했습니다: ${e.message}`, 'stuck', 8000);
  }
};

function renderChrome() {
  const nav = $('chats');
  // 이름을 고치는 동안에는 목록을 다시 그리지 않는다(적던 글이 사라지지 않게)
  if (!renaming) {
    nav.replaceChildren();
    if (finding.q) renderFound(nav);
    else {
      renderChats(nav);
      if (!state.chats.length) nav.append(el('p', 'empty-list', '나눈 대화가 여기에 쌓입니다.'));
    }
    placeMenu();
  }

  const ctx = $('context');
  const ctxParts = [];
  if (state.hasInstructions) ctxParts.push('내 지침 있음');
  ctxParts.push(state.memoryCount < 0 ? '기억 꺼짐' : `기억 ${state.memoryCount}개`);
  ctx.replaceChildren(el('b', '', '지침과 기억'), el('span', '', ctxParts.join(' · ')));

  const sched = $('sched');
  sched.replaceChildren(el('b', '', '예약 실행'), el('span', '', state.scheduleCount ? `켜진 예약 ${state.scheduleCount}개` : '눌러서 만들기'));

  const tools = $('tools');
  const parts = [];
  if (state.mcpCount) parts.push(`MCP ${state.mcpCount}개 중 ${state.mcpReady}개 연결됨`);
  if (state.hookCount) parts.push(`훅 ${state.hookCount}개`);
  tools.replaceChildren(el('b', '', '도구와 훅'), el('span', '', parts.join(' · ') || '눌러서 추가하기'));

  guardBadge();
  const p = active();
  const server = $('server');
  server.replaceChildren(el('b', '', p ? p.name : 'LLM 연결 안 됨'));
  if (p) {
    server.append(el('span', '', `${new URL(p.baseUrl).host}${p.local ? ' (이 PC)' : ''}`));
    if (p.caps && !p.caps.tools) server.append(el('span', 'warn', '채팅만 가능 (도구 호출 안 됨)'));
  } else server.append(el('span', '', '눌러서 연결하기'));

  $('folder').textContent = folder() ? `폴더: ${baseName(folder())}` : '폴더 열기';
  $('folder').title = folder() || '';
  $('folder-off').hidden = !folder();
  $('folder').disabled = $('folder-off').disabled = isBusy();
  const u = chat?.usage;
  // 문맥 사용량: 마지막 요청이 차지한 크기를 문맥 길이에 견준다. 요약 기준에 가까워지면 색으로 알린다
  const full = p?.contextTokens || 0;
  const pct = chat?.context && full ? Math.min(100, Math.max(1, Math.round((chat.context / full) * 100))) : 0;
  const at = p && p.autoCompact !== false ? p.compactAt || 45 : 0;
  $('usage').textContent = u?.input ? `${pct ? `문맥 ${pct}% · ` : ''}입력 ${ko(u.input)} · 출력 ${ko(u.output)} 토큰` : '';
  $('usage').title = pct ? `지금 대화가 문맥 길이 ${ko(full)} 토큰 중 ${ko(chat.context)} 토큰을 차지합니다.${at ? ` ${at}%를 넘으면 앞부분을 자동으로 요약합니다.` : ' 자동 요약은 꺼져 있습니다.'}` : '';
  $('usage').classList.toggle('near', Boolean(pct && at && pct >= at * 0.8));
  // 연결이 여러 개면 여기서 바로 바꾼다. 다음 질문부터 고른 연결이 답한다
  const pick = $('model-pick');
  pick.hidden = state.profiles.length < 2;
  if (!pick.hidden && document.activeElement !== pick) {
    pick.replaceChildren(...state.profiles.map((x) => {
      const o = el('option', '', x.name);
      o.value = x.id;
      return o;
    }));
    pick.value = state.activeProfile || '';
  }
  syncPlan();
  $('compact').hidden = !chat || chat.messages.filter((m) => m.role === 'user').length < 2;
  $('export').hidden = !chat?.id;
  $('compact').disabled = isBusy();
  document.body.classList.toggle('busy-chat', isBusy()); // 답하는 동안은 질문 고치기를 숨긴다
  syncSubmit();
  renderQueued();
}

/** 보내기 단추의 글: 답하는 동안 적은 것이 있으면 "다음에 보내기", 없으면 "멈추기" */
function syncSubmit() {
  const typed = Boolean($('input').value.trim() || pending.length);
  $('submit').textContent = isBusy() ? (typed ? '다음에 보내기' : '멈추기') : '보내기';
  $('submit').title = isBusy() && typed ? '지금 답이 끝나면 이어서 보냅니다' : '';
  $('submit').classList.toggle('primary', !isBusy() || typed);
}

$('model-pick').onchange = async () => {
  try {
    state = await ask('selectProfile', $('model-pick').value);
    say(`다음 질문부터 ${active()?.name || ''} 연결이 답합니다`, 'idle', 4000);
  } catch (e) {
    say(e.message, 'stuck', 6000);
  }
  $('model-pick').blur();
  renderChrome();
};

// ---------- 계획 먼저 보기 ----------
// 켜 두면 보낸 질문에 픽셀이 읽기만 하고 계획을 낸다. "이 계획대로 진행"을 누르면 꺼지고 실행한다

let planMode = false;
function syncPlan() {
  const b = $('plan');
  b.setAttribute('aria-pressed', String(planMode));
  b.classList.toggle('on', planMode);
  $('input').placeholder = planMode ? '무엇을 계획할까요? (파일을 바꾸지 않고 계획만 냅니다)' : '무엇을 도와드릴까요?';
}
$('plan').onclick = () => {
  planMode = !planMode;
  syncPlan();
  syncSubmit();
  $('input').focus();
};

// ---------- 글자 크기 ----------
// Ctrl 과 +, -, 0 또는 Ctrl 과 마우스 휠로 창 전체의 글자 크기를 바꾼다

let zooming = false;
async function zoom(dir) {
  if (zooming) return;
  zooming = true;
  try {
    const z = await ask('zoom', dir);
    say(`글자 크기 ${Math.round(z * 100)}%`, 'idle', 2500);
  } catch { /* 창이 닫히는 중이다 */ }
  zooming = false;
}
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const dir = e.key === '=' || e.key === '+' ? 1 : e.key === '-' || e.key === '_' ? -1 : e.key === '0' ? 0 : null;
  if (dir === null) return;
  e.preventDefault();
  zoom(dir);
});
document.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoom(e.deltaY < 0 ? 1 : -1);
}, { passive: false });

function renderLog() {
  log.replaceChildren();
  toolRows = new Map();
  toolArgs = new Map();
  live = null;
  work = null;
  loose = [];
  if (!chat?.messages.length) return hello();
  chat.messages.forEach((m, i) => {
    if (i && i === chat.compact?.upto) compactNote(chat.compact.summary);
    drawMessage(m);
  });
  if (!isBusy()) closeWork(chat.messages.at(-1)?._ts);
  if (chat.lastError) addProblem(chat.lastError);
  markRetry();
  markChanges();
  log.scrollTop = log.scrollHeight;
}

function drawMessage(m) {
  if (m.role === 'user' && m._hook) return addHookNote(m.content);
  if (m.role === 'user') {
    closeWork();
    turnStart = m._ts || 0;
    return addUser(m.content, m._blocked, m._attachments);
  }
  if (m.role === 'tool') return endTool(m);
  for (const c of m.tool_calls || []) {
    try { toolArgs.set(c.id, JSON.parse(c.function.arguments)); } catch { /* 표시만 비운다 */ }
  }
  if (m._reasoning) addThink(m._reasoning);
  finishAnswer(m);
}

function say(text, move, ms) {
  $('status').textContent = text;
  Crew.set(move, ms);
  clearTimeout(say.timer);
  if (ms) say.timer = setTimeout(() => { $('status').textContent = ''; }, ms);
}

function newChat() {
  chat = null;
  renderChrome();
  renderLog();
  say('', 'idle');
  $('input').focus();
}

async function openChat(id) {
  const c = await ask('openChat', id);
  state = await ask('state');
  chat = c;
  useFolder = Boolean(c.folder) && c.folder === state.lastFolder;
  if (c.running) busy.add(id);
  renderLog();
  renderChrome();
  if (queued.has(id) && !isBusy()) restoreQueued(id);
  for (const a of c.approvals || []) addApproval(a);
  if (c.approvals?.length) say('승인을 기다리고 있습니다', 'bell');
  else if (isBusy()) say('답변을 작성하고 있습니다', 'type');
  else say('', 'idle');
}

async function pickFolder() {
  const f = await ask('pickFolder');
  if (!f) return;
  state.lastFolder = f;
  useFolder = true;
  renderChrome();
  if (!chat) renderLog();
}

// ---------- 보내기와 받기 ----------

const input = $('input');
function fit() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
}

let sending = false;
async function submit() {
  const text = input.value.trim();
  if (isBusy()) {
    // 답하는 동안 적은 질문은 맡아 두었다가 답이 끝나면 보낸다. 적은 것이 없으면 멈춘다
    if (!text && !pending.length) return ask('stop', chat.id);
    if (queued.has(chat.id)) return say('미리 적어 둔 질문이 이미 있습니다. 취소한 뒤에 다시 적어 주세요', 'stuck', 5000);
    queued.set(chat.id, { text, files: pending, plan: planMode });
    pending = [];
    renderAttached();
    input.value = '';
    fit();
    $('slash').hidden = true;
    return renderChrome();
  }
  if ((!text && !pending.length) || sending) return;
  $('slash').hidden = true;
  if (!active()) return openSettings();
  await deliver(chat, text, pending, true, planMode);
}

/** 질문을 보낸다. fromInput 이면 입력 칸에서 보낸 것(끝나면 칸을 비운다), 아니면 미리 적어 둔 질문이다 */
async function deliver(here, text, files, fromInput, plan = false) {
  sending = true;
  try {
    const r = await ask('send', { id: here?.id, text, useFolder: Boolean(folder()), keepFolder: !fromInput, files: files.map((a) => a.id), plan });
    if (fromInput) {
      pending = [];
      renderAttached();
    }
    busy.add(r.id);
    // 보내는 사이에 다른 대화로 옮겼으면 화면은 그대로 둔다
    if (chat === here) {
      if (!chat) {
        chat = { id: r.id, title: r.title, folder: r.folder, messages: [], usage: null };
        log.replaceChildren();
      }
      log.querySelectorAll('.problem').forEach((n) => n.remove());
      closeWork();
      turnStart = Date.now();
      chat.planReady = false;
      markRetry();
      addUser(text, null, files, r.id);
      if (fromInput) {
        input.value = '';
        fit();
      }
      say(plan ? '계획을 세우고 있습니다' : '답변을 생각하고 있습니다', 'type');
    }
    state = await ask('state');
    return true;
  } catch (e) {
    if (chat === here) {
      addProblem(e.message);
      say('보내지 못했습니다', 'stuck', 5000);
    }
    return false;
  } finally {
    sending = false;
    renderChrome();
  }
}

// ---------- 다음 질문 미리 적기 ----------
// 답하는 동안 보낸 질문은 대화마다 하나씩 맡아 둔다. 답이 잘 끝나면 이어서 보내고, 멈췄거나 문제가 생겼으면 입력 칸에 돌려놓는다

const queued = new Map(); // 대화 ID → { text, files }

function renderQueued() {
  const box = $('queued');
  const q = chat?.id ? queued.get(chat.id) : null;
  box.hidden = !q;
  box.replaceChildren();
  if (!q) return;
  const what = q.text || q.files.map((a) => a.name).join(', ');
  const text = el('span', 'what', what.length > 80 ? `${what.slice(0, 80)}…` : what);
  text.title = what;
  const cancel = el('button', 'quiet', '취소');
  cancel.type = 'button';
  cancel.title = '보내지 않고 입력 칸에 돌려놓습니다';
  cancel.onclick = () => restoreQueued(chat.id);
  box.append(el('b', '', `${isBusy() ? '답이 끝나면 보냅니다' : '미리 적은 질문'}${q.plan ? ' (계획 먼저)' : ''}`), text, cancel);
}

/** 맡아 둔 질문을 입력 칸에 돌려놓는다(칸에 적던 글이 있으면 그 앞에 붙인다) */
function restoreQueued(id) {
  const q = queued.get(id);
  if (!q || chat?.id !== id) return;
  queued.delete(id);
  input.value = [q.text, input.value].filter(Boolean).join('\n');
  pending = [...q.files, ...pending];
  renderAttached();
  fit();
  renderChrome();
  input.focus();
}

/** 답이 끝난 대화에 맡아 둔 질문이 있으면 처리한다 */
async function afterEnd(e) {
  const q = queued.get(e.chat);
  if (!q) return;
  const here = chat?.id === e.chat;
  if (e.status !== 'done') {
    // 다른 대화를 보고 있으면 맡아 두었다가 그 대화를 열 때 돌려놓는다
    if (here) {
      restoreQueued(e.chat);
      say('답이 끝나지 않아, 미리 적은 질문을 입력 칸에 돌려놓았습니다', 'stuck', 6000);
    }
    return;
  }
  queued.delete(e.chat);
  if (here) {
    if (!(await deliver(chat, q.text, q.files, false, q.plan))) {
      queued.set(e.chat, q);
      restoreQueued(e.chat);
    }
    return;
  }
  try {
    await ask('send', { id: e.chat, text: q.text, keepFolder: true, files: q.files.map((a) => a.id), plan: q.plan });
    busy.add(e.chat);
    state = await ask('state');
  } catch {
    queued.set(e.chat, q);
  }
  renderChrome();
}

let frame = 0;
function paintLive() {
  frame = 0;
  if (!live) return;
  const stick = nearEnd();
  if (live.reasoning) {
    live.think ||= addThink('');
    live.think.querySelector('pre').textContent = live.reasoning;
  }
  if (live.text) {
    live.box ||= append(el('div', 'answer'));
    live.box.innerHTML = markdown(live.text);
  }
  if (stick) log.scrollTop = log.scrollHeight;
}

window.pixel.onAgent(async (e) => {
  if (e.type === 'title') {
    // 모델이 지은 제목을 목록에 반영한다
    state = await ask('state');
    if (chat?.id === e.chat) chat.title = e.title;
    return renderChrome();
  }
  if (e.type === 'end') {
    busy.delete(e.chat);
    state = await ask('state');
  }
  if (e.chat !== chat?.id) {
    if (e.type === 'end') {
      renderChrome();
      afterEnd(e);
    }
    return;
  }
  if (e.type === 'delta') {
    live ||= { text: '', reasoning: '' };
    live.text += e.text;
    live.reasoning += e.reasoning;
    $('status').textContent = live.text ? '답변을 쓰고 있습니다' : '생각하고 있습니다';
    // 조각마다 다시 그리지 않고 화면 주기에 맞춘다
    frame ||= requestAnimationFrame(paintLive);
  } else if (e.type === 'message' && e.message.role === 'user') {
    addHookNote(e.message.content);
    say('훅의 요청으로 이어서 작업합니다', 'type');
  } else if (e.type === 'message') {
    cancelAnimationFrame(frame);
    paintLive();
    if (e.message._reasoning && !live?.think) addThink(e.message._reasoning);
    finishAnswer(e.message, live?.box);
    live = null;
  } else if (e.type === 'sub-step') {
    const row = toolRows.get(e.parent);
    const what = toolLabel(e.name, e.args, e.label);
    if (row) row.querySelector('.got').textContent = `→ ${what}`;
    say(`하위 작업: ${what}`, 'type');
  } else if (e.type === 'compact') {
    if (e.phase === 'start') say('앞의 대화를 요약하고 있습니다', 'type');
    else if (e.phase === 'end') {
      chat.compact = { summary: e.summary, upto: e.upto };
      // 자동 요약은 방금 보낸 질문 앞에서 자른다
      compactNote(e.summary, e.trigger === 'auto' ? [...log.querySelectorAll('.user')].at(-1) : null);
      say(`앞의 대화(메시지 ${e.count}개)를 요약했습니다`, 'flag', 4000);
    } else if (e.phase === 'error') append(el('div', 'ctx-note', `대화를 요약하지 못해 오래된 메시지를 빼고 이어 갑니다: ${e.error}`));
  } else if (e.type === 'skill') {
    append(el('div', 'ctx-note', `스킬 적용: ${e.name}`));
  } else if (e.type === 'context') {
    addContextNote(e);
  } else if (e.type === 'tool-start') {
    addTool(e.id, e.name, e.args, e.label);
    say(toolLabel(e.name, e.args, e.label), e.label || ACTION.has(e.name) ? 'hammer' : 'search');
  } else if (e.type === 'approval') {
    addApproval(e);
    say('실행해도 되는지 기다리고 있습니다', 'bell');
  } else if (e.type === 'approval-end') {
    log.querySelector(`.approve[data-id="${CSS.escape(e.id)}"]`)?.remove();
    if (e.answer === 'once' || e.answer === 'always') say('도구를 실행하고 있습니다', 'hammer');
  } else if (e.type === 'tool-end') {
    endTool(e.message);
    say('찾은 내용을 확인하고 있습니다', 'type');
  } else if (e.type === 'end') {
    live = null;
    closeWork();
    if (e.usage) chat.usage = e.usage;
    if (e.context) chat.context = e.context;
    if (e.changes) chat.changes = e.changes;
    chat.planReady = Boolean(e.plan);
    if (e.plan) [...log.querySelectorAll(':scope > .tail')].at(-1)?.append(el('span', 'plan-mark', '계획'));
    if (e.status === 'error' && e.blocked) {
      [...log.querySelectorAll('.user')].at(-1)?.classList.add('blocked');
      addHookNote(`훅이 이 요청을 막았습니다: ${e.blocked}`);
      say('훅이 요청을 막았습니다', 'stuck', 6000);
    } else if (e.status === 'error') {
      addProblem(e.error);
      say('문제가 생겼습니다', 'stuck', 8000);
    } else if (e.status === 'stopped') say('멈췄습니다', 'idle');
    else if (e.status === 'limit') say('도구 호출 한도에 닿아 여기까지 확인했습니다', 'flag', 6000);
    else if (e.status === 'hook-stop') {
      addHookNote(`훅이 작업을 멈췄습니다: ${e.reason || ''}`);
      say('훅이 작업을 멈췄습니다', 'stuck', 6000);
    } else if (e.status === 'bad-tools') say('모델이 도구를 잘못 호출해 확인을 마치지 못했습니다', 'stuck', 8000);
    else if (e.plan) say('계획을 냈습니다. 그대로 진행할지 정해 주세요', 'flag', 6000);
    else say('다 했습니다', 'flag', 4000);
    renderChrome();
    markRetry();
    markChanges();
    afterEnd(e);
  }
});

$('composer').onsubmit = (e) => { e.preventDefault(); submit(); };

// ---------- 첨부 ----------
// 단추로 고르거나, 창에 끌어 놓거나, 입력 칸에 붙여 넣는다. 보내기 전까지는 입력 칸 위에 조각으로 보인다

let pending = [];
function renderAttached() {
  const box = $('attached');
  syncSubmit();
  box.hidden = !pending.length;
  box.replaceChildren(...pending.map((a) => attachChip(a, null, () => {
    pending = pending.filter((x) => x !== a);
    ask('attachRemove', a.id).catch(() => {});
    renderAttached();
  })));
}
async function addAttached(job) {
  say('파일을 붙이고 있습니다', 'type');
  try {
    const r = await job;
    pending = [...pending, ...r.added];
    renderAttached();
    if (r.errors.length) say(r.errors.join('\n'), 'stuck', 8000);
    else if (r.added.length) say(`${r.added.length}개를 붙였습니다`, 'idle', 3000);
    else say('', 'idle');
  } catch (e) {
    say(e.message, 'stuck', 8000);
  }
  input.focus();
}
$('attach').onclick = () => addAttached(ask('attachPick'));
document.addEventListener('dragover', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files') || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  document.body.classList.add('dropping');
});
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', (e) => {
  document.body.classList.remove('dropping');
  if (!e.dataTransfer?.files.length || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  addAttached(ask('attachFiles', e.dataTransfer.files));
});
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  // 탐색기에서 복사한 파일은 경로로, 화면 캡처처럼 경로가 없는 이미지는 내용으로 붙인다
  addAttached((async () => {
    const byPath = await ask('attachFiles', files);
    const rest = files.filter((f) => f.type.startsWith('image/'));
    if (byPath.added.length || byPath.errors.length || !rest.length) return byPath;
    const out = { added: [], errors: [] };
    for (const f of rest) {
      const ext = f.type.split('/')[1] === 'jpeg' ? 'jpg' : f.type.split('/')[1];
      const r = await ask('attachData', { name: f.name && f.name !== 'image.png' ? f.name : `붙여넣은 이미지.${ext}`, data: new Uint8Array(await f.arrayBuffer()) });
      out.added.push(...r.added);
      out.errors.push(...r.errors);
    }
    return out;
  })());
});
// ---------- / 로 스킬 고르기 ----------

let skillCache = { at: 0, list: [] };
async function userSkills() {
  if (Date.now() - skillCache.at > 5000) skillCache = { at: Date.now(), list: (await ask('skillState')).skills.filter((x) => x.enabled && x.user) };
  return skillCache.list;
}
async function showSlash() {
  const box = $('slash');
  const m = /^\/([a-z0-9-]*)$/.exec(input.value);
  if (!m) return (box.hidden = true);
  const hits = (await userSkills()).filter((x) => x.name.startsWith(m[1])).slice(0, 8);
  box.replaceChildren();
  for (const x of hits) {
    const b = el('button', 'quiet');
    b.type = 'button';
    b.setAttribute('role', 'option');
    b.append(el('b', '', `/${x.name}`), el('span', '', x.description));
    b.onclick = () => pickSlash(x.name);
    box.append(b);
  }
  if (!hits.length) box.append(el('p', 'note', m[1] ? '맞는 스킬이 없습니다.' : '등록된 스킬이 없습니다. 도구와 훅 창에서 스킬 폴더를 열어 추가하세요.'));
  box.hidden = false;
}
function pickSlash(name) {
  input.value = `/${name} `;
  $('slash').hidden = true;
  input.focus();
  fit();
}

input.oninput = () => {
  fit();
  showSlash();
  syncSubmit();
};
input.onkeydown = (e) => {
  if (e.key === 'Tab' && !$('slash').hidden) {
    const first = $('slash').querySelector('button');
    if (first) {
      e.preventDefault();
      first.click();
    }
    return;
  }
  if (e.key === 'Escape') $('slash').hidden = true;
  // 한글을 조합하는 중의 Enter 는 글자를 확정하는 키다
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  // 답하는 동안의 Enter 는 적은 것이 있을 때만 받는다(맡아 두었다가 답이 끝나면 보낸다). 빈 칸의 Enter 로 답을 멈추지는 않는다
  if (!isBusy() || input.value.trim() || pending.length) submit();
};
$('new-chat').onclick = newChat;
$('folder').onclick = pickFolder;
$('compact').onclick = async () => {
  if (!chat?.id || isBusy()) return;
  const id = chat.id;
  busy.add(id);
  renderChrome();
  try {
    const r = await ask('compact', { id });
    if (!r) say('요약할 만큼 앞의 대화가 없습니다', 'idle', 4000);
    else if (r.stopped) say('요약을 멈췄습니다', 'idle', 4000);
  } catch (e) {
    say(`요약하지 못했습니다: ${e.message}`, 'stuck', 8000);
  } finally {
    busy.delete(id);
    renderChrome();
  }
};
$('folder-off').onclick = () => { useFolder = false; renderChrome(); if (!chat) renderLog(); };
log.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  ask('openLink', a.href);
});

// ---------- 연결 설정 ----------

const dlg = $('settings');
let editing = null; // 고치는 중인 등록 정보. 새로 만들면 null
let caps = null; // 지금 입력값으로 시험한 결과

const draft = () => ({ id: editing?.id, kind: $('f-kind').value, baseUrl: $('f-url').value, apiKey: $('f-key').value, model: $('f-model').value.trim(), contextTokens: $('f-ctx').value, name: $('f-name').value, autoCompact: $('f-autocompact').checked, autoTitle: $('f-autotitle').checked, compactAt: $('f-compact-at').value, guard: $('f-guard').checked, caps });

function result(text, kind = '') {
  $('result').hidden = !text;
  $('result').className = `result ${kind}`;
  $('result').textContent = text;
}

function showCaps(c) {
  if (!c) return result('');
  if (c.tools) return result(`연결되었습니다. 도구 호출도 됩니다.${c.streamTools ? '' : '\n이 서버는 도구를 쓸 때 답변이 한 번에 나타납니다.'}`);
  result(`채팅은 되지만 도구 호출이 되지 않아 문서를 읽을 수 없습니다.\n${c.toolNote}`, 'bad');
}

function urlNote() {
  const v = $('f-url').value.trim();
  let text = '';
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(v) ? v : `http://${v}`);
    const local = /^(localhost|127\..*|\[::1\])$/.test(u.hostname);
    if (v && !local) text = `대화와 읽은 문서의 내용이 ${u.hostname} 서버로 전송됩니다.${u.protocol === 'http:' ? ' http 연결은 암호화되지 않으므로 믿을 수 있는 네트워크에서만 사용하세요.' : ''}`;
    if (editing?.hasKey && !$('f-key').value && new URL(editing.baseUrl).origin !== u.origin) text += ' 서버가 바뀌었으므로 API 키를 다시 넣어야 합니다.';
  } catch { /* 입력하는 중이다 */ }
  $('url-note').hidden = !text;
  $('url-note').textContent = text;
}

function fill(p) {
  editing = p || null;
  caps = p?.caps || null;
  $('f-kind').value = p?.kind || 'openai';
  kindNote();
  $('f-url').value = p?.baseUrl || '';
  $('f-key').value = '';
  $('f-key').placeholder = p?.hasKey ? '저장된 키를 그대로 사용' : '';
  $('f-model').value = p?.model || '';
  $('f-ctx').value = p?.contextTokens || 32768;
  $('f-name').value = p?.name || '';
  $('f-autocompact').checked = p?.autoCompact !== false;
  $('f-autotitle').checked = p?.autoTitle !== false;
  $('f-compact-at').value = p?.compactAt || '';
  $('f-compact-at').disabled = !$('f-autocompact').checked;
  $('model-list').replaceChildren();
  $('f-guard').checked = Boolean(p?.guard);
  guardNote();
  $('delete-profile').hidden = !p;
  showCaps(caps);
  urlNote();
  const tabs = $('profile-tabs');
  tabs.replaceChildren();
  tabs.hidden = !state.profiles.length;
  for (const q of [...state.profiles, null]) {
    const b = el('button', (q?.id || null) === (p?.id || null) ? 'on' : '', q ? q.name : '새로 추가');
    b.type = 'button';
    b.onclick = () => fill(q);
    tabs.append(b);
  }
}

// 픽셀 가드 거치기: 가드에 서버 주소가 같은 목적지가 있는지 확인해서 알려 준다. 목적지는 주소로 자동으로 정해진다
let guardSeq = 0;
async function guardNote() {
  const box = $('f-guard');
  const mine = ++guardSeq;
  const show = (text, bad = false) => {
    $('guard-note').hidden = !text;
    $('guard-note').textContent = text;
    $('guard-note').classList.toggle('warn', bad);
  };
  if (!box.checked) return show('');
  show('픽셀 가드를 확인하고 있습니다…');
  const g = await ask('guardStatus', { baseUrl: $('f-url').value, kind: $('f-kind').value }).catch(() => ({ on: false, port: 4141 }));
  if (mine !== guardSeq || !box.checked) return;
  if (!g.on) return show(`픽셀 가드가 꺼져 있습니다(포트 ${g.port}). 보낼 때 켜 보고, 켜지 못하면 이 연결로는 보내지 않습니다.`, true);
  if (g.match) return show(`가드의 목적지 "${g.match.name}"(${g.match.zone === 'internal' ? '내부' : '외부'})로 보냅니다. 주소가 같은 목적지를 자동으로 고릅니다.`);
  show($('f-kind').value === 'anthropic'
    ? '픽셀 가드에 이 서버 주소가 목적지로 등록되어 있지 않습니다. 가드의 "목적지"에 https://api.anthropic.com/v1 처럼 /v1 까지 적은 주소를 등록해야 보낼 수 있습니다.'
    : '픽셀 가드에 이 서버 주소가 목적지로 등록되어 있지 않습니다. 가드의 "목적지"에 같은 주소를 등록해야 보낼 수 있습니다.', true);
}
$('f-guard').addEventListener('change', () => { stale(); guardNote(); });
$('f-url').addEventListener('change', guardNote);

// API 형식에 맞게 입력 칸의 안내를 바꾼다
function kindNote() {
  const claude = $('f-kind').value === 'anthropic';
  $('f-url').placeholder = claude ? 'https://api.anthropic.com' : 'http://192.168.0.10:8000/v1';
  $('f-model').placeholder = claude ? '예: claude-opus-5-5' : '서버에 등록된 모델명';
}
$('f-kind').addEventListener('change', () => { kindNote(); stale(); guardNote(); });

// 서버 종류를 누르면 API 형식과 주소를 채운다. OpenAI 호환은 주소 뒤의 /v1 까지가 기본 주소다
const PRESETS = [
  { name: 'vLLM', url: 'http://:8000/v1', cursor: 7, hint: '// 뒤에 vLLM이 실행 중인 PC의 IP나 도메인을 넣습니다. 포트가 다르면 8000도 바꿉니다.' },
  { name: 'Ollama', url: 'http://localhost:11434/v1', hint: '이 PC의 Ollama 주소입니다. API 키는 비워 둡니다.' },
  { name: 'LM Studio', url: 'http://localhost:1234/v1', hint: 'LM Studio의 Developer 탭에서 서버를 켜 둡니다. API 키는 비워 둡니다.' },
  { name: 'OpenAI', url: 'https://api.openai.com/v1', hint: 'platform.openai.com에서 발급한 API 키를 넣습니다.' },
  { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', hint: 'openrouter.ai에서 발급한 API 키를 넣습니다.' },
  { name: 'Claude', kind: 'anthropic', url: 'https://api.anthropic.com', model: 'claude-opus-5-5', hint: 'platform.claude.com의 Console에서 발급한 API 키를 넣습니다. 쓴 만큼 요금이 나갑니다.' },
];
$('presets').append(...PRESETS.map((p) => {
  const b = el('button', 'chip', p.name);
  b.type = 'button';
  b.onclick = () => {
    $('f-kind').value = p.kind || 'openai';
    kindNote();
    if (p.model && !$('f-model').value) $('f-model').value = p.model;
    const url = $('f-url');
    url.value = p.url;
    url.dispatchEvent(new Event('input'));
    url.focus();
    if (p.cursor) url.setSelectionRange(p.cursor, p.cursor);
    result(p.hint);
  };
  return b;
}));

function openSettings() {
  fill(active());
  if (!dlg.open) dlg.showModal();
  if (!editing) $('f-url').focus();
}

let job = 0; // 늦게 온 결과가 새 입력의 결과를 덮지 않게 한다
async function working(text, fn) {
  const mine = ++job;
  const buttons = ['load-models', 'test', 'save'].map($);
  for (const b of buttons) b.disabled = true;
  if (text) result(text, 'wait');
  try {
    await fn(() => mine === job && dlg.open);
  } catch (e) {
    if (mine === job) result(e.message, 'bad');
  } finally {
    if (mine === job) for (const b of buttons) b.disabled = false;
  }
}
function stale() {
  job++;
  for (const id of ['load-models', 'test', 'save']) $(id).disabled = false;
  caps = null;
  result('');
}

for (const id of ['f-url', 'f-key', 'f-model']) $(id).addEventListener('input', () => { stale(); urlNote(); });

let models = [];
$('load-models').onclick = () => working('모델 목록을 불러오고 있습니다…', async (ok) => {
  const list = await ask('models', draft());
  if (!ok()) return;
  models = list;
  $('model-list').replaceChildren(...list.map((m) => Object.assign(el('option'), { value: m.id })));
  if (list.length === 1 || !$('f-model').value) $('f-model').value = list[0]?.id || '';
  setContext();
  result(list.length ? `모델 ${list.length}개를 찾았습니다: ${list.slice(0, 5).map((m) => m.id).join(', ')}` : '서버에 등록된 모델이 없습니다.', list.length ? '' : 'bad');
});
function setContext() {
  const m = models.find((x) => x.id === $('f-model').value);
  if (m?.contextTokens) $('f-ctx').value = m.contextTokens;
}
$('f-model').addEventListener('change', setContext);
$('f-autocompact').addEventListener('change', () => { $('f-compact-at').disabled = !$('f-autocompact').checked; });

const runProbe = async (ok) => {
  const c = await ask('probe', draft());
  if (!ok()) return false;
  caps = c;
  showCaps(c);
  return true;
};
$('test').onclick = () => working('실제로 대화와 도구 호출을 시험하고 있습니다. 모델에 따라 1~2분 걸릴 수 있습니다…', runProbe);

$('profile').onsubmit = (e) => {
  e.preventDefault();
  // 시험하지 않은 연결은 저장하기 전에 시험한다
  working(caps ? '' : '저장하기 전에 연결을 시험하고 있습니다…', async (ok) => {
    const tested = Boolean(caps);
    if (!tested && !(await runProbe(ok))) return;
    state = await ask('saveProfile', draft());
    editing = active();
    renderChrome();
    if (!chat) renderLog();
    // 도구 호출이 안 되면 그 사실을 읽을 수 있게 창을 닫지 않는다
    if (!caps.tools && !tested) {
      fill(active());
      result(`저장했습니다. ${$('result').textContent}`, 'bad');
      return;
    }
    dlg.close();
    say('연결했습니다', 'wave', 4000);
  });
};
$('delete-profile').onclick = async () => {
  state = await ask('deleteProfile', editing.id);
  renderChrome();
  if (!chat) renderLog();
  fill(active());
};
$('cancel').onclick = () => dlg.close();
dlg.addEventListener('close', () => { job++; for (const id of ['load-models', 'test', 'save']) $(id).disabled = false; });
$('server').onclick = () => openSettings();

// ---------- MCP 도구 ----------

const mcpDlg = $('mcp-dlg');
const openLists = new Set(); // 도구 목록을 펼쳐 둔 서버
const STATUS = { ready: '연결됨', starting: '연결하는 중…', error: '연결 안 됨', stopped: '꺼짐' };

function renderMcp(list) {
  const box = $('mcp-list');
  box.replaceChildren();
  if (!list.length) box.append(el('p', 'note', '아직 연결한 서버가 없습니다. 아래에 설정을 붙여 넣어 추가하세요.'));
  for (const m of list) {
    const sec = el('section', 'srv');
    const head = el('div', 'srv-head');
    const on = m.tools.filter((t) => t.mode !== 'off').length;
    head.append(el('span', `lamp ${m.status}`), el('b', '', m.name), el('span', 'st', m.status === 'ready' ? `${STATUS.ready} · 도구 ${m.tools.length}개 중 ${on}개 사용` : STATUS[m.status]), el('span', 'grow'));
    const btn = (text, fn, cls = 'quiet') => {
      const b = el('button', cls, text);
      b.type = 'button';
      b.onclick = fn;
      head.append(b);
      return b;
    };
    if (m.enabled) btn('다시 연결', () => mcpDo('mcpRestart', m.id));
    btn(m.enabled ? '끄기' : '켜기', () => mcpDo('mcpEnable', { id: m.id, enabled: !m.enabled }));
    const del = btn('삭제', () => {
      if (!del.classList.contains('sure')) {
        del.classList.add('sure');
        del.textContent = '정말 삭제';
        return;
      }
      mcpDo('mcpRemove', m.id);
    }, 'quiet danger');
    sec.append(head, el('code', '', m.command));
    if (m.envKeys.length) sec.append(el('code', '', `환경 변수: ${m.envKeys.join(', ')} (암호화해 저장)`));
    if (m.headerKeys?.length) sec.append(el('code', '', `헤더: ${m.headerKeys.join(', ')} (암호화해 저장)`));
    if (m.error) sec.append(el('p', 'err', m.error));
    if (m.log && m.status !== 'ready') {
      const d = el('details');
      const sum = el('summary');
      sum.append(el('span', '', '서버가 남긴 메시지'));
      d.append(sum, el('pre', '', m.log));
      sec.append(d);
    }
    if (m.tools.length) {
      const d = el('details');
      d.open = openLists.has(m.id);
      d.ontoggle = () => (d.open ? openLists.add(m.id) : openLists.delete(m.id));
      const sum = el('summary');
      sum.append(el('span', '', `도구 ${m.tools.length}개`));
      d.append(sum);
      for (const t of m.tools) {
        const row = el('div', 'tool');
        const info = el('div');
        info.append(el('b', '', t.name), el('span', '', t.description));
        info.title = t.description;
        const sel = el('select');
        sel.setAttribute('aria-label', `${t.name} 사용 방식`);
        for (const [v, text] of [['ask', '매번 확인'], ['auto', '자동 허용'], ['off', '사용 안 함']]) sel.append(Object.assign(el('option', '', text), { value: v }));
        sel.value = t.mode;
        sel.onchange = () => mcpDo('mcpTool', { id: m.id, tool: t.name, mode: sel.value });
        row.append(info, sel);
        d.append(row);
      }
      sec.append(d);
    }
    box.append(sec);
  }
}

async function mcpDo(name, arg) {
  try {
    renderMcp(await ask(name, arg));
  } catch (e) {
    mcpPreview(e.message, 'bad');
  }
  state = await ask('state');
  renderChrome();
}

function mcpPreview(text, kind = '') {
  $('mcp-preview').hidden = !text;
  $('mcp-preview').className = `result ${kind}`;
  $('mcp-preview').textContent = text;
}

$('mcp-text').addEventListener('input', () => { $('mcp-add').hidden = true; mcpPreview(''); });
$('mcp-check').onclick = async () => {
  try {
    const list = await ask('mcpPreview', $('mcp-text').value);
    const lines = list.map((e) => `• ${e.name}${e.replaces ? ' (같은 이름의 서버를 바꿉니다)' : ''}\n  ${e.remote ? '원격 서버' : '실행 명령'}: ${e.command}${e.envKeys.length ? `\n  환경 변수: ${e.envKeys.join(', ')}` : ''}${e.headerKeys.length ? `\n  헤더: ${e.headerKeys.join(', ')}` : ''}`);
    const notes = [];
    if (list.some((e) => !e.remote)) notes.push('실행 명령은 이 PC에서 사용자 권한으로 실행됩니다.');
    if (list.some((e) => e.remote)) notes.push('원격 서버의 도구를 부르면 그 입력값(문서 내용이 들어갈 수 있습니다)이 그 서버로 전송됩니다.');
    mcpPreview(`${notes.join(' ')} 믿을 수 있는 것만 등록하세요.\n\n${lines.join('\n')}`);
    $('mcp-add').hidden = false;
  } catch (e) {
    mcpPreview(e.message, 'bad');
  }
};
$('mcp-add').onclick = async () => {
  await mcpDo('mcpAdd', $('mcp-text').value);
  if ($('mcp-preview').classList.contains('bad')) return;
  $('mcp-text').value = '';
  $('mcp-add').hidden = true;
  mcpPreview('');
};
$('mcp-close').onclick = () => mcpDlg.close();

function renderHooks(h, keepText) {
  $('hook-file').textContent = h.file;
  $('hook-events').textContent = h.events.join(', ');
  if (!keepText) $('hook-text').value = h.text;
  if (h.error) hookResult(h.error, 'bad');
  const box = $('hook-log');
  box.replaceChildren();
  if (!h.log.length) box.append(el('p', 'note', '아직 실행한 훅이 없습니다.'));
  for (const r of h.log) {
    const row = el('div', 'hook-run');
    row.append(el('span', '', new Date(r.at).toLocaleTimeString('ko')), el('span', '', `${r.event}${r.target ? ` (${r.target})` : ''}`), el('code', '', r.command), el('span', r.code === 0 ? '' : 'bad', r.code === 0 ? `${r.ms}ms` : r.code === 2 ? '막음' : `오류 ${r.code}`));
    row.title = r.command;
    if (r.code !== 0 && r.stderr) row.append(el('pre', '', r.stderr));
    box.append(row);
  }
}
// ---------- 터미널 명령(pixel) ----------

function cliResult(text, kind = '') {
  $('cli-result').hidden = !text;
  $('cli-result').className = `result ${kind}`;
  $('cli-result').textContent = text;
}
function renderCli(c) {
  $('cli-shim').textContent = c.shim;
  $('cli-path').checked = c.onPath;
  $('cli-path').disabled = !c.supported;
}
$('cli-path').onchange = async () => {
  const on = $('cli-path').checked;
  $('cli-path').disabled = true;
  try {
    renderCli(await ask('cliPath', on));
    cliResult(on ? '추가했습니다. 새로 연 터미널에서 pixel 을 입력해 보세요.' : 'PATH에서 뺐습니다.', 'ok');
  } catch (e) {
    $('cli-path').checked = !on;
    cliResult(e.message, 'bad');
  } finally {
    $('cli-path').disabled = false;
  }
};

function hookResult(text, kind = '') {
  $('hook-result').hidden = !text;
  $('hook-result').className = `result ${kind}`;
  $('hook-result').textContent = text;
}
$('hook-text').addEventListener('input', () => hookResult(''));
$('hook-save').onclick = async () => {
  try {
    const h = await ask('hookSave', $('hook-text').value);
    renderHooks(h);
    hookResult(h.count ? `저장했습니다. 훅 ${h.count}개가 다음 동작부터 실행됩니다.` : '저장했습니다. 등록된 훅이 없습니다.');
    state = await ask('state');
    renderChrome();
  } catch (e) {
    hookResult(e.message, 'bad');
  }
};
// ---------- 자동 업데이트 ----------
// 새 버전을 다 받으면 머리글에 단추를 띄운다. 받는 중에는 진행률만 조용히 보인다

function renderUpdate(u) {
  const b = $('update');
  b.hidden = !['downloading', 'ready'].includes(u.state);
  b.disabled = u.state !== 'ready';
  b.classList.toggle('primary', u.state === 'ready');
  b.textContent = u.state === 'ready' ? `새 버전 ${u.version} · 다시 시작해 업데이트` : `새 버전 받는 중 ${u.percent}%`;
  b.title = `지금 버전 ${u.current}`;
}
window.pixel.onUpdate(renderUpdate);

// 서버가 알려 준 문맥 길이가 연결 설정과 다르면 맞출지 묻는다
function renderCtxNotice(n) {
  const box = $('ctx-alert');
  box.hidden = !n;
  if (!n) return box.replaceChildren();
  const ko = (v) => Number(v).toLocaleString('ko');
  const apply = el('button', 'btn primary', `${ko(n.server)}로 맞추기`);
  const keep = el('button', 'quiet', '그대로 두기');
  const answer = (yes) => async () => {
    state = await ask('contextAnswer', { id: n.id, apply: yes });
    renderChrome();
    if (yes) say(`문맥 길이를 ${ko(n.server)}로 맞췄습니다`, 'flag', 4000);
  };
  apply.onclick = answer(true);
  keep.onclick = answer(false);
  box.replaceChildren(el('span', '', `서버의 문맥 길이(${ko(n.server)})가 "${n.name}" 연결 설정(${ko(n.saved)})과 다릅니다. 서버 값에 맞출까요?`), apply, keep);
}
window.pixel.onContextNotice(renderCtxNotice);
ask('contextNotice').then(renderCtxNotice, () => {});
$('update').onclick = async () => {
  try {
    $('update').disabled = true;
    $('update').textContent = '업데이트를 설치합니다…';
    await ask('updateInstall');
  } catch (e) {
    say(e.message, 'stuck', 4000);
    renderUpdate(await ask('updateState'));
  }
};

window.pixel.onHooks((h) => { if (mcpDlg.open) renderHooks(h, true); });
function renderBuiltin(list) {
  const box = $('builtin-list');
  box.replaceChildren();
  for (const t of list) {
    const row = el('div', 'tool');
    const info = el('div');
    info.append(el('b', '', t.title), el('span', t.note ? 'bad' : '', t.note || t.name));
    const sel = el('select');
    sel.setAttribute('aria-label', `${t.title} 사용 방식`);
    for (const [v, text] of [['ask', '매번 확인'], ['auto', '자동 허용'], ['off', '사용 안 함']]) sel.append(Object.assign(el('option', '', text), { value: v }));
    sel.value = t.mode;
    sel.onchange = async () => renderBuiltin(await ask('builtinMode', { tool: t.name, mode: sel.value }));
    row.append(info, sel);
    box.append(row);
  }
}
window.pixel.onBuiltin((list) => { if (mcpDlg.open) renderBuiltin(list); });

// ---------- 지침과 기억 ----------

const ctxDlg = $('ctx-dlg');
function renderContext(c, keep = false) {
  $('ins-names').textContent = c.fileNames.join(', ');
  if (!keep) {
    $('ins-text').value = c.userText;
    $('mem-user').value = c.memory.user;
    $('mem-folder').value = c.memory.folder || '';
  }
  const box = $('ins-files');
  box.replaceChildren();
  if (!c.folder) box.append(el('p', 'note', '열린 폴더가 없습니다.'));
  else if (!c.files.length) box.append(el('p', 'note', `${c.folder} 와 그 위 폴더에 지침 파일이 없습니다.`));
  for (const f of c.files) {
    const row = el('div', 'tool');
    const info = el('div');
    info.append(el('b', '', f.path), el('span', '', `${f.chars.toLocaleString('ko')}자`));
    row.append(info);
    box.append(row);
  }
  for (const n of c.notes) box.append(el('p', 'err', n));
  $('mem-note').textContent = c.memoryOn
    ? '픽셀이 대화하다가 기억할 만한 내용을 여기에 남기고, 다음 대화부터 참고합니다. 직접 고치거나 지워도 됩니다. 기억을 끄려면 도구와 훅 창에서 "기억 남기기·지우기"를 사용 안 함으로 바꾸세요.'
    : '기억이 꺼져 있습니다. 남겨 둔 기억은 대화에 넣지 않습니다. 켜려면 도구와 훅 창에서 "기억 남기기·지우기"를 바꾸세요.';
  $('mem-folder-box').hidden = !c.folder;
  $('mem-folder-name').textContent = c.folder || '';
}
async function ctxSave(name, arg, out, done) {
  try {
    renderContext(await ask(name, arg), true);
    $(out).textContent = done;
    $(out).className = 'grow small';
  } catch (e) {
    $(out).textContent = e.message;
    $(out).className = 'grow small bad';
  }
  state = await ask('state');
  renderChrome();
}
$('ins-save').onclick = () => ctxSave('instructionsSave', $('ins-text').value, 'ins-result', '저장했습니다. 다음 질문부터 적용합니다.');
$('mem-save').onclick = async () => {
  await ctxSave('memorySave', { scope: 'user', text: $('mem-user').value }, 'mem-result', '저장했습니다.');
  if (!$('mem-folder-box').hidden && !$('mem-result').classList.contains('bad')) await ctxSave('memorySave', { scope: 'folder', text: $('mem-folder').value }, 'mem-result', '저장했습니다.');
};
$('ctx-close').onclick = () => ctxDlg.close();
$('context').onclick = async () => {
  for (const id of ['ins-result', 'mem-result']) $(id).textContent = '';
  renderContext(await ask('contextState'));
  ctxDlg.showModal();
};

const SOURCE_TEXT = { 앱: '앱', 폴더: '열린 폴더', 'Claude Code': 'Claude Code' };
let agentSt = { toolGroups: [], models: [] };
let agentWas = ''; // 고치고 있는 에이전트의 이름(새로 만들 때는 빈 값)
let agentWasScope = 'app';

function agentResult(text, kind = '') {
  $('agent-result').hidden = !text;
  $('agent-result').className = `result ${kind}`;
  $('agent-result').textContent = text;
}

/** 에이전트 양식을 연다. def 가 없으면 새로 만든다 */
function agentForm(def) {
  agentWas = def?.name || '';
  agentWasScope = def?.scope || 'app';
  // 저장할 곳: 폴더를 열어 두었을 때만 "이 프로젝트만"을 고를 수 있다
  const scope = $('a-scope');
  scope.replaceChildren(Object.assign(el('option', '', '모든 대화 (앱)'), { value: 'app' }));
  if (agentSt.folder) scope.append(Object.assign(el('option', '', `이 프로젝트만 (${baseName(agentSt.folder)}\\.claude\\agents)`), { value: 'folder' }));
  scope.value = agentWasScope;
  $('agent-form').hidden = false;
  $('agent-form-title').textContent = def ? `에이전트 고치기: ${def.name}` : '새 에이전트';
  $('a-name').value = def?.name || '';
  $('a-desc').value = def?.description || '';
  $('a-prompt').value = def?.prompt || '';
  const has = new Set(def?.tools || []);
  $('a-all').checked = !def?.tools;
  const box = $('a-tools');
  box.replaceChildren();
  const known = new Set();
  for (const g of agentSt.toolGroups) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.group = g.key;
    // 묶음의 도구를 모두 가진 경우에만 고른 것으로 본다. 일부만 가진 도구는 아래 칸에 그대로 둔다
    cb.checked = g.names.every((n) => has.has(n));
    if (cb.checked) for (const n of g.names) known.add(n);
    lab.append(cb, el('span', '', g.label));
    lab.title = g.names.join(', ');
    box.append(lab);
  }
  $('a-extra').value = [...has].filter((n) => !known.has(n)).join(', ');
  const sel = $('a-model');
  sel.replaceChildren(Object.assign(el('option', '', '맡긴 대화와 같은 모델'), { value: '' }));
  for (const m of new Set([...agentSt.models, def?.model].filter(Boolean))) sel.append(Object.assign(el('option', '', m), { value: m }));
  sel.value = def?.model || '';
  $('agent-delete').hidden = !def;
  $('a-tool-box').hidden = $('a-all').checked;
  agentResult('');
  $(def ? 'a-desc' : 'a-name').focus();
}
$('a-all').onchange = () => { $('a-tool-box').hidden = $('a-all').checked; };
$('agent-new').onclick = () => agentForm(null);
$('agent-cancel').onclick = () => { $('agent-form').hidden = true; };
$('agent-form').onsubmit = async (e) => {
  e.preventDefault();
  const tools = $('a-all').checked
    ? null
    : [
        ...agentSt.toolGroups.filter((g) => $('a-tools').querySelector(`[data-group="${g.key}"]`)?.checked).flatMap((g) => g.names),
        ...$('a-extra').value.split(/[,\s]+/).filter(Boolean),
      ];
  try {
    const def = { name: $('a-name').value, description: $('a-desc').value, prompt: $('a-prompt').value, tools, model: $('a-model').value };
    renderAgents(await ask('agentSave', { def, was: agentWas, wasScope: agentWasScope, scope: $('a-scope').value }));
    $('agent-form').hidden = true;
    agentResult(`"${def.name.trim().toLowerCase()}" 에이전트를 저장했습니다. 다음 질문부터 픽셀이 맡길 수 있습니다.`);
  } catch (err) {
    agentResult(err.message, 'bad');
  }
};
$('agent-delete').onclick = async () => {
  const b = $('agent-delete');
  if (!b.classList.contains('sure')) {
    b.classList.add('sure');
    b.textContent = '정말 삭제';
    setTimeout(() => { b.classList.remove('sure'); b.textContent = '삭제'; }, 2500);
    return;
  }
  b.classList.remove('sure');
  b.textContent = '삭제';
  try {
    renderAgents(await ask('agentDelete', { name: agentWas, scope: agentWasScope }));
    $('agent-form').hidden = true;
    agentResult(`"${agentWas}" 에이전트를 지웠습니다.`);
  } catch (err) {
    agentResult(err.message, 'bad');
  }
};

function renderAgents(st) {
  agentSt = st;
  const box = $('agent-list');
  box.replaceChildren();
  const rows = [{ name: 'general', description: '기본 하위 에이전트. 지금 대화와 같은 도구를 씁니다.', source: '내장' }, ...st.agents];
  for (const x of rows) {
    const row = el('div', 'tool');
    const info = el('div');
    info.append(el('b', '', x.name), el('span', '', x.description || '(설명 없음)'));
    info.title = [x.file, x.tools ? `도구: ${x.tools.join(', ')}` : '', x.model ? `모델: ${x.model}` : ''].filter(Boolean).join('\n');
    row.append(info, el('small', 'src', [x.model ? `모델 ${x.model}` : '', x.tools ? `도구 ${x.tools.length}개` : '', SOURCE_TEXT[x.source] || x.source].filter(Boolean).join(' · ')));
    if (x.source === '앱' || x.source === '폴더') {
      // 앱의 에이전트 폴더와 열린 폴더의 것을 창에서 고친다(Claude Code 개인 폴더의 것은 보기만 한다)
      const edit = el('button', 'btn', '고치기');
      edit.type = 'button';
      edit.onclick = async () => {
        try {
          agentForm(await ask('agentRead', { name: x.name, scope: x.source === '폴더' ? 'folder' : 'app' }));
        } catch (err) {
          agentResult(err.message, 'bad');
        }
      };
      row.append(edit);
    }
    box.append(row);
  }
}
function renderSkills(st) {
  renderAgents(st);
  const box = $('skill-list');
  box.replaceChildren();
  $('skill-claude').checked = st.claude;
  if (!st.skills.length) box.append(el('p', 'note', `스킬이 없습니다. 스킬 폴더(${st.dir})에 이름별 폴더를 만들고 SKILL.md를 넣으세요.`));
  for (const x of st.skills) {
    const row = el('div', 'tool');
    const info = el('div');
    info.append(el('b', '', `/${x.name}`), el('span', '', x.problem ? `쓸 수 없음: ${x.problem}` : x.description));
    info.title = `${x.path}\n${x.description}`;
    if (x.problem) info.lastChild.className = 'bad';
    const src = el('small', 'src', SOURCE_TEXT[x.source] || x.source);
    const sel = el('select');
    sel.setAttribute('aria-label', `${x.name} 사용`);
    for (const [v, text] of [['on', '사용'], ['off', '사용 안 함']]) sel.append(Object.assign(el('option', '', text), { value: v }));
    sel.value = x.enabled || x.problem ? (x.enabled ? 'on' : 'off') : 'off';
    sel.disabled = Boolean(x.problem);
    sel.onchange = async () => {
      renderSkills(await ask('skillToggle', { name: x.name, on: sel.value === 'on' }));
      skillCache.at = 0;
    };
    row.append(info, src, sel);
    box.append(row);
  }
}
$('skill-claude').onchange = async () => {
  renderSkills(await ask('skillClaude', $('skill-claude').checked));
  skillCache.at = 0;
};
$('skill-open').onclick = () => ask('skillOpen').catch((e) => mcpPreview(e.message, 'bad'));
$('agent-open').onclick = () => ask('skillOpen', 'agents').catch((e) => mcpPreview(e.message, 'bad'));

// 지금 연결이 가드를 거치면 창 위쪽에 가드의 상태를 보인다
let badgeSeq = 0;
async function guardBadge() {
  const badge = $('guard-badge');
  // 상태를 불러오기 전에 창이 초점을 받을 수 있다
  const p = state ? active() : null;
  const mine = ++badgeSeq;
  if (!p?.guard) { badge.hidden = true; return; }
  const g = await ask('guardStatus', { baseUrl: p.baseUrl, kind: p.kind }).catch(() => ({ on: false }));
  if (mine !== badgeSeq) return;
  const [text, warn, tip] = !g.on ? ['가드 꺼짐', true, '픽셀 가드가 꺼져 있습니다. 보낼 때 켜 보고, 켜지 못하면 보내지 않습니다.']
    : !g.match ? ['가드에 주소 없음', true, '픽셀 가드에 이 연결의 서버 주소가 목적지로 등록되어 있지 않아서 보낼 수 없습니다.']
      : g.paused ? ['가드 일시 중지', true, '픽셀 가드가 일시 중지 상태입니다. 기록만 하고 가리기와 차단은 하지 않습니다.']
        : ['가드 경유', false, `이 연결의 요청은 픽셀 가드의 목적지 "${g.match.name}"(${g.match.zone === 'internal' ? '내부' : '외부'})로 갑니다.`];
  badge.hidden = false;
  badge.textContent = text;
  badge.title = tip;
  badge.classList.toggle('warn', warn);
}
window.addEventListener('focus', guardBadge);

// 도구 창의 픽셀 가드 절: 상태, 포트, 위치
function showGuard(g, note = '') {
  $('guard-port').value = g.port === 4141 ? '' : g.port;
  $('guard-path').value = g.set || '';
  $('guard-path').placeholder = g.path && !g.set ? `찾은 가드: ${g.path}` : '비워 두면 설치한 가드를 찾습니다';
  const base = g.on ? `켜져 있습니다 · ${g.version}${g.paused ? ' · 일시 중지(기록만 함)' : ''} · 목적지: ${g.upstreams.map((u) => u.name).join(', ') || '없음'}` : `꺼져 있습니다 (포트 ${g.port})`;
  $('guard-state').textContent = note ? `${base}\n${note}` : base;
  $('guard-start').hidden = g.on;
  guardBadge();
}
const guardAct = (fn) => async () => {
  try {
    showGuard(await fn());
  } catch (e) {
    showGuard(await ask('guardStatus'), e.message);
  }
};
$('guard-save').onclick = guardAct(() => ask('guardSet', { port: $('guard-port').value, path: $('guard-path').value }));
$('guard-start').onclick = guardAct(async () => {
  await ask('guardSet', { port: $('guard-port').value, path: $('guard-path').value });
  $('guard-state').textContent = '픽셀 가드를 켜고 있습니다…';
  return ask('guardStart');
});

$('notify-on').onchange = async () => {
  state = await ask('notify', $('notify-on').checked);
};

$('tools').onclick = async () => {
  $('notify-on').checked = state.notify;
  ask('guardStatus').then(showGuard, () => {});
  $('agent-form').hidden = true;
  agentResult('');
  renderBuiltin(await ask('builtinState'));
  renderSkills(await ask('skillState'));
  renderMcp(await ask('mcpState'));
  hookResult('');
  renderHooks(await ask('hookState'));
  cliResult('');
  renderCli(await ask('cliState'));
  mcpPreview('');
  $('mcp-add').hidden = true;
  mcpDlg.showModal();
};
window.pixel.onMcp(async (list) => {
  if (mcpDlg.open) renderMcp(list);
  state = await ask('state');
  renderChrome();
});

// ---------- 예약 실행 ----------

const schedDlg = $('sched-dlg');
const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
const STATUS_TEXT = { done: '마침', stopped: '멈춤', error: '실패', locked: '건너뜀(대화를 다른 곳에서 쓰는 중)' };
let schedFolder = null;
const when = (t) => new Date(t).toLocaleString('ko', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });

for (const [i, name] of DAY_NAMES.entries()) {
  const b = el('label', 'check');
  const c = Object.assign(el('input'), { type: 'checkbox', value: String(i) });
  b.append(c, el('span', '', name));
  $('s-days').append(b);
}
function schedResult(text, kind) {
  $('sched-result').hidden = !text;
  $('sched-result').textContent = text;
  $('sched-result').className = `result${kind ? ` ${kind}` : ''}`;
}
function schedShowFields() {
  const r = $('s-repeat').value;
  $('s-date-box').hidden = r !== 'once';
  $('s-every-box').hidden = r !== 'hourly';
  $('s-days').hidden = r !== 'weekly';
  $('s-time').previousElementSibling.textContent = r === 'hourly' ? '시작 시각' : '시각';
}
$('s-repeat').onchange = schedShowFields;
function schedFolderShow() {
  $('s-folder').textContent = schedFolder || '폴더 없음';
  $('s-folder').title = schedFolder || '';
  $('s-folder-clear').hidden = !schedFolder;
}
$('s-folder-pick').onclick = async () => {
  const f = await ask('scheduleFolder');
  if (f) {
    schedFolder = f;
    schedFolderShow();
  }
};
$('s-folder-clear').onclick = () => {
  schedFolder = null;
  schedFolderShow();
};

let schedProfiles = [];
/** 폼을 비우거나 예약 하나로 채운다 */
function schedFill(sc) {
  $('sched-form-title').textContent = sc ? `예약 고치기: ${sc.name}` : '새 예약';
  $('s-id').value = sc?.id || '';
  $('s-name').value = sc?.name || '';
  $('s-prompt').value = sc?.prompt || '';
  $('s-repeat').value = sc?.repeat || 'daily';
  $('s-time').value = sc?.time || '09:00';
  const tomorrow = new Date(Date.now() + 86400_000);
  $('s-date').value = sc?.date || `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  $('s-every').value = sc?.every || 3;
  for (const c of $('s-days').querySelectorAll('input')) c.checked = sc ? sc.days.includes(Number(c.value)) : c.value === '1';
  const sel = $('s-profile');
  sel.replaceChildren(Object.assign(el('option', '', '지금 고른 연결'), { value: '' }));
  for (const p of schedProfiles) sel.append(Object.assign(el('option', '', `${p.name} (${p.model})`), { value: p.id }));
  sel.value = sc?.profile || '';
  $('s-chat').value = sc?.chat || 'new';
  $('s-auto').checked = Boolean(sc?.auto);
  $('s-enabled').checked = sc ? sc.enabled : true;
  schedFolder = sc ? sc.folder : folder() || null;
  schedFolderShow();
  schedShowFields();
  schedResult('');
}

function renderSchedules(st) {
  schedProfiles = st.profiles;
  const box = $('sched-list');
  box.replaceChildren();
  if (!st.supported) box.append(el('p', 'err', '예약 실행은 Windows에서만 쓸 수 있습니다.'));
  else if (!st.list.length) box.append(el('p', 'note', '아직 예약이 없습니다. 아래에서 만드세요.'));
  for (const sc of st.list) {
    const row = el('div', 'tool');
    const info = el('div');
    const parts = [sc.when, sc.enabled ? (sc.next ? `다음 ${when(sc.next)}` : '') : '꺼짐'];
    if (sc.running) parts.push('지금 실행 중');
    else if (sc.last) parts.push(`지난 실행 ${when(sc.last.at)} ${STATUS_TEXT[sc.last.status] || sc.last.status}${sc.last.skipped?.length ? ` · 건너뛴 도구 ${sc.last.skipped.length}개` : ''}`);
    info.append(el('b', '', sc.name), el('span', '', parts.filter(Boolean).join(' · ')));
    info.title = [sc.prompt, sc.last?.error ? `오류: ${sc.last.error}` : '', sc.last?.skipped?.length ? `건너뛴 도구: ${sc.last.skipped.join(', ')}` : ''].filter(Boolean).join('\n\n');
    row.append(info);
    if (sc.last?.chatId) {
      const see = el('button', 'quiet', '결과 보기');
      see.type = 'button';
      see.onclick = async () => {
        schedDlg.close();
        await openChat(sc.last.chatId).catch((e) => say(e.message, 'idle', 4000));
      };
      row.append(see);
    }
    const run = el('button', 'quiet', sc.running ? '실행 중' : '지금 실행');
    run.type = 'button';
    run.disabled = sc.running || !st.supported;
    run.onclick = async () => {
      try {
        renderSchedules(await ask('scheduleRun', sc.id));
      } catch (e) {
        schedResult(e.message, 'bad');
      }
    };
    const edit = el('button', 'quiet', '고치기');
    edit.type = 'button';
    edit.onclick = () => {
      schedFill(sc);
      $('s-name').focus();
    };
    const del = el('button', 'quiet', '지우기');
    del.type = 'button';
    del.onclick = async () => {
      if (!confirm(`"${sc.name}" 예약을 지울까요? 이미 남은 대화는 지우지 않습니다.`)) return;
      renderSchedules(await ask('scheduleDelete', sc.id));
      if ($('s-id').value === sc.id) schedFill(null);
    };
    row.append(run, edit, del);
    box.append(row);
  }
  $('sched-save').disabled = !st.supported;
}

$('sched-form').onsubmit = async (ev) => {
  ev.preventDefault();
  const draft = {
    id: $('s-id').value || undefined,
    name: $('s-name').value,
    prompt: $('s-prompt').value,
    repeat: $('s-repeat').value,
    time: $('s-time').value,
    date: $('s-date').value,
    every: Number($('s-every').value),
    days: [...$('s-days').querySelectorAll('input:checked')].map((c) => Number(c.value)),
    profile: $('s-profile').value || null,
    chat: $('s-chat').value,
    folder: schedFolder,
    auto: $('s-auto').checked,
    enabled: $('s-enabled').checked,
  };
  $('sched-save').disabled = true;
  schedResult('작업 스케줄러에 등록하고 있습니다', 'wait');
  try {
    const st = await ask('scheduleSave', draft);
    renderSchedules(st);
    const saved = st.list.find((x) => x.id === draft.id) || st.list.at(-1);
    schedFill(null);
    schedResult(`저장했습니다. ${saved ? `${saved.when}${saved.next ? `, 다음 실행은 ${when(saved.next)}` : ''}` : ''}`);
  } catch (e) {
    schedResult(e.message, 'bad');
  } finally {
    $('sched-save').disabled = false;
  }
  state = await ask('state');
  renderChrome();
};
$('sched-new').onclick = () => schedFill(null);
$('sched-close').onclick = () => schedDlg.close();
$('sched').onclick = async () => {
  renderSchedules(await ask('scheduleState'));
  schedFill(null);
  schedDlg.showModal();
};
window.pixel.onSchedules(async (st) => {
  if (schedDlg.open) renderSchedules(st);
});
window.pixel.onState((st) => {
  state = st;
  for (const id of st.running) busy.add(id);
  renderChrome();
});
window.pixel.onOpen((id) => {
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  openChat(id).catch((e) => say(e.message, 'idle', 4000));
});

// ---------- 시작 ----------

(async () => {
  state = await ask('state');
  busy = new Set(state.running);
  renderChrome();
  renderUpdate(await ask('updateState'));
  newChat();
  if (state.profiles.length) say('안녕하세요', 'wave', 3000);
})();
