/** Crypto and input helpers built on Web Crypto, which Cloudflare Workers provides. No Node modules. */
const enc = new TextEncoder();

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
function fromHex(h) {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}

/** Six digits. The modulo bias over 2^32 is negligible for a 10-minute code. */
export function randomDigits() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, "0");
}

export async function sha256(s) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

export async function hmac(secret, s) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(s)));
}

/** Constant-time string compare for equal-length hex strings. */
export function timingEq(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256));
}

/** Stores the iteration count with the hash, so the cost can be raised later without breaking old passwords. */
export async function hashPassword(password, iterations) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return `pbkdf2$${iterations}$${hex(salt)}$${hex(await derive(password, salt, iterations))}`;
}

export async function verifyPassword(password, stored) {
  const [alg, it, saltHex, keyHex] = String(stored).split("$");
  if (alg !== "pbkdf2" || !keyHex || !Number(it)) return false;
  return timingEq(hex(await derive(password, fromHex(saltHex), Number(it))), keyHex);
}

export function normalizeEmail(raw) {
  const e = String(raw || "").trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e)) return null;
  return e;
}

export function validPassword(pw) {
  return typeof pw === "string" && pw.length >= 8 && pw.length <= 128;
}
