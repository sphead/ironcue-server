// The official Ironcue account: set only from the private admin page. It can post text announcements, pin a post,
// and see and skip the upcoming weekly tips. The tips post themselves (cron, hourly): once a week at a random time
// between 9:00 and 19:00 New York time, in order, looping after the last one. Posts carry only the tip number;
// the apps show the text in the reader's language.
import type { Env } from "./router.ts";
import { isClean, USERNAME } from "./social.ts";
import { cleanText } from "./text.ts";
import { TIP_COUNT, TIPS_EN } from "./tips.ts";

export const OFFICIAL_USERNAME = "ironcue";
const DAY = 86_400_000;
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|app|co|me|ly|gg|tv|ca|fr|es|xyz)\b)/i;

// ---------------------------------------------------------------- New York time

const NY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
});
const WEEKDAY: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function nyParts(ms: number) {
  const p: Record<string, string> = {};
  for (const x of NY.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, wd: WEEKDAY[p.weekday] };
}

/** Minutes New York is ahead of UTC at this instant (negative: -300 or -240). */
function nyOffset(ms: number): number {
  const p = nyParts(ms);
  return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(ms / 60_000) * 60_000) / 60_000);
}

/** New York wall-clock time → UTC ms (daylight saving handled). */
export function nyToUtc(y: number, m: number, d: number, h: number, mi: number): number {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - nyOffset(guess) * 60_000;
  const again = guess - nyOffset(t) * 60_000;
  if (again !== t) t = again;
  return t;
}

/** The New York week (its Monday's date) that this instant falls in, e.g. "2026-11-30". */
export function weekKey(ms: number): string {
  const p = nyParts(ms);
  const monday = new Date(Date.UTC(p.y, p.m - 1, p.d) - p.wd * DAY);
  return monday.toISOString().slice(0, 10);
}

/** A random moment between 9:00 and 19:00 New York time, on a day of this week, not in the past. null: none left. */
export function pickSlot(week: string, now: number, rnd: () => number): number | null {
  const [y, m, d] = week.split("-").map(Number);
  const spans: Array<[number, number]> = [];
  for (let k = 0; k < 7; k++) {
    const day = new Date(Date.UTC(y, m - 1, d) + k * DAY);
    const start = nyToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 9, 0);
    const end = nyToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 19, 0);
    const from = Math.max(start, now + 60_000);
    if (end > from) spans.push([from, end]);
  }
  const total = spans.reduce((s, [a, b]) => s + (b - a), 0);
  if (total <= 0) return null;
  let r = Math.floor(rnd() * total);
  for (const [a, b] of spans) {
    if (r < b - a) return a + r;
    r -= b - a;
  }
  return spans[spans.length - 1][1] - 1;
}

/** Uniform in [0, 1) from the system's secure random source. */
export function secureRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
}

// ---------------------------------------------------------------- the account

export async function officialId(env: Env): Promise<string | null> {
  const r = await env.DB.prepare("SELECT user_id FROM profiles WHERE official = 1 AND banned = 0 LIMIT 1").first<{ user_id: string }>();
  return r?.user_id ?? null;
}

async function isOfficial(env: Env, userId: string): Promise<boolean> {
  const r = await env.DB.prepare("SELECT 1 AS x FROM profiles WHERE user_id = ? AND official = 1 AND banned = 0").bind(userId).first();
  return !!r;
}

export type MakeOfficialResult = "ok" | "not_found" | "already_one" | "not_public";

/** Admin page: this public profile becomes the official account and is renamed "ironcue". Only one at a time. */
export async function makeOfficial(env: Env, username: string): Promise<MakeOfficialResult> {
  const name = username.trim().toLowerCase();
  if (!USERNAME.test(name)) return "not_found";
  const p = await env.DB.prepare("SELECT user_id, public, banned, official FROM profiles WHERE username = ?").bind(name)
    .first<{ user_id: string; public: number; banned: number; official: number }>();
  if (!p || p.banned === 1) return "not_found";
  if (p.official === 1) return "ok";
  if (p.public !== 1) return "not_public";
  if (await officialId(env)) return "already_one";
  await env.DB.prepare(
    "UPDATE profiles SET official = 1, prev_username = username, username = ?2, discoverable = 1 WHERE user_id = ?1 AND NOT EXISTS (SELECT 1 FROM profiles WHERE official = 1)",
  ).bind(p.user_id, OFFICIAL_USERNAME).run();
  return (await officialId(env)) === p.user_id ? "ok" : "already_one";
}

