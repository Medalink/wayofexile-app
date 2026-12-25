import XP_BAR from "./xp-bar.json" with { type: "json" };

export const causeChoices = [
  ["physical", "Physical"],
  ["fire", "Fire"],
  ["cold", "Cold"],
  ["lightning", "Lightning"],
  ["chaos", "Chaos"],
  ["unsure", "Unsure"],
];

const ICON_PATHS = {
  place: ["M6.8 4.5L17.2 4.5Q18.5 4.5 18.5 5.8L18.5 9.7Q18.5 11 17.71 12.03L12.79 18.47Q12 19.5 11.21 18.47L6.29 12.03Q5.5 11 5.5 9.7L5.5 5.8Q5.5 4.5 6.8 4.5ZM11.91 7L12.09 7Q13 7 13 7.91L13 8.09Q13 9 12.09 9L11.91 9Q11 9 11 8.09L11 7.91Q11 7 11.91 7Z"],
  bolt: ["M12.28 5.08L7.72 11.92Q7 13 8.3 13L9.7 13Q11 13 11 14.3L11 18.7Q11 20 11.72 18.92L16.28 12.08Q17 11 15.7 11L14.3 11Q13 11 13 9.7L13 5.3Q13 4 12.28 5.08Z"],
  bag: ["M6.8 8.5L17.2 8.5Q18.5 8.5 18.62 9.79L19.38 18.21Q19.5 19.5 18.2 19.5L5.8 19.5Q4.5 19.5 4.62 18.21L5.38 9.79Q5.5 8.5 6.8 8.5Z", "M6.8 8.5L17.2 8.5Q18.5 8.5 18.62 9.79L19.38 18.21Q19.5 19.5 18.2 19.5L5.8 19.5Q4.5 19.5 4.62 18.21L5.38 9.79Q5.5 8.5 6.8 8.5ZM9 10.5L9 5.8Q9 4.5 10.3 4.5L13.7 4.5Q15 4.5 15 5.8L15 10.5"],
  puzzle: ["M5.8 8L6.7 8Q8 8 8 6.7L8 5.8Q8 4.5 9.3 4.5L10.7 4.5Q12 4.5 12 5.8L12 6.7Q12 8 13.3 8L14.2 8Q15.5 8 15.5 9.3L15.5 10.2Q15.5 11.5 16.8 11.5L18.2 11.5Q19.5 11.5 19.5 12.8L19.5 14.2Q19.5 15.5 18.2 15.5L16.8 15.5Q15.5 15.5 15.5 16.8L15.5 18.2Q15.5 19.5 14.2 19.5L5.8 19.5Q4.5 19.5 4.5 18.2L4.5 17.3Q4.5 16 5.8 16L6.2 16Q7.5 16 7.5 14.7L7.5 13.3Q7.5 12 6.2 12L5.8 12Q4.5 12 4.5 10.7L4.5 9.3Q4.5 8 5.8 8Z"],
  timer: ["M6.8 6.5L17.2 6.5Q18.5 6.5 18.5 7.8L18.5 18.2Q18.5 19.5 17.2 19.5L6.8 19.5Q5.5 19.5 5.5 18.2L5.5 7.8Q5.5 6.5 6.8 6.5Z", "M9.5 4.5L14.5 4.5M12 4.5L12 6.5M6.8 6.5L17.2 6.5Q18.5 6.5 18.5 7.8L18.5 18.2Q18.5 19.5 17.2 19.5L6.8 19.5Q5.5 19.5 5.5 18.2L5.5 7.8Q5.5 6.5 6.8 6.5ZM12 11L12 15"],
  gift: ["M5.8 9L18.2 9Q19.5 9 19.5 10.3L19.5 11.2Q19.5 12.5 18.2 12.5L5.8 12.5Q4.5 12.5 4.5 11.2L4.5 10.3Q4.5 9 5.8 9ZM6 13.8L6 18.2Q6 19.5 7.3 19.5L16.7 19.5Q18 19.5 18 18.2L18 13.8Q18 12.5 16.7 12.5L7.3 12.5Q6 12.5 6 13.8Z", "M5.8 9L18.2 9Q19.5 9 19.5 10.3L19.5 11.2Q19.5 12.5 18.2 12.5L5.8 12.5Q4.5 12.5 4.5 11.2L4.5 10.3Q4.5 9 5.8 9ZM6 12.5L6 18.2Q6 19.5 7.3 19.5L16.7 19.5Q18 19.5 18 18.2L18 12.5M12 9L12 19.5M12 8.5L8.5 5.5L8.5 4.5L9.98 4.5Q11 4.5 11.45 5.41L12 6.5M12 8.5L15.5 5.5L15.5 4.5L14.02 4.5Q13 4.5 12.55 5.41L12 6.5"],
  check: [null, "M4 11L9.08 16.08Q10 17 10.92 16.08L20 7"],
  plus: [null, "M12 5L12 19M5 12L19 12"],
  minus: [null, "M5 12L19 12"],
};

const SVG_NS = "http://www.w3.org/2000/svg";

function svgPath(d, tone) {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  if (tone) {
    path.setAttribute("class", "sd-icon-tone");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("fill-opacity", "0.16");
    path.setAttribute("stroke", "none");
  } else {
    path.setAttribute("vector-effect", "non-scaling-stroke");
  }
  return path;
}

export function icon(name) {
  const [tone, line] = ICON_PATHS[name] ?? ICON_PATHS.place;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "sd-icon");
  svg.setAttribute("data-icon", name);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (tone) svg.append(svgPath(tone, true));
  svg.append(svgPath(line ?? tone, false));
  return svg;
}

export function h(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "style") for (const [name, val] of Object.entries(value)) node.style.setProperty(name, val);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...kids.flat(Infinity).filter((kid) => kid != null && kid !== false));
  return node;
}

export function choiceItem(lines) {
  return h("li", null, lines.flatMap((line, index) => (index ? [h("br", null), line] : [line])));
}

export function errorText(err) {
  if (typeof err === "string") return err;
  return err?.message ?? String(err);
}

export function tauriInvoke(cmd, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return Promise.reject(new Error("The Tauri runtime is not available in this window."));
  return invoke(cmd, args);
}

