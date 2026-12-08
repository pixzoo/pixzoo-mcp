// End-to-end test entry: same wiring as src/server.js, but the site, directories, key and clock
// come from TEST_* variables. Only this fixture reads them; src/ never does.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from '../../src/register.js';
import { createPostOnce } from '../../src/api.js';
import { installStdioLifecycle } from '../../src/lifecycle.js';

const offset = Number(process.env.TEST_NOW_OFFSET_MS || 0);
// TEST_FETCH_DELAY_UNREF_MS: every fetch first waits on an unref'd timer (the only pending work
// in this process), to check that shutdown keeps the process alive for a call in flight.
const delay = Number(process.env.TEST_FETCH_DELAY_UNREF_MS || 0);
const testFetch = delay > 0
  ? async (...a) => { await new Promise((resolve) => setTimeout(resolve, delay).unref()); return globalThis.fetch(...a); }
  : globalThis.fetch;
const deps = {
  fetch: testFetch,
  // The local fake site is plain http: allow exactly that origin for the paid POST.
  postOnce: createPostOnce({ allowHttpOrigin: process.env.TEST_BASE_URL }),
  now: () => Date.now() + offset,
  homeDir: process.env.TEST_HOME,
  outDir: process.env.TEST_OUT,
  apiKey: process.env.TEST_KEY || undefined,
  baseUrl: process.env.TEST_BASE_URL,
};

const server = buildServer(deps);
installStdioLifecycle(server);
await server.connect(new StdioServerTransport());
