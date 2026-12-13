// Robot "keep-alive" : envoie un ping HTTP régulier à l'URL publique du service
// pour empêcher l'instance gratuite Render de se mettre en veille (spin-down)
// après ~15 min d'inactivité. Le ping part du serveur lui-même : il continue
// même si le téléphone du propriétaire est éteint.
//
// Variables d'environnement :
//   KEEPALIVE_MS        intervalle en ms (défaut 60000 ; 1000 = chaque seconde)
//   KEEPALIVE_URL       URL complète à pinger (sinon RENDER_EXTERNAL_URL + /ping)
//   KEEPALIVE_DISABLED  "1" pour désactiver
//
// Remarque : un ping toutes les 60s suffit largement (seuil Render = 15 min).
// Pinger chaque seconde fonctionne mais génère beaucoup de requêtes inutiles.

const INTERVAL_MS = Math.max(1000, Number(process.env.KEEPALIVE_MS || 60000));
const REQUEST_TIMEOUT_MS = Math.min(10000, Math.max(3000, INTERVAL_MS));

const stats = {
  enabled: false,
  target: null,
  intervalMs: INTERVAL_MS,
  pings: 0,
  ok: 0,
  errors: 0,
  lastPingAt: null,
  lastOkAt: null,
  lastStatus: null,
  lastError: null,
  lastLatencyMs: null,
};

let timer = null;
let running = false;

function resolveTarget() {
  const explicit = process.env.KEEPALIVE_URL;
  if (explicit) return explicit;
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, "") + "/ping";
  }
  if (process.env.RENDER_EXTERNAL_HOSTNAME) {
    return "https://" + process.env.RENDER_EXTERNAL_HOSTNAME.replace(/\/+$/, "") + "/ping";
  }
  const port = Number(process.env.PORT || 10000);
  return `http://127.0.0.1:${port}/ping`;
}

async function pingOnce(target) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    const res = await fetch(target, {
      method: "GET",
      signal: controller.signal,
      cache: "no-store",
      headers: { "user-agent": "assistant-keepalive/1.0" },
    });
    stats.pings += 1;
    stats.lastPingAt = new Date().toISOString();
    stats.lastStatus = res.status;
    stats.lastLatencyMs = Date.now() - startedAt;
    if (res.ok) {
      stats.ok += 1;
      stats.lastOkAt = stats.lastPingAt;
      stats.lastError = null;
      return true;
    }
    stats.errors += 1;
    stats.lastError = "HTTP " + res.status;
    return false;
  } catch (err) {
    stats.pings += 1;
    stats.errors += 1;
    stats.lastPingAt = new Date().toISOString();
    stats.lastLatencyMs = Date.now() - startedAt;
    stats.lastError = err?.name === "AbortError" ? "timeout" : (err?.message || String(err));
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function schedule(target) {
  if (!running) return;
  timer = setTimeout(async () => {
    const ok = await pingOnce(target);
    if (stats.pings === 1 || stats.pings % 60 === 0 || !ok) {
      console.log(
        `[keepalive] ping=${stats.pings} ok=${stats.ok} err=${stats.errors}` +
        ` status=${stats.lastStatus ?? "-"} lat=${stats.lastLatencyMs ?? "-"}ms` +
        (stats.lastError ? ` (${stats.lastError})` : "")
      );
    }
    schedule(target);
  }, INTERVAL_MS);
  if (timer.unref) timer.unref();
}

export function startKeepAlive() {
  const disabled = ["1", "true", "on"].includes(
    String(process.env.KEEPALIVE_DISABLED || process.env.DISABLE_KEEPALIVE || "").toLowerCase()
  );
  if (disabled) {
    console.log("[keepalive] désactivé par variable d'environnement");
    return;
  }
  if (running) return;
  running = true;
  const target = resolveTarget();
  stats.enabled = true;
  stats.target = target;
  console.log(`[keepalive] démarré -> ${target} toutes les ${INTERVAL_MS}ms`);
  pingOnce(target).then((ok) => {
    if (!ok) console.warn("[keepalive] premier ping échoué:", stats.lastError);
    else console.log("[keepalive] premier ping OK");
    schedule(target);
  });
}

export function stopKeepAlive() {
  running = false;
  stats.enabled = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export function getKeepAliveStatus() {
  return { ...stats };
}
