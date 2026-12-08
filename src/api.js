import http from 'node:http';
import https from 'node:https';
import { redactKey } from './redact.js';

export const SUBMIT_TIMEOUT_MS = 240000;
export const QUERY_TIMEOUT_MS = 30000;
export const UNKNOWN_OUTCOME = 'Submission outcome unknown. Do not resubmit; check your task history at https://pixzoo.ai/activity/ai-tasks/.';

const MAX_RESPONSE_BYTES = 1024 * 1024;

// The transport for the paid generate POST. fetch (undici) may transparently re-send a POST
// (for example after HTTP 421), so this sends with node:https exactly once: no agent reuse,
// no retry, redirects are not followed (the caller files any 3xx as unknown), one overall timeout.
// Only https is allowed; allowHttpOrigin lets tests point it at one local http origin.
export function createPostOnce({ allowHttpOrigin } = {}) {
  const httpOrigin = allowHttpOrigin ? new URL(allowHttpOrigin).origin : null;
  return (url, { headers = {}, body = '', timeoutMs } = {}) => new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    let mod;
    if (u.protocol === 'https:') mod = https;
    else if (u.protocol === 'http:' && httpOrigin !== null && u.origin === httpOrigin) mod = http;
    else {
      reject(new Error('Refusing to send the request to a non-https address.'));
      return;
    }
    const data = Buffer.from(String(body), 'utf8');
    let done = false;
    let timer;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    const req = mod.request(u, {
      method: 'POST',
      agent: false,
      headers: { ...headers, 'Content-Length': data.length },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('Response too large.'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => finish(resolve, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => finish(reject, e));
      res.on('aborted', () => finish(reject, new Error('Response aborted.')));
    });
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => req.destroy(new Error('Request timed out.')), timeoutMs);
    }
    req.on('error', (e) => finish(reject, e));
    req.on('close', () => finish(reject, new Error('Connection closed before a response.')));
    req.end(data);
  });
}

const defaultPostOnce = createPostOnce();

export const AUTH_PROBE_TASK_ID = 'pixzoo-mcp-auth-check';
const NO_AUTH = /no auth|sign in|unauthori/i;
const TASK_NOT_FOUND = /^\s*task not found\s*\.?\s*$/i;

const RUNNING = new Set(['queuing', 'pending', 'processing']);
const DEFAULT_FAIL = 'Generation failed';

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseTaskInfo(taskInfo) {
  if (typeof taskInfo === 'string') {
    try {
      const v = JSON.parse(taskInfo);
      return isObject(v) ? v : {};
    } catch {
      return {};
    }
  }
  return isObject(taskInfo) ? taskInfo : {};
}

