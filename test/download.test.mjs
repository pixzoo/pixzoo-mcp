import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadResult, extensionFor, KeyInUrlError, PrivateAddressError, ALLOWED_EXTENSIONS, createPinnedFetch } from '../src/download.js';
import { fakeRequest } from './helpers.mjs';
import { CANARY_KEY, fakeFetch, startFakeSite, listFilesRecursive, tmpDir } from './helpers.mjs';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
// U2: saved bytes must start with the real signature of their type.
const pngOf = (n, fill) => Buffer.concat([PNG, Buffer.alloc(n, fill)]);
const MP4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const TRUSTED = 'https://pixzoo.ai';
const PARTIAL = 'c%61nary-Zq81-t%65st-key-7f3e';
const DOUBLE = 'c%2561nary-Zq81-t%2565st-key-7f3e';

async function dest() { return tmpDir('pixzoo-dl-'); }
function resp(status, headers = {}, body = PNG) {
  return new Response(status === 200 ? body : null, { status, headers });
}
function redirect(location, status = 302) { return resp(status, { location }); }
// Every test host resolves to a public address unless a test says otherwise (never real DNS).
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
function ctx(f, trustedOrigin = TRUSTED, lookup = publicLookup) { return { fetch: f, apiKey: CANARY_KEY, trustedOrigin, lookup }; }
function authOf(call) { return new Headers(call.init?.headers || {}).get('authorization'); }

test('constants and extensionFor', () => {
  assert.deepEqual(ALLOWED_EXTENSIONS, ['png', 'jpg', 'webp', 'gif', 'avif', 'mp4', 'webm']); // W2: avif
  assert.equal(extensionFor('image/png; charset=x', 'https://a/b'), 'png');
  assert.equal(extensionFor('IMAGE/JPEG', 'https://a/b'), 'jpg');
  assert.equal(extensionFor('video/webm', 'https://a/b'), 'webm');
  assert.equal(extensionFor('text/html', 'https://a/x.png'), null);
  assert.equal(extensionFor('application/json', 'https://a/x.png'), null);
  assert.equal(extensionFor('application/pdf', 'https://a/x.png'), null);
  assert.equal(extensionFor(null, 'https://a/x.jpeg'), 'jpg');
  assert.equal(extensionFor('binary/octet-stream', 'https://a/x.mp4'), 'mp4');
  assert.equal(extensionFor('application/octet-stream', 'https://a/x.exe'), null);
});

test('key is only sent to pixzoo.ai', async () => {
  const urls = [
    ['https://pixzoo.ai/task/output/a', true],
    ['https://cdn.example.com/a.png', false],
    ['https://pixzoo.ai.evil.com/a.png', false],
    ['https://www.pixzoo.ai/a.png', false],
  ];
  for (const [url, expected] of urls) {
    const f = fakeFetch(() => resp(200, { 'content-type': 'image/png' }));
    const d = await dest();
    await downloadResult(ctx(f), url, d, 'm-1');
    assert.equal(f.calls.length, 1);
    assert.equal(authOf(f.calls[0]), expected ? `Bearer ${CANARY_KEY}` : null, url);
  }
});

test('cross-origin redirect drops key and never comes back', async () => {
  const seq = {
    'https://pixzoo.ai/a': () => redirect('/task/output/b'),
    'https://pixzoo.ai/task/output/b': () => redirect('https://r2.example.com/x'),
    'https://r2.example.com/x': () => redirect('https://pixzoo.ai/c'),
    'https://pixzoo.ai/c': () => resp(200, { 'content-type': 'image/png' }),
  };
  const f = fakeFetch((u) => seq[u]());
  const d = await dest();
  const r = await downloadResult(ctx(f), 'https://pixzoo.ai/a', d, 'm-1');
  assert.equal(path.basename(r.file), 'm-1.png');
  assert.deepEqual(f.calls.map((c) => !!authOf(c)), [true, true, false, false]);
  assert.ok(f.calls.every((c) => c.init.redirect === 'manual'));
});

