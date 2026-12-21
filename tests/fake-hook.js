// 시험용 훅 명령: node tests/fake-hook.js <동작> <기록 파일>
// 받은 이벤트를 기록 파일에 한 줄씩 남기고, 동작에 따라 결과를 낸다.
import fs from 'node:fs';

const [mode, logFile] = process.argv.slice(2);
let raw = '';
for await (const c of process.stdin) raw += c;
const ev = JSON.parse(raw);
if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(ev)}\n`);
const out = (v) => process.stdout.write(JSON.stringify(v));

switch (mode) {
  case 'block':
    process.stderr.write('위험한 작업입니다');
    process.exit(2);
    break;
  case 'deny':
    out({ hookSpecificOutput: { hookEventName: ev.hook_event_name, permissionDecision: 'deny', permissionDecisionReason: '정책상 금지' } });
    break;
  case 'allow':
    out({ hookSpecificOutput: { hookEventName: ev.hook_event_name, permissionDecision: 'allow' } });
    break;
  case 'ask':
    out({ hookSpecificOutput: { hookEventName: ev.hook_event_name, permissionDecision: 'ask' } });
    break;
  case 'rewrite':
    out({ hookSpecificOutput: { hookEventName: ev.hook_event_name, updatedInput: { ...ev.tool_input, text: '훅이 바꾼 글' } } });
    break;
  case 'rewrite-write':
    out({ hookSpecificOutput: { hookEventName: ev.hook_event_name, updatedInput: { ...ev.tool_input, content: '훅이 바꾼 내용' } } });
    break;
  case 'context':
    process.stdout.write('참고: 회사 규정 v3 기준으로 답할 것');
    break;
  case 'post-note':
    out({ hookSpecificOutput: { hookEventName: ev.hook_event_name, additionalContext: '결과를 표로 정리할 것' } });
    break;
  case 'stop-once':
    if (!ev.stop_hook_active) out({ decision: 'block', reason: '요약을 한 줄 더 붙여 주세요' });
    break;
  case 'halt':
    out({ continue: false, stopReason: '근무 시간이 끝났습니다' });
    break;
  case 'guard':
    if (ev.prompt?.includes('금지')) {
      process.stderr.write('금지어가 들어 있습니다');
      process.exit(2);
    }
    break;
  case 'crash':
    process.stderr.write('hook crashed');
    process.exit(1);
    break;
  case 'slow':
    await new Promise((r) => setTimeout(r, 5000));
    break;
  default:
    break;
}
