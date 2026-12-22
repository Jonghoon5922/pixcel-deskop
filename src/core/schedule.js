// 예약 실행: 정한 때에 정한 지시를 보낸다.
// 실행은 Windows 작업 스케줄러가 맡는다(앱이 꺼져 있어도 돌고, 놓친 실행은 켜질 때 따라잡는다).
// 여기에는 예약을 검사하고, 사람이 읽을 설명과 다음 실행 시각을 만들고, 작업 스케줄러 XML 을 만드는 순수 함수만 둔다.

export const REPEATS = ['once', 'daily', 'weekdays', 'weekly', 'hourly'];
const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
const DAY_XML = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const PROMPT_MAX = 20_000;

export class ScheduleError extends Error {}

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * 화면에서 받은 값을 검사해 저장할 모양으로 만든다. old 가 있으면 실행 기록(last, chatId)을 이어받는다.
 * { id, name, prompt, folder, profile, repeat, time, date, days, every, chat, auto, enabled }
 */
export function normalizeSchedule(d, { old = null, newId, now = new Date() } = {}) {
  const name = String(d.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const prompt = String(d.prompt || '').trim();
  if (!prompt) throw new ScheduleError('할 일을 적어 주세요.');
  if (prompt.length > PROMPT_MAX) throw new ScheduleError(`할 일은 ${PROMPT_MAX.toLocaleString('ko')}자까지 적을 수 있습니다.`);
  const repeat = REPEATS.includes(d.repeat) ? d.repeat : null;
  if (!repeat) throw new ScheduleError('반복 방법을 골라 주세요.');
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(d.time || '') ? d.time : null;
  if (!time) throw new ScheduleError('시각을 HH:MM 으로 적어 주세요.');
  const s = {
    id: old?.id || newId(),
    name: name || prompt.replace(/\s+/g, ' ').slice(0, 30),
    prompt,
    folder: d.folder ? String(d.folder) : null,
    profile: d.profile ? String(d.profile) : null,
    repeat,
    time,
    date: null,
    days: [],
    every: 0,
    chat: d.chat === 'same' ? 'same' : 'new',
    auto: d.auto === true,
    enabled: d.enabled !== false,
    created: old?.created || now.getTime(),
    chatId: old?.chatId || null,
    last: old?.last || null,
  };
  if (repeat === 'once') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '') || Number.isNaN(new Date(`${d.date}T${time}:00`).getTime())) throw new ScheduleError('날짜를 골라 주세요.');
    s.date = d.date;
    if (s.enabled && new Date(`${d.date}T${time}:00`) <= now) throw new ScheduleError('이미 지난 때입니다. 앞으로의 날짜와 시각을 골라 주세요.');
  }
  if (repeat === 'weekly') {
    s.days = [...new Set((Array.isArray(d.days) ? d.days : []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort();
    if (!s.days.length) throw new ScheduleError('요일을 하나 이상 골라 주세요.');
  }
  if (repeat === 'hourly') {
    s.every = Number(d.every);
    if (!Number.isInteger(s.every) || s.every < 1 || s.every > 23) throw new ScheduleError('간격은 1시간부터 23시간 사이로 골라 주세요.');
  }
  if (old && old.chat !== s.chat) s.chatId = null;
  return s;
}

/** "매일 09:00" 같은 설명 */
export function describe(s) {
  if (s.repeat === 'once') return `${s.date} ${s.time} 한 번`;
  if (s.repeat === 'daily') return `매일 ${s.time}`;
  if (s.repeat === 'weekdays') return `평일 ${s.time}`;
  if (s.repeat === 'weekly') return `매주 ${s.days.map((x) => DAY_NAMES[x]).join('·')} ${s.time}`;
  return `${s.time}부터 ${s.every}시간마다`;
}

/** 다음 실행 시각(로컬). 없으면 null */
export function nextRun(s, now = new Date()) {
  if (!s.enabled) return null;
  const [h, m] = s.time.split(':').map(Number);
  if (s.repeat === 'once') {
    const t = new Date(`${s.date}T${s.time}:00`);
    return t > now ? t : null;
  }
  const at = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0);
  if (s.repeat === 'hourly') {
    // 예약을 만든 날의 그 시각부터 every 시간마다(작업 스케줄러의 시작 기준과 같다)
    const c = new Date(s.created);
    const base = new Date(c.getFullYear(), c.getMonth(), c.getDate(), h, m, 0, 0);
    if (base > now) return base;
    const step = s.every * 3600_000;
    return new Date(base.getTime() + (Math.floor((now - base) / step) + 1) * step);
  }
  for (let i = 0; i < 8; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    const t = at(d);
    if (t <= now) continue;
    const day = t.getDay();
    if (s.repeat === 'daily') return t;
    if (s.repeat === 'weekdays' && day >= 1 && day <= 5) return t;
    if (s.repeat === 'weekly' && s.days.includes(day)) return t;
  }
  return null;
}

const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function trigger(s) {
  // 시작 기준은 예약을 만든 날이다. 앱을 켤 때마다 다시 등록해도 매시간 반복의 박자가 바뀌지 않는다
  const start = `${s.repeat === 'once' ? s.date : localDate(new Date(s.created))}T${s.time}:00`;
  if (s.repeat === 'once') return `<TimeTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled></TimeTrigger>`;
  if (s.repeat === 'hourly') {
    return `<TimeTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled><Repetition><Interval>PT${s.every}H</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger>`;
  }
  if (s.repeat === 'daily') return `<CalendarTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>`;
  const days = s.repeat === 'weekdays' ? [1, 2, 3, 4, 5] : s.days;
  return `<CalendarTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled><ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek>${days.map((x) => `<${DAY_XML[x]} />`).join('')}</DaysOfWeek></ScheduleByWeek></CalendarTrigger>`;
}

/**
 * 작업 스케줄러에 등록할 XML. command·args 는 실행할 프로그램과 인자(이미 따옴표 처리한 한 줄).
 * 로그온한 동안에만 사용자 권한으로 돈다(DPAPI 로 저장한 키를 풀려면 그 사용자여야 한다).
 * 놓친 실행은 켜질 때 따라잡고, 배터리여도 돌고, 이미 돌고 있으면 새로 띄우지 않는다.
 */
export function taskXml(s, { command, args, description = '' }) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Author>PixelDesktop</Author><Description>${esc(description || `픽셀 데스크탑 예약: ${s.name}`)}</Description></RegistrationInfo>
  <Triggers>${trigger(s)}</Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>${s.enabled ? 'true' : 'false'}</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${esc(command)}</Command><Arguments>${esc(args)}</Arguments></Exec></Actions>
</Task>
`;
}
