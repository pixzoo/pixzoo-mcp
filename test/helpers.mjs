import fs from 'node:fs/promises';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const CANARY_KEY = 'canary-Zq81-test-key-7f3e';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function loadFixtureCatalog() {
  return JSON.parse(await fs.readFile(path.join(here, 'fixtures', 'models.json'), 'utf8'));
}

// Temp folders made by tests go through tmpDir(), so they are removed when the test process ends.
const madeDirs = [];
process.on('exit', () => {
  for (const dir of madeDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* a leftover must not fail the run */ }
  }
});

export async function tmpDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
}

// homeDir is the data directory (~/.pixzoo-mcp equivalent), not the user's home (ruling P12).
export async function tmpDirs() {
  const homeDir = await tmpDir('pixzoo-mcp-home-');
  const outDir = await tmpDir('pixzoo-mcp-out-');
  return { homeDir, outDir };
}

export function fixedClock(ms) {
  let t = ms;
  return {
    now: () => t,
    advance(d) { t += d; },
  };
}

// handler(url, init) -> Response | Promise<Response>; the returned fetch records every call in .calls.
export function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  f.calls = calls;
  return f;
}

// handlers: { '/api/ai/generate/': async (req, body, raw) => ({status, body, headers?}), '*': fallback }.
// `counts` counts generate requests per body.model.
export async function startFakeSite(handlers) {
  const counts = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      const urlPath = new URL(req.url, 'http://x').pathname;
      if (urlPath === '/api/ai/generate/' && body && body.model) {
        counts[body.model] = (counts[body.model] || 0) + 1;
      }
      const handler = handlers[urlPath] || handlers['*'];
      if (!handler) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      try {
        const out = await handler(req, body, raw);
        const raw_ = Buffer.isBuffer(out.body) || typeof out.body === 'string';
        res.writeHead(out.status ?? 200, {
          'content-type': raw_ ? 'application/octet-stream' : 'application/json',
          ...(out.headers || {}),
        });
        res.end(raw_ ? out.body : JSON.stringify(out.body ?? {}));
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    counts,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

export function makeDeps(overrides = {}) {
  return {
    fetch: async () => { throw new Error('unexpected fetch'); },
    // Never fall back to the real https transport in unit tests.
    postOnce: async () => { throw new Error('unexpected postOnce'); },
    now: () => Date.now(),
    homeDir: '',
    outDir: '',
    apiKey: CANARY_KEY,
    baseUrl: 'https://pixzoo.ai',
    // N4: never real DNS in tests; every host resolves to a public address unless a test overrides it.
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    ...overrides,
  };
}

export async function listFilesRecursive(dir) {
  const out = [];
  async function walk(d) {
    let entries;
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p); else out.push(p);
    }
  }
  await walk(dir);
  return out.sort();
}

// Hand-write <homeDir>/quotes/<quoteId>.json. The caller passes already-computed fields
// (including contentHash from the later contentHash module); this file imports nothing from src.
// quote = {quoteId, prompt, mediaType, createdAt, expiresAt, contentHash, items:[{model,label,scene,options,estimatedCredits}]}
export async function writeFixtureQuote(homeDir, quote) {
  const dir = path.join(homeDir, 'quotes');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${quote.quoteId}.json`);
  await fs.writeFile(file, JSON.stringify(quote));
  return file;
}

// Hand-write <homeDir>/batches/<batchId>/batch.json.
// batch = {batchId, prompt, mediaType, createdAt, expiresAt, contentHash, models:[{model,label,scene,options,estimatedCredits}]}
export async function writeFixtureBatch(homeDir, batch) {
  const dir = path.join(homeDir, 'batches', batch.batchId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'batch.json');
  await fs.writeFile(file, JSON.stringify(batch));
  return file;
}

// Hand-write <homeDir>/batches/<batchId>/<name>.claim where `name` is the already-computed safeName(model).
// Body is {"createdAt":n}; pass createdAt = null/undefined for an empty body (reader then falls back to file mtime).
export async function writeClaim(homeDir, batchId, name, createdAt) {
  const dir = path.join(homeDir, 'batches', batchId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.claim`);
  await fs.writeFile(file, createdAt == null ? '' : JSON.stringify({ createdAt }));
  return file;
}

// Adapter for unit tests: a postOnce(url, {headers, body, timeoutMs}) that answers through a fake fetch,
// so generate requests are recorded in that fetch's .calls. Production uses the node:https transport.
export function postOnceVia(fetchFn) {
  const p = async (url, { headers, body, timeoutMs } = {}) => {
    p.calls.push({ url: String(url), headers, body, timeoutMs });
    const res = await fetchFn(url, { method: 'POST', headers, body });
    return { status: res.status, text: await res.text() };
  };
  p.calls = [];
  return p;
}

// K4: every directory and file under root with its permission bits (root included).
export async function modesUnder(root) {
  const out = [];
  const walk = async (p) => {
    const st = await fs.stat(p);
    out.push({ path: p, dir: st.isDirectory(), mode: st.mode & 0o777 });
    if (st.isDirectory()) for (const e of await fs.readdir(p)) await walk(path.join(p, e));
  };
  await walk(root);
  return out;
}
export function assertOwnerOnly(entries) {
  for (const e of entries) {
    const want = e.dir ? 0o700 : 0o600;
    if (e.mode !== want) throw new Error(`${e.path}: mode ${e.mode.toString(8)}, want ${want.toString(8)}`);
  }
}

// P2: stands in for http(s).request in the pinned download transport. On end() it calls the
// transport's lookup like a socket would (when the host is not exempt), then answers with
// respond(url, address) -> { status, headers, body }. Records what each request saw.
export function fakeRequest(respond) {
  const seen = [];
  const request = (url, options, onResponse) => {
    const req = new EventEmitter();
    req.end = () => {
      const answer = (err, address) => {
        seen.push({ url, options, err, address });
        if (err) { req.emit('error', err); return; }
        const r = respond(url, address) || {};
        const res = Readable.from([r.body === undefined ? Buffer.alloc(0) : r.body]);
        res.statusCode = r.status ?? 200;
        res.headers = r.headers ?? { 'content-type': 'image/png' };
        request.responded += 1;
        onResponse(res);
      };
      if (options.lookup) options.lookup(url.hostname, {}, (err, address) => answer(err, address));
      else answer(null, undefined);
    };
    return req;
  };
  request.seen = seen;
  request.responded = 0;
  return request;
}
