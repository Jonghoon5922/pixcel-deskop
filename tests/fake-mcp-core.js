// 가짜 MCP 서버의 공통 부분: 도구 목록과 JSON-RPC 요청 하나에 대한 응답. stdio(fake-mcp.js)와 HTTP(fake-mcp-http.js)가 함께 쓴다
// echo: 받은 글을 돌려준다 / move_file: 옮긴 척만 한다 / broken: 오류 결과를 돌려준다
export const TOOLS = [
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

/** 요청이면 응답 객체를, 알림이면 null 을 돌려준다 */
export function respond(m) {
  if (m.id === undefined) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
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
      return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    case 'ping':
      return ok({});
    default:
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
  }
}
