import { ESTIMATE_NOTE } from './pricing.js';
import { UNKNOWN_OUTCOME } from './api.js';
import { redactKey, redactDeep } from './redact.js';

// Fixed user-facing texts and per-model hints. Every hint names only its own model;
// nothing here ever suggests redoing the whole comparison.

export const REFUND_NOTE = 'Refund status: see your task history on pixzoo.ai.';

// J2: server reasons may lack a final stop; parts are joined as sentences.
export const sentence = (text) => {
  const t = String(text ?? '').trim();
  return !t || /[.!?。！？]$/.test(t) ? t : `${t}.`;
};
export const joinSentences = (...parts) => {
  const kept = parts.map((p) => String(p ?? '').trim()).filter((p) => p);
  return kept.length === 1 ? kept[0] : kept.map(sentence).join(' '); // a lone part stays as written
};
// J1: "1 credit", "2 credits".
export const creditsLabel = (n) => `${n} ${Number(n) === 1 ? 'credit' : 'credits'}`;
export const DOWNLOAD_FAILED = 'Download failed, query again.';
// T2: final; the file is never downloaded (or downloaded again).
export const TOO_LARGE = 'The result is larger than 500 MB; open it from your task history at https://pixzoo.ai/activity/ai-tasks/.';
// W2: final; a real result in a format the page cannot show (HEIC, unknown ISO-BMFF brand).
export const UNSUPPORTED_FORMAT = "The result is in a format this page can't show; open it from your task history at https://pixzoo.ai/activity/ai-tasks/.";
export const URL_REJECTED =
  'Result address rejected for safety; open it from your task history on pixzoo.ai: https://pixzoo.ai/activity/ai-tasks/';
export const MISSING_KEY_MESSAGE =
  'PIXZOO_API_KEY is not set. Create an API key at https://pixzoo.ai/openapi/#apikey and set it as the PIXZOO_API_KEY environment variable.';
export const KEY_REJECTED_MESSAGE =
  'pixzoo.ai rejected the API key in PIXZOO_API_KEY, so nothing was sent. Check the key, or create a new one at https://pixzoo.ai/openapi/#apikey and set it as the PIXZOO_API_KEY environment variable.';
// G5: the key was rejected but this comparison already has records (earlier submissions).
export const keyRejectedWithRecords = (id) =>
  `pixzoo.ai rejected the API key in PIXZOO_API_KEY. Nothing new was sent in this call; earlier submissions for this comparison are unaffected, check them with get_comparison ${id}. Check the key, or create a new one at https://pixzoo.ai/openapi/#apikey and set it as the PIXZOO_API_KEY environment variable.`;
// G4: our marker attempt failed and no marker can be shown to exist: promise nothing.
export const CANNOT_CONFIRM =
  'Could not confirm whether this model can still be sent. Check your task history at https://pixzoo.ai/activity/ai-tasks/ before generating it again.';
export const SUBMITTING_MESSAGE = 'Another call is submitting this model; call get_comparison later.';

export const rejectedHint = (model) =>
  `pixzoo.ai rejected ${model} before creating a task. Top up credits or check your API key; to try ${model} again, use generate_media on the pixzoo.ai remote MCP for ${model} only.`;

export const taskFailedHint = (model) =>
  `pixzoo.ai reports this task failed. If you want to try ${model} again, generate it separately with generate_media on the pixzoo.ai remote MCP for ${model} only (this is a new generation and spends credits again).`;

export const noOutputHint = (taskId) =>
  `The task finished on pixzoo.ai but no result file came back yet. Query again later, or check task ${taskId} in your task history. Do not generate it again.`;

export const notSentHint = (model) =>
  `Not submitted: the quote expired before ${model} was sent. To generate ${model} on its own, use generate_media on the pixzoo.ai remote MCP.`;

// L2: the site answered but the result file could not be written; only this reply carries it.
export const unsavedNote = (code, taskId) => (taskId
  ? `Could not save this result locally (${code}); keep this task id; check https://pixzoo.ai/activity/ai-tasks/.`
  : `Could not save this result locally (${code}); check https://pixzoo.ai/activity/ai-tasks/.`);

// M5: the task was canceled on pixzoo.ai; final, and no "generate it again" hint.
export const CANCELED_MESSAGE = 'pixzoo.ai reports this task was canceled.';

export const DIFFERENT_KEY_MESSAGE =
  'This quote was created with a different pixzoo.ai API key; request a new quote with the current key.';

// N2: some models of this comparison may already be submitted with the original key.
export const differentKeyWithRecords = (id) =>
  `This comparison was started with a different pixzoo.ai API key. Nothing new was sent in this call. `
  + `Check its tasks with get_comparison ${id} using the original key, or see your task history at https://pixzoo.ai/activity/ai-tasks/. `
  + 'Do not request a new quote for models that were already submitted.';

// N3: get_comparison with a key other than the one the comparison was made with.
export const OTHER_KEY_COMPARISON = 'This comparison belongs to a different pixzoo.ai API key.';

// P1: the first expiry judgement could not be recorded for every model. No new-quote advice.
export const expiryNotRecorded = (code) =>
  `This quote has expired and nothing was sent in this call, but the expiry could not be recorded locally (${code}). `
  + 'Check your task history at https://pixzoo.ai/activity/ai-tasks/ before generating these models again.';
export const expiryPartlyRecorded = (sealedModels) =>
  `This quote has expired and nothing was sent in this call. `
  + (sealedModels.length ? `These models were not submitted: ${sealedModels.join(', ')}. ` : '')
  + 'For the other models the expiry could not be recorded; check your task history at https://pixzoo.ai/activity/ai-tasks/ before generating them again.';

