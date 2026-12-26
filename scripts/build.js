// 설치 파일을 만든다(npm run dist). 만든 커밋과 저장소 주소를 설치본의 package.json(pixelDesktopBuild)에 적어,
// 설치본이 어느 소스에서 나왔는지 알 수 있게 한다. 끝나면 같은 커밋에 태그를 다는 릴리스 명령을 보여 준다(실행하지는 않는다).
//   node scripts/build.js [--out <폴더>]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(import.meta.dirname, '..');
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return ''; // git 이 없거나 압축으로 받은 소스
  }
};

/** 주소에 들어 있는 계정·토큰을 뗀다. 설치본에 남으면 안 된다 */
export const stripCreds = (url) => String(url || '').trim().replace(/^(\w+:\/\/)[^/@]*@/, '$1');

/** 설치본에 적을 빌드 정보. dirty 는 커밋하지 않은 변경이 있었다는 뜻이다 */
export function buildInfo() {
  return {
    commit: git('rev-parse', 'HEAD'),
    repo: stripCreds(git('remote', 'get-url', 'origin')),
    dirty: Boolean(git('status', '--porcelain', '--untracked-files=no')),
    at: new Date().toISOString(),
  };
}

/** 릴리스를 올리는 명령. 만든 커밋에 태그가 달리도록 --target 을 준다 */
export function releaseCommand(version, commit, dir = 'dist') {
  const exe = `${dir}/PixelDesktop-Setup-${version}.exe`;
  return `gh release create v${version} ${exe} ${exe}.blockmap ${dir}/latest.yml --target ${commit} --title v${version}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--out');
  const out = i > 0 ? path.resolve(process.argv[i + 1]) : null;
  const info = buildInfo();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const { build, Platform } = await import('electron-builder');
  console.log(`빌드: ${pkg.version} · ${info.commit.slice(0, 7) || '커밋 모름'}${info.dirty ? ' (커밋 안 한 변경 있음)' : ''}`);
  const files = await build({
    projectDir: ROOT,
    targets: Platform.WINDOWS.createTarget('nsis'),
    publish: 'never',
    // package.json 의 build 설정에 합쳐진다. 전체를 다시 넘기면 publish 가 겹쳐 설정 오류가 난다
    config: {
      ...(out ? { directories: { output: out } } : {}),
      extraMetadata: { pixelDesktopBuild: info },
    },
  });
  console.log(files.filter((f) => f.endsWith('.exe')).join('\n'));
  if (info.dirty || !info.commit) console.log('커밋한 소스로 만든 것이 아니므로 릴리스에 올리지 않는다.');
  else console.log(`점검한 뒤 올리는 명령:\n  ${releaseCommand(pkg.version, info.commit, out || 'dist')}`);
}
