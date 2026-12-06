const BUCKETS = ['chat-media', 'flow-media', 'avatars'] as const;
type MediaBucket = typeof BUCKETS[number];

export function isMediaBucket(bucket: string): bucket is MediaBucket {
  return BUCKETS.some((value) => value === bucket);
}

export function isMediaPath(path: string): boolean {
  return path.length <= 1024 && path.split('/').every((part) => (
    part.length > 0 && part !== '.' && part !== '..' && !/[\\\u0000-\u001f\u007f]/.test(part)
  ));
}

// Keep stored object references stable. Existing records already store these URLs.
export function storageMediaReference(value: string) {
  try {
    const url = new URL(value);
    const origin = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin;
    if (url.origin !== origin) return null;
    const match = /^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!match || !isMediaBucket(match[1])) return null;
    const path = decodeURIComponent(match[2]);
    return isMediaPath(path) ? { bucket: match[1], path } : null;
  } catch {
    return null;
  }
}

export function browserMediaUrl<T extends string | null | undefined>(value: T): T | string {
  const object = value && storageMediaReference(value);
  if (!object) return value;
  return `/api/storage-media?${new URLSearchParams(object)}`;
}
