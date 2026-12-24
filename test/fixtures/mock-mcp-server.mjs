#!/usr/bin/env node
// Minimal MCP stdio server for agentctl tests (JSON-RPC 2.0 over NDJSON).
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('mock-mcp 0.1.0');
  process.exit(0);
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo back the provided text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
    },
  },
  {
    name: 'fail',
    description: 'Always return an isError result',
    inputSchema: { type: 'object', properties: {} },
  },
];

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.method && msg.id === undefined) return; // notifications
  const { id, method, params = {} } = msg;
  if (id === undefined) return;

  if (process.env.MOCK_MCP_HANG === '1') return;

  if (method === 'initialize') {
    respond(id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'mock-mcp', version: '0.1.0' },
    });
    return;
  }
  if (method === 'tools/list') {
    respond(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    if (params.name === 'echo') {
      respond(id, { content: [{ type: 'text', text: `echo: ${params.arguments?.text ?? ''}` }] });
    } else if (params.name === 'fail') {
      respond(id, { content: [{ type: 'text', text: 'intentional failure' }], isError: true });
    } else {
      respondError(id, -32602, `unknown tool: ${params.name}`);
    }
    return;
  }
  respondError(id, -32601, `method not found: ${method}`);
});
