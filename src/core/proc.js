// 자식 프로세스 도우미. 훅과 명령 실행 도구가 같이 쓴다.
import { execFile } from 'node:child_process';

/** 셸을 거쳐 실행했으므로 셸만 끝내면 그 안의 프로그램이 남는다. 윈도에서는 프로세스 트리를 통째로 끝낸다 */
export function killTree(child) {
  if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else child.kill('SIGKILL');
}