test('key in URL: no request is sent', async (t) => {
  assert.equal(decodeURIComponent(PARTIAL), CANARY_KEY);
  assert.equal(decodeURIComponent(decodeURIComponent(DOUBLE)), CANARY_KEY);
  const servers = [];
  t.after(async () => { await Promise.all(servers.map((x) => x.close())); });
  const start = async (h) => { const x = await startFakeSite(h); servers.push(x); return x; };
  const foreignHits = [];
  const png = async () => ({ status: 200, body: PNG, headers: { 'content-type': 'image/png' } });
  const trusted = await start({ '*': png });
  const foreign = await start({ '*': png });
  const fport = new URL(foreign.baseUrl).port;
  const counting = async (url, init) => {
    assert.equal(init.redirect, 'manual');
    if (url.startsWith(foreign.baseUrl) || url.includes('.localhost')) foreignHits.push(url);
    return fetch(url, init);
  };
  const redirSite = await start({ '*': async (req) => {
    const loc = new URL(req.url, 'http://x').searchParams.get('to');
    return { status: 302, body: '', headers: { location: loc } };
  } });
  const initial = [
    `${foreign.baseUrl}/a.png?token=${PARTIAL}`,
    `${foreign.baseUrl}/a.png?token=${CANARY_KEY}`,
    `${foreign.baseUrl}/a.png?t=${DOUBLE}`,
    `${foreign.baseUrl}/${CANARY_KEY}/../a.png`,
    `http://${CANARY_KEY}.localhost:${fport}/a.png`,
  ];
  for (const u of initial) {
    await assert.rejects(downloadResult(ctx(counting, trusted.baseUrl), u, await dest(), 'm-1'), KeyInUrlError, u);
  }
  assert.deepEqual(foreignHits, []);
  const hops = [
    `${foreign.baseUrl}/${PARTIAL}/x.png`,
    `${foreign.baseUrl}/${DOUBLE}/x.png`,
    `${foreign.baseUrl}/a.png?token=${CANARY_KEY}`,
    `${foreign.baseUrl}/${CANARY_KEY}/../x.png`,
    `http://${CANARY_KEY}.localhost:${fport}/a.png`,
  ];
  for (const h of hops) {
    const from = `${redirSite.baseUrl}/r?to=${encodeURIComponent(h)}`;
    await assert.rejects(downloadResult(ctx(counting, redirSite.baseUrl), from, await dest(), 'm-1'), KeyInUrlError, h);
  }
  assert.deepEqual(foreignHits, []);
  // case 2: trusted site redirects to a foreign url carrying the key; trusted gets exactly one request
  const trustedHits = [];
  const t2 = await start({ '*': async () => { trustedHits.push(1); return { status: 302, body: '', headers: { location: `${foreign.baseUrl}/${PARTIAL}/x.png` } }; } });
  await assert.rejects(downloadResult(ctx(counting, t2.baseUrl), `${t2.baseUrl}/start`, await dest(), 'm-1'), KeyInUrlError);
  assert.equal(trustedHits.length, 1);
  assert.deepEqual(foreignHits, []);
  const r = await downloadResult(ctx(fetch, trusted.baseUrl), `${trusted.baseUrl}/a%20b.png`, await dest(), 'm-1');
  assert.equal(path.basename(r.file), 'm-1.png');
});

test('raw key before ../ normalisation (fake fetch, https)', async () => {
  let f = fakeFetch(() => resp(200, { 'content-type': 'image/png' }));
  await assert.rejects(downloadResult(ctx(f), `https://cdn.example.com/${CANARY_KEY}/../a.png`, await dest(), 'm'), KeyInUrlError);
  assert.equal(f.calls.length, 0);
  f = fakeFetch(() => redirect(`/${CANARY_KEY}/../x.png`));
  await assert.rejects(downloadResult(ctx(f), 'https://cdn.example.com/a', await dest(), 'm'), KeyInUrlError);
  assert.equal(f.calls.length, 1);
  f = fakeFetch(() => redirect(`https://other.example.com/${CANARY_KEY}/../x.png`));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/a', await dest(), 'm'), KeyInUrlError);
  assert.equal(f.calls.length, 1);
});

