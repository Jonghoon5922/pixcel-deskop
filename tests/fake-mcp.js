// 시험용 가짜 MCP 서버(stdio). node tests/fake-mcp.js 로 실행한다.
// echo: 받은 글을 돌려준다 / move_file: 옮긴 척만 한다 / broken: 오류 결과를 돌려준다
import readline from 'node:readline';

const TOOLS = [
  {
    name: 'echo',
    description: 'Return the given text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'move_file',
    description: 'Move a file to another folder.',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
  },
  { name: 'broken', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
];

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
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
  if (m.id === undefined) return; // 알림
  const ok = (result) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1.0.0' } });
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: a = {} } = m.params;
      if (name === 'echo') return ok({ content: [{ type: 'text', text: `echo: ${a.text}` }] });
      if (name === 'move_file') return ok({ content: [{ type: 'text', text: `moved ${a.from} -> ${a.to}` }] });
      if (name === 'broken') return ok({ isError: true, content: [{ type: 'text', text: 'disk is full' }] });
      return send({ id: m.id, error: { code: -32602, message: `Unknown tool: ${name}` } });
    }
    case 'ping':
      return ok({});
    default:
      return send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  }
});
