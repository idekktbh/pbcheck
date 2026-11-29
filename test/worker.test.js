import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import worker from "../src/worker.js";
import { createMailer } from "../src/mail.js";
import { ScanError } from "../src/providers.js";
import { makeD1 } from "./d1-shim.js";

const ORIGIN = "https://pbc.test";
const SOL = "9fQvTnW3bXk7LpYd2RsHcA5eJm8UzG4oNiVt6KxEw1Pq";

let mode = "ok";
const providers = {
  dexPair: async () => ({ name: "Test Coin", symbol: "TST", priceUsd: 0.0004, mc: 400000, liquidityUsd: 60000, buys1h: 500, sells1h: 400, vol1h: 200000, chg5m: 1, chg1h: 20, createdAt: Date.now() - 72 * 3600e3, dexId: "raydium", twitter: true, telegram: false, website: true }),
  solanaMint: async () => {
    if (mode === "notfound") throw new ScanError("No token found at that address on Solana.", 404);
    if (mode === "boom") throw new Error("rpc exploded");
    return { mintAuthority: null, freezeAuthority: null, supply: 1e15, decimals: 6 };
  },
  solanaHolders: async () => [{ address: "p", owner: "pool", pct: 30, program: true }, ...Array.from({ length: 12 }, (_, i) => ({ address: "w" + i, owner: "o" + i, pct: 2, program: false }))],
  rugcheck: async () => null,
};

function makeEnv(extra = {}) {
  return {
    DB: makeD1(),
    ASSETS: { fetch: async () => new Response("asset", { status: 404 }) },
    BASE_URL: ORIGIN,
    SERVER_SECRET: "test-secret",
    PBKDF2_ITERATIONS: "1000",
    SIGNUP_BONUS_USES: "5",
    FREE_MIN_SECONDS: "0",
    FREE_COOLDOWN_HOURS: "24",
    LOOTLABS_URL: "https://loot.example/abc",
    MAILER: createMailer({ mailDriver: "memory", isProd: false, resendKey: "" }),
    PROVIDERS: providers,
    ...extra,
  };
}