test('redirect to http or file errors; too many redirects; 404', async () => {
  let f = fakeFetch(() => redirect('http://evil.example.com/a.png'));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/a', await dest(), 'm'), (e) => !(e instanceof KeyInUrlError));
  assert.equal(f.calls.length, 1);
  f = fakeFetch(() => redirect('file:///etc/passwd'));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/a', await dest(), 'm'));
  assert.equal(f.calls.length, 1);
  f = fakeFetch((u) => redirect(`${u}x`));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/a', await dest(), 'm'), /redirect/i);
  assert.equal(f.calls.length, 6);
  f = fakeFetch(() => resp(404));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/a', await dest(), 'm'), /404/);
});

test('file name is not controlled by the remote side', async () => {
  const f = fakeFetch(() => resp(200, { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="../../evil.sh"' }));
  const d = await dest();
  const r = await downloadResult(ctx(f), 'https://cdn.x/../../evil.png', d, 'gpt-image-2-1');
  assert.equal(r.file, path.join(d, 'gpt-image-2-1.png'));
  assert.deepEqual((await listFilesRecursive(d)).map((p) => path.basename(p)), ['gpt-image-2-1.png']);
  const evil = await downloadResult(ctx(f), 'https://cdn.x/a.png', d, '../../escape');
  assert.equal(path.dirname(evil.file), d);
});

test('html and json are rejected', async () => {
  for (const ct of ['text/html', 'application/json']) {
    const f = fakeFetch(() => resp(200, { 'content-type': ct }, '<html>'));
    const d = await dest();
    await assert.rejects(downloadResult(ctx(f), 'https://cdn.x/a.png', d, 'm'));
    assert.deepEqual(await listFilesRecursive(d), []);
  }
});

test('octet-stream uses final url extension', async () => {
  const f = fakeFetch((u) => (u.endsWith('/s')
    ? redirect('https://cdn.x/v.mp4')
    : resp(200, { 'content-type': 'application/octet-stream' }, MP4)));
  const d = await dest();
  const r = await downloadResult(ctx(f), 'https://pixzoo.ai/s', d, 'v-1');
  assert.equal(path.basename(r.file), 'v-1.mp4');
});

test('size cap aborts and leaves no temp file', async () => {
  const chunk = Buffer.alloc(8 * 1024 * 1024);
  async function* big() { for (let i = 0; i < 64; i++) yield chunk; }
  const f = fakeFetch(() => ({ status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), body: big() }));
  const d = await dest();
  await assert.rejects(downloadResult(ctx(f), 'https://cdn.x/a.png', d, 'm'), /500/);
  assert.deepEqual(await listFilesRecursive(d), []);
});

// ---------- pre-push review: K3 ----------

test('K3: short writes are completed, the file holds every byte', async () => {
  const d = await dest();
  const body = pngOf(100000, 7);
  const f = fakeFetch(() => resp(200, { 'content-type': 'image/png' }, body));
  // Each write call takes at most 1000 bytes, like a short write.
  const open = async (file, flags) => {
    const h = await fs.open(file, flags);
    return {
      write: (buf, off = 0, len = buf.length - off, pos = null) => h.write(buf, off, Math.min(len, 1000), pos),
      sync: () => h.sync(),
      close: () => h.close(),
    };
  };
  const r = await downloadResult({ ...ctx(f), open }, 'https://pixzoo.ai/o/a', d, 'gpt-image-2-1');
  assert.deepEqual(await fs.readFile(r.file), body);
});

test('K3: HTTP 200 with an empty body is a failed download, nothing is kept', async () => {
  const d = await dest();
  const f = fakeFetch(() => resp(200, { 'content-type': 'image/png' }, Buffer.alloc(0)));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/o/a', d, 'x'));
  assert.deepEqual(await listFilesRecursive(d), []);
});

test('K3: HTTP 206 partial content is a failed download', async () => {
  const d = await dest();
  const f = fakeFetch(() => new Response(PNG, { status: 206, headers: { 'content-type': 'image/png' } }));
  await assert.rejects(downloadResult(ctx(f), 'https://pixzoo.ai/o/a', d, 'x'));
  assert.deepEqual(await listFilesRecursive(d), []);
});

test('K3: fewer bytes than Content-Length is a failed download; a matching length is kept', async () => {
  const d = await dest();
  const short = fakeFetch(() => resp(200, { 'content-type': 'image/png', 'content-length': String(PNG.length + 5) }));
  await assert.rejects(downloadResult(ctx(short), 'https://pixzoo.ai/o/a', d, 'x'));
  assert.deepEqual(await listFilesRecursive(d), []);
  const exact = fakeFetch(() => resp(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) }));
  const r = await downloadResult(ctx(exact), 'https://pixzoo.ai/o/a', d, 'x');
  assert.deepEqual(await fs.readFile(r.file), PNG);
});

