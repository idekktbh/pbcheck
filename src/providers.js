import { CHAINS } from "./chains.js";

/** An error whose message is safe to show to the user. */
export class ScanError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

const TOKEN_PROGRAMS = new Set([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
]);
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const DEAD = /^0x(0{40}|0{39}1|dead0{36}|0{36}dead)$/i;

export async function getJson(url, { method = "GET", headers = {}, body, timeout = 9000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { accept: "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

async function rpc(url, method, params) {
  const j = await getJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: { jsonrpc: "2.0", id: 1, method, params } });
  if (j.error) { const e = new Error(j.error.message || "RPC error"); e.rpc = true; throw e; }
  return j.result;
}

/* ---------------- DexScreener: price, volume, trades, socials ---------------- */

export function normalizePair(p) {
  const socials = p.info?.socials || [];
  const kind = (s) => String(s.platform || s.type || "").toLowerCase();
  return {
    name: p.baseToken?.name || null,
    symbol: p.baseToken?.symbol || null,
    priceUsd: p.priceUsd != null ? Number(p.priceUsd) : null,
    mc: p.marketCap ?? p.fdv ?? null,
    liquidityUsd: p.liquidity?.usd ?? null,
    buys1h: p.txns?.h1?.buys ?? null,
    sells1h: p.txns?.h1?.sells ?? null,
    vol1h: p.volume?.h1 ?? null,
    chg5m: p.priceChange?.m5 ?? null,
    chg1h: p.priceChange?.h1 ?? null,
    createdAt: p.pairCreatedAt ?? null,
    dexId: p.dexId || null,
    pairAddress: p.pairAddress || null,
    twitter: socials.some((s) => ["twitter", "x"].includes(kind(s))),
    telegram: socials.some((s) => kind(s) === "telegram"),
    website: (p.info?.websites || []).length > 0,
  };
}

export async function dexPair(chainId, address) {
  const j = await getJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`);
  const dex = CHAINS[chainId].dex;
  const same = (a) => (chainId === "sol" ? a === address : String(a).toLowerCase() === address.toLowerCase());
  const pairs = (j?.pairs || [])
    .filter((p) => p.chainId === dex && same(p.baseToken?.address))
    .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  return pairs[0] ? normalizePair(pairs[0]) : null;
}

/* ---------------- Solana RPC: authorities and real holders ---------------- */

export async function solanaMint(url, mint) {
  const r = await rpc(url, "getAccountInfo", [mint, { encoding: "jsonParsed" }]);
  const v = r?.value;
  if (!v) throw new ScanError("No token found at that address on Solana.", 404);
  const parsed = v.data?.parsed;
  if (parsed?.type !== "mint" || !TOKEN_PROGRAMS.has(v.owner)) throw new ScanError("That address is not a Solana token mint.", 404);
  return {
    mintAuthority: parsed.info.mintAuthority ?? null,
    freezeAuthority: parsed.info.freezeAuthority ?? null,
    supply: Number(parsed.info.supply),
    decimals: parsed.info.decimals,
  };
}

/** Top 20 token accounts, with the wallet that owns each and whether that owner is program-controlled (a pool or curve). */
export async function solanaHolders(url, mint, supplyRaw) {
  const largest = await rpc(url, "getTokenLargestAccounts", [mint]);
  const list = (largest?.value || []).slice(0, 20);
  if (!list.length || !supplyRaw) return [];
  const accts = await rpc(url, "getMultipleAccounts", [list.map((x) => x.address), { encoding: "jsonParsed" }]);
  const owners = accts.value.map((a) => a?.data?.parsed?.info?.owner || null);
  const uniq = [...new Set(owners.filter(Boolean))];
  const ownerAccts = uniq.length ? await rpc(url, "getMultipleAccounts", [uniq, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]) : { value: [] };
  const byOwner = new Map(uniq.map((o, i) => [o, ownerAccts.value[i]]));
  return list.map((x, i) => {
    const owner = owners[i];
    const oa = owner ? byOwner.get(owner) : null;
    return {
      address: x.address,
      owner,
      pct: (Number(x.amount) / supplyRaw) * 100,
      // Normal wallets are owned by the System Program. A missing owner account or another program means a pool, vault or curve.
      program: !owner || !oa || oa.owner !== SYSTEM_PROGRAM,
    };
  });
}

/* ---------------- RugCheck (optional extra Solana signals) ---------------- */

const finite = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);

/** Reads only the fields it recognises and returns nulls for the rest, so a changed response cannot break a scan. */
export function parseRugcheck(j) {
  if (!j || typeof j !== "object") return null;
  const top = Array.isArray(j.topHolders) ? j.topHolders : [];
  const insiderHolders = top.filter((h) => h && h.insider === true);
  const supply = finite(Number(j.token?.supply));
  const decimals = finite(Number(j.token?.decimals)) ?? 0;
  const nets = Array.isArray(j.insiderNetworks) ? j.insiderNetworks : null;
  let networks = null;
  if (nets) {
    const wallets = nets.reduce((a, n) => a + (finite(n?.activeAccounts) ?? finite(n?.size) ?? 0), 0);
    const amount = nets.reduce((a, n) => a + (finite(Number(n?.tokenAmount)) ?? 0), 0);
    const pct = supply ? (amount / (supply / 10 ** decimals)) * 100 : null;
    networks = { n: nets.length, wallets, pct: pct != null && pct >= 0 && pct <= 100 ? pct : null };
  }
  const locks = (Array.isArray(j.markets) ? j.markets : []).map((m) => finite(m?.lp?.lpLockedPct)).filter((x) => x !== null);
  const creatorBal = finite(Number(j.creatorBalance));
  return {
    insider: top.length ? { wallets: insiderHolders.length, pct: insiderHolders.reduce((a, h) => a + (finite(h.pct) ?? 0), 0) } : null,
    insiderAddrs: new Set(insiderHolders.flatMap((h) => [h.address, h.owner].filter(Boolean))),
    networks,
    lpLockedPct: locks.length ? Math.max(...locks) : null,
    devPct: creatorBal !== null && supply ? (creatorBal / supply) * 100 : null,
    rugged: typeof j.rugged === "boolean" ? j.rugged : null,
  };
}

export async function rugcheck(mint) {
  return parseRugcheck(await getJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`));
}