/** Admin page: back to a normal profile with its old name (or a free one). The pin is cleared. */
export async function removeOfficial(env: Env): Promise<boolean> {
  const p = await env.DB.prepare("SELECT user_id, prev_username FROM profiles WHERE official = 1").first<{ user_id: string; prev_username: string | null }>();
  if (!p) return false;
  let name = p.prev_username && USERNAME.test(p.prev_username) && p.prev_username !== OFFICIAL_USERNAME ? p.prev_username : null;
  if (name && (await env.DB.prepare("SELECT 1 AS x FROM profiles WHERE username = ? AND user_id <> ?").bind(name, p.user_id).first())) name = null;
  if (!name) name = `former_ironcue_${crypto.getRandomValues(new Uint16Array(1))[0] % 10000}`;
  await env.DB.prepare("UPDATE profiles SET official = 0, username = ?2, prev_username = NULL, pinned_post = NULL WHERE user_id = ?1")
    .bind(p.user_id, name).run();
  return true;
}

// ---------------------------------------------------------------- posts

export type AnnounceResult = { ok: true; id: string } | { ok: false; error: "not_official" | "bad_request" | "not_allowed" | "no_links" };

/** A text-only announcement from the official account (no links, same word filter as everyone). */
export async function announce(env: Env, me: string, raw: unknown): Promise<AnnounceResult> {
  if (!(await isOfficial(env, me))) return { ok: false, error: "not_official" };
  const text = cleanText(raw, 500);
  if (text.length < 2) return { ok: false, error: "bad_request" };
  if (!isClean(text)) return { ok: false, error: "not_allowed" };
  if (LINK.test(text)) return { ok: false, error: "no_links" };
  const id = crypto.randomUUID();
  const now = Date.now();
  // Text and tip posts use negative "started at" keys, so they never collide with workout posts.
  await env.DB.prepare("INSERT INTO posts (id, user_id, started_at, data, caption, created_at, kind) VALUES (?, ?, ?, ?, '', ?, 'text')")
    .bind(id, me, -now * 10 - Math.floor(secureRandom() * 10), JSON.stringify({ text }), now).run();
  return { ok: true, id };
}

/** Pin one of the official account's own posts to the top of its page (null unpins). */
export async function pin(env: Env, me: string, postId: unknown): Promise<boolean> {
  if (!(await isOfficial(env, me))) return false;
  if (postId === null) {
    await env.DB.prepare("UPDATE profiles SET pinned_post = NULL WHERE user_id = ?").bind(me).run();
    return true;
  }
  if (typeof postId !== "string" || !/^[0-9a-f-]{36}$/.test(postId)) return false;
  const own = await env.DB.prepare("SELECT 1 AS x FROM posts WHERE id = ? AND user_id = ? AND hidden = 0").bind(postId, me).first();
  if (!own) return false;
  await env.DB.prepare("UPDATE profiles SET pinned_post = ? WHERE user_id = ?").bind(postId, me).run();
  return true;
}

// ---------------------------------------------------------------- tips

async function lastTip(env: Env): Promise<number> {
  const r = await env.DB.prepare("SELECT tip_id FROM tip_weeks WHERE tip_id IS NOT NULL ORDER BY posted_at DESC LIMIT 1").first<{ tip_id: number }>();
  return r?.tip_id ?? 0;
}

async function skips(env: Env): Promise<Set<number>> {
  return new Set((await env.DB.prepare("SELECT tip_id FROM tip_skips").all<{ tip_id: number }>()).results.map((r) => r.tip_id));
}

/** The next [n] tips after [after], leaving out skipped ones (all skipped: back to plain order). */
export function sequence(after: number, skipped: Set<number>, n: number): number[] {
  const out: number[] = [];
  const all = skipped.size >= TIP_COUNT;
  let c = after;
  for (let guard = 0; out.length < n && guard < TIP_COUNT * (n + 1); guard++) {
    c = (c % TIP_COUNT) + 1;
    if (all || !skipped.has(c)) out.push(c);
  }
  return out;
}

/** The tip to post now; skips passed over on the way are used up. */
async function takeNextTip(env: Env): Promise<number> {
  const prev = await lastTip(env);
  const skipped = await skips(env);
  const next = sequence(prev, skipped, 1)[0];
  // Skips between the previous tip and this one have done their job.
  const used: number[] = [];
  for (let c = prev; ; ) {
    c = (c % TIP_COUNT) + 1;
    if (c === next) break;
    if (skipped.has(c)) used.push(c);
    if (used.length > TIP_COUNT) break;
  }
  if (skipped.size >= TIP_COUNT) await env.DB.prepare("DELETE FROM tip_skips").run();
  else if (used.length) await env.DB.prepare(`DELETE FROM tip_skips WHERE tip_id IN (${used.map(() => "?").join(",")})`).bind(...used).run();
  return next;
}

