
const INTERVAL_MS = Math.max(1000, Number(process.env.KEEPALIVE_MS || 60000));
const REQUEST_TIMEOUT_MS = Math.min(10000, Math.max(3000, INTERVAL_MS));

const TIME_ZONE = "Africa/Porto-Novo";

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

function getBeninTime() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const hour = Number(parts.find(p => p.type === "hour").value);
  const minute = Number(parts.find(p => p.type === "minute").value);

  return hour * 60 + minute;
}

// Ping autorisé de 07h00 à 23h59, heure du Bénin.
function isDaytime() {
  return getBeninTime() >= 420;
}

function resolveTarget() {
  const explicit = process.env.KEEPALIVE_URL;
  if (explicit) return explicit;

  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, "") + "/ping";
  }

  if (process.env.RENDER_EXTERNAL_HOSTNAME) {
    return "https://" +
      process.env.RENDER_EXTERNAL_HOSTNAME.replace(/\/+$/, "") +
      "/ping";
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
      headers: { "user-agent": "assistant-keepalive/2.0" },
    });

    stats.pings++;
    stats.lastPingAt = new Date().toISOString();
    stats.lastStatus = res.status;
    stats.lastLatencyMs = Date.now() - startedAt;

    if (res.ok) {
      stats.ok++;
      stats.lastOkAt = stats.lastPingAt;
      stats.lastError = null;
      return true;
    }

    stats.errors++;
    stats.lastError = "HTTP " + res.status;
    return false;

  } catch (err) {
    stats.pings++;
    stats.errors++;
    stats.lastPingAt = new Date().toISOString();
    stats.lastLatencyMs = Date.now() - startedAt;
    stats.lastError =
      err?.name === "AbortError" ? "timeout" :
      (err?.message || String(err));

    return false;

  } finally {
    clearTimeout(timeout);
  }
}

function schedule(target) {
  if (!running) return;

  timer = setTimeout(async () => {
    if (!running) return;

    if (isDaytime()) {
      const ok = await pingOnce(target);

      if (stats.pings === 1 || stats.pings % 60 === 0 || !ok) {
        console.log(
          `[keepalive] jour: ping=${stats.pings}` +
          ` ok=${stats.ok} err=${stats.errors}` +
          ` status=${stats.lastStatus ?? "-"}` +
          (stats.lastError ? ` (${stats.lastError})` : "")
        );
      }
    } else {
      console.log("[keepalive] nuit: ping suspendu (00h-07h, Bénin)");
    }

    schedule(target);
  }, INTERVAL_MS);

  if (timer.unref) timer.unref();
}

export function startKeepAlive() {
  const disabled = ["1", "true", "on"].includes(
    String(
      process.env.KEEPALIVE_DISABLED ||
      process.env.DISABLE_KEEPALIVE ||
      ""
    ).toLowerCase()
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

  console.log(
    `[keepalive] programmé de 07h à 00h (Bénin), intervalle ${INTERVAL_MS}ms`
  );

  if (isDaytime()) {
    pingOnce(target).then(ok => {
      if (ok) {
        console.log("[keepalive] premier ping OK");
      } else {
        console.warn("[keepalive] premier ping échoué:", stats.lastError);
      }
      schedule(target);
    });
  } else {
    console.log("[keepalive] démarrage pendant la plage de nuit");
    schedule(target);
  }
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
