import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreRug, scoreMomentum, usTradingHours, bubbleTypes } from "../src/scoring.js";
import { normalizePair, parseRugcheck } from "../src/providers.js";
import { runScan, validateAddress } from "../src/scan.js";
import { loadConfig } from "../src/config.js";

const NOW = Date.UTC(2026, 10, 30, 15, 0); // Monday 10:00 in New York
const hoursAgo = (h) => NOW - h * 3_600_000;

const solSafe = () => ({
  family: "sol", chain: "sol", address: "x",
  token: { name: "Safe", symbol: "SAFE", mc: 400000, createdAt: hoursAgo(31) },
  safety: { mintRevoked: true, freezeRevoked: true, liq: { pct: 100 }, top10Pct: 17, insider: { wallets: 0, pct: 0 }, clusters: { n: 22, pct: 0.5 }, funder: { n: 3, pct: 1.2 }, devPct: 0, devSold: true, sellOk: true, sellDetail: "400 sells in 1h", rugged: false },
  market: { mc: 400000, liquidityUsd: 60000, buys1h: 5245, sells1h: 4389, vol1h: 380000, chg5m: 2.41, chg1h: 108, twitter: true, telegram: false, website: false },
  holders: [],
});

test("a clean Solana token scores low risk with high confidence", () => {
  const r = scoreRug(solSafe(), NOW);
  assert.equal(r.score, 10); // dev sold out (2) + under 48h old (8)
  assert.equal(r.band.label, "Low risk");
  assert.equal(r.confidence, "High");
  assert.deepEqual(r.reasons, ["Token is only 31 hours old", "Dev wallet has sold out"]);
});

test("open authorities, no lock and a honeypot pattern push the score to the cap", () => {
  const f = solSafe();
  Object.assign(f.safety, { mintRevoked: false, freezeRevoked: false, liq: { pct: 0 }, top10Pct: 58, insider: { wallets: 9, pct: 22 }, devPct: 14, sellOk: false, sellDetail: "0 sells vs 300 buys in 1h" });
  const r = scoreRug(f, NOW);
  assert.equal(r.score, 100);
  assert.equal(r.band.label, "High risk");
  assert.equal(r.reasons.length, 3);
});

test("missing data is N/A, adds no penalty and lowers confidence", () => {
  const f = solSafe();
  f.safety = { mintRevoked: true, freezeRevoked: true, liq: null, top10Pct: null, insider: null, clusters: null, funder: null, devPct: null, sellOk: null };
  f.token.createdAt = null;
  const r = scoreRug(f, NOW);
  assert.equal(r.score, 0);
  assert.equal(r.confidence, "Low");
  assert.equal(r.rows.find((x) => x.label === "Top-10 holder concentration").status, "na");
});

test("EVM: honeypot and taxes", () => {
  const f = {
    family: "evm", chain: "base", address: "0x" + "a".repeat(40),
    token: { createdAt: hoursAgo(500) },
    safety: { ownerRenounced: false, noBlacklistPause: true, mintable: true, liq: { pct: 100 }, top10Pct: 12, devPct: 1, sellOk: false, sellDetail: "Sells blocked", buyTax: 0.05, sellTax: 0.99, verified: false, proxy: false },
    market: null, holders: [],
  };
  const r = scoreRug(f, NOW);
  assert.equal(r.rows[0].label, "Ownership renounced");
  assert.equal(r.rows.find((x) => x.label === "Honeypot / sell test").status, "fail");
  assert.equal(r.rows.find((x) => x.label === "Buy / sell tax").status, "fail");
  assert.equal(r.score, 100);
});

test("momentum is out of the checks that have data", () => {
  const m = scoreMomentum(solSafe(), NOW);
  assert.ok(m.score > 40 && m.score < 100, `score ${m.score}`);
  assert.equal(m.rows.find((x) => x.label === "Time of day").detail, "US trading hours");
  assert.equal(m.rows.find((x) => x.label === "Buy / sell ratio (1h)").detail, "5,245 buys / 4,389 sells");
  const f = solSafe(); f.market = null;
  assert.equal(scoreMomentum(f, NOW), null);
  const g = solSafe(); g.market = { mc: 1e5, buys1h: null, sells1h: null, vol1h: null, chg1h: null, liquidityUsd: null, twitter: false, telegram: false, website: false };
  const gm = scoreMomentum(g, NOW);
  assert.equal(gm.rows.find((x) => x.label === "Buy / sell ratio (1h)").status, "na");
});

test("US trading hours follow New York time, weekdays only", () => {
  assert.equal(usTradingHours(Date.UTC(2026, 10, 30, 15, 0)), true);
  assert.equal(usTradingHours(Date.UTC(2026, 10, 30, 22, 0)), false);
  assert.equal(usTradingHours(Date.UTC(2026, 10, 28, 15, 0)), false); // Saturday
  assert.equal(usTradingHours(Date.UTC(2026, 6, 15, 13, 45)), true); // summer time
});

