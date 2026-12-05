// Usage numbers and crash reports. Anonymous: a random install id, no account, no IP stored.
import type { Env } from "./router.ts";

const DAY = 86_400_000;
const today = () => Math.floor(Date.now() / DAY);
const ID = /^[0-9a-f]{32}$/;
const PLATFORMS = new Set(["android", "ios"]);

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** One call per app open (and after a finished workout): marks the install active today. */
export async function ping(env: Env, body: Record<string, unknown>): Promise<boolean> {
  const install = body.install;
  const platform = body.platform;
  if (typeof install !== "string" || !ID.test(install) || typeof platform !== "string" || !PLATFORMS.has(platform)) return false;
  const workouts = Number.isInteger(body.workouts) ? Math.min(Math.max(body.workouts as number, 0), 20) : 0;
  const version = str(body.version, 24);
  const d = today();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO installs (install, platform, first_day, last_day, app_version) VALUES (?1, ?2, ?3, ?3, ?4) " +
        "ON CONFLICT(install) DO UPDATE SET last_day = ?3, app_version = ?4",
    ).bind(install, platform, d, version),
    env.DB.prepare(
      "INSERT INTO install_days (install, day, workouts) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT(install, day) DO UPDATE SET workouts = MIN(workouts + ?3, 50)",
    ).bind(install, d, workouts),
  ]);
  return true;
}

export async function crash(env: Env, body: Record<string, unknown>): Promise<boolean> {
  const install = body.install;
  const platform = body.platform;
  if (typeof install !== "string" || !ID.test(install) || typeof platform !== "string" || !PLATFORMS.has(platform)) return false;
  const message = str(body.message, 500);
  const stack = str(body.stack, 8000);
  if (!message && !stack) return false;
  // At most 20 reports per install per day: a crash loop can't fill the database.
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM crashes WHERE install = ? AND at > ?").bind(install, Date.now() - DAY).first<{ n: number }>();
  if ((n?.n ?? 0) >= 20) return true;
  await env.DB.prepare(
    "INSERT INTO crashes (at, install, platform, app_version, os, device, kind, message, stack) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(Date.now(), install, platform, str(body.version, 24), str(body.os, 40), str(body.device, 60), str(body.kind, 40) || "crash", message, stack).run();
  return true;
}

/** "Forget me": the app's off switch deletes everything sent from this install. */
export async function forget(env: Env, install: string): Promise<void> {
  if (!ID.test(install)) return;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM installs WHERE install = ?").bind(install),
    env.DB.prepare("DELETE FROM install_days WHERE install = ?").bind(install),
    env.DB.prepare("DELETE FROM crashes WHERE install = ?").bind(install),
  ]);
}

export interface Stats {
  installs: { total: number; android: number; ios: number; last7: number };
  accounts: { total: number; last7: number };
  active: { today: number; last7: number; last30: number };
  workouts: { last7: number; last30: number };
  /** Installs grouped by the week they first opened the app; how many were still active in weeks 1, 2 and 4. */
  retention: { week: string; installs: number; w1: number | null; w2: number | null; w4: number | null }[];
  crashes: { message: string; platform: string; version: string; count: number; last: number }[];
}

