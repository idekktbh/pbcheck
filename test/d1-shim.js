/**
 * Test stand-in for Cloudflare D1, built on Node's built-in SQLite.
 * It mirrors the parts of the D1 API the Worker uses: prepare().bind().first()/all()/run() and batch().
 * It is not Cloudflare itself. Live D1 behaviour should still be checked after deploy.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export function makeD1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(fs.readFileSync(path.join(here, "../migrations/0001_init.sql"), "utf8"));

  const prepare = (sql) => {
    let params = [];
    const s = {
      bind(...p) { params = p; return s; },
      async first() { return raw.prepare(sql).get(...params) ?? null; },
      async all() { return { results: raw.prepare(sql).all(...params) }; },
      async run() {
        const info = raw.prepare(sql).run(...params);
        return { success: true, results: [], meta: { changes: Number(info.changes) } };
      },
    };
    return s;
  };

  return {
    prepare,
    async batch(stmts) {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
    raw,
  };
}
