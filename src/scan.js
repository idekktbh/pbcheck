import { CHAINS } from "./chains.js";
import { defaultProviders, ScanError, DEAD } from "./providers.js";
import { buildResult, bubbleTypes } from "./scoring.js";

const settled = async (p) => { try { return { ok: true, v: await p }; } catch (e) { return { ok: false, e }; } };
const num = (v) => (v === undefined || v === null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
const flag = (v) => (v === undefined || v === null || v === "" ? null : String(v) === "1");

export function validateAddress(chain, address) {
  if (!CHAINS[chain]) return false;
  return chain === "sol" ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) : /^0x[0-9a-fA-F]{40}$/.test(address);
}

function marketFrom(dex) {
  return dex ? { mc: dex.mc, liquidityUsd: dex.liquidityUsd, buys1h: dex.buys1h, sells1h: dex.sells1h, vol1h: dex.vol1h, chg5m: dex.chg5m, chg1h: dex.chg1h, twitter: dex.twitter, telegram: dex.telegram, website: dex.website } : null;
}

/** Zero sells next to lots of buys is the classic honeypot pattern. Only used when no better test exists. */
function sellSignal(dex) {
  if (!dex || dex.buys1h == null || dex.sells1h == null) return { ok: null, detail: "" };
  if (dex.sells1h > 0) return { ok: true, detail: `${dex.sells1h} sells in 1h` };
  if (dex.buys1h >= 20) return { ok: false, detail: `0 sells vs ${dex.buys1h} buys in 1h` };
  return { ok: null, detail: "" };
}

async function solanaFacts(config, address, P) {
  const [dexR, mintR, rcR] = await Promise.all([settled(P.dexPair("sol", address)), settled(P.solanaMint(config.solanaRpc, address)), settled(P.rugcheck(address))]);
  if (!mintR.ok) {
    if (mintR.e instanceof ScanError) throw mintR.e;
    throw new ScanError("Could not read this token from Solana. Try again shortly.");
  }
  const mint = mintR.v, dex = dexR.ok ? dexR.v : null, rc = rcR.ok ? rcR.v : null;
  const hR = await settled(P.solanaHolders(config.solanaRpc, address, mint.supply));
  const holdersRaw = hR.ok ? hR.v : null;

  const wallets = holdersRaw ? holdersRaw.filter((h) => !h.program) : null;
  const top10Pct = wallets && wallets.length ? wallets.slice(0, 10).reduce((a, h) => a + h.pct, 0) : null;
  const sell = sellSignal(dex);
  const liq = rc?.lpLockedPct != null ? { pct: rc.lpLockedPct } : dex?.dexId === "pumpfun" ? { pct: 100, note: "Bonding curve" } : null;

  return {
    family: "sol",
    token: { name: dex?.name || null, symbol: dex?.symbol || null, mc: dex?.mc ?? null, priceUsd: dex?.priceUsd ?? null, createdAt: dex?.createdAt ?? null },
    safety: {
      mintRevoked: mint.mintAuthority === null,
      freezeRevoked: mint.freezeAuthority === null,
      liq,
      top10Pct,
      insider: rc?.insider ?? null,
      clusters: rc?.networks ? { n: rc.networks.n, pct: rc.networks.pct } : null,
      funder: rc?.networks ? { n: rc.networks.n, pct: rc.networks.pct } : null,
      devPct: rc?.devPct ?? null,
      devSold: rc?.devPct != null && rc.devPct < 0.05,
      sellOk: sell.ok, sellDetail: sell.detail,
      rugged: rc?.rugged ?? null,
    },
    market: marketFrom(dex),
    holders: holdersRaw ? bubbleTypes(holdersRaw, rc?.insiderAddrs) : [],
  };
}