export interface TipsView {
  upcoming: Array<{ tip: number; text: string }>;
  skipped: number[];
  /** When this week's tip goes out (null: already posted, or not scheduled yet). */
  nextAt: number | null;
  lastPosted: number | null;
}

/** For the official account's own tools: the next 8 tips (skipped ones listed separately). */
export async function tipsView(env: Env, me: string, now = Date.now()): Promise<TipsView | null> {
  if (!(await isOfficial(env, me))) return null;
  const skipped = await skips(env);
  const last = await lastTip(env);
  const week = await env.DB.prepare("SELECT slot_at, posted_at FROM tip_weeks WHERE week = ?").bind(weekKey(now)).first<{ slot_at: number; posted_at: number | null }>();
  return {
    upcoming: sequence(last, skipped, 8).map((tip) => ({ tip, text: TIPS_EN[tip - 1] })),
    skipped: [...skipped].sort((a, b) => a - b),
    nextAt: week && week.posted_at === null ? week.slot_at : null,
    lastPosted: last || null,
  };
}

export async function skipTip(env: Env, me: string, tip: unknown, on: boolean): Promise<boolean> {
  if (!(await isOfficial(env, me))) return false;
  if (typeof tip !== "number" || !Number.isInteger(tip) || tip < 1 || tip > TIP_COUNT) return false;
  if (on) await env.DB.prepare("INSERT OR IGNORE INTO tip_skips (tip_id, created_at) VALUES (?, ?)").bind(tip, Date.now()).run();
  else await env.DB.prepare("DELETE FROM tip_skips WHERE tip_id = ?").bind(tip).run();
  return true;
}

/**
 * Cron (hourly). Plans this week's random slot if needed, then posts any tip whose time has come: this week's,
 * or last week's if it was missed by less than a day (no double posts in a week; a missed week is skipped).
 * Returns the tips posted.
 */
export async function runTips(env: Env, now = Date.now(), rnd: () => number = secureRandom): Promise<number[]> {
  const official = await officialId(env);
  if (!official) return [];
  const pub = await env.DB.prepare("SELECT 1 AS x FROM profiles WHERE user_id = ? AND public = 1").bind(official).first();
  if (!pub) return [];
  const week = weekKey(now);
  const have = await env.DB.prepare("SELECT 1 AS x FROM tip_weeks WHERE week = ?").bind(week).first();
  if (!have) {
    // Planned late in the week with no window left: post right away (catch up).
    const slot = pickSlot(week, now, rnd) ?? now;
    await env.DB.prepare("INSERT OR IGNORE INTO tip_weeks (week, slot_at, created_at) VALUES (?, ?, ?)").bind(week, slot, now).run();
  }
  const due = (await env.DB.prepare(
    "SELECT week, slot_at FROM tip_weeks WHERE posted_at IS NULL AND slot_at <= ?1 AND (week = ?2 OR slot_at > ?1 - ?3) ORDER BY slot_at",
  ).bind(now, week, DAY).all<{ week: string; slot_at: number }>()).results;
  const posted: number[] = [];
  for (const w of due) {
    // Claim the week first: whoever claims it posts; a second run that week finds it taken.
    const claim = await env.DB.prepare("UPDATE tip_weeks SET posted_at = ?1 WHERE week = ?2 AND posted_at IS NULL").bind(now, w.week).run();
    if ((claim.meta.changes ?? 0) !== 1) continue;
    const tip = await takeNextTip(env);
    const id = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO posts (id, user_id, started_at, data, caption, created_at, kind) VALUES (?, ?, ?, ?, '', ?, 'tip') ON CONFLICT(user_id, started_at) DO NOTHING")
        .bind(id, official, -w.slot_at * 10, JSON.stringify({ tip }), now),
      env.DB.prepare("UPDATE tip_weeks SET tip_id = ?, post_id = ? WHERE week = ?").bind(tip, id, w.week),
    ]);
    posted.push(tip);
  }
  // Weeks missed by more than a day are closed without a post, so they never go out late.
  await env.DB.prepare("UPDATE tip_weeks SET posted_at = -1 WHERE posted_at IS NULL AND week <> ? AND slot_at <= ?").bind(week, now - DAY).run();
  return posted;
}
