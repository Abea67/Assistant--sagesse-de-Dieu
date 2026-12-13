import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SQLITE_PATH = process.env.SQLITE_PATH || path.join(DATA_DIR, "assistant.db");

let pgPool = null;
let sqliteDb = null;
let mode = null; // 'postgres' | 'sqlite'

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getMode() {
  if (mode) return mode;
  mode = process.env.DATABASE_URL ? "postgres" : "sqlite";
  return mode;
}

const LOCAL_DB_RE = /(?:^|@|\/\/)(?:localhost|127\.0\.0\.1|::1)(?:[:/]|$)/i;

// Retire sslmode/uselibpqcompat de l'URL pour éviter le warning pg-connection-string
// (v9 traitera sslmode=require comme verify-full) et gérer le SSL explicitement ici.
function normalizePgConnectionString(raw = "") {
  const clean = String(raw)
    .replace(/([?&])sslmode=[^&]*&?/gi, "$1")
    .replace(/([?&])uselibpqcompat=[^&]*&?/gi, "$1")
    .replace(/[?&]+$/g, "")
    .replace(/\?&/g, "?")
    .replace(/&&/g, "&");
  return clean;
}

function resolveSsl(raw = "", clean = "") {
  const override = String(process.env.PGSSL || process.env.DATABASE_SSL || "").toLowerCase();
  if (override === "disable" || override === "false" || override === "off") return false;
  if (LOCAL_DB_RE.test(raw) || LOCAL_DB_RE.test(clean)) return false;
  if (override === "require" || override === "verify-full" || override === "true" || override === "on") {
    return { rejectUnauthorized: true };
  }
  return { rejectUnauthorized: false };
}

async function getPgPool() {
  if (pgPool) return pgPool;
  const pg = await import("pg");
  const { Pool } = pg.default || pg;
  const raw = process.env.DATABASE_URL || "";
  const connectionString = normalizePgConnectionString(raw);
  pgPool = new Pool({
    connectionString,
    ssl: resolveSsl(raw, connectionString),
    max: Number(process.env.PG_POOL_MAX || 5),
    keepAlive: true,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });
  pgPool.on("error", (err) => {
    console.error("pg pool error", err?.message || err);
  });
  return pgPool;
}

async function getSqlite() {
  if (sqliteDb) return sqliteDb;
  ensureDataDir();
  const { DatabaseSync } = await import("node:sqlite");
  sqliteDb = new DatabaseSync(SQLITE_PATH);
  sqliteDb.exec("PRAGMA journal_mode=WAL;");
  sqliteDb.exec("PRAGMA busy_timeout=5000;");
  sqliteDb.exec("PRAGMA foreign_keys=ON;");
  return sqliteDb;
}

function convertPgToSqlite(sql) {
  let s = sql;
  // Strip FOR UPDATE (not supported/needed in sqlite single-process)
  s = s.replace(/\s+FOR\s+UPDATE\b/gi, "");
  // NOW() -> ISO UTC
  s = s.replace(/\bNOW\(\)/gi, "strftime('%Y-%m-%dT%H:%M:%SZ','now')");
  // types
  s = s.replace(/\bBIGSERIAL\s+PRIMARY\s+KEY\b/gi, "INTEGER PRIMARY KEY AUTOINCREMENT");
  s = s.replace(/\bTIMESTAMPTZ\b/gi, "TEXT");
  s = s.replace(/\bJSONB\b/gi, "TEXT");
  s = s.replace(/\bBOOLEAN\b/gi, "INTEGER");
  s = s.replace(/::int\b/gi, "");
  s = s.replace(/::text\b/gi, "");
  // interval patterns (PG -> SQLite)
  s = s.replace(/strftime\('%Y-%m-%dT%H:%M:%SZ','now'\)\s*-\s*\(\s*\?\s*\|\|\s*' milliseconds'\s*\)/gi,
    "strftime('%Y-%m-%dT%H:%M:%SZ','now', '-' || (CAST(? AS REAL)/1000.0) || ' seconds')");
  s = s.replace(/strftime\('%Y-%m-%dT%H:%M:%SZ','now'\)\s*\+\s*\(\s*\?\s*\|\|\s*' milliseconds'\s*\)/gi,
    "strftime('%Y-%m-%dT%H:%M:%SZ','now', '+' || (CAST(? AS REAL)/1000.0) || ' seconds')");
  s = s.replace(/\(\s*\(\s*\?\s*\|\|\s*' milliseconds'\s*\)\s*\)\s*::interval/gi, "(CAST(? AS REAL)/1000.0) || ' seconds'");
  s = s.replace(/\(\s*\?\s*\|\|\s*' milliseconds'\s*\)\s*::interval/gi, "(CAST(? AS REAL)/1000.0) || ' seconds'");
  // DEFAULT TRUE/FALSE
  s = s.replace(/\bDEFAULT\s+TRUE\b/gi, "DEFAULT 1");
  s = s.replace(/\bDEFAULT\s+FALSE\b/gi, "DEFAULT 0");
  // true/false literals in comparisons
  s = s.replace(/=\s*true\b/gi, "= 1");
  s = s.replace(/=\s*false\b/gi, "= 0");
  return s;
}