export function createApi({ fetch, postOnce = defaultPostOnce, apiKey, baseUrl } = {}) {
  if (typeof apiKey !== 'string' || apiKey === '') {
    throw new Error('PIXZOO_API_KEY is not set.');
  }
  const clean = (text) => redactKey(String(text), apiKey);
  const capped = (text) => clean(text).slice(0, 500);
  const post = async (path, body, timeoutMs) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };

  // The paid request: exactly one attempt through postOnce, never through fetch.
  const postGenerate = async (body) => {
    const r = await postOnce(`${baseUrl}/api/ai/generate/`, {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: SUBMIT_TIMEOUT_MS,
    });
    const text = String(r.text);
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, text, json };
  };

  const unknown = (detail) => {
    const out = { state: 'unknown', message: UNKNOWN_OUTCOME };
    if (typeof detail === 'string' && detail !== '') out.detail = capped(detail);
    return out;
  };

  async function generate(body) {
    let r;
    try {
      r = await postGenerate(body);
    } catch (e) {
      return unknown(e && e.message ? e.message : String(e));
    }
    const { status, json, text } = r;
    if (!isObject(json)) return unknown(`HTTP ${status}: ${text}`);
    const msg = typeof json.message === 'string' ? json.message : undefined;
    // Only these statuses prove nothing was created or charged. The site answers a failed balance
    // check (and a rolled-back create-and-charge) with HTTP 402 + code -1 "insufficient credits".
    // An HTTP 200 + code -1, even with the same "insufficient credits" text, comes from the generic
    // error path, which can run after the task row exists and credits were taken (an upstream
    // provider error is re-thrown after the task is marked failed) — so it stays unknown on purpose.
    if ([401, 402, 403].includes(status) && json.code === -1) {
      return { state: 'rejected', message: capped(msg ?? `HTTP ${status}`) };
    }
    // Only a 2xx answer counts as submitted: 3xx (not followed), 421 and every other status are unknown.
    if (status >= 200 && status < 300 && json.code === 0 && isObject(json.data)
      && typeof json.data.id === 'string' && json.data.id !== '') {
      const out = { state: 'submitted', taskId: json.data.id };
      if (typeof json.data.status === 'string') out.taskStatus = json.data.status;
      return out;
    }
    return unknown(msg ?? `HTTP ${status}`);
  }

  async function query(taskId) {
    let r;
    try {
      r = await post('/api/ai/query/', { taskId }, QUERY_TIMEOUT_MS);
    } catch (e) {
      return { status: 'query_error', reason: clean(e && e.message ? e.message : String(e)) };
    }
    const { status: http, json } = r;
    if (http >= 400 || !isObject(json) || json.code !== 0 || !isObject(json.data)) {
      const m = isObject(json) && typeof json.message === 'string' ? json.message : `HTTP ${http}`;
      return { status: 'query_error', reason: clean(m) };
    }
    const data = json.data;
    const st = data.status;
    if (RUNNING.has(st)) return { status: 'running' };
    if (st === 'success') {
      let urls = Array.isArray(data.outputImages)
        ? data.outputImages.filter((u) => typeof u === 'string' && u !== '')
        : [];
      if (urls.length === 0) {
        const info = parseTaskInfo(data.taskInfo);
        if (Array.isArray(info.images)) {
          urls = info.images.map((i) => (isObject(i) ? i.imageUrl : undefined)).filter((u) => typeof u === 'string' && u !== '');
        }
        // T4: defensively also accept taskInfo.videos (a list of URL strings).
        if (urls.length === 0 && Array.isArray(info.videos)) {
          urls = info.videos.filter((u) => typeof u === 'string' && u !== '');
        }
      }
      return urls.length > 0 ? { status: 'done', urls } : { status: 'no_output' };
    }
    // M5: canceled on pixzoo.ai is its own final state (no regenerate hint).
    if (st === 'canceled') return { status: 'canceled' };
    if (st === 'failed') {
      const em = parseTaskInfo(data.taskInfo).errorMessage;
      return { status: 'failed', reason: capped(typeof em === 'string' && em !== '' ? em : DEFAULT_FAIL) };
    }
    return { status: 'unknown_status', raw: typeof st === 'string' ? clean(st) : String(st) };
  }

  // F3: free key check. Queries a task id that cannot exist. 'rejected' only for a clear
  // "not signed in" answer (HTTP 401/403, or code -1 with a no-auth message); 'ok' only for the
  // server's "task not found" answer (T1); 'unknown' for any other answer; 'error' when the request
  // itself failed. submit continues only on 'ok'; quote_comparison only stops on 'rejected' (R3).
  async function checkAuth() {
    let r;
    try {
      r = await post('/api/ai/query/', { taskId: AUTH_PROBE_TASK_ID }, QUERY_TIMEOUT_MS);
    } catch {
      return 'error';
    }
    if (r.status === 401 || r.status === 403) return 'rejected';
    const json = r.json;
    if (isObject(json) && json.code === -1 && typeof json.message === 'string' && NO_AUTH.test(json.message)) {
      return 'rejected';
    }
    // T1: only the server's own answer for an unknown task id (HTTP 200, code -1, "task not found")
    // proves the key was accepted. 5xx, other messages and unparsable answers are 'unknown'.
    if (r.status === 200 && isObject(json) && json.code === -1 && typeof json.message === 'string'
      && TASK_NOT_FOUND.test(json.message)) {
      return 'ok';
    }
    return 'unknown';
  }

  return { generate, query, checkAuth };
}
