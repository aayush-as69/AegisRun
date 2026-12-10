import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL;

// All timestamps are UTC end to end: the columns are "timestamp without time zone", so make node-pg read them as UTC
// (type 1114) and write Date values as UTC, and pin each session's TimeZone to UTC for now() defaults. Without this,
// values depend on the TZ of each process and of the database server, and mix when they differ.
pg.types.setTypeParser(1114, (v) => (v === null ? null : new Date(`${v.replace(" ", "T")}Z`)));
pg.defaults.parseInputDatesAsUTC = true;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required (see .env.example)");
}

const globalForDb = globalThis;

export const pool =
  globalForDb.__aegisPgPool ??
  new pg.Pool({
    connectionString: databaseUrl,
    max: Number(process.env.AEGIS_DB_POOL_MAX || 10),
    // Columns are "timestamp without time zone". Pin the session to UTC so values from DB defaults (now()) and values
    // written by Node (always UTC) agree, whatever the server's TimeZone setting is.
    options: "-c TimeZone=UTC",
  });

if (process.env.NODE_ENV !== "production") {
  globalForDb.__aegisPgPool = pool;
}

export const db = drizzle(pool);
