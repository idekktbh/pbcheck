/**
 * Builds settings from the Worker's environment (wrangler.toml [vars] plus `wrangler secret put` values).
 * Called on every request, so it must stay cheap and must not throw.
 */
const num = (v, d) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

const PACK_DEFS = [
  { uses: 1, pence: 30 },
  { uses: 15, pence: 299 },
  { uses: 40, pence: 500 },
  { uses: 100, pence: 1000 },
];

export function loadConfig(env = {}) {
  const baseUrl = (env.BASE_URL || "http://localhost:8787").replace(/\/+$/, "");
  return {
    baseUrl,
    origin: new URL(baseUrl).origin,
    isProd: baseUrl.startsWith("https://"),
    secret: env.SERVER_SECRET || "",
    resendKey: env.RESEND_API_KEY || "",
    mailFrom: env.MAIL_FROM || "Pre-Buy Check <no-reply@localhost>",
    mailDriver: env.MAIL_DRIVER || "",
    signupBonus: num(env.SIGNUP_BONUS_USES, 5),
    freeUses: num(env.FREE_USES, 5),
    freeCooldownHours: num(env.FREE_COOLDOWN_HOURS, 24),
    freeMinSeconds: num(env.FREE_MIN_SECONDS, 20),
    lootlabsUrl: env.LOOTLABS_URL || "",
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || "",
    pbkdf2Iterations: num(env.PBKDF2_ITERATIONS, 100000),
    packs: PACK_DEFS.map((p) => ({
      ...p,
      link: env[`STRIPE_LINK_${p.uses}`] || "",
      plinkId: env[`STRIPE_PLINK_${p.uses}`] || "",
    })),
    solanaRpc: env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
    ethRpc: env.ETH_RPC_URL || "https://ethereum-rpc.publicnode.com",
    baseRpc: env.BASE_RPC_URL || "https://mainnet.base.org",
    robinhoodRpc: env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com",
  };
}

export { CHAINS } from "./chains.js";
