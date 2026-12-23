// 훅: 정해진 때에 사용자가 등록한 명령을 실행한다. 형식은 Claude Code 훅과 같다.
// 그래서 Claude Code 용으로 만든 훅 스크립트(예: PixelCrew 의 emit.js)를 그대로 쓸 수 있다.
//
// 내장 도구는 Claude Code 이름(Read, Write, Edit, Bash, WebFetch 등)으로 넘긴다(tools.js 의 toHook).
// 설정: { "hooks": { "PreToolUse": [ { "matcher": "Write|Edit|mcp__.*", "hooks": [ { "type": "command", "command": "...", "timeout": 60 } ] } ] } }
// 명령은 표준 입력으로 이벤트 JSON 을 받는다.
//   종료 코드 0: 성공. 표준 출력이 JSON 이면 결정을 읽고, 아니면 일부 이벤트에서 모델에 줄 참고 내용으로 쓴다.
//   종료 코드 2: 막는다. 표준 오류가 이유가 된다.
//   그 밖: 막지 않는 오류. 기록만 한다.
// { "type": "http", "url": "http://...", "headers": {...} } 는 이벤트 JSON 을 POST 로 보낸다(Claude Code 의 HTTP 훅).
//   2xx 응답의 본문을 명령의 표준 출력처럼 읽는다. 그 밖의 응답과 접속 실패는 막지 않는 오류다.
//   "allowedEnvVars": ["이름", ...] 에 적은 환경 변수만 url 과 headers 의 $이름 · ${이름} 자리에 채운다(Claude Code 와 같다).
//   url 에는 값을 주소 형식으로 바꿔 넣는다. 없는 변수는 빈 글자가 된다. PixelCrew 는 ?pty=$PIXELCREW_PTY 로 터미널을 알아본다.
// "async": true 인 훅은 기다리지 않는다. 결과(결정, 참고 내용)도 읽지 않는다. 알림만 보내는 훅(PixelCrew 등)에 쓴다.
import { spawn } from 'node:child_process';
import { killTree } from './proc.js';

export const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'SessionEnd'];
const OUT_MAX = 64 * 1024;
const DEFAULT_TIMEOUT = 60;

export class HookConfigError extends Error {}

/** 설정을 확인하고 쓸 수 있는 모양으로 바꾼다. 모르는 이벤트 이름은 오타일 가능성이 높아 오류로 알린다 */
export function parseHooks(value) {
  const v = typeof value === 'string' ? (value.trim() ? JSON.parse(value) : {}) : value || {};
  const hooks = v.hooks ?? v;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new HookConfigError('"hooks"는 객체여야 합니다.');
  const out = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!EVENTS.includes(event)) throw new HookConfigError(`"${event}"은(는) 지원하지 않는 이벤트입니다. 쓸 수 있는 이벤트: ${EVENTS.join(', ')}`);
    if (!Array.isArray(groups)) throw new HookConfigError(`"${event}"의 값은 배열이어야 합니다.`);
    out[event] = groups.map((g, i) => {
      if (!Array.isArray(g?.hooks)) throw new HookConfigError(`"${event}" ${i + 1}번째 항목에 "hooks" 배열이 없습니다.`);
      const matcher = typeof g.matcher === 'string' ? g.matcher : '';
      try {
        if (matcher && matcher !== '*') new RegExp(matcher);
      } catch {
        throw new HookConfigError(`"${event}"의 matcher "${matcher}"가 올바른 정규식이 아닙니다.`);
      }
      return {
        matcher,
        hooks: g.hooks.map((h) => {
          const timeout = Number(h?.timeout) > 0 ? Math.min(Number(h.timeout), 600) : DEFAULT_TIMEOUT;
          const async = h?.async === true;
          if (h?.type === 'http') {
            let url;
            try {
              url = new URL(String(h.url || ''));
            } catch {
              throw new HookConfigError(`"${event}"의 HTTP 훅에 올바른 url 이 없습니다.`);
            }
            if (!/^https?:$/.test(url.protocol)) throw new HookConfigError(`"${event}"의 HTTP 훅 주소는 http 나 https 여야 합니다.`);
            const headers = h.headers && typeof h.headers === 'object' && !Array.isArray(h.headers) ? Object.fromEntries(Object.entries(h.headers).map(([k, v]) => [k, String(v)])) : {};
            const vars = Array.isArray(h.allowedEnvVars) ? h.allowedEnvVars.filter((x) => typeof x === 'string' && ENV_NAME.test(x)) : [];
            return { type: 'http', url: String(h.url), headers, vars, timeout, async, label: String(h.url) };
          }
          if (h?.type !== 'command' || typeof h.command !== 'string' || !h.command.trim()) throw new HookConfigError(`"${event}"의 훅은 { "type": "command", "command": "..." } 이나 { "type": "http", "url": "..." } 모양이어야 합니다.`);
          return { type: 'command', command: h.command, timeout, async, label: h.command };
        }),
      };
    });
  }
  return out;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** allowedEnvVars 에 적은 변수만 $이름 · ${이름} 자리에 채운다 */
export function expandVars(text, vars, env, encode = (x) => x) {
  if (!vars?.length) return text;
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, b) => {
    const name = a || b;
    return vars.includes(name) ? encode(env[name] ?? '') : all;
  });
}

/** matcher 는 전체 일치로 본다. 비었거나 * 이면 모두 맞는다 */
function matches(matcher, target) {
  if (!matcher || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(target ?? '');
  } catch {
    return false;
  }
}