export async function stats(env: Env): Promise<Stats> {
  const d = today();
  const one = async <T>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;
  const inst = await one<{ total: number; android: number; ios: number; last7: number }>(
    "SELECT COUNT(*) AS total, SUM(platform = 'android') AS android, SUM(platform = 'ios') AS ios, SUM(first_day > ?) AS last7 FROM installs", d - 7);
  const acc = await one<{ total: number; last7: number }>("SELECT COUNT(*) AS total, SUM(created_at > ?) AS last7 FROM users", Date.now() - 7 * DAY);
  const act = await one<{ t: number; w: number; m: number; w7: number; w30: number }>(
    "SELECT COUNT(DISTINCT CASE WHEN day = ?1 THEN install END) AS t, COUNT(DISTINCT CASE WHEN day > ?1 - 7 THEN install END) AS w, " +
      "COUNT(DISTINCT install) AS m, SUM(CASE WHEN day > ?1 - 7 THEN workouts ELSE 0 END) AS w7, SUM(workouts) AS w30 FROM install_days WHERE day > ?1 - 30", d);

  // Weekly cohorts (last 12 weeks). Week N = days 7N..7N+6 after the first day.
  const rows = (await env.DB.prepare(
    "SELECT (i.first_day / 7) AS cw, COUNT(DISTINCT i.install) AS n, " +
      "COUNT(DISTINCT CASE WHEN x.day - i.first_day BETWEEN 7 AND 13 THEN i.install END) AS w1, " +
      "COUNT(DISTINCT CASE WHEN x.day - i.first_day BETWEEN 14 AND 20 THEN i.install END) AS w2, " +
      "COUNT(DISTINCT CASE WHEN x.day - i.first_day BETWEEN 28 AND 34 THEN i.install END) AS w4 " +
      "FROM installs i LEFT JOIN install_days x ON x.install = i.install WHERE i.first_day > ? GROUP BY cw ORDER BY cw DESC",
  ).bind(d - 84).all<{ cw: number; n: number; w1: number; w2: number; w4: number }>()).results;
  const retention = rows.map((r) => {
    const start = r.cw * 7;
    // A week only counts once every install in the cohort has had the chance to reach it.
    const ready = (w: number) => d >= start + 6 + w * 7 + 6;
    return {
      week: new Date(start * DAY).toISOString().slice(0, 10),
      installs: r.n,
      w1: ready(1) ? r.w1 : null,
      w2: ready(2) ? r.w2 : null,
      w4: ready(4) ? r.w4 : null,
    };
  });

  const crashes = (await env.DB.prepare(
    "SELECT message, platform, app_version AS version, COUNT(*) AS count, MAX(at) AS last FROM crashes WHERE at > ? " +
      "GROUP BY message, platform, app_version ORDER BY count DESC LIMIT 25",
  ).bind(Date.now() - 14 * DAY).all<Stats["crashes"][number]>()).results;

  return {
    installs: { total: inst.total ?? 0, android: inst.android ?? 0, ios: inst.ios ?? 0, last7: inst.last7 ?? 0 },
    accounts: { total: acc.total ?? 0, last7: acc.last7 ?? 0 },
    active: { today: act.t ?? 0, last7: act.w ?? 0, last30: act.m ?? 0 },
    workouts: { last7: act.w7 ?? 0, last30: act.w30 ?? 0 },
    retention,
    crashes,
  };
}

export async function crashDetail(env: Env, message: string) {
  return (await env.DB.prepare(
    "SELECT at, platform, app_version AS version, os, device, kind, stack FROM crashes WHERE message = ? ORDER BY at DESC LIMIT 5",
  ).bind(message).all()).results;
}

/** Nightly: keep 120 days of usage and 60 days of crashes. */
export async function cleanupTelemetry(env: Env): Promise<void> {
  const d = today();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM install_days WHERE day < ?").bind(d - 120),
    env.DB.prepare("DELETE FROM installs WHERE last_day < ?").bind(d - 120),
    env.DB.prepare("DELETE FROM crashes WHERE at < ?").bind(Date.now() - 60 * DAY),
  ]);
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const pct = (a: number | null, n: number) => (a == null ? "–" : n ? `${a} (${Math.round((a / n) * 100)}%)` : "0");

/** A small private dashboard page (opened with the stats key). */
export interface OpenReport { id: number; reason: string; at: number; postId: string | null; username: string | null; caption: string | null; hidden: number | null; banned: number | null; openForUser: number }

/** The official account, tips and invite codes, for the admin page. */
export interface AdminExtra {
  official: { username: string; previous: string | null } | null;
  tips: { nextTip: number | null; nextText: string | null; nextAt: number | null; lastPosted: number | null };
  invites: { codes: Record<string, { free: number; total: number }>; waitingByKind: Record<string, number>; founders: number; joined: number; qualified: number; rewardsWaiting: number };
  notice?: string;
}

