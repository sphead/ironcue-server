// Request limits (Cloudflare Workers Rate Limiting). Each binding counts per key per minute, per location.
export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** True if this request is within the limit. Missing binding (local tests) or a limiter error = allowed. */
export async function within(l: Limiter | undefined, key: string): Promise<boolean> {
  if (!l) return true;
  try {
    return (await l.limit({ key })).success;
  } catch {
    return true;
  }
}
