/**
 * Turns normalised facts into scores. Pure functions: no network, no clock unless passed in.
 * A check with no data is "na" and adds nothing, and it lowers the confidence label instead.
 */
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const has = (v) => v !== null && v !== undefined && !Number.isNaN(v);
const pct1 = (n) => `${Math.round(n * 10) / 10}%`;
const fmt = (n) => Number(n).toLocaleString("en-US");

export const rugBand = (s) => (s < 30 ? { tone: "good", label: "Low risk" } : s < 60 ? { tone: "warn", label: "Medium risk" } : { tone: "bad", label: "High risk" });
export const momBand = (s) => (s < 35 ? { tone: "plain", label: "Cold" } : s < 65 ? { tone: "warn", label: "Warm" } : { tone: "good", label: "Hot" });

function row(label, status, pts, detail, reason = "", fixedNA = false) {
  return { label, status, pts, detail, reason, fixedNA };
}
const na = (label, fixed = false) => row(label, "na", 0, "N/A", "", fixed);

/** Three-level check: ok / warn / fail from a value and two cut-offs (higher is worse). */
function level(label, value, [warnAt, failAt], [warnPts, failPts], detail, reason) {
  if (!has(value)) return na(label);
  if (value >= failAt) return row(label, "fail", failPts, detail, reason);
  if (value >= warnAt) return row(label, "warn", warnPts, detail, reason);
  return row(label, "pass", 0, detail);
}

function ageRow(createdAt, now) {
  if (!has(createdAt)) return na("Token age");
  const hrs = Math.max(0, Math.round((now - createdAt) / 3_600_000));
  const detail = hrs < 48 ? `${hrs} hours` : `${Math.round(hrs / 24)} days`;
  if (hrs < 6) return row("Token age", "fail", 12, detail, `Token is only ${hrs} hours old`);
  if (hrs < 48) return row("Token age", "warn", 8, detail, `Token is only ${hrs} hours old`);
  if (hrs < 168) return row("Token age", "warn", 3, detail, "Token is under a week old");
  return row("Token age", "pass", 0, detail);
}

function liquidityRow(liq) {
  if (!liq) return na("Liquidity locked or burned");
  const detail = liq.note || `${pct1(liq.pct)} locked`;
  if (liq.pct >= 80) return row("Liquidity locked or burned", "pass", 0, detail);
  if (liq.pct >= 20) return row("Liquidity locked or burned", "warn", 10, detail, `Only ${pct1(liq.pct)} of liquidity is locked`);
  return row("Liquidity locked or burned", "fail", 20, detail, "Liquidity can be pulled");
}

function devRow(devPct, soldOut) {
  if (!has(devPct)) return na("Dev wallet");
  if (devPct < 0.05 && soldOut) return row("Dev wallet", "warn", 2, "Dev holds 0%", "Dev wallet has sold out");
  if (devPct < 5) return row("Dev wallet", "pass", 0, `Dev holds ${pct1(devPct)}`);
  if (devPct <= 10) return row("Dev wallet", "warn", 5, `Dev holds ${pct1(devPct)}`, `Dev holds ${pct1(devPct)}`);
  return row("Dev wallet", "fail", 12, `Dev holds ${pct1(devPct)}`, `Dev still holds ${pct1(devPct)} and can dump`);
}

/* ---------------- rug risk ---------------- */