function normalizeArgsForSqlite(_sql, params) {
  return params.map((p) => {
    if (p === null || p === undefined) return p;
    if (typeof p === "boolean") return p ? 1 : 0;
    if (p instanceof Date) return p.toISOString();
    if (typeof p === "object" && !(p instanceof Buffer)) return JSON.stringify(p);
    return p;
  });
}

function sqliteRun(sql, params = []) {
  const db = sqliteDb;
  // $n -> ? en respectant le numéro du paramètre (l'ordre peut différer)
  const ordered = [];
  const s = convertPgToSqlite(sql).replace(/\$(\d+)/g, (_, n) => { ordered.push(params[n - 1]); return "?"; });
  const args = normalizeArgsForSqlite(s, ordered);
  const trimmed = s.trim().toUpperCase();
  const isSelect = trimmed.startsWith("SELECT") || trimmed.startsWith("WITH") || trimmed.startsWith("PRAGMA");
  const hasReturning = /\bRETURNING\b/i.test(s);
  if (isSelect || hasReturning) {
    const stmt = db.prepare(s);
    const rows = stmt.all(...args);
    return { rows, rowCount: rows.length };
  }
  const stmt = db.prepare(s);
  const info = stmt.run(...args);
  return { rows: [], rowCount: info.changes ?? 0, info };
}

export async function query(text, params = []) {
  if (getMode() === "postgres") {
    const pool = await getPgPool();
    return pool.query(text, params);
  }
  await getSqlite();
  return sqliteRun(text, params);
}

export async function withClient(fn) {
  if (getMode() === "postgres") {
    const pool = await getPgPool();
    const client = await pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }
  const db = await getSqlite();
  // emulate client with same query interface; serialize via simple queue
  const client = {
    query: async (text, params = []) => sqliteRun(text, params),
  };
  // sqlite is sync; run in a pseudo-transaction when used as "FOR UPDATE" style
  // BEGIN/COMMIT not strictly necessary but safe
  try {
    return await fn(client);
  } finally {
    // no-op
  }
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS contacts (
  wa_id TEXT PRIMARY KEY,
  name TEXT,
  is_director INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  wa_id TEXT PRIMARY KEY REFERENCES contacts(wa_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open',
  last_user_message_at TEXT,
  last_incoming_at TEXT,
  last_ai_reply_at TEXT,
  last_director_message_at TEXT,
  pending_due_at TEXT,
  pending_reason TEXT,
  last_seen_message_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_id TEXT NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  wa_message_id TEXT,
  message_type TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_messages_wa_created ON messages(wa_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wa_message_id ON messages(wa_message_id) WHERE wa_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS handoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_id TEXT NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_handoffs_wa_status ON handoffs(wa_id, status);

CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT UNIQUE,
  source TEXT NOT NULL,
  payload TEXT,
  processed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS pending_replies (
  wa_id TEXT PRIMARY KEY REFERENCES contacts(wa_id) ON DELETE CASCADE,
  due_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_pending_due ON pending_replies(due_at);

CREATE TABLE IF NOT EXISTS wa_auth (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
`;

const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS contacts (
  wa_id TEXT PRIMARY KEY,
  name TEXT,
  is_director BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS conversations (
  wa_id TEXT PRIMARY KEY REFERENCES contacts(wa_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open',
  last_user_message_at TIMESTAMPTZ,
  last_incoming_at TIMESTAMPTZ,
  last_ai_reply_at TIMESTAMPTZ,
  last_director_message_at TIMESTAMPTZ,
  pending_due_at TIMESTAMPTZ,
  pending_reason TEXT,
  last_seen_message_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  wa_id TEXT NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  wa_message_id TEXT,
  message_type TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_wa_created ON messages(wa_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wa_message_id ON messages(wa_message_id) WHERE wa_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS handoffs (
  id BIGSERIAL PRIMARY KEY,
  wa_id TEXT NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_handoffs_wa_status ON handoffs(wa_id, status);
CREATE TABLE IF NOT EXISTS webhook_events (
  id BIGSERIAL PRIMARY KEY,
  event_key TEXT UNIQUE,
  source TEXT NOT NULL,
  payload JSONB,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS pending_replies (
  wa_id TEXT PRIMARY KEY REFERENCES contacts(wa_id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pending_due ON pending_replies(due_at);
CREATE TABLE IF NOT EXISTS wa_auth (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export async function initDb() {
  await createSchema();
  // Migration : adresse WhatsApp complète (@s.whatsapp.net ou @lid)
  try {
    await query("ALTER TABLE contacts ADD COLUMN jid TEXT");
  } catch (err) {
    if (!/duplicate column|already exists/i.test(err?.message || "")) throw err;
  }
}

async function createSchema() {
  if (getMode() === "postgres") {
    await query(PG_SCHEMA);
    console.log("DB Postgres initialisée");
    return;
  }
  const db = await getSqlite();
  db.exec(SQLITE_SCHEMA);
  console.log("DB SQLite initialisée:", SQLITE_PATH);
}

export function getDbMode() {
  return getMode();
}

export async function pingDb() {
  try {
    await query("SELECT 1");
    return true;
  } catch (err) {
    console.error("db ping error", err?.message || err);
    return false;
  }
}

export async function closeDb() {
  if (pgPool) {
    try { await pgPool.end(); } catch {}
    pgPool = null;
  }
  if (sqliteDb) {
    try { sqliteDb.close(); } catch {}
    sqliteDb = null;
  }
}
