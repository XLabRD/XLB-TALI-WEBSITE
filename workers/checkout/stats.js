// Private traffic counters (DEC-29).
//
// The public site is static and carries no third-party analytics, so this
// worker is the only vantage point on traffic — and the site already calls it
// on every page load (/inventory, for the wave line) and on every Buy-now
// press (/create-checkout-session, to mint the session). Counting inside those
// two routes therefore costs no extra request and no beacon script.
//
// What the numbers mean, precisely — the /stats page repeats this, because a
// count nobody can define is a count nobody should act on:
//   views  — page loads that ran JS and reached /inventory. Crawlers that
//            don't execute scripts never register, which is free bot
//            filtering; the route's 30s browser cache folds a reload burst
//            into one. So this is "engaged loads", a floor on real traffic.
//   clicks — Buy-now presses. Hero, nav pill and plan card all open the same
//            modal, which mints a session; a press the cap refuses still
//            counts, because the intent was real.
// Orders are NOT counted here. They come from Notion, so the funnel's last
// stage is the same claimed count the cap check already trusts.
//
// Coupling worth knowing: both calls live inside Pricing.astro's checkout
// block, which only runs when settings.checkoutEndpoint AND
// settings.stripePublishableKey are set. Unset either and the site keeps
// working while counting silently stops.
//
// ---------------------------------------------------------------------------
// Where events go
//
// Each event is one Workers Analytics Engine data point. Not KV, which this
// used to be: KV has no atomic increment (ten simultaneous hits once recorded
// TWO), so every event had to be its own key — one KV write per page view,
// and the free plan allows 1,000 writes a day across the whole namespace.
// Together with the old KV inventory cache that tripped Cloudflare's usage
// warning. Analytics Engine is built for exactly this: writes are
// fire-and-forget, need no await, can't race, and the free plan takes 100k a
// day. It keeps ~3 months, which covers the page's 90-day maximum.
//
// The day is stamped at write time in the shop's timezone (blob2), so
// grouping by day is a plain GROUP BY rather than timezone maths in SQL.
// Counts use SUM(_sample_interval): if Analytics Engine ever samples a burst,
// that sum still estimates the true count.
//
// Reading goes through the SQL API, which needs CF_ACCOUNT_ID (a var) and
// CF_API_TOKEN (a secret with Account Analytics: Read). The daily cron still
// folds closed days into KV month maps + lifetime totals — a few writes a
// day — so history outlives Analytics Engine's retention and a /stats view
// only queries the last few unfolded days.
//
// Storage shape:
//   Analytics Engine dataset (default tali_stats): blob1 metric, blob2 day
//   KV stats:<metric>:<YYYY-MM>   rolled-up { date: count }, TTL 400 days
//   KV stats:t:<metric>           { n, since, last } lifetime, rolled daily
//   KV stats:e:<metric>:<date>:…  LEGACY per-event keys, see LEGACY_UNTIL
// ---------------------------------------------------------------------------

const TZ = 'America/Mexico_City';
const MONTH_TTL = 400 * 86400;
const MAX_DAYS = 90;
const DEFAULT_DAYS = 14;
// How many closed days the cron re-folds each run. Re-counting is idempotent,
// so this is pure slack: the counts survive two consecutive failed crons.
const ROLLUP_DAYS = 3;
// Before the switch to Analytics Engine, events were KV keys with an 8-day
// TTL. Days up to this date may still hold some, so they are counted too and
// added (no overlap: nothing writes them any more). After it, all have
// expired — delete this constant and countLegacy() then.
const LEGACY_UNTIL = '2026-12-04';
const LIST_PAGES = 10;

const METRICS = { v: 'views', c: 'clicks' };

const monthKey = (metric, month) => `stats:${metric}:${month}`;
const totalKey = (metric) => `stats:t:${metric}`;

/** Today where the shop is, as YYYY-MM-DD — en-CA formats exactly that way. */
export function today(at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(at);
}

