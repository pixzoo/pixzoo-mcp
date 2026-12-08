import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { safeName, RESULT_BASE_MAX } from './names.js';
import { urlContainsKey } from './redact.js';
import { DIR_MODE, FILE_MODE } from './quotes.js';

export const ALLOWED_EXTENSIONS = ['png', 'jpg', 'webp', 'gif', 'avif', 'mp4', 'webm'];

const MAX_BYTES = 500 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 120_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CT_MAP = {
  'image/png': 'png',
  'image/avif': 'avif',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

export class KeyInUrlError extends Error {
  constructor(message = 'Refusing to fetch a URL that contains the API key') {
    super(message);
    this.name = 'KeyInUrlError';
  }
}

// U2: the first bytes a file of each saved type must start with. Unknown or mismatched data is
// never published as a result.
const ascii = (buf, at, text) => buf.length >= at + text.length && buf.toString('latin1', at, at + text.length) === text;
export const SIGNATURE_BYTES = 64; // W2: enough for an ftyp box's compatible brands

// W2: ISO-BMFF files (MP4, MOV, AVIF, HEIC, ...) all start with an ftyp box; its brands say which.
const VIDEO_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash',
  'M4V ', 'M4VH', 'M4VP', 'qt  ', 'mmp4', 'f4v ', '3gp4', '3gp5', '3gp6', '3g2a', 'MSNV']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'miaf']);

// 'avif', 'mp4', 'unsupported' for an ftyp box, null when the data is not ISO-BMFF at all.
function ftypKind(b) {
  if (!ascii(b, 4, 'ftyp') || b.length < 12) return null;
  const major = b.toString('latin1', 8, 12);
  const size = b.readUInt32BE(0);
  const end = Math.min(b.length, size >= 16 ? size : 16);
  const compat = [];
  for (let at = 16; at + 4 <= end; at += 4) compat.push(b.toString('latin1', at, at + 4));
  if (AVIF_BRANDS.has(major)) return 'avif';
  if (VIDEO_BRANDS.has(major)) return 'mp4';
  // A generic HEIF major brand (mif1, msf1, ...) is AVIF only when an AVIF brand is listed.
  if (HEIF_BRANDS.has(major)) return compat.some((c) => AVIF_BRANDS.has(c)) ? 'avif' : 'unsupported';
  return 'unsupported';
}
export function matchesSignature(ext, head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  switch (ext) {
    case 'png': return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'jpg': return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'webp': return ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP');
    case 'gif': return ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a');
    case 'avif': return ftypKind(b) === 'avif';
    case 'mp4': return ftypKind(b) === 'mp4'; // MP4 / MOV video brands only (W2)
    case 'webm': return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    default: return false;
  }
}

// U2b: the saved type comes from the bytes (real results can carry a .png URL and Content-Type
// while the data is JPEG). Returns the matching allowed extension, or null.
// W2: 'unsupported' for an ISO-BMFF file this page cannot show (HEIC, unknown brands): final.
export function detectFormat(head) {
  for (const ext of ALLOWED_EXTENSIONS) if (matchesSignature(ext, head)) return ext;
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  if (ftypKind(b) === 'unsupported') return 'unsupported';
  return null;
}

// W2: the data is a real media file in a format the local page cannot show. Final, not retried.
export class UnsupportedFormatError extends Error {
  constructor() {
    super('Result format cannot be shown');
    this.name = 'UnsupportedFormatError';
  }
}