export function pageButton(link, { id, command, args = {}, onError }) {
  if (!link?.url || !link?.host) return null;
  return h("button", {
    class: "sd-btn sd-btn-sm",
    type: "button",
    id,
    title: link.url,
    onclick: () => tauriInvoke(command, args).catch((err) => onError(errorText(err))),
  }, `Open on ${link.host}`);
}

export async function tauriListen(event, handler) {
  const listen = window.__TAURI__?.event?.listen;
  if (!listen) return () => {};
  return listen(event, (message) => handler(message.payload));
}

export const num = (value) => Math.round(value).toLocaleString("en-US");
export const finite = (value) => typeof value === "number" && Number.isFinite(value);
export const compact = (value) => (finite(value) ? new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 }).format(value) : "-");

export function fmtDateTime(ms, { seconds = false, logClock = false } = {}) {
  if (!finite(ms) || ms <= 0) return "-";
  const opts = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    ...(logClock ? { timeZone: "UTC" } : {}),
  };
  return new Date(ms).toLocaleString(undefined, opts);
}

export function experienceAge(run) {
  if (finite(run.xpPerHour) || !finite(run.experienceAgeSecs)) return "";
  const mins = Math.floor(run.experienceAgeSecs / 60);
  if (mins < 1) return "Set just now";
  return "Set " + (mins < 60 ? mins + "m" : duration(run.experienceAgeSecs)) + " ago";
}

export function duration(secs) {
  if (!finite(secs) || secs < 0) return "-";
  const total = Math.round(secs);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  if (mins) return `${mins}m ${String(rest).padStart(2, "0")}s`;
  return `${rest}s`;
}

export function indexGame(game) {
  return { ...game, stopById: new Map(game.stops.map((stop) => [stop.id, stop])) };
}

export function partFor(game, level) {
  if (!finite(level)) return null;
  return game?.parts?.find((part) => level >= part.from && level <= part.to) ?? null;
}

export function partForRun(game, run) {
  if (run?.areaPart) {
    const name = run.areaPart === "Maps" && finite(run.level) && run.level >= 81 ? "To level 100" : run.areaPart;
    const found = game?.parts?.find((part) => part.name === name);
    if (found) return found;
  }
  return partFor(game, run?.level);
}

export function stepLists(snap) {
  const steps = snap?.activeBuild?.steps ?? [];
  const level = finite(snap?.run?.level) ? snap.run.level : null;
  const ticked = new Set([...(snap?.progress?.tickedStepIds ?? []), ...steps.filter((step) => step.autoTicked).map((step) => step.id)]);
  const stateOf = (step) => (ticked.has(step.id) ? "done" : level != null && step.level <= level ? "due" : "next");
  const due = steps.filter((step) => stateOf(step) === "due").sort((a, b) => b.level - a.level);
  const upcoming = steps.filter((step) => stateOf(step) === "next").sort((a, b) => a.level - b.level);
  const done = steps.filter((step) => ticked.has(step.id) && (level == null || step.level <= level));
  return { steps, ticked, stateOf, due, upcoming, done };
}

export const GEM_ROW_LIMIT = 4;

export function gemCount(cfg) {
  const value = Number(cfg?.upcomingGemCount);
  if (!Number.isFinite(value)) return GEM_ROW_LIMIT;
  return Math.max(1, Math.min(GEM_ROW_LIMIT, Math.round(value)));
}

export function supportNames(step) {
  return (step.supports ?? []).map((support) => support.name).filter(Boolean);
}

export const WIDGETS = [
  { id: "where", label: "Zone & objective" },
  { id: "xp", label: "Level, XP/hr & safe band" },
  { id: "xprisk", label: "XP at risk (PoE bar)" },
  { id: "donow", label: "Due build steps" },
  { id: "gems", label: "Gems" },
  { id: "gear", label: "Gear" },
  { id: "item", label: "Ctrl+C item grade" },
  { id: "vendor", label: "Vendor regex (town)" },
  { id: "passive", label: "Next passive (level up)" },
  { id: "bonus", label: "Campaign bonus (zone entry)" },
  { id: "trial", label: "Trial of Ascendancy (town)" },
];

export const MOMENT_WIDGETS = new Set(["passive", "bonus", "trial"]);

const round2 = (value) => Math.round(value * 100) / 100;

export const XPRISK_BAR = {
  widthRatio: XP_BAR.width / XP_BAR.designHeight,
  heightRatio: XP_BAR.height / XP_BAR.designHeight,
  centerFromBottomRatio: XP_BAR.centerFromBottom / XP_BAR.designHeight,
  centerOffsetRatio: XP_BAR.centerOffset / XP_BAR.designHeight,
};
export const XPRISK_DEFAULT_Y = round2((1 - XPRISK_BAR.centerFromBottomRatio + XPRISK_BAR.heightRatio / 2) * 100);

const DEFAULT_POSITIONS = {
  where: { x: 1, y: 9 },
  xp: { x: 50, y: 94.5 },
  xprisk: { x: 50, y: XPRISK_DEFAULT_Y, autoFit: true },
  donow: { x: 1, y: 12 },
  gems: { x: 0.5, y: 74 },
  gear: { x: 99.5, y: 72 },
  item: { x: 0.5, y: 30 },
  vendor: { x: 88.5, y: 2 },
  passive: { x: 88.5, y: 8.5 },
  bonus: { x: 0.5, y: 14 },
  trial: { x: 0.5, y: 22 },
};

const TOP_STRIP_POSITIONS = {
  where: { x: 30, y: 1 },
  xp: { x: 50, y: 8 },
  xprisk: { x: 50, y: XPRISK_DEFAULT_Y, autoFit: true },
  donow: { x: 1, y: 12 },
  gems: { x: 0.5, y: 74 },
  gear: { x: 99.5, y: 72 },
  item: { x: 82, y: 53 },
  vendor: { x: 88.5, y: 2 },
  passive: { x: 88.5, y: 8.5 },
  bonus: { x: 0.5, y: 14 },
  trial: { x: 0.5, y: 22 },
};

