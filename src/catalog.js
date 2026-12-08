import { safeName } from './names.js';

export class QuoteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuoteError';
  }
}

const CATALOG_TIMEOUT_MS = 15000;
const TEXT_SCENE = { image: 'text-to-image', video: 'text-to-video' };

export async function fetchCatalog(deps) {
  const url = `${deps.baseUrl}/openapi/models.json`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CATALOG_TIMEOUT_MS);
  try {
    const res = await deps.fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new QuoteError(`Could not load the model list from pixzoo.ai (HTTP ${res.status}).`);
    let data;
    try { data = await res.json(); } catch { data = null; }
    if (!data || !Array.isArray(data.models)) {
      throw new QuoteError('Could not load the model list from pixzoo.ai (unexpected response).');
    }
    return data.models;
  } catch (e) {
    if (e instanceof QuoteError) throw e;
    throw new QuoteError('Could not load the model list from pixzoo.ai (network error or timeout).');
  } finally {
    clearTimeout(timer);
  }
}

function usable(m, mediaType) {
  return Boolean(m) && m.mediaType === mediaType
    && Array.isArray(m.scenes) && m.scenes.includes(TEXT_SCENE[mediaType]);
}

export function findModels(catalog, mediaType, ids) {
  const available = catalog.filter((m) => usable(m, mediaType)).map((m) => m.id);
  const list = `Available ${mediaType} models: ${available.join(', ')}.`;
  const seen = new Set();
  const seenNames = new Map();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) throw new QuoteError(`Model ${id} is listed more than once. ${list}`);
    seen.add(id);
    const m = catalog.find((x) => x && x.id === id);
    if (!m) throw new QuoteError(`Unknown model: ${id}. ${list}`);
    if (!usable(m, mediaType)) {
      throw new QuoteError(`Model ${id} does not support text-to-${mediaType}. ${list}`);
    }
    const key = safeName(id);
    if (seenNames.has(key)) {
      throw new QuoteError(`Models ${seenNames.get(key)} and ${id} would use the same file name. ${list}`);
    }
    seenNames.set(key, id);
    out.push(m);
  }
  return out;
}

function pickCase(list, wanted) {
  if (!Array.isArray(list) || wanted == null) return undefined;
  const w = String(wanted).toLowerCase();
  return list.find((x) => String(x).toLowerCase() === w);
}

export function resolveModelParams(model, mediaType, { aspectRatio, resolution, duration } = {}) {
  const id = model && model.id;
  if (!usable(model, mediaType)) {
    throw new QuoteError(`Model ${id} does not support text-to-${mediaType}.`);
  }
  const options = {};
  const fixed = Boolean(model.pricing) && model.pricing.type === 'fixed';

  // K1: a resolution the user asked for is always checked against the catalog and passed through,
  // also for a fixed-price model (its price stays fixed); a value the model does not list fails the
  // quote. Only when the user asked for nothing may a fixed-price model omit the option.
  let actualResolution;
  const supported = Array.isArray(model.supportedResolutions) ? model.supportedResolutions : [];
  if (resolution != null) {
    actualResolution = pickCase(supported, resolution);
    if (actualResolution === undefined) {
      const what = supported.length ? supported.join(', ') : 'none';
      throw new QuoteError(`Model ${id} does not support resolution ${resolution}. It supports: ${what}.`);
    }
  } else if (!fixed) {
    actualResolution = pickCase(supported, mediaType === 'image' ? '1K' : '480p');
    if (actualResolution === undefined && model.defaultResolution != null) actualResolution = model.defaultResolution;
  }
  if (actualResolution !== undefined) options.resolution = actualResolution;

  if (mediaType === 'image') {
    if (duration != null) throw new QuoteError(`Model ${id} is an image model; duration is not allowed.`);
  } else {
    const opts = Array.isArray(model.durationOptions)
      ? model.durationOptions.filter((n) => Number.isInteger(n) && n > 0)
      : [];
    let d;
    if (duration != null) {
      if (!Number.isInteger(duration) || !opts.includes(duration)) {
        const range = opts.length ? `${Math.min(...opts)} to ${Math.max(...opts)} seconds` : 'none';
        throw new QuoteError(`Model ${id} does not support duration ${duration}. It supports: ${range}.`);
      }
      d = duration;
    } else {
      d = opts.includes(5) ? 5 : model.defaultDuration;
    }
    if (d != null) options.duration = d;
  }

  if (aspectRatio != null) {
    const ratios = Array.isArray(model.supportedAspectRatios) ? model.supportedAspectRatios : [];
    if (!ratios.includes(aspectRatio)) {
      throw new QuoteError(`Model ${id} does not support aspect ratio ${aspectRatio}. It supports: ${ratios.length ? ratios.join(', ') : 'none'}.`);
    }
    options.aspectRatio = aspectRatio;
  }
  // N5: the ratio the model will actually use (the user's, else its default) must be allowed at the
  // chosen resolution.
  const effectiveRatio = aspectRatio != null ? aspectRatio : model.defaultAspectRatio;
  const byRes = model.resolutionAspectRatios;
  if (effectiveRatio != null && actualResolution !== undefined && byRes && typeof byRes === 'object') {
    const key = Object.keys(byRes).find((k) => k.toLowerCase() === String(actualResolution).toLowerCase());
    if (key && Array.isArray(byRes[key]) && !byRes[key].includes(effectiveRatio)) {
      const which = aspectRatio != null ? '' : ` Its default ${effectiveRatio} is not one of them; pass one of these as aspectRatio.`;
      throw new QuoteError(`Model ${id} at ${actualResolution} only supports aspect ratios: ${byRes[key].join(', ')}.${which}`);
    }
  }

  return { model: id, label: model.label || id, scene: TEXT_SCENE[mediaType], options };
}