// U2: true when `file` is a non-empty file whose first bytes match `ext`.
export async function fileMatchesSignature(file, ext) {
  let h;
  try {
    h = await fs.open(file, 'r');
    const st = await h.stat();
    if (!st.isFile() || st.size === 0) return false;
    const buf = Buffer.alloc(SIGNATURE_BYTES);
    const { bytesRead } = await h.read(buf, 0, SIGNATURE_BYTES, 0);
    return matchesSignature(ext, buf.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    await h?.close().catch(() => {});
  }
}

export function extensionFor(contentType, finalUrl) {
  const ct = contentType ? String(contentType).split(';')[0].trim().toLowerCase() : '';
  if (ct && Object.hasOwn(CT_MAP, ct)) return CT_MAP[ct]; // U3: own keys only
  if (ct && ct !== 'application/octet-stream' && ct !== 'binary/octet-stream') return null;
  let pathname;
  try {
    pathname = new URL(String(finalUrl)).pathname;
  } catch {
    return null;
  }
  const m = /\.([A-Za-z0-9]+)$/.exec(pathname);
  if (!m) return null;
  let ext = m[1].toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';
  return ALLOWED_EXTENSIONS.includes(ext) ? ext : null;
}

// N4: result addresses on local or private networks are never fetched (also after redirects).
export class PrivateAddressError extends Error {
  constructor(message = 'Refusing to fetch a result address on a local or private network') {
    super(message);
    this.name = 'PrivateAddressError';
  }
}

function ipv4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true; // unparsable: refuse
  const [a, b] = p;
  return a === 0 // 0.0.0.0/8
    || a === 10 // 10/8
    || a === 127 // loopback
    || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64/10
    || (a === 169 && b === 254) // link-local
    || (a === 172 && b >= 16 && b <= 31) // 172.16/12
    || (a === 192 && b === 168); // 192.168/16
}

function ipv6Private(ip) {
  const s = ip.toLowerCase().split('%')[0];
  if (s === '::1' || s === '::') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return ipv4Private(mapped[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return ipv4Private(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = s.startsWith('::') ? 0 : parseInt(s.split(':')[0], 16);
  return (first & 0xffc0) === 0xfe80 // fe80::/10
    || (first & 0xfe00) === 0xfc00; // fc00::/7
}

export function isPrivateAddress(address) {
  const kind = net.isIP(address);
  if (kind === 4) return ipv4Private(address);
  if (kind === 6) return ipv6Private(address);
  return true; // not an address: refuse
}

// Literal checks on the URL itself (no DNS): a localhost name or a private IP literal.
function checkLiteralNotPrivate(url) {
  let host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host.endsWith('.localhost')) throw new PrivateAddressError();
  if (net.isIP(host) && isPrivateAddress(host)) throw new PrivateAddressError();
}

// P2: a `lookup` for http(s).request that resolves the name once, refuses it when ANY address is
// private (N4 ranges), and hands exactly the validated addresses to the socket, so the connection
// cannot go to an address that was not checked. `lookup` is promise-style (dns.promises.lookup).
export function pinnedLookup(lookup = dns.promises.lookup) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : (options || {});
    Promise.resolve()
      .then(() => lookup(hostname, { all: true }))
      .then((addrs) => {
        const list = (Array.isArray(addrs) ? addrs : [addrs])
          .filter(Boolean)
          .map((a) => ({ address: String(a.address), family: a.family === 6 || a.family === 'IPv6' ? 6 : (a.family === 4 || a.family === 'IPv4' ? 4 : net.isIP(String(a.address))) }));
        if (list.length === 0 || list.some((a) => isPrivateAddress(a.address))) {
          cb(new PrivateAddressError());
          return;
        }
        if (opts.all) cb(null, list);
        else cb(null, list[0].address, list[0].family);
      }, (e) => cb(e));
  };
}

const DECODERS = { gzip: () => zlib.createGunzip(), 'x-gzip': () => zlib.createGunzip(), deflate: () => zlib.createInflate(), br: () => zlib.createBrotliDecompress() };

