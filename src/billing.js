import { hmac, timingEq } from "./security.js";

const bad = (status, error) => ({ status, json: { error } });
const good = (json) => ({ status: 200, json });

export function publicPlans(cfg) {
  return cfg.packs.map((p) => ({ uses: p.uses, pence: p.pence, available: Boolean(p.link) }));
}

/** Free-uses status for a signed-in user. */
export async function freeStatus(ctx, userId) {
  const row = await ctx.db.first("SELECT MAX(claimed_at) AS t FROM free_claims WHERE user_id = ? AND claimed_at IS NOT NULL", [userId]);
  const last = row?.t || 0;
  const nextAt = last ? last + ctx.cfg.freeCooldownHours * 3600e3 : 0;
  return {
    uses: ctx.cfg.freeUses,
    available: Boolean(ctx.cfg.lootlabsUrl) && Date.now() >= nextAt,
    configured: Boolean(ctx.cfg.lootlabsUrl),
    nextAt: nextAt > Date.now() ? nextAt : null,
  };
}

/** Send the user to the Stripe Payment Link for a pack, tagged with their id so the webhook can credit them. */
export function checkout(cfg, user, body) {
  const pack = cfg.packs.find((p) => p.uses === Number(body.uses));
  if (!pack) return bad(400, "Unknown pack.");
  if (!pack.link) return bad(503, "Checkout is not set up yet.");
  let url;
  try { url = new URL(pack.link); } catch { return bad(503, "Checkout is not set up yet."); }
  if (url.protocol !== "https:") return bad(503, "Checkout is not set up yet.");
  url.searchParams.set("client_reference_id", user.id);
  url.searchParams.set("prefilled_email", user.email);
  return good({ url: url.toString() });
}

/** Checks Stripe's Stripe-Signature header (t=...,v1=...) against the raw body. Rejects anything older than 5 minutes. */
export async function verifyStripeSignature(raw, header, secret, now = Date.now()) {
  if (!secret || !header) return false;
  let t = 0;
  const v1 = [];
  for (const kv of String(header).split(",")) {
    const i = kv.indexOf("=");
    if (i < 0) continue;
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1).trim();
    if (k === "t") t = Number(v);
    else if (k === "v1") v1.push(v);
  }
  if (!t || Math.abs(now / 1000 - t) > 300) return false;
  const expected = await hmac(secret, `${t}.${raw}`);
  return v1.some((sig) => timingEq(sig, expected));
}

/** Which pack did this checkout buy? Payment Link id first, then the exact GBP amount. */
export function matchPack(cfg, session) {
  if (session.payment_link) {
    const byLink = cfg.packs.find((p) => p.plinkId && p.plinkId === session.payment_link);
    if (byLink) return byLink;
  }
  if (String(session.currency || "").toLowerCase() === "gbp") {
    const byPrice = cfg.packs.find((p) => p.pence === session.amount_subtotal || p.pence === session.amount_total);
    if (byPrice) return byPrice;
  }
  return null;
}

export async function handleStripeWebhook(ctx, raw, signature) {
  const { cfg, db } = ctx;
  if (!cfg.stripeWebhookSecret) return bad(503, "Webhook is not configured.");
  if (!(await verifyStripeSignature(raw, signature, cfg.stripeWebhookSecret))) return bad(400, "Bad signature.");

  let event;
  try { event = JSON.parse(raw); } catch { return bad(400, "Bad payload."); }
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) return good({ received: true });

  const s = event.data?.object || {};
  if (s.payment_status !== "paid" || !s.id) return good({ received: true });

  const seen = await db.first("SELECT status FROM payments WHERE session_id = ?", [s.id]);
  if (seen?.status === "credited") return good({ received: true, duplicate: true });

  const user = s.client_reference_id ? await db.first("SELECT id FROM users WHERE id = ?", [s.client_reference_id]) : null;
  const pack = matchPack(cfg, s);
  const status = !user ? "unmatched_user" : !pack ? "unmatched_pack" : "credited";
  const now = Date.now();
  const amount = s.amount_total ?? null;
  const currency = s.currency ?? null;

  if (status === "credited") {
    // One batch, so the payment record and the credit succeed or fail together.
    // The ledger check makes a repeated webhook a no-op even if it races the first one.
    await db.batch([
      ["INSERT INTO payments (session_id, user_id, uses, amount, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET status = excluded.status, user_id = excluded.user_id, uses = excluded.uses", [s.id, user.id, pack.uses, amount, currency, status, now]],
      ["UPDATE users SET uses = uses + ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ledger WHERE reason = 'purchase' AND ref = ?)", [pack.uses, user.id, s.id]],
      ["INSERT INTO ledger (user_id, delta, reason, ref, created_at) SELECT ?, ?, 'purchase', ?, ? WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE reason = 'purchase' AND ref = ?)", [user.id, pack.uses, s.id, now, s.id]],
    ]);
  } else {
    await db.run(
      "INSERT INTO payments (session_id, user_id, uses, amount, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET status = excluded.status, user_id = excluded.user_id, uses = excluded.uses",
      [s.id, user?.id ?? null, pack?.uses ?? 0, amount, currency, status, now],
    );
    console.error(`[stripe] session ${s.id} not credited: ${status}. Check the payments table.`);
  }
  // Return 200 once the signature is valid, so Stripe does not keep retrying a payment we have recorded.
  return good({ received: true });
}

/** Step 1 of free uses: record a pending claim and send the user to LootLabs. */
export async function freeStart(ctx, user) {
  const st = await freeStatus(ctx, user.id);
  if (!st.configured) return bad(503, "Free uses are not set up yet.");
  if (!st.available) return { status: 429, json: { error: "You already claimed free uses recently.", nextAt: st.nextAt } };
  await ctx.db.batch([
    ["DELETE FROM free_claims WHERE user_id = ? AND claimed_at IS NULL", [user.id]],
    ["INSERT INTO free_claims (user_id, started_at) VALUES (?, ?)", [user.id, Date.now()]],
  ]);
  return good({ url: ctx.cfg.lootlabsUrl });
}

/** Step 2: LootLabs sends the user back to /claim. Returns the page to send them to. */
export async function freeClaim(ctx, user) {
  const { cfg, db } = ctx;
  if (!user) return "/?free=login";
  const claim = await db.first("SELECT * FROM free_claims WHERE user_id = ? AND claimed_at IS NULL ORDER BY id DESC LIMIT 1", [user.id]);
  if (!claim) return "/?free=none";
  const now = Date.now();
  const age = now - claim.started_at;
  if (age > 2 * 3600e3) return "/?free=expired";
  if (age < cfg.freeMinSeconds * 1000) return "/?free=too-fast";
  if (!(await freeStatus(ctx, user.id)).available) return "/?free=cooldown";

  // Each step only runs if the one before it changed a row, so a double return cannot pay twice.
  const res = await db.batch([
    ["UPDATE free_claims SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL", [now, claim.id]],
    ["UPDATE users SET uses = uses + ? WHERE id = ? AND changes() > 0", [cfg.freeUses, user.id]],
    ["INSERT INTO ledger (user_id, delta, reason, ref, created_at) SELECT ?, ?, 'free_claim', ?, ? WHERE changes() > 0", [user.id, cfg.freeUses, String(claim.id), now]],
  ]);
  return res[0].meta.changes === 1 ? "/?free=ok" : "/?free=none";
}
