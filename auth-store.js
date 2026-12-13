import * as ns from "@whiskeysockets/baileys";
import { query } from "./db.js";

// Compatible avec les deux formats de Baileys (CommonJS et ESM)
const baileys = { ...ns.default, ...ns };
const { initAuthCreds, proto } = baileys;

const KEY_PREFIX = "baileys:";

function k(type, id) {
  return `${KEY_PREFIX}${type}:${id}`;
}

async function readData(type, id) {
  const r = await query("SELECT value FROM wa_auth WHERE key=$1", [k(type, id)]);
  if (r.rowCount === 0) return null;
  return r.rows[0].value;
}

async function writeData(type, id, value) {
  await query(
    `INSERT INTO wa_auth (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
    [k(type, id), value]
  );
}

async function deleteData(type, id) {
  await query("DELETE FROM wa_auth WHERE key=$1", [k(type, id)]);
}

function reviveBuffers(obj) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "object") {
    if (obj.type === "Buffer" && Array.isArray(obj.data)) {
      return Buffer.from(obj.data);
    }
    if (Array.isArray(obj)) return obj.map(reviveBuffers);
    const out = {};
    for (const [key, val] of Object.entries(obj)) out[key] = reviveBuffers(val);
    return out;
  }
  return obj;
}

export async function usePostgresAuthState() {
  const credsRow = await readData("creds", "main");
  const creds = credsRow ? reviveBuffers(credsRow) : initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            let value = await readData(type, id);
            if (value) {
              value = reviveBuffers(value);
              if (type === "app-state-sync-key") {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            }
          }
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              if (value) tasks.push(writeData(category, id, value));
              else tasks.push(deleteData(category, id));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData("creds", "main", creds);
    },
  };
}

export async function clearAuthState() {
  await query("DELETE FROM wa_auth WHERE key LIKE $1", [`${KEY_PREFIX}%`]);
}