async function evmFacts(config, chainId, address, P) {
  const chain = CHAINS[chainId];
  const [dexR, gpR, bsR] = await Promise.all([
    settled(P.dexPair(chainId, address)),
    settled(P.goplus(chain.goplus, address)),
    settled(P.blockscoutHolders(chain.blockscout, address)),
  ]);
  const dex = dexR.ok ? dexR.v : null, gp = gpR.ok ? gpR.v : null, bs = bsR.ok ? bsR.v : null;
  if (!dex && !gp && !bs) {
    if (!dexR.ok && !gpR.ok && !bsR.ok) throw new ScanError("Data providers did not respond. You were not charged. Try again shortly.");
    throw new ScanError(`No token found at that address on ${chain.name}.`, 404);
  }

  // GoPlus first. If it has no entry for this chain, fall back to reading owner() straight from the chain.
  let ownerRenounced = null;
  if (gp) {
    const owner = String(gp.owner_address || "").toLowerCase();
    ownerRenounced = owner === "" || DEAD.test(owner);
  } else {
    const o = await settled(P.evmOwner(config[chain.rpcKey], address));
    if (o.ok) ownerRenounced = o.v.renounced;
  }

  let top10Pct = null, holders = [];
  if (gp && Array.isArray(gp.holders) && gp.holders.length) {
    holders = gp.holders.map((h) => ({ address: h.address, pct: Number(h.percent) * 100, program: h.is_contract === "1" || DEAD.test(String(h.address)) }));
  } else if (bs?.holders?.length) {
    holders = bs.holders.map((h) => ({ address: h.address, pct: h.pct, program: h.contract || DEAD.test(String(h.address)) }));
  }
  const eoa = holders.filter((h) => !h.program);
  if (eoa.length) top10Pct = eoa.slice(0, 10).reduce((a, h) => a + h.pct, 0);

  let liq = null;
  if (gp && Array.isArray(gp.lp_holders) && gp.lp_holders.length) {
    const locked = gp.lp_holders.reduce((a, h) => a + (h.is_locked === 1 || h.is_locked === "1" || DEAD.test(String(h.address)) ? Number(h.percent) || 0 : 0), 0);
    liq = { pct: Math.min(100, locked * 100) };
  }

  let sellOk = null, sellDetail = "";
  if (gp && (gp.is_honeypot !== undefined || gp.cannot_sell_all !== undefined)) {
    const blocked = flag(gp.is_honeypot) === true || flag(gp.cannot_sell_all) === true;
    sellOk = !blocked;
    sellDetail = blocked ? "Sells blocked" : "Sells enabled";
  } else { const s = sellSignal(dex); sellOk = s.ok; sellDetail = s.detail; }

  return {
    family: "evm",
    token: { name: dex?.name || gp?.token_name || bs?.name || null, symbol: dex?.symbol || gp?.token_symbol || bs?.symbol || null, mc: dex?.mc ?? null, priceUsd: dex?.priceUsd ?? null, createdAt: dex?.createdAt ?? null },
    safety: {
      ownerRenounced,
      noBlacklistPause: gp ? !(flag(gp.is_blacklisted) || flag(gp.transfer_pausable) || flag(gp.slippage_modifiable)) : null,
      mintable: gp ? flag(gp.is_mintable) : null,
      liq,
      top10Pct,
      devPct: gp && num(gp.creator_percent) !== null ? Number(gp.creator_percent) * 100 : null,
      devSold: gp && num(gp.creator_percent) !== null && Number(gp.creator_percent) * 100 < 0.05,
      sellOk, sellDetail,
      buyTax: gp ? num(gp.buy_tax) : null,
      sellTax: gp ? num(gp.sell_tax) : null,
      verified: gp ? flag(gp.is_open_source) : null,
      proxy: gp ? flag(gp.is_proxy) === true : false,
    },
    market: marketFrom(dex),
    holders: bubbleTypes(holders),
  };
}

/** Look up a token and score it. Throws ScanError with a user-safe message on failure. */
export async function runScan(config, chainId, address, P = defaultProviders, now = Date.now()) {
  const chain = CHAINS[chainId];
  const facts = chain.family === "sol" ? await solanaFacts(config, address, P) : await evmFacts(config, chainId, address, P);
  facts.chain = chainId;
  facts.address = address;
  return buildResult(facts, now);
}