/** 명령 하나를 실행한다. 셸을 거치므로 Claude Code 훅의 명령 문자열을 그대로 쓸 수 있다 */
export function runCommand(command, input, { cwd, timeout = DEFAULT_TIMEOUT, env = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    const finish = (code, note) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr: note ? `${stderr}${stderr ? '\n' : ''}${note}` : stderr, ms: Date.now() - started });
    };
    try {
      child = spawn(command, { shell: true, cwd, env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: e.message, ms: 0 });
    }
    const timer = setTimeout(() => {
      killTree(child);
      finish(-1, `${timeout}초 안에 끝나지 않아 중단했습니다.`);
    }, timeout * 1000);
    child.stdout.on('data', (d) => { if (stdout.length < OUT_MAX) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < OUT_MAX) stderr += d; });
    child.on('error', (e) => finish(-1, e.message));
    child.on('close', (code) => finish(code ?? -1));
    child.stdin.on('error', () => {}); // 입력을 읽지 않고 끝나는 명령도 있다
    child.stdin.end(JSON.stringify(input));
  });
}

/** HTTP 훅 하나. 결과는 명령과 같은 모양으로 돌려준다 */
export async function runHttp(url, input, { headers = {}, timeout = DEFAULT_TIMEOUT } = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input), signal: AbortSignal.timeout(timeout * 1000) });
    const body = (await res.text()).slice(0, OUT_MAX);
    return res.ok ? { code: 0, stdout: body, stderr: '', ms: Date.now() - started } : { code: res.status, stdout: '', stderr: `HTTP ${res.status} ${body.slice(0, 500)}`, ms: Date.now() - started };
  } catch (e) {
    const why = e.name === 'TimeoutError' ? `${timeout}초 안에 응답이 없어 중단했습니다.` : `접속하지 못했습니다 (${e.cause?.code || e.message}).`;
    return { code: -1, stdout: '', stderr: why, ms: Date.now() - started };
  }
}

function runOne(h, input, { cwd, env }) {
  if (h.type !== 'http') return runCommand(h.command, input, { cwd, timeout: h.timeout, env });
  const all = { ...process.env, ...env };
  const headers = Object.fromEntries(Object.entries(h.headers).map(([k, v]) => [k, expandVars(v, h.vars, all)]));
  return runHttp(expandVars(h.url, h.vars, all, encodeURIComponent), input, { headers, timeout: h.timeout });
}

/**
 * 이벤트에 맞는 훅을 모두(동시에) 실행하고 결과를 합친다.
 * 돌려주는 값: {
 *   block: 막은 이유 | null        (종료 코드 2, decision: "block", permissionDecision: "deny")
 *   decision: 'allow' | 'deny' | 'ask' | null   (PreToolUse)
 *   context: string[]              (모델에 덧붙일 참고 내용)
 *   updatedInput: object | null    (PreToolUse 에서 입력을 바꿀 때)
 *   stop: 멈춘 이유 | null          ("continue": false)
 *   runs: [{ command, code, ms, stderr }]
 * }
 */
export async function runHooks(config, event, payload, { target, cwd, env, log = () => {} } = {}) {
  const result = { block: null, decision: null, context: [], updatedInput: null, stop: null, runs: [] };
  const list = (config?.[event] || []).filter((g) => matches(g.matcher, target)).flatMap((g) => g.hooks);
  if (!list.length) return result;
  const input = { hook_event_name: event, ...payload };
  const record = (h, r) => {
    const run = { event, target: target ?? '', command: h.label, code: r.code, ms: r.ms, stderr: r.stderr.slice(0, 2000), at: Date.now(), async: h.async };
    log(run);
    return run;
  };
  // 기다리지 않는 훅은 끝나면 기록만 남긴다
  for (const h of list.filter((x) => x.async)) runOne(h, input, { cwd, env }).then((r) => record(h, r));
  const outs = await Promise.all(list.filter((x) => !x.async).map((h) => runOne(h, input, { cwd, env }).then((r) => ({ ...r, hook: h }))));
  const rank = { deny: 3, ask: 2, allow: 1 };
  for (const r of outs) {
    const run = record(r.hook, r);
    result.runs.push(run);
    if (r.code === 2) {
      result.block ||= r.stderr.trim() || '훅이 막았습니다.';
      continue;
    }
    if (r.code !== 0) continue;
    const text = r.stdout.trim();
    let out = null;
    if (text.startsWith('{')) {
      try {
        out = JSON.parse(text);
      } catch { /* JSON 이 아니면 그냥 글로 본다 */ }
    }
    if (!out) {
      if (text && (event === 'UserPromptSubmit' || event === 'SessionStart')) result.context.push(text);
      continue;
    }
    if (out.continue === false) result.stop ||= out.stopReason || '훅이 작업을 멈췄습니다.';
    if (out.decision === 'block') result.block ||= out.reason || '훅이 막았습니다.';
    const hs = out.hookSpecificOutput || {};
    if (hs.additionalContext) result.context.push(String(hs.additionalContext));
    const d = hs.permissionDecision || (out.decision === 'approve' ? 'allow' : null);
    if (d && rank[d] && (!result.decision || rank[d] > rank[result.decision])) result.decision = d;
    if (d === 'deny') result.block ||= hs.permissionDecisionReason || out.reason || '훅이 막았습니다.';
    if (hs.updatedInput && typeof hs.updatedInput === 'object' && !Array.isArray(hs.updatedInput)) result.updatedInput = hs.updatedInput;
  }
  return result;
}
