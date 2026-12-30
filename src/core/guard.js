// 픽셀 가드(로컬 보안 게이트웨이) 연결.
// 가드는 독립된 프로그램이고 127.0.0.1 에서만 듣는다. 연결 설정에서 "가드 거치기"를 고르면 요청을 실제 LLM 주소 대신 가드의 주소로 보낸다.
// 가드가 꺼져 있으면 켜 보고, 그래도 안 되면 보내지 않는다. 가드를 건너뛰어 실제 주소로 보내는 일은 없다.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const GUARD_PORT = 4141;

export class GuardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardError';
    this.kind = 'guard';
  }
}

/** 설치한 픽셀 가드의 실행 파일을 찾는다. PIXEL_GUARD_APP 이 있으면 그 값만 쓴다(빈 값이면 찾지 않는다) */
export function findGuard(env = process.env) {
  if (env.PIXEL_GUARD_APP !== undefined) return env.PIXEL_GUARD_APP && fs.existsSync(env.PIXEL_GUARD_APP) ? env.PIXEL_GUARD_APP : '';
  if (process.platform !== 'win32' || !env.LOCALAPPDATA) return '';
  const programs = path.join(env.LOCALAPPDATA, 'Programs');
  for (const rel of ['pixel-guard/Pixel Guard.exe', 'Pixel Guard/Pixel Guard.exe', 'pixel-guard/PixelGuard.exe']) {
    const file = path.join(programs, rel);
    if (fs.existsSync(file)) return file;
  }
  return '';
}

/**
 * 설정의 guard: { port, path }. path 는 가드의 실행 파일이나 소스 폴더다(꺼져 있을 때 켜는 데 쓴다).
 * 넣지 않았으면 설치한 가드를 찾아서 쓴다. set 은 사용자가 직접 넣은 값이다
 */
export function guardSettings(settings, env = process.env) {
  const g = settings?.guard || {};
  const port = Number(g.port);
  const set = String(g.path || '').trim();
  return { port: Number.isInteger(port) && port > 0 && port < 65536 ? port : GUARD_PORT, path: set || findGuard(env), set };
}

/** 두 주소가 같은 곳인지: 출처(origin)와 경로를 비교한다. 끝의 / 와 호스트의 대소문자는 무시한다 */
export function sameBase(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

/** 가드에 등록된 목적지 가운데 주소가 같은 것 */
export function matchUpstream(status, baseUrl) {
  return status?.upstreams?.find((u) => u.baseUrl && sameBase(u.baseUrl, baseUrl)) || null;
}

/**
 * 이름으로 고른 목적지의 주소. 가드는 /u/<이름>/v1 을 그 목적지의 /v1 로 보낸다.
 * Claude API 연결은 SDK 가 주소 뒤에 /v1/messages 를 붙이므로 /v1 을 뺀 주소를 준다
 */
export function guardBaseUrl(port, name, kind = 'openai') {
  return `http://127.0.0.1:${port}/u/${encodeURIComponent(name)}${kind === 'anthropic' ? '' : '/v1'}`;
}

/**
 * 가드의 목적지와 대조할 주소. 가드의 목적지는 /v1 까지 적은 주소다.
 * Claude API 연결은 주소를 /v1 없이 적거나 비워 두므로(기본 주소) /v1 을 붙여서 맞춘다. baseUrl 은 정리한 주소여야 한다
 */
export function guardTarget(kind, baseUrl) {
  if (kind !== 'anthropic') return baseUrl;
  return `${String(baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/messages$/, '').replace(/\/v1$/, '')}/v1`;
}

/** 가드가 켜져 있는지와 등록된 목적지를 확인한다. 꺼져 있거나 다른 프로그램이 그 포트를 쓰면 on 이 false 다 */
export async function guardStatus(port, { fetch = globalThis.fetch, timeoutMs = 1500 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/guard/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const j = res.ok ? await res.json() : null;
    if (j?.name !== 'pixel-guard') return { on: false };
    const upstreams = (Array.isArray(j.upstreams) ? j.upstreams : []).map((u) => ({ name: String(u.name), zone: u.zone === 'internal' ? 'internal' : 'external', baseUrl: typeof u.baseUrl === 'string' ? u.baseUrl : '' }));
    return { on: true, version: String(j.version || ''), paused: Boolean(j.paused), upstreams };
  } catch {
    return { on: false };
  }
}

/** 가드를 켜는 명령. 실행 파일이면 그대로, 소스 폴더면 그 폴더의 Electron 으로 켠다. 켤 수 없으면 null */
export function guardCommand(target) {
  if (!target) return null;
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return null;
  }
  // --hidden: 창을 열지 않고 트레이에서만 시작한다
  if (stat.isFile()) return { cmd: target, args: ['--hidden'], cwd: path.dirname(target) };
  const electron = path.join(target, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!fs.existsSync(path.join(target, 'package.json')) || !fs.existsSync(electron)) return null;
  return { cmd: electron, args: ['.', '--hidden'], cwd: target };
}