// P2: the default download transport. One request per hop with node:http(s), no redirects followed,
// Accept-Encoding: identity (a server that still encodes is decoded here; L3 then skips the length
// check). Every host except the configured pixzoo.ai origin connects only through pinnedLookup;
// TLS SNI and Host stay the original host name. Returns a fetch-like answer.
export function createPinnedFetch({ trustedOrigin, lookup = dns.promises.lookup, request } = {}) {
  const trusted = trustedOrigin ? new URL(trustedOrigin).origin : null;
  return (url, init = {}) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const send = request || (isHttps ? https.request : http.request);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const options = {
      method: 'GET',
      headers: { ...(init.headers || {}), 'accept-encoding': 'identity' },
      agent: false,
      ...(init.signal ? { signal: init.signal } : {}),
      ...(u.origin === trusted ? {} : { lookup: pinnedLookup(lookup) }),
      ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
    };
    const req = send(u, options, (res) => {
      // U3: this callback runs outside the promise executor; anything thrown here must destroy the
      // response and reject the download, never escape as an uncaught exception.
      try {
        onResponse(res);
      } catch (e) {
        try { res.destroy(); } catch { /* ignore */ }
        reject(e);
      }
    });
    const onResponse = (res) => {
      const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase();
      let body = res;
      if (enc && enc !== 'identity') {
        // U3: own keys only, so names such as "constructor" never match an inherited property.
        const make = Object.hasOwn(DECODERS, enc) ? DECODERS[enc] : null;
        if (typeof make !== 'function') {
          res.destroy();
          reject(new Error(`Unsupported content encoding: ${enc}`));
          return;
        }
        body = res.pipe(make());
        res.on('error', (e) => body.destroy(e));
      }
      body.cancel = () => { res.destroy(); };
      resolve({
        status: res.statusCode,
        headers: {
          get: (name) => {
            const v = res.headers[String(name).toLowerCase()];
            if (v === undefined) return null;
            return Array.isArray(v) ? v.join(', ') : String(v);
          },
        },
        body,
      });
    };
    req.on('error', reject);
    req.end();
  });
}

// Make a raw Location header absolute WITHOUT normalising it, so the raw key check still sees "/<key>/../".
function absolutizeRaw(location, base) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(location)) return location;
  if (location.startsWith('//')) return base.protocol + location;
  return base.origin + (location.startsWith('/') ? '' : '/') + location;
}

// Per-hop gate. Order matters (ruling P14): the key check comes first, so a key in the host,
// path or query is reported as KeyInUrlError and nothing is sent, even to a non-https target.
function checkHop(url, apiKey, trustedOrigin) {
  if (urlContainsKey(url.href, apiKey)) throw new KeyInUrlError();
  const trusted = new URL(trustedOrigin);
  const httpsOk = url.protocol === 'https:';
  const trustedHttpOk = trusted.protocol === 'http:' && url.protocol === 'http:' && url.origin === trusted.origin;
  if (!httpsOk && !trustedHttpOk) throw new Error(`Refusing non-https URL: ${url.protocol}`);
}

async function releaseBody(res) {
  const body = res && res.body;
  if (!body) return;
  try {
    if (typeof body.cancel === 'function') await body.cancel();
    else if (typeof body.destroy === 'function') body.destroy();
  } catch {
    // already consumed, locked or closed
  }
}

// T2: the result is over the size cap (by Content-Length or by counted bytes). Final, not retried.
export class TooLargeError extends Error {
  constructor() {
    super('Result exceeds the 500MB size limit');
    this.name = 'TooLargeError';
  }
}

