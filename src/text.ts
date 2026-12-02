// Untrusted text from apps: normalized, stripped of control and direction-override characters, trimmed, capped.
// (Bidi overrides like U+202E can make "evil" display as "live"; zero-width characters hide words from the filter.)
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F­؜᠎​‌‎‏‪-‮⁠-⁤⁦-⁩﻿￹-￻]/g;

export function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v.normalize("NFC").replace(INVISIBLE, "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Lowercase search key: letters and digits only, single spaces. */
export function searchKey(v: string): string {
  return v.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9_. ]+/g, " ").replace(/\s+/g, " ").trim();
}

/** An integer in range, or null when missing/not an integer/out of range (never coerced from strings). */
export function int(v: unknown, min: number, max: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}
