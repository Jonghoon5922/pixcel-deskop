// 비밀 값(API 키, MCP 환경 변수·헤더) 암호화.
// Windows DPAPI(현재 사용자 범위)를 써서 데스크탑 앱과 CLI(pixel)가 같은 암호문을 풀 수 있게 한다.
// Electron 의 safeStorage 암호문은 Electron 밖에서 풀 수 없기 때문이다.
// crypt32.dll 을 koffi(FFI)로 직접 부르고(수 ms), koffi 를 못 쓰면 PowerShell 로 부른다(약 1초).
// PowerShell 에는 값을 명령줄이 아니라 표준 입력으로 넘긴다(프로세스 목록에 드러나지 않게).
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

export const PREFIX = 'dpapi:';
// 같은 사용자의 다른 프로그램이 DPAPI 로 만든 값과 섞이지 않게 붙이는 값
const ENTROPY = 'PixelDesktop.secret.v1';

export const dpapiAvailable = () => process.platform === 'win32';
export const isDpapi = (s) => typeof s === 'string' && s.startsWith(PREFIX);

const UI_FORBIDDEN = 1;

/** crypt32 함수를 한 번만 불러 둔다. 못 쓰면 null */
let ffi;
function native() {
  if (ffi !== undefined) return ffi;
  ffi = null;
  if (process.platform !== 'win32' || process.env.PIXEL_DPAPI === 'powershell') return ffi;
  try {
    const k = createRequire(import.meta.url)('koffi');
    const crypt32 = k.load('crypt32.dll');
    const kernel32 = k.load('kernel32.dll');
    k.struct('PIXEL_DATA_BLOB', { cbData: 'uint32', pbData: 'void *' });
    const fns = {
      Protect: crypt32.func('bool __stdcall CryptProtectData(PIXEL_DATA_BLOB *pDataIn, const char16_t *szDataDescr, PIXEL_DATA_BLOB *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, _Out_ PIXEL_DATA_BLOB *pDataOut)'),
      Unprotect: crypt32.func('bool __stdcall CryptUnprotectData(PIXEL_DATA_BLOB *pDataIn, void *ppszDataDescr, PIXEL_DATA_BLOB *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, _Out_ PIXEL_DATA_BLOB *pDataOut)'),
    };
    const LocalFree = kernel32.func('void * __stdcall LocalFree(void *hMem)');
    const entropy = Buffer.from(ENTROPY, 'utf8');
    ffi = (op, data) => {
      const out = {};
      if (!fns[op]({ cbData: data.length, pbData: data }, null, { cbData: entropy.length, pbData: entropy }, null, null, UI_FORBIDDEN, out)) return null;
      try {
        // Electron 은 외부 메모리를 그대로 보는 버퍼를 막으므로 복사해서 읽는다
        return Buffer.from(k.decode(out.pbData, 'uint8_t', out.cbData));
      } finally {
        LocalFree(out.pbData);
      }
    };
  } catch {
    ffi = null;
  }
  return ffi;
}

const failText = (op) => (op === 'Protect' ? '이 PC에서 비밀 값을 암호화하지 못했습니다.' : '저장된 비밀 값을 풀지 못했습니다. 다른 사용자나 다른 PC에서 저장한 값일 수 있습니다.');

/** 바이트를 받아 바이트를 돌려준다 */
async function dpapi(op, data) {
  const f = native();
  if (f) {
    let r;
    try {
      r = f(op, data);
    } catch {
      ffi = null; // 이 런타임에서 FFI 가 안 되면 이후로는 PowerShell 을 쓴다
      return dpapi(op, data);
    }
    if (!r) throw new Error(failText(op));
    return r;
  }
  return Buffer.from(await powershell(op, data.toString('base64')), 'base64');
}

const SCRIPT = (op) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$e = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$out = [Security.Cryptography.ProtectedData]::${op}($in, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($out))
`;

function powershell(op, b64) {
  return new Promise((resolve, reject) => {
    const exe = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const child = execFile(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT(op)], { windowsHide: true, timeout: 20000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) reject(new Error(failText(op)));
      else resolve(stdout.trim());
    });
    child.stdin.end(b64);
  });
}

/** 글을 암호화해 "dpapi:<base64>" 로 돌려준다 */
export async function protect(text) {
  if (!dpapiAvailable()) throw new Error('이 운영체제에서는 DPAPI 를 쓸 수 없습니다.');
  return PREFIX + (await dpapi('Protect', Buffer.from(String(text), 'utf8'))).toString('base64');
}

/** protect 로 만든 값을 푼다 */
export async function unprotect(value) {
  if (!isDpapi(value)) throw new Error('DPAPI 암호문이 아닙니다.');
  if (!dpapiAvailable()) throw new Error('이 운영체제에서는 DPAPI 를 쓸 수 없습니다.');
  return (await dpapi('Unprotect', Buffer.from(value.slice(PREFIX.length), 'base64'))).toString('utf8');
}