export const cancelledHint = (model) =>
  `Not submitted: the call was cancelled before ${model} was sent. To generate ${model} on its own, use generate_media on the pixzoo.ai remote MCP.`;

export const claimFailedMessage = (model, reason) =>
  `Could not record the submission marker for ${model}, so nothing was sent for this model${reason ? ` (${reason})` : ''}.`;

// When the marker file was created but its content could not be written: it still blocks sending.
export const markerLeftNote = (model) =>
  `The incomplete marker stays in place, so this comparison will not send ${model}.`;

export const postSendReadFailed = (reason) =>
  `Requests for this comparison may already have been sent, but their records could not be read${reason ? ` (${reason})` : ''}. Do not resubmit; call get_comparison later.`;

export function expiredHint(notSubmitted, submitted) {
  const done = submitted.length === 0
    ? 'none'
    : submitted.map((s) => `${s.model} (${s.taskId})`).join(', ');
  return `This quote has expired, so these models were not submitted: ${notSubmitted.join(', ')}. Already submitted: ${done}. To generate a model that was not submitted, use the pixzoo.ai remote MCP generate_media for that model only.`;
}

// ---------- local comparison page ----------

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const VIDEO_EXT = /\.(mp4|webm)$/i;

function mediaTag(file, label) {
  const src = escapeHtml(encodeURIComponent(file));
  if (VIDEO_EXT.test(file)) return `<video controls muted loop playsinline src="${src}"></video>`;
  return `<img src="${src}" alt="${escapeHtml(label)}">`;
}

// Cells carry messages already composed by the result file; a hint is added only when missing.
function withHint(text, hint) {
  if (!text) return hint;
  return text.includes(hint) ? text : joinSentences(text, hint);
}

function cellMessages(c) {
  const files = Array.isArray(c.files) ? c.files : [];
  switch (c.status) {
    case 'done':
      return [];
    case 'running':
      return ['Generating, check again later'];
    case 'submitting':
      return ['Submitting, check again later'];
    case 'not_submitted':
      return ['Not submitted'];
    case 'canceled':
      return [CANCELED_MESSAGE, REFUND_NOTE];
    case 'failed':
      return [c.reason || 'Generation failed', REFUND_NOTE, taskFailedHint(c.model)];
    case 'rejected':
      return [withHint(c.reason, rejectedHint(c.model))];
    case 'no_output':
      return [noOutputHint(c.taskId)];
    case 'unknown':
      return [UNKNOWN_OUTCOME]; // C6: never server-provided detail (it may suggest generating again)
    case 'not_sent':
      // A stored composed hint ("Not submitted: ...") is shown as is; anything else gets the expiry hint.
      return [c.reason && c.reason.startsWith('Not submitted:') ? c.reason : withHint(c.reason, notSentHint(c.model))];
    case 'download_failed':
      return [DOWNLOAD_FAILED];
    case 'url_rejected':
      return [URL_REJECTED];
    case 'too_large':
      return [TOO_LARGE];
    case 'unsupported_format':
      return [UNSUPPORTED_FORMAT];
    case 'read_error':
      return [c.reason || 'Could not read the saved record; query again.'];
    case 'query_error':
    case 'unknown_status':
      return ['Could not read this result, query again later.'];
    default:
      return files.length ? [] : ['Unknown status, query again later.'];
  }
}

// The same per-cell wording as the page, as one string (used for the get_comparison reply).
export function cellText(cell) {
  return joinSentences(...cellMessages(cell));
}

const CSS ='body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#fafafa;color:#222}'
  + 'h1{font-size:20px;margin:0 0 4px}.meta{color:#666;margin-bottom:16px}'
  + '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}'
  + '.cell{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px}'
  + '.cell h2{font-size:16px;margin:0}.sub{color:#666;font-size:13px;margin-bottom:8px}'
  + '.cell img,.cell video{max-width:100%;display:block;margin-bottom:8px;border-radius:4px}'
  + '.msg{margin:4px 0;font-size:14px}.status{display:inline-block;font-size:12px;background:#eee;border-radius:4px;padding:1px 6px}'
  + 'footer{margin-top:20px;color:#666;font-size:13px}.done{color:#0a7a2f;font-weight:600}';

// Redact every string BEFORE escaping/encoding: a key with &, ", <, > or ' would otherwise survive
// as its escaped or percent-encoded form, which the final redactKey pass cannot recognise.
export function renderReport(rawView, { apiKey } = {}) {
  const view = redactDeep(rawView, apiKey);
  const cells = (view.cells || []).map((c) => {
    const files = Array.isArray(c.files) ? c.files : [];
    const media = files.map((f) => mediaTag(f, c.label || c.model)).join('');
    const msgs = cellMessages(c).map((m) => `<p class="msg">${escapeHtml(m)}</p>`).join('');
    return `<section class="cell"><h2>${escapeHtml(c.label || c.model)}</h2>`
      + `<div class="sub">${escapeHtml(c.model)} · estimated ${escapeHtml(creditsLabel(c.estimatedCredits))} `
      + `<span class="status">${escapeHtml(c.status)}</span></div>${media}${msgs}</section>`;
  }).join('\n');
  const created = Number.isFinite(view.createdAt) ? new Date(view.createdAt).toISOString() : '';
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>pixzoo comparison ${escapeHtml(view.batchId)}</title><style>${CSS}</style></head>
<body><h1>${escapeHtml(view.prompt)}</h1>
<div class="meta">${escapeHtml(view.mediaType)} · ${escapeHtml(view.batchId)} · ${escapeHtml(created)}${view.complete ? ' · <span class="done">Completed</span>' : ''}</div>
<div class="grid">
${cells}
</div>
<footer>${escapeHtml(ESTIMATE_NOTE)}</footer>
</body></html>
`;
  return redactKey(html, apiKey);
}
