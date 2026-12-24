import { tauriInvoke } from "./shared.js";

const FPS_WINDOW_MS = 4000;
const FPS_STALE_MS = 1500;
const FPS_BURST_MS = 1000;
const FPS_IDLE_MS = 4000;
const PUBLISH_MS = 250;
const STATS_MS = 2000;
const MAX_FPS = 240;
const MB = 1024 * 1024;
const GB = 1024 * MB;

const bytesWhole = (n) => {
  if (n < 1024) return `${n} B`;
  if (n < MB) return `${Math.round(n / 1024)} KB`;
  if (n < GB) return `${Math.round(n / MB)} MB`;
  return `${Math.round(n / GB)} GB`;
};

const memCompact = (n) => (n < GB ? `${Math.round(n / MB)}M` : `${Math.round(n / GB)}G`);

const formatUptime = (secs) => {
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const rest = secs % 60;
  if (days) return `${days}d ${hours}h ${mins}m`;
  if (hours) return `${hours}h ${mins}m ${rest}s`;
  return mins ? `${mins}m ${rest}s` : `${rest}s`;
};

export function initTelemetry() {
  const wrap = document.querySelector(".jx-telemetry");
  const trigger = document.getElementById("telemetry");
  if (!wrap || !trigger) return;

  const fields = {};
  for (const node of wrap.querySelectorAll("[data-t]")) {
    (fields[node.dataset.t] ??= []).push(node);
  }
  const show = (key, text) => {
    for (const node of fields[key] ?? []) {
      if (node.textContent !== text) node.textContent = text;
    }
  };

  let samples = [];
  let lastFrame = null;
  let lastPublish = 0;
  let burstStartedAt = 0;
  let frameId = null;
  let burstTimer = null;
  let statsTimer = null;
  let hovering = false;
  let focused = false;

  const inspecting = () => (hovering || focused) && wrap.dataset.dismissed !== "true";

  const publishFps = (now) => {
    while (samples.length && samples[0].at < now - FPS_WINDOW_MS) samples.shift();
    if (!samples.length) return;
    const avg = Math.round(samples.reduce((sum, item) => sum + item.fps, 0) / samples.length);
    const low = Math.round(samples.reduce((min, item) => Math.min(min, item.fps), Infinity));
    show("fps", String(avg));
    show("fpsAvg", String(avg));
    show("fpsLow", String(low));
  };

  const stopFrames = () => {
    if (frameId != null) window.cancelAnimationFrame(frameId);
    frameId = null;
    lastFrame = null;
  };

  const scheduleBurst = () => {
    if (burstTimer != null || document.hidden || inspecting()) return;
    burstTimer = setTimeout(() => {
      burstTimer = null;
      if (!document.hidden) startFrames();
    }, FPS_IDLE_MS);
  };

  const tick = (now) => {
    if (lastFrame != null && now - lastFrame < FPS_STALE_MS) {
      const frameMs = now - lastFrame;
      if (frameMs > 0) samples.push({ at: now, fps: Math.min(MAX_FPS, 1000 / frameMs) });
    }
    lastFrame = now;
    if (now - lastPublish >= PUBLISH_MS) {
      lastPublish = now;
      publishFps(now);
    }
    if (!inspecting() && now - burstStartedAt >= FPS_BURST_MS) {
      publishFps(now);
      stopFrames();
      scheduleBurst();
      return;
    }
    frameId = window.requestAnimationFrame(tick);
  };

  const startFrames = () => {
    clearTimeout(burstTimer);
    burstTimer = null;
    if (frameId != null) return;
    lastFrame = null;
    lastPublish = 0;
    burstStartedAt = performance.now();
    frameId = window.requestAnimationFrame(tick);
  };

  const syncInspecting = () => {
    if (document.hidden) return;
    if (inspecting()) startFrames();
  };

  const readStats = async () => {
    try {
      const st = await tauriInvoke("runtime_stats");
      show("cpu", `${Math.round(st.cpuPercent)}%`);
      show("mem", memCompact(st.memoryBytes));
      show("memory", bytesWhole(st.memoryBytes));
      show("virtual", bytesWhole(st.virtualBytes));
      show("threads", st.threads > 0 ? st.threads.toLocaleString("en-US") : "Unavailable");
      show("uptime", formatUptime(st.uptimeSecs));
      show("read", bytesWhole(st.readBytes));
      show("write", bytesWhole(st.writeBytes));
    } catch {
      show("mem", "--");
    }
  };

  const start = () => {
    startFrames();
    if (statsTimer == null) {
      readStats();
      statsTimer = setInterval(readStats, STATS_MS);
    }
  };

  const stop = () => {
    stopFrames();
    clearTimeout(burstTimer);
    burstTimer = null;
    samples = [];
    clearInterval(statsTimer);
    statsTimer = null;
  };

  wrap.addEventListener("pointerenter", () => {
    hovering = true;
    syncInspecting();
  });
  wrap.addEventListener("pointerleave", () => {
    hovering = false;
    if (!focused) delete wrap.dataset.dismissed;
  });
  wrap.addEventListener("focusin", () => {
    focused = true;
    syncInspecting();
  });
  wrap.addEventListener("focusout", (e) => {
    if (wrap.contains(e.relatedTarget)) return;
    focused = false;
    if (!hovering) delete wrap.dataset.dismissed;
  });
  trigger.addEventListener("click", () => {
    delete wrap.dataset.dismissed;
    syncInspecting();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!hovering && !focused) return;
    wrap.dataset.dismissed = "true";
  });

  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
  if (!document.hidden) start();
}
