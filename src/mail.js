/**
 * Sends email. Drivers:
 *  - resend:  RESEND_API_KEY is set (production)
 *  - console: no key and not production, prints the email to the server log (local development)
 *  - memory:  MAIL_DRIVER=memory, keeps messages in mailer.outbox (tests)
 */
export function createMailer(config) {
  const driver = config.mailDriver || (config.resendKey ? "resend" : config.isProd ? "none" : "console");
  const outbox = [];

  async function send({ to, subject, text }) {
    if (driver === "memory") { outbox.push({ to, subject, text }); return; }
    if (driver === "console") { console.log(`\n[mail] to=${to}\n[mail] ${subject}\n[mail] ${text}\n`); return; }
    if (driver !== "resend") throw new Error("Email is not configured. Set RESEND_API_KEY.");
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${config.resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: config.mailFrom, to: [to], subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Email provider error ${res.status}`);
  }

  return { send, outbox, driver };
}