function extraHtml(x: AdminExtra, base: string): string {
  const form = (path: string, inner: string) => `<form method="post" action="${esc(base)}${path}">${inner}</form>`;
  const ny = (t: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }).format(new Date(t));
  const off = x.official
    ? `<p>Official account: <b>@${esc(x.official.username)}</b>${x.official.previous ? ` (was @${esc(x.official.previous)})` : ""}. ` +
      `It shows the checkmark, its posts and tips, and the official tools in the app.</p>` +
      form("/official", `<input type="hidden" name="action" value="remove"><button class="b" type="submit">Remove official</button>`)
    : `<p>No official account yet. Create a public profile in the app with any username, then enter it here. It becomes <b>@ironcue</b>.</p>` +
      form("/official", `<input type="hidden" name="action" value="make"><input name="username" placeholder="username" required pattern="[A-Za-z0-9_.]{3,20}"> <button class="b" type="submit">Make official</button>`);
  const t = x.tips;
  const tips = !x.official
    ? "<p>Tips start once there is a public official account.</p>"
    : `<p>Next tip: <b>#${t.nextTip ?? "–"}</b> ${t.nextText ? `"${esc(t.nextText)}"` : ""}<br>` +
      `${t.nextAt ? `Goes out ${esc(ny(t.nextAt))} (New York time).` : "Planned at the start of next week (random day, 9:00–19:00 New York time)."} ` +
      `${t.lastPosted ? `Last posted: #${t.lastPosted}.` : "None posted yet."}</p><p class="n">The official account can skip upcoming tips in the app.</p>`;
  const c = (key: string) => x.invites.codes[key] ?? { free: 0, total: 0 };
  // One pool per reward kind and store: each kind is its own offer (Apple: one code per person per offer).
  const pools: [string, string][] = [
    ["friend", "Friend: 2 weeks"], ["inviter1", "Inviter, 1st friend: 2 weeks"], ["inviter3", "Inviter, 3rd friend: 1 month"],
    ["inviter6", "Inviter, 6th friend: 3 months"], ["founder", "Founding member: 3 months"],
  ];
  const rows = pools.map(([kind, label]) => {
    const box = (platform: string, ph: string) => form("/codes",
      `<input type="hidden" name="platform" value="${platform}"><input type="hidden" name="kind" value="${kind}">` +
      `<textarea name="codes" rows="2" style="width:100%" placeholder="${esc(ph)}"></textarea><button class="b" type="submit">Add</button>`);
    return `<tr><td><b>${esc(label)}</b><br><span class="s">${x.invites.waitingByKind[kind] ?? 0} waiting</span></td>` +
      `<td>${c(`ios:${kind}`).free} of ${c(`ios:${kind}`).total} left${box("ios", "Apple offer codes")}</td>` +
      `<td>${c(`android:${kind}`).free} of ${c(`android:${kind}`).total} left${box("android", "Google Play promo codes")}</td></tr>`;
  }).join("");
  const inv = `<div class="g">` +
    `<div class="c"><div class="l">Founding members</div><div class="v">${x.invites.founders}</div><div class="s">of 100</div></div>` +
    `<div class="c"><div class="l">Friends joined</div><div class="v">${x.invites.joined}</div><div class="s">${x.invites.qualified} qualified</div></div>` +
    `<div class="c"><div class="l">Waiting for a code</div><div class="v">${x.invites.rewardsWaiting}</div><div class="s">they get one as soon as codes are added</div></div></div>` +
    `<p class="n">Codes, one per line, for the matching offer: Apple offer codes (App Store Connect) and Google Play promo codes.</p>` +
    `<table><tr><th>Reward</th><th>iPhone</th><th>Android</th></tr>${rows}</table>`;
  return `${x.notice ? `<p class="c">${esc(x.notice)}</p>` : ""}<h2>Official account</h2>${off}<h2>Weekly tips</h2>${tips}<h2>Invites and reward codes</h2>${inv}`;
}