export const PRESETS = {
  edges: { label: "Edges (Default)", opacity: 0, positions: DEFAULT_POSITIONS, widgets: { where: false, xp: true, xprisk: true, donow: false, gems: true, gear: true, item: true, vendor: true, passive: true, bonus: true, trial: true } },
  top: { label: "Top Strip", opacity: 35, positions: TOP_STRIP_POSITIONS, widgets: { where: true, xp: true, xprisk: true, donow: false, gems: false, gear: false, item: false, vendor: true, passive: true, bonus: true, trial: true } },
  minimal: { label: "Minimal", opacity: 25, positions: DEFAULT_POSITIONS, widgets: { where: true, xp: true, xprisk: true, donow: false, gems: false, gear: false, item: false, vendor: false, passive: true, bonus: false, trial: false } },
  ghost: { label: "Transparent Text", opacity: 0, positions: DEFAULT_POSITIONS, widgets: { where: true, xp: true, xprisk: true, donow: true, gems: true, gear: false, item: false, vendor: true, passive: true, bonus: true, trial: true } },
};

export function applyPreset(config, key) {
  const preset = PRESETS[key];
  const positions = preset.positions ?? DEFAULT_POSITIONS;
  const widgets = {};
  for (const { id } of WIDGETS) {
    const pos = positions[id];
    const next = { ...config.widgets?.[id], x: pos.x, y: pos.y, enabled: preset.widgets[id] };
    if (pos.width != null) next.width = pos.width;
    else delete next.width;
    if (pos.autoFit != null) next.autoFit = pos.autoFit;
    else delete next.autoFit;
    widgets[id] = next;
  }
  return { ...config, opacity: preset.opacity, widgets };
}

export function applyOverlayStyle(container, cfg) {
  if (!container || !cfg) return;
  const opacity = Math.max(0, Math.min(100, Number(cfg.opacity ?? 0)));
  const scale = Math.max(75, Math.min(150, Number(cfg.fontScale ?? 100))) / 100;
  container.style.setProperty("--alpha", opacity / 100);
  container.style.setProperty("--ov-scale", String(scale));
  container.dataset.transparent = String(opacity === 0);
  if (typeof cfg.bgColor === "string" && /^#[0-9a-fA-F]{6}$/.test(cfg.bgColor)) {
    container.style.setProperty("--ov-bg", cfg.bgColor);
  }
  if (typeof cfg.textColor === "string" && /^#[0-9a-fA-F]{6}$/.test(cfg.textColor)) {
    container.style.setProperty("--ov-fg", cfg.textColor);
  }
  if (typeof cfg.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(cfg.accentColor)) {
    container.style.setProperty("--ov-accent", cfg.accentColor);
  }
}

const CLICKABLE_WIDGETS = new Set(["gems", "gear", "item", "vendor"]);

export function ignoresClicks(id, placement) {
  return placement?.ignoreClicks ?? !CLICKABLE_WIDGETS.has(id);
}

export const tips = new WeakMap();

function tipped(node, render) {
  tips.set(node, render);
  return node;
}

function tipHead(frame, title, sub) {
  return h("div", { class: "pw-tip-head", dataset: { frame } }, h("b", null, title), sub ? h("span", null, sub) : null);
}

function stepTip(step) {
  const frame = step.kind === "item" ? "rare" : step.kind === "passive" ? "normal" : "gem";
  const sub = step.kind === "item" ? [step.sub, step.label].filter(Boolean).join(" · ") : step.kind === "passive" ? step.label : "Skill gem";
  return [
    tipHead(frame, step.title, sub),
    h("div", { class: "pw-tip-body" },
      h("p", { class: "pw-tip-req" }, "Level ", h("b", null, String(step.level))),
      step.replaces ? h("p", { class: "pw-tip-swap" }, artIcon(step.replaces.artKey, "pw-tip-icon"), h("span", null, "Replaces ", h("b", null, step.replaces.title))) : null,
      step.supports?.length ? h("ul", { class: "pw-tip-links" }, ...step.supports.map((support) => h("li", null, artIcon(support.artKey, "pw-tip-icon"), support.name))) : null,
      step.mods?.length ? h("ul", { class: "pw-tip-mods" }, ...step.mods.map((mod) => h("li", null, mod))) : null),
  ];
}

function supportTip(support, step) {
  return [
    tipHead("gem", support.name, "Support gem"),
    h("div", { class: "pw-tip-body" }, h("p", { class: "pw-tip-req" }, "Link to ", h("b", null, step.title))),
  ];
}