// ---------- second pre-push review: L3 ----------

test('L3: a gzip response is kept although its Content-Length counts the compressed bytes; empty still fails', async () => {
  const { gzipSync } = await import('node:zlib');
  const d = await dest();
  const body = pngOf(5000, 9); // compresses well: encoded length != decoded length
  const gz = gzipSync(body);
  // A fake decoded body (what fetch hands over) with the headers of the encoded response.
  const f = fakeFetch(() => new Response(body, { status: 200, headers: { 'content-type': 'image/png', 'content-encoding': 'gzip', 'content-length': String(gz.length) } }));
  const r = await downloadResult(ctx(f), 'https://pixzoo.ai/o/a', d, 'x');
  assert.deepEqual(await fs.readFile(r.file), body);
  const empty = fakeFetch(() => new Response(Buffer.alloc(0), { status: 200, headers: { 'content-type': 'image/png', 'content-encoding': 'gzip', 'content-length': '20' } }));
  await assert.rejects(downloadResult(ctx(empty), 'https://pixzoo.ai/o/b', d, 'y'));
  // identity encoding still has to match the length.
  const short = fakeFetch(() => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png', 'content-encoding': 'identity', 'content-length': String(PNG.length + 3) } }));
  await assert.rejects(downloadResult(ctx(short), 'https://pixzoo.ai/o/c', d, 'z'));
});

test('L3: a real gzip-encoded download from a server is decoded and kept', async (t) => {
  const { gzipSync } = await import('node:zlib');
  const body = pngOf(5000, 3);
  const gz = gzipSync(body);
  const site = await startFakeSite({
    '/o/g': async () => ({ status: 200, body: gz, headers: { 'content-type': 'image/png', 'content-encoding': 'gzip', 'content-length': String(gz.length) } }),
  });
  t.after(() => site.close());
  const d = await dest();
  const r = await downloadResult({ fetch: globalThis.fetch, apiKey: CANARY_KEY, trustedOrigin: site.baseUrl }, `${site.baseUrl}/o/g`, d, 'g');
  assert.deepEqual(await fs.readFile(r.file), body);
});

// ---------- fourth pre-push review: N4 ----------

const okPng = () => resp(200, { 'content-type': 'image/png' });

test('N4: literal private, loopback, link-local, CGNAT and unspecified addresses are never fetched', async () => {
  const f = fakeFetch(okPng);
  for (const u of [
    'https://10.1.2.3/a.png', 'https://172.16.0.9/a.png', 'https://172.31.255.1/a.png', 'https://192.168.1.1/a.png',
    'https://127.0.0.1/a.png', 'https://169.254.169.254/latest', 'https://100.64.0.1/a.png', 'https://100.127.255.254/a.png',
    'https://0.0.0.0/a.png', 'https://[::1]/a.png', 'https://[fe80::1]/a.png', 'https://[fd12:3456::1]/a.png',
    'https://[fc00::1]/a.png', 'https://[::ffff:10.0.0.1]/a.png',
  ]) await assert.rejects(downloadResult(ctx(f), u, await dest(), 'x'), PrivateAddressError, u);
  assert.equal(f.calls.length, 0);
  // Public literals right next to those ranges are fine.
  for (const u of ['https://172.32.0.1/a.png', 'https://100.128.0.1/a.png', 'https://11.0.0.1/a.png']) {
    await downloadResult(ctx(f), u, await dest(), 'x');
  }
});

test('N4: localhost names are never fetched', async () => {
  const f = fakeFetch(okPng);
  for (const u of ['https://localhost/a.png', 'https://LOCALHOST./a.png', 'https://cdn.localhost/a.png']) {
    await assert.rejects(downloadResult(ctx(f), u, await dest(), 'x'), PrivateAddressError, u);
  }
  assert.equal(f.calls.length, 0);
});

test('N4: a redirect to a private address is not followed', async () => {
  const f = fakeFetch((u) => (u.startsWith('https://cdn.example.com/') ? redirect('https://10.0.0.7/x.png') : okPng()));
  await assert.rejects(downloadResult(ctx(f), 'https://cdn.example.com/a.png', await dest(), 'x'), PrivateAddressError);
  assert.equal(f.calls.length, 1);
});

// ---------- fifth pre-push review: P2 ----------
// The pinned transport with an injected request function: it calls the transport's lookup the way
// a socket does, so the address check happens at connect time, offline.

const pinned = (lookup, request) => ({ fetch: createPinnedFetch({ trustedOrigin: TRUSTED, lookup, request }), apiKey: CANARY_KEY, trustedOrigin: TRUSTED });
const resolvesTo = (address) => async () => [{ address, family: address.includes(':') ? 6 : 4 }];

test('P2: a name that resolves to a private address at connect time is refused, nothing is read', async () => {
  const request = fakeRequest(() => ({ body: PNG }));
  await assert.rejects(downloadResult(pinned(resolvesTo('10.1.1.1'), request), 'https://cdn.example.com/a.png', await dest(), 'x'), PrivateAddressError);
  assert.equal(request.seen.length, 1);
  assert.ok(request.seen[0].err instanceof PrivateAddressError);
  assert.equal(request.responded, 0);
  // Any private address among several refuses the whole name.
  const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: 'fe80::9', family: 6 }];
  await assert.rejects(downloadResult(pinned(mixed, request), 'https://cdn.example.com/a.png', await dest(), 'x'), PrivateAddressError);
  assert.equal(request.responded, 0);
});

