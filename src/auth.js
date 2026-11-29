import {
  randomToken, randomDigits, sha256, hmac, timingEq, hashPassword, verifyPassword,
  normalizeEmail, validPassword,
} from "./security.js";

const COOKIE = "pbc_session";
const SESSION_MS = 30 * 24 * 3600e3;
const CODE_MS = 600e3;
const VERIFIED_MS = 900e3;
const MAX_ATTEMPTS = 5;

const bad = (status, error) => ({ status, json: { error } });
const good = (json, headers = {}) => ({ status: 200, json, headers });
export const publicUser = (u) => (u ? { email: u.email, uses: u.uses } : null);

function parseCookies(h = "") {
  const out = {};
  for (const part of h.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const cookieValue = (cfg, value, maxAgeSec) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${cfg.isProd ? "; Secure" : ""}`;

/** The signed-in user for this request, or null. */
export async function currentUser(ctx, request) {
  const token = parseCookies(request.headers.get("cookie") || "")[COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return ctx.db.first(
    "SELECT u.id, u.email, u.uses FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
    [await sha256(token), Date.now()],
  );
}

async function startSession(ctx, userId) {
  const token = randomToken(32);
  await ctx.db.run("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", [await sha256(token), userId, Date.now() + SESSION_MS]);
  return cookieValue(ctx.cfg, token, SESSION_MS / 1000);
}

const codeHash = (ctx, email, purpose, code) => hmac(ctx.cfg.secret, `${purpose}|${email}|${code}`);

/** Step 1: email a 6-digit code. Same answer whether or not the email has an account. */
export async function start(ctx, body) {
  if (!ctx.cfg.secret) return bad(500, "Server is not configured.");
  const email = normalizeEmail(body.email);
  const purpose = body.purpose === "reset" ? "reset" : "signup";
  if (!email) return bad(400, "Enter a valid email address.");
  if (!(await ctx.db.hit(`start-ip:${ctx.ip}`, 12, 3600e3))) return bad(429, "Too many requests. Try again later.");
  if (!(await ctx.db.hit(`start-min:${email}`, 1, 60e3))) return bad(429, "Wait a minute before asking for another code.");
  if (!(await ctx.db.hit(`start-hr:${email}`, 5, 3600e3))) return bad(429, "Too many codes requested. Try again in an hour.");

  const user = await ctx.db.first("SELECT id FROM users WHERE email = ?", [email]);
  try {
    if (purpose === "signup" && user) {
      await ctx.mailer.send({ to: email, subject: "You already have an account", text: `This email already has an account. Sign in at ${ctx.cfg.baseUrl}, or use "Forgot password" if you need a new password.` });
    } else if (purpose === "reset" && !user) {
      // Nothing to reset. Answer the same way so emails cannot be probed.
    } else {
      const code = randomDigits();
      const now = Date.now();
      await ctx.db.run(
        "INSERT INTO email_codes (email, purpose, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, 0, ?) " +
        "ON CONFLICT(email, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = excluded.created_at",
        [email, purpose, await codeHash(ctx, email, purpose, code), now + CODE_MS, now],
      );
      await ctx.mailer.send({
        to: email,
        subject: `Your verification code is ${code}`,
        text: `Your Pre-Buy Check verification code is ${code}.\n\nIt expires in 10 minutes. If you did not ask for it, ignore this email.`,
      });
    }
  } catch (e) {
    console.error("[auth] could not send email:", e.message);
    return bad(503, "We could not send the email. Try again shortly.");
  }
  return good({ ok: true });
}

/** Step 2: check the code and hand back a short-lived, single-use proof that the email is theirs. */
export async function verify(ctx, body) {
  if (!ctx.cfg.secret) return bad(500, "Server is not configured.");
  const email = normalizeEmail(body.email);
  const purpose = body.purpose === "reset" ? "reset" : "signup";
  const code = String(body.code || "").replace(/\s/g, "");
  if (!email || !/^\d{6}$/.test(code)) return bad(400, "Enter the 6-digit code.");
  if (!(await ctx.db.hit(`verify-ip:${ctx.ip}`, 30, 3600e3))) return bad(429, "Too many attempts. Try again later.");

  const row = await ctx.db.first("SELECT * FROM email_codes WHERE email = ? AND purpose = ?", [email, purpose]);
  if (!row || row.expires_at < Date.now()) return bad(400, "That code has expired. Ask for a new one.");
  if (row.attempts >= MAX_ATTEMPTS) return bad(429, "Too many wrong codes. Ask for a new one.");

  if (!timingEq(await codeHash(ctx, email, purpose, code), row.code_hash)) {
    await ctx.db.run("UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?", [email, purpose]);
    return bad(400, "That code is not right.");
  }
  await ctx.db.run("DELETE FROM email_codes WHERE email = ? AND purpose = ?", [email, purpose]);
  const token = randomToken(32);
  await ctx.db.run("INSERT INTO verified_emails (token_hash, email, purpose, expires_at) VALUES (?, ?, ?, ?)", [await sha256(token), email, purpose, Date.now() + VERIFIED_MS]);
  return good({ token });
}

async function consumeProof(ctx, email, purpose, token) {
  if (!email || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return false;
  const h = await sha256(token);
  const row = await ctx.db.first("SELECT * FROM verified_emails WHERE token_hash = ?", [h]);
  if (!row) return false;
  await ctx.db.run("DELETE FROM verified_emails WHERE token_hash = ?", [h]);
  return row.email === email && row.purpose === purpose && row.expires_at > Date.now();
}

/** Step 3 (new account): proof of email plus a password creates the account and signs in. */
export async function register(ctx, body) {
  const email = normalizeEmail(body.email);
  if (!validPassword(body.password)) return bad(400, "Use a password of 8 to 128 characters.");
  if (!(await consumeProof(ctx, email, "signup", body.token))) return bad(400, "Your email check expired. Start again.");
  if (await ctx.db.first("SELECT id FROM users WHERE email = ?", [email])) return bad(409, "That email already has an account.");

  const id = randomToken(12);
  const bonus = ctx.cfg.signupBonus;
  const now = Date.now();
  try {
    await ctx.db.batch([
      ["INSERT INTO users (id, email, pw_hash, uses, created_at) VALUES (?, ?, ?, ?, ?)", [id, email, await hashPassword(body.password, ctx.cfg.pbkdf2Iterations), bonus, now]],
      ["INSERT INTO ledger (user_id, delta, reason, ref, created_at) SELECT ?, ?, 'signup_bonus', NULL, ? WHERE ? > 0", [id, bonus, now, bonus]],
    ]);
  } catch (e) {
    return bad(409, "That email already has an account.");
  }
  const cookie = await startSession(ctx, id);
  return good({ user: { email, uses: bonus } }, { "Set-Cookie": cookie });
}

/** Forgot password: proof of email plus a new password. Signs out every other device. */
export async function resetPassword(ctx, body) {
  const email = normalizeEmail(body.email);
  if (!validPassword(body.password)) return bad(400, "Use a password of 8 to 128 characters.");
  if (!(await consumeProof(ctx, email, "reset", body.token))) return bad(400, "Your email check expired. Start again.");
  const user = await ctx.db.first("SELECT id, email, uses FROM users WHERE email = ?", [email]);
  if (!user) return bad(400, "Your email check expired. Start again.");

  await ctx.db.batch([
    ["UPDATE users SET pw_hash = ? WHERE id = ?", [await hashPassword(body.password, ctx.cfg.pbkdf2Iterations), user.id]],
    ["DELETE FROM sessions WHERE user_id = ?", [user.id]],
  ]);
  return good({ user: publicUser(user) }, { "Set-Cookie": await startSession(ctx, user.id) });
}

let dummyHash = null;
async function dummyVerify(ctx, password) {
  dummyHash ||= await hashPassword("not-a-real-password", ctx.cfg.pbkdf2Iterations);
  await verifyPassword(password, dummyHash);
}

export async function login(ctx, body) {
  const email = normalizeEmail(body.email);
  const password = typeof body.password === "string" ? body.password.slice(0, 128) : "";
  if (!email || !password) return bad(400, "Enter your email and password.");
  if (!(await ctx.db.hit(`login-ip:${ctx.ip}`, 30, 15 * 60e3)) || !(await ctx.db.hit(`login-email:${email}`, 8, 15 * 60e3))) {
    return bad(429, "Too many attempts. Try again in a few minutes.");
  }
  const user = await ctx.db.first("SELECT id, email, uses, pw_hash FROM users WHERE email = ?", [email]);
  const ok = user ? await verifyPassword(password, user.pw_hash) : (await dummyVerify(ctx, password), false);
  if (!ok) return bad(401, "Email or password is not right.");
  return good({ user: publicUser(user) }, { "Set-Cookie": await startSession(ctx, user.id) });
}

export async function logout(ctx, request) {
  const token = parseCookies(request.headers.get("cookie") || "")[COOKIE];
  if (token && /^[a-f0-9]{64}$/.test(token)) await ctx.db.run("DELETE FROM sessions WHERE token_hash = ?", [await sha256(token)]);
  return good({ ok: true }, { "Set-Cookie": cookieValue(ctx.cfg, "", 0) });
}