function formatSignedPct(value) {
  if (!finite(value)) return "0.0%";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

function formatSignedAbs(value) {
  if (!finite(value)) return "0";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${compact(Math.abs(value))}`;
}

function dpsLabelOf(impact) {
  return impact?.dpsMetricLabel || "DPS";
}

export function pobImpactSummary(impact) {
  if (!impact) return "";
  const parts = [];
  const label = dpsLabelOf(impact);
  if (finite(impact.dpsDeltaPct) && Math.abs(impact.dpsDeltaPct) >= 0.05) {
    parts.push(`${formatSignedPct(impact.dpsDeltaPct)} ${label}`);
  }
  if (finite(impact.ehpDeltaPct) && Math.abs(impact.ehpDeltaPct) >= 0.05) {
    parts.push(`${formatSignedPct(impact.ehpDeltaPct)} EHP`);
  }
  return parts.join(" · ");
}

export function pobImpactDeltas(impact) {
  if (!impact) return [];
  const items = [];
  const label = dpsLabelOf(impact);
  if (finite(impact.dpsDelta) && Math.abs(impact.dpsDelta) >= 1) {
    items.push(`${formatSignedPct(impact.dpsDeltaPct)} ${label} (${formatSignedAbs(impact.dpsDelta)})`);
  }
  if (finite(impact.ehpDelta) && Math.abs(impact.ehpDelta) >= 10) {
    items.push(`${formatSignedPct(impact.ehpDeltaPct)} EHP (${formatSignedAbs(impact.ehpDelta)})`);
  }
  if (finite(impact.lifeDelta) && Math.abs(impact.lifeDelta) >= 1) items.push(`${formatSignedAbs(impact.lifeDelta)} Life`);
  if (finite(impact.esDelta) && Math.abs(impact.esDelta) >= 1) items.push(`${formatSignedAbs(impact.esDelta)} ES`);
  if (finite(impact.armourDelta) && Math.abs(impact.armourDelta) >= 1) items.push(`${formatSignedAbs(impact.armourDelta)} Armour`);
  if (finite(impact.evasionDelta) && Math.abs(impact.evasionDelta) >= 1) items.push(`${formatSignedAbs(impact.evasionDelta)} Evasion`);
  if (finite(impact.spiritDelta) && Math.abs(impact.spiritDelta) >= 1) items.push(`${formatSignedAbs(impact.spiritDelta)} Spirit`);
  if (finite(impact.fireResDelta) && Math.abs(impact.fireResDelta) >= 1) items.push(`${formatSignedAbs(impact.fireResDelta)}% Fire Res`);
  if (finite(impact.coldResDelta) && Math.abs(impact.coldResDelta) >= 1) items.push(`${formatSignedAbs(impact.coldResDelta)}% Cold Res`);
  if (finite(impact.lightningResDelta) && Math.abs(impact.lightningResDelta) >= 1) items.push(`${formatSignedAbs(impact.lightningResDelta)}% Light Res`);
  if (finite(impact.chaosResDelta) && Math.abs(impact.chaosResDelta) >= 1) items.push(`${formatSignedAbs(impact.chaosResDelta)}% Chaos Res`);
  if (finite(impact.strDelta) && Math.abs(impact.strDelta) >= 1) items.push(`${formatSignedAbs(impact.strDelta)} Str`);
  if (finite(impact.dexDelta) && Math.abs(impact.dexDelta) >= 1) items.push(`${formatSignedAbs(impact.dexDelta)} Dex`);
  if (finite(impact.intDelta) && Math.abs(impact.intDelta) >= 1) items.push(`${formatSignedAbs(impact.intDelta)} Int`);
  return items;
}

function itemTip(grade) {
  const tone = grade.verdict === "Upgrade" ? "success" : grade.verdict === "Low match" ? "danger" : "pending";
  const impact = grade.pobImpact;
  const deltas = pobImpactDeltas(impact);
  return [
    tipHead(RARITY_HEADER[grade.rarity] ?? "normal", grade.name || grade.base, grade.name && grade.base !== grade.name ? grade.base : null),
    h("div", { class: "pw-tip-body" },
      h("p", { class: "pw-tip-verdict", dataset: { tone } }, impact ? `${grade.verdict} · ${pobImpactSummary(impact) || `${grade.scorePct}%`}` : `${grade.verdict} ${grade.scorePct}%`),
      impact ? h("p", { class: "pw-tip-req" }, "PoB2 vs ", h("b", null, impact.slot || grade.slot || "slot")) : null,
      grade.pobNote ? h("p", { class: "pw-tip-req" }, grade.pobNote) : null,
      deltas.length ? h("ul", { class: "pw-tip-mods pw-tip-pob" }, ...deltas.map((line) => h("li", { dataset: { matched: "true" } }, line))) : null,
      (impact?.tips ?? []).length ? h("ul", { class: "pw-tip-mods" }, ...impact.tips.map((line) => h("li", { dataset: { matched: "true" } }, line))) : null,
      (grade.matchedMods ?? []).length ? h("ul", { class: "pw-tip-mods" }, ...(grade.matchedMods ?? []).map((mod) => h("li", { dataset: { matched: String(mod.matched) } }, mod.matched ? mod.actual || mod.target : `Missing: ${mod.target}`))) : null),
  ];
}

export function withWidget(config, id, patch) {
  return { ...config, widgets: { ...config.widgets, [id]: { ...config.widgets?.[id], ...patch } } };
}

const row = (...kids) => h("p", { class: "pw-line" }, ...kids);

function whereContent(snap, game) {
  const run = snap?.run ?? {};
  const stop = game?.stopById?.get(run.areaId);
  const part = partForRun(game, run);
  const objective = stop?.boss ? `Boss: ${stop.boss}` : stop?.quest?.[0] ?? (stop?.reward ? `Reward: ${stop.reward}` : "No objective listed");
  return [
    h("p", { class: "pw-label" }, run.inTown ? "Town" : "Zone"),
    h("p", { class: "pw-title" }, run.areaName ?? "No area yet"),
    row(objective),
    h("p", { class: "pw-meta" }, [run.areaLevel ? `Area level ${run.areaLevel}` : null, part?.name].filter(Boolean).join(" · ")),
    stop?.waypoint || stop?.trial ? h("p", { class: "pw-meta" }, [stop.waypoint ? "Waypoint" : null, stop.trial ? "Trial of Ascendancy" : null].filter(Boolean).join(" · ")) : null,
  ];
}

function penaltyText(run) {
  return finite(run.xpPenaltyPct) && run.xpPenaltyPct < 100 ? `${run.xpPenaltyPct}% XP here` : null;
}

function xpContent(snap) {
  const run = snap?.run ?? {};
  const level = finite(run.level) ? run.level : null;
  const lostSess = finite(run.xpLostSession) ? run.xpLostSession : 0;
  const lostSessPct = finite(run.xpLostPctSession) ? run.xpLostPctSession : 0;
  const lostNode = lostSess > 0 || lostSessPct > 0
    ? h("span", { class: "pw-xp-penalty pw-xp-lost" }, ` · -${lostSess > 0 ? compact(lostSess) : `${lostSessPct}%`} lost`)
    : null;
  if (level == null) {
    return [
      h("p", { class: "pw-label" }, "Level not synced"),
      h("p", { class: "pw-title" }, "-"),
      h("div", { class: "pw-bar", style: { "--p": 0 } }, h("i")),
      h("p", { class: "pw-meta" }, "Set your level in Journey, level up, or run /whois", lostNode),
    ];
  }
  const needed = finite(run.xpNeededInLevel) ? run.xpNeededInLevel : 0;
  const have = finite(run.projectedXpInLevel) ? run.projectedXpInLevel : null;
  const ratio = needed > 0 && have != null ? Math.min(1, Math.max(0, have / needed)) : 0;
  const rate = finite(run.xpPerHour) ? `${compact(run.xpPerHour)} XP/h` : "-";
  const penalty = penaltyText(run);
  return [
    h("div", { class: "pw-xp" },
      h("span", { class: "pw-xp-level" }, String(level)),
      h("div", { class: "pw-xp-track" },
        h("div", { class: "pw-xp-bar", style: { "--p": ratio } }, h("i")),
        h("p", { class: "pw-xp-meta" }, h("b", null, experienceAge(run) || rate.replace(" XP/h", "/h")), experienceAge(run) ? null : ` · ${duration(run.ttlSecs)}`, penalty ? h("span", { class: "pw-xp-penalty" }, ` · ${penalty}`) : null, lostNode))),
  ];
}

function donowContent(snap) {
  const level = finite(snap?.run?.level) ? snap.run.level : null;
  const { due } = stepLists(snap);
  const shown = due.slice(0, 4);
  const emptyText = level == null && snap?.activeBuild ? "Set your level to track steps" : "Nothing due";
  return [
    h("p", { class: "pw-label" }, due.length ? `Do now (${due.length})` : "Do now"),
    shown.length ? h("ul", { class: "pw-list" }, shown.map((step) => h("li", null, h("b", null, `Lv ${step.level}`), ` ${step.title}`))) : row(emptyText),
    due.length > shown.length ? h("p", { class: "pw-meta" }, `${due.length - shown.length} more`) : null,
  ];
}

const artCache = new Map();

function cachedArt(key, load) {
  if (!artCache.has(key)) artCache.set(key, load().catch(() => null));
  return artCache.get(key);
}

function artTile(url, className) {
  const tile = h("span", { class: className, "aria-hidden": "true" });
  url?.then((src) => {
    if (!src || !tile.isConnected) return;
    const img = h("img", { class: className, src, alt: "" });
    img.addEventListener("error", () => img.replaceWith(tile), { once: true });
    tile.replaceWith(img);
  });
  return tile;
}

let bundledIcons = null;

export async function bundledArtUrl(key) {
  bundledIcons ??= fetch("art/icons/index.json").then((reply) => (reply.ok ? reply.json() : {})).catch(() => ({}));
  const file = (await bundledIcons)[key];
  return file ? `art/icons/${file}.webp` : null;
}

export function artIcon(key, className) {
  return artTile(key ? cachedArt(key, async () => (await tauriInvoke("read_local_art", { key }).catch(() => null)) ?? bundledArtUrl(key)) : null, className);
}

function socket(step, className) {
  return h("span", { class: className }, artIcon(step.artKey, "pw-socket-art"));
}

function replacedTip(step) {
  const old = step.replaces;
  return [tipHead(step.kind === "item" ? "rare" : "gem", old.title, "Swap out"), h("div", { class: "pw-tip-body" }, h("p", { class: "pw-tip-req" }, "Replaced by ", h("b", null, step.title), " at level ", h("b", null, String(step.level))))];
}

function freshAge(snap, step) {
  const fresh = snap?.fresh;
  return fresh?.ids.has(step.id) ? `${-(Date.now() - fresh.since) / 1000}s` : null;
}

function stepTile(step, due, age) {
  const tile = h("li", { class: "pw-step", "aria-label": step.title, dataset: { due: String(due), kind: step.kind, ...(age == null ? {} : { fresh: "" }) }, style: age == null ? null : { "--fresh-age": age } });
  const main = socket(step, "pw-socket");
  if (step.kind === "skill") {
    tile.append(tipped(h("span", { class: "pw-gem-name" }, main, step.title), () => stepTip(step)));
    if (step.supports?.length) tile.append(h("span", { class: "pw-step-supports" }, ...step.supports.map((support) =>
      tipped(h("span", { class: "pw-support" }, artIcon(support.artKey, "pw-socket-art")), () => supportTip(support, step)))));
    return tile;
  }
  tipped(main, () => stepTip(step));
  tile.append(
    h("span", { class: "pw-step-chip", dataset: { due: String(due) } }, due ? "" : String(step.level)),
    step.replaces ? h("span", { class: "pw-step-swap" }, tipped(socket(step.replaces, "pw-socket pw-socket-old"), () => replacedTip(step)), h("span", { class: "pw-step-arrow" }), main) : main);
  return tile;
}

const GEAR_DUE_MAX = 6;
const GEAR_UPCOMING_MAX = 4;

function gearContent(snap) {
  const { due, upcoming } = stepLists(snap);
  const swappedOut = new Set(due.filter((step) => step.replaces).map((step) => step.replaces.title));
  const now = due.filter((step) => step.kind === "item" && !swappedOut.has(step.title)).sort((a, b) => a.level - b.level);
  const shownNow = now.slice(0, GEAR_DUE_MAX);
  const next = upcoming.filter((step) => step.kind === "item").slice(0, GEAR_UPCOMING_MAX);
  if (!shownNow.length && !next.length) return snap?.activeBuild ? [] : [row("Select a build to see its gear")];
  return [
    h("ul", { class: "pw-strip", dataset: { kind: "item" } },
      ...shownNow.map((step) => stepTile(step, true, freshAge(snap, step))),
      now.length > shownNow.length ? h("li", { class: "pw-step-more" }, `+${now.length - shownNow.length}`) : null,
      ...next.map((step) => stepTile(step, false, null))),
  ];
}

let expandedGems = null;

function gemsContent(snap) {
  const { due, upcoming } = stepLists(snap);
  const fresh = due.filter((step) => step.kind === "skill" && snap.fresh?.ids.has(step.id));
  const skills = fresh.length ? fresh : upcoming.filter((step) => step.kind === "skill");
  const level = skills[0]?.level;
  const key = JSON.stringify([snap?.activeBuild?.id, snap?.run?.characterName, level]);
  if (expandedGems !== key) expandedGems = null;
  if (!skills.length) return snap?.activeBuild ? [] : [row("Select a build to see its gems")];

  const gems = skills.filter((step) => step.level === level);
  const limit = gemCount(snap.overlay);
  const list = h("ul", { class: "pw-strip", dataset: { kind: "skill" } });
  const toggle = h("button", { type: "button", class: "pw-gem-more" });
  function show(expanded) {
    expandedGems = expanded ? key : null;
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.textContent = expanded ? "Show less" : `+${gems.length - limit} more`;
    list.replaceChildren(...gems.slice(0, expanded ? gems.length : limit).map((step) =>
      stepTile(step, Boolean(fresh.length), freshAge(snap, step))));
  }
  toggle.addEventListener("click", () => show(expandedGems !== key));
  show(gems.length > limit && expandedGems === key);
  return [h("div", { class: "pw-gem-tip" },
    tipHead("gem", `Gems · Level ${level}`), list, gems.length > limit ? toggle : null)];
}

const RARITY_HEADER = { Normal: "normal", Magic: "magic", Rare: "rare", Unique: "unique" };

function itemContent(snap) {
  const grade = snap?.lastGradedItem;
  if (!grade) return [];
  const tone = grade.verdict === "Upgrade" ? "success" : grade.verdict === "Low match" ? "danger" : "pending";
  const impact = grade.pobImpact;
  const summary = pobImpactSummary(impact);
  const verdictLine = impact
    ? [grade.verdict, summary || (grade.scorePct ? `${grade.scorePct}%` : null)].filter(Boolean).join(" · ")
    : `${grade.verdict} ${grade.scorePct}%`;
  const lines = impact && (impact.tips ?? []).length
    ? h("ul", { class: "pw-item-pob-tips" }, impact.tips.slice(0, 3).map((tip) => h("li", null, tip)))
    : h("ul", { class: "pw-item-mods" }, (grade.matchedMods ?? []).slice(0, 3).map((mod) => h("li", { dataset: { matched: String(mod.matched) } }, mod.matched ? mod.actual || mod.target : mod.target)));
  return [
    tipped(h("div", { class: "pw-item-head", dataset: { rarity: RARITY_HEADER[grade.rarity] ?? "normal" } },
      h("b", null, grade.name || grade.base),
      grade.name && grade.base !== grade.name ? h("span", null, grade.base) : null), () => itemTip(grade)),
    h("p", { class: "pw-item-verdict", dataset: { tone } }, verdictLine),
    grade.pobNote ? h("p", { class: "pw-meta" }, grade.pobNote) : null,
    lines,
  ];
}

export function primaryVendorRegex(snap) {
  return snap?.activeBuild?.vendorRegexes?.[0] ?? null;
}

export function filterAdvice(snap, game) {
  const run = snap?.run ?? {};
  const health = snap?.health ?? {};
  const part = partForRun(game, run);
  const level = finite(run.level) ? run.level : null;
  let strictness = "Regular / Leveling";
  let note = "Keep magic/rare bases and socket or quality gear to salvage";
  if (part?.name === "Maps" || part?.name === "To level 100" || (level != null && level >= 65)) {
    strictness = "Strict or Very Strict";
    note = "Hide campaign bases and low-tier currency in maps";
  } else if ((part?.from ?? 0) >= 32 || (level != null && level >= 32)) {
    strictness = "Semi-Strict";
    note = "Trim low bases while keeping weapon upgrades and runes";
  }
  return {
    activeId: run.filterLoadedId ?? health.configFilterId ?? null,
    failed: run.filterLoadedOk === false,
    localFilters: health.localFilters ?? [],
    guideFilters: snap?.activeBuild?.lootFilters ?? [],
    strictness,
    note,
    stage: part?.name ?? "Campaign",
  };
}

let vendorCopiedAt = 0;
const VENDOR_COPIED_MS = 2000;

function vendorTip(regex) {
  const source = regex.source === "custom" ? "Your regex" : regex.source === "suggested" ? "Suggested from your build's gear" : "From the build guide";
  return [
    tipHead("normal", "Vendor search", source),
    h("div", { class: "pw-tip-body" },
      h("p", { class: "pw-tip-regex" }, regex.pattern),
      h("p", null, "Open a vendor, press ", h("b", null, "Ctrl+F"), ", then ", h("b", null, "Ctrl+V"))),
  ];
}

async function copyVendorRegex(event, pattern) {
  const button = event.currentTarget;
  try {
    await tauriInvoke("copy_text", { text: pattern });
    vendorCopiedAt = Date.now();
    button.textContent = "Copied";
    button.dataset.copied = "";
  } catch (err) {
    button.textContent = errorText(err);
  }
}

function vendorContent(snap) {
  const regex = primaryVendorRegex(snap);
  if (!regex) return [row("Select or import a build to get its vendor regex")];
  const copied = Date.now() - vendorCopiedAt < VENDOR_COPIED_MS;
  return [
    tipped(h("button", { class: "pw-copy-regex", type: "button", dataset: copied ? { copied: "" } : null, onclick: (event) => copyVendorRegex(event, regex.pattern) }, copied ? "Copied" : "Copy Regex"), () => vendorTip(regex)),
  ];
}

const passiveContent = () => [row("Shows your next passive when you level up")];
const bonusContent = () => [row("Shows the campaign bonus when you enter its zone")];
const trialContent = () => [row("Shows open Trials of Ascendancy in town until you ascend")];

export const XPRISK_WIDTH_MIN = 15;
export const XPRISK_WIDTH_MAX = 100;

export function isXpriskAuto(widget) {
  return widget?.autoFit !== false;
}

export function fitXprisk(viewW, viewH) {
  const w = finite(viewW) && viewW > 0 ? viewW : 1920;
  const h = finite(viewH) && viewH > 0 ? viewH : 1080;
  const heightPx = h * XPRISK_BAR.heightRatio;
  const centerFromBottom = h * XPRISK_BAR.centerFromBottomRatio;
  const bottomFromBottom = Math.max(0, centerFromBottom - heightPx / 2);
  const width = Math.min(XPRISK_WIDTH_MAX, ((h * XPRISK_BAR.widthRatio) / w) * 100);
  const halfW = width / 2;
  const x = Math.min(100 - halfW, Math.max(halfW, 50 + ((h * XPRISK_BAR.centerOffsetRatio) / w) * 100));
  return {
    x,
    y: ((h - bottomFromBottom) / h) * 100,
    width,
    heightPx,
  };
}

export function clampXpriskWidth(width, anchorX = 50) {
  const x = finite(anchorX) ? anchorX : 50;
  const max = Math.min(XPRISK_WIDTH_MAX, Math.max(XPRISK_WIDTH_MIN, 2 * Math.min(x, 100 - x)));
  return round2(Math.min(max, Math.max(XPRISK_WIDTH_MIN, Number(width))));
}

function xpriskContent(snap) {
  const run = snap?.run ?? {};
  const edit = Boolean(snap?.overlay?.editMode);
  const penaltyPct = finite(run.deathXpPenaltyPct) ? run.deathXpPenaltyPct : 0;
  const atRisk = finite(run.stats?.deathXpAtRisk) ? run.stats.deathXpAtRisk : 0;
  const needed = finite(run.xpNeededInLevel) ? run.xpNeededInLevel : 0;
  const have = finite(run.projectedXpInLevel) ? run.projectedXpInLevel : null;
  const hasProjected = needed > 0 && have != null;
  const progress = hasProjected ? Math.min(1, Math.max(0, have / needed)) : null;
  const riskFrac = penaltyPct > 0 ? Math.min(1, penaltyPct / 100) : (edit ? 0.1 : 0);

  let tagText;
  let tagTone = "danger";
  if (edit && penaltyPct === 0) {
    tagText = "PoE2 XP bar align · 10% = 2 segments · drag edges for width";
    tagTone = "align";
  } else if (hasProjected && progress === 0) {
    tagText = "0% floor · next death loses 0 XP";
    tagTone = "safe";
  } else if (hasProjected) {
    const effectiveRiskFrac = atRisk / needed;
    const effectivePct = Math.round(effectiveRiskFrac * 1000) / 10;
    const effectiveXp = atRisk;
    const farmingSecs = effectiveXp > 0 && finite(run.xpPerHour) && run.xpPerHour > 0
      ? Math.round((effectiveXp * 3600) / run.xpPerHour)
      : 0;
    const detail = effectiveXp > 0
      ? ` (-${compact(effectiveXp)} XP${farmingSecs > 0 ? ` · ~${duration(farmingSecs)}` : ""})`
      : "";
    tagText = `Est. -${effectivePct}% at risk${detail}`;
  } else {
    const segs = round2(penaltyPct / 5);
    const segLabel = segs === 1 ? "1 segment" : `${segs} segments`;
    tagText = atRisk > 0
      ? `${segLabel} at risk · -${compact(atRisk)} XP (-${penaltyPct}%)`
      : `${segLabel} at risk · -${penaltyPct}% XP`;
  }

  const age = experienceAge(run);
  if (age) tagText += " · " + age;
  let band = null;
  if (penaltyPct > 0 && hasProjected && progress > 0) {
    const width = atRisk / needed * 100;
    const left = progress * 100 - width;
    band = h("span", {
      class: "pw-xprisk-band",
      dataset: { mode: "slice" },
      style: { left: `${left}%`, width: `${width}%` },
    });
  } else if (edit || (!hasProjected && riskFrac > 0)) {
    const left = hasProjected ? Math.max(0, progress * 100 - 10) : edit && penaltyPct === 0 ? 50 : 90;
    band = h("span", {
      class: "pw-xprisk-band",
      dataset: { mode: "caliper" },
      style: { left: `${left}%`, width: hasProjected ? `${Math.min(10, progress * 100)}%` : "10%" },
    });
  }

  const ticks = Array.from({ length: 19 }, (_, i) => h("i", {
    class: "pw-xprisk-tick",
    style: { left: `${(i + 1) * 5}%` },
  }));

  return [
    h("div", { class: "pw-xprisk", dataset: { align: String(edit && penaltyPct === 0) } },
      h("div", { class: "pw-xprisk-tag", dataset: { tone: tagTone } }, tagText),
      h("div", { class: "pw-xprisk-track", "aria-hidden": "true" },
        ...ticks,
        band,
        edit && run.characterName && run.level && run.level < 100 ? h("span", {
          class: "pw-xprisk-value", title: "Drag to set XP",
          style: { left: hasProjected ? `${progress * 100}%` : penaltyPct === 0 ? "60%" : "100%" },
        }, h("output")) : null,
        h("span", { class: "pw-xprisk-handle", dataset: { side: "left" }, title: "Drag to resize width" }),
        h("span", { class: "pw-xprisk-handle", dataset: { side: "right" }, title: "Drag to resize width" }))),
  ];
}

const CONTENT = { where: whereContent, xp: xpContent, xprisk: xpriskContent, donow: donowContent, gems: gemsContent, gear: gearContent, item: itemContent, vendor: vendorContent, passive: passiveContent, bonus: bonusContent, trial: trialContent };

export function widgetContent(id, snap, game) {
  return CONTENT[id](snap, game).filter(Boolean);
}

export function createWidgetNode(id, label) {
  return h("div", { class: "pw-widget", dataset: { widget: id }, role: "group", "aria-label": label }, h("div", { class: "pw-grip", "aria-hidden": "true" }, label), h("div", { class: "pw-body" }));
}

export function fillWidget(node, id, snap, game) {
  node.querySelector(".pw-body").replaceChildren(...widgetContent(id, snap, game));
}

export function placeWidgetNode(node, widget, view = null) {
  if (node.dataset.widget === "xprisk") {
    const viewW = view?.w ?? node.parentElement?.clientWidth ?? 0;
    const viewH = view?.h ?? node.parentElement?.clientHeight ?? 0;
    const fitted = fitXprisk(viewW, viewH);
    node.style.setProperty("--xprisk-h", `${fitted.heightPx}px`);
    if (isXpriskAuto(widget)) {
      node.style.setProperty("--x", String(fitted.x));
      node.style.setProperty("--y", String(fitted.y));
      node.style.setProperty("--w", String(fitted.width));
      return;
    }
    node.style.setProperty("--x", widget.x);
    node.style.setProperty("--y", widget.y);
    node.style.setProperty("--w", String(clampXpriskWidth(finite(widget?.width) ? widget.width : fitted.width, widget.x)));
    return;
  }
  node.style.setProperty("--x", widget.x);
  node.style.setProperty("--y", widget.y);
  if (finite(widget?.width)) node.style.setProperty("--w", String(widget.width));
  else node.style.removeProperty("--w");
}

const ANCHORS = { xp: { x: 0.5, y: 1 }, xprisk: { x: 0.5, y: 1 }, gems: { x: 0, y: 1 }, gear: { x: 1, y: 1 }, vendor: { x: 1, y: 0 }, passive: { x: 1, y: 0 } };
const anchorOf = (id) => ANCHORS[id] ?? { x: 0, y: 0 };

const GRID_PX = 20;
const DRAG_THRESHOLD_PX = 4;

export function attachDrag(container, { canDrag, reference, snapOn, onCommit, onCancel }) {
  let active = null;

  container.addEventListener("pointerdown", (event) => {
    const node = event.target.closest?.(".pw-widget");
    if (active || !node || !canDrag() || event.button !== 0 || event.target.closest(".pw-gem-more")) return;
    event.preventDefault();
    const box = container.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const handle = event.target.closest?.(".pw-xprisk-handle");
    if (handle) {
      const centerPx = rect.left + rect.width / 2;
      const origX = Number(node.style.getPropertyValue("--x"));
      const origY = Number(node.style.getPropertyValue("--y"));
      active = {
        mode: "resize",
        node,
        id: node.dataset.widget,
        box,
        centerPx,
        startX: event.clientX,
        startY: event.clientY,
        started: false,
        origX: round2(Number.isFinite(origX) ? origX : 50),
        origY: round2(Number.isFinite(origY) ? origY : XPRISK_DEFAULT_Y),
        width: null,
      };
    } else {
      const id = node.dataset.widget;
      active = {
        mode: "move",
        node,
        id,
        dx: event.clientX - rect.left,
        dy: event.clientY - rect.top,
        startX: event.clientX,
        startY: event.clientY,
        started: false,
        box,
        w: rect.width,
        h: rect.height,
        x: null,
        y: null,
      };
    }
    active.pointerId = event.pointerId;
    node.setPointerCapture(event.pointerId);
  });

  const move = (event) => {
    if (event.pointerId !== active?.pointerId) return;
    if (!active.started) {
      if (Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < DRAG_THRESHOLD_PX) return;
      active.started = true;
      active.node.dataset.dragging = "";
    }
    const { box } = active;
    const ref = reference();
    const snap = snapOn() && active.id !== "xprisk";
    if (active.mode === "resize") {
      const halfPx = Math.abs(event.clientX - active.centerPx);
      let width = ((halfPx * 2) / box.width) * 100;
      if (snap) {
        width = (Math.round(((width / 100) * ref.w) / GRID_PX) * GRID_PX * 100) / ref.w;
      }
      width = clampXpriskWidth(width, active.origX);
      active.width = width;
      active.node.style.setProperty("--w", String(width));
      return;
    }
    const { w, h: height } = active;
    let px = event.clientX - active.dx - box.left;
    let py = event.clientY - active.dy - box.top;
    let x = (px / box.width) * 100;
    let y = (py / box.height) * 100;
    if (snap) {
      x = (Math.round(((x / 100) * ref.w) / GRID_PX) * GRID_PX * 100) / ref.w;
      y = (Math.round(((y / 100) * ref.h) / GRID_PX) * GRID_PX * 100) / ref.h;
    }
    const anchor = anchorOf(active.id);
    x = round2(Math.min(Math.max(x, 0), Math.max(0, 100 - (w / box.width) * 100)) + (w / box.width) * 100 * anchor.x);
    y = round2(Math.min(Math.max(y, 0), Math.max(0, 100 - (height / box.height) * 100)) + (height / box.height) * 100 * anchor.y);
    active.x = x;
    active.y = y;
    active.node.style.setProperty("--x", String(x));
    active.node.style.setProperty("--y", String(y));
  };
  container.addEventListener("pointermove", move);

  const endDrag = () => {
    if (!active) return false;
    const { node, pointerId } = active;
    active = null;
    delete node.dataset.dragging;
    if (node.hasPointerCapture(pointerId)) node.releasePointerCapture(pointerId);
    return true;
  };
  const finish = (event) => {
    if (event.pointerId !== active?.pointerId) return;
    if (event.type === "pointerup") move(event);
    const done = active;
    endDrag();
    if (event.type === "pointerup" && done.started) {
      if (done.mode === "resize" && done.width != null) onCommit(done.id, done.origX, done.origY, done.width);
      else if (done.x != null) onCommit(done.id, done.x, done.y);
    } else if (done.started || done.id === "xprisk") {
      onCancel();
    }
  };
  container.addEventListener("pointerup", finish);
  container.addEventListener("pointercancel", finish);
  container.addEventListener("lostpointercapture", finish);

  return { isDragging: (id) => active?.id === id, cancel: endDrag };
}

export function isOlderState(current, next) {
  return current != null && next.sequence < current.sequence;
}

export function createOverlayConfigStore({ onChange = () => {}, invoke = tauriInvoke, onError } = {}) {
  let current = null;
  let inFlight = 0;
  let latest = null;
  let rollback = null;

  const isFresh = (next, { allowEqual = false } = {}) => {
    const ref = latest ?? current;
    if (!ref) return true;
    const heldRev = finite(ref.revision) ? ref.revision : 0;
    const nextRev = finite(next.revision) ? next.revision : 0;
    return allowEqual ? nextRev >= heldRev : nextRev > heldRev;
  };

  const record = (next, opts) => {
    if (!next || !isFresh(next, opts)) return false;
    latest = next;
    return true;
  };

  const endSave = (saved) => {
    if (saved) record(saved, { allowEqual: true });
    if (inFlight > 0) inFlight -= 1;
    if (inFlight > 0) return false;
    current = latest ?? rollback;
    latest = null;
    rollback = null;
    return true;
  };

  const run = async (prev, next, cmd, args) => {
    if (inFlight === 0) rollback = prev;
    inFlight += 1;
    if (next) current = next;
    let saved = null;
    try {
      onChange();
      try {
        saved = await invoke(cmd, args);
      } catch (err) {
        if (onError) onError(cmd, err);
        else throw err;
      }
    } finally {
      if (endSave(saved)) onChange();
    }
    return saved;
  };

  return {
    get: () => current,
    apply(next, opts = {}) {
      if (!next) return false;
      if (inFlight > 0) {
        record(next, opts);
        return false;
      }
      if (!isFresh(next, opts)) return false;
      current = next;
      return true;
    },
    save: (prev, next) => run(prev, next, "set_overlay_config", { config: next, base: prev }),
    patch: (prev, cmd, fields) => run(prev, prev ? { ...prev, ...fields } : null, cmd, fields),
  };
}