test('P2: a public address is the one the socket gets; SNI and Host stay the host name; identity encoding is asked for', async () => {
  const request = fakeRequest(() => ({ body: PNG }));
  const d = await dest();
  const r = await downloadResult(pinned(resolvesTo('93.184.216.34'), request), 'https://cdn.example.com/a.png', d, 'x');
  assert.deepEqual(await fs.readFile(r.file), PNG);
  const seen = request.seen[0];
  assert.equal(seen.address, '93.184.216.34');
  assert.equal(seen.options.servername, 'cdn.example.com');
  assert.equal(seen.url.hostname, 'cdn.example.com');
  assert.equal(seen.options.headers.host, undefined);
  assert.equal(seen.options.headers['accept-encoding'], 'identity');
  assert.equal(seen.options.headers.authorization, undefined);
});

test('P2: each redirect hop is checked at its own connect', async () => {
  const request = fakeRequest((u) => (u.hostname === 'cdn.example.com'
    ? { status: 302, headers: { location: 'https://internal.example.net/x.png' } }
    : { body: PNG }));
  const lookup = async (host) => [{ address: host === 'internal.example.net' ? '192.168.7.7' : '93.184.216.34', family: 4 }];
  await assert.rejects(downloadResult(pinned(lookup, request), 'https://cdn.example.com/a.png', await dest(), 'x'), PrivateAddressError);
  assert.deepEqual(request.seen.map((x) => x.url.hostname), ['cdn.example.com', 'internal.example.net']);
  assert.equal(request.responded, 1);
});

