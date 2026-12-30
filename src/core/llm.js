// OpenAI 호환 API 클라이언트. vLLM·Ollama·SGLang·llama.cpp·LM Studio 와 업체 API 를 함께 다룬다.

export class LlmError extends Error {
  /** kind: connect | auth | model | tools | context | timeout | http | bad-response | guard */
  constructor(kind, message) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
  }
}

/** 사용자가 넣은 주소를 /v1 로 끝나는 기본 주소로 맞춘다 */
export function normalizeBaseUrl(input) {
  let text = String(input || '').trim();
  if (text && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new LlmError('connect', '서버 주소의 형식이 올바르지 않습니다. 예: http://192.168.0.10:8000/v1');
  }
  if (!/^https?:$/.test(url.protocol)) throw new LlmError('connect', '서버 주소는 http 또는 https 여야 합니다.');
  if (url.username || url.password) throw new LlmError('connect', '주소에 계정 정보를 넣지 말고 API 키 칸을 사용해 주세요.');
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '') || '/v1';
  return url.toString().replace(/\/+$/, '');
}

export function isLoopback(baseUrl) {
  const host = new URL(baseUrl).hostname;
  return host === 'localhost' || host === '[::1]' || /^127\./.test(host);
}

function errorText(body) {
  try {
    const j = JSON.parse(body);
    const m = j.error?.message ?? j.message ?? j.detail ?? j.error;
    return typeof m === 'string' ? m : JSON.stringify(m ?? j);
  } catch {
    return body;
  }
}

function httpError(status, body, guardId = '') {
  // 픽셀 가드가 스스로 낸 오류(차단, 목적지 없음 등)는 가드의 안내를 그대로 보여 준다. 기록 번호로 가드의 기록에서 찾을 수 있다
  try {
    const err = JSON.parse(body).error;
    if (err?.type === 'pixel_guard_error' && typeof err.message === 'string') return new LlmError('guard', `${err.message}${guardId ? `\n가드 기록 번호: ${guardId}` : ''}`);
  } catch { /* 가드의 오류가 아니다 */ }
  const detail = errorText(body).replace(/\s+/g, ' ').trim().slice(0, 400);
  const tail = detail ? `\n서버 응답: ${detail}` : '';
  if (/tool-call-parser|auto-tool-choice|tool choice requires|does not support tools/i.test(detail)) {
    return new LlmError('tools', `서버에서 도구 호출이 켜져 있지 않습니다. vLLM이면 --enable-auto-tool-choice 와 --tool-call-parser 옵션을 확인해 주세요.${tail}`);
  }
  if (/image input is not supported|does not support (image|vision|multimodal)|mmproj|multimodal (is )?not supported|image_url.*not supported|vision is not enabled/i.test(detail)) {
    return new LlmError('images', `이 모델은 이미지를 받지 못합니다. 이미지를 빼고 보내거나, 이미지를 읽을 수 있는 모델로 바꿔 주세요.${tail}`);
  }
  if (status === 401 || status === 403) return new LlmError('auth', `서버가 인증을 거부했습니다. API 키를 확인해 주세요.${tail}`);
  if (/context length|maximum context|too many tokens|context size/i.test(detail)) {
    return new LlmError('context', `대화가 모델의 문맥 길이를 넘었습니다. 새 대화를 시작하거나 설정의 문맥 길이를 서버 값에 맞춰 주세요.${tail}`);
  }
  if (status === 404) return new LlmError('model', `모델 또는 주소를 찾을 수 없습니다. 모델명과 주소 끝의 /v1 을 확인해 주세요.${tail}`);
  return new LlmError('http', `서버가 오류를 돌려주었습니다 (HTTP ${status}).${tail}`);
}

/** 본문에 섞여 오는 <think>…</think> 를 생각과 답변으로 나눈다. 태그가 조각으로 잘려 와도 처리한다 */
export class ThinkSplitter {
  constructor() {
    this.buf = '';
    this.thinking = false;
    this.started = false;
  }

