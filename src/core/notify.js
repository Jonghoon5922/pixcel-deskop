// 사용자가 다른 창을 보는 동안 알릴 일과 문구를 정한다. 띄우는 일은 데스크탑(src/main/main.js)이 한다.
import { CHOICES, choiceOf } from './tools.js';

const short = (text, n) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** 승인을 기다릴 때의 알림. 명령이나 파일 내용은 잠금 화면에도 보일 수 있어 도구 이름만 적는다 */
export function approvalNotice(chat, info) {
  const what = info.builtin ? CHOICES[choiceOf(info.tool)]?.title || info.tool : `${info.server} 서버의 ${info.tool}`;
  return { title: `승인을 기다립니다: ${short(chat.title, 40)}`, body: `${what}${info.agent ? ` (하위 작업 "${short(info.agent, 40)}")` : ''}` };
}

/** 답변이 끝났을 때의 알림. 사용자가 직접 멈춘 답은 알리지 않는다(null) */
export function endNotice(chat, end) {
  if (!end || end.status === 'stopped') return null;
  if (end.status === 'error') return { title: `답변하지 못했습니다: ${short(chat.title, 40)}`, body: short(end.error, 180) };
  const answer = chat.messages.findLast((m) => m.role === 'assistant' && m.content)?.content;
  return { title: `답변이 끝났습니다: ${short(chat.title, 40)}`, body: short(answer, 180) || '답이 없습니다.' };
}
