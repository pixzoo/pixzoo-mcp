const MAX_DECODE_ROUNDS = 5;

export function redactKey(text, apiKey) {
  if (!apiKey || typeof text !== 'string') return text;
  return text.split(apiKey).join('[REDACTED]');
}

// One round of percent-decoding that never throws (M3): runs of %XX escapes are decoded where they
// form valid UTF-8 (byte by byte for ASCII otherwise); a stray "%" or a malformed escape stays as is.
function decodeTolerant(text) {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9A-Fa-f]{2})/g, (esc, hex) => {
        const n = parseInt(hex, 16);
        return n < 0x80 ? String.fromCharCode(n) : esc;
      });
    }
  });
}

// True when `text`, or any of its repeated percent-decodings, contains the key. Every decoded layer
// is checked; a value still changing after MAX_DECODE_ROUNDS rounds counts as containing the key.
// A malformed escape (for example a literal "%" left after decoding "%25") is not an error.
function textHasKey(text, apiKey) {
  if (typeof text !== 'string') return false;
  let cur = text;
  if (cur.includes(apiKey)) return true;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    const next = decodeTolerant(cur);
    if (next === cur) return false;
    if (next.includes(apiKey)) return true;
    cur = next;
  }
  return decodeTolerant(cur) !== cur;
}

export function urlContainsKey(url, apiKey) {
  if (!apiKey) return false;
  const raw = String(url);
  // Step 0: look at the raw string before URL normalisation can drop path segments such as "/<key>/../".
  if (textHasKey(raw, apiKey)) return true;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return true;
  }
  if (u.hostname.includes(apiKey.toLowerCase())) return true;
  return [u.username, u.password, u.pathname, u.search, u.hash].some((part) => textHasKey(part, apiKey));
}

export function redactUrl(url, apiKey) {
  if (urlContainsKey(url, apiKey)) return '[REDACTED URL]';
  return redactKey(String(url), apiKey);
}

// redactKey applied to every string inside plain objects and arrays, property names included
// (returns a copy).
export function redactDeep(value, apiKey) {
  if (typeof value === 'string') return redactKey(value, apiKey);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, apiKey));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[redactKey(k, apiKey)] = redactDeep(v, apiKey);
    return out;
  }
  return value;
}
