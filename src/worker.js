import { loadConfig, CHAINS } from "./config.js";
import { makeDb } from "./db.js";
import { createMailer } from "./mail.js";
import * as auth from "./auth.js";
import * as billing from "./billing.js";
import { runScan, validateAddress } from "./scan.js";
import { defaultProviders, ScanError } from "./providers.js";

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "style-src-attr 'unsafe-inline'",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
const bad = (status, error, extra = {}) => json(status, { error, ...extra });
const fromReply = (r) => json(r.status, r.json, r.headers || {});

function withSecurity(res, cfg) {
  const h = new Headers(res.headers);
  h.set("Content-Security-Policy", CSP);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "same-origin");
  h.set("X-Frame-Options", "DENY");
  if (cfg.isProd) h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 10_000) return { __err: 413 };
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : { __err: 400 };
  } catch {
    return { __err: 400 };
  }
}

async function scanRoute(ctx, user, body) {
  const chain = String(body.chain || "");
  const address = String(body.address || "").trim();
  if (!validateAddress(chain, address)) return bad(400, "That does not look like a valid address for this chain.");
  if (!(await ctx.db.hit(`scan:${user.id}`, 12, 60e3))) return bad(429, "Slow down a little.");

  const key = `${chain}:${chain === "sol" ? address : address.toLowerCase()}`;
  if (!(await ctx.db.spend(user.id, key))) return bad(402, "no_uses");

  try {
    const result = await runScan(ctx.cfg, chain, address, ctx.providers);
    await ctx.db.run("INSERT INTO scans (user_id, chain, address, rug_score, created_at) VALUES (?, ?, ?, ?, ?)", [user.id, chain, address, result.rug.score, Date.now()]);
    const u = await ctx.db.first("SELECT uses FROM users WHERE id = ?", [user.id]);
    return json(200, { result, uses: u.uses });
  } catch (e) {
    await ctx.db.credit(user.id, 1, "refund", key);
    const known = e instanceof ScanError;
    if (!known) console.error("[scan] unexpected error:", e);
    let msg = known ? e.message : "Could not complete the scan.";
    if (!/not charged/i.test(msg)) msg += " You were not charged.";
    const u = await ctx.db.first("SELECT uses FROM users WHERE id = ?", [user.id]);
    return json(known ? e.status : 502, { error: msg, uses: u.uses });
  }
}

async function api(request, ctx) {
  const { cfg } = ctx;
  const p = new URL(request.url).pathname;

  if (request.method === "GET" && p === "/api/config") {
    return json(200, {
      chains: Object.values(CHAINS).map((c) => ({ id: c.id, name: c.name })),
      packs: billing.publicPlans(cfg),
      freeUses: cfg.freeUses,
    });
  }

  const user = await auth.currentUser(ctx, request);
  if (request.method === "GET" && p === "/api/me") {
    return json(200, { user: auth.publicUser(user), free: user ? await billing.freeStatus(ctx, user.id) : null });
  }
  if (request.method !== "POST") return bad(404, "Not found.");

  // Browsers send Origin on cross-site POSTs. Refuse any that is not this site.
  const origin = request.headers.get("origin");
  const sameSite = origin ? origin === cfg.origin : request.headers.get("sec-fetch-site") !== "cross-site";
  if (!sameSite) return bad(403, "Blocked.");
  if (!String(request.headers.get("content-type") || "").startsWith("application/json")) return bad(415, "Send JSON.");

  const body = await readJson(request);
  if (body.__err) return bad(body.__err === 413 ? 413 : 400, body.__err === 413 ? "Request too large." : "Bad request.");

  const signedIn = () => bad(401, "Sign in first.");
  switch (p) {
    case "/api/auth/start": return fromReply(await auth.start(ctx, body));
    case "/api/auth/verify": return fromReply(await auth.verify(ctx, body));
    case "/api/auth/register": return fromReply(await auth.register(ctx, body));
    case "/api/auth/reset": return fromReply(await auth.resetPassword(ctx, body));
    case "/api/auth/login": return fromReply(await auth.login(ctx, body));
    case "/api/auth/logout": return fromReply(await auth.logout(ctx, request));
    case "/api/scan": return user ? scanRoute(ctx, user, body) : signedIn();
    case "/api/checkout": return user ? fromReply(billing.checkout(cfg, user, body)) : signedIn();
    case "/api/free/start": return user ? fromReply(await billing.freeStart(ctx, user)) : signedIn();
  }
  return bad(404, "Not found.");
}

async function route(request, ctx) {
  const p = new URL(request.url).pathname;
  if (request.method === "GET" && p === "/healthz") return json(200, { ok: true });

  if (request.method === "GET" && p === "/claim") {
    const user = await auth.currentUser(ctx, request);
    const to = await billing.freeClaim(ctx, user);
    return new Response(null, { status: 302, headers: { Location: new URL(to, ctx.cfg.origin).toString(), "Cache-Control": "no-store" } });
  }
  if (request.method === "POST" && p === "/webhooks/stripe") {
    // Read the raw text: the signature is computed over the exact bytes Stripe sent.
    const raw = await request.text();
    return fromReply(await billing.handleStripeWebhook(ctx, raw, request.headers.get("stripe-signature")));
  }
  if (p.startsWith("/api/")) return api(request, ctx);
  return bad(404, "Not found.");
}

export default {
  async fetch(request, env) {
    const p = new URL(request.url).pathname;
    const cfg = loadConfig(env);
    const ctx = {
      cfg,
      db: makeDb(env.DB),
      mailer: env.MAILER || createMailer(cfg),
      providers: env.PROVIDERS || defaultProviders,
      ip: request.headers.get("cf-connecting-ip") || "unknown",
    };
    try {
      const isApp = p.startsWith("/api/") || p === "/claim" || p === "/webhooks/stripe" || p === "/healthz";
      if (!isApp) return withSecurity(await env.ASSETS.fetch(request), cfg);
      return withSecurity(await route(request, ctx), cfg);
    } catch (e) {
      console.error("[worker]", e);
      return withSecurity(bad(500, "Something went wrong."), cfg);
    }
  },
};
