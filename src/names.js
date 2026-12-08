// File-safe, lower-case name for a model id. Used for structure checks, batch file names and download names.
export function safeName(modelId, max = 60) {
  const s = String(modelId)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, max)
    .replace(/[.-]+$/, '');
  return s || 'model';
}

// M2: the one name for result <index> (1-based) of a model, used both to write a download and to
// find it again. The model part is truncated first (safeName, 60 chars), then the index is added,
// so long model ids never make two results share a name.
export const MAX_RESULT_INDEX = 50;
export const RESULT_BASE_MAX = 60 + 1 + String(MAX_RESULT_INDEX).length;
export function resultBaseName(model, index) {
  return `${safeName(model)}-${index}`;
}
