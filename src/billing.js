const bad = (status, error) => ({ status, json: { error } });
const good = (json) => ({ status: 200, json });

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