export function rugRows(f, now) {
  const s = f.safety;
  const rows = [];
  if (f.family === "sol") {
    rows.push(has(s.mintRevoked) ? row("Mint authority revoked", s.mintRevoked ? "pass" : "fail", s.mintRevoked ? 0 : 25, s.mintRevoked ? "Yes" : "No", "Supply can still be minted") : na("Mint authority revoked"));
    rows.push(has(s.freezeRevoked) ? row("Freeze authority revoked", s.freezeRevoked ? "pass" : "fail", s.freezeRevoked ? 0 : 15, s.freezeRevoked ? "Yes" : "No", "Wallets can be frozen") : na("Freeze authority revoked"));
  } else {
    rows.push(has(s.ownerRenounced) ? row("Ownership renounced", s.ownerRenounced ? "pass" : "fail", s.ownerRenounced ? 0 : 20, s.ownerRenounced ? "Yes" : "No", "Owner can still change the contract") : na("Ownership renounced"));
    rows.push(has(s.noBlacklistPause) ? row("Blacklist / pause disabled", s.noBlacklistPause ? "pass" : "fail", s.noBlacklistPause ? 0 : 15, s.noBlacklistPause ? "Yes" : "No", "Wallets can be blocked or trading paused") : na("Blacklist / pause disabled"));
    if (has(s.mintable)) {
      rows.push(!s.mintable ? row("Mint function", "pass", 0, "None") : row("Mint function", s.ownerRenounced ? "warn" : "fail", s.ownerRenounced ? 6 : 15, "Present", "Contract can mint more tokens"));
    } else rows.push(na("Mint function"));
  }
  rows.push(liquidityRow(s.liq));
  rows.push(level("Top-10 holder concentration", s.top10Pct, [25, 40.0001], [8, 18], has(s.top10Pct) ? pct1(s.top10Pct) : "", `Top 10 wallets hold ${has(s.top10Pct) ? pct1(s.top10Pct) : ""}`));
  if (f.family === "sol") {
    rows.push(s.insider ? level("Insider / sniper share", s.insider.pct, [3, 10.0001], [6, 15], `${s.insider.wallets} wallets · ${pct1(s.insider.pct)} of supply`, `Insiders and snipers hold ${pct1(s.insider.pct)}`) : na("Insider / sniper share"));
    rows.push(s.clusters && has(s.clusters.pct) ? level("Wallet clusters (bubble map)", s.clusters.pct, [5, 15.0001], [5, 10], `${s.clusters.n} clusters · ${pct1(s.clusters.pct)} of supply`, `Linked wallet clusters hold ${pct1(s.clusters.pct)}`)
      : s.clusters ? row("Wallet clusters (bubble map)", s.clusters.n > 0 ? "warn" : "pass", s.clusters.n > 0 ? 3 : 0, `${s.clusters.n} clusters`, s.clusters.n > 0 ? "Linked wallet clusters found" : "") : na("Wallet clusters (bubble map)"));
    rows.push(s.funder && has(s.funder.pct) ? level("Common-funder check", s.funder.pct, [5, 15.0001], [5, 10], `${s.funder.n} funding networks`, "Holders funded from the same source")
      : s.funder ? row("Common-funder check", s.funder.n > 0 ? "warn" : "pass", s.funder.n > 0 ? 3 : 0, `${s.funder.n} funding networks`, s.funder.n > 0 ? "Holders funded from the same source" : "") : na("Common-funder check"));
    rows.push(na("Bundler check", true));
  } else {
    rows.push(na("Insider / sniper share", true));
    rows.push(na("Bundler check", true));
  }
  rows.push(devRow(s.devPct, s.devSold));
  if (f.family === "sol") {
    rows.push(has(s.sellOk) ? (s.sellOk ? row("Sells possible", "pass", 0, s.sellDetail) : row("Sells possible", "fail", 30, s.sellDetail, "Buys but no sells, possible honeypot")) : na("Sells possible"));
  } else {
    rows.push(has(s.sellOk) ? (s.sellOk ? row("Honeypot / sell test", "pass", 0, s.sellDetail) : row("Honeypot / sell test", "fail", 40, s.sellDetail, "Selling is blocked (honeypot)")) : na("Honeypot / sell test"));
    const buy = s.buyTax, sell = s.sellTax;
    if (has(buy) || has(sell)) {
      const worst = Math.max(buy || 0, sell || 0);
      const detail = `Buy ${pct1((buy || 0) * 100)} · Sell ${pct1((sell || 0) * 100)}`;
      rows.push(worst >= 0.3 ? row("Buy / sell tax", "fail", 25, detail, "Very high trading tax") : worst >= 0.1 ? row("Buy / sell tax", "warn", 10, detail, "High trading tax") : row("Buy / sell tax", "pass", 0, detail));
    } else rows.push(na("Buy / sell tax"));
    rows.push(has(s.verified) ? (s.verified ? row("Contract verified", "pass", 0, "Source public") : row("Contract verified", "warn", 10, "Not verified", "Contract source is not public")) : na("Contract verified"));
    if (s.proxy) rows.push(row("Upgradeable proxy", "warn", 5, "Yes", "Contract can be upgraded"));
  }
  if (s.rugged === true) rows.push(row("Security flag", "fail", 40, "Flagged as rugged", "Flagged as rugged by a security scan"));
  rows.push(ageRow(f.token.createdAt, now));
  rows.push(na("Fresh wallets in top 10", true));
  rows.push(na("First candle", true));
  return rows;
}

export function scoreRug(f, now = Date.now()) {
  const rows = rugRows(f, now);
  const score = clamp(Math.round(rows.reduce((a, r) => a + r.pts, 0)), 0, 100);
  const checkable = rows.filter((r) => !r.fixedNA);
  const ratio = checkable.filter((r) => r.status !== "na").length / checkable.length;
  const reasons = rows.filter((r) => r.pts > 0 && r.reason).sort((a, b) => b.pts - a.pts).slice(0, 3).map((r) => r.reason);
  if (!reasons.length) reasons.push("No major red flags found");
  if (ratio < 0.75 && reasons.length < 3) reasons.push("Some checks could not run for this token");
  return { score, band: rugBand(score), confidence: ratio >= 0.8 ? "High" : ratio >= 0.55 ? "Medium" : "Low", reasons, rows: rows.map(publicRow) };
}

/* ---------------- momentum ---------------- */

export function usTradingHours(now) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric", hour12: false }).formatToParts(new Date(now));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const mins = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  return !["Sat", "Sun"].includes(get("weekday")) && mins >= 9 * 60 + 30 && mins < 16 * 60;
}