/** 가드를 따로 떨어진 프로그램으로 켠다. 픽셀을 꺼도 가드는 켜진 채로 둔다 */
export function startGuard(target) {
  const c = guardCommand(target);
  if (!c) return false;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(c.cmd, c.args, { cwd: c.cwd, env, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return true;
}

/**
 * 가드를 거쳐 보낼 수 있는지 확인한다. 꺼져 있으면 켜고 기다린다.
 * baseUrl 을 주면 주소가 같은 목적지를 가드에서 찾아 upstream 으로 돌려준다.
 * 켜지 않거나 같은 주소의 목적지가 없으면 GuardError 를 던진다. 그러면 요청을 보내지 않는다.
 */
export async function ensureGuard({ port, path: target, baseUrl, fetch, waitMs = 20_000, launch = startGuard }) {
  let st = await guardStatus(port, { fetch });
  if (!st.on) {
    let started = false;
    try {
      started = launch(target);
    } catch {
      started = false;
    }
    if (!started) {
      throw new GuardError(`픽셀 가드가 꺼져 있습니다(127.0.0.1:${port}). 픽셀 가드를 켠 뒤 다시 보내 주세요. 이 연결은 가드를 거치도록 설정되어 있어서, 가드 없이는 보내지 않습니다.${target ? '\n설정한 위치에서 픽셀 가드를 켜지 못했습니다. "도구와 훅"의 픽셀 가드 위치를 확인해 주세요.' : ''}`);
    }
    const until = Date.now() + waitMs;
    while (!st.on && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 400));
      st = await guardStatus(port, { fetch });
    }
    if (!st.on) throw new GuardError(`픽셀 가드를 켰지만 ${Math.round(waitMs / 1000)}초 안에 응답하지 않았습니다(127.0.0.1:${port}). 가드의 포트 설정을 확인해 주세요. 가드 없이는 보내지 않습니다.`);
  }
  if (!baseUrl) return st;
  const upstream = matchUpstream(st, baseUrl);
  if (upstream) return { ...st, upstream };
  if (st.upstreams.length && st.upstreams.every((u) => !u.baseUrl)) {
    throw new GuardError('픽셀 가드가 목적지의 주소를 알려 주지 않습니다. 픽셀 가드를 최신 판으로 바꿔 주세요. 주소를 확인하지 못하면 보내지 않습니다.');
  }
  const have = st.upstreams.map((u) => `${u.name}(${u.baseUrl})`).join(', ') || '없음';
  throw new GuardError(`픽셀 가드에 이 연결의 서버 주소(${baseUrl})가 목적지로 등록되어 있지 않습니다. 픽셀 가드의 "목적지"에 이 주소를 등록해 주세요. 주소가 다른 목적지로는 보내지 않습니다.\n등록된 목적지: ${have}`);
}