export async function downloadResult({
  fetch: injectedFetch, apiKey, trustedOrigin, open = fs.open, lookup = dns.promises.lookup, maxBytes = MAX_BYTES,
}, url, destDir, baseName) {
  // P2: without an injected transport, connections are pinned to validated public addresses.
  const doFetch = injectedFetch || createPinnedFetch({ trustedOrigin, lookup });
  // M2: no further truncation of a result name (resultBaseName already fits RESULT_BASE_MAX).
  const base = safeName(baseName, RESULT_BASE_MAX);
  const trustedOriginNorm = new URL(trustedOrigin).origin;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let tmp = null;
  let res = null;
  try {
    let current;
    // Raw string first: new URL() would drop segments such as "/<key>/../".
    if (urlContainsKey(String(url), apiKey)) throw new KeyInUrlError();
    try {
      current = new URL(String(url));
    } catch {
      throw new Error('Invalid result URL');
    }
    let allowAuth = true;
    for (let hop = 0; ; hop++) {
      checkHop(current, apiKey, trustedOrigin);
      // N4: the configured pixzoo.ai origin is trusted; every other host must be public. Literals are
      // refused here; names are checked at connect time by the transport (P2, pinnedLookup).
      if (current.origin !== trustedOriginNorm) checkLiteralNotPrivate(current);
      if (current.origin !== trustedOriginNorm) allowAuth = false;
      const headers = {};
      if (allowAuth && current.origin === trustedOriginNorm) headers.authorization = `Bearer ${apiKey}`;
      res = await doFetch(current.href, { method: 'GET', headers, redirect: 'manual', signal: controller.signal });
      if (REDIRECT_STATUSES.has(res.status)) {
        if (hop >= MAX_REDIRECTS) throw new Error('Too many redirects');
        const location = res.headers.get('location');
        if (!location) throw new Error('Redirect without Location');
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (urlContainsKey(absolutizeRaw(location, current), apiKey)) throw new KeyInUrlError();
        try {
          current = new URL(location, current);
        } catch {
          throw new Error('Invalid redirect Location');
        }
        continue;
      }
      break;
    }
    // K3: only a full 200 answer is a result; 206 partial content and other 2xx are failures.
    if (res.status !== 200) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error(`Download failed with HTTP ${res.status}`);
    }
    const lengthHeader = res.headers.get('content-length');
    // T2: an announced length over the cap is refused before any of the body is read (the catch
    // below releases the response).
    if (lengthHeader !== null && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader.trim()) > maxBytes) {
      throw new TooLargeError();
    }
    // L3: with a Content-Encoding (gzip, br, ...) Content-Length counts the encoded bytes while we
    // count decoded ones, so the length is only checked for unencoded (identity) bodies.
    const encoding = (res.headers.get('content-encoding') || '').trim().toLowerCase();
    const unencoded = encoding === '' || encoding === 'identity';
    const expected = unencoded && lengthHeader !== null && /^\d+$/.test(lengthHeader.trim()) ? Number(lengthHeader.trim()) : null;
    // U2b: the URL and Content-Type do not decide the saved type; the bytes do (checked below).
    await fs.mkdir(destDir, { recursive: true, mode: DIR_MODE });
    tmp = path.join(destDir, `${base}.part.tmp-${crypto.randomBytes(6).toString('hex')}`);
    const handle = await open(tmp, 'wx', FILE_MODE);
    let total = 0;
    let head = Buffer.alloc(0);
    try {
      for await (const chunk of res.body ?? []) {
        const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        total += buf.length;
        if (head.length < SIGNATURE_BYTES) head = Buffer.concat([head, buf.subarray(0, SIGNATURE_BYTES - head.length)]);
        if (total > maxBytes) throw new TooLargeError();
        // K3: a write may take fewer bytes than offered; keep writing until the chunk is all on disk.
        let off = 0;
        while (off < buf.length) {
          const { bytesWritten } = await handle.write(buf, off, buf.length - off);
          if (!(bytesWritten > 0)) throw new Error('Could not write the result file');
          off += bytesWritten;
        }
      }
    } finally {
      await handle.close();
    }
    // K3: an empty body or fewer/more bytes than announced is an incomplete download.
    if (total === 0) throw new Error('Download returned no data');
    if (expected !== null && total !== expected) throw new Error('Download incomplete');
    // U2/U2b: data that is no allowed media type (an error page, ...) is never published.
    const ext = detectFormat(head);
    if (ext === 'unsupported') throw new UnsupportedFormatError();
    if (!ext) throw new Error('Downloaded data is not a supported image or video');
    const finalPath = path.join(destDir, `${base}.${ext}`);
    await fs.rename(tmp, finalPath);
    tmp = null;
    return { file: finalPath };
  } catch (e) {
    // Q4: whatever made us give up (no Location, too many redirects, a refused hop, a write error),
    // release the response we are holding so its connection does not stay open.
    await releaseBody(res);
    throw e;
  } finally {
    clearTimeout(timer);
    if (tmp) await fs.unlink(tmp).catch(() => {});
  }
}