/** The n dates ending on `end`, oldest first. */
function lastDays(end, n) {
  const [y, m, d] = end.split('-').map(Number);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    // Noon UTC keeps the day arithmetic clear of DST edges.
    const t = new Date(Date.UTC(y, m - 1, d, 12) - i * 86400000);
    out.push(t.toISOString().slice(0, 10));
  }
  return out;
}

const read = async (env, key) => JSON.parse((await env.ORDERS.get(key)) || '{}');

/** Legacy KV event count for one day — see LEGACY_UNTIL. */
async function countLegacy(env, metric, day) {
  if (day > LEGACY_UNTIL || !env.ORDERS) return { n: 0, capped: false };
  const prefix = `stats:e:${metric}:${day}:`;
  let cursor;
  let n = 0;
  for (let page = 0; page < LIST_PAGES; page++) {
    const res = await env.ORDERS.list({ prefix, cursor, limit: 1000 });
    n += res.keys.length;
    if (res.list_complete) return { n, capped: false };
    cursor = res.cursor;
  }
  return { n, capped: true };
}

/**
 * Exact-as-possible counts for `days` (YYYY-MM-DD, any order), every metric:
 * one SQL query, plus the legacy KV lists while those keys can still exist.
 * Returns { counts: { code: { day: n } }, capped }. Throws when the SQL API
 * isn't configured or fails — callers must not mistake "couldn't read" for
 * "zero", or the rollup would write zeros over real days.
 */