export function scoreMomentum(f, now = Date.now()) {
  const m = f.market;
  if (!m) return null;
  const rows = [];
  let earned = 0, max = 0;
  const add = (label, status, got, outOf, detail) => {
    rows.push(row(label, status, 0, detail));
    if (status !== "na") { earned += got; max += outOf; }
  };
  const reasons = [];

  if (has(m.buys1h) && has(m.sells1h) && m.buys1h + m.sells1h > 0) {
    const ratio = m.buys1h / (m.buys1h + m.sells1h);
    add("Buy / sell ratio (1h)", ratio >= 0.55 ? "pass" : ratio >= 0.45 ? "warn" : "fail", clamp((ratio - 0.4) / 0.25, 0, 1) * 22, 22, `${fmt(m.buys1h)} buys / ${fmt(m.sells1h)} sells`);
    if (ratio >= 0.5) reasons.push(`${fmt(m.buys1h)} buys in the last hour`);
    if (ratio < 0.45) reasons.push("More sells than buys in the last hour");
  } else add("Buy / sell ratio (1h)", "na", 0, 22, "N/A");

  if (has(m.vol1h) && m.mc > 0) {
    const v = (m.vol1h / m.mc) * 100;
    add("Volume vs market cap (1h)", v >= 50 ? "pass" : v >= 20 ? "warn" : "fail", clamp(v / 60, 0, 1) * 15, 15, `${Math.round(v)}%`);
    if (v >= 50) reasons.push("Healthy volume relative to market cap");
    if (v < 20) reasons.push("Thin volume relative to market cap");
  } else add("Volume vs market cap (1h)", "na", 0, 15, "N/A");

  const trades = (m.buys1h || 0) + (m.sells1h || 0);
  if (has(m.vol1h) && trades > 0) {
    const avg = m.vol1h / trades;
    const small = avg <= 100;
    add("Average trade size", small ? "pass" : avg <= 500 ? "warn" : "fail", small ? 10 : avg <= 500 ? 6 : 2, 10, `$${fmt(Math.round(avg))}`);
    if (small) reasons.push("Lots of small, retail-sized trades");
    if (avg > 500) reasons.push("Large average trades suggest whales, not retail");
  } else add("Average trade size", "na", 0, 10, "N/A");

  if (has(m.chg1h)) {
    const h = m.chg1h;
    const [st, p] = h > 100 ? ["warn", 3] : h >= 5 ? ["pass", 15] : h >= -25 ? ["warn", 8] : ["fail", 2];
    add("Dip behavior", st, p, 15, `5m ${has(m.chg5m) ? m.chg5m : "–"}% · 1h ${h}%`);
    if (h < -25) reasons.push(`Price is down ${Math.abs(h)}% in the last hour`);
    if (h > 100) reasons.push(`Price is already up ${h}% in the last hour`);
  } else add("Dip behavior", "na", 0, 15, "N/A");

  add("Twitter / X", m.twitter ? "pass" : "warn", m.twitter ? 8 : 0, 8, m.twitter ? "Linked" : "None");
  add("Website", m.website ? "pass" : "warn", m.website ? 6 : 0, 6, m.website ? "Linked" : "None");
  add("Telegram", m.telegram ? "pass" : "warn", m.telegram ? 6 : 0, 6, m.telegram ? "Linked" : "None");
  if (!m.twitter && !m.website && !m.telegram) reasons.push("No social links or website");

  if (has(m.liquidityUsd) && m.mc > 0) {
    const d = (m.liquidityUsd / m.mc) * 100;
    add("Liquidity depth", d >= 10 ? "pass" : d >= 4 ? "warn" : "fail", clamp(d / 10, 0, 1) * 10, 10, `${pct1(d)} of market cap`);
    if (d < 4) reasons.push("Liquidity is thin compared with market cap");
  } else add("Liquidity depth", "na", 0, 10, "N/A");

  const us = usTradingHours(now);
  add("Time of day", us ? "pass" : "warn", us ? 8 : 4, 8, us ? "US trading hours" : "Off-hours");

  rows.push(na("Smart-money wallets", true), na("Past-coin comparison", true));

  const score = max ? Math.round((earned / max) * 100) : 0;
  const checkable = rows.filter((r) => !r.fixedNA);
  const ratio = checkable.filter((r) => r.status !== "na").length / checkable.length;
  return { score, band: momBand(score), confidence: ratio >= 0.8 ? "High" : ratio >= 0.55 ? "Medium" : "Low", reasons: reasons.slice(0, 3), rows: rows.map(publicRow) };
}

const publicRow = ({ label, status, detail }) => ({ label, status, detail });

/* ---------------- bubble map ---------------- */

export function bubbleTypes(holders, insiderAddrs = new Set()) {
  return holders.slice(0, 20).filter((h) => has(h.pct) && h.pct > 0).map((h) => ({
    pct: Math.round(h.pct * 100) / 100,
    type: h.program ? "lp" : insiderAddrs.has(h.address) || insiderAddrs.has(h.owner) ? "insider" : h.pct >= 3 ? "whale" : "holder",
  }));
}

export function buildResult(f, now = Date.now()) {
  return {
    chain: f.chain,
    address: f.address,
    token: { name: f.token.name, symbol: f.token.symbol, mc: f.token.mc, priceUsd: f.token.priceUsd },
    rug: scoreRug(f, now),
    mom: scoreMomentum(f, now),
    holders: f.holders,
    asOf: now,
  };
}
