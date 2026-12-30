// Anthropic Messages API(Claude) 연결. LlmClient 와 같은 chat()/listModels() 모양으로 감싸서
// 에이전트는 OpenAI 형식의 대화를 그대로 쓰고, 여기서 Claude 형식으로 바꿔 보낸다.
import Anthropic from '@anthropic-ai/sdk';
import { LlmClient, LlmError, normalizeBaseUrl } from './llm.js';

/** 대화 기록에 붙여 두는 Claude 응답 원본. JSON 으로 나가지 않도록 심볼 키를 쓴다 */
export const BLOCKS = Symbol.for('pixel.anthropicBlocks');

export const ANTHROPIC_URL = 'https://api.anthropic.com';

/** 사용자가 넣은 주소에서 /v1, /v1/messages 를 떼어 SDK 가 쓰는 기본 주소로 맞춘다 */
export function normalizeAnthropicUrl(input) {
  const url = normalizeBaseUrl(input || ANTHROPIC_URL);
  return url.replace(/\/messages$/, '').replace(/\/v1$/, '');
}

// 안전 정책으로 거절하면 서버가 알아서 다른 모델로 이어 답하게 하는 모델들
const FALLBACK_MODELS = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5|opus-5-5|sonnet-5-5)$/;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// 오래된 대화를 줄이거나 지침이 바뀌어 앞부분이 달라져도, 맞지 않는 생각 블록만 빼고 진행하게 한다
const BINDING_BETA = 'thinking-binding-controls-2026-08-01';

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', pause_turn: 'stop', tool_use: 'tool_calls', max_tokens: 'length', refusal: 'refusal' };

const safeId = (id) => String(id || 'call').replace(/[^a-zA-Z0-9_-]/g, '_');

function parseArgs(s) {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** 받은 블록을 다시 보낼 때: 중간에 다른 모델로 넘어갔으면 경계 앞의 생각·도구 호출은 빼고, 결과가 없는 도구 호출도 뺀다 */
function echo(blocks, toolCalls) {
  const ids = new Set((toolCalls || []).map((c) => safeId(c.id)));
  const cut = blocks.findLastIndex((b) => b.type === 'fallback');
  return blocks.filter((b, i) => {
    if (i < cut && ['thinking', 'redacted_thinking', 'tool_use'].includes(b.type)) return false;
    if (b.type === 'tool_use') return ids.has(b.id);
    return true;
  });
}

/** OpenAI 형식 대화를 { system, messages } 로 바꾼다. 같은 역할이 이어지면 한 메시지로 합친다 */
export function toAnthropic(messages) {
  const system = [];
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  const text = (s) => (typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s));
  for (const m of messages) {
    if (m.role === 'system') {
      if (text(m.content)) system.push(text(m.content));
    } else if (m.role === 'user') {
      if (Array.isArray(m.content)) {
        // 첨부 이미지: OpenAI 형식의 data: 주소를 Claude 이미지 블록으로 바꾼다
        const blocks = m.content.flatMap((p) => {
          if (p.type === 'text') return p.text ? [{ type: 'text', text: p.text }] : [];
          const hit = /^data:([^;]+);base64,(.*)$/s.exec(p.image_url?.url || '');
          return hit ? [{ type: 'image', source: { type: 'base64', media_type: hit[1], data: hit[2] } }] : [];
        });
        push('user', blocks.length ? blocks : [{ type: 'text', text: '(빈 메시지)' }]);
      } else push('user', [{ type: 'text', text: text(m.content) || '(빈 메시지)' }]);
    } else if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: safeId(m.tool_call_id), content: text(m.content) || '(빈 결과)' }]);
    } else if (m.role === 'assistant') {
      if (m[BLOCKS]) {
        push('assistant', echo(m[BLOCKS], m.tool_calls));
        continue;
      }
      const blocks = [];
      if (text(m.content).trim()) blocks.push({ type: 'text', text: text(m.content) });
      for (const c of m.tool_calls || []) blocks.push({ type: 'tool_use', id: safeId(c.id), name: c.function.name, input: parseArgs(c.function.arguments) });
      push('assistant', blocks);
    }
  }
  // 첫 메시지는 user 여야 한다
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: [{ type: 'text', text: '(이전 대화)' }] });
  return { system: system.join('\n\n'), messages: out };
}

const toTools = (tools, stream) => tools.map((t) => {
  const f = t.function || t;
  const tool = { name: f.name, description: f.description || '', input_schema: f.parameters || { type: 'object', properties: {} } };
  // 스트리밍하면 긴 파일 내용도 조각으로 바로 받는다. 받은 입력은 도구가 직접 확인한다
  if (stream) tool.eager_input_streaming = true;
  return tool;
});

