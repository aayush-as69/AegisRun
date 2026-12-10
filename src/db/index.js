import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required (see .env.example)");
}

const globalForDb = globalThis;

export const pool =
  globalForDb.__aegisPgPool ??
  new pg.Pool({
    connectionString: databaseUrl,
    max: Number(process.env.AEGIS_DB_POOL_MAX || 10),
  });

if (process.env.NODE_ENV !== "production") {
  globalForDb.__aegisPgPool = pool;
}

export const db = drizzle(pool);
