import { query } from "./db.js";

// Instructions modifiables depuis la page /instructions (sans toucher au code)
const KEY = "extra_instructions";
const MAX_LEN = 6000;
let cache = { value: "", at: 0 };
let tableReady = false;

async function ensureTable() {
  if (tableReady) return;
  await query(
    "CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)"
  );
  tableReady = true;
}

export async function getExtraInstructions() {
  if (Date.now() - cache.at < 15000) return cache.value;
  try {
    await ensureTable();
    const r = await query("SELECT value FROM app_settings WHERE key = $1", [KEY]);
    cache = { value: r.rows?.[0]?.value || "", at: Date.now() };
  } catch (err) {
    console.error("lecture instructions", err?.message || err);
  }
  return cache.value;
}

export async function setExtraInstructions(text) {
  const value = String(text || "").replace(/\r\n/g, "\n").trim().slice(0, MAX_LEN);
  await ensureTable();
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3`,
    [KEY, value, new Date().toISOString()]
  );
  cache = { value, at: Date.now() };
  return value;
}

export const INSTRUCTIONS_MAX_LEN = MAX_LEN;

// ---------- Notes envoyées par WhatsApp depuis le numéro de mise à jour ("Ai: ...") ----------
const NOTES_KEY = "ai_notes";
const MAX_NOTES_CHARS = 8000;
const MAX_NOTE_LEN = 1500;
let notesCache = { list: [], at: 0 };

export async function getNotes() {
  if (Date.now() - notesCache.at < 15000) return notesCache.list;
  try {
    await ensureTable();
    const r = await query("SELECT value FROM app_settings WHERE key = $1", [NOTES_KEY]);
    const raw = r.rows?.[0]?.value;
    notesCache = { list: raw ? JSON.parse(raw) : [], at: Date.now() };
  } catch (err) {
    console.error("lecture notes", err?.message || err);
  }
  return notesCache.list;
}

async function saveNotes(list) {
  await ensureTable();
  const value = JSON.stringify(list);
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3`,
    [NOTES_KEY, value, new Date().toISOString()]
  );
  notesCache = { list, at: Date.now() };
}

export async function addNote(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_LEN);
  if (!clean) return null;
  let list = [...(await getNotes()), { text: clean, at: new Date().toISOString() }];
  // Si trop long, les plus anciennes notes sont retirées
  while (list.length > 1 && list.reduce((n, x) => n + x.text.length, 0) > MAX_NOTES_CHARS) list.shift();
  await saveNotes(list);
  return list.length;
}

export async function removeNote(n) {
  const list = [...(await getNotes())];
  if (!Number.isInteger(n) || n < 1 || n > list.length) return null;
  const [gone] = list.splice(n - 1, 1);
  await saveNotes(list);
  return gone;
}

export async function getNotesText() {
  const list = await getNotes();
  return list.map((x, i) => `${i + 1}. ${x.text}`).join("\n");
}

// ---------- Stockage clé/valeur générique ----------
export async function getKV(key) {
  await ensureTable();
  const r = await query("SELECT value FROM app_settings WHERE key = $1", [key]);
  return r.rows?.[0]?.value ?? null;
}

export async function setKV(key, value) {
  await ensureTable();
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3`,
    [key, String(value), new Date().toISOString()]
  );
}

export async function delKV(key) {
  await ensureTable();
  await query("DELETE FROM app_settings WHERE key = $1", [key]);
}