test("bubble types: pools grey, insiders red, big holders whale", () => {
  const t = bubbleTypes([{ address: "a", pct: 30, program: true }, { address: "b", pct: 5 }, { address: "c", pct: 1 }, { address: "d", owner: "z", pct: 2 }], new Set(["z"]));
  assert.deepEqual(t.map((x) => x.type), ["lp", "whale", "holder", "insider"]);
});

test("DexScreener pair is normalised", () => {
  const p = normalizePair({
    baseToken: { name: "N", symbol: "S" }, priceUsd: "0.5", marketCap: 1000, liquidity: { usd: 200 }, txns: { h1: { buys: 3, sells: 2 } }, volume: { h1: 50 },
    priceChange: { m5: 1, h1: 2 }, pairCreatedAt: 123, dexId: "raydium", info: { socials: [{ type: "twitter", url: "u" }, { platform: "telegram", handle: "h" }], websites: [{ url: "w" }] },
  });
  assert.deepEqual([p.symbol, p.priceUsd, p.mc, p.buys1h, p.twitter, p.telegram, p.website], ["S", 0.5, 1000, 3, true, true, true]);
});

test("RugCheck parsing keeps only what it recognises", () => {
  assert.equal(parseRugcheck(null), null);
  const empty = parseRugcheck({ unexpected: true });
  assert.deepEqual([empty.insider, empty.networks, empty.lpLockedPct, empty.devPct, empty.rugged], [null, null, null, null, null]);
  const r = parseRugcheck({
    topHolders: [{ address: "a", pct: 5, insider: true }, { address: "b", pct: 2, insider: false }],
    markets: [{ lp: { lpLockedPct: 99.5 } }, { lp: { lpLockedPct: 10 } }],
    insiderNetworks: [{ size: 4, tokenAmount: 5e6, activeAccounts: 4 }],
    token: { supply: 1e9 * 1e6, decimals: 6 }, creatorBalance: 1e6 * 1e6, rugged: false,
  });
  assert.deepEqual(r.insider, { wallets: 1, pct: 5 });
  assert.equal(r.lpLockedPct, 99.5);
  assert.equal(r.networks.n, 1);
  assert.equal(Math.round(r.networks.pct * 100) / 100, 0.5);
  assert.equal(r.devPct, 0.1);
  assert.equal(r.rugged, false);
});

test("address validation per chain", () => {
  assert.equal(validateAddress("sol", "9fQvTnW3bXk7LpYd2RsHcA5eJm8UzG4oNiVt6KxEw1Pq"), true);
  assert.equal(validateAddress("sol", "0x" + "a".repeat(40)), false);
  for (const c of ["base", "eth", "rh"]) {
    assert.equal(validateAddress(c, "0x" + "aB".repeat(20)), true);
    assert.equal(validateAddress(c, "0x123"), false);
  }
  assert.equal(validateAddress("btc", "x"), false);
});

test("EVM scan: GoPlus data drives the checks, and no data at all is a clear error", async () => {
  const cfg = loadConfig({ BASE_URL: "http://localhost:3999" });
  const addr = "0x" + "ab".repeat(20);
  const gp = {
    owner_address: "", is_honeypot: "0", cannot_sell_all: "0", buy_tax: "0", sell_tax: "0.02", is_mintable: "0", is_blacklisted: "0", transfer_pausable: "0", slippage_modifiable: "0",
    is_open_source: "1", is_proxy: "0", creator_percent: "0.01",
    holders: [{ address: "0xpool", percent: "0.4", is_contract: "1" }, ...Array.from({ length: 9 }, (_, i) => ({ address: "0xh" + i, percent: "0.01", is_contract: "0" }))],
    lp_holders: [{ address: "0x000000000000000000000000000000000000dEaD", percent: "0.95", is_locked: 1 }],
  };
  const P = { dexPair: async () => ({ name: "Dex", symbol: "DX", mc: 1e6, createdAt: Date.now() - 1e9, buys1h: 10, sells1h: 10 }), goplus: async () => gp, blockscoutHolders: async () => null, evmOwner: async () => ({ renounced: true }) };
  const r = await runScan(cfg, "base", addr, P);
  const row = (l) => r.rug.rows.find((x) => x.label === l);
  assert.equal(row("Ownership renounced").status, "pass");
  assert.equal(row("Liquidity locked or burned").status, "pass");
  assert.equal(row("Top-10 holder concentration").detail, "9%");
  assert.equal(row("Honeypot / sell test").detail, "Sells enabled");
  assert.equal(r.rug.score, 0);
  assert.equal(r.holders[0].type, "lp");

  const none = { dexPair: async () => null, goplus: async () => null, blockscoutHolders: async () => null, evmOwner: async () => ({}) };
  await assert.rejects(runScan(cfg, "eth", addr, none), /No token found/);
  const down = { dexPair: async () => { throw new Error("x"); }, goplus: async () => { throw new Error("x"); }, blockscoutHolders: async () => { throw new Error("x"); }, evmOwner: async () => ({}) };
  await assert.rejects(runScan(cfg, "eth", addr, down), /did not respond/);
});