  push(chunk, end = false) {
    this.buf += chunk;
    const out = { text: '', reasoning: '' };
    const emit = (s) => {
      if (this.thinking) out.reasoning += s;
      else out.text += s;
      if (s.trim()) this.started = true;
    };
    // 여는 태그는 답변의 맨 앞에서만 인정한다. 본문에서 태그를 설명하는 글까지 숨기지 않기 위해서다
    while (this.thinking || !this.started) {
      const tag = this.thinking ? '</think>' : '<think>';
      const at = this.buf.indexOf(tag);
      if (at >= 0 && (this.thinking || !this.buf.slice(0, at).trim())) {
        emit(this.buf.slice(0, at));
        this.buf = this.buf.slice(at + tag.length);
        this.thinking = !this.thinking;
        if (!this.thinking) this.started = true;
        continue;
      }
      let keep = 0;
      if (!end) {
        for (let n = Math.min(tag.length - 1, this.buf.length); n > 0; n--) {
          if (tag.startsWith(this.buf.slice(-n))) { keep = n; break; }
        }
      }
      emit(this.buf.slice(0, this.buf.length - keep));
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
    emit(this.buf);
    this.buf = '';
    return out;
  }
}

async function* sseData(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let at;
    while ((at = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, at).trim();
      buf = buf.slice(at + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  const last = (buf + decoder.decode()).trim();
  if (last.startsWith('data:')) yield last.slice(5).trim();
}

export class LlmClient {
  /**
   * headers: 요청마다 덧붙일 헤더
   * route: 픽셀 가드를 거치는 연결에서, 요청마다 보낼 주소를 정하는 함수. 가드로 보낼 수 없으면 오류를 던져서 보내지 않는다
   */
  constructor({ baseUrl, model, apiKey, fetch = globalThis.fetch, idleMs = 180_000, headers = null, route = null }) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.headers = headers;
    this.route = route;
    this.guard = Boolean(route);
    this.last = null; // 가드를 거친 마지막 응답: { id, rerouted }
    this.model = model;
    this.apiKey = apiKey;
    this.fetch = fetch;
    this.idleMs = idleMs;
  }

  /** 응답이 idleMs 동안 멈추면 끊는다. use(res, touch) 안에서 조각을 받을 때마다 touch 를 부른다 */
  async #request(path, init, signal, use) {
    if (this.route) this.baseUrl = await this.route();
    const ctl = new AbortController();
    let timedOut = false;
    let timer;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; ctl.abort(); }, this.idleMs);
    };
    const onAbort = () => ctl.abort();
    if (signal?.aborted) ctl.abort();
    signal?.addEventListener('abort', onAbort);
    touch();
    try {
      const headers = { ...init.headers, ...this.headers };
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      // 리다이렉트를 따라가면 대화와 키가 등록하지 않은 서버로 갈 수 있다
      const fetch = this.fetch;
      const res = await fetch(/^https?:/.test(path) ? path : this.baseUrl + path, { ...init, headers, signal: ctl.signal, redirect: 'error' });
      const guardId = this.guard ? res.headers.get('x-pixel-guard-id') || '' : '';
      if (guardId) this.last = { id: guardId, rerouted: res.headers.get('x-pixel-guard-rerouted') || '' };
      if (!res.ok) throw httpError(res.status, await res.text(), guardId);
      return await use(res, touch);
    } catch (e) {
      if (signal?.aborted) throw new DOMException('취소됨', 'AbortError');
      if (timedOut) throw new LlmError('timeout', `서버가 ${Math.round(this.idleMs / 1000)}초 동안 응답하지 않았습니다.`);
      if (e instanceof LlmError) throw e;
      const why = e.cause?.code || e.cause?.message || e.message;
      if (this.guard) throw new LlmError('guard', `픽셀 가드에 연결할 수 없습니다. 픽셀 가드가 켜져 있는지 확인해 주세요. 이 연결은 가드를 거치도록 설정되어 있어서, 가드 없이는 보내지 않습니다.\n원인: ${why}`);
      throw new LlmError('connect', `서버에 연결할 수 없습니다. 주소와 포트, 방화벽이나 VPN을 확인해 주세요.\n원인: ${why}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  listModels(signal) {
    return this.#request('/models', { method: 'GET' }, signal, async (res) => {
      const j = await res.json().catch(() => null);
      if (!Array.isArray(j?.data)) throw new LlmError('bad-response', '모델 목록이 OpenAI 호환 형식이 아닙니다.');
      // 문맥 길이: vLLM 은 max_model_len 으로 알려 준다. llama.cpp 서버는 meta.n_ctx(전체)를 주고, 대화 하나(슬롯)가 쓸 수 있는 길이는 /props 에 있다
      return j.data.map((m) => ({ id: String(m.id), contextTokens: Number(m.max_model_len) || null, nCtx: Number(m.meta?.n_ctx) || null }));
    }).then(async (list) => {
      if (list.some((m) => !m.contextTokens && m.nCtx)) {
        const slot = /\/v1$/.test(this.baseUrl)
          ? await this.#request(`${this.baseUrl.slice(0, -3)}/props`, { method: 'GET' }, signal, async (res) => Number((await res.json().catch(() => null))?.default_generation_settings?.n_ctx) || null).catch(() => null)
          : null;
        for (const m of list) if (!m.contextTokens && m.nCtx) m.contextTokens = slot || m.nCtx;
      }
      return list.map(({ id, contextTokens }) => ({ id, contextTokens }));
    });
  }

  /** 돌려주는 값: { text, reasoning, toolCalls: [{ id, name, arguments }], usage, finish } */
  chat({ messages, tools, stream = true, includeUsage = true, maxTokens, signal, onDelta = () => {} }) {
    const body = { model: this.model, messages, stream };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    if (maxTokens) body.max_tokens = maxTokens;
    if (stream && includeUsage) body.stream_options = { include_usage: true };
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    return this.#request('/chat/completions', init, signal, async (res, touch) => {
      const split = new ThinkSplitter();
      const out = { text: '', reasoning: '', toolCalls: [], usage: null, finish: null };
      const add = (d) => {
        if (!d.text && !d.reasoning) return;
        out.text += d.text;
        out.reasoning += d.reasoning;
        onDelta(d);
      };
      const take = (m) => {
        const r = m.reasoning_content ?? m.reasoning;
        if (typeof r === 'string' && r) add({ text: '', reasoning: r });
        if (typeof m.content === 'string' && m.content) add(split.push(m.content));
      };

      if (!stream || !/event-stream/i.test(res.headers.get('content-type') || '')) {
        const j = await res.json().catch(() => null);
        const choice = j?.choices?.[0];
        if (!choice?.message) throw new LlmError('bad-response', '서버의 응답이 OpenAI 호환 형식이 아닙니다.');
        take(choice.message);
        add(split.push('', true));
        out.toolCalls = (choice.message.tool_calls || []).map(toCall);
        out.usage = toUsage(j.usage);
        out.finish = choice.finish_reason;
        return out;
      }

      const calls = [];
      let sawChoice = false;
      let done = false;
      for await (const data of sseData(res.body)) {
        touch();
        if (data === '[DONE]') { done = true; break; }
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) throw httpError(Number(j.error.code) || 500, data);
        if (j.usage) out.usage = toUsage(j.usage);
        const choice = j.choices?.[0];
        if (!choice) continue;
        sawChoice = true;
        if (choice.finish_reason) out.finish = choice.finish_reason;
        take(choice.delta || {});
        for (const tc of choice.delta?.tool_calls || []) {
          // index 를 주지 않는 서버는 이름이 오면 새 호출로 본다
          const i = Number.isInteger(tc.index) ? tc.index : tc.function?.name ? calls.length : Math.max(0, calls.length - 1);
          const c = (calls[i] ||= { id: '', function: { name: '', arguments: '' } });
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.function.name = tc.function.name;
          const a = tc.function?.arguments;
          if (a) c.function.arguments += typeof a === 'string' ? a : JSON.stringify(a);
        }
      }
      add(split.push('', true));
      if (!sawChoice) throw new LlmError('bad-response', '서버가 빈 응답을 보냈습니다.');
      // 끝 표시 없이 끊기면 잘린 답변이나 도구 호출을 정상으로 처리하지 않는다
      if (!done && !out.finish) throw new LlmError('connect', '응답을 받는 도중에 서버와의 연결이 끊어졌습니다.');
      out.toolCalls = calls.filter(Boolean).map(toCall);
      return out;
    });
  }
}

let seq = 0;
function toCall(tc) {
  const a = tc.function?.arguments;
  return {
    id: tc.id || `call_${Date.now().toString(36)}_${seq++}`,
    name: String(tc.function?.name || ''),
    arguments: typeof a === 'string' ? a : JSON.stringify(a ?? {}),
  };
}

function toUsage(u) {
  return u ? { input: Number(u.prompt_tokens) || 0, output: Number(u.completion_tokens) || 0 } : null;
}

const PROBE = {
  type: 'function',
  function: {
    name: 'get_office_code',
    description: '사무실 이름으로 사무실 코드를 조회한다. 코드를 알려면 반드시 이 도구를 호출해야 한다.',
    parameters: { type: 'object', properties: { office: { type: 'string', description: '사무실 이름' } }, required: ['office'] },
  },
};
const PROBE_MESSAGES = [{ role: 'user', content: '도구를 사용해서 "서울" 사무실의 코드를 조회해 줘.' }];

function probeOk(r) {
  const c = r.toolCalls.find((x) => x.name === PROBE.function.name);
  if (!c) return false;
  try {
    return typeof JSON.parse(c.arguments).office === 'string';
  } catch {
    return false;
  }
}

/** 실제로 호출해 보고 되는 기능을 확인한다. 채팅조차 안 되면 LlmError 를 던진다 */
export async function probe(client, signal) {
  const caps = { stream: true, usage: true, tools: false, streamTools: false, toolNote: '' };
  const base = { messages: [{ role: 'user', content: '"확인"이라고만 답해 줘.' }], maxTokens: 512, signal };
  const soft = (e) => e.kind === 'http' || e.kind === 'bad-response';
  try {
    await client.chat(base);
  } catch (e) {
    if (!soft(e)) throw e;
    try {
      await client.chat({ ...base, includeUsage: false });
      caps.usage = false;
    } catch (e2) {
      if (!soft(e2)) throw e2;
      await client.chat({ ...base, stream: false });
      caps.stream = false;
    }
  }
  const attempt = async (stream) => {
    try {
      if (probeOk(await client.chat({ messages: PROBE_MESSAGES, tools: [PROBE], maxTokens: 2048, stream, includeUsage: caps.usage, signal }))) return true;
      caps.toolNote ||= '모델이 시험용 도구를 호출하지 않았습니다. 서버의 도구 파서가 모델과 맞는지 확인해 주세요.';
    } catch (e) {
      if (e.name === 'AbortError' || ['connect', 'auth', 'timeout'].includes(e.kind)) throw e;
      caps.toolNote = e.message;
    }
    return false;
  };
  if (caps.stream) caps.streamTools = await attempt(true);
  caps.tools = caps.streamTools || (await attempt(false));
  if (caps.tools) caps.toolNote = '';
  return caps;
}

/** 에이전트 정의의 model 을 등록된 LLM 연결에서 찾는다: 표시 이름, 모델명, 모델명의 마지막 부분 순서로 맞춘다(대소문자 무시) */
export function findProfile(profiles, name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return null;
  return profiles.find((p) => p.name.toLowerCase() === n) || profiles.find((p) => p.model.toLowerCase() === n) || profiles.find((p) => p.model.toLowerCase().split('/').pop() === n) || null;
}