test('P2: a server that encodes anyway is decoded by the transport', async () => {
  const { gzipSync } = await import('node:zlib');
  const body = pngOf(4000, 5);
  const request = fakeRequest(() => ({ body: gzipSync(body), headers: { 'content-type': 'image/png', 'content-encoding': 'gzip' } }));
  const r = await downloadResult(pinned(resolvesTo('93.184.216.34'), request), 'https://cdn.example.com/a.png', await dest(), 'x');
  assert.deepEqual(await fs.readFile(r.file), body);
});

// ---------- sixth pre-push review: Q4 ----------

// A response whose body records whether it was released (cancel for web streams, destroy for node).
function trackedResponse(status, headers = {}) {
  const body = { released: 0, cancel() { this.released += 1; }, destroy() { this.released += 1; } };
  return { status, headers: new Headers(headers), body };
}

test('Q4: a redirect without Location releases the response body before failing', async () => {
  const res = trackedResponse(302);
  const f = fakeFetch(() => res);
  await assert.rejects(downloadResult(ctx(f), 'https://cdn.example.com/a.png', await dest(), 'x'), /Redirect without Location/);
  assert.equal(res.body.released > 0, true);
});

test('Q4: too many redirects releases every response body, the last one included', async () => {
  const seen = [];
  const f = fakeFetch((u) => {
    const r = trackedResponse(302, { location: `${u}x` });
    seen.push(r);
    return r;
  });
  await assert.rejects(downloadResult(ctx(f), 'https://cdn.example.com/a', await dest(), 'x'), /Too many redirects/);
  assert.ok(seen.length > 1);
  for (const r of seen) assert.equal(r.body.released > 0, true);
});

test('Q4: a bad redirect Location and a write failure also release the body', async () => {
  const bad = trackedResponse(302, { location: 'http://[bad' });
  await assert.rejects(downloadResult(ctx(fakeFetch(() => bad)), 'https://cdn.example.com/a', await dest(), 'x'));
  assert.equal(bad.body.released > 0, true);
  // The file cannot be opened: the 200 body was never read and must be released.
  const ok = trackedResponse(200, { 'content-type': 'image/png' });
  const open = async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  await assert.rejects(downloadResult({ ...ctx(fakeFetch(() => ok)), open }, 'https://cdn.example.com/a.png', await dest(), 'x'));
  assert.equal(ok.body.released > 0, true);
});

// ---------- tenth review: U3 (decoder lookup, errors inside the response callback) ----------

// Like a real http.request: the response callback runs later, outside the promise executor.
const asyncRequest = (respond) => {
  const inner = fakeRequest(respond);
  const request = (url, options, onResponse) => inner(url, options, (res) => setImmediate(() => onResponse(res)));
  request.inner = inner;
  return request;
};

test('U3: inherited property names as Content-Encoding are unsupported and rejected cleanly', { timeout: 5000 }, async () => {
  for (const enc of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const request = asyncRequest(() => ({ body: PNG, headers: { 'content-type': 'image/png', 'content-encoding': enc } }));
    const d = await dest();
    await assert.rejects(downloadResult(pinned(publicLookup, request), 'https://cdn.example.com/a.png', d, 'x'),
      (e) => /Unsupported content encoding/.test(e.message), enc);
    assert.deepEqual(await listFilesRecursive(d), [], enc);
  }
});

test('U3: an exception inside the response callback rejects the download instead of escaping', { timeout: 5000 }, async () => {
  const headers = { 'content-type': 'image/png' };
  Object.defineProperty(headers, 'content-encoding', { get() { throw new Error('boom'); }, enumerable: true });
  const request = asyncRequest(() => ({ body: PNG, headers }));
  await assert.rejects(downloadResult(pinned(publicLookup, request), 'https://cdn.example.com/a.png', await dest(), 'x'), /boom/);
});

test('U3: inherited names as Content-Type never map to an extension', () => {
  for (const ct of ['constructor', 'tostring', '__proto__', 'hasownproperty']) assert.equal(extensionFor(ct, 'https://cdn.example.com/a.png'), null, ct);
});

