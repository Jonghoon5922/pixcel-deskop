// 사용자 PATH(HKCU\Environment\Path)에 폴더를 넣거나 뺀다. Windows 전용.
// .NET 의 Environment.SetEnvironmentVariable 은 %USERPROFILE% 같은 변수를 풀어 REG_SZ 로 써 버리므로,
// 레지스트리 값을 풀지 않은 채로 읽고 원래 종류(REG_EXPAND_SZ/REG_SZ) 그대로 쓴다.
// 폴더 경로는 명령줄이 아니라 환경 변수로 넘긴다.
import { execFile } from 'node:child_process';

const SCRIPT = `
$ErrorActionPreference = 'Stop'
$dir = $env:PIXEL_PATH_DIR.TrimEnd('\\')
$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:PIXEL_PATH_KEY)
$name = $env:PIXEL_PATH_NAME
$old = [string]$k.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
if ($k.GetValueNames() -contains $name) { $kind = $k.GetValueKind($name) }
$parts = @($old -split ';' | Where-Object { $_ -ne '' -and $_.TrimEnd('\\') -ine $dir })
$had = ($old -split ';' | Where-Object { $_.TrimEnd('\\') -ieq $dir }).Count -gt 0
if ($env:PIXEL_PATH_OP -eq 'add') { $parts += $dir }
if ($env:PIXEL_PATH_OP -ne 'check') {
  $new = $parts -join ';'
  if ($new -ne $old) {
    $k.SetValue($name, $new, $kind)
    if ($env:PIXEL_PATH_KEY -eq 'Environment') {
      # 열려 있는 탐색기 등에 환경 변수가 바뀌었다고 알린다
      [Environment]::SetEnvironmentVariable('PIXEL_PATH_REFRESH', '1', 'User')
      [Environment]::SetEnvironmentVariable('PIXEL_PATH_REFRESH', $null, 'User')
    }
  }
}
[Console]::Out.Write($(if ($had) { 'yes' } else { 'no' }))
`;

/**
 * op: 'add' | 'remove' | 'check'. 바꾸기 전에 그 폴더가 들어 있었는지 돌려준다.
 * key, name 은 시험에서 다른 레지스트리 값을 쓰려고 둔다.
 */
export function userPath(op, dir, { key = 'Environment', name = 'Path' } = {}) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Windows 에서만 쓸 수 있습니다.'));
  return new Promise((resolve, reject) => {
    const exe = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    execFile(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT], {
      windowsHide: true,
      timeout: 20000,
      env: { ...process.env, PIXEL_PATH_OP: op, PIXEL_PATH_DIR: dir, PIXEL_PATH_KEY: key, PIXEL_PATH_NAME: name },
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`PATH 를 고치지 못했습니다: ${(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(stdout.trim() === 'yes');
    });
  });
}

/** pixel.cmd 내용. Node 22 이상이 있으면 그것으로, 없으면 앱 실행 파일의 Node 모드로 실행한다 */
export function shimText({ exe, script }) {
  return [
    '@echo off',
    'setlocal',
    'rem 픽셀 데스크탑이 만든 파일입니다. 앱을 켤 때마다 다시 씁니다.',
    `set "PIXEL_SCRIPT=${script}"`,
    'where node >nul 2>nul',
    'if errorlevel 1 goto app',
    'for /f "tokens=1 delims=v." %%v in (\'node -v\') do set PIXEL_NODE_MAJOR=%%v',
    'if %PIXEL_NODE_MAJOR% LSS 22 goto app',
    'node "%PIXEL_SCRIPT%" %*',
    'exit /b',
    ':app',
    'set ELECTRON_RUN_AS_NODE=1',
    `"${exe}" "%PIXEL_SCRIPT%" %*`,
    'exit /b',
    '',
  ].join('\r\n');
}
