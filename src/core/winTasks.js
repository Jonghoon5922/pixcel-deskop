// Windows 작업 스케줄러(schtasks.exe) 호출. 작업은 한 폴더(\PixelDesktop\) 아래에 예약 ID 이름으로 둔다.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const supported = () => process.platform === 'win32';
const SAFE = /^[\w-]{1,64}$/;

function schtasks(args) {
  return new Promise((resolve, reject) => {
    execFile(`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\schtasks.exe`, args, { windowsHide: true, timeout: 30_000, encoding: 'buffer' }, (err, stdout, stderr) => {
      // schtasks 는 콘솔 코드 페이지로 출력한다. 오류 문구만 쓰므로 읽을 수 있는 만큼만 푼다
      const text = (b) => new TextDecoder(process.env.PIXEL_CONSOLE_CP || 'euc-kr').decode(b || Buffer.alloc(0)).trim();
      if (err) reject(Object.assign(new Error(text(stderr) || text(stdout) || err.message), { code: err.code }));
      else resolve(text(stdout));
    });
  });
}

const taskName = (folder, id) => {
  if (!SAFE.test(id)) throw new Error('예약 ID 가 올바르지 않습니다.');
  return `\\${folder}\\${id}`;
};

/** XML 로 작업을 만들거나 덮어쓴다 */
export async function registerTask(folder, id, xml) {
  const file = path.join(os.tmpdir(), `pixel-task-${randomUUID()}.xml`);
  await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
  try {
    await schtasks(['/Create', '/TN', taskName(folder, id), '/XML', file, '/F']);
  } finally {
    await fs.rm(file, { force: true });
  }
}

/** 작업을 지운다. 없으면 조용히 넘어간다 */
export async function removeTask(folder, id) {
  try {
    await schtasks(['/Delete', '/TN', taskName(folder, id), '/F']);
  } catch (e) {
    if (!(await listTasks(folder)).includes(id)) return;
    throw e;
  }
}

/** 지금 바로 실행한다 */
export function runTask(folder, id) {
  return schtasks(['/Run', '/TN', taskName(folder, id)]);
}

/** 폴더 안의 작업 이름(예약 ID) 목록 */
export async function listTasks(folder) {
  let out;
  try {
    out = await schtasks(['/Query', '/FO', 'CSV', '/NH']);
  } catch {
    return [];
  }
  const prefix = `"\\${folder}\\`;
  return [...new Set(out.split(/\r?\n/).filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).split('"')[0]))];
}

/** 빈 작업 폴더를 지운다(시험 뒤 정리용). 작업이 남아 있으면 지우지 않는다 */
export function removeFolder(folder) {
  if (!SAFE.test(folder)) return Promise.reject(new Error('폴더 이름이 올바르지 않습니다.'));
  return new Promise((resolve) => {
    const ps = `$s = New-Object -ComObject Schedule.Service; $s.Connect(); try { $s.GetFolder('\\').DeleteFolder('${folder}', 0) } catch {}`;
    execFile(`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20_000 }, () => resolve());
  });
}