test('U2: each saved type is recognised only by its own signature', async () => {
  const { matchesSignature } = await import('../src/download.js');
  const ok = {
    png: PNG,
    jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    webp: Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1'),
    gif: Buffer.from('GIF89a', 'latin1'),
    mp4: MP4,
    webm: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  };
  for (const [ext, head] of Object.entries(ok)) {
    assert.equal(matchesSignature(ext, head), true, ext);
    for (const other of Object.keys(ok)) if (other !== ext) assert.equal(matchesSignature(other, head), false, ext + ' as ' + other);
    assert.equal(matchesSignature(ext, Buffer.from('<html>error</html>')), false, ext);
  }
  assert.equal(matchesSignature('exe', PNG), false);
});

// ---------- twelfth review: W2 (ISO-BMFF brands: AVIF / HEIC are not video) ----------

// Real headers: AVIF (ftyp avif, compat avif mif1 miaf MA1B), HEIC (ftyp heic, compat mif1 heic),
// the live seedance-2.0-mini result (ftyp isom, compat isom iso2 avc1 mp41).
const AVIF_REAL = Buffer.from('0000002066747970617669660000000061766966' + '6d6966316d6961664d413142', 'hex');
const MIF1_AVIF = Buffer.from('0000001c667479706d69663100000000' + '6d696631617669666d696166', 'hex');
const HEIC_REAL = Buffer.from('00000018667479706865696300000000' + '6d69663168656963', 'hex');
const MP4_ISOM = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431000053d675756964', 'hex');

test('W2: ftyp brands decide: AVIF is avif, HEIC is unsupported, isom MP4 is mp4, unknown brand unsupported', async () => {
  const { detectFormat, matchesSignature, ALLOWED_EXTENSIONS: exts } = await import('../src/download.js');
  assert.ok(exts.includes('avif'));
  assert.equal(detectFormat(AVIF_REAL), 'avif');
  assert.equal(detectFormat(MIF1_AVIF), 'avif');
  assert.equal(detectFormat(MP4_ISOM), 'mp4');
  assert.equal(detectFormat(MP4), 'mp4');
  assert.equal(detectFormat(HEIC_REAL), 'unsupported');
  assert.equal(detectFormat(Buffer.from('0000001466747970585858580000000058585858', 'hex')), 'unsupported');
  assert.equal(matchesSignature('mp4', AVIF_REAL), false);
  assert.equal(matchesSignature('mp4', HEIC_REAL), false);
  assert.equal(matchesSignature('avif', AVIF_REAL), true);
  assert.equal(matchesSignature('avif', MP4_ISOM), false);
});

const helpersUrl = new URL('./helpers.mjs', import.meta.url).href;

// Runs `body` in its own process with the temp folder pointed at `base`; returns how many entries it saw there.
function runChild(base, body) {
  const script = `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import * as helpers from ${JSON.stringify(helpersUrl)};
    ${body}
    console.log(fs.readdirSync(os.tmpdir()).length);
  `;
  return Number(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TMPDIR: base, TEMP: base, TMP: base },
    encoding: 'utf8',
  }).trim());
}

function scratchTemp(t) {
  const base = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pixzoo-cleanup-'));
  t.after(() => fsSync.rmSync(base, { recursive: true, force: true }));
  return base;
}

test('tmpDirs() folders are removed when the test process exits', (t) => {
  const base = scratchTemp(t);
  const seen = runChild(base, `
    const { homeDir, outDir } = await helpers.tmpDirs();
    fs.writeFileSync(path.join(homeDir, 'a.json'), '{}');
    fs.mkdirSync(path.join(outDir, 'sub'));
  `);
  assert.equal(seen, 2);
  assert.deepEqual(fsSync.readdirSync(base), []);
});

test('tmpDir(prefix) folders are removed even when the test process fails', (t) => {
  const base = scratchTemp(t);
  assert.throws(() => runChild(base, `
    fs.writeFileSync(path.join(await helpers.tmpDir('pixzoo-dl-'), 'x.png'), 'x');
    if (fs.readdirSync(os.tmpdir()).length === 1) throw new Error(['made', 'then', 'failed'].join('-'));
  `), /made-then-failed/);
  assert.deepEqual(fsSync.readdirSync(base), []);
});
