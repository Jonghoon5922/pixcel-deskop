// migrate-check.mjs 가 Electron 으로 실행한다: 예전 판처럼 safeStorage 로 암호화한 설정을 만든다
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.PIXEL_DESKTOP_DATA;
app.setPath('userData', dir);
// 맨 위에서 ready 를 await 하면 ESM 진입점에서는 ready 가 오지 않는다
app.whenReady().then(async () => {
const enc = async (t) => (await safeStorage.encryptStringAsync(t)).toString('base64');
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
  profiles: [{ id: 'p1', name: '옛 연결', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', keyEnc: await enc('sk-old-key') }],
  activeProfile: 'p1',
  mcp: [{ id: 'm1', name: 'old', command: 'node', args: [], envKeys: ['TOKEN'], envEnc: await enc(JSON.stringify({ TOKEN: 'old-env' })), enabled: false, tools: {} }],
}));
app.quit();
});
