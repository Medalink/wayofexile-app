import { h, finite, compact, num, errorText, tauriInvoke, pageButton, fmtDateTime } from "./shared.js";
import { primaryDpsOf } from "./group.js";

const INITIAL = 5;
const PAGE = 20;
const CHANGES_DELAY_MS = 180;
const RETRY_ID = "gr-history-retry";
const W = 300;
const H = 100;
const PAD_X = 8;
const PAD_Y = 12;
const SVG_NS = "http://www.w3.org/2000/svg";

const $ = (id) => document.getElementById(id);

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(key, String(value));
  }
  return node;
}

const RESISTS = [["fireRes", "Fire"], ["coldRes", "Cold"], ["lightningRes", "Lightning"]];

function lowestRes(numbers) {
  let low = null;
  for (const [key, name] of RESISTS) {
    const value = numbers?.[key];
    if (finite(value) && (!low || value < low.value)) low = { value, name };
  }
  return low;
}

function dpsKindOf(numbers) {
  if (!numbers) return null;
  if (finite(numbers.fullDps) && numbers.fullDps > 0) return "full";
  if (finite(numbers.combinedDps) && numbers.combinedDps > 0) return "combined";
  return null;
}

function dpsMeasureDiffers(a, b) {
  const kindA = dpsKindOf(a);
  const kindB = dpsKindOf(b);
  if (!kindA || !kindB) return false;
  return kindA !== kindB || (a.dpsMetricLabel || "").trim() !== (b.dpsMetricLabel || "").trim();
}

const pct = (value) => `${Math.round(value)}%`;

const METRICS = [
  {
    key: "dps",
    title: "DPS",
    value: (item) => {
      const value = item.numbers ? primaryDpsOf(item.numbers) : null;
      return finite(value) && value > 0 ? value : null;
    },
    fmt: compact,
  },
  { key: "ehp", title: "Effective HP", value: (item) => item.numbers?.ehp ?? null, fmt: compact },
  { key: "life", title: "Life", value: (item) => item.numbers?.life ?? null, fmt: num },
  { key: "es", title: "Energy shield", value: (item) => item.numbers?.energyShield ?? null, fmt: num, onlyWhenAny: true },
  { key: "res", title: "Lowest resistance", value: (item) => lowestRes(item.numbers)?.value ?? null, fmt: pct, detail: (item) => lowestRes(item.numbers)?.name ?? "" },
  { key: "level", title: "Level", value: (item) => (finite(item.level) ? item.level : null), fmt: String, plain: true },
];

function valueText(metric, item) {
  const value = metric.value(item);
  if (!finite(value)) return "-";
  return metric.detail ? `${metric.detail(item)} ${metric.fmt(value)}` : metric.fmt(value);
}

function valueNode(metric, item) {
  const value = metric.value(item);
  if (!finite(value) || !metric.detail) return valueText(metric, item);
  return [h("span", { class: "hs-detail" }, metric.detail(item)), " ", metric.fmt(value)];
}

function differences(prev, cur) {
  const a = prev?.numbers;
  const b = cur?.numbers;
  if (!a || !b) return null;
  const out = [];
  const skillA = a.activeSkillName || `group ${a.mainSocketGroup}`;
  const skillB = b.activeSkillName || `group ${b.mainSocketGroup}`;
  if (skillA !== skillB) out.push("other main skill");
  if (a.weaponSet !== b.weaponSet) out.push("other weapon set");
  if ((a.bossMode || "") !== (b.bossMode || "")) out.push("other boss setting");
  if (a.runtimeVersion !== b.runtimeVersion) out.push(`PoB2 ${b.runtimeVersion || "version unknown"}`);
  return out;
}

function joined(metric, prev, cur) {
  if (metric.plain) return true;
  if (differences(prev, cur)?.length !== 0) return false;
  if (metric.key === "dps" && dpsMeasureDiffers(prev?.numbers, cur?.numbers)) return false;
  return true;
}