function toError(e, timedOut, idleMs, signal, guard = false) {
  if (signal?.aborted) return new DOMException('취소됨', 'AbortError');
  if (timedOut) return new LlmError('timeout', `서버가 ${Math.round(idleMs / 1000)}초 동안 응답하지 않았습니다.`);
  if (e instanceof LlmError) return e;
  // 픽셀 가드가 스스로 만든 오류(차단 등)는 가드의 안내를 그대로 보인다
  if (e instanceof Anthropic.APIError && e.error?.error?.type === 'pixel_guard_error' && typeof e.error.error.message === 'string') {
    const id = e.headers?.get?.('x-pixel-guard-id') || '';
    return new LlmError('guard', `${e.error.error.message}${id ? `\n가드 기록 번호: ${id}` : ''}`);
  }
  if (e instanceof Anthropic.APIError && e.status) {
    const detail = String(e.error?.error?.message || e.message || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const tail = detail ? `\n서버 응답: ${detail}` : '';
    if (e.status === 401 || e.status === 403) return new LlmError('auth', `Anthropic이 인증을 거부했습니다. Console에서 발급한 API 키를 확인해 주세요.${tail}`);
    if (e.status === 404) return new LlmError('model', `모델을 찾을 수 없습니다. 모델명을 확인해 주세요 (예: claude-opus-5-5).${tail}`);
    if (/prompt is too long|context window|too many tokens/i.test(detail)) return new LlmError('context', `대화가 모델의 문맥 길이를 넘었습니다. 새 대화를 시작해 주세요.${tail}`);
    if (e.status === 429) return new LlmError('http', `요청 한도를 넘었습니다. 잠시 뒤에 다시 시도해 주세요.${tail}`);
    if (e.status === 529) return new LlmError('http', `Anthropic 서버가 혼잡합니다. 잠시 뒤에 다시 시도해 주세요.${tail}`);
    return new LlmError('http', `서버가 오류를 돌려주었습니다 (HTTP ${e.status}).${tail}`);
  }
  if (e instanceof Anthropic.APIConnectionError || e instanceof TypeError) {
    const why = e.cause?.code || e.cause?.message || e.message;
    if (guard) return new LlmError('guard', `픽셀 가드에 연결할 수 없습니다. 픽셀 가드가 켜져 있는지 확인해 주세요. 이 연결은 가드를 거치도록 설정되어 있어서, 가드 없이는 보내지 않습니다.\n원인: ${why}`);
    return new LlmError('connect', `Anthropic 서버에 연결할 수 없습니다. 주소와 네트워크, 프록시를 확인해 주세요.\n원인: ${why}`);
  }
  // 도구 입력을 아예 읽지 못하면 SDK 가 이쪽으로 던진다
  return new LlmError('bad-response', `모델의 응답을 읽지 못했습니다. 다시 시도해 주세요.\n원인: ${e.message}`);
}

export class AnthropicClient {
  /**
   * headers: 요청마다 덧붙일 헤더
   * route: 픽셀 가드를 거치는 연결에서, 요청마다 보낼 주소를 정하는 함수. 가드로 보낼 수 없으면 오류를 던져서 보내지 않는다
   */
  constructor({ baseUrl, model, apiKey, fetch = globalThis.fetch, idleMs = 180_000, headers = null, route = null }) {
    this.kind = 'anthropic';
    this.baseUrl = normalizeAnthropicUrl(baseUrl);
    this.model = model;
    this.idleMs = idleMs;
    this.route = route;
    this.guard = Boolean(route);
    this.last = null; // 가드를 거친 마지막 답: { id, rerouted }
    this.make = (baseURL) => new Anthropic({
      apiKey: apiKey || 'missing-key',
      baseURL,
      defaultHeaders: headers || undefined,
      // 리다이렉트를 따라가면 대화와 키가 등록하지 않은 서버로 갈 수 있다
      fetch: async (url, init) => {
        const res = await fetch(url, { ...init, redirect: 'error' });
        const id = this.guard && /\/messages(\?|$)/.test(String(url)) ? res.headers.get('x-pixel-guard-id') || '' : '';
        if (id) this.last = { id, rerouted: res.headers.get('x-pixel-guard-rerouted') || '' };
        return res;
      },
      timeout: 60 * 60 * 1000, // 응답이 멈추는 것은 idleMs 로 따로 끊는다
      maxRetries: 2,
    });
    this.api = this.make(this.baseUrl);
    this.info = null;
  }

  /** 응답이 idleMs 동안 멈추면 끊는다 */
  async #guard(signal, run) {
    if (this.route) {
      const base = await this.route();
      if (base !== this.baseUrl) {
        this.baseUrl = base;
        this.api = this.make(base);
      }
    }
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
      return await run(ctl.signal, touch);
    } catch (e) {
      throw toError(e, timedOut, this.idleMs, signal, this.guard);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  listModels(signal) {
    return this.#guard(signal, async (s) => {
      const list = [];
      for await (const m of this.api.models.list({ limit: 100 }, { signal: s })) list.push({ id: String(m.id), contextTokens: Number(m.max_input_tokens) || null });
      return list;
    });
  }

  /** 모델이 adaptive thinking 을 지원하는지와 출력 한도를 한 번만 묻는다. 못 물으면 thinking 을 보내지 않는다 */
  async #modelInfo(signal) {
    if (this.info) return this.info;
    try {
      const m = await this.api.models.retrieve(this.model, {}, { signal });
      this.info = { adaptive: Boolean(m.capabilities?.thinking?.types?.adaptive?.supported), maxTokens: Number(m.max_tokens) || 32_000 };
    } catch (e) {
      if (signal?.aborted) throw e;
      this.info = { adaptive: false, maxTokens: 32_000 };
    }
    return this.info;
  }

  /** 돌려주는 값: { text, reasoning, toolCalls, usage, finish, blocks } — LlmClient.chat 과 같다 */
  chat({ messages, tools, stream = true, maxTokens, signal, onDelta = () => {} }) {
    return this.#guard(signal, async (s, touch) => {
      const info = await this.#modelInfo(s);
      touch();
      const { system, messages: converted } = toAnthropic(messages);
      const limit = stream ? Math.min(info.maxTokens, 64_000) : Math.min(info.maxTokens, 16_000);
      const body = {
        model: this.model,
        max_tokens: info.adaptive ? Math.max(maxTokens || limit, 4096) : maxTokens || limit,
        messages: converted,
        // 대화의 앞부분(도구, 지침, 지난 대화)을 캐시해 다음 요청의 비용과 시간을 줄인다
        cache_control: { type: 'ephemeral' },
      };
      if (system) body.system = system;
      if (tools?.length) body.tools = toTools(tools, stream);
      const betas = [];
      if (info.adaptive) {
        body.thinking = { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } };
        betas.push(BINDING_BETA);
      }
      if (FALLBACK_MODELS.test(this.model)) {
        body.fallbacks = 'default';
        betas.push(FALLBACK_BETA);
      }
      if (betas.length) body.betas = betas;

      const out = { text: '', reasoning: '', toolCalls: [], usage: null, finish: null, blocks: null };
      let msg;
      // 조각으로 받은 도구 입력 원문. SDK 는 깨진 JSON 도 너그럽게 읽어 잘린 값을 줄 수 있으므로 원문을 따로 검사한다
      const rawInput = new Map();
      if (stream) {
        const st = this.api.beta.messages.stream(body, { signal: s });
        for await (const ev of st) {
          touch();
          if (ev.type !== 'content_block_delta') continue;
          if (ev.delta.type === 'text_delta' && ev.delta.text) onDelta({ text: ev.delta.text, reasoning: '' });
          else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) onDelta({ text: '', reasoning: ev.delta.thinking });
          else if (ev.delta.type === 'input_json_delta') rawInput.set(ev.index, (rawInput.get(ev.index) || '') + ev.delta.partial_json);
        }
        msg = await st.finalMessage();
      } else {
        msg = await this.api.beta.messages.create(body, { signal: s });
      }

      const content = msg.content || [];
      out.finish = FINISH[msg.stop_reason] || msg.stop_reason || 'stop';
      const u = msg.usage || {};
      out.usage = { input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0 };
      if (msg.stop_reason === 'refusal') {
        // 거절한 답변은 중간까지 왔더라도 완성된 답으로 쓰지 않는다
        const why = msg.stop_details?.category ? ` (분류: ${msg.stop_details.category})` : '';
        out.text = `[모델이 안전 정책에 따라 이 요청에 답하지 않았습니다${why}.]`;
        return out;
      }
      out.reasoning = content.filter((b) => b.type === 'thinking').map((b) => b.thinking).filter(Boolean).join('\n\n');
      out.text = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (!stream) {
        if (out.reasoning) onDelta({ text: '', reasoning: out.reasoning });
        if (out.text) onDelta({ text: out.text, reasoning: '' });
      }
      // 출력 한도에서 잘린 도구 입력은 실행하지 않는다
      const calls = msg.stop_reason === 'max_tokens' ? [] : content.filter((b) => b.type === 'tool_use');
      out.toolCalls = calls.map((b) => {
        const raw = rawInput.get(content.indexOf(b));
        // 원문이 올바른 JSON 이 아니면 원문을 그대로 넘겨, 도구가 실행하지 않고 모델에게 오류로 알리게 한다
        if (raw?.trim()) {
          try { JSON.parse(raw); } catch { return { id: b.id, name: b.name, arguments: raw }; }
        }
        return { id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) };
      });
      out.blocks = content.filter((b) => b.type !== 'tool_use' || calls.includes(b));
      return out;
    });
  }
}

/** 등록 정보의 종류(kind)에 맞는 연결을 만든다. 없으면 OpenAI 호환이다 */
export function createClient(opts) {
  return opts.kind === 'anthropic' ? new AnthropicClient(opts) : new LlmClient(opts);
}
