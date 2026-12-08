#!/usr/bin/env node
import os from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './register.js';
import { redactKey } from './redact.js';
import { installStdioLifecycle } from './lifecycle.js';

// K1: surrounding whitespace (a common copy-paste slip) is dropped; only the trimmed key is used.
const apiKey = (process.env.PIXZOO_API_KEY || '').trim() || undefined;

// Uncaught errors: one redacted line on stderr; a broken pipe is not reported.
function report(e) {
  if (e && e.code === 'EPIPE') return;
  const text = redactKey(String((e && e.message) || e), apiKey);
  try {
    process.stderr.write('pixzoo-mcp error: ' + text + '\n');
  } catch {
    // stderr is gone as well: nothing left to tell
  }
}
process.on('uncaughtException', report);
process.on('unhandledRejection', report);

const deps = {
  fetch: globalThis.fetch,
  now: Date.now,
  homeDir: join(os.homedir(), '.pixzoo-mcp'),
  outDir: join(os.homedir(), 'pixzoo-comparisons'),
  apiKey,
  baseUrl: 'https://pixzoo.ai',
};

// R1 / G6: exit when the client goes away, after the tool calls in flight finish (at most 250 s).
const server = buildServer(deps);
installStdioLifecycle(server);
await server.connect(new StdioServerTransport());
