const PROXY_BUCKETS = new Set(['aset-aplikasi', 'ai-models', 'dataset-raw-temp']);
const SUPABASE_STORAGE_URL_RE =
  /^https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/(?:public|sign)\/(aset-aplikasi|ai-models|dataset-raw-temp)\/([^?#]+)(?:\?[^#]*)?$/i;

export function buildStorageProxyPath(bucket, storagePath) {
  if (!bucket || !storagePath || !PROXY_BUCKETS.has(bucket)) return null;
  const cleanPath = String(storagePath).replace(/^\/+/, '');
  if (!cleanPath) return null;
  return `/api/media/storage/${bucket}/${cleanPath}`;
}

export function maskSupabaseStorageUrl(url) {
  if (typeof url !== 'string' || !url) return url;
  const match = url.match(SUPABASE_STORAGE_URL_RE);
  if (!match) return url;
  const [, bucket, rawPath] = match;
  return `/api/media/storage/${bucket}/${rawPath.replace(/^\/+/, '')}`;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sanitizeMediaUrlsInPayload(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === 'string') return maskSupabaseStorageUrl(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMediaUrlsInPayload(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeMediaUrlsInPayload(v, depth + 1);
    }
    return out;
  }
  return value;
}
