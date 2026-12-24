import type { AdapterKind, AgentAdapter } from '../core/types.js';
import { HttpAdapter } from './http.js';
import { McpAdapter } from './mcp.js';
import { StdioAdapter } from './stdio.js';

const stdio = new StdioAdapter();
const http = new HttpAdapter();
const mcp = new McpAdapter();

export function getAdapter(kind: AdapterKind): AgentAdapter {
  switch (kind) {
    case 'stdio':
      return stdio;
    case 'http':
      return http;
    case 'mcp':
      return mcp;
  }
}
