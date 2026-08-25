import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, q } from "./db.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, "../../../db/migrations");

async function main() {
  await q(`create table if not exists _migration (
             name text primary key, applied_at timestamptz not null default now())`);
  const applied = new Set((await q<{ name: string }>("select name from _migration")).map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();

  for (const f of files) {
    if (applied.has(f)) { console.log(`  = ${f} (already applied)`); continue; }
    const sql = await readFile(path.join(dir, f), "utf8");
    console.log(`  + ${f}`);
    const c = await pool.connect();
    try {
      await c.query(sql);
      await c.query("insert into _migration(name) values($1)", [f]);
    } finally { c.release(); }
  }

  const ts = await q<{ n: string }>(
    "select extname as n from pg_extension where extname='timescaledb'",
  );
  console.log(ts.length ? "timescaledb: ENABLED (hypertables)" : "timescaledb: not installed — plain postgres");
  console.log("migrations done");
  await pool.end();
}

main().catch((e: unknown) => { console.error(e); process.exit(1); });