async function countDays(env, days) {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
    throw new Error('stats: CF_ACCOUNT_ID / CF_API_TOKEN not set');
  }
  const sorted = [...days].sort();
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  // Values are interpolated, so accept only what we generated ourselves.
  if (![first, last].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
    throw new Error('stats: bad day');
  }
  const dataset = (env.STATS_DATASET || 'tali_stats').replace(/[^a-z0-9_]/gi, '');
  // Pad the timestamp window by a day either side of the local dates; blob2
  // does the exact filtering, the timestamp just keeps the scan small.
  const span = Math.round((Date.parse(last) - Date.parse(first)) / 86400000) + 2;
  const sql = `SELECT blob1 AS metric, blob2 AS day, SUM(_sample_interval) AS n
    FROM ${dataset}
    WHERE timestamp > NOW() - INTERVAL '${span + 1}' DAY
      AND blob2 >= '${first}' AND blob2 <= '${last}'
    GROUP BY metric, day`;

  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`,
    { method: 'POST', headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` }, body: sql }
  );
  if (!res.ok) {
    throw new Error(`stats: analytics query ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const { data = [] } = await res.json();

  const counts = {};
  for (const code of Object.keys(METRICS)) {
    counts[code] = Object.fromEntries(days.map((d) => [d, 0]));
  }
  for (const row of data) {
    if (counts[row.metric] && row.day in counts[row.metric]) {
      counts[row.metric][row.day] = Math.round(Number(row.n) || 0);
    }
  }

  let capped = false;
  await Promise.all(
    Object.keys(METRICS).flatMap((code) =>
      days.map(async (day) => {
        const legacy = await countLegacy(env, code, day);
        counts[code][day] += legacy.n;
        capped = capped || legacy.capped;
      })
    )
  );
  return { counts, capped };
}

/**
 * Count one event. Synchronous and fire-and-forget — writeDataPoint doesn't
 * return a promise, so it never delays the response it rides along with, and
 * it never fails it either: a counter is not worth losing a checkout over.
 */
export function record(env, ctx, metric) {
  if (!env.STATS || !METRICS[metric]) return;
  try {
    env.STATS.writeDataPoint({ blobs: [metric, today()], indexes: [metric] });
  } catch (err) {
    console.error(`stats: counting ${metric} failed:`, err.message);
  }
}

/**
 * Only count what the site itself asked for. A stray curl or an uptime probe
 * against /inventory shouldn't move the numbers — browsers send Origin on
 * these cross-origin calls, so the allowlist doubles as the filter.
 * (Same list corsHeaders() reads; if the worker ever moves to the site's own
 * origin, Origin goes away on same-origin GETs and counting stops silently.)
 */
export function fromSite(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://tali.my')
    .split(',')
    .map((o) => o.trim());
  return allowed.includes(request.headers.get('Origin') || '');
}

/**
 * Fold closed days into their month map and advance the lifetime totals.
 * Runs on the daily cron — a single writer, so read-modify-write is safe
 * here. Idempotent: day counts are assigned, not added, and the lifetime key
 * remembers the last day it consumed. If the counts can't be read, it throws
 * before writing anything.
 */
export async function rollup(env) {
  if (!env.ORDERS) return { rolled: 0 };
  const end = today();
  // Every day in the window except today, which is still accumulating.
  const closed = lastDays(end, ROLLUP_DAYS + 1).slice(0, -1);
  const { counts } = await countDays(env, closed);
  let rolled = 0;

  for (const code of Object.keys(METRICS)) {
    const months = new Map();
    for (const day of closed) {
      const month = day.slice(0, 7);
      if (!months.has(month)) months.set(month, await read(env, monthKey(code, month)));
      // Assigned, never added — re-running the cron must not double a day.
      // A day with no events is recorded as 0 so it reads as measured.
      months.get(month)[day] = counts[code][day];
      rolled++;
    }
    for (const [month, map] of months) {
      await env.ORDERS.put(monthKey(code, month), JSON.stringify(map), {
        expirationTtl: MONTH_TTL,
      });
    }

    const key = totalKey(code);
    const total = await read(env, key);
    let changed = false;
    for (const day of closed) {
      if (total.last && day <= total.last) continue;
      const n = Number(months.get(day.slice(0, 7))?.[day]) || 0;
      total.n = (Number(total.n) || 0) + n;
      // Advances even on a zero day, so it is never consumed twice.
      total.last = day;
      if (n && !total.since) total.since = day;
      changed = true;
    }
    if (changed) await env.ORDERS.put(key, JSON.stringify(total));
  }
  return { rolled };
}

/** Daily rows for the last `days` (capped), plus lifetime totals. */
export async function readStats(env, days) {
  const n = Math.min(Math.max(Math.trunc(Number(days)) || DEFAULT_DAYS, 1), MAX_DAYS);
  const end = today();
  const dates = lastDays(end, n);
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))];
  // Oldest day the cron would still be folding; anything before this is
  // settled, so a gap there means the cron was down and reads as zero.
  const rollupFloor = lastDays(end, ROLLUP_DAYS + 1)[0];
  const codes = Object.keys(METRICS);

  const stored = await Promise.all(
    codes.map(async (code) => {
      const [parts, total] = await Promise.all([
        Promise.all(months.map((m) => read(env, monthKey(code, m)))),
        read(env, totalKey(code)),
      ]);
      return { code, map: Object.assign({}, ...parts), total };
    })
  );

  // Today is always counted live; so is any recent day the cron hasn't
  // folded yet (for either metric). One query covers them all.
  const live = dates.filter(
    (d) => d === end || (d >= rollupFloor && stored.some(({ map }) => map[d] === undefined))
  );
  const { counts, capped } = await countDays(env, live);

  const perMetric = stored.map(({ code, map, total }) => {
    let pending = 0;
    for (const day of live) {
      map[day] = counts[code][day];
      // Days the lifetime key hasn't consumed yet, so the headline figure
      // includes today instead of lagging a day behind.
      if (!total.last || day > total.last) pending += counts[code][day];
    }
    return { code, map, lifetime: (Number(total.n) || 0) + pending, total };
  });

  const out = { days: [], total: {}, since: null, capped };
  out.days = dates.map((date) => {
    const row = { date };
    perMetric.forEach(({ code, map }) => {
      row[METRICS[code]] = Number(map[date]) || 0;
    });
    return row;
  });
  perMetric.forEach(({ code, lifetime, total }) => {
    out.total[METRICS[code]] = lifetime;
    // The earliest stamp across metrics; before the first rollup there is no
    // stamp yet, so fall back to the oldest day in view that saw anything.
    const seen =
      total.since || out.days.find((r) => r[METRICS[code]] > 0)?.date || null;
    if (seen && (!out.since || seen < out.since)) out.since = seen;
  });
  return out;
}