/* ---------------- EVM: GoPlus, Blockscout, plain RPC ---------------- */

export async function goplus(chainNumber, address) {
  const a = address.toLowerCase();
  const j = await getJson(`https://api.gopluslabs.io/api/v1/token_security/${chainNumber}?contract_addresses=${a}`);
  if (j?.code !== 1) throw new Error("GoPlus returned an error");
  return j.result?.[a] || null;
}

export async function blockscoutHolders(base, address) {
  const [info, hold] = await Promise.all([
    getJson(`${base}/api/v2/tokens/${address}`),
    getJson(`${base}/api/v2/tokens/${address}/holders`),
  ]);
  const supply = Number(info?.total_supply);
  if (!supply) return { name: info?.name || null, symbol: info?.symbol || null, holders: [] };
  return {
    name: info.name || null,
    symbol: info.symbol || null,
    holders: (hold?.items || []).slice(0, 20).map((i) => ({
      address: i.address?.hash,
      pct: (Number(i.value) / supply) * 100,
      contract: Boolean(i.address?.is_contract),
    })),
  };
}

/** Calls owner(). Resolves { hasOwner, renounced }. A revert means the token has no owner function. */
export async function evmOwner(rpcUrl, address) {
  try {
    const r = await rpc(rpcUrl, "eth_call", [{ to: address, data: "0x8da5cb5b" }, "latest"]);
    if (!r || r === "0x" || r.length < 42) return { hasOwner: false, renounced: true };
    const owner = "0x" + r.slice(-40);
    return { hasOwner: true, renounced: DEAD.test(owner) };
  } catch (e) {
    if (e.rpc && /revert|execution/i.test(e.message)) return { hasOwner: false, renounced: true };
    throw e;
  }
}

export { DEAD };
export const defaultProviders = { dexPair, solanaMint, solanaHolders, rugcheck, goplus, blockscoutHolders, evmOwner };
