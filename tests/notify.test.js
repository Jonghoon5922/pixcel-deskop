// 다른 창을 보는 동안 띄울 알림의 문구를 시험한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalNotice, endNotice } from '../src/core/notify.js';

const chat = { title: '출장비 정리', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '합계는\n**12만 원**입니다.' }] };

test('승인 알림에는 도구만 적고 명령 내용은 적지 않는다', () => {
  const n = approvalNotice(chat, { builtin: true, tool: 'run_command', server: '픽셀', args: { command: 'del secret' } });
  assert.deepEqual(n, { title: '승인을 기다립니다: 출장비 정리', body: '명령 실행' });
  assert.equal(approvalNotice(chat, { builtin: false, tool: 'move', server: '서재', agent: '조사' }).body, '서재 서버의 move (하위 작업 "조사")');
});

test('답변이 끝나거나 실패하면 알리고, 직접 멈춘 답은 알리지 않는다', () => {
  assert.deepEqual(endNotice(chat, { status: 'done' }), { title: '답변이 끝났습니다: 출장비 정리', body: '합계는 **12만 원**입니다.' });
  assert.deepEqual(endNotice(chat, { status: 'error', error: '서버 오류' }), { title: '답변하지 못했습니다: 출장비 정리', body: '서버 오류' });
  assert.equal(endNotice(chat, { status: 'stopped' }), null);
});