let ipCounter = 0;
function browser(env) {
  let cookie = "";
  const ip = `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  const call = async (method, path, body, extra = {}) => {
    const headers = { Origin: ORIGIN, "CF-Connecting-IP": ip, ...extra };
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers, redirect: "manual" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await worker.fetch(new Request(ORIGIN + path, init), env);
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    let data = null;
    try { data = await res.json(); } catch { /* no body */ }
    return { status: res.status, data, location: res.headers.get("location"), setCookie: set };
  };
  return { call, get: (p) => call("GET", p), post: (p, b = {}) => call("POST", p, b) };
}

let n = 0;
const lastCode = (env, email) => {
  const m = [...env.MAILER.outbox].reverse().find((x) => x.to === email && /is \d{6}$/.test(x.subject));
  return m.subject.match(/(\d{6})$/)[1];
};
const clearRates = (env) => env.DB.raw.exec("DELETE FROM rate_hits");
const userRow = (env, email) => env.DB.raw.prepare("SELECT * FROM users WHERE email = ?").get(email);

async function signUp(env, b, password = "correct horse battery") {
  const email = `user${++n}@example.com`;
  assert.equal((await b.post("/api/auth/start", { email, purpose: "signup" })).status, 200);
  const v = await b.post("/api/auth/verify", { email, purpose: "signup", code: lastCode(env, email) });
  assert.equal(v.status, 200);
  const r = await b.post("/api/auth/register", { email, token: v.data.token, password });
  assert.equal(r.status, 200);
  return { email, password };
}

test("sign-up: email, then code, then password creates the account with the bonus uses", async () => {
  const env = makeEnv();
  const b = browser(env);
  const { email } = await signUp(env, b);
  const me = await b.get("/api/me");
  assert.equal(me.data.user.email, email);
  assert.equal(me.data.user.uses, 5);
  assert.equal(env.DB.raw.prepare("SELECT delta, reason FROM ledger WHERE user_id = ?").get(userRow(env, email).id).reason, "signup_bonus");
});

test("sign-up: cannot skip the code, and a proof cannot be reused", async () => {
  const env = makeEnv();
  const b = browser(env);
  const email = `skip${++n}@example.com`;
  assert.equal((await b.post("/api/auth/register", { email, token: "a".repeat(64), password: "longenough1" })).status, 400);
  await b.post("/api/auth/start", { email, purpose: "signup" });
  const code = lastCode(env, email);
  const v = await b.post("/api/auth/verify", { email, purpose: "signup", code });
  assert.equal(v.status, 200);
  assert.equal((await b.post("/api/auth/verify", { email, purpose: "signup", code })).status, 400);
  // The proof is single use. A wrong-email attempt uses it up, so the right email is refused too.
  assert.equal((await b.post("/api/auth/register", { email: "other@example.com", token: v.data.token, password: "longenough1" })).status, 400);
  assert.equal((await b.post("/api/auth/register", { email, token: v.data.token, password: "longenough1" })).status, 400);
});

test("sign-up: five wrong codes lock the code", async () => {
  const env = makeEnv();
  const b = browser(env);
  const email = `lock${++n}@example.com`;
  await b.post("/api/auth/start", { email, purpose: "signup" });
  const real = lastCode(env, email);
  const wrong = real === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal((await b.post("/api/auth/verify", { email, purpose: "signup", code: wrong })).status, 400);
  assert.equal((await b.post("/api/auth/verify", { email, purpose: "signup", code: real })).status, 429);
});

test("sign-up: short passwords are refused and codes are rate limited per email", async () => {
  const env = makeEnv();
  const b = browser(env);
  const email = `rate${++n}@example.com`;
  await b.post("/api/auth/start", { email, purpose: "signup" });
  const v = await b.post("/api/auth/verify", { email, purpose: "signup", code: lastCode(env, email) });
  assert.equal((await b.post("/api/auth/register", { email, token: v.data.token, password: "short" })).status, 400);
  assert.equal((await b.post("/api/auth/start", { email, purpose: "signup" })).status, 429);
});

test("an existing email gets a notice instead of a code", async () => {
  const env = makeEnv();
  const b = browser(env);
  const { email } = await signUp(env, b);
  clearRates(env);
  const before = env.MAILER.outbox.length;
  assert.equal((await browser(env).post("/api/auth/start", { email, purpose: "signup" })).status, 200);
  const sent = env.MAILER.outbox.slice(before);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /already have an account/);
});

test("login, wrong password, logout", async () => {
  const env = makeEnv();
  const b = browser(env);
  const { email, password } = await signUp(env, b);
  await b.post("/api/auth/logout");
  assert.equal((await b.get("/api/me")).data.user, null);
  const other = browser(env);
  assert.equal((await other.post("/api/auth/login", { email, password: "wrong password" })).status, 401);
  assert.equal((await other.post("/api/auth/login", { email: "nobody@example.com", password: "whatever12" })).status, 401);
  const ok = await other.post("/api/auth/login", { email, password });
  assert.equal(ok.status, 200);
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Lax/);
  assert.match(ok.setCookie, /Secure/);
  assert.equal((await other.get("/api/me")).data.user.email, email);
});

test("forgot password: code, new password, old sessions end", async () => {
  const env = makeEnv();
  const b = browser(env);
  const { email, password } = await signUp(env, b);
  clearRates(env);
  const other = browser(env);
  await other.post("/api/auth/start", { email, purpose: "reset" });
  const v = await other.post("/api/auth/verify", { email, purpose: "reset", code: lastCode(env, email) });
  assert.equal((await other.post("/api/auth/reset", { email, token: v.data.token, password: "brand new pass 1" })).status, 200);
  assert.equal((await b.get("/api/me")).data.user, null);
  assert.equal((await browser(env).post("/api/auth/login", { email, password })).status, 401);
  assert.equal((await browser(env).post("/api/auth/login", { email, password: "brand new pass 1" })).status, 200);
});

test("scan costs one use, an empty balance returns 402, failures are refunded", async () => {
  mode = "ok";
  const env = makeEnv();
  const b = browser(env);
  await signUp(env, b);
  const r = await b.post("/api/scan", { chain: "sol", address: SOL });
  assert.equal(r.status, 200);
  assert.equal(r.data.uses, 4);
  assert.equal(r.data.result.token.symbol, "TST");
  assert.equal(r.data.result.rug.rows.find((x) => x.label === "Mint authority revoked").status, "pass");

  mode = "notfound";
  const nf = await b.post("/api/scan", { chain: "sol", address: "So" + SOL.slice(2) });
  assert.equal(nf.status, 404);
  assert.match(nf.data.error, /not charged/);
  assert.equal(nf.data.uses, 4);

  mode = "boom";
  const boom = await b.post("/api/scan", { chain: "sol", address: "Sp" + SOL.slice(2) });
  assert.equal(boom.status, 502);
  assert.equal(boom.data.uses, 4);

  mode = "ok";
  const letters = "abcd";
  for (let i = 0; i < 4; i++) assert.equal((await b.post("/api/scan", { chain: "sol", address: SOL.slice(0, 40) + "AAA" + letters[i] })).status, 200);
  const none = await b.post("/api/scan", { chain: "sol", address: SOL });
  assert.equal(none.status, 402);
  assert.equal((await b.get("/api/me")).data.user.uses, 0);
});

test("scan needs a signed-in user and a valid address", async () => {
  const env = makeEnv();
  assert.equal((await browser(env).post("/api/scan", { chain: "sol", address: SOL })).status, 401);
  const b = browser(env);
  await signUp(env, b);
  assert.equal((await b.post("/api/scan", { chain: "sol", address: "nope" })).status, 400);
  assert.equal((await b.post("/api/scan", { chain: "base", address: SOL })).status, 400);
  assert.equal((await b.get("/api/me")).data.user.uses, 5);
});

test("cross-site POSTs are blocked", async () => {
  const env = makeEnv();
  const r = await browser(env).call("POST", "/api/auth/login", { email: "a@b.co", password: "12345678" }, { Origin: "https://evil.example" });
  assert.equal(r.status, 403);
});

test("free uses: start, return, credited once, then on cooldown", async () => {
  const env = makeEnv();
  const b = browser(env);
  await signUp(env, b);
  assert.match((await b.get("/claim")).location, /\?free=none$/);
  const s = await b.post("/api/free/start");
  assert.equal(s.status, 200);
  assert.equal(s.data.url, "https://loot.example/abc");
  assert.match((await b.get("/claim")).location, /\?free=ok$/);
  assert.equal((await b.get("/api/me")).data.user.uses, 7); // 5 sign-up + 2 free
  assert.match((await b.get("/claim")).location, /\?free=none$/);
  const again = await b.post("/api/free/start");
  assert.equal(again.status, 429);
  assert.ok(again.data.nextAt > Date.now());
  assert.match((await browser(env).get("/claim")).location, /\?free=login$/);
});

test("free uses: returning too fast does not pay", async () => {
  const env = makeEnv({ FREE_MIN_SECONDS: "30" });
  const b = browser(env);
  await signUp(env, b);
  await b.post("/api/free/start");
  assert.match((await b.get("/claim")).location, /\?free=too-fast$/);
  assert.equal((await b.get("/api/me")).data.user.uses, 5);
});

test("free uses are off until a LootLabs link is set", async () => {
  const env = makeEnv({ LOOTLABS_URL: "" });
  const b = browser(env);
  await signUp(env, b);
  assert.equal((await b.post("/api/free/start")).status, 503);
});

test("public pages, headers and config", async () => {
  const env = makeEnv();
  const home = await worker.fetch(new Request(ORIGIN + "/"), env);
  assert.match(home.headers.get("content-security-policy"), /script-src 'self'/);
  assert.equal(home.headers.get("x-content-type-options"), "nosniff");
  const c = await (await worker.fetch(new Request(ORIGIN + "/api/config"), env)).json();
  assert.equal(c.chains.length, 4);
});
