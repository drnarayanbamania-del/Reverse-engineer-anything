// Static site Worker for BAMANIA'S TECH.
//
// Serves the uploaded asset bundle (dist/) and answers two tiny first-party
// endpoints used to count the purchase funnel. No third-party script, no
// cookies, no identifiers: a beacon just increments a daily counter.
//
//   POST /api/track   {"event":"plan_tap"|"checkout_click","plan":"free"|"premium"|"pro"}
//   GET  /api/stats?key=<STATS_KEY>   aggregated counts as JSON
//
// The asset layer already rewrites /plans.html to the clean /plans URL, so this
// Worker must not add its own redirects (doing so loops 307 <-> 308).

const EVENTS = new Set(["plan_tap", "checkout_click"]);
const PLANS = new Set(["free", "premium", "pro"]);
// A legitimate beacon is ~40 bytes; anything near a KB is not our page.
const MAX_BODY = 1024;

// Create the counter table once per isolate, lazily.
let schemaReady;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS funnel (
         day   TEXT NOT NULL,
         event TEXT NOT NULL,
         plan  TEXT NOT NULL,
         hits  INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (day, event, plan)
       )`
    ).run().catch(err => {
      schemaReady = undefined; // let the next request retry
      throw err;
    });
  }
  return schemaReady;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function track(request, env) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }

  // Only our own page should be able to inflate the counters. Browsers always
  // send Origin on a cross-origin POST; a missing Origin (curl, our tests) is
  // allowed, a mismatched one is not.
  const origin = request.headers.get("origin");
  if (origin) {
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).host === new URL(request.url).host;
    } catch { /* unparseable Origin is not ours */ }
    if (!sameOrigin) return new Response("Forbidden", { status: 403 });
  }

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) {
    return new Response("Payload Too Large", { status: 413 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const event = typeof body?.event === "string" ? body.event : "";
  const plan = typeof body?.plan === "string" ? body.plan : "";
  if (!EVENTS.has(event) || !PLANS.has(plan)) return new Response("Bad Request", { status: 400 });
  // The page never offers checkout on the free plan, so that pair is noise.
  if (event === "checkout_click" && plan === "free") return new Response("Bad Request", { status: 400 });

  const day = new Date().toISOString().slice(0, 10);
  try {
    await ensureSchema(env);
    await env.DB.prepare(
      `INSERT INTO funnel (day, event, plan, hits) VALUES (?, ?, ?, 1)
         ON CONFLICT(day, event, plan) DO UPDATE SET hits = hits + 1`
    ).bind(day, event, plan).run();
  } catch (err) {
    // The beacon is fire-and-forget; log it for us and answer plainly.
    console.error("funnel write failed", err?.message ?? err);
    return new Response("Service Unavailable", { status: 503 });
  }

  return new Response(null, { status: 204 });
}

function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || !a) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function stats(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }

  const key = new URL(request.url).searchParams.get("key") ?? "";
  // With no STATS_KEY configured the endpoint simply does not exist.
  if (!sameSecret(key, env.STATS_KEY ?? "")) return new Response("Not Found", { status: 404 });

  let results;
  try {
    await ensureSchema(env);
    ({ results } = await env.DB.prepare(
      `SELECT day, event, plan, hits FROM funnel ORDER BY day DESC, event, plan`
    ).all());
  } catch (err) {
    console.error("funnel read failed", err?.message ?? err);
    return json({ error: "database unavailable" }, 503);
  }

  // Counts are kept per event *and* per plan: summing both events into one
  // per-plan number reads as "interest" but mixes taps with checkout attempts.
  const totals = {};
  const byPlan = {};
  for (const row of results) {
    totals[row.event] = (totals[row.event] ?? 0) + row.hits;
    const forPlan = (byPlan[row.plan] ??= {});
    forPlan[row.event] = (forPlan[row.event] ?? 0) + row.hits;
  }

  return json({ timezone: "UTC", totals, byPlan, rows: results });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/track") return track(request, env);
    if (pathname === "/api/stats") return stats(request, env);

    return env.ASSETS.fetch(request);
  },
};
