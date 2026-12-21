// 시험용 가짜 MCP 서버(stdio). node tests/fake-mcp.js 로 실행한다. 도구는 fake-mcp-core.js 에 있다
import readline from 'node:readline';
import { respond } from './fake-mcp-core.js';

process.stderr.write(`fake-mcp started, SECRET_TOKEN=${process.env.SECRET_TOKEN ? 'set' : 'missing'}\n`);
if (process.argv.includes('--crash')) {
  process.stderr.write('fake-mcp: cannot open database\n');
  process.exit(3);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  const r = respond(m);
  if (r) process.stdout.write(`${JSON.stringify(r)}\n`);
});
