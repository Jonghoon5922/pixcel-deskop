// 픽셀 가드(로컬 보안 게이트웨이) 연결.
// 가드는 독립된 프로그램이고 127.0.0.1 에서만 듣는다. 연결 설정에서 "가드 거치기"를 고르면 요청을 실제 LLM 주소 대신 가드의 주소로 보낸다.
// 가드가 꺼져 있으면 켜 보고, 그래도 안 되면 보내지 않는다. 가드를 건너뛰어 실제 주소로 보내는 일은 없다.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const GUARD_PORT = 4141;
const NAME = /^[a-z0-9][a-z0-9._-]*$/i;

export class GuardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardError';
    this.kind = 'guard';
  }
}

/** 설정의 guard: { port, path }. path 는 가드의 실행 파일이나 소스 폴더다(꺼져 있을 때 켜는 데 쓴다) */
export function guardSettings(settings) {
  const g = settings?.guard || {};
  const port = Number(g.port);
  return { port: Number.isInteger(port) && port > 0 && port < 65536 ? port : GUARD_PORT, path: String(g.path || '').trim() };
}

/** 가드에 등록한 목적지 이름. 가드와 같은 규칙으로 확인한다 */
export function guardName(value) {
  const name = String(value || '').trim();
  if (name && !NAME.test(name)) throw new GuardError('픽셀 가드의 목적지 이름에는 영문자, 숫자, ".", "_", "-" 만 쓸 수 있습니다.');
  return name;
}

/** 이름으로 고른 목적지의 주소. 가드는 /u/<이름>/v1 을 그 목적지의 /v1 로 보낸다 */
export function guardBaseUrl(port, name) {
  return `http://127.0.0.1:${port}/u/${encodeURIComponent(name)}/v1`;
}

/** 가드가 켜져 있는지와 등록된 목적지를 확인한다. 꺼져 있거나 다른 프로그램이 그 포트를 쓰면 on 이 false 다 */
export async function guardStatus(port, { fetch = globalThis.fetch, timeoutMs = 1500 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/guard/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const j = res.ok ? await res.json() : null;
    if (j?.name !== 'pixel-guard') return { on: false };
    const upstreams = (Array.isArray(j.upstreams) ? j.upstreams : []).map((u) => ({ name: String(u.name), zone: u.zone === 'internal' ? 'internal' : 'external' }));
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
 * 켜지지 않거나 목적지가 없으면 GuardError 를 던진다.
 */
export async function ensureGuard({ port, path: target, name, fetch, waitMs = 20_000, launch = startGuard }) {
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
  if (name && !st.upstreams.some((u) => u.name.toLowerCase() === name.toLowerCase())) {
    const have = st.upstreams.map((u) => u.name).join(', ') || '없음';
    throw new GuardError(`픽셀 가드에 목적지 "${name}" 이(가) 없습니다(등록된 목적지: ${have}). 픽셀 가드의 "목적지"에서 등록하거나, 연결 설정에서 다른 목적지를 골라 주세요.`);
  }
  return st;
}
