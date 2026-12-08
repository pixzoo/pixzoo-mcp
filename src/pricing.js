export const ESTIMATE_NOTE = 'Estimated; the final charge follows your pixzoo.ai records.';

function missing(model, resolution) {
  return new Error(`missing pricing for ${model && model.id}/${resolution ?? 'default'}`);
}

// Case-insensitive key lookup in a plain table; undefined when absent.
function lookup(table, key) {
  if (!table || typeof table !== 'object' || key == null) return undefined;
  const wanted = String(key).toLowerCase();
  for (const k of Object.keys(table)) {
    if (k.toLowerCase() === wanted) return table[k];
  }
  return undefined;
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

// Mirrors calculateMediaCredits for the pricing types this tool can reach.
// Always returns an integer; throws Error('missing pricing for <id>/<resolution>') when no price can be found.
export function estimateCredits(model, { resolution, duration } = {}) {
  const pricing = model && model.pricing;
  if (!pricing || typeof pricing !== 'object') throw missing(model, resolution);
  const credits = pricing.credits;

  switch (pricing.type) {
    case 'fixed': {
      const n = finiteNumber(credits);
      if (n === undefined) throw missing(model, resolution);
      return Math.ceil(n);
    }
    case 'resolution': {
      const n = finiteNumber(lookup(credits, resolution)) ?? finiteNumber(credits && credits.default);
      if (n === undefined) throw missing(model, resolution);
      return Math.ceil(n);
    }
    case 'quality-resolution': {
      const qualities = Array.isArray(model.supportedQualities) ? model.supportedQualities : [];
      const quality = qualities.includes('auto') ? 'max' : 'low';
      const n = finiteNumber(lookup(lookup(credits, quality), resolution));
      if (n === undefined) throw missing(model, resolution);
      return Math.ceil(n);
    }
    case 'per-second': {
      const unit = finiteNumber(lookup(credits, resolution)) ?? finiteNumber(credits && credits.default);
      const seconds = finiteNumber(duration);
      if (unit === undefined || seconds === undefined) throw missing(model, resolution);
      return Math.ceil(unit * seconds);
    }
    default:
      throw missing(model, resolution);
  }
}