export function statsPage(s: Stats, reports: OpenReport[] = [], base = "", extra?: AdminExtra): string {
  const btn = (r: OpenReport, action: string, label: string) =>
    `<form method="post" action="${esc(base)}/moderate" style="display:inline"><input type="hidden" name="action" value="${action}">` +
    `<input type="hidden" name="report" value="${r.id}"><button class="b" type="submit">${label}</button></form>`;
  const rep = reports.map((r) => `<tr><td>${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")}</td><td>@${esc(r.username ?? "?")}${r.banned ? " (banned)" : ""}<br><span class="s">${r.openForUser} open</span></td><td>${esc(r.reason)}</td><td class="m">${r.postId ? (r.caption ? esc(r.caption) : "(workout, no caption)") + (r.hidden ? " · hidden" : "") : "(profile)"}</td><td>${btn(r, "dismiss", "OK, keep")} ${r.postId ? btn(r, "delete", "Delete post") : ""} ${btn(r, "ban", "Ban user")}</td></tr>`).join("");
  const card = (label: string, value: unknown, sub = "") =>
    `<div class="c"><div class="l">${esc(label)}</div><div class="v">${esc(value)}</div><div class="s">${esc(sub)}</div></div>`;
  const ret = s.retention.map((r) => `<tr><td>${r.week}</td><td>${r.installs}</td><td>${pct(r.w1, r.installs)}</td><td>${pct(r.w2, r.installs)}</td><td>${pct(r.w4, r.installs)}</td></tr>`).join("");
  const cr = s.crashes.map((c) => `<tr><td>${c.count}</td><td>${esc(c.platform)} ${esc(c.version)}</td><td class="m">${esc(c.message)}</td><td>${new Date(c.last).toISOString().slice(0, 16).replace("T", " ")}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Ironcue numbers</title>
<style>body{font:15px system-ui,sans-serif;margin:0;background:#f5f6f8;color:#14161a}main{max-width:860px;margin:auto;padding:20px}h1{font-size:22px}h2{font-size:16px;margin-top:28px}
.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px}.c{background:#fff;border:1px solid #e3e6eb;border-radius:14px;padding:14px}.l{color:#667;font-size:12px;text-transform:uppercase;letter-spacing:.04em}.v{font-size:26px;font-weight:700;margin-top:4px}.s{color:#667;font-size:13px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e6eb;border-radius:14px;overflow:hidden}td,th{padding:8px 10px;border-bottom:1px solid #eef0f3;text-align:left;font-size:14px}th{color:#667;font-weight:600}.m{font-family:ui-monospace,monospace;font-size:12px;word-break:break-word}p.n{color:#667;font-size:13px}button.b,a.b{display:inline-block;margin:2px 0;padding:4px 8px;border:1px solid #c9d1dc;border-radius:8px;color:#14161a;text-decoration:none;font-size:13px}</style></head><body><main>
<h1>Ironcue numbers</h1>
<div class="g">${card("Installs", s.installs.total, `Android ${s.installs.android} · iPhone ${s.installs.ios} · +${s.installs.last7} this week`)}${card("Accounts", s.accounts.total, `+${s.accounts.last7} this week`)}${card("Active", s.active.last7, `this week · ${s.active.today} today · ${s.active.last30} in 30 days`)}${card("Workouts logged", s.workouts.last7, `this week · ${s.workouts.last30} in 30 days`)}</div>
<h2>Do people stay? (by the week they installed)</h2>
<table><tr><th>Week of</th><th>Installs</th><th>Week 1</th><th>Week 2</th><th>Week 4</th></tr>${ret || '<tr><td colspan="5">No installs yet.</td></tr>'}</table>
<p class="n">"Week 4" = opened the app 28–34 days after installing. "–" = too early to tell. 30% or more at week 4 is a good sign.</p>
${extra ? extraHtml(extra, base) : ""}
<h2>Reports to review (${reports.length})</h2>
<table><tr><th>When (UTC)</th><th>User</th><th>Reason</th><th>Post</th><th>Action</th></tr>${rep || '<tr><td colspan="5">Nothing to review.</td></tr>'}</table>
<p class="n">Apple asks that reports are acted on within 24 hours. A post is hidden automatically after 3 reports until you review it.</p>
<h2>Crashes (last 14 days)</h2>
<table><tr><th>Count</th><th>App</th><th>Message</th><th>Last (UTC)</th></tr>${cr || '<tr><td colspan="4">No crashes. 🎉</td></tr>'}</table>
</main></body></html>`;
}