const ORIGIN = {
  code: () => "Pasted PoB2 code",
  xml: () => "Pasted PoB2 XML",
  link: (host) => (host ? `Loaded from ${host}` : "Loaded from a link"),
  refresh: (host) => (host ? `Refreshed from ${host}` : "Refreshed"),
  auto_refresh: (host) => (host ? `Refreshed from ${host} after a level-up` : "Refreshed after a level-up"),
  local_file: () => "Accepted PoB2 file",
  before_history: () => "Loaded before history was kept",
};

function originText(item) {
  return (ORIGIN[item.origin] ?? (() => "Loaded"))(item.page?.host ?? "");
}

const classOf = (item) => item.ascendancy || item.className || "";

function fmtDate(ms) {
  if (!finite(ms) || ms <= 0) return "-";
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function signed(metric, diff) {
  const sign = diff > 0 ? "+" : "\u2212";
  return `${sign}${metric.fmt(Math.abs(diff))}`;
}

function deltaNode(metric, diff) {
  if (metric.fmt(Math.abs(diff)) === metric.fmt(0)) return h("span", { class: "hs-same" }, "same");
  const up = diff > 0;
  return h("span", { class: up ? "hs-up" : "hs-down" },
    h("span", { "aria-hidden": "true" }, up ? "\u25B2 " : "\u25BC "),
    signed(metric, diff));
}

function arrow() {
  return [h("span", { "aria-hidden": "true" }, " \u2192 "), h("span", { class: "sd-sr-only" }, " to ")];
}

function joinNames(list) {
  return list.join(", ");
}

function nameLines(label, change) {
  const parts = [];
  if (change?.added?.length) parts.push(`added ${joinNames(change.added)}`);
  if (change?.removed?.length) parts.push(`removed ${joinNames(change.removed)}`);
  if (!parts.length) return [];
  const text = parts.join("; ");
  return [[label, text.charAt(0).toUpperCase() + text.slice(1)]];
}

function changeRows(set) {
  const rows = [];
  for (const gear of set.gear ?? []) {
    if (gear.swapped) rows.push([gear.slot, "Swapped"]);
    else if (gear.before && gear.after) {
      const details = [];
      if (gear.newMods) details.push("new mods");
      if (gear.beforeQuality != null && gear.afterQuality != null) {
        details.push(`quality ${gear.beforeQuality} to ${gear.afterQuality}`);
      }
      if (details.length) rows.push([gear.slot, `${gear.after}, ${details.join(", ")}`]);
      else rows.push([gear.slot, [gear.before, ...arrow(), gear.after]]);
    } else if (gear.after) rows.push([gear.slot, `Added ${gear.after}`]);
    else rows.push([gear.slot, `Removed ${gear.before}`]);
  }
  rows.push(...nameLines("Skills", set.skills));
  for (const skill of set.skillChanges ?? []) {
    const parts = [];
    if (skill.afterLevels.length) parts.push(`${skill.beforeLevels.length + skill.afterLevels.length > 2 ? "levels" : "level"} ${joinNames(skill.beforeLevels)} to ${joinNames(skill.afterLevels)}`);
    if (skill.afterQualities.length) parts.push(`quality ${joinNames(skill.beforeQualities)} to ${joinNames(skill.afterQualities)}`);
    if (parts.length) rows.push(["Skills", `${skill.skill} ${parts.join(", ")}`]);
  }
  const supports = set.supports ?? {};
  const supportText = [
    ...(supports.added ?? []).map((pair) => `added ${pair.support} to ${pair.skill}`),
    ...(supports.removed ?? []).map((pair) => `removed ${pair.support} from ${pair.skill}`),
  ].join("; ");
  if (supportText) rows.push(["Supports", supportText.charAt(0).toUpperCase() + supportText.slice(1)]);
  const passives = set.passives ?? {};
  const counts = [
    passives.added ? `${passives.added} added` : null,
    passives.removed ? `${passives.removed} removed` : null,
    passives.attributesChanged
      ? `${passives.attributesChanged} ${passives.attributesChanged === 1 ? "attribute" : "attributes"} changed`
      : null,
    passives.weaponSetChanged ? `${passives.weaponSetChanged} moved to another weapon set` : null,
  ].filter(Boolean);
  if (counts.length) rows.push(["Passives", counts.join(", ")]);
  rows.push(...nameLines("Notables", passives.notables));
  rows.push(...nameLines("Keystones", passives.keystones));
  rows.push(...nameLines("Ascendancy", passives.ascendancy));
  return rows;
}

export function createHistory({ onError }) {
  const panel = $("gr-history");
  const meta = $("gr-history-meta");
  const chartsHost = $("gr-history-charts");
  const log = $("gr-history-log");
  const more = $("gr-history-more");
  const live = $("gr-history-live");

  let items = [];
  let changes = new Map();
  let failedChanges = new Set();
  let shown = INITIAL;
  let selected = null;
  let loadedSig = null;
  let failedSig = null;
  let loadedChar = null;
  let revision = 0;
  let token = 0;
  let lastSnap = null;
  let failed = "";
  let chrono = [];
  let charts = [];
  let fetching = new Set();
  let changesTimer = null;
  let dropped = false;

  more.addEventListener("click", () => {
    const first = shown;
    shown += PAGE;
    renderLog();
    loadChanges();
    log.querySelector(`li:nth-child(${first + 1}) .hs-pick`)?.focus();
  });

  function cancelChangesTimer() {
    if (changesTimer != null) {
      clearTimeout(changesTimer);
      changesTimer = null;
    }
  }

  function scheduleChanges() {
    cancelChangesTimer();
    changesTimer = setTimeout(() => {
      changesTimer = null;
      loadChanges();
    }, CHANGES_DELAY_MS);
  }

  function reset() {
    cancelChangesTimer();
    items = [];
    changes = new Map();
    failedChanges = new Set();
    shown = INITIAL;
    selected = null;
    loadedSig = null;
    failedSig = null;
    failed = "";
    fetching = new Set();
    chrono = [];
    charts = [];
    meta.textContent = "";
    live.textContent = "";
    chartsHost.hidden = true;
    chartsHost.replaceChildren();
    log.replaceChildren();
    more.hidden = true;
    panel.hidden = true;
    token += 1;
  }

  function shownIds() {
    const ids = items.slice(0, shown).map((item) => item.id);
    if (selected && !ids.includes(selected) && items.some((item) => item.id === selected)) ids.push(selected);
    return ids;
  }

  function leave() {
    cancelChangesTimer();
    live.textContent = "";
    if (dropped) return;
    chartsHost.replaceChildren();
    log.replaceChildren();
    charts = [];
    dropped = true;
  }

  function visible() {
    return document.body.dataset.view === "gear";
  }

  function currentSig() {
    if (!lastSnap) return null;
    return JSON.stringify([lastSnap.activeCharacter ?? "", lastSnap.snapshotHistoryCount ?? 0, lastSnap.characterPage?.url ?? "", revision]);
  }

  function update(snap) {
    if (snap) lastSnap = snap;
    if (!lastSnap || !visible()) return;
    const returning = dropped;
    const charKey = lastSnap.activeCharacter ?? "";
    if (charKey !== loadedChar) {
      reset();
      loadedChar = charKey;
    }
    const count = lastSnap.snapshotHistoryCount ?? 0;
    if (!count) {
      if (items.length || loadedSig !== null || failed) reset();
      dropped = false;
      panel.hidden = true;
      return;
    }
    const sig = currentSig();
    if (returning) {
      if (failed) failedSig = null;
      if (failedChanges.size) failedChanges.clear();
    }
    if (failed && sig === failedSig) {
      if (returning) render();
      return;
    }
    if (sig === loadedSig) {
      if (returning && items.length) {
        render();
        loadChanges();
      }
      return;
    }
    loadedSig = sig;
    load(sig);
  }

  function changed() {
    revision += 1;
    failedSig = null;
    update(null);
  }

  async function load(sig = currentSig()) {
    const mine = ++token;
    loadedSig = sig;
    let list;
    try {
      list = await tauriInvoke("snapshot_history", {});
    } catch (err) {
      if (mine !== token) return;
      loadedSig = null;
      failedSig = sig;
      failed = errorText(err);
      items = [];
      render();
      return;
    }
    if (mine !== token) return;
    failed = "";
    failedSig = null;
    const wasNewest = selected === items[0]?.id;
    items = Array.isArray(list) ? list : [];
    if (!items.some((item) => item.id === selected) || wasNewest) selected = items[0]?.id ?? null;
    const keep = new Set(shownIds());
    for (const id of changes.keys()) if (!keep.has(id)) changes.delete(id);
    for (const id of failedChanges) if (!keep.has(id)) failedChanges.delete(id);
    render();
    await loadChanges();
  }

  async function loadChanges() {
    const ids = shownIds().filter((id) => !changes.has(id) && !fetching.has(id) && !failedChanges.has(id));
    if (!ids.length) return;
    const mine = token;
    const asked = fetching;
    for (const id of ids) asked.add(id);
    let got;
    try {
      got = await tauriInvoke("snapshot_history_changes", { ids });
    } catch (err) {
      if (mine === token) {
        for (const id of ids) failedChanges.add(id);
        onError(errorText(err));
        renderLog();
      }
      return;
    } finally {
      for (const id of ids) asked.delete(id);
    }
    if (mine !== token) return;
    const seen = new Set();
    for (const entry of got ?? []) {
      seen.add(entry.id);
      failedChanges.delete(entry.id);
      changes.set(entry.id, entry);
    }
    for (const id of ids) {
      if (!seen.has(id)) failedChanges.add(id);
    }
    renderLog();
  }

  function render() {
    if (!visible()) {
      leave();
      return;
    }
    dropped = false;
    if (failed) {
      panel.hidden = false;
      meta.textContent = "";
      chartsHost.hidden = true;
      chartsHost.replaceChildren();
      more.hidden = true;
      const retrying = document.activeElement?.id === RETRY_ID;
      const retry = h("button", {
        class: "sd-btn sd-btn-sm",
        type: "button",
        id: RETRY_ID,
        onclick: () => {
          failedSig = null;
          failed = "";
          load(currentSig());
        },
      }, "Try again");
      log.replaceChildren(
        h("li", { class: "hs-entry", role: "alert" },
          h("div", { class: "hs-error-row" },
            h("p", { class: "hs-note" }, `History not available: ${failed}`),
            retry)),
      );
      if (retrying) retry.focus();
      return;
    }
    panel.hidden = items.length === 0;
    if (!items.length) return;
    meta.textContent = `${items.length} ${items.length === 1 ? "snapshot" : "snapshots"}`;
    renderCharts();
    renderLog();
  }

  function renderCharts() {
    const focused = chartsHost.contains(document.activeElement) ? document.activeElement.closest(".hs-chart")?.dataset.metric : null;
    chrono = items.slice().reverse();
    charts = [];
    if (chrono.length < 2) {
      chartsHost.hidden = true;
      chartsHost.replaceChildren();
      return;
    }
    chartsHost.hidden = false;
    const times = chrono.map((item) => item.loadedTsMs);
    const t0 = Math.min(...times);
    const t1 = Math.max(...times);
    const xOf = (t) => (t1 > t0 ? PAD_X + ((t - t0) / (t1 - t0)) * (W - 2 * PAD_X) : W / 2);
    const xs = chrono.map((item) => xOf(item.loadedTsMs));
    const nodes = [];
    for (const metric of METRICS) {
      const values = chrono.map((item) => {
        const value = metric.value(item);
        return finite(value) ? value : null;
      });
      const present = values.filter((value) => value != null);
      if (!present.length) continue;
      if (metric.onlyWhenAny && !present.some((value) => value > 0)) continue;
      nodes.push(chart(metric, values, xs));
    }
    chartsHost.replaceChildren(...nodes);
    markSelection();
    if (focused) chartsHost.querySelector(`.hs-chart[data-metric="${focused}"] .hs-svg`)?.focus({ preventScroll: true });
  }

  function chart(metric, values, xs) {
    const present = values.filter((value) => value != null);
    const lo = Math.min(...present);
    const hi = Math.max(...present);
    const yOf = (value) => (hi > lo ? H - PAD_Y - ((value - lo) / (hi - lo)) * (H - 2 * PAD_Y) : H / 2);
    const plot = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", class: "hs-svg", tabindex: "0", role: "img", "aria-label": `${metric.title} over time` });
    plot.append(svg("line", { class: "hs-base", x1: 0, x2: W, y1: H - 1, y2: H - 1, "vector-effect": "non-scaling-stroke" }));
    const marker = svg("line", { class: "hs-marker", x1: 0, x2: 0, y1: 0, y2: H, "vector-effect": "non-scaling-stroke", visibility: "hidden" });
    plot.append(marker);
    let run = [];
    const flush = () => {
      if (run.length > 1) plot.append(svg("polyline", { class: "hs-line", points: run.join(" "), "vector-effect": "non-scaling-stroke" }));
      run = [];
    };
    values.forEach((value, i) => {
      if (value == null) {
        flush();
        return;
      }
      if (i > 0 && (values[i - 1] == null || !joined(metric, chrono[i - 1], chrono[i]))) flush();
      run.push(`${xs[i]},${yOf(value)}`);
    });
    flush();
    values.forEach((value, i) => {
      if (value == null) return;
      plot.append(svg("line", { class: "hs-point", "data-i": i, x1: xs[i], x2: xs[i] + 0.01, y1: yOf(value), y2: yOf(value), "vector-effect": "non-scaling-stroke" }));
    });
    const tip = h("div", { class: "hs-tip", "aria-hidden": "true", hidden: true });
    const box = h("div", { class: "hs-plot" }, plot, tip);
    const head = h("figcaption", { class: "hs-chart-head" },
      h("span", null, metric.title),
      h("b", null, valueNode(metric, chrono.at(-1))));
    const axis = h("div", { class: "hs-axis", "aria-hidden": "true" },
      h("span", null, fmtDate(chrono[0].loadedTsMs)),
      h("span", null, fmtDate(chrono.at(-1).loadedTsMs)));
    const entry = { metric, values, xs, yOf, plot, tip, box, marker, focusI: null };
    charts.push(entry);
    bindChart(entry);
    return h("figure", { class: "hs-chart", dataset: { metric: metric.key } }, head, box, axis);
  }

  function tipText(entry, i) {
    const item = chrono[i];
    const { metric } = entry;
    return [fmtDateTime(item.loadedTsMs), `Level ${item.level}`, metric.plain ? null : `${metric.title}: ${valueText(metric, item)}`].filter(Boolean);
  }

  function showTip(entry, i) {
    if (i == null) return hideTip(entry);
    const lines = tipText(entry, i);
    entry.tip.replaceChildren(...lines.map((line, n) => (n ? h("span", null, line) : h("b", null, line))));
    entry.tip.hidden = false;
    entry.tip.dataset.i = String(i);
    const width = entry.box.clientWidth;
    const height = entry.box.clientHeight;
    const x = (entry.xs[i] / W) * width;
    const y = (entry.yOf(entry.values[i]) / H) * height;
    const half = entry.tip.offsetHeight / 2;
    const room = chartsHost.getBoundingClientRect();
    const at = entry.box.getBoundingClientRect().left + x;
    const need = entry.tip.offsetWidth + 16;
    const right = at + need <= room.right || (at - need < room.left && room.right - at >= at - room.left);
    entry.tip.dataset.side = right ? "right" : "left";
    entry.tip.style.left = `${x}px`;
    entry.tip.style.top = `${Math.min(Math.max(y, half - 24), height - half + 24)}px`;
  }

  function hideTip(entry) {
    entry.tip.hidden = true;
  }

  function nearest(entry, event) {
    const rect = entry.plot.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    let best = null;
    let bestDist = Infinity;
    entry.values.forEach((value, i) => {
      if (value == null) return;
      const dx = (entry.xs[i] / W) * rect.width - px;
      const dy = (entry.yOf(value) / H) * rect.height - py;
      const dist = dx * dx + dy * dy;
      if (dist <= bestDist) {
        best = i;
        bestDist = dist;
      }
    });
    return best;
  }

  function step(entry, from, dir) {
    for (let i = from + dir; i >= 0 && i < entry.values.length; i += dir) {
      if (entry.values[i] != null) return i;
    }
    return from;
  }

  function bindChart(entry) {
    const { plot } = entry;
    plot.addEventListener("pointermove", (event) => showTip(entry, nearest(entry, event)));
    plot.addEventListener("pointerleave", () => {
      if (document.activeElement === plot && entry.focusI != null) showTip(entry, entry.focusI);
      else hideTip(entry);
    });
    plot.addEventListener("click", (event) => {
      const i = nearest(entry, event);
      if (i == null) return;
      select(chrono[i].id, { scroll: true });
    });
    plot.addEventListener("focus", () => {
      const at = chrono.findIndex((item) => item.id === selected);
      entry.focusI = at >= 0 && entry.values[at] != null ? at : entry.values.findLastIndex((value) => value != null);
      showTip(entry, entry.focusI);
    });
    plot.addEventListener("blur", () => {
      entry.focusI = null;
      hideTip(entry);
    });
    plot.addEventListener("keydown", (event) => {
      const last = entry.values.length - 1;
      const from = entry.focusI ?? last;
      let next = null;
      if (event.key === "ArrowLeft") next = step(entry, from, -1);
      else if (event.key === "ArrowRight") next = step(entry, from, 1);
      else if (event.key === "Home") next = step(entry, -1, 1);
      else if (event.key === "End") next = step(entry, last + 1, -1);
      else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (entry.focusI == null) return;
        select(chrono[entry.focusI].id, { scroll: false });
        pickButton(chrono[entry.focusI].id)?.focus();
        return;
      } else if (event.key === "Escape") {
        hideTip(entry);
        return;
      }
      if (next == null) return;
      event.preventDefault();
      entry.focusI = next;
      select(chrono[next].id, { scroll: false, deferChanges: true });
      showTip(entry, next);
      live.textContent = tipText(entry, next).join(", ");
    });
  }

  function pickButton(id) {
    return log.querySelector(`li[data-id="${CSS.escape(id)}"] .hs-pick`);
  }

  function select(id, { scroll, deferChanges = false }) {
    if (!id) return;
    const beyond = (key) => items.findIndex((item) => item.id === key) >= shown;
    const relist = beyond(selected) || beyond(id);
    selected = id;
    if (relist) {
      renderLog();
      if (deferChanges) scheduleChanges();
      else {
        cancelChangesTimer();
        loadChanges();
      }
    }
    markSelection();
    if (scroll) log.querySelector(`li[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
  }

  function markSelection() {
    const at = chrono.findIndex((item) => item.id === selected);
    for (const entry of charts) {
      if (at >= 0) {
        entry.marker.setAttribute("x1", entry.xs[at]);
        entry.marker.setAttribute("x2", entry.xs[at]);
        entry.marker.setAttribute("visibility", "visible");
      } else {
        entry.marker.setAttribute("visibility", "hidden");
      }
      for (const point of entry.plot.querySelectorAll(".hs-point")) {
        point.classList.toggle("is-selected", Number(point.dataset.i) === at);
      }
    }
    for (const li of log.children) {
      const on = li.dataset.id === selected;
      if (on) li.setAttribute("aria-current", "true");
      else li.removeAttribute("aria-current");
      li.querySelector(".hs-pick")?.setAttribute("aria-pressed", String(on));
    }
  }

  function numbersBlock(item, index) {
    if (!item.numbers) return h("p", { class: "hs-note" }, "Not calculated yet");
    const prev = items[index + 1] ?? null;
    let base = null;
    for (let k = index + 1; k < items.length; k += 1) {
      if (items[k].numbers) {
        base = items[k];
        break;
      }
    }
    const differs = base ? differences(base, item) : null;
    const compare = differs != null && differs.length === 0;
    const dpsDiffers = compare && dpsMeasureDiffers(base.numbers, item.numbers);
    const hasEs = items.some((other) => (other.numbers?.energyShield ?? 0) > 0);
    const rows = METRICS.filter((metric) => !metric.plain && (metric.key !== "es" || hasEs)).map((metric) => {
      const value = metric.value(item);
      const before = compare ? metric.value(base) : null;
      const canDiff = compare && (metric.key !== "dps" || !dpsDiffers) && finite(value) && finite(before);
      return h("li", null,
        h("span", { class: "hs-num-label" }, metric.title),
        h("b", null, valueNode(metric, item)),
        canDiff ? deltaNode(metric, value - before) : null);
    });
    return [
      h("ul", { class: "hs-nums" }, rows),
      compare && base.id !== prev?.id ? h("p", { class: "hs-note" }, `Numbers compared with ${fmtDateTime(base.loadedTsMs)}`) : null,
      differs?.length ? h("p", { class: "hs-note" }, `Not compared: ${differs.join(", ")}`) : null,
      dpsDiffers ? h("p", { class: "hs-note" }, "DPS not compared: other DPS measure") : null,
    ];
  }

  function changesBlock(item, prev) {
    const what = (...kids) => h("div", { class: "hs-what" }, kids);
    if (failedChanges.has(item.id)) return what(h("p", { class: "hs-note" }, "Changes not available"));
    const found = changes.get(item.id);
    if (!found) return null;
    if (found.status === "first") return what(h("p", { class: "hs-note" }, "First snapshot"));
    if (found.status !== "changed" || !found.changes) return what(h("p", { class: "hs-note" }, "Changes not available"));
    const rows = changeRows(found.changes);
    const since = found.sinceId && found.sinceId !== prev?.id ? items.find((other) => other.id === found.sinceId) : null;
    return what(
      since ? h("p", { class: "hs-note" }, `Changes since ${fmtDateTime(since.loadedTsMs)}`) : null,
      rows.length
        ? h("ul", { class: "hs-changes" }, rows.map(([label, text]) => h("li", null, h("span", { class: "hs-change-label" }, label), h("span", null, text))))
        : h("p", { class: "hs-note" }, "Same gear, skills and passives"),
    );
  }

  function logEntry(item, index) {
    const prev = items[index + 1] ?? null;
    const levelDiff = prev && finite(prev.level) && finite(item.level) && prev.level !== item.level ? item.level - prev.level : 0;
    const cls = classOf(item);
    const showClass = cls && (!prev || classOf(prev) !== cls);
    const on = item.id === selected;
    const pick = h("button", {
      class: "hs-pick",
      type: "button",
      "aria-pressed": String(on),
      onclick: () => select(item.id, { scroll: false }),
    },
    h("b", null, fmtDateTime(item.loadedTsMs)),
    h("span", null, `Level ${item.level}`, levelDiff ? [" ", deltaNode(METRICS.at(-1), levelDiff)] : null));
    const page = pageButton(item.page, { id: `hs-page-${item.id}`, command: "open_history_page", args: { entryId: item.id }, onError });
    return h("li", { class: "hs-entry", dataset: { id: item.id }, "aria-current": on ? "true" : null },
      h("div", { class: "hs-entry-head" },
        pick,
        h("span", { class: "hs-how" }, [originText(item), showClass ? cls : null].filter(Boolean).join(" \u00B7 ")),
        page),
      numbersBlock(item, index),
      changesBlock(item, prev));
  }

  function renderLog() {
    if (dropped) return;
    const active = document.activeElement;
    const retrying = active?.id === RETRY_ID;
    const focusId = log.contains(active) ? active.closest("li")?.dataset.id : null;
    const focusPart = active?.classList?.contains("hs-pick") ? ".hs-pick" : ".sd-btn";
    const rows = items.slice(0, shown).map(logEntry);
    const at = items.findIndex((item) => item.id === selected);
    if (at >= shown) rows.push(logEntry(items[at], at));
    log.replaceChildren(...rows);
    more.hidden = items.length <= shown;
    markSelection();
    if (retrying) log.querySelector(".hs-pick")?.focus();
    if (focusId) log.querySelector(`li[data-id="${CSS.escape(focusId)}"] ${focusPart}`)?.focus({ preventScroll: true });
  }

  return { update, changed, leave };
}
