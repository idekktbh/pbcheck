/**
 * Thin layer over Cloudflare D1 (SQLite). D1 batch() runs its statements in one transaction.
 * Conditional writes use changes(), which reports the rows touched by the previous statement in the batch.
 */
export function makeDb(d1) {
  const stmt = (sql, params = []) => {
    const s = d1.prepare(sql);
    return params.length ? s.bind(...params) : s;
  };

  const self = {
    first: (sql, params) => stmt(sql, params).first(),
    all: async (sql, params) => (await stmt(sql, params).all()).results,
    run: (sql, params) => stmt(sql, params).run(),
    batch: (list) => d1.batch(list.map(([sql, params]) => stmt(sql, params))),

    /** Sliding-window rate limit, stored in D1 so every Worker instance shares it. */
    async hit(key, limit, windowMs) {
      const now = Date.now();
      const row = await self.first("SELECT COUNT(*) AS n FROM rate_hits WHERE key = ? AND at > ?", [key, now - windowMs]);
      if ((row?.n || 0) >= limit) return false;
      await self.run("INSERT INTO rate_hits (key, at) VALUES (?, ?)", [key, now]);
      if (Math.random() < 0.02) await self.run("DELETE FROM rate_hits WHERE at < ?", [now - 86400e3]);
      return true;
    },

    /** Take one use. Returns false when the balance is already 0. */
    async spend(userId, ref) {
      const res = await self.batch([
        ["UPDATE users SET uses = uses - 1 WHERE id = ? AND uses > 0", [userId]],
        ["INSERT INTO ledger (user_id, delta, reason, ref, created_at) SELECT ?, -1, 'scan', ?, ? WHERE changes() > 0", [userId, ref, Date.now()]],
      ]);
      return res[0].meta.changes === 1;
    },

    /** Add uses (for refunds and similar). */
    credit(userId, n, reason, ref = null) {
      return self.batch([
        ["UPDATE users SET uses = uses + ? WHERE id = ?", [n, userId]],
        ["INSERT INTO ledger (user_id, delta, reason, ref, created_at) VALUES (?, ?, ?, ?, ?)", [userId, n, reason, ref, Date.now()]],
      ]);
    },
  };
  return self;
}
