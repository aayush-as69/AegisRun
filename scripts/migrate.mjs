#!/usr/bin/env node
// Applies drizzle/*.sql in filename order, once each, inside a transaction per file.
// Usage: DATABASE_URL=... node scripts/migrate.mjs [--check]
//   --check  exit 1 if any migration is pending (CI migration validation), apply nothing.
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pg from "pg";

export async function migrate({ url = process.env.DATABASE_URL, dir = path.resolve(import.meta.dirname, "..", "drizzle"), check = false, log = console.log } = {}) {
  if (!url) throw new Error("DATABASE_URL is required");
  const client = new pg.Client({ connectionString: url, options: "-c TimeZone=UTC" });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS aegis_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamp NOT NULL DEFAULT now())`);
    // Databases created by the old `drizzle-kit push` setup already have the 0000/0001 schema.
    const legacy = (await client.query(`SELECT to_regclass('public.executions') IS NOT NULL AS has`)).rows[0].has;
    const applied = new Map((await client.query(`SELECT name, sha256 FROM aegis_migrations`)).rows.map((r) => [r.name, r.sha256]));
    const files = fs.readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const pending = [];
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), "utf8");
      const sha = crypto.createHash("sha256").update(sql).digest("hex");
      if (applied.has(f)) {
        if (applied.get(f) !== sha) throw new Error(`migration ${f} was modified after being applied (checksum mismatch)`);
        continue;
      }
      pending.push({ f, sql, sha });
    }
    if (check) {
      if (pending.length) log(`pending migrations: ${pending.map((p) => p.f).join(", ")}`);
      return { pending: pending.map((p) => p.f), applied: [] };
    }
    const done = [];
    for (const { f, sql, sha } of pending) {
      await client.query("BEGIN");
      try {
        if (legacy && applied.size === 0 && f.startsWith("0000_")) {
          log(`baseline: ${f} (schema already present)`);
        } else {
          for (const stmt of sql.split("--> statement-breakpoint")) if (stmt.trim()) await client.query(stmt);
          log(`applied: ${f}`);
        }
        await client.query(`INSERT INTO aegis_migrations (name, sha256) VALUES ($1, $2)`, [f, sha]);
        await client.query("COMMIT");
        done.push(f);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${f} failed: ${e.message}`);
      }
    }
    if (!done.length) log("database is up to date");
    return { pending: [], applied: done };
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("migrate.mjs")) {
  const check = process.argv.includes("--check");
  migrate({ check })
    .then((r) => process.exit(check && r.pending.length ? 1 : 0))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
