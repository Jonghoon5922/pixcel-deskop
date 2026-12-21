// 자동 업데이트: 설치 파일로 깐 앱만 GitHub Releases(package.json 의 build.publish)에서 새 버전을 확인해 받아 둔다.
// 다 받으면 화면에 "다시 시작해 업데이트" 단추를 띄운다. 누르지 않고 앱을 끄면 끌 때 조용히 설치된다.
// 저장소가 비공개인 동안에는 확인이 실패하는데, 기록만 하고 화면에는 알리지 않는다.
//
// 환경 변수
//   PIXEL_NO_UPDATE=1       확인하지 않는다(점검 스크립트용)
//   PIXEL_UPDATE_URL=<주소>  GitHub 대신 그 주소(latest.yml 과 설치 파일이 있는 폴더)에서 받는다(시험용)
import updaterPkg from 'electron-updater';

const { autoUpdater } = updaterPkg;
const CHECK_EVERY = 4 * 60 * 60 * 1000;
const FIRST_CHECK = 10_000;

/** 지금 상태. state: off | idle | checking | downloading | ready | none | error */
let status = { state: 'off', current: '', version: '', percent: 0 };

export function updateStatus() {
  return status;
}

export function startUpdates({ app, send, log = console.log }) {
  status = { ...status, current: app.getVersion() };
  if (!app.isPackaged || process.env.PIXEL_NO_UPDATE === '1') return;
  const set = (patch) => {
    status = { ...status, ...patch };
    send('update', status);
  };
  if (process.env.PIXEL_UPDATE_URL) autoUpdater.setFeedURL({ provider: 'generic', url: process.env.PIXEL_UPDATE_URL });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = { info: () => {}, warn: (m) => log(`업데이트: ${m}`), error: (m) => log(`업데이트 오류: ${m}`), debug: () => {} };
  autoUpdater.on('checking-for-update', () => set({ state: 'checking' }));
  autoUpdater.on('update-available', (i) => set({ state: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('update-not-available', () => set({ state: 'none' }));
  autoUpdater.on('download-progress', (p) => set({ state: 'downloading', percent: Math.floor(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => set({ state: 'ready', version: i.version, percent: 100 }));
  autoUpdater.on('error', (e) => {
    log(`업데이트 확인 실패: ${String(e?.message || e).split('\n')[0]}`);
    // 받아 둔 업데이트가 있으면 그 상태를 지킨다
    if (status.state !== 'ready') set({ state: 'error' });
  });
  const check = () => {
    if (status.state === 'ready' || status.state === 'downloading') return;
    autoUpdater.checkForUpdates().catch(() => {});
  };
  setTimeout(check, FIRST_CHECK);
  setInterval(check, CHECK_EVERY).unref?.();
}

/** 받아 둔 새 버전을 설치하고 다시 켠다. 먼저 정리할 일(beforeQuit)을 마친다 */
export async function installUpdate(beforeQuit) {
  if (status.state !== 'ready') throw new Error('받아 둔 업데이트가 없습니다.');
  await beforeQuit();
  autoUpdater.quitAndInstall(true, true);
}
