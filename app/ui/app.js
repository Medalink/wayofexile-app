import { bindWebsiteDeletion } from "./delete-website.js";
import { experienceField } from "./experience.js";
import { init, openDialog, closeDialog, place, toast } from "./signal/signal.js";
import {
  experienceAge, causeChoices, isOlderState, WIDGETS, PRESETS, GEM_ROW_LIMIT, XPRISK_DEFAULT_Y, XPRISK_WIDTH_MIN, XPRISK_WIDTH_MAX, isXpriskAuto, fitXprisk, clampXpriskWidth, gemCount, h, icon, choiceItem, errorText, tauriInvoke, tauriListen, num, finite, compact, fmtDateTime, duration, pageButton,
  indexGame, partForRun, stepLists, primaryVendorRegex, filterAdvice, pobImpactSummary, pobImpactDeltas, applyPreset, applyOverlayStyle, withWidget, ignoresClicks, bundledArtUrl, createWidgetNode, fillWidget, placeWidgetNode, attachDrag,
} from "./shared.js";
import { initTitlebar } from "./titlebar.js";
import { initTelemetry } from "./telemetry.js";
import { createAdvisor } from "./advisor.js";
import { createGemJourney } from "./journey.js";
import { createTreeController } from "./tree.js";
import { loadTreeModel, treeSpriteUrl } from "./tree-loader.js";
import { ascendancyIdFor } from "./tree-model.js";
import { createGroupController, findFriendByName, primaryDpsOf, dpsLabelOf } from "./group.js";

const PITCH = 124;
const LANES = [
  { id: "areas", label: "Areas", glyph: "place" },
  { id: "skills", label: "Skills", glyph: "bolt" },
  { id: "items", label: "Items", glyph: "bag" },
  { id: "passives", label: "Passives", glyph: "puzzle" },
  { id: "time", label: "Time", glyph: "timer" },
];
const STEP_LANE = { skill: "skills", item: "items", passive: "passives" };
const laneOf = (step) => STEP_LANE[step.kind] ?? "passives";
const LANE_GLYPH = Object.fromEntries(LANES.map((lane) => [lane.id, lane.glyph]));
const GROUPS = [
  ["sessions", "Sessions"],
  ["areas", "Areas & maps"],
  ["levels", "Levels"],
  ["deaths", "Deaths"],
  ["rewards", "Rewards & bonuses"],
  ["builds", "Builds"],
  ["gear", "Gear, passives and PoB2 stats"],
];
const VIEWS = ["journey", "advisor", "stats", "tree", "gear", "group", "filter", "overlay", "vetting", "settings"];
const SUBVIEWS = {
  vetting: ["signals", "grader", "log"],
  settings: ["general", "sync", "updates"],
};

const $ = (id) => document.getElementById(id);
const xpRateLabel = (run) => run.xpRateMeasured ? "Measured XP/h" : "Estimated XP/h";
const renderExperience = experienceField($("xp-form"), async (args) => {
  const next = await call("set_experience", args);
  if (next) applySnapshot(next);
});
const setData = (node, key, value) => {
  if (node.dataset[key] !== value) node.dataset[key] = value;
};
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

let game = null;
let snap = null;
let overlayCfg = null;
let updater = null;
let uploadView = null;
let gamePending = false;
let builtKey = "";
let portraitSig = "";
let lastFocus = null;
let pendingCenter = true;
let showAllBonuses = false;
let posterKey = null;
let detailSpec = null;
const sigs = new Map();
const artCache = new Map();
const tileInfo = new WeakMap();
const graders = [];
let lastGradeSig = "";
let lastGradeStatus = null;
let deathsExpanded = false;
let pendingDeathFocus = null;
let compareSlowTimer = 0;
let websiteChars = null;
let websiteCharsBusy = false;
let websiteCharsConfirmSlug = null;
let ruler = null;
let vendorEditBuildId = null;
let filterEditBuildId = null;
let removeArmed = null;
let lastInTown = false;
let gearFormOpen = false;
let pageFormOpen = false;
let lastGearKey = "";
let pobStatus = null;
let pobGeneration = 0;
let pobRevision = 0;
let pobBusy = false;
let pobInstallBusy = false;
let pobError = "";
let pobOptions = { skillGroup: null, weaponSet: null, bossMode: null };
let eqWs = 1;
let eqTooltipPinned = false;
let eqTooltipAnchor = null;
let eqHoverAnchor = null;
let eqHoverTimer = 0;

const journey = $("journey");
const advisor = createAdvisor(artTile, installPob);
let startPage = "journey";
const gemJourney = createGemJourney(artTile, flushCenter);
const treePage = $("tree");
const tape = $("jx-tape");
const detail = $("jx-detail");
const hovertip = $("jx-hovertip");
const eqTooltip = $("eq-tooltip");
const treeCtrl = createTreeController({ call, applySnapshot, toast });
const groupCtrl = createGroupController({
  call,
  applySnapshot,
  toast,
  renderPaperDoll,
  renderSkillsDpsInto,
  pobResChip,
  treeCtrl,
  hideEqTooltip,
});
let hoverTimer = 0;

const OVERLAY_THEMES = [
  { label: "Vaal Cyan", bgColor: "#0c0f15", textColor: "#f3f5f8", accentColor: "#00d4ff" },
  { label: "Exalted Gold", bgColor: "#110e0a", textColor: "#f8f0dc", accentColor: "#f59e0b" },
  { label: "High Contrast", bgColor: "#000000", textColor: "#ffffff", accentColor: "#fde047" },
  { label: "Emerald", bgColor: "#0a1210", textColor: "#ecfdf5", accentColor: "#34d399" },
];

function showError(message) {
  setText($("banner-text"), message);
  $("banner").hidden = false;
}

async function call(cmd, args) {
  try {
    return await tauriInvoke(cmd, args);
  } catch (err) {
    showError(`${cmd}: ${errorText(err)}`);
    return undefined;
  }
}

const stepMeta = (step) => ({ passiveGraphId: step.passiveGraphId ?? null, title: step.title });

async function treeArt(key, meta) {
  const model = await loadTreeModel();
  if (!model) return null;
  if (meta?.ascendancy) {
    const id = ascendancyIdFor(model, meta.ascendancy);
    const art = model.ascendancyArt.find((entry) => entry.ascendancy === id);
    return art ? treeSpriteUrl(model, art.frame, 256) : null;
  }
  const index = model.bySkill.get(meta?.passiveGraphId) ?? model.byName.get(meta?.title?.toLowerCase() ?? "");
  const icon = index === undefined ? null : model.nodes[index].icon;
  return icon ? treeSpriteUrl(model, icon, 64) : null;
}

async function resolveArt(key, meta) {
  const local = await tauriInvoke("read_local_art", { key }).catch(() => null);
  if (local) return local;
  const bundled = await bundledArtUrl(key);
  if (bundled) return bundled;
  if (meta?.ascendancy || key.startsWith("pas-") || Number.isFinite(meta?.passiveGraphId)) return treeArt(key, meta);
  return null;
}

function loadArt(key, meta) {
  if (!key) return Promise.resolve(null);
  if (key.startsWith("zone-")) return Promise.resolve(`art/zones/${key}`);
  if (!artCache.has(key)) artCache.set(key, resolveArt(key, meta));
  return artCache.get(key);
}

function fillTile(tile) {
  const info = tileInfo.get(tile);
  if (!info) return;
  const targetKey = info.key;
  loadArt(targetKey, info.meta).then(async (primaryUrl) => {
    if (!tile.isConnected) return;
    let url = primaryUrl;
    if (!url && info.meta?.fallbackKey && info.meta.fallbackKey !== targetKey) {
      url = await loadArt(info.meta.fallbackKey, null);
    }
    if (!url || !tile.isConnected) return;
    const el = h("img", { class: info.cls, alt: "", src: url, dataset: { artKey: targetKey } });
    el.addEventListener("error", () => {
      if (el.isConnected) el.replaceWith(tile);
    }, { once: true });
    tile.replaceWith(el);
  });
}

function artTile(key, glyph, cls, meta) {
  const tile = h("span", { class: `${cls} jx-noart` }, icon(glyph));
  if (key) {
    tile.dataset.artKey = key;
    tileInfo.set(tile, { key, cls, meta });
    fillTile(tile);
  }
  return tile;
}

function renderPortrait(force) {
  const build = snap?.activeBuild;
  const key = build?.ascendancyArtKey ?? null;
  const sig = key ? `${key}|${build.ascendancy}` : "";
  const mark = $("build-btn-mark");
  const initial = build?.name?.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "-";
  setText(mark, initial);
  setData(mark, "active", String(Boolean(build)));
  if (!force && sig === portraitSig) return;
  portraitSig = sig;
  const slot = $("build-btn-art");
  slot.hidden = true;
  mark.hidden = false;
  if (!key) return;
  loadArt(key, { ascendancy: build.ascendancy }).then((url) => {
    if (portraitSig === sig && url) {
      slot.src = url;
      slot.hidden = false;
      mark.hidden = true;
    }
  });
}

function renderIf(key, sig, render) {
  if (sigs.get(key) === sig) return;
  sigs.set(key, sig);
  render();
}

function applySnapshot(next) {
  if (next && typeof next === "object") onState(next);
}

function fmtClock(ms) {
  if (!finite(ms) || ms <= 0) return "-";
  return new Date(ms).toLocaleTimeString("en-GB", { timeZone: "UTC" });
}

function fmtDeathStamp(entry) {
  if (finite(entry?.tsMs) && entry.tsMs > 0) {
    return fmtDateTime(entry.tsMs, { seconds: true, logClock: true });
  }
  return entry?.ts ? entry.ts.slice(0, 8) : "-";
}

function fmtOfferTime(ms) {
  return fmtDateTime(ms);
}

function offerStorageKey(charKey) {
  return `woex.dismissedOffer.${charKey}`;
}

function offerKey(offer) {
  return offer ? `${offer.path}|${offer.savedTsMs}` : "";
}

function isOfferDismissed(charKey, offer) {
  if (!charKey || !offer) return false;
  try {
    return localStorage.getItem(offerStorageKey(charKey)) === offerKey(offer);
  } catch {
    return false;
  }
}

function dismissOffer(charKey, offer) {
  if (!charKey || !offer) return;
  try {
    localStorage.setItem(offerStorageKey(charKey), offerKey(offer));
  } catch {
    return;
  }
}

function clearDismissedOffer(charKey) {
  if (!charKey) return;
  try {
    localStorage.removeItem(offerStorageKey(charKey));
  } catch {
    return;
  }
}

function isGradableClassJs(itemClass) {
  const norm = String(itemClass || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const known = new Set([
    "bodyarmours", "bodyarmour", "helmets", "helmet", "gloves", "boots", "belts", "belt",
    "amulets", "amulet", "rings", "ring", "lifeflasks", "manaflasks", "flasks", "charms",
    "jewels", "jewel", "foci", "focus", "quivers", "bucklers", "targes",
    "sceptres", "wands", "staves", "bows", "daggers", "spears", "flails", "crossbows",
    "talismans", "quarterstaves", "warstaves", "claws", "traps",
  ]);
  if (known.has(norm)) return true;
  return norm.endsWith("shields") || ["swords", "axes", "maces"].some((k) => norm.endsWith(k));
}

function classifyItemText(raw) {
  const lines = String(raw || "").split(/\r?\n/).slice(0, 6);
  const clsLine = lines.find((line) => line.trimStart().startsWith("Item Class:"));
  if (!clsLine) return "not-item";
  const cls = clsLine.slice(clsLine.indexOf(":") + 1).trim();
  if (!cls || !isGradableClassJs(cls)) return "non-gear";
  return snap?.activeBuild ? "guide-no-slot" : "needs-source";
}

function gradeEmptyMessage(reason, message) {
  if (reason === "waiting") return message || "Comparing with PoB2...";
  if (reason === "failed") return message || "PoB2 could not compare this item. Try again or recalculate in Equipment.";
  if (reason === "non-gear") return "No verdict for this item type.";
  if (reason === "guide-no-slot") return "Your guide has no target for this slot. Load a character snapshot to compare it with PoB2.";
  if (reason === "needs-source") return "Select a guide or load a character snapshot to grade gear.";
  if (reason === "not-item") return "Not a PoE2 item.";
  return "Paste an item above or press Ctrl+C in-game to compare.";
}

function hideHoverTip() {
  clearTimeout(hoverTimer);
  hoverTimer = 0;
  if (hovertip) hovertip.hidden = true;
}

function showHoverTip(spec, anchor) {
  if (!hovertip || !game) return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (!anchor.isConnected || detail.matches(":popover-open")) return;
    let tone = "accent";
    const kids = [];
    if (spec.type === "area") {
      const stop = game.stopById.get(spec.id);
      if (!stop) return;
      const visited = snap?.run?.visitedAreas?.includes(stop.id);
      const here = snap?.run?.areaId === stop.id;
      const stateLabel = here ? "You are here" : visited ? "Visited" : "Upcoming";
      tone = here ? "accent" : visited ? "success" : "neutral";
      kids.push(
        h("div", { class: "jx-hovertip-head" }, h("b", null, stop.name), h("span", { class: "sd-badge", dataset: { tone } }, stateLabel)),
        h("p", { class: "jx-hovertip-sub" }, `${stop.group} · Area level ${stop.level}`),
      );
      const bullets = [
        stop.reward ? `Permanent bonus: ${stop.reward}` : null,
        stop.boss ? `Boss: ${stop.boss}` : null,
        stop.trial ? "Trial of Ascendancy here" : null,
        stop.waypoint ? "Has waypoint" : null,
        ...(stop.quest ?? []).slice(0, 2).map((q) => `Quest: ${q}`),
      ].filter(Boolean);
      if (bullets.length) kids.push(h("ul", { class: "jx-hovertip-list" }, bullets.map((line) => h("li", null, line))));
      kids.push(h("p", { class: "jx-hovertip-foot" }, "Click for area details"));
    } else {
      const step = snap?.activeBuild?.steps?.find((entry) => entry.id === spec.id);
      if (!step) return;
      const { stateOf } = stepLists(snap);
      const state = stateOf(step);
      const stateText = state === "done"
        ? (step.autoTicked ? (step.autoTickReason || (step.kind === "passive" ? "Allocated" : "Equipped")) : "Done")
        : state === "due"
          ? "Due now"
          : `Lv ${step.level}`;
      tone = state === "done" ? "success" : state === "due" ? "pending" : "accent";
      kids.push(
        h("div", { class: "jx-hovertip-head" }, h("b", null, step.title), h("span", { class: "sd-badge", dataset: { tone } }, stateText)),
        h("p", { class: "jx-hovertip-sub" }, [step.label, `Target Lv ${step.level}`, step.sub].filter(Boolean).join(" · ")),
      );
      if (step.kind === "passive") {
        const node = finite(step.passiveGraphId) ? treeCtrl.getNode(step.passiveGraphId) : null;
        const stats = node?.stats ?? [];
        const choices = node?.choices ?? [];
        if (stats.length) {
          kids.push(h("ul", { class: "jx-hovertip-list" }, stats.slice(0, 5).map((line) => h("li", null, line))));
        }
        if (choices.length) {
          kids.push(h("p", { class: "jx-hovertip-foot" }, `Choose one of ${choices.length}`));
        } else if (!stats.length) {
          kids.push(h("p", { class: "jx-hovertip-foot" }, "Build passive node"));
        }
        kids.push(h("p", { class: "jx-hovertip-foot" }, "Click for details or Show on Tree"));
      } else if (step.kind === "item") {
        const mods = step.mods ?? [];
        if (mods.length) {
          kids.push(h("ul", { class: "jx-hovertip-list" }, mods.slice(0, 5).map((line) => h("li", null, line))));
        }
        const eqItem = (snap?.linkedCharacter?.equippedItems ?? []).find((entry) => slotMatchesStep(entry.slot, step, snap?.activeBuild?.format));
        if (eqItem) {
          const matchNote = finite(eqItem.gradePct) ? ` (${eqItem.gradePct}% match)` : "";
          kids.push(h("p", { class: "jx-hovertip-sub" }, `Currently equipped: ${eqItem.name || eqItem.base}${matchNote}`));
        }
        const missingHint = pobResistGapHint(pobStatus?.calc);
        if (missingHint) {
          kids.push(h("p", { class: "jx-hovertip-foot" }, missingHint));
        } else {
          kids.push(h("p", { class: "jx-hovertip-foot" }, "Copy in-game (Ctrl+C) to grade"));
        }
      } else if (step.kind === "skill") {
        const dpsEntry = matchSkillDps(step.title, pobStatus?.calc?.skillsDps);
        if (dpsEntry && finite(dpsEntry.combinedDps) && dpsEntry.combinedDps > 0) {
          const share = finite(dpsEntry.dpsSharePct) ? ` (${Math.round(dpsEntry.dpsSharePct)}%)` : "";
          const speed = finite(dpsEntry.speed) ? ` · ${dpsEntry.speed.toFixed(2)}/s` : "";
          kids.push(h("p", { class: "jx-hovertip-sub" }, `PoB2: ${compact(dpsEntry.combinedDps)} DPS${share}${speed}`));
        }
        const eqSkill = matchEquippedSkill(step.title, snap?.linkedCharacter?.equippedSkills);
        if ((eqSkill?.missingGuideSupports ?? []).length > 0) {
          kids.push(h("p", { class: "jx-hovertip-foot" }, `Missing supports: ${eqSkill.missingGuideSupports.join(", ")}`));
        }
        const supports = (step.supports ?? []).map((s) => s.name);
        if (supports.length) {
          kids.push(h("ul", { class: "jx-hovertip-list" }, h("li", null, `Supports: ${supports.join(", ")}`)));
        }
        kids.push(h("p", { class: "jx-hovertip-foot" }, "Click for linked supports"));
      }
    }
    hovertip.dataset.tone = tone;
    hovertip.replaceChildren(...kids);
    hovertip.hidden = false;
    place(hovertip, anchor, { side: "top", align: "start" });
  }, 110);
}

function showDetail(spec, anchor) {
  hideHoverTip();
  detailSpec = spec;
  fillDetail();
  if (detail.matches(":popover-open")) detail.hidePopover();
  detail.showPopover();
  place(detail, anchor, { side: "bottom", align: "start" });
}

function detailTick(step) {
  const { ticked } = stepLists(snap);
  const on = ticked.has(step.id);
  const level = finite(snap?.run?.level) ? snap.run.level : null;
  return h(
    "div",
    { class: "jx-detail-foot" },
    h("p", { class: "jx-detail-state" }, on ? (step.autoTicked ? (step.autoTickReason || "Auto-ticked") : "Ticked") : level != null && step.level <= level ? "Due now" : `Unlocks at level ${step.level}`),
    h("button", { class: "sd-btn sd-btn-sm", type: "button", dataset: { detailTick: "" }, onclick: () => tickStep(step.id, !on) }, on ? "Untick" : "Tick"),
  );
}

function fillDetail() {
  if (!detailSpec || !game) return;
  if (detailSpec.type === "area") {
    const stop = game.stopById.get(detailSpec.id);
    if (!stop) return;
    const visited = snap?.run?.visitedAreas?.includes(stop.id);
    const lines = [
      stop.boss ? `Boss: ${stop.boss}` : null,
      stop.reward ? `Permanent reward: ${stop.reward}` : null,
      ...(stop.choices ?? []).map((choice) => `Option: ${choice}`),
      stop.waypoint ? "Waypoint in this area" : null,
      stop.trial ? "Trial of Ascendancy here" : null,
      ...(stop.quest ?? []).map((quest) => `Quest: ${quest}`),
    ].filter(Boolean);
    detail.replaceChildren(
      h("h3", null, stop.name),
      h("p", null, `${stop.group} · level ${stop.level}`),
      lines.length ? h("ul", null, lines.map((line) => h("li", null, line))) : h("p", null, "No notes for this area."),
      h("div", { class: "jx-detail-foot" }, h("p", { class: "jx-detail-state" }, snap?.run?.areaId === stop.id ? "You are here" : visited ? "Visited" : "Not visited yet")),
    );
    return;
  }
  const step = snap?.activeBuild?.steps?.find((entry) => entry.id === detailSpec.id);
  if (!step) return;
  const supports = (step.supports ?? []).map((support) => h("li", { class: "jx-detail-support" }, artTile(support.artKey, "bolt", "jx-ico jx-ico-sm", { title: support.name }), support.name));
  const mods = (step.mods ?? []).map((mod) => h("li", null, mod));
  const passiveNode = step.kind === "passive" && finite(step.passiveGraphId) ? treeCtrl.getNode(step.passiveGraphId) : null;
  const passiveStats = (passiveNode?.stats ?? []).map((line) => h("li", null, line));
  const passiveChoices = (passiveNode?.choices ?? []).map(choiceItem);
  const treeBtn = step.kind === "passive" && finite(step.passiveGraphId)
    ? h("button", {
        class: "sd-btn sd-btn-ghost sd-btn-sm",
        type: "button",
        onclick: () => {
          if (detail.matches(":popover-open")) detail.hidePopover();
          treeCtrl.setInspectTarget(null);
          location.hash = "#tree";
          treeCtrl.focusNode(step.passiveGraphId);
        },
      }, "Show on Tree")
    : null;
  detail.replaceChildren(
    h("h3", null, step.title),
    h("p", null, [step.label, `level ${step.level}`, step.sub].filter(Boolean).join(" · ")),
    passiveStats.length ? h("ul", null, h("li", { class: "jx-detail-head" }, "Passive stats"), passiveStats) : null,
    passiveChoices.length ? h("ul", null, h("li", { class: "jx-detail-head" }, "Choose one"), passiveChoices) : null,
    supports.length ? h("ul", null, h("li", { class: "jx-detail-head" }, "Linked support gems"), supports) : null,
    mods.length ? h("ul", null, h("li", { class: "jx-detail-head" }, "Wanted mods"), mods) : null,
    treeBtn,
    detailTick(step),
  );
}

function refreshDetail() {
  if (!detail.matches(":popover-open") || detailSpec?.type !== "step") return;
  const step = snap?.activeBuild?.steps?.find((entry) => entry.id === detailSpec.id);
  const foot = detail.querySelector(".jx-detail-foot");
  if (step && foot) foot.replaceWith(detailTick(step));
}

async function tickStep(stepId, on) {
  applySnapshot(await call("tick_step", { stepId, on }));
}

function needAt(level) {
  return level >= 100 ? 0 : game.xp[level] - game.xp[level - 1];
}

function buildRuler() {
  const refs = { ticks: [], areas: [], steps: [], whens: [], counts: {} };
  const steps = snap?.activeBuild?.steps ?? [];
  const byLevel = new Map();
  for (const stop of game.stops) {
    if (!byLevel.has(stop.level)) byLevel.set(stop.level, []);
    byLevel.get(stop.level).push(stop);
  }
  const stopLevels = [...byLevel.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(1, ...[...byLevel.values()].map((list) => list.length));

  const areaLane = h("div", { class: "jx-ln", dataset: { lane: "areas" } });
  stopLevels.forEach((level, index) => {
    const span = Math.max(1, Math.min(101, stopLevels[index + 1] ?? 101) - level);
    const rows = byLevel.get(level).map((stop) => {
      const cap = h("span", { class: "jx-cap", style: { "--lines": 1 } }, h("span", { class: "jx-aname" }, stop.name));
      if (stop.reward) cap.append(h("span", { class: "jx-tag", dataset: { tone: "success" }, role: "img", "aria-label": "Permanent reward", title: `Permanent reward: ${stop.reward}` }, icon("gift")));
      const node = h(
        "div",
        { class: "jx-area", dataset: { area: stop.id, state: "next" } },
        h("button", {
          class: "jx-hit jx-areabtn",
          type: "button",
          onmouseenter: (event) => showHoverTip({ type: "area", id: stop.id }, event.currentTarget),
          onmouseleave: hideHoverTip,
          onfocus: (event) => showHoverTip({ type: "area", id: stop.id }, event.currentTarget),
          onblur: hideHoverTip,
          onclick: (event) => showDetail({ type: "area", id: stop.id }, event.currentTarget),
        }, artTile(stop.artKey, "place", "jx-areaart"), cap),
      );
      refs.areas.push({ node, id: stop.id });
      return h("div", { class: "jx-grow", style: { "--w": 24, "--wt": 44 } }, node);
    });
    areaLane.append(h("div", { class: "jx-group", style: { "--l": level, "--n": span } }, rows));
  });

  const laneEls = { areas: areaLane };
  const need = { areas: Math.min(240, Math.max(183, maxRows * 36)), skills: 109, items: 144, passives: 80 };
  for (const laneId of ["skills", "items", "passives"]) {
    const laneSteps = steps.filter((step) => laneOf(step) === laneId);
    const levels = new Map();
    for (const step of laneSteps) {
      if (!levels.has(step.level)) levels.set(step.level, []);
      levels.get(step.level).push(step);
    }
    const lane = h("div", { class: "jx-ln", dataset: { lane: laneId } });
    let most = 1;
    for (const [level, list] of [...levels].sort((a, b) => a[0] - b[0])) {
      most = Math.max(most, list.length);
      const slot = h("div", { class: "jx-slot", style: { "--l": Math.min(Math.max(level, 1), 100) }, dataset: list.length > 1 ? { many: "" } : {} });
      for (const step of list) {
        const nameId = `t-${step.id}`;
        const input = h("input", { class: "jx-cb-input", type: "checkbox", "aria-labelledby": nameId, onchange: () => tickStep(step.id, input.checked) });
        const mark = h("span", { class: "jx-mk", "aria-hidden": "true" }, icon("check"));
        const node = h(
          "div",
          { class: "jx-step", dataset: { step: step.id, state: "next" } },
          h("button", {
            class: "jx-hit jx-stepbtn",
            type: "button",
            onmouseenter: (event) => showHoverTip({ type: "step", id: step.id }, event.currentTarget),
            onmouseleave: hideHoverTip,
            onfocus: (event) => showHoverTip({ type: "step", id: step.id }, event.currentTarget),
            onblur: hideHoverTip,
            onclick: (event) => showDetail({ type: "step", id: step.id }, event.currentTarget),
          }, artTile(step.artKey, LANE_GLYPH[laneId], "jx-ico", stepMeta(step)), h("b", { class: "jx-sname", id: nameId }, step.title)),
          h("label", { class: "jx-cb" }, input, mark),
        );
        refs.steps.push({ node, step, mark, input });
        slot.append(node);
      }
      lane.append(slot);
    }
    if (most > 1) need[laneId] = Math.max(need[laneId], 12 + most * 42);
    laneEls[laneId] = lane;
  }

  const timeLane = h("div", { class: "jx-ln", dataset: { lane: "time" } });
  for (let level = 1; level <= 100; level++) {
    const time = h("b", { class: "jx-time" });
    const note = h("span", { class: "jx-time-note", hidden: true });
    const deaths = h("span", { class: "jx-time-deaths", hidden: true });
    const node = h("div", { class: "jx-when", style: { "--l": level }, dataset: { kind: "next" } }, time, h("span", { class: "jx-time-sub" }, note, deaths));
    refs.whens[level] = { node, time, note, deaths };
    timeLane.append(node);
  }
  laneEls.time = timeLane;

  const ticks = h("div", { class: "jx-ticks" });
  for (let level = 1; level <= 100; level++) {
    const node = h("div", { class: "jx-tick", style: { "--l": level }, dataset: { l: level, when: "next" } }, h("b", null, level));
    refs.ticks.push({ node, level });
    ticks.append(node);
  }
  const doneline = h("i", { class: "jx-doneline", hidden: true });
  ticks.append(doneline);

  const labels = h("div", { class: "jx-labels" }, h("div", { class: "jx-corner" }, h("span", { class: "jx-lbl-name" }, "Level")));
  for (const lane of LANES) {
    const count = h("span", { class: "jx-lane-count" });
    const bar = h("div", { class: "jx-lane-bar" }, h("i"));
    refs.counts[lane.id] = { count, bar };
    labels.append(h("div", { class: "jx-lbl", dataset: { laneLabel: lane.id } }, h("span", { class: "jx-lbl-name" }, icon(lane.glyph), lane.label), lane.id === "time" ? null : count, lane.id === "time" ? null : bar));
  }

  const nowBar = h("i", { class: "jx-now", hidden: true });
  const rulerEl = h("div", { class: "jx-ruler" }, ticks, LANES.map((lane) => laneEls[lane.id]), nowBar);
  const track = h("div", {
    class: "jx-track",
    style: {
      "--pitch": `${PITCH}px`, "--inset": "2px", "--gap-x": "2px", "--gap-y": "1px", "--slot-pad": "3px", "--stack-icon": "26px", "--stack-gap": "4px",
      "--areas-need": `${need.areas}px`, "--need-skills": `${need.skills}px`, "--need-items": `${need.items}px`, "--need-passives": `${need.passives}px`,
    },
  }, labels, rulerEl);

  const left = tape.scrollLeft;
  tape.replaceChildren(track);
  tape.scrollLeft = left;
  ruler = { ...refs, labels, nowBar, doneline };
  buildMap();
}

function buildMap() {
  const map = $("jx-map");
  for (const part of map.querySelectorAll(".jx-map-part")) part.remove();
  game.parts.forEach((part, index) => {
    const span = part.to - part.from + 1;
    const short = part.acts?.length === 1 ? String(part.acts[0]) : part.name;
    const node = h(
      "div",
      { class: "jx-map-part", title: `${part.name} · ${part.from} to ${part.to}`, dataset: { alt: String(index % 2) }, style: { "--l": part.from, "--span": span } },
      h("b", { class: "jx-map-name" }, part.name),
      h("b", { class: "jx-map-short", "aria-hidden": "true" }, short),
      h("span", null, `${part.from} to ${part.to}`),
    );
    if (part.artKey) {
      loadArt(part.artKey).then((url) => {
        if (url) node.prepend(h("img", { src: url, alt: "" }));
      });
    }
    map.prepend(node);
  });
}

function focusTarget(run) {
  if (finite(run?.level)) return { level: run.level, label: `level ${run.level}` };
  const stop = game?.stopById?.get(run?.areaId);
  if (stop?.level) return { level: stop.level, label: stop.name };
  const part = partForRun(game, run);
  if (part) return { level: part.from, label: part.name };
  return { level: null, label: null };
}

function updateRuler() {
  const run = snap.run;
  const level = finite(run.level) ? run.level : null;
  const { stateOf } = stepLists(snap);
  const visited = new Set(run.visitedAreas ?? []);
  if (level != null) journey.style.setProperty("--at", level);
  ruler.nowBar.hidden = level == null;
  ruler.doneline.hidden = level == null;

  for (const { node, level: tickLevel } of ruler.ticks) {
    setData(node, "when", level == null ? "next" : tickLevel < level ? "past" : tickLevel === level ? "now" : "next");
    const inBand = level != null && finite(run.safeRangeMin) && finite(run.safeRangeMax) && tickLevel >= run.safeRangeMin && tickLevel <= run.safeRangeMax;
    node.toggleAttribute("data-xp", inBand);
  }
  for (const { node, id } of ruler.areas) setData(node, "state", id === run.areaId ? "now" : visited.has(id) ? "done" : "next");
  const counts = { skills: [0, 0], items: [0, 0], passives: [0, 0] };
  for (const { node, step, mark, input } of ruler.steps) {
    const state = stateOf(step);
    setData(node, "state", state);
    setData(mark, "state", state);
    input.checked = state === "done";
    const lane = counts[laneOf(step)];
    lane[1] += 1;
    if (state === "done") lane[0] += 1;
  }
  const doneAreas = game.stops.filter((stop) => visited.has(stop.id)).length;
  counts.areas = [doneAreas, game.stops.length];
  for (const [laneId, [done, total]] of Object.entries(counts)) {
    const { count, bar } = ruler.counts[laneId];
    setText(count, `${done} of ${total}`);
    bar.style.setProperty("--p", total ? done / total : 0);
  }

  const times = new Map((run.levelTimes ?? []).map((entry) => [entry.level, entry]));
  for (let l = 1; l <= 100; l++) {
    const { node, time, note, deaths } = ruler.whens[l];
    const entry = times.get(l);
    let kind = "next";
    let text = "-";
    let noteText = "";
    if (level != null && l === level) {
      kind = "now";
      text = entry ? duration(entry.secs) : "now";
      noteText = entry ? "now" : "";
    } else if (level != null && l < level) {
      kind = "past";
      text = entry?.done ? duration(entry.secs) : "-";
    } else if (level != null && finite(run.xpPerHour) && run.xpPerHour > 0 && l < 100) {
      text = `~${duration((needAt(l) / run.xpPerHour) * 3600)}`;
    } else if (entry?.done) {
      kind = "past";
      text = duration(entry.secs);
    }
    setData(node, "kind", kind);
    setText(time, text);
    setText(note, noteText);
    note.hidden = !noteText;
    const unknownLevelLoss = level != null && l === level && !entry;
    const levelLost = unknownLevelLoss && finite(run.xpLostLevel) ? run.xpLostLevel : 0;
    const levelLostPct = unknownLevelLoss && finite(run.xpLostPctLevel) ? run.xpLostPctLevel : 0;
    const died = entry?.deaths ?? 0;
    const lost = finite(entry?.xpLost) ? entry.xpLost : 0;
    const lostPct = finite(entry?.xpLostPct) ? entry.xpLostPct : 0;
    let deathText = "";
    let deathTitle = "";
    if (died > 0) {
      deathText = `${died} ${died === 1 ? "death" : "deaths"}`;
      if (lost > 0) deathText += ` · -${compact(lost)}`;
      else if (lostPct > 0) deathText += ` · -${lostPct}%`;
      if (lost > 0 || lostPct > 0) {
        deathTitle = lost > 0 ? `Est. ${num(lost)} XP lost (-${lostPct}%) · nominal 10% endgame penalty` : `Est. -${lostPct}% XP lost (level unknown) · nominal 10% endgame penalty`;
      }
    } else if (levelLost > 0 || levelLostPct > 0) {
      deathText = levelLost > 0 ? `-${compact(levelLost)} XP` : `-${levelLostPct}% XP`;
      deathTitle = levelLost > 0 ? `Est. ${num(levelLost)} XP lost (-${levelLostPct}%) · nominal 10% endgame penalty` : `Est. -${levelLostPct}% XP lost (level unknown) · nominal 10% endgame penalty`;
    }
    setText(deaths, deathText);
    if (deathTitle) deaths.title = deathTitle;
    else deaths.removeAttribute("title");
    deaths.hidden = !deathText;
  }
}

function viewLevels() {
  const gutter = ruler?.labels.offsetWidth ?? 0;
  const first = tape.scrollLeft / PITCH + 1;
  const width = Math.max(1, (tape.clientWidth - gutter) / PITCH);
  return { first, width };
}

function syncView() {
  if (!ruler) return;
  const { first, width } = viewLevels();
  const map = $("jx-map");
  map.style.setProperty("--view-x", `${Math.max(0, (first - 1)).toFixed(2)}%`);
  map.style.setProperty("--view-w", `${Math.min(100, width).toFixed(2)}%`);
  const target = focusTarget(snap?.run);
  const back = $("jx-back");
  const hidden = !target.label || (target.level >= first - 0.5 && target.level <= first + width - 0.5);
  back.hidden = hidden;
  if (!hidden) {
    setText(back, `Back to ${target.label}`);
    back.dataset.side = target.level < first ? "left" : "right";
  }
}

function scrollToLevel(level, smooth) {
  if (!ruler || !tape.clientWidth) return;
  const { width } = viewLevels();
  const target = (Math.min(Math.max(level, 1), 100) - 1) * PITCH - ((width - 1) * PITCH) / 2;
  const max = tape.scrollWidth - tape.clientWidth;
  tape.scrollTo({ left: Math.min(Math.max(0, target), Math.max(0, max)), behavior: smooth ? "smooth" : "auto" });
}

function flushCenter() {
  if (!pendingCenter || !ruler || !tape.clientWidth) return;
  pendingCenter = false;
  const target = focusTarget(snap?.run);
  if (target.level != null) scrollToLevel(target.level, false);
  syncView();
}

function miniRow({ state, first, glyph, artKey, title, sub, away, detailSpec: spec, step, ticked }) {
  const meta = step ? stepMeta(step) : { title };
  const lead = step && state !== "next"
    ? (() => {
        const input = h("input", { class: "jx-cb-input", type: "checkbox", "aria-label": `Tick ${title}`, onchange: () => tickStep(step.id, input.checked) });
        input.checked = Boolean(ticked);
        return h("label", { class: "jx-cb" }, input, h("span", { class: "jx-mk", dataset: { state }, "aria-hidden": "true" }, icon("check")));
      })()
    : h("span", { class: "jx-cell" }, h("span", { class: "jx-mk", dataset: { state }, "aria-hidden": "true" }, icon("check")));
  const main = h(
    "button",
    { class: "jx-hit jx-mainbtn", type: "button", onclick: (event) => spec && showDetail(spec, event.currentTarget) },
    artTile(artKey, glyph, "jx-ico", meta),
    h("span", { class: "jx-txt" }, h("b", null, title), h("span", null, sub)),
    away,
  );
  return h("li", { class: "jx-mini", dataset: first ? { state, first: "" } : { state } }, lead, main);
}

function awayNode(level, now) {
  if (now == null) return h("span", { class: "jx-away" }, [`Lv ${level}`]);
  const gap = level - now;
  return h("span", { class: "jx-away" }, gap > 0 ? [num(gap), h("small", null, gap === 1 ? "level" : "levels")] : [`Lv ${level}`]);
}

function formatXpLostSummary(run) {
  const lost = finite(run.xpLostTotal) ? run.xpLostTotal : 0;
  const pct = finite(run.xpLostPctTotal) ? run.xpLostPctTotal : 0;
  const sess = finite(run.xpLostSession) ? run.xpLostSession : 0;
  const sessPct = finite(run.xpLostPctSession) ? run.xpLostPctSession : 0;
  if (lost <= 0 && pct <= 0) return { label: "0", badge: "", title: "", danger: false };
  const badge = lost > 0 ? `-${compact(lost)} XP` : `-${pct}% XP`;
  const parts = [lost > 0 ? `Est. ${num(lost)} XP lost (-${pct}%) · nominal 10% endgame penalty` : `Est. -${pct}% XP lost (level unknown) · nominal 10% endgame penalty`];
  if (sess > 0 && sess !== lost) {
    parts.push(`${num(sess)} XP this session (-${sessPct}%)`);
  } else if (sessPct > 0 && sessPct !== pct) {
    parts.push(`-${sessPct}% this session`);
  }
  if (lost > 0 && finite(run.xpPerHour) && run.xpPerHour > 0) {
    parts.push(`~${duration((lost * 3600) / run.xpPerHour)} farming`);
  }
  let label = lost > 0 ? `-${compact(lost)} (-${pct}%)` : `-${pct}%`;
  if (sess > 0 && sess !== lost) {
    label += ` · -${compact(sess)} sess`;
  }
  return { label, badge, title: parts.join(" · "), danger: true };
}

function showUnclearHistory(id, run) {
  const note = $(id);
  const amount = run.unclearHistory;
  note.hidden = !amount?.sessions;
  if (note.hidden) return;
  const share = amount.seconds ? duration(amount.seconds) : `${amount.sessions} session${amount.sessions === 1 ? "" : "s"}`;
  setText(note, `${share} may belong to another of your characters.`);
}

function renderStage() {
  const run = snap.run;
  const level = finite(run.level) ? run.level : null;
  const part = partForRun(game, run);
  const lists = stepLists(snap);
  const stop = game.stopById.get(run.areaId);

  setText($("jx-level"), level != null ? String(level) : "-");
  $("jx-lvl-sync").hidden = run.levelSource !== "unknown";
  $("jx-lvl-ctl").hidden = run.levelSource !== "manual";
  $("lvl-auto").hidden = run.levelSource !== "manual";
  setText($("jx-part"), part ? `${part.name} · ${part.note}` : run.hasRealEvents ? "Unknown act" : "Act");
  setText($("jx-zone"), run.areaName ?? (run.hasRealEvents ? "Unknown area" : "No area yet"));

  const partIndex = part ? game.parts.indexOf(part) : -1;
  setText($("jx-pips-label"), part ? `${part.name} · ${partIndex + 1} of ${game.parts.length}` : "");

  const needed = finite(run.xpNeededInLevel) ? run.xpNeededInLevel : 0;
  const have = finite(run.projectedXpInLevel) ? run.projectedXpInLevel : null;
  const ratio = needed > 0 && have != null ? Math.min(1, Math.max(0, have / needed)) : 0;
  setText($("jx-xp-text"), level != null && level >= 100 ? "Max level" : needed > 0 && have != null ? `${num(have)} / ${num(needed)}` : "-");
  $("jx-xp-bar").style.setProperty("--p", ratio);
  if (needed > 0 && have != null) $("jx-xp-bar").setAttribute("aria-valuenow", String(Math.round(ratio * 1000) / 10));
  else $("jx-xp-bar").removeAttribute("aria-valuenow");
  renderExperience(run);
  setText($("jx-xp-label"), experienceAge(run) || "Experience");
  setText($("xp-rate"), xpRateLabel(run));
  setText($("jx-xph"), finite(run.xpPerHour) ? compact(run.xpPerHour) : "-");
  setText($("jx-ttl"), duration(run.ttlSecs));
  setText($("jx-range"), finite(run.safeRangeMin) && finite(run.safeRangeMax) ? `${run.safeRangeMin} to ${run.safeRangeMax}` : "-");
  const badge = $("jx-penalty");
  if (finite(run.xpPenaltyPct)) {
    setText(badge, `${run.xpPenaltyPct}% XP`);
    setData(badge, "tone", run.xpPenaltyPct < 100 ? "pending" : "success");
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  setText($("jx-sess"), run.hasRealEvents ? duration(run.sessionSecs) : "-");
  showUnclearHistory("jx-history-note", run);
  setText($("jx-deaths"), finite(run.deaths) ? String(run.deaths) : "-");
  const xpLostBadge = $("jx-xp-lost");
  const xpLostInfo = formatXpLostSummary(run);
  if (xpLostInfo.danger) {
    setText(xpLostBadge, xpLostInfo.badge);
    xpLostBadge.title = xpLostInfo.title;
    xpLostBadge.hidden = false;
  } else {
    xpLostBadge.hidden = true;
    xpLostBadge.removeAttribute("title");
  }

  const used = lists.steps.filter((step) => step.kind === "skill" && lists.ticked.has(step.id) && (level == null || step.level <= level));
  $("jx-skills-row").hidden = used.length === 0;
  renderIf("inuse", `${level == null}:${used.map((step) => step.id).join()}`, () => {
    $("jx-inuse").replaceChildren(...used.slice(0, 10).map((step) => h("span", { title: step.title }, artTile(step.artKey, "bolt", "jx-ico", stepMeta(step)))));
  });

  renderIf("donow", lists.due.map((step) => `${step.id}`).join(), () => {
    $("jx-donow").replaceChildren(...lists.due.map((step) => miniRow({ state: "due", first: false, glyph: LANE_GLYPH[laneOf(step)], artKey: step.artKey, title: step.title, sub: `${step.label} · level ${step.level}`, away: awayNode(step.level, level), detailSpec: { type: "step", id: step.id }, step, ticked: false })));
  });
  setText($("jx-donow-n"), lists.due.length ? String(lists.due.length) : "");
  setText($("jx-donow-none"), level == null && snap.activeBuild ? "Set your level to see due steps" : "Nothing due");
  $("jx-donow-none").hidden = lists.due.length > 0;
  $("jx-donow").hidden = lists.due.length === 0;
  $("jx-donow-box").toggleAttribute("data-empty", lists.due.length === 0);
  $("tick-all").hidden = lists.due.length === 0;

  const stopFloor = stop?.level ?? (part ? Math.max(0, part.from - 1) : 0);
  const minStopLevel = Math.max(level ?? 0, stopFloor);
  const upcoming = [
    ...(level != null ? lists.upcoming.map((step) => ({ key: step.id, level: step.level, step })) : []),
    ...game.stops.filter((entry) => entry.level > minStopLevel && !(run.visitedAreas ?? []).includes(entry.id)).map((entry) => ({ key: entry.id, level: entry.level, stop: entry })),
  ].sort((a, b) => a.level - b.level).slice(0, 3);
  setText($("jx-next-meta"), upcoming.length ? String(upcoming.length) : "");
  renderIf("next", `${level ?? "-"}:${minStopLevel}:${upcoming.map((entry) => entry.key).join()}`, () => {
    $("jx-next").replaceChildren(...upcoming.map((entry, index) => entry.step
      ? miniRow({ state: "next", first: index === 0, glyph: LANE_GLYPH[laneOf(entry.step)], artKey: entry.step.artKey, title: entry.step.title, sub: `${entry.step.label} · level ${entry.step.level}`, away: awayNode(entry.level, level), detailSpec: { type: "step", id: entry.step.id }, step: entry.step })
      : miniRow({ state: "next", first: index === 0, glyph: "place", artKey: entry.stop.artKey, title: entry.stop.name, sub: `${entry.stop.group} · level ${entry.stop.level}`, away: awayNode(entry.level, level), detailSpec: { type: "area", id: entry.stop.id } })));
    if (!upcoming.length) $("jx-next").replaceChildren(h("li", { class: "jx-none" }, "Nothing planned"));
  });

  const ticks = snap.progress?.tickedStepIds ?? [];
  const recent = ticks.map((id) => lists.steps.find((step) => step.id === id)).filter((step) => step && (level == null || step.level <= level)).slice(-2).reverse();
  setText($("jx-before-meta"), recent.length ? String(recent.length) : "");
  renderIf("before", `${level ?? "-"}:${recent.map((step) => step.id).join()}`, () => {
    $("jx-before").replaceChildren(...(recent.length
      ? recent.map((step) => miniRow({ state: "done", first: false, glyph: LANE_GLYPH[laneOf(step)], artKey: step.artKey, title: step.title, sub: `${step.label} · level ${step.level}`, away: awayNode(step.level, level), detailSpec: { type: "step", id: step.id }, step, ticked: true }))
      : [h("li", { class: "jx-none" }, "Nothing ticked yet")]));
  });

  const atlasOn = (level != null && level >= game.atlasFrom) || (part != null && part.from >= game.atlasFrom);
  renderBonuses(run);
  renderMapRuns(run, atlasOn);
  $("jx-atlas").hidden = !atlasOn;
  if (atlasOn) {
    const counts = snap.progress?.atlasCounts ?? {};
    const totalPts = game.atlas.reduce((sum, tree) => sum + (counts[tree.id] ?? 0), 0);
    const totalCap = game.atlas.reduce((sum, tree) => sum + (tree.notables ?? 0), 0);
    setText($("jx-atlas-badge"), `${totalPts}/${totalCap}${run.atlasUncertain ? " · Not certain" : ""}`);
    renderIf("atlas", game.atlas.map((tree) => `${tree.id}:${counts[tree.id] ?? 0}`).join(), () => {
      $("jx-atlas-rows").replaceChildren(...game.atlas.map((tree) => {
        const count = counts[tree.id] ?? 0;
        const step = (delta, glyph, label) => h("button", { class: "sd-btn sd-btn-icon sd-btn-sm jx-step-btn", type: "button", "aria-label": `${label} ${tree.name}`, onclick: async () => applySnapshot(await call("set_atlas", { treeId: tree.id, delta })) }, icon(glyph));
        return h("div", { class: "jx-atlas-row" }, h("div", { class: "jx-atlas-name" }, h("b", null, tree.name), h("span", { class: "jx-atlas-count" }, `${count} of ${tree.notables}`), h("div", { class: "jx-atlas-bar", style: { "--p": tree.notables ? Math.min(1, count / tree.notables) : 0 } }, h("i"))), step(-1, "minus", "Remove point from"), step(1, "plus", "Add point to"));
      }));
    });
  }

  const key = stop?.artKey ?? run.areaArtKey ?? part?.artKey ?? "zone-oldforest.webp";
  if (key !== posterKey) {
    posterKey = key;
    const poster = $("jx-poster");
    poster.hidden = true;
    loadArt(key).then((url) => {
      if (posterKey === key && url) {
        poster.src = url;
        poster.hidden = false;
      }
    });
  }

  const map = $("jx-map");
  $("jx-map-fill").hidden = level == null;
  $("jx-map-now").hidden = level == null;
  if (level != null) {
    map.setAttribute("aria-valuenow", String(level));
    map.style.setProperty("--at", level);
    setText($("jx-map-level"), String(level));
  } else {
    map.removeAttribute("aria-valuenow");
    setText($("jx-map-level"), "");
  }
  renderPrep();
}

function renderBonuses(run) {
  const bonuses = run.campaignBonuses ?? [];
  const total = bonuses.length;
  const earned = bonuses.filter((entry) => entry.status === "earned").length;
  const missed = bonuses.filter((entry) => entry.status === "missed");
  const badge = $("jx-bonuses-badge");
  if (missed.length > 0) {
    setText(badge, `${missed.length} missed`);
    setData(badge, "tone", "pending");
  } else if (total > 0 && earned === total) {
    setText(badge, `All ${total} earned`);
    setData(badge, "tone", "success");
  } else {
    setText(badge, `${earned} of ${total}`);
    setData(badge, "tone", "neutral");
  }
  const toggleBtn = $("jx-bonuses-all");
  toggleBtn.setAttribute("aria-pressed", String(showAllBonuses));

  const visible = showAllBonuses
    ? bonuses
    : missed.length > 0
      ? missed
      : bonuses.filter((entry) => entry.status === "upcoming").slice(0, 2);

  const list = $("jx-bonuses-list");
  const none = $("jx-bonuses-none");
  list.hidden = visible.length === 0;
  none.hidden = visible.length > 0;
  if (!visible.length) {
    setText(none, earned === total && total > 0 ? "All campaign bonuses earned" : "No missed campaign bonuses");
  }

  const sig = JSON.stringify([showAllBonuses, visible.map((b) => [b.stopId, b.status, b.autoDetected, b.chosen ?? null])]);
  renderIf("bonuses", sig, () => {
    const focusedInput = document.activeElement?.closest?.("#jx-bonuses-list li");
    const focusedStop = focusedInput?.dataset?.stopId ?? null;
    list.replaceChildren(...visible.map((bonus) => {
      const checked = bonus.status === "earned";
      const state = checked ? "done" : bonus.status === "missed" ? "due" : "next";
      const input = h("input", {
        class: "jx-cb-input",
        type: "checkbox",
        checked,
        "aria-label": `${bonus.reward} in ${bonus.areaName}`,
        onchange: async () => {
          const wanted = input.checked;
          const next = await call("toggle_campaign_bonus", { stopId: bonus.stopId, claimed: wanted });
          if (next) {
            applySnapshot(next);
          } else {
            input.checked = !wanted;
          }
        },
      });
      const lead = h(
        "label",
        { class: "jx-cb" },
        input,
        h("span", { class: "jx-mk", dataset: { state }, "aria-hidden": "true" }, icon("check")),
      );
      const subParts = [bonus.areaName, bonus.group];
      if (bonus.boss) subParts.push(bonus.boss);
      const choices = game?.stopById?.get(bonus.stopId)?.choices ?? [];
      const choiceNode = bonus.status === "earned" && bonus.chosen
        ? h("span", { class: "jx-bonus-choices", title: bonus.chosen }, h("span", null, bonus.chosen))
        : choices.length
          ? h(
              "span",
              { class: "jx-bonus-choices", title: choices.join("\n") },
              ...(bonus.chosen ? [h("span", null, `Picked: ${bonus.chosen}`)] : []),
              ...choices.map((choice) => h("span", null, choice)),
            )
          : null;
      const tag = bonus.autoDetected
        ? h("span", { class: "sd-badge", dataset: { tone: "success" } }, "Auto")
        : bonus.status === "missed"
          ? h("span", { class: "sd-badge", dataset: { tone: "pending" } }, "Missed")
          : h("span", { class: "jx-bonus-meta" }, `Lv ${bonus.level}`);
      const main = h(
        "button",
        { class: "jx-hit", type: "button", onclick: (event) => showDetail({ type: "area", id: bonus.stopId }, event.currentTarget) },
        h(
          "span",
          { class: "jx-txt" },
          h("b", null, bonus.reward),
          choiceNode,
          h("span", null, subParts.join(" · ")),
        ),
        tag,
      );
      return h("li", { class: "jx-bonus", dataset: { stopId: bonus.stopId, status: bonus.status } }, lead, main);
    }));
    if (focusedStop) {
      const nextTarget = list.querySelector(`li[data-stop-id="${CSS.escape(focusedStop)}"] input`)
        ?? list.querySelector("li input")
        ?? toggleBtn;
      nextTarget?.focus?.({ preventScroll: true });
    }
  });
}

function renderMapRuns(run, atlasOn) {
  const runs = run.mapRuns ?? [];
  const box = $("jx-maps");
  const show = atlasOn || runs.length > 0;
  box.hidden = !show;
  if (!show) return;

  const meta = $("jx-maps-meta");
  const active = runs.find((entry) => entry.active);
  if (active) {
    setText(meta, `T${active.tier} · ${duration(active.secs)}`);
    setData(meta, "tone", "accent");
  } else if (run.mapsCompleted > 0) {
    const label = run.mapsCompleted === 1 ? "run" : "runs";
    const avg = finite(run.mapAvgSecs) ? ` · avg ${duration(run.mapAvgSecs)}` : "";
    setText(meta, `${run.mapsCompleted} ${label}${avg}`);
    setData(meta, "tone", "success");
  } else {
    setText(meta, "Ready");
    setData(meta, "tone", "neutral");
  }

  const list = $("jx-maps-list");
  const none = $("jx-maps-none");
  list.hidden = runs.length === 0;
  none.hidden = runs.length > 0;

  const sig = JSON.stringify(runs.map((r) => [r.areaId, r.tier, r.startedTs, r.active ? -1 : r.secs, r.deaths, r.xpLost, r.xpLostPct, r.portals, r.active]));
  renderIf("mapruns", sig, () => {
    list.replaceChildren(...runs.map((entry) => {
      const hm = entry.startedTs ? entry.startedTs.slice(0, 5) : "";
      const subParts = [`Lv ${entry.areaLevel}`];
      if (entry.portals > 1) subParts.push(`${entry.portals} portals`);
      if (hm) subParts.push(hm);
      const badges = [h("span", { class: "jx-maprun-dur" }, duration(entry.secs))];
      if (entry.deaths > 0) {
        badges.push(h("span", { class: "sd-badge", dataset: { tone: "danger" } }, `${entry.deaths} ${entry.deaths === 1 ? "death" : "deaths"}`));
      }
      const lost = finite(entry.xpLost) ? entry.xpLost : 0;
      const lostPct = finite(entry.xpLostPct) ? entry.xpLostPct : 0;
      if (lost > 0 || lostPct > 0) {
        const lostTitle = lost > 0 ? `Est. ${num(lost)} XP lost (-${lostPct}%) · nominal 10% endgame penalty` : `Est. -${lostPct}% XP lost (level unknown) · nominal 10% endgame penalty`;
        badges.push(h("span", { class: "sd-badge jx-maprun-xplost", dataset: { tone: "danger" }, title: lostTitle }, lost > 0 ? `-${compact(lost)} XP` : `-${lostPct}% XP`));
      }
      return h(
        "li",
        { class: "jx-maprun", dataset: { active: String(entry.active), areaId: entry.areaId } },
        h("span", { class: "sd-badge jx-maprun-tier", dataset: { tone: entry.active ? "accent" : "neutral" } }, `T${entry.tier}`),
        h("div", { class: "jx-maprun-main" }, h("b", null, entry.areaName), h("span", null, subParts.join(" · "))),
        h("div", { class: "jx-maprun-stats" }, ...badges),
      );
    }));
  });
  if (active) {
    const durEl = list.querySelector('li[data-active="true"] .jx-maprun-dur');
    if (durEl) setText(durEl, duration(active.secs));
  }
}

function renderPrep() {
  const run = snap.run;
  const build = snap.activeBuild;
  const prep = $("jx-prep");
  const inTown = Boolean(run.inTown);
  if (inTown !== lastInTown) {
    if (inTown || !(vendorEditBuildId || filterEditBuildId || prep.contains(document.activeElement))) {
      prep.open = inTown;
    }
    lastInTown = inTown;
  }
  setData(prep, "town", String(inTown));
  setText($("jx-prep-h"), inTown ? "Town stop" : "Town & filter");
  const advice = filterAdvice(snap, game);
  const badge = $("jx-prep-badge");
  setText(badge, inTown ? "In town" : advice.stage);
  setData(badge, "tone", inTown ? "accent" : "neutral");

  const regex = primaryVendorRegex(snap);
  setText($("jx-vendor-label"), regex?.label ?? "Vendor regex");
  setText($("jx-vendor-code"), regex ? regex.pattern : "");
  $("jx-vendor-code").hidden = !regex;
  $("jx-vendor-empty").hidden = Boolean(regex);
  const srcBadge = $("jx-vendor-src");
  if (regex) {
    setText(srcBadge, regex.source === "custom" ? "Custom" : regex.source === "suggested" ? "Suggested" : "Guide");
    setData(srcBadge, "tone", regex.source === "custom" ? "accent" : regex.source === "suggested" ? "neutral" : "success");
    srcBadge.hidden = false;
  } else {
    srcBadge.hidden = true;
  }
  $("jx-vendor-copy").hidden = !regex;
  $("jx-vendor-edit").hidden = !build;
  if (!build || (vendorEditBuildId && build.id !== vendorEditBuildId)) {
    $("jx-vendor-form").hidden = true;
    $("jx-vendor-edit").setAttribute("aria-expanded", "false");
    vendorEditBuildId = null;
  }

  const lf = snap.lootFilter;
  const activeLf = lf?.activeFilter ?? null;
  const filterBadge = $("jx-filter-status");
  if (advice.failed) {
    setText(filterBadge, `${advice.activeId ?? "Filter"} (failed)`);
    setData(filterBadge, "tone", "danger");
  } else if (activeLf) {
    setText(filterBadge, activeLf.displayName);
    setData(filterBadge, "tone", lf.strictnessFit === "too-strict" || lf.hiddenCount > 0 ? "pending" : "success");
  } else if (advice.activeId) {
    setText(filterBadge, advice.activeId);
    setData(filterBadge, "tone", "success");
  } else {
    setText(filterBadge, "None detected");
    setData(filterBadge, "tone", advice.stage === "Maps" || advice.stage === "To level 100" ? "pending" : "neutral");
  }
  const lfNote = lf?.advice
    ? lf.advice
    : `${advice.stage} strictness: ${advice.strictness}. ${advice.note}.`;
  setText($("jx-filter-stage"), lfNote);
  $("jx-filter-edit").hidden = !build;
  if (!build || (filterEditBuildId && build.id !== filterEditBuildId)) {
    $("jx-filter-form").hidden = true;
    $("jx-filter-edit").setAttribute("aria-expanded", "false");
    filterEditBuildId = null;
  }

  const linksSig = JSON.stringify([advice.localFilters, advice.guideFilters]);
  renderIf("prep-filters", linksSig, () => {
    const rows = [];
    for (const filter of advice.guideFilters) {
      rows.push(h(
        "div",
        { class: "jx-filter-row" },
        h("span", { title: filter.url }, filter.label),
        h("button", { class: "sd-btn sd-btn-sm", type: "button", "aria-label": `Copy link for ${filter.label}`, onclick: async () => {
          const ok = await call("copy_text", { text: filter.url });
          if (ok !== undefined) toast("Filter link copied", { tone: "success" });
        } }, "Copy link"),
      ));
    }
    if (advice.localFilters.length) {
      rows.push(h("div", { class: "jx-filter-row" }, h("span", null, `Local .filter files: ${advice.localFilters.slice(0, 3).join(", ")}`)));
    }
    $("jx-filter-links").replaceChildren(...rows);
  });
}

function renderSparkline(levelTimes) {
  const done = (levelTimes ?? [])
    .filter((entry) => entry?.done && finite(entry.secs) && entry.secs > 0)
    .sort((a, b) => a.level - b.level);
  const points = done
    .map((entry) => (game ? needAt(entry.level) : 0))
    .map((xp, index) => (finite(xp) && xp > 0 ? xp / done[index].secs : null))
    .filter((rate) => rate != null)
    .slice(-8);
  const sig = points.map((p) => Math.round(p)).join(",");
  renderIf("sb-spark", sig, () => {
    const svg = $("sb-spark");
    const line = $("sb-spark-line");
    const fill = $("sb-spark-fill");
    const dot = $("sb-spark-dot");
    if (points.length < 2) {
      setData(svg, "empty", "true");
      line.setAttribute("d", "M3 16 L59 16");
      fill.setAttribute("d", "M3 16 L59 16 L59 22 L3 22 Z");
      dot.setAttribute("x", "57");
      dot.setAttribute("y", "14");
      return;
    }
    setData(svg, "empty", "false");
    const max = Math.max(...points);
    const min = Math.min(...points);
    const range = max - min || 1;
    const coords = points.map((value, index) => [
      3 + (index / (points.length - 1)) * 56,
      19 - ((value - min) / range) * 16,
    ]);
    const path = coords.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
    const first = coords[0];
    const last = coords[coords.length - 1];
    line.setAttribute("d", path);
    fill.setAttribute("d", `${path} L${last[0].toFixed(1)} 22 L${first[0].toFixed(1)} 22 Z`);
    dot.setAttribute("x", (last[0] - 2).toFixed(1));
    dot.setAttribute("y", (last[1] - 2).toFixed(1));
  });
}

function renderOverlayDock() {
  const cfg = overlayState();
  const visible = Boolean(cfg?.visible);
  const shown = cfg ? WIDGETS.filter((widget) => cfg.widgets?.[widget.id]?.enabled).length : 0;
  const tone = visible ? "accent" : "neutral";
  const btn = $("sb-dock-overlay");
  setData(btn, "tone", tone);
  btn.setAttribute("aria-pressed", String(visible));
  setData($("sb-overlay-card"), "tone", tone);
  setText($("sb-overlay-state"), visible ? (cfg?.editMode ? "Overlay on (Edit mode)" : "Overlay on") : "Overlay off");
  setText($("sb-overlay-widgets"), `${shown}/${WIDGETS.length}`);
  setData($("sb-overlay-widgets"), "tone", tone);
}

function renderChrome() {
  const run = snap.run;
  const health = snap.health;
  const reading = Boolean(health.watching && health.clientLogFound);
  const watchTone = reading ? "success" : "pending";
  const watchLabel = reading ? "Reading Client.txt" : "Waiting for log";
  for (const id of ["watch-status", "sb-watch"]) {
    setText($(id), watchLabel);
    setData($(id), "tone", watchTone);
  }
  for (const id of ["watch-dot", "scan-card", "sb-dock-log", "sb-log-card"]) {
    setData($(id), "tone", watchTone);
  }
  const patch = run.patch ?? "-";
  setText($("m-patch"), patch);
  setText($("scan-patch-badge"), patch);
  setText($("m-log"), fmtClock(health.lastReadTsMs));
  const activeChar = snap.activeCharacter ?? null;
  const charConfidence = run.characterConfidence;
  const charBtn = $("char-btn");
  const charState = $("char-state");
  setText($("char-btn-name"), activeChar || "Waiting...");
  setData($("char-dot"), "tone", charConfidence === "confirmed" ? "success" : charConfidence === "assumed" ? "accent" : "pending");
  if (charState) charState.hidden = !(activeChar && charConfidence === "assumed");
  if (charBtn) {
    const label = activeChar
      ? (charConfidence === "assumed"
        ? `${activeChar}, assumed. Choose or switch character`
        : `${activeChar}, confirmed. Choose or switch character`)
      : "Waiting for character. Choose or switch character";
    charBtn.setAttribute("aria-label", label);
    charBtn.title = characterStatus();
  }
  const build = snap.activeBuild;
  const buildLabel = build?.name ?? "No build selected";
  setText($("build-btn-name"), buildLabel);
  const buildBtn = $("build-btn");
  if (buildBtn) {
    buildBtn.setAttribute("aria-label", `${buildLabel}. Choose or import build`);
    buildBtn.title = buildLabel;
  }
  updateTabOverflow();
  renderPortrait(false);
  setText($("sb-build"), run.buildLoadedName ?? (build ? "selected" : "none"));
  const filterId = run.filterLoadedId ?? health.configFilterId;
  setText($("sb-filter"), filterId ? `${filterId}${run.filterLoadedOk === false ? " (failed)" : ""}` : "none");
  const log = run.recentLog ?? [];
  const latest = log[log.length - 1];
  const latestText = latest ? `${latest.ts} ${latest.text}` : "No log line yet";
  setText($("sb-last"), latestText);
  setText($("scan-last"), latestText);

  const level = finite(run.level) ? run.level : null;
  const xphText = finite(run.xpPerHour) ? `${compact(run.xpPerHour)}/h` : "-";
  setText($("sb-xph"), xphText);
  const ttlText = finite(run.ttlSecs) && run.ttlSecs > 0 ? duration(run.ttlSecs) : "";
  setText($("sb-ttl"), ttlText);
  $("sb-ttl").hidden = !ttlText;
  setText($("sb-pace-title"), finite(run.xpPerHour) ? `${compact(run.xpPerHour)} XP per hour` : "No pace measured yet");
  setText($("sb-pace-badge"), level != null ? `Lv ${level}` : "-");
  setData($("sb-pace-badge"), "tone", level != null ? "accent" : "neutral");
  setText($("sb-pace-ttl"), duration(run.ttlSecs));
  setText($("sb-pace-range"), finite(run.safeRangeMin) && finite(run.safeRangeMax) ? `${run.safeRangeMin} to ${run.safeRangeMax}` : "-");
  setText($("sb-pace-sess"), run.hasRealEvents ? duration(run.sessionSecs) : "-");
  setText($("sb-pace-deaths"), finite(run.deaths) ? String(run.deaths) : "-");
  const paceXpLost = $("sb-pace-xplost");
  if (!run.hasRealEvents) {
    setText(paceXpLost, "-");
    paceXpLost.removeAttribute("data-tone");
    paceXpLost.removeAttribute("title");
  } else {
    const info = formatXpLostSummary(run);
    setText(paceXpLost, info.label);
    if (info.danger) {
      setData(paceXpLost, "tone", "danger");
      paceXpLost.title = info.title;
    } else {
      paceXpLost.removeAttribute("data-tone");
      paceXpLost.removeAttribute("title");
    }
  }
  renderSparkline(run.levelTimes);

  if (game) {
    const part = partForRun(game, run);
    const partIndex = part ? game.parts.indexOf(part) : -1;
    const visited = new Set(run.visitedAreas ?? []);
    const partStats = game.parts.map((entry, index) => {
      const stops = game.stops.filter((stop) => stop.group === entry.name || stop.group?.startsWith(`${entry.name} `));
      const count = stops.filter((stop) => visited.has(stop.id)).length;
      const total = stops.length;
      const when = partIndex < 0 ? "next" : index < partIndex ? "past" : index === partIndex ? "now" : "next";
      const ratio = total > 0 ? count / total : when === "past" ? 1 : when === "now" ? 0.5 : 0;
      const pct = Math.max(18, Math.round(ratio * 100));
      return { name: entry.name, count, total, when, pct };
    });
    setText($("sb-part"), part ? part.name : "-");
    setText($("sb-skyline-zone"), run.areaName ?? "No area yet");
    setText($("sb-skyline-badge"), part ? `${partIndex + 1} of ${game.parts.length}` : "-");
    setData($("sb-skyline-badge"), "tone", part ? "accent" : "neutral");
    renderIf("sb-skyline", JSON.stringify(partStats), () => {
      $("sb-skyline").replaceChildren(...partStats.map((entry) => h("i", { dataset: { when: entry.when }, style: { "block-size": `${entry.pct}%` } })));
      $("sb-skyline-rows").replaceChildren(...partStats.map((entry) => h("div", null, h("dt", null, entry.name), h("dd", null, entry.total > 0 ? `${entry.count}/${entry.total}` : entry.when === "now" ? "active" : "-"))));
    });

    const advice = filterAdvice(snap, game);
    const filterTone = advice.failed ? "danger" : advice.activeId ? "success" : (advice.stage === "Maps" || advice.stage === "To level 100") ? "pending" : "neutral";
    setData($("sb-dock-filter"), "tone", filterTone);
    setData($("sb-filter-card"), "tone", filterTone);
    setText($("sb-filter-stage"), advice.stage);
    setData($("sb-filter-stage"), "tone", filterTone);
    setText($("sb-filter-strict"), advice.strictness);
    setText($("sb-filter-local"), advice.localFilters.length ? `${advice.localFilters.length} (${advice.localFilters[0]})` : "0");
  }

  const lists = stepLists(snap);
  const meter = $("sb-meter");
  const dueEl = $("sb-due");
  if (build && lists.steps.length > 0) {
    const total = lists.steps.length;
    const done = lists.steps.filter((step) => lists.ticked.has(step.id)).length;
    const due = lists.due.length;
    const upcoming = Math.max(0, total - done - due);
    const pct = Math.round((done / total) * 100);
    const donePct = (done / total) * 100;
    const duePct = (due / total) * 100;
    const nowPct = done + due < total ? Math.min(3, Math.max(0, 100 - donePct - duePct)) : 0;
    $("sb-m-done").style.inlineSize = `${donePct.toFixed(1)}%`;
    $("sb-m-due").style.inlineSize = `${duePct.toFixed(1)}%`;
    $("sb-m-now").style.inlineSize = `${nowPct.toFixed(1)}%`;
    meter.setAttribute("aria-label", "Build step progress");
    meter.setAttribute("aria-valuenow", String(pct));
    setText($("sb-steps"), `${done}/${total}`);
    setText(dueEl, due > 0 ? `${due} due` : "");
    dueEl.hidden = due === 0;
    setText($("sb-meter-title"), build.name);
    setText($("sb-meter-pct"), `${pct}%`);
    setData($("sb-meter-pct"), "tone", due > 0 ? "pending" : "success");
    setData($("sb-meter-card"), "tone", due > 0 ? "pending" : "success");
    renderIf("sb-meter-rows", `b:${done}:${due}:${upcoming}`, () => {
      $("sb-meter-rows").replaceChildren(
        h("div", null, h("dt", null, "Done"), h("dd", null, `${done} steps`)),
        h("div", null, h("dt", null, "Due now"), h("dd", null, `${due} steps`)),
        h("div", null, h("dt", null, "Upcoming"), h("dd", null, `${upcoming} steps`)),
      );
    });
  } else {
    const lvlPct = level ?? 0;
    $("sb-m-done").style.inlineSize = `${lvlPct}%`;
    $("sb-m-due").style.inlineSize = "0%";
    $("sb-m-now").style.inlineSize = level != null && level < 100 ? "2%" : "0%";
    meter.setAttribute("aria-label", "Character level");
    meter.setAttribute("aria-valuenow", String(lvlPct));
    setText($("sb-steps"), level != null ? `Lv ${level}` : build ? "No steps" : "No build");
    dueEl.hidden = true;
    setText($("sb-meter-title"), build ? build.name : "No build selected");
    setText($("sb-meter-pct"), level != null ? `${lvlPct}%` : "-");
    setData($("sb-meter-pct"), "tone", level != null ? "accent" : "neutral");
    setData($("sb-meter-card"), "tone", level != null ? "accent" : "neutral");
    const visitedCount = (run.visitedAreas ?? []).length;
    renderIf("sb-meter-rows", `l:${level ?? "-"}:${visitedCount}`, () => {
      $("sb-meter-rows").replaceChildren(
        h("div", null, h("dt", null, "Level"), h("dd", null, level != null ? `${level} of 100` : "-")),
        h("div", null, h("dt", null, "Areas visited"), h("dd", null, String(visitedCount))),
      );
    });
  }
  renderOverlayDock();
}

function overlayState() {
  return overlayCfg ?? snap?.overlay ?? null;
}

function applyOverlayCfg(next, { allowEqual = false } = {}) {
  if (!next) return false;
  if (overlayCfg) {
    const heldRev = finite(overlayCfg.revision) ? overlayCfg.revision : 0;
    const nextRev = finite(next.revision) ? next.revision : 0;
    if (allowEqual ? nextRev < heldRev : nextRev <= heldRev) return false;
  }
  overlayCfg = next;
  return true;
}

async function saveOverlay(next) {
  const prev = overlayState();
  overlayCfg = next;
  renderOverlay();
  const saved = await call("set_overlay_config", { config: next, base: prev });
  if (saved) {
    applyOverlayCfg(saved, { allowEqual: true });
  } else if (overlayCfg === next) {
    overlayCfg = prev;
  }
  renderOverlay();
}

let stageDrag = null;
const stageNodes = new Map();

const HOTKEY_SPECS = [
  { id: "toggleOverlay", label: "Toggle overlay", fallback: "Ctrl+Shift+O" },
  { id: "toggleEdit", label: "Toggle edit mode", fallback: "Ctrl+Shift+E" },
  { id: "copyVendor", label: "Copy vendor regex", fallback: "Ctrl+Shift+V" },
  { id: "readXp", label: "Read XP bar", fallback: "Ctrl+Shift+X", note: "Each press reads one thin strip of the screen around the XP bar. The picture is never saved or sent." },
];
let capturingHotkey = null;

function chordFromEvent(event) {
  const mods = [];
  if (event.ctrlKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Win");
  if (!mods.length) return null;
  const code = event.code ?? "";
  let key = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  else if (["Space", "Enter", "Tab", "Insert", "Delete", "Home", "End", "PageUp", "PageDown", "Semicolon", "Equal", "Comma", "Minus", "Period", "Slash", "Backquote", "BracketLeft", "Backslash", "BracketRight", "Quote"].includes(code)) key = code;
  else if (/^Arrow(Left|Up|Right|Down)$/.test(code)) key = code.slice(5);
  if (!key) return null;
  return `${mods.join("+")}+${key}`;
}

function overlayScreen() {
  const screen = snap?.overlayScreen;
  return finite(screen?.width) && screen.width > 0 && finite(screen?.height) && screen.height > 0
    ? { w: screen.width, h: screen.height }
    : null;
}

function buildOverlayView() {
  const stage = $("pw-stage");
  for (const widget of WIDGETS) {
    const node = createWidgetNode(widget.id, widget.label);
    stageNodes.set(widget.id, node);
    stage.append(node);
  }
  const stageSize = () => (stage.clientWidth > 0 && stage.clientHeight > 0
    ? { w: stage.clientWidth, h: stage.clientHeight }
    : { w: 1920, h: 1080 });
  const riskView = () => overlayScreen() ?? stageSize();
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      const node = stageNodes.get("xprisk");
      const state = overlayState()?.widgets?.xprisk;
      if (node && state && !stageDrag.isDragging("xprisk") && stage.clientWidth > 0 && stage.clientHeight > 0) {
        placeWidgetNode(node, state, riskView());
      }
    }).observe(stage);
  }
  stageDrag = attachDrag(stage, {
    canDrag: () => Boolean(overlayState()),
    reference: () => ({ w: 1920, h: 1080 }),
    snapOn: () => Boolean(overlayState()?.snapGrid),
    onCancel: renderOverlay,
    onCommit: (id, x, y, width) => saveOverlay(withWidget(
      overlayState(),
      id,
      id === "xprisk"
        ? { x, y, ...(width != null ? { width } : {}), autoFit: false }
        : (width != null ? { x, y, width } : { x, y }),
    )),
  });
  $("ov-toggles").append(...WIDGETS.map((widget) => h("div", { class: "pw-toggle-row" },
    h("label", { class: "sd-check" }, h("input", { type: "checkbox", role: "switch", dataset: { widget: widget.id }, onchange: (event) => saveOverlay(withWidget(overlayState(), widget.id, { enabled: event.target.checked })) }), widget.label),
    h("label", { class: "sd-check" }, h("input", { type: "checkbox", role: "switch", dataset: { ignoreClicks: widget.id }, onchange: (event) => saveOverlay(withWidget(overlayState(), widget.id, { ignoreClicks: event.target.checked })) }), "Ignore clicks"))));
  $("ov-presets").append(...Object.entries(PRESETS).map(([key, preset]) => h("button", { class: "sd-btn sd-btn-sm", type: "button", onclick: () => saveOverlay(applyPreset(overlayState(), key)) }, preset.label)));

  const saveHotkey = (id, value) => {
    const cur = overlayState();
    if (!cur) return;
    const hotkeys = { ...(cur.hotkeys ?? {}), [id]: value };
    saveOverlay({ ...cur, hotkeys });
  };
  $("ov-hotkeys").append(...HOTKEY_SPECS.map((spec) => {
    const toggle = h("input", {
      type: "checkbox",
      role: "switch",
      id: `ov-hk-${spec.id}-on`,
      onchange: (event) => {
        capturingHotkey = null;
        saveHotkey(spec.id, event.target.checked ? (overlayState()?.hotkeys?.[spec.id] || spec.fallback) : null);
      },
    });
    const keyBtn = h("button", {
      class: "sd-btn pw-hk-key",
      type: "button",
      id: `ov-hk-${spec.id}-key`,
      onclick: () => {
        capturingHotkey = capturingHotkey === spec.id ? null : spec.id;
        renderOverlay();
      },
      onkeydown: (event) => {
        if (capturingHotkey !== spec.id) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
          capturingHotkey = null;
          renderOverlay();
          return;
        }
        const chord = chordFromEvent(event);
        if (chord) {
          capturingHotkey = null;
          saveHotkey(spec.id, chord);
        }
      },
      onblur: () => {
        if (capturingHotkey === spec.id) {
          capturingHotkey = null;
          renderOverlay();
        }
      },
    }, spec.fallback);
    const err = h("p", { class: "pw-hk-err", id: `ov-hk-${spec.id}-err`, hidden: true });
    const note = spec.note ? h("p", { class: "pw-hk-note", id: `ov-hk-${spec.id}-note` }, spec.note) : null;
    return h("div", { class: "pw-hk-row" }, h("label", { class: "sd-check" }, toggle, spec.label), keyBtn, note, err);
  }));

  $("ov-visible").addEventListener("change", async (event) => {
    const cfg = await call("set_overlay_visible", { visible: event.target.checked });
    applyOverlayCfg(cfg, { allowEqual: true });
    renderOverlay();
  });
  $("ov-edit").addEventListener("change", async (event) => {
    const cfg = await call("set_overlay_edit_mode", { editMode: event.target.checked });
    applyOverlayCfg(cfg, { allowEqual: true });
    renderOverlay();
  });
  $("ov-death-card").addEventListener("change", (event) => saveOverlay({ ...overlayState(), showDeathCard: event.target.checked }));
  $("ov-autohide").addEventListener("change", (event) => saveOverlay({ ...overlayState(), autoHideUnfocused: event.target.checked }));
  $("ov-snap").addEventListener("change", (event) => saveOverlay({ ...overlayState(), snapGrid: event.target.checked }));
  $("ov-vendor-town").addEventListener("change", (event) => saveOverlay({ ...overlayState(), vendorTownOnly: event.target.checked }));
  $("ov-vendor-autocopy").addEventListener("change", (event) => saveOverlay({ ...overlayState(), autoCopyVendorInTown: event.target.checked }));
  $("ov-item-toast").addEventListener("change", (event) => saveOverlay({ ...overlayState(), transientItemToast: event.target.checked }));
  let timer = 0;
  let pendingOverlayPatch = {};
  let pendingRiskWidth = null;
  const manualRiskPatch = (cur, width) => {
    let base;
    if (isXpriskAuto(cur)) {
      const screen = overlayScreen();
      if (!screen) return null;
      base = fitXprisk(screen.w, screen.h);
    } else {
      base = { x: cur?.x ?? 50, y: cur?.y ?? XPRISK_DEFAULT_Y };
    }
    return {
      x: Math.round(base.x * 100) / 100,
      y: Math.round(base.y * 100) / 100,
      width: clampXpriskWidth(width, base.x),
      autoFit: false,
    };
  };
  const scheduleOverlaySave = (patch, riskWidth = null) => {
    pendingOverlayPatch = { ...pendingOverlayPatch, ...patch };
    if (riskWidth != null) pendingRiskWidth = riskWidth;
    let next = { ...overlayState(), ...pendingOverlayPatch };
    let riskPatch = null;
    if (pendingRiskWidth != null) {
      riskPatch = manualRiskPatch(next.widgets?.xprisk, pendingRiskWidth);
      if (riskPatch) next = withWidget(next, "xprisk", riskPatch);
    }
    applyOverlayStyle(stage, next);
    if (patch.upcomingGemCount != null) renderOverlay(next);
    if (riskPatch && !stageDrag.isDragging("xprisk") && stageNodes.has("xprisk")) placeWidgetNode(stageNodes.get("xprisk"), next.widgets.xprisk, riskView());
    clearTimeout(timer);
    timer = setTimeout(() => {
      let merged = { ...overlayState(), ...pendingOverlayPatch };
      if (pendingRiskWidth != null) {
        const delayedPatch = manualRiskPatch(merged.widgets?.xprisk, pendingRiskWidth);
        if (delayedPatch) merged = withWidget(merged, "xprisk", delayedPatch);
      }
      pendingOverlayPatch = {};
      pendingRiskWidth = null;
      saveOverlay(merged);
    }, 120);
  };
  $("ov-opacity").addEventListener("input", (event) => {
    const opacity = Number(event.target.value);
    setText($("ov-opacity-out"), `${opacity}%`);
    scheduleOverlaySave({ opacity });
  });
  $("ov-font-scale").addEventListener("input", (event) => {
    const fontScale = Number(event.target.value);
    setText($("ov-font-scale-out"), `${fontScale}%`);
    scheduleOverlaySave({ fontScale });
  });
  $("ov-gem-count").max = String(GEM_ROW_LIMIT);
  $("ov-gem-count").addEventListener("input", (event) => {
    const upcomingGemCount = gemCount({ upcomingGemCount: event.target.value });
    setText($("ov-gem-count-out"), String(upcomingGemCount));
    scheduleOverlaySave({ upcomingGemCount });
  });
  const riskSlider = $("ov-xprisk-width");
  riskSlider.min = String(XPRISK_WIDTH_MIN);
  riskSlider.max = String(XPRISK_WIDTH_MAX);
  const onRiskWidthChange = (event) => {
    const cur = overlayState()?.widgets?.xprisk;
    const auto = isXpriskAuto(cur);
    const screen = overlayScreen();
    if ((auto || !finite(cur?.width)) && !screen) return;
    const anchorX = auto ? fitXprisk(screen.w, screen.h).x : (cur?.x ?? 50);
    const width = clampXpriskWidth(event.target.value, anchorX);
    event.target.value = String(width);
    setText($("ov-xprisk-width-out"), `${width}%`);
    $("ov-xprisk-fit").disabled = false;
    scheduleOverlaySave({}, width);
  };
  riskSlider.addEventListener("input", onRiskWidthChange);
  riskSlider.addEventListener("change", onRiskWidthChange);
  $("ov-xprisk-fit").addEventListener("click", () => {
    clearTimeout(timer);
    const cur = { ...overlayState(), ...pendingOverlayPatch };
    pendingOverlayPatch = {};
    pendingRiskWidth = null;
    const next = withWidget(cur, "xprisk", { x: 50, y: XPRISK_DEFAULT_Y, autoFit: true });
    delete next.widgets.xprisk.width;
    saveOverlay(next);
  });
  $("ov-bg-color").addEventListener("input", (event) => scheduleOverlaySave({ bgColor: event.target.value }));
  $("ov-fg-color").addEventListener("input", (event) => scheduleOverlaySave({ textColor: event.target.value }));
  $("ov-accent-color").addEventListener("input", (event) => scheduleOverlaySave({ accentColor: event.target.value }));
  $("ov-swatches").append(...OVERLAY_THEMES.map((theme) => h(
    "button",
    {
      class: "sd-btn sd-btn-ghost sd-btn-sm",
      type: "button",
      onclick: () => saveOverlay({ ...overlayState(), bgColor: theme.bgColor, textColor: theme.textColor, accentColor: theme.accentColor }),
    },
    theme.label,
  )));
}

function renderOverlay(cfg = overlayState()) {
  renderOverlayDock();
  if (!cfg || !game || !snap) return;
  const stage = $("pw-stage");
  applyOverlayStyle(stage, cfg);
  const screen = overlayScreen();
  const stageView = stage.clientWidth > 0 && stage.clientHeight > 0
    ? { w: stage.clientWidth, h: stage.clientHeight }
    : { w: 1920, h: 1080 };
  const riskView = screen ?? stageView;
  let shown = 0;
  for (const widget of WIDGETS) {
    const node = stageNodes.get(widget.id);
    const state = cfg.widgets?.[widget.id] ?? { enabled: false, x: 0, y: 0 };
    node.hidden = !state.enabled;
    if (state.enabled) shown += 1;
    if (widget.id === "xprisk" && stageDrag.isDragging(widget.id)) continue;
    if (!stageDrag.isDragging(widget.id)) placeWidgetNode(node, state, widget.id === "xprisk" ? riskView : stageView);
    const previewOverlay = widget.id === "xprisk" ? { ...cfg, editMode: true } : cfg;
    fillWidget(node, widget.id, { ...snap, overlay: previewOverlay }, game);
    const toggle = document.querySelector(`#ov-toggles input[data-widget="${widget.id}"]`);
    if (toggle) toggle.checked = Boolean(state.enabled);
    const clicks = document.querySelector(`#ov-toggles input[data-ignore-clicks="${widget.id}"]`);
    if (clicks) clicks.checked = ignoresClicks(widget.id, state);
  }
  setText($("ov-widgets-meta"), `${shown} of ${WIDGETS.length} shown`);
  $("ov-visible").checked = Boolean(cfg.visible);
  $("ov-edit").checked = Boolean(cfg.editMode);
  $("ov-death-card").checked = cfg.showDeathCard !== false;
  $("ov-autohide").checked = cfg.autoHideUnfocused !== false;
  $("ov-snap").checked = Boolean(cfg.snapGrid);
  $("ov-vendor-town").checked = cfg.vendorTownOnly !== false;
  $("ov-vendor-autocopy").checked = Boolean(cfg.autoCopyVendorInTown);
  $("ov-item-toast").checked = cfg.transientItemToast !== false;
  const shownGems = gemCount(cfg);
  if (document.activeElement !== $("ov-gem-count")) $("ov-gem-count").value = String(shownGems);
  setText($("ov-gem-count-out"), String(shownGems));
  const riskState = cfg.widgets?.xprisk;
  const riskAuto = isXpriskAuto(riskState);
  const riskSlider = $("ov-xprisk-width");
  const riskKnown = Boolean(screen) || (!riskAuto && finite(riskState?.width));
  riskSlider.disabled = !riskKnown;
  if (riskKnown) {
    const riskFitted = screen ? fitXprisk(screen.w, screen.h) : null;
    const riskAnchorX = riskAuto ? riskFitted.x : (riskState?.x ?? 50);
    const riskMax = clampXpriskWidth(XPRISK_WIDTH_MAX, riskAnchorX);
    riskSlider.max = String(riskMax);
    const riskWidth = clampXpriskWidth(
      riskAuto ? riskFitted.width : (finite(riskState?.width) ? riskState.width : riskFitted.width),
      riskAnchorX,
    );
    if (document.activeElement !== riskSlider) riskSlider.value = String(riskWidth);
    setText($("ov-xprisk-width-out"), riskAuto ? `${riskWidth}% (auto)` : `${riskWidth}%`);
  } else {
    setText($("ov-xprisk-width-out"), "Auto");
  }
  $("ov-xprisk-fit").disabled = riskAuto;
  const hkErrors = snap.health?.hotkeyErrors ?? {};
  for (const spec of HOTKEY_SPECS) {
    const val = cfg.hotkeys?.[spec.id] ?? null;
    $(`ov-hk-${spec.id}-on`).checked = Boolean(val);
    const btn = $(`ov-hk-${spec.id}-key`);
    btn.disabled = !val && capturingHotkey !== spec.id;
    setText(btn, capturingHotkey === spec.id ? "Press keys..." : (val ?? spec.fallback));
    const errEl = $(`ov-hk-${spec.id}-err`);
    const errMsg = hkErrors[spec.id] ?? "";
    setText(errEl, errMsg);
    errEl.hidden = !errMsg;
  }
  if (document.activeElement !== $("ov-opacity")) $("ov-opacity").value = String(cfg.opacity ?? 0);
  setText($("ov-opacity-out"), `${cfg.opacity ?? 0}%`);
  const fontScale = cfg.fontScale ?? 100;
  if (document.activeElement !== $("ov-font-scale")) $("ov-font-scale").value = String(fontScale);
  setText($("ov-font-scale-out"), `${fontScale}%`);
  if (document.activeElement !== $("ov-bg-color") && cfg.bgColor) $("ov-bg-color").value = cfg.bgColor;
  if (document.activeElement !== $("ov-fg-color") && cfg.textColor) $("ov-fg-color").value = cfg.textColor;
  if (document.activeElement !== $("ov-accent-color") && cfg.accentColor) $("ov-accent-color").value = cfg.accentColor;
}

function gradeView(grade, emptyReason = null, emptyMessage = null) {
  if (!grade) return h("p", { class: "pw-empty" }, gradeEmptyMessage(emptyReason, emptyMessage));
  const missing = (grade.matchedMods ?? []).filter((mod) => !mod.matched).length;
  const impact = grade.pobImpact;
  const summary = pobImpactSummary(impact);
  const deltas = pobImpactDeltas(impact);
  const hasMatches = (grade.matchedMods ?? []).length > 0;
  const noteOnly = Boolean(grade.pobNote) && !impact && !hasMatches && !grade.scorePct;
  const tone = noteOnly ? "pending" : grade.verdict === "Upgrade" ? "success" : grade.verdict === "Low match" ? "danger" : "pending";
  const badgeText = noteOnly
    ? "Unavailable"
    : impact
      ? [grade.verdict, summary || (grade.scorePct ? `${grade.scorePct}%` : null)].filter(Boolean).join(" · ")
      : `${grade.verdict} ${grade.scorePct}%`;
  const extraTips = (impact?.tips ?? []).filter((tip) => !deltas.length || /(Res|cap|Drops|Caps)/i.test(tip));
  const impactNode = impact
    ? h("div", { class: "pw-grade-impact" },
        h("p", { class: "pw-grade-slot" }, "PoB2 vs ", h("b", null, impact.slot || grade.slot || "slot")),
        deltas.length ? h("div", { class: "pw-grade-deltas" }, deltas.map((text) => h("span", { class: "pw-grade-delta" }, text))) : null,
        extraTips.length ? h("ul", { class: "pw-grade-tips" }, extraTips.map((tip) => h("li", null, tip))) : null)
    : null;
  return h(
    "div",
    { class: "pw-grade-card" },
    h("div", { class: "pw-grade-head" }, h("b", null, grade.name || grade.base), h("span", { class: "sd-badge", dataset: { tone } }, badgeText)),
    h("p", { class: "pw-meta" }, [grade.rarity, grade.base, grade.itemClass, grade.itemLevel ? `item level ${grade.itemLevel}` : null, grade.slot].filter(Boolean).join(" · ")),
    impactNode,
    grade.pobNote ? h("p", { class: "pw-grade-note" }, grade.pobNote) : null,
    hasMatches ? h("ul", { class: "pw-mods" }, (grade.matchedMods ?? []).map((mod) => h("li", { dataset: { matched: String(mod.matched) } }, mod.matched ? `${mod.actual || mod.target}` : `Missing: ${mod.target}`))) : null,
    hasMatches ? h("p", { class: "pw-meta" }, `${(grade.matchedMods ?? []).length - missing} matched, ${missing} missing`) : null,
  );
}

function mountGrader(slot) {
  const input = h("textarea", { class: "pw-paste", rows: 5, placeholder: "Paste item text copied with Ctrl+C", "aria-label": "Item text" });
  const result = h("div", { class: "pw-grade", "aria-live": "polite" });
  const show = (grade, emptyReason = null, emptyMessage = null) => {
    if (grade || emptyReason) result.replaceChildren(gradeView(grade, emptyReason, emptyMessage));
    else result.replaceChildren();
  };
  const run = async (cmd, args) => {
    lastGradeStatus = null;
    const grade = await call(cmd, args);
    if (grade === undefined) return;
    if (grade) {
      lastGradeStatus = null;
      syncGrade(grade);
    } else if (lastGradeStatus?.reason !== "superseded") {
      const reason = lastGradeStatus?.reason ?? (args?.raw ? classifyItemText(args.raw) : "not-item");
      syncGrade(null, reason, lastGradeStatus?.message ?? null);
    }
  };
  slot.append(
    h("div", { class: "pw-stack" },
      h("div", { class: "sd-actions" },
        h("button", { class: "sd-btn sd-btn-primary", type: "button", onclick: () => run("grade_clipboard") }, "Grade Clipboard Now"),
        h("button", { class: "sd-btn", type: "button", onclick: () => input.value.trim() && run("grade_item_text", { raw: input.value }) }, "Grade pasted text")),
      input,
      result),
  );
  graders.push(show);
  if (snap?.lastGradedItem) show(snap.lastGradedItem);
}

function syncGrade(grade, emptyReason = null, emptyMessage = null) {
  if (emptyReason === "superseded") return;
  if (grade) lastGradeStatus = null;
  const status = lastGradeStatus?.reason === "superseded" ? null : lastGradeStatus;
  const reason = grade ? null : (emptyReason ?? status?.reason ?? null);
  const message = grade ? null : (emptyMessage ?? status?.message ?? null);
  const sig = JSON.stringify([grade ?? null, reason, message]);
  if (sig === lastGradeSig) return;
  lastGradeSig = sig;
  const cmp = $("gr-compare-result");
  if (cmp) cmp.replaceChildren(gradeView(grade, reason, message));
  for (const show of graders) show(grade, reason, message);
}

function updateTabOverflow() {
  const tabs = document.querySelector(".jx-tabs");
  if (!tabs) return;
  const maxScroll = Math.max(0, tabs.scrollWidth - tabs.clientWidth);
  tabs.dataset.overflowStart = String(tabs.scrollLeft > 2);
  tabs.dataset.overflowEnd = String(maxScroll - tabs.scrollLeft > 2);
}

function ensureActiveTabVisible() {
  const active = document.querySelector('.jx-tabs a[aria-current="page"]');
  if (active && typeof active.scrollIntoView === "function") {
    active.scrollIntoView({ inline: "nearest", block: "nearest" });
  }
  updateTabOverflow();
}

function statRow(label, value, note) {
  return h("div", { class: "st-kv-row" },
    h("dt", null, label),
    h("dd", null, value, note ? h("span", { class: "st-kv-note" }, note) : null));
}

function statTable(headers, rows, emptyText) {
  if (!rows.length) return h("p", { class: "pw-empty st-empty" }, emptyText);
  return h("table", { class: "sd-table st-table" },
    h("thead", null, h("tr", null, headers.map((head) => h("th", { class: head.num ? "st-num" : null, scope: "col" }, head.label)))),
    h("tbody", null, rows.map((cells) => h("tr", { dataset: cells.active ? { active: "true" } : null },
      cells.cols.map((col, idx) => h("td", { class: headers[idx]?.num ? "st-num" : null }, col))))));
}

function renderStats() {
  if (!snap) return;
  const run = snap.run ?? {};
  const stats = run.stats ?? {};
  const level = finite(run.level) ? run.level : null;
  const penaltyPct = finite(run.deathXpPenaltyPct) ? run.deathXpPenaltyPct : 0;
  const atRisk = finite(stats.deathXpAtRisk) ? stats.deathXpAtRisk : 0;
  const hasReal = Boolean(run.hasRealEvents);

  const metaSig = JSON.stringify([run.characterName, run.characterClass, level, stats.league, run.patch]);
  renderIf("stats-meta", metaSig, () => {
    const badges = [
      run.characterName ? h("span", { class: "sd-badge", dataset: { tone: "accent" } }, run.characterName) : null,
      run.characterClass ? h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, run.characterClass) : null,
      level != null ? h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, `Level ${level}`) : null,
      stats.league ? h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, stats.league) : null,
      run.patch ? h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, `Patch ${run.patch}`) : null,
    ].filter(Boolean);
    $("st-char-meta").replaceChildren(...(badges.length ? badges : [h("span", { class: "pw-panel-meta" }, "No character detected yet")]));
  });

  setText($("rs-overview-meta"), run.areaName ? `In ${run.areaName}` : "Waiting for Client.txt");
  const xpLostInfo = formatXpLostSummary(run);
  const farmingLost = finite(stats.deathFarmingSecsLost) && stats.deathFarmingSecsLost > 0 ? `~${duration(stats.deathFarmingSecsLost)} farming` : null;
  const riskPct = run.xpNeededInLevel ? Math.round(atRisk * 1000 / run.xpNeededInLevel) / 10 : penaltyPct;
  const riskTone = atRisk > 0 ? "danger" : "success";
  const riskText = atRisk > 0
    ? `-${riskPct}% · -${compact(atRisk)} XP`
    : "0% (Safe)";
  const projectedPct = finite(run.projectedXpInLevel) && finite(run.xpNeededInLevel) && run.xpNeededInLevel > 0
    ? Math.round((run.projectedXpInLevel / run.xpNeededInLevel) * 1000) / 10
    : null;
  const projectedText = projectedPct != null
    ? `${compact(run.projectedXpInLevel)} / ${compact(run.xpNeededInLevel)} (${projectedPct}%)`
    : "-";
  const combatPct = finite(run.xpPenaltyPct) ? `${run.xpPenaltyPct}% XP` : "-";
  const combatTone = finite(run.xpPenaltyPct) && run.xpPenaltyPct < 90 ? "pending" : "success";
  const deadliestName = stats.deadliestArea?.areaName ?? "-";
  const deadliestNote = stats.deadliestArea
    ? `${stats.deadliestArea.deaths} ${stats.deadliestArea.deaths === 1 ? "death" : "deaths"}${stats.deadliestArea.xpLost > 0 ? ` · -${compact(stats.deadliestArea.xpLost)} XP` : ""}`
    : null;
  const streakText = `${stats.mapDeathlessStreak ?? 0} / ${stats.mapBestDeathlessStreak ?? 0}`;
  const xpLostSession = finite(run.xpLostSession) ? run.xpLostSession : 0;
  const xpLostPctSession = finite(run.xpLostPctSession) ? run.xpLostPctSession : 0;
  const sessionLossText = !hasReal
    ? "-"
    : xpLostSession > 0
      ? `-${compact(xpLostSession)} XP`
      : xpLostPctSession > 0
        ? `-${xpLostPctSession}%`
        : "0 XP";
  showUnclearHistory("rs-history-note", run);
  const overviewSig = JSON.stringify([
    experienceAge(run), run.xpRateMeasured, run.xpPerHour, run.ttlSecs, projectedText, combatPct, run.safeRangeMin, run.safeRangeMax,
    xpLostInfo.label, run.xpLostSession, run.xpLostPctSession, farmingLost, penaltyPct, atRisk,
    hasReal, run.sessionSecs, run.areaSecs, stats.totalActiveSecs, stats.sessionCount, stats.levelsGainedSession,
    run.deaths, stats.secsSinceLastDeath, streakText, deadliestName, deadliestNote,
  ]);
  renderIf("stats-overview", overviewSig, () => {
    $("rs-kpis").replaceChildren(
      h("article", { class: "st-card" },
        h("h4", { class: "st-card-title" }, "Pace"),
        h("dl", { class: "st-kv" },
          statRow(xpRateLabel(run), finite(run.xpPerHour) ? `${compact(run.xpPerHour)}/h` : "-"),
          statRow("Next level", duration(run.ttlSecs)),
          statRow(experienceAge(run) || "Projected XP", projectedText),
          statRow("Combat XP", finite(run.xpPenaltyPct) ? h("span", { class: "sd-badge", dataset: { tone: combatTone } }, combatPct) : "-"))),
      h("article", { class: "st-card" },
        h("h4", { class: "st-card-title" }, "XP lost and at risk"),
        h("dl", { class: "st-kv" },
          statRow("XP lost", hasReal ? h("span", { class: xpLostInfo.danger ? "st-danger" : null, title: xpLostInfo.title }, xpLostInfo.label) : "-", farmingLost),
          statRow("Session loss", sessionLossText),
          statRow("XP at risk", h("span", { class: "sd-badge", dataset: { tone: riskTone } }, riskText)),
          statRow("Safe band", finite(run.safeRangeMin) && finite(run.safeRangeMax) ? `${run.safeRangeMin}–${run.safeRangeMax}` : "-"))),
      h("article", { class: "st-card" },
        h("h4", { class: "st-card-title" }, "Time"),
        h("dl", { class: "st-kv" },
          statRow("Session", hasReal ? duration(run.sessionSecs) : "-"),
          statRow("Current zone", hasReal ? duration(run.areaSecs) : "-"),
          statRow("Total tracked", hasReal ? duration(stats.totalActiveSecs ?? 0) : "-"),
          statRow("Sessions", `${stats.sessionCount ?? 0}`))),
      h("article", { class: "st-card" },
        h("h4", { class: "st-card-title" }, "Survival"),
        h("dl", { class: "st-kv" },
          statRow("Deaths", finite(run.deaths) ? String(run.deaths) : "-"),
          statRow("Since last death", finite(stats.secsSinceLastDeath) ? duration(stats.secsSinceLastDeath) : "-"),
          statRow("Deathless streak", streakText),
          statRow("Deadliest zone", deadliestName, deadliestNote))),
    );
  });

  const combatSecs = stats.sessionCombatSecs ?? 0;
  const townSecs = stats.sessionTownSecs ?? 0;
  const unfocusedSecs = stats.sessionUnfocusedSecs ?? 0;
  const splitTotal = combatSecs + townSecs + unfocusedSecs;
  const pct = (part) => (splitTotal > 0 ? Math.round((part / splitTotal) * 100) : 0);
  setText($("rs-session-meta"), `${stats.levelsGainedSession ?? 0} ${(stats.levelsGainedSession ?? 0) === 1 ? "level" : "levels"} gained this session`);
  const splitSig = JSON.stringify([combatSecs, townSecs, unfocusedSecs, run.loadSecs, stats.loadCount, stats.loadAvgSecs, stats.loadMaxSecs, stats.loadMaxArea, stats.kills, stats.sessionKills, stats.playedText, stats.monstersRemaining, stats.league]);
  renderIf("stats-session", splitSig, () => {
    const bar = splitTotal > 0
      ? h("div", { class: "st-splitbar", role: "img", "aria-label": `Combat ${pct(combatSecs)}%, Town and hideout ${pct(townSecs)}%, Unfocused ${pct(unfocusedSecs)}%` },
        combatSecs > 0 ? h("i", { dataset: { part: "combat" }, style: { width: `${(combatSecs / splitTotal) * 100}%` } }) : null,
        townSecs > 0 ? h("i", { dataset: { part: "town" }, style: { width: `${(townSecs / splitTotal) * 100}%` } }) : null,
        unfocusedSecs > 0 ? h("i", { dataset: { part: "unfocused" }, style: { width: `${(unfocusedSecs / splitTotal) * 100}%` } }) : null)
      : h("div", { class: "st-splitbar st-splitbar-empty" });
    const legend = h("div", { class: "st-splitleg" },
      h("span", { dataset: { part: "combat" } }, h("i"), `Combat ${duration(combatSecs)} (${pct(combatSecs)}%)`),
      h("span", { dataset: { part: "town" } }, h("i"), `Town / Hideout ${duration(townSecs)} (${pct(townSecs)}%)`),
      h("span", { dataset: { part: "unfocused" } }, h("i"), `Unfocused ${duration(unfocusedSecs)} (${pct(unfocusedSecs)}%)`));
    $("rs-split").replaceChildren(bar, legend);

    const maxLoad = finite(stats.loadMaxSecs) ? `${stats.loadMaxSecs.toFixed(2)}s` : "-";
    $("rs-loads").replaceChildren(
      h("h4", { class: "st-card-title" }, "Loading screens"),
      h("dl", { class: "st-kv" },
        statRow("Total load time", finite(run.loadSecs) ? `${run.loadSecs.toFixed(1)}s` : "-"),
        statRow("Load count", String(stats.loadCount ?? 0)),
        statRow("Average load", finite(stats.loadAvgSecs) ? `${stats.loadAvgSecs.toFixed(2)}s` : "-"),
        statRow("Slowest load", maxLoad, stats.loadMaxArea || null)));

    const killsVal = finite(stats.kills) ? num(stats.kills) : "-";
    const killsNote = finite(stats.sessionKills) ? `+${num(stats.sessionKills)} session` : (finite(stats.kills) ? null : "run /kills");
    $("rs-commands").replaceChildren(
      h("h4", { class: "st-card-title" }, "In-game slash commands"),
      h("dl", { class: "st-kv" },
        statRow("/kills", killsVal, killsNote),
        statRow("/played", stats.playedText ?? "-", stats.playedText ? null : "run /played"),
        statRow("/remaining", finite(stats.monstersRemaining) ? num(stats.monstersRemaining) : "-", finite(stats.monstersRemaining) ? "current zone" : "run /remaining"),
        statRow("/whois league", stats.league ?? "-", stats.league ? null : "run /whois")));
  });

  const maps = run.mapRuns ?? [];
  setText($("rs-maps-meta"), `${run.mapsCompleted ?? 0} completed · ${stats.sessionMapsCompleted ?? 0} this session`);
  const mapsSig = JSON.stringify([
    run.mapsCompleted, stats.sessionMapsCompleted, stats.mapsPerHour, run.mapAvgSecs,
    stats.mapFastestSecs, stats.mapSlowestSecs, stats.mapAvgTier, stats.mapTotalPortals,
    stats.mapDeathlessStreak, stats.mapBestDeathlessStreak,
    maps.map((m) => [m.areaId, m.tier, m.areaLevel, m.secs, m.portals, m.deaths, m.xpLost, m.xpLostPct, m.startedTs, m.active]),
  ]);
  renderIf("stats-maps", mapsSig, () => {
    const miniKpis = [
      ["Completed", String(run.mapsCompleted ?? 0)],
      ["Maps/h", finite(stats.mapsPerHour) ? stats.mapsPerHour.toFixed(1) : "-"],
      ["Avg time", duration(run.mapAvgSecs)],
      ["Fastest", duration(stats.mapFastestSecs)],
      ["Slowest", duration(stats.mapSlowestSecs)],
      ["Avg tier", finite(stats.mapAvgTier) ? `T${stats.mapAvgTier.toFixed(1)}` : "-"],
      ["Portals", String(stats.mapTotalPortals ?? 0)],
      ["Deathless", streakText],
    ];
    $("rs-maps-kpis").replaceChildren(...miniKpis.map(([k, v]) => h("div", { class: "st-mini-kpi" }, h("span", null, k), h("b", null, v))));
    $("rs-maps-table").replaceChildren(statTable(
      [
        { label: "Tier" },
        { label: "Map" },
        { label: "Level", num: true },
        { label: "Time", num: true },
        { label: "Portals", num: true },
        { label: "Deaths", num: true },
        { label: "Est. XP lost", num: true },
        { label: "Started", num: true },
      ],
      maps.map((entry) => ({
        active: entry.active,
        cols: [
          h("span", { class: "sd-badge", dataset: { tone: entry.active ? "accent" : "neutral" } }, `T${entry.tier}`),
          h("span", null, entry.areaName, entry.active ? [" ", h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Active")] : null),
          String(entry.areaLevel),
          duration(entry.secs),
          String(entry.portals),
          entry.deaths > 0 ? h("span", { class: "st-danger" }, String(entry.deaths)) : "0",
          entry.xpLost > 0 ? h("span", { class: "st-danger" }, `-${compact(entry.xpLost)}`) : (entry.xpLostPct > 0 ? h("span", { class: "st-danger" }, `-${entry.xpLostPct}%`) : "-"),
          entry.startedTs ? entry.startedTs.slice(0, 8) : "-",
        ],
      })),
      "No endgame map runs recorded yet",
    ));
  });

  const actSplits = stats.actSplits ?? [];
  const bonuses = run.campaignBonuses ?? [];
  setText($("rs-acts-meta"), `${actSplits.length} segments`);
  const actsSig = JSON.stringify([actSplits, bonuses.map((b) => [b.group, b.status])]);
  renderIf("stats-acts", actsSig, () => {
    $("rs-acts-table").replaceChildren(statTable(
      [
        { label: "Part" },
        { label: "Time", num: true },
        { label: "Zones visited", num: true },
        { label: "Deaths", num: true },
        { label: "Bonuses", num: true },
      ],
      actSplits.map((split) => {
        const groupBonuses = bonuses.filter((b) => b.group === split.name);
        const earned = groupBonuses.filter((b) => b.status === "earned").length;
        const missed = groupBonuses.filter((b) => b.status === "missed").length;
        const bonusCell = groupBonuses.length
          ? h("span", null, `${earned} / ${groupBonuses.length}`, missed > 0 ? [" ", h("span", { class: "sd-badge", dataset: { tone: "pending" } }, `${missed} missed`)] : null)
          : "-";
        return {
          active: split.active,
          cols: [
            h("span", null, split.name, split.active ? [" ", h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Now")] : null),
            split.secs > 0 ? duration(split.secs) : "-",
            `${split.areasVisited} / ${split.areasTotal}`,
            split.deaths > 0 ? h("span", { class: "st-danger" }, String(split.deaths)) : "0",
            bonusCell,
          ],
        };
      }),
      "No act splits recorded yet",
    ));
  });

  const levelTimes = [...(run.levelTimes ?? [])].sort((a, b) => b.level - a.level);
  setText($("rs-levels-meta"), `${levelTimes.length} tracked`);
  const levelsSig = JSON.stringify(levelTimes.map((entry) => [entry.level, entry.secs, entry.deaths, entry.xpLost, entry.xpLostPct, entry.done]));
  renderIf("stats-levels", levelsSig, () => {
    $("rs-levels-table").replaceChildren(statTable(
      [
        { label: "Level" },
        { label: "Duration", num: true },
        { label: "Avg XP/h", num: true },
        { label: "Deaths", num: true },
        { label: "Est. XP lost", num: true },
      ],
      levelTimes.map((entry) => {
        const xpNeed = game ? needAt(entry.level) : 0;
        const avgRate = entry.done && entry.secs > 0 && xpNeed > 0 ? `${compact((xpNeed * 3600) / entry.secs)}/h` : "-";
        const lostCell = entry.xpLost > 0
          ? h("span", { class: "st-danger" }, `-${compact(entry.xpLost)} (-${entry.xpLostPct}%)`)
          : (entry.xpLostPct > 0 ? h("span", { class: "st-danger" }, `-${entry.xpLostPct}%`) : "-");
        return {
          active: !entry.done,
          cols: [
            h("span", null, `Level ${entry.level}`, !entry.done ? [" ", h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Now")] : null),
            duration(entry.secs),
            avgRate,
            entry.deaths > 0 ? h("span", { class: "st-danger" }, String(entry.deaths)) : "0",
            lostCell,
          ],
        };
      }),
      "No level splits recorded yet",
    ));
  });

  const deathLog = run.deathLog ?? [];
  const deathCauses = run.deathCauses ?? {};
  const causeSummary = causeChoices
    .filter(([key]) => (deathCauses[key] ?? 0) > 0)
    .map(([key, label]) => `${label} ${deathCauses[key]}`)
    .join(" · ");
  const DEATH_PAGE_SIZE = 50;
  const shownDeaths = deathsExpanded ? deathLog : deathLog.slice(0, DEATH_PAGE_SIZE);
  const metaCount = deathLog.length
    ? (shownDeaths.length < deathLog.length ? `${shownDeaths.length} of ${deathLog.length} shown` : `${deathLog.length} shown`)
    : "0 recorded";
  setText($("rs-deaths-meta"), deathLog.length ? `${metaCount}${causeSummary ? ` · ${causeSummary}` : ""}` : "0 recorded");
  const deathsSig = JSON.stringify([shownDeaths, deathLog.length, deathsExpanded, deathCauses]);
  renderIf("stats-deaths", deathsSig, () => {
    const table = statTable(
      [
        { label: "Time" },
        { label: "Level", num: true },
        { label: "Area" },
        { label: "In zone", num: true },
        { label: "Since prev", num: true },
        { label: "Est. XP lost", num: true },
        { label: "Cause" },
      ],
      shownDeaths.map((entry) => {
        const selectedIdx = causeChoices.findIndex(([key]) => entry.cause === key);
        const focusIdx = selectedIdx >= 0 ? selectedIdx : 0;
        const group = h("div", {
          class: "sd-btn-group",
          role: "group",
          "aria-label": "Death cause",
          onkeydown: (event) => {
            const buttons = [...group.querySelectorAll("button")];
            const idx = buttons.indexOf(event.target);
            if (idx < 0 || !buttons.length) return;
            let nextIdx = -1;
            if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIdx = (idx + 1) % buttons.length;
            else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIdx = (idx - 1 + buttons.length) % buttons.length;
            else if (event.key === "Home") nextIdx = 0;
            else if (event.key === "End") nextIdx = buttons.length - 1;
            if (nextIdx < 0) return;
            event.preventDefault();
            buttons[idx].tabIndex = -1;
            buttons[nextIdx].tabIndex = 0;
            buttons[nextIdx].focus();
          },
        },
        causeChoices.map(([key, label], idx) => h("button", {
          class: "sd-btn sd-btn-sm",
          type: "button",
          tabindex: idx === focusIdx ? 0 : -1,
          "aria-pressed": String(entry.cause === key),
          dataset: { deathTs: String(entry.tsMs), deathOcc: String(entry.occurrence ?? 0), cause: key },
          onclick: async () => {
            pendingDeathFocus = { tsMs: String(entry.tsMs), occurrence: String(entry.occurrence ?? 0), cause: key };
            const next = await call("tag_death", { tsMs: entry.tsMs, occurrence: entry.occurrence ?? 0, cause: entry.cause === key ? null : key });
            if (next) applySnapshot(next);
            else pendingDeathFocus = null;
          },
        }, label)));
        return {
          cols: [
            fmtDeathStamp(entry),
            entry.level != null ? String(entry.level) : "-",
            entry.areaName ?? entry.areaId ?? "-",
            duration(entry.secsInArea ?? 0),
            finite(entry.secsSincePrevDeath) ? duration(entry.secsSincePrevDeath) : "-",
            entry.xpLost > 0
              ? h("span", { class: "st-danger" }, `-${compact(entry.xpLost)}`)
              : (entry.xpLostPct > 0 ? h("span", { class: "st-danger" }, `-${entry.xpLostPct}%`) : "-"),
            group,
          ],
        };
      }),
      "No deaths recorded yet",
    );
    const wrap = $("rs-deaths-table");
    let restoreFocus = null;
    const active = document.activeElement;
    if (pendingDeathFocus) {
      restoreFocus = pendingDeathFocus;
      pendingDeathFocus = null;
    } else if (active && wrap.contains(active)) {
      if (active.classList.contains("st-deaths-more")) {
        restoreFocus = { more: true };
      } else if (active.dataset?.deathTs != null && active.dataset?.cause) {
        restoreFocus = {
          tsMs: active.dataset.deathTs,
          occurrence: active.dataset.deathOcc ?? "0",
          cause: active.dataset.cause,
        };
      }
    }
    if (deathLog.length > DEATH_PAGE_SIZE) {
      const moreBtn = h("button", {
        class: "sd-btn sd-btn-sm st-deaths-more",
        type: "button",
        onclick: () => {
          deathsExpanded = !deathsExpanded;
          renderStats();
        },
      }, deathsExpanded ? `Show first ${DEATH_PAGE_SIZE}` : `Show all ${deathLog.length} deaths`);
      wrap.replaceChildren(table, moreBtn);
    } else {
      wrap.replaceChildren(table);
    }
    if (restoreFocus) {
      const target = restoreFocus.more
        ? wrap.querySelector(".st-deaths-more")
        : wrap.querySelector(`button[data-death-ts="${CSS.escape(restoreFocus.tsMs)}"][data-death-occ="${CSS.escape(restoreFocus.occurrence)}"][data-cause="${CSS.escape(restoreFocus.cause)}"]`);
      if (target) {
        const group = target.closest(".sd-btn-group");
        if (group) {
          for (const btn of group.querySelectorAll("button")) {
            btn.tabIndex = btn === target ? 0 : -1;
          }
        }
        target.focus();
      }
    }
  });

  const party = run.party ?? [];
  setText($("rs-party-meta"), `${party.length} ${party.length === 1 ? "member" : "members"}`);
  const partySig = JSON.stringify(party.map((member) => {
    const f = findFriendByName(snap, member.name);
    return [member, f?.id, f?.guildTag, f?.webStats?.level, f?.webStats?.areaName, f?.webStats?.xpPerHour, primaryDpsOf(f?.pobSummary), f?.pobSummary?.ehp];
  }));
  renderIf("stats-party", partySig, () => {
    $("rs-party-table").replaceChildren(statTable(
      [
        { label: "Player" },
        { label: "Class / Level" },
        { label: "PoB2 / Web" },
        { label: "Presence" },
        { label: "Deaths", num: true },
        { label: "Last seen", num: true },
        { label: "Actions" },
      ],
      party.map((member) => {
        const friend = findFriendByName(snap, member.name);
        const ws = friend?.webStats;
        const pob = friend?.pobSummary;
        const tag = member.guildTag || friend?.guildTag || null;
        const cls = ws?.ascendancy || ws?.className || member.class || "-";
        const lvl = ws?.level ?? (finite(member.level) ? member.level : null);
        const clsLvl = lvl != null ? `${cls} · Lv ${lvl}` : cls;
        const pobText = pob ? `${compact(primaryDpsOf(pob))} ${dpsLabelOf(pob)}${finite(pob.ehp) && pob.ehp > 0 ? ` · ${compact(pob.ehp)} EHP` : ""}` : "";
        const webText = ws ? [ws.areaName, finite(ws.xpPerHour) ? `${compact(ws.xpPerHour)} XP/h` : null].filter(Boolean).join(" · ") : "";
        const hasInspect = Boolean(friend && (friend.linkedCharacter || friend.webStats || friend.pobSummary));
        return {
          active: member.inArea,
          cols: [
            h("span", { class: "st-party-player" },
              h("b", null, member.name),
              tag ? h("span", { class: "gp-guild-tag" }, `<${tag}>`) : null,
              friend ? h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Friend") : null),
            clsLvl,
            pobText || webText || "-",
            h("span", { class: "sd-badge", dataset: { tone: member.inArea ? "success" : "neutral" } }, member.inArea ? "In area" : "Away"),
            member.deaths > 0 ? h("span", { class: "st-danger" }, String(member.deaths)) : "0",
            member.lastSeenTs || "-",
            h("div", { class: "gp-table-actions" },
              hasInspect
                ? h("button", { class: "sd-btn sd-btn-primary sd-btn-sm", type: "button", onclick: () => groupCtrl.inspectFriend(friend.id) }, "Inspect")
                : !friend
                  ? h("button", { class: "sd-btn sd-btn-sm", type: "button", onclick: () => groupCtrl.addFriendQuick({ name: member.name, guildTag: tag }) }, "Add friend")
                  : h("button", { class: "sd-btn sd-btn-sm", type: "button", onclick: () => groupCtrl.inspectFriend(friend.id) }, "Open")),
          ],
        };
      }),
      "No party members seen this session",
    ));
  });
}

function renderVetting() {
  const vetting = snap.vetting;
  const cleanupErrEl = $("vt-cleanup-err");
  if (cleanupErrEl) {
    const errText = vetting.cleanupError ?? "";
    setText(cleanupErrEl, errText);
    cleanupErrEl.hidden = !errText;
  }
  const seen = vetting.signals.filter((signal) => signal.count > 0).length;
  setText($("vt-signals-meta"), `${seen} of ${vetting.signals.length} seen`);
  renderIf("signals", JSON.stringify(vetting.signals), () => {
    $("vt-grid").replaceChildren(...vetting.signals.map((signal) => h(
      "article",
      { class: "pw-signal", dataset: { seen: String(signal.count > 0) } },
      h("h3", null, signal.label),
      h("span", { class: "sd-badge", dataset: { tone: signal.count > 0 ? "success" : "pending" } }, signal.count > 0 ? `Seen (${num(signal.count)})` : "Not seen yet"),
      signal.sample ? h("code", { class: "pw-sample" }, signal.sample) : null,
    )));
  });
  const feed = [...(snap.run.recentLog ?? [])].reverse();
  renderIf("feed", JSON.stringify(feed), () => {
    $("vt-feed").replaceChildren(...(feed.length ? feed.map((line) => h("li", null, h("time", null, line.ts), h("code", null, `${line.kind}: ${line.text}`))) : [h("li", { class: "pw-empty" }, "No parsed lines yet")]));
  });
  const unmatched = vetting.unmatchedSystemLines ?? [];
  setText($("vt-unmatched-n"), `${unmatched.length}`);
  renderIf("unmatched", JSON.stringify(unmatched), () => {
    $("vt-unmatched").replaceChildren(...(unmatched.length ? [...unmatched].reverse().map((line) => h("li", null, h("time", null, line.ts), h("code", null, line.text))) : [h("li", { class: "pw-empty" }, "Every system line matched a parser")]));
  });
}

const dirtyInputs = new Set();

function syncInput(id, value) {
  const node = $(id);
  if (document.activeElement === node || dirtyInputs.has(id)) return;
  node.value = value ?? "";
}

function status(id, ok, yes, no) {
  const node = $(id);
  setText(node, ok ? yes : no);
  setData(node, "tone", ok ? "success" : "pending");
}

function renderSettings() {
  const { settings, health } = snap;
  syncInput("st-game", settings.gameDir);
  syncInput("st-docs", settings.docsDir);
  syncInput("st-pob", settings.pobDir);
  syncInput("st-pob-runtime", settings.pobRuntimeDir);
  syncInput("st-data", settings.dataDir);
  status("st-game-health", health.clientLogFound, "Client.txt found", "Client.txt not found");
  status("st-docs-health", health.configIniFound, "poe2_production_Config.ini found", "poe2_production_Config.ini not found");
  status("st-dialogue-health", health.dialogueToChatOn, "output_all_dialogue_to_chat is on", "output_all_dialogue_to_chat is off");
  status("st-pob-health", health.pobCount > 0, `${health.pobCount} PoB2 builds found`, "No PoB2 builds found");
  status("st-pob-runtime-health", Boolean(pobStatus?.available), pobStatus?.runtimeVersion ? `PoB2 ${pobStatus.runtimeVersion} ready` : "PoB2 engine ready", "PoB2 engine not found");
  status("st-data-health", true, health.artPackCount ? `${health.artPackCount} local overrides` : "Using bundled icons", "");
  const stConfidence = snap.run.characterConfidence;
  status(
    "st-char-status",
    stConfidence === "confirmed",
    characterStatus(),
    characterStatus(),
  );
  $("st-unpin").disabled = !snap.characterLoaded;
  $("st-watch").checked = Boolean(settings.watch);
  $("st-auto-build").checked = settings.autoSelectBuild !== false;
  $("st-clip").checked = Boolean(settings.clipboardGrade);
  const upload = settings.upload;
  $("sy-enabled").checked = Boolean(upload.enabled);
  syncInput("sy-server", upload.server);
  for (const [key] of GROUPS) {
    const box = document.querySelector(`#sy-groups input[data-group="${key}"]`);
    if (box) box.checked = Boolean(upload.groups?.[key]);
  }
  renderUpload();
}

function renderUpload() {
  const view = uploadView;
  const enabled = Boolean(snap?.settings?.upload?.enabled);
  const paused = enabled && snap.run.characterConfidence === "assumed";
  const pauseLine = $("sy-paused");
  pauseLine.hidden = !paused;
  setText(pauseLine, paused ? (snap.run.gameClosed
    ? "Character assumed. Confirm in the app when the game is running to resume sync."
    : "Character assumed. Confirm in the character menu to resume sync.") : "");
  const party = enabled && view?.partyWarning;
  const indicator = $("sb-sync");
  const rejected = enabled && view?.authRejected;
  indicator.hidden = !party && !rejected;
  setText($("sb-sync-notice"), rejected ? "Uploads paused" : party ? `Sync · ${party.replace(" Review in Settings.", "")}` : "");
  indicator.title = rejected ? "Reconnect in Settings" : party || "";
  const badge = $("sy-badge");
  const meta = $("sy-meta");
  const errEl = $("sy-error");
  const noteEl = $("sy-note");
  const codeBox = $("sy-code-box");
  const unlinkBtn = $("sy-unlink");

  if (!enabled) {
    setText(badge, "Off");
    setData(badge, "tone", "neutral");
  } else if (paused) {
    setText(badge, "Paused");
    setData(badge, "tone", "pending");
  } else if (view?.busy) {
    setText(badge, "Syncing");
    setData(badge, "tone", "accent");
  } else if (view?.serverError || view?.lastError) {
    setText(badge, "Error");
    setData(badge, "tone", "danger");
  } else if (view?.linked) {
    setText(badge, view.accountName ? `Linked · ${view.accountName}` : "Linked");
    setData(badge, "tone", "success");
  } else if (view?.connected) {
    setText(badge, "Connected");
    setData(badge, "tone", "success");
  } else {
    setText(badge, "Ready");
    setData(badge, "tone", "neutral");
  }

  const total = view?.totalUploads ?? 0;
  setText(meta, view?.lastSyncMs ? `Last synced ${fmtDateTime(view.lastSyncMs, { seconds: true })}` : "No uploads yet");
  setText($("sy-log-count"), `${total} ${total === 1 ? "upload" : "uploads"}`);

  const errMsg = view?.serverError || view?.lastError || "";
  setText(errEl, errMsg);
  errEl.hidden = !errMsg;

  const noteMsg = [party, view?.note].filter(Boolean).join(" ");
  setText(noteEl, noteMsg);
  noteEl.hidden = !noteMsg;

  const canTalk = enabled && !view?.serverError && !view?.busy;
  $("sy-check").disabled = !canTalk;
  $("sy-sync").disabled = !canTalk;
  $("sy-link").disabled = !canTalk;
  unlinkBtn.hidden = !(enabled && view?.linked);
  unlinkBtn.disabled = !canTalk;
  $("sy-delete-all").disabled = !view?.registered || Boolean(view.serverError || view.busy);

  const code = enabled ? (view?.linkCode ?? "") : "";
  setText($("sy-code"), code);
  codeBox.hidden = !code;

  const entries = view?.log ?? [];
  renderIf("upload-log", JSON.stringify(entries), () => {
    $("sy-log").replaceChildren(...(entries.length
      ? entries.map((entry) => {
          const ts = fmtDateTime(entry.atMs, { seconds: true });
          const detail = entry.ok ? `${entry.message} (${num(entry.bytes)} B)` : `Error: ${entry.message}`;
          return h("li", { dataset: entry.ok ? {} : { demo: "" } }, h("time", null, ts), h("code", null, detail));
        })
      : [h("li", { class: "pw-empty" }, "No sync activity yet")]));
  });
  renderWebsiteCharacters();
}

async function loadWebsiteCharacters() {
  if (websiteCharsBusy) return;
  websiteCharsBusy = true;
  renderWebsiteCharacters();
  try {
    websiteChars = await tauriInvoke("upload_list_characters", {});
  } catch (err) {
    websiteChars = { status: "offline", message: errorText(err), characters: [] };
  } finally {
    websiteCharsBusy = false;
    renderWebsiteCharacters();
  }
}

function renderWebsiteCharacters() {
  const host = $("sy-chars-body");
  const refreshBtn = $("sy-chars-refresh");
  if (!host) return;
  const enabled = Boolean(snap?.settings?.upload?.enabled);
  if (refreshBtn) refreshBtn.disabled = websiteCharsBusy || !enabled;
  if (!enabled) {
    websiteCharsConfirmSlug = null;
    host.replaceChildren(h("p", { class: "pw-empty" }, "Website sync is turned off."));
    return;
  }
  if (websiteCharsBusy && !websiteChars) {
    host.replaceChildren(h("p", { class: "pw-empty" }, "Loading characters from the website..."));
    return;
  }
  if (!websiteChars) {
    host.replaceChildren(h("p", { class: "pw-empty" }, "Open Settings while sync is enabled to review characters on the website."));
    return;
  }
  if (websiteChars.status !== "ok") {
    host.replaceChildren(h("p", { class: "pw-empty" }, websiteChars.message || "Could not load characters from the website."));
    return;
  }
  const chars = websiteChars.characters ?? [];
  const kids = [];
  if (websiteChars.message) {
    kids.push(h("p", { class: "pw-sync-msg", dataset: { tone: "pending" } }, websiteChars.message));
  }
  if (!chars.length) {
    kids.push(h("p", { class: "pw-empty" }, "No characters on the website for this install."));
    host.replaceChildren(...kids);
    return;
  }
  kids.push(h("ul", { class: "sy-chars-list" }, ...chars.map((ch) => {
    const syncedMs = ch.lastSyncedAt ? Date.parse(ch.lastSyncedAt) : 0;
    const details = [
      ch.class && finite(ch.level) ? `Level ${ch.level} ${ch.class}` : (ch.class || (finite(ch.level) ? `Level ${ch.level}` : null)),
      syncedMs > 0 ? `Synced ${fmtDateTime(syncedMs)}` : null,
    ].filter(Boolean).join(" · ");
    const confirming = websiteCharsConfirmSlug === ch.slug;
    const keepBtn = ch.seenInParty && !ch.kept
      ? h("button", {
          class: "sd-btn sd-btn-sm",
          type: "button",
          disabled: websiteCharsBusy,
          onclick: async () => {
            websiteCharsBusy = true;
            renderWebsiteCharacters();
            try {
              websiteChars = await tauriInvoke("upload_keep_character", { name: ch.name });
            } catch (err) {
              toast(errorText(err), { tone: "danger" });
            } finally {
              websiteCharsBusy = false;
              renderWebsiteCharacters();
            }
          },
        }, "Keep")
      : null;
    const deleteBtn = h("button", {
      class: "sd-btn sd-btn-sm",
      type: "button",
      disabled: websiteCharsBusy,
      onclick: () => {
        websiteCharsConfirmSlug = confirming ? null : ch.slug;
        renderWebsiteCharacters();
      },
    }, "Delete");
    return h("li", { class: "sy-char-row", dataset: { slug: ch.slug } },
      h("div", { class: "sy-char-main" },
        h("div", { class: "sy-char-info" },
          h("b", null, ch.name),
          ch.seenInParty ? h("span", { class: "sd-badge", dataset: { tone: "pending" } }, "Seen in your party") : null,
          ch.kept && ch.seenInParty ? h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, "Kept") : null,
          details ? h("span", { class: "sy-char-meta" }, details) : null),
        h("div", { class: "sd-actions" }, keepBtn, deleteBtn)),
      confirming
        ? h("div", { class: "sy-char-confirm" },
            h("p", null, `Delete ${ch.name} from the website? If you play and sync ${ch.name} again, it will be uploaded again.`),
            h("div", { class: "sd-actions" },
              h("button", {
                class: "sd-btn sd-btn-primary sd-btn-sm",
                type: "button",
                disabled: websiteCharsBusy,
                onclick: async () => {
                  websiteCharsBusy = true;
                  renderWebsiteCharacters();
                  try {
                    websiteChars = await tauriInvoke("upload_delete_character", { slug: ch.slug, name: ch.name });
                    websiteCharsConfirmSlug = null;
                  } catch (err) {
                    toast(errorText(err), { tone: "danger" });
                  } finally {
                    websiteCharsBusy = false;
                    renderWebsiteCharacters();
                  }
                },
              }, `Confirm delete`),
              h("button", {
                class: "sd-btn sd-btn-sm",
                type: "button",
                onclick: () => {
                  websiteCharsConfirmSlug = null;
                  renderWebsiteCharacters();
                },
              }, "Cancel")))
        : null);
  })));
  host.replaceChildren(...kids);
}

function renderUpdater() {
  if (!updater) return;
  $("title-beta").hidden = updater.track !== "beta";
  setText($("title-ver"), updater.isDev ? "dev" : `v${updater.version}`);
  setText($("up-version"), `Version ${updater.version}${updater.isDev ? " (development build)" : ""}`);
  for (const button of $("up-track").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.track === updater.track));
  const offer = updater.offerVersion;
  const titleUpd = $("title-upd");
  titleUpd.hidden = !offer;
  setText(titleUpd, offer ? `Update to ${offer}` : "");
  $("up-install").hidden = !offer;
  $("up-install").disabled = Boolean(updater.installing);
  setText($("up-install"), updater.installing ? "Installing" : offer ? `Install ${offer}` : "Install update");
  $("up-check").disabled = Boolean(updater.checking);
  const rows = [
    ["Track", updater.track ?? "-"],
    ["Latest", updater.latestFeedVersion ?? "not checked"],
    ["Status", updater.checking ? "Checking" : updater.installing ? "Installing" : offer ? `Version ${offer} available` : "Up to date or not checked"],
    updater.error ? ["Error", updater.error] : null,
  ].filter(Boolean);
  $("up-info").replaceChildren(...rows.map(([name, value]) => h("div", null, h("dt", null, name), h("dd", null, value))));
  setText($("up-notes"), offer ? updater.offerNotes ?? "" : "");
}

function buildFormatLabel(format) {
  if (format === "pob2") return "Path of Building 2";
  if (format === "maxroll") return "Maxroll";
  return "Build Planner";
}

function disarmRemove() {
  if (!removeArmed) return;
  clearTimeout(removeArmed.timer);
  if (removeArmed.button.isConnected) setText(removeArmed.button, "Remove");
  removeArmed = null;
}

function renderBuilds() {
  const builds = snap.builds ?? [];
  const active = snap.activeBuild?.id ?? snap.progress?.selectedBuildId;
  $("builds-empty").hidden = builds.length > 0;
  renderIf("builds", JSON.stringify([builds.map((build) => [build.id, build.name, build.imported]), active]), () => {
    disarmRemove();
    $("builds-list").replaceChildren(...builds.map((build) => {
      const actions = [
        h("button", { class: "sd-btn sd-btn-sm", type: "button", disabled: build.id === active, onclick: async () => {
          const next = await call("select_build", { buildId: build.id });
          if (next) {
            applySnapshot(next);
            closeDialog("builds");
          }
        } }, build.id === active ? "In use" : "Use"),
      ];
      if (build.imported) {
        actions.push(h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", dataset: { removeBuild: build.id }, onclick: async (event) => {
          const button = event.currentTarget;
          if (removeArmed?.id !== build.id) {
            disarmRemove();
            setText(button, "Confirm?");
            const timer = setTimeout(disarmRemove, 4000);
            removeArmed = { id: build.id, button, timer };
            return;
          }
          disarmRemove();
          const next = await call("delete_imported_build", { buildId: build.id });
          if (next) {
            applySnapshot(next);
            toast(`Removed ${build.name}`);
          }
        } }, "Remove"));
      }
      return h(
        "li",
        { class: "pw-build", dataset: { active: String(build.id === active), imported: String(Boolean(build.imported)) } },
        h("div", { class: "pw-build-main" },
          h("b", null, build.name),
          h("span", null, [build.author, build.ascendancy, `${build.skillCount} skills`, `${build.itemCount} items`, `${build.passiveCount} passives`].filter(Boolean).join(" · "))),
        h("span", { class: "sd-badge" }, buildFormatLabel(build.format)),
        h("div", { class: "pw-build-actions" }, ...actions),
      );
    }));
  });
}

function pobKvRow(label, value) {
  return h("div", { class: "gr-pob-kv-row" }, h("dt", null, label), h("dd", null, value));
}

function pobResChip(label, value, overCap, cap) {
  const val = finite(value) ? Math.round(value) : 0;
  const over = finite(overCap) ? Math.round(overCap) : 0;
  const maxCap = finite(cap) && cap > 0 ? Math.round(cap) : 75;
  const tone = label === "Chaos" ? (val >= 0 ? "success" : "pending") : (val >= maxCap ? "success" : "danger");
  return h("span", { class: "gr-pob-res", dataset: { tone } },
    `${label} `,
    h("b", null, `${val}%`),
    over > 0 ? ` (+${over}%)` : null);
}

const normKey = (value) => (value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
const RARITY_FRAME = { Normal: "normal", Magic: "magic", Rare: "rare", Unique: "unique" };

function matchSkillDps(name, skillsDps) {
  const key = normKey(name);
  if (!key || !skillsDps?.length) return null;
  return skillsDps.find((entry) => normKey(entry.name) === key || normKey(entry.label) === key) ?? null;
}

function matchEquippedSkill(name, equippedSkills, weaponSet = null, usedSet = null, pobIndex = null) {
  if (!equippedSkills?.length) return null;
  const key = normKey(name);
  if (!key) return null;
  const avail = usedSet ? equippedSkills.filter((entry) => !usedSet.has(entry)) : equippedSkills;
  if (!avail.length) return null;
  if (pobIndex != null) {
    const byIdxAndName = avail.find((entry) => entry.socketGroupIndex === pobIndex && normKey(entry.mainSkill) === key);
    if (byIdxAndName) return byIdxAndName;
  }
  const byNameAndWs = avail.find((entry) => normKey(entry.mainSkill) === key && (weaponSet == null || entry.weaponSet == null || entry.weaponSet === weaponSet));
  if (byNameAndWs) return byNameAndWs;
  return avail.find((entry) => normKey(entry.mainSkill) === key) ?? null;
}

function normalizeSlotLabel(s) {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function itemStepSlotTargets(equippedSlot, buildFormat) {
  const isPob2 = (buildFormat ?? "").toLowerCase() === "pob2";
  switch (equippedSlot) {
    case "Weapon 1": return ["weapon1", "weapon"];
    case "Weapon 2": return isPob2 ? ["weapon2"] : ["offhand", "offhand1"];
    case "Weapon 1 (Set 2)": return isPob2 ? ["weapon1swap"] : ["weapon2"];
    case "Weapon 2 (Set 2)": return isPob2 ? ["weapon2swap"] : ["offhand2"];
    case "Weapon 1 (Set 3)": return isPob2 ? ["weapon1set3"] : ["weapon3"];
    case "Weapon 2 (Set 3)": return isPob2 ? ["weapon2set3"] : ["offhand3"];
    case "Ring 1": return ["ring1", "ring"];
    case "Ring 2": return ["ring2", "ring"];
    case "Ring 3": return ["ring3", "ring"];
    case "Flask 1": return ["flask1", "flask"];
    case "Flask 2": return ["flask2", "flask"];
    case "Charm 1": return ["charm1", "charm"];
    case "Charm 2": return ["charm2", "charm"];
    case "Charm 3": return ["charm3", "charm"];
    case "Charm 4": return ["charm4", "charm"];
    case "Charm 5": return ["charm5", "charm"];
    case "Charm 6": return ["charm6", "charm"];
    default: return [];
  }
}

function weaponSetOfSlot(slotName) {
  const s = (slotName ?? "").trim();
  if (/^Weapon\s*[12]\s*\(?\s*Set\s*3\s*\)?$/i.test(s)) return 3;
  if (/^Weapon\s*[12]\s*\(?\s*(Swap|Set\s*2)\s*\)?$/i.test(s)) return 2;
  if (/^Weapon\s*[12]$/i.test(s) || /^Weapon$/i.test(s) || /^Offhand$/i.test(s)) return 1;
  return null;
}

function baseSlotKey(slotName) {
  const s = (slotName ?? "").trim();
  if (/^Weapon\s*1\b|^Weapon$/i.test(s)) return "weapon1";
  if (/^Weapon\s*2\b|^Offhand$/i.test(s)) return "weapon2";
  if (/^Body\s*Armours?$/i.test(s)) return "bodyarmour";
  if (/^Helmets?$/i.test(s)) return "helmet";
  if (/^Gloves?$/i.test(s)) return "gloves";
  if (/^Boots?$/i.test(s)) return "boots";
  if (/^Belts?$/i.test(s)) return "belt";
  if (/^Amulets?$/i.test(s)) return "amulet";
  if (/^Ring\s*1$|^Ring$/i.test(s)) return "ring1";
  if (/^Ring\s*2$/i.test(s)) return "ring2";
  if (/^Ring\s*3$/i.test(s)) return "ring3";
  if (/^Flask\s*1$/i.test(s)) return "flask1";
  if (/^Flask\s*2$/i.test(s)) return "flask2";
  if (/^Charm\s*1$/i.test(s)) return "charm1";
  if (/^Charm\s*2$/i.test(s)) return "charm2";
  if (/^Charm\s*3$/i.test(s)) return "charm3";
  if (/^Charm\s*4$/i.test(s)) return "charm4";
  if (/^Charm\s*5$/i.test(s)) return "charm5";
  if (/^Charm\s*6$/i.test(s)) return "charm6";
  return normKey(s);
}

function slotMatchesStep(slotName, step, buildFormat) {
  if (!step || step.kind !== "item") return false;
  const targets = itemStepSlotTargets(slotName, buildFormat);
  if (targets.length > 0) {
    return targets.includes(normalizeSlotLabel(step.label));
  }
  return baseSlotKey(slotName) === baseSlotKey(step.label);
}

function guideStepForSlot(slotName, activeBuild, level) {
  const steps = (activeBuild?.steps ?? []).filter((step) => slotMatchesStep(slotName, step, activeBuild?.format));
  if (!steps.length) return null;
  if (finite(level)) {
    const atOrBelow = steps.filter((step) => step.level <= level).sort((a, b) => b.level - a.level);
    if (atOrBelow.length) return atOrBelow[0];
  }
  return [...steps].sort((a, b) => a.level - b.level)[0];
}

function pobResistGapHint(calc) {
  if (!calc) return "";
  const gaps = [];
  if (finite(calc.missingFireRes) && calc.missingFireRes > 0) gaps.push(`+${Math.ceil(calc.missingFireRes)}% Fire`);
  if (finite(calc.missingColdRes) && calc.missingColdRes > 0) gaps.push(`+${Math.ceil(calc.missingColdRes)}% Cold`);
  if (finite(calc.missingLightningRes) && calc.missingLightningRes > 0) gaps.push(`+${Math.ceil(calc.missingLightningRes)}% Light`);
  return gaps.length ? `PoB2 priority: ${gaps.join(", ")} Res` : "";
}

function renderJourneyPobBar() {
  const bar = $("jx-pob-bar");
  if (!bar) return;
  const calc = pobStatus?.calc ?? null;
  if (!calc) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const primaryDps = finite(calc.fullDps) && calc.fullDps > 0 ? calc.fullDps : calc.combinedDps;
  const dpsLabel = calc.dpsMetricLabel || (finite(calc.fullDps) && calc.fullDps > 0 ? "Full DPS" : "Combined DPS");
  const showTotal = (calc.skillsDps?.length ?? 0) > 1 && finite(calc.totalGemDps) && Math.abs(calc.totalGemDps - primaryDps) >= 1;
  const resChip = (short, val, maxCap) => {
    const v = finite(val) ? Math.round(val) : 0;
    const cap = finite(maxCap) && maxCap > 0 ? Math.round(maxCap) : 75;
    return h("i", { dataset: { tone: v >= cap ? "success" : "danger" } }, `${short} ${v}%`);
  };
  const tip = calc.tips?.[0] ?? null;
  const sig = JSON.stringify([dpsLabel, Math.round(primaryDps), showTotal ? Math.round(calc.totalGemDps) : 0, Boolean(calc.totalGemDpsIncomplete), Math.round(calc.ehp ?? 0), Math.round(calc.fireRes ?? 0), Math.round(calc.coldRes ?? 0), Math.round(calc.lightningRes ?? 0), tip?.title ?? "", tip?.detail ?? ""]);
  renderIf("jx-pob-bar", sig, () => {
    const items = [
      h("span", { class: "jx-pob-bar-metric" }, h("span", null, dpsLabel), h("b", null, compact(primaryDps))),
      showTotal ? h("span", { class: "jx-pob-bar-metric" }, h("span", null, calc.totalGemDpsIncomplete ? "All gems (partial)" : "All gems"), h("b", null, compact(calc.totalGemDps))) : null,
      h("span", { class: "jx-pob-bar-metric" }, h("span", null, "EHP"), h("b", null, compact(calc.ehp))),
      h("span", { class: "jx-pob-bar-res", "aria-label": "Elemental resistances" },
        resChip("F", calc.fireRes, calc.fireResMax),
        resChip("C", calc.coldRes, calc.coldResMax),
        resChip("L", calc.lightningRes, calc.lightningResMax)),
      tip ? h("span", { class: "jx-pob-bar-tip", title: `${tip.title}: ${tip.detail}` }, `${tip.title} — ${tip.detail}`) : null,
      h("a", { class: "sd-btn sd-btn-ghost sd-btn-sm jx-pob-bar-link", href: "#gear" }, "Equipment"),
    ].filter(Boolean);
    bar.replaceChildren(...items);
  });
}

function hideEqTooltip(force = false, scope = null) {
  if (scope && ((eqTooltipAnchor && !scope.contains(eqTooltipAnchor)) || (!eqTooltipAnchor && eqHoverAnchor && !scope.contains(eqHoverAnchor)))) return;
  clearTimeout(eqHoverTimer);
  eqHoverTimer = 0;
  eqHoverAnchor = null;
  if (!eqTooltip) return;
  if (eqTooltipPinned && !force) return;
  eqTooltipPinned = false;
  if (eqTooltipAnchor) {
    eqTooltipAnchor.removeAttribute("data-pinned");
    eqTooltipAnchor = null;
  }
  eqTooltip.removeAttribute("data-pinned");
  eqTooltip.hidden = true;
}

function equippedMatchLabel(verdict) {
  if (verdict === "Upgrade") return "Matched";
  if (verdict === "Sidegrade") return "Partial";
  if (verdict === "Keep") return "Weak";
  if (verdict === "Low match") return "Replace";
  return verdict || "";
}

function itemArtTile(item) {
  const key = item.artKey || item.baseArtKey || null;
  const meta = item.baseArtKey && item.baseArtKey !== key ? { fallbackKey: item.baseArtKey } : undefined;
  return artTile(key, "bag", "eq-art", meta);
}

function fillEqTooltip(spec) {
  if (!eqTooltip) return;
  if (spec.kind === "empty") {
    const step = spec.guideStep;
    const mods = step?.mods ?? [];
    eqTooltip.replaceChildren(
      h("div", { class: "pw-tip-head", dataset: { frame: "normal" } },
        h("b", null, spec.slot),
        h("span", null, "Empty slot")),
      h("div", { class: "pw-tip-body" },
        step ? h("p", { class: "pw-tip-req" }, "Guide target: ", h("b", null, step.title), ` (Lv ${step.level})`) : h("p", { class: "pw-tip-req" }, "No item equipped"),
        mods.length ? h("ul", { class: "pw-tip-mods" }, mods.slice(0, 6).map((line) => h("li", null, line))) : null),
    );
    return;
  }

  const item = spec.item;
  const frame = RARITY_FRAME[item.rarity] ?? "normal";
  const showBase = item.name && item.base && item.name !== item.base;
  const propsLines = [
    item.itemClass ? h("span", null, item.itemClass) : null,
    finite(item.quality) && item.quality > 0 ? h("span", null, "Quality: ", h("b", null, `+${item.quality}%`)) : null,
    item.sockets ? h("span", null, "Sockets: ", h("b", null, item.sockets)) : null,
    ...(item.properties ?? []).map((line) => h("span", null, line)),
  ].filter(Boolean);

  const reqLines = [
    finite(item.itemLevel) && item.itemLevel > 0 ? h("span", null, "Item Level: ", h("b", null, String(item.itemLevel))) : null,
    ...(item.requirements ?? []).map((line) => h("span", null, line)),
  ].filter(Boolean);

  const enchant = item.enchantMods ?? [];
  const implicit = item.implicitMods ?? [];
  const explicit = (item.explicitMods?.length || enchant.length || implicit.length) ? (item.explicitMods ?? []) : (item.mods ?? []);

  const hasGuide = Boolean(item.verdict || item.guideSlotTarget || (item.matchedMods ?? []).length);
  const gradeTone = item.verdict === "Upgrade" ? "success" : item.verdict === "Low match" ? "danger" : "pending";
  const guideBlock = hasGuide
    ? h("div", { class: "eq-tip-guide" },
        h("div", { class: "eq-tip-guide-head" },
          h("b", null, item.guideSlotTarget ? `Guide target · ${item.guideSlotTarget}` : "Active guide match"),
          item.verdict && finite(item.gradePct)
            ? h("span", { class: "sd-badge", dataset: { tone: gradeTone } }, `${equippedMatchLabel(item.verdict)} ${item.gradePct}%`)
            : null),
        (item.matchedMods ?? []).length
          ? h("ul", { class: "pw-tip-mods" }, item.matchedMods.slice(0, 6).map((mod) =>
              h("li", { dataset: { matched: String(mod.matched) } }, mod.matched ? (mod.actual || mod.target) : `Missing: ${mod.target}`)))
          : null)
    : null;

  eqTooltip.replaceChildren(
    h("div", { class: "pw-tip-head", dataset: { frame } },
      h("b", null, item.name || item.base || item.slot),
      showBase ? h("span", null, item.base) : h("span", null, item.slot)),
    h("div", { class: "pw-tip-body" },
      propsLines.length ? h("div", { class: "eq-tip-props" }, ...propsLines) : null,
      reqLines.length ? h("div", { class: "eq-tip-reqs" }, ...reqLines) : null,
      enchant.length ? h("ul", { class: "pw-tip-mods" }, enchant.map((line) => h("li", { class: "eq-tip-enchant" }, line))) : null,
      implicit.length ? h("ul", { class: "pw-tip-mods" }, implicit.map((line) => h("li", { class: "eq-tip-implicit" }, line))) : null,
      explicit.length ? h("ul", { class: "pw-tip-mods" }, explicit.map((line) => h("li", { class: "eq-tip-explicit" }, line))) : null,
      item.corrupted ? h("p", { class: "eq-tip-corrupted" }, "Corrupted") : null,
      guideBlock),
  );
}

function showEqTooltip(spec, anchor, pin = false) {
  if (!eqTooltip || !anchor) return;
  if (eqTooltipPinned && !pin && anchor !== eqTooltipAnchor) return;
  clearTimeout(eqHoverTimer);
  const open = () => {
    if (!anchor.isConnected) return;
    if (eqTooltipAnchor && eqTooltipAnchor !== anchor) eqTooltipAnchor.removeAttribute("data-pinned");
    eqTooltipAnchor = anchor;
    if (pin) {
      eqTooltipPinned = true;
      anchor.dataset.pinned = "true";
      eqTooltip.dataset.pinned = "true";
    }
    fillEqTooltip(spec);
    eqTooltip.hidden = false;
    place(eqTooltip, anchor, { side: "right", align: "start" });
  };
  if (pin) {
    if (eqTooltipPinned && eqTooltipAnchor === anchor) {
      hideEqTooltip(true);
      return;
    }
    eqHoverAnchor = null;
    open();
  } else {
    eqHoverAnchor = anchor;
    eqHoverTimer = setTimeout(() => {
      eqHoverAnchor = null;
      open();
    }, 70);
  }
}

function switchEquipmentWeaponSet(ws) {
  if (![1, 2, 3].includes(ws)) return;
  eqWs = ws;
  hideEqTooltip(true);
  if (pobStatus?.available && pobStatus?.hasSnapshotXml) {
    runPobCalc({ weaponSet: ws });
  } else if (snap) {
    renderGear();
  }
}

function eqSlotButton({ slot, shortLabel, posClass, size = "wide", item = null, guideStep = null, altWs = null, onSwitchWs = switchEquipmentWeaponSet }) {
  const isEquipped = Boolean(item);
  const gradeTone = item?.verdict === "Upgrade" ? "success" : item?.verdict === "Low match" ? "danger" : "pending";
  const hasGrade = isEquipped && item.verdict && finite(item.gradePct);
  const fullBadge = isEquipped ? (hasGrade ? `${equippedMatchLabel(item.verdict)} ${item.gradePct}%` : item.rarity) : "";
  const spec = isEquipped ? { kind: "item", item } : { kind: "empty", slot, guideStep };
  const classes = ["eq-slot", posClass, isEquipped ? "gr-card" : null].filter(Boolean).join(" ");
  const label = isEquipped ? `${item.slot}: ${item.name || item.base}` : guideStep ? `${slot} (Empty, guide: ${guideStep.title})` : `${slot} (Empty)`;
  const props = {
    type: "button",
    class: classes,
    "aria-label": label,
    dataset: {
      slot: isEquipped ? item.slot : slot,
      equipped: String(isEquipped),
      size,
      rarity: isEquipped ? item.rarity : undefined,
      hasGuide: !isEquipped && guideStep ? "true" : undefined,
      altWs: altWs != null ? String(altWs) : undefined,
    },
    onmouseenter: (event) => showEqTooltip(spec, event.currentTarget, false),
    onmouseleave: () => hideEqTooltip(false),
    onfocus: (event) => showEqTooltip(spec, event.currentTarget, false),
    onblur: () => hideEqTooltip(false),
    onclick: (event) => {
      if (altWs != null) {
        onSwitchWs(altWs);
        return;
      }
      if (!isEquipped && !guideStep) return;
      showEqTooltip(spec, event.currentTarget, true);
    },
  };

  if (!isEquipped) {
    return h("button", props,
      guideStep ? h("span", { class: "eq-slot-guide-dot", "aria-hidden": "true" }) : null,
      h("span", { class: "eq-slot-empty" }, shortLabel || slot),
      guideStep ? h("span", { class: "eq-slot-guide-lbl" }, "Guide") : null);
  }

  const modsHidden = (item.mods ?? []).length
    ? h("ul", { class: "gr-mods sd-sr-only" }, item.mods.map((line) => h("li", null, line)))
    : null;

  if (altWs != null) {
    return h("button", props,
      h("div", { class: "eq-alt-body" },
        itemArtTile(item),
        h("div", { class: "eq-alt-text" },
          h("span", { class: "gr-slot eq-slot-label" }, item.slot),
          h("span", { class: "eq-item-name" }, item.name || item.base),
          h("span", { class: "sd-badge", dataset: { tone: hasGrade ? gradeTone : "neutral" } }, fullBadge))),
      modsHidden);
  }

  if (size === "1x1") {
    return h("button", props,
      h("span", { class: "gr-slot sd-sr-only" }, item.slot),
      h("span", { class: "sd-badge sd-sr-only", dataset: { tone: hasGrade ? gradeTone : "neutral" } }, fullBadge),
      itemArtTile(item),
      hasGrade ? h("span", { class: "eq-pct", dataset: { tone: gradeTone }, "aria-hidden": "true" }, `${item.gradePct}%`) : null,
      modsHidden);
  }

  if (posClass === "eq-pos-belt") {
    return h("button", props,
      h("span", { class: "sd-badge sd-sr-only", dataset: { tone: hasGrade ? gradeTone : "neutral" } }, fullBadge),
      itemArtTile(item),
      h("div", { class: "eq-slot-foot" },
        h("span", { class: "gr-slot eq-slot-label" }, item.slot),
        h("span", { class: "eq-item-name" }, item.name || item.base)),
      hasGrade ? h("span", { class: "eq-pct", dataset: { tone: gradeTone }, "aria-hidden": "true" }, `${item.gradePct}%`) : null,
      modsHidden);
  }

  return h("button", props,
    h("span", { class: "eq-slot-top" },
      h("span", { class: "sd-badge", dataset: { tone: hasGrade ? gradeTone : "neutral" } }, fullBadge)),
    itemArtTile(item),
    h("div", { class: "eq-slot-foot" },
      h("span", { class: "gr-slot eq-slot-label" }, item.slot),
      h("span", { class: "eq-item-name" }, item.name || item.base)),
    modsHidden);
}

function applyPobStatus(next) {
  if (!next) return;
  const nextGen = finite(next.generation) ? next.generation : 0;
  if (nextGen < pobGeneration || (nextGen === pobGeneration && next.revision < pobRevision)) return;
  pobGeneration = nextGen;
  pobRevision = next.revision;
  const prevSource = pobStatus?.calc?.source ?? pobStatus?.source ?? null;
  const nextSource = next.calc?.source ?? next.source ?? null;
  pobStatus = next;
  pobError = next.error || "";
  if (!next.calc || (prevSource && nextSource && prevSource !== nextSource)) {
    pobOptions.skillGroup = null;
    pobOptions.weaponSet = null;
    if (!next.calc) {
      pobOptions.bossMode = null;
      sigs.delete("pob-body");
      sigs.delete("pob-skills");
    }
  }
  if (next.calc) {
    if (pobOptions.skillGroup == null && finite(next.calc.mainSocketGroup) && next.calc.mainSocketGroup > 0) {
      pobOptions.skillGroup = next.calc.mainSocketGroup;
    }
    if (finite(next.calc.weaponSet) && next.calc.weaponSet > 0) {
      pobOptions.weaponSet = next.calc.weaponSet;
      eqWs = next.calc.weaponSet;
    }
    if (pobOptions.bossMode == null && typeof next.calc.bossMode === "string" && next.calc.bossMode) {
      pobOptions.bossMode = next.calc.bossMode;
    }
  }
}

function renderPob() {
  const badge = $("gr-pob-badge");
  const controls = $("gr-pob-controls");
  const empty = $("gr-pob-empty");
  const emptyMsg = $("gr-pob-empty-msg");
  const emptyActions = $("gr-pob-empty-actions");
  const kpis = $("gr-pob-kpis");
  const grid = $("gr-pob-grid");
  const tips = $("gr-pob-tips");
  const installBtn = $("gr-pob-install");
  const recalcBtn = $("gr-pob-recalc");
  if (!badge) return;

  installBtn.disabled = pobInstallBusy;
  setText(installBtn, pobInstallBusy ? "Installing..." : "Install PoB2 engine");
  recalcBtn.disabled = pobBusy;
  setText(recalcBtn, pobBusy ? "Calculating..." : "Recalculate");

  const st = pobStatus;
  if (!st) {
    setText(badge, "Checking...");
    setData(badge, "tone", "neutral");
    controls.hidden = true;
    kpis.hidden = true;
    grid.hidden = true;
    tips.hidden = true;
    empty.hidden = false;
    emptyActions.hidden = true;
    setText(emptyMsg, "Checking PoB2 calculation engine...");
    return;
  }

  if (!st.available) {
    setText(badge, "Engine missing");
    setData(badge, "tone", "pending");
    controls.hidden = true;
    kpis.hidden = true;
    grid.hidden = true;
    tips.hidden = true;
    empty.hidden = false;
    emptyActions.hidden = false;
    setText(emptyMsg, pobError || "Install the headless PoB2 calculation engine or point Settings to an existing Path of Building Community (PoE2) folder.");
    return;
  }

  const calc = st.calc ?? null;
  if (!st.hasSnapshotXml) {
    setText(badge, st.runtimeVersion ? `PoB2 ${st.runtimeVersion}` : "Engine ready");
    setData(badge, "tone", "neutral");
    controls.hidden = true;
    kpis.hidden = true;
    grid.hidden = true;
    tips.hidden = true;
    empty.hidden = false;
    emptyActions.hidden = true;
    setText(emptyMsg, "Paste a PoB2 share code above or select a PoB2 build to calculate full DPS and defenses.");
    return;
  }

  controls.hidden = false;
  if (calc) {
    if (pobOptions.skillGroup == null && finite(calc.mainSocketGroup) && calc.mainSocketGroup > 0) {
      pobOptions.skillGroup = calc.mainSocketGroup;
    }
    if (pobOptions.weaponSet == null && finite(calc.weaponSet) && calc.weaponSet > 0) {
      pobOptions.weaponSet = calc.weaponSet;
    }
    if (pobOptions.bossMode == null && typeof calc.bossMode === "string" && calc.bossMode) {
      pobOptions.bossMode = calc.bossMode;
    }
  }
  const skillSel = $("gr-pob-skill");
  const groups = calc?.skillGroups ?? [];
  renderIf("pob-skills", JSON.stringify([groups, pobOptions.skillGroup ?? calc?.mainSocketGroup ?? 1]), () => {
    skillSel.replaceChildren(...groups.map((g) => h("option", { value: String(g.index) }, g.label || `Group ${g.index}`)));
    const wanted = String(pobOptions.skillGroup ?? calc?.mainSocketGroup ?? 1);
    if (groups.some((g) => String(g.index) === wanted)) skillSel.value = wanted;
  });
  skillSel.hidden = groups.length === 0;
  skillSel.disabled = pobBusy;

  const wsCount = calc?.weaponSetCount ?? 2;
  const activeWs = pobOptions.weaponSet ?? calc?.weaponSet ?? 1;
  $("gr-pob-ws-3").hidden = wsCount < 3;
  for (const btn of $("gr-pob-ws").querySelectorAll("button[data-ws]")) {
    btn.setAttribute("aria-pressed", String(Number(btn.dataset.ws) === activeWs));
    btn.disabled = pobBusy;
  }
  const bossSel = $("gr-pob-boss");
  if (document.activeElement !== bossSel) bossSel.value = pobOptions.bossMode || "Pinnacle";
  bossSel.disabled = pobBusy;

  if (pobBusy && !calc) {
    setText(badge, "Calculating...");
    setData(badge, "tone", "accent");
    empty.hidden = false;
    emptyActions.hidden = true;
    kpis.hidden = true;
    grid.hidden = true;
    tips.hidden = true;
    setText(emptyMsg, "Running Path of Building 2 calculations...");
    return;
  }

  if (!calc) {
    const err = pobError || st.error || "";
    setText(badge, err ? "Error" : "Ready");
    setData(badge, "tone", err ? "danger" : "neutral");
    empty.hidden = false;
    emptyActions.hidden = true;
    kpis.hidden = true;
    grid.hidden = true;
    tips.hidden = true;
    setText(emptyMsg, err || "Click Recalculate to compute DPS, EHP, and resistances with PoB2.");
    return;
  }

  const versionLabel = calc.runtimeVersion || st.runtimeVersion || "";
  setText(badge, pobBusy ? "Calculating..." : (versionLabel ? `PoB2 ${versionLabel}` : "PoB2 ready"));
  setData(badge, "tone", pobBusy ? "accent" : (pobError || st.error ? "danger" : "success"));
  empty.hidden = !(pobError || st.error);
  emptyActions.hidden = true;
  if (pobError || st.error) setText(emptyMsg, pobError || st.error);

  const primaryDps = finite(calc.fullDps) && calc.fullDps > 0 ? calc.fullDps : calc.combinedDps;
  const dpsLabel = calc.dpsMetricLabel || (finite(calc.fullDps) && calc.fullDps > 0 ? "Full DPS" : "Combined DPS");

  kpis.hidden = false;
  grid.hidden = false;
  renderIf("pob-body", JSON.stringify(calc), () => {
    kpis.replaceChildren(
      h("div", { class: "gr-pob-kpi" },
        h("span", { class: "gr-pob-kpi-label" }, dpsLabel),
        h("b", { class: "gr-pob-kpi-val" }, compact(primaryDps)),
        h("span", { class: "gr-pob-kpi-sub" }, calc.activeSkillName || "Active skill")),
      h("div", { class: "gr-pob-kpi" },
        h("span", { class: "gr-pob-kpi-label" }, "Effective HP"),
        h("b", { class: "gr-pob-kpi-val" }, compact(calc.ehp)),
        h("span", { class: "gr-pob-kpi-sub" }, `Phys max hit ${compact(calc.physMaxHit)}`)),
      h("div", { class: "gr-pob-kpi" },
        h("span", { class: "gr-pob-kpi-label" }, "Life / ES"),
        h("b", { class: "gr-pob-kpi-val" }, `${num(calc.life)} / ${num(calc.energyShield)}`),
        h("span", { class: "gr-pob-kpi-sub" }, `Mana ${num(calc.mana)}`)),
      h("div", { class: "gr-pob-kpi" },
        h("span", { class: "gr-pob-kpi-label" }, "Spirit"),
        h("b", { class: "gr-pob-kpi-val" }, `${num(calc.spiritUnreserved)} / ${num(calc.spirit)}`),
        h("span", { class: "gr-pob-kpi-sub" }, "Unreserved / total")),
    );

    const offenseRows = [
      pobKvRow("Hit DPS", compact(calc.hitDps)),
      pobKvRow("DoT DPS", compact(calc.dotDps)),
      pobKvRow("Average Hit", compact(calc.averageDamage)),
      pobKvRow("Speed", finite(calc.speed) ? `${calc.speed.toFixed(2)}/s` : "-"),
      pobKvRow("Crit Chance / Multi", `${finite(calc.critChance) ? calc.critChance.toFixed(1) : "0.0"}% / ${finite(calc.critMultiplier) ? Math.round(calc.critMultiplier * 100) : 0}%`),
      pobKvRow("Hit Chance", `${finite(calc.hitChance) ? calc.hitChance.toFixed(1) : "0.0"}%`),
      pobKvRow("Mana Cost", finite(calc.manaCost) ? String(Math.round(calc.manaCost)) : "0"),
    ];
    if (finite(calc.minionDps) && calc.minionDps > 0) {
      offenseRows.push(pobKvRow("Minion DPS", compact(calc.minionDps)));
    }

    const movePct = finite(calc.movementSpeedMod) ? `${Math.round(calc.movementSpeedMod * 100)}%` : "0%";
    const defenseRows = [
      pobKvRow("Armour / Evasion", `${compact(calc.armour)} / ${compact(calc.evasion)}`),
      pobKvRow("Block Chance", `${finite(calc.blockChance) ? calc.blockChance.toFixed(0) : "0"}%`),
      pobKvRow("Elem Max Hit", `${compact(calc.fireMaxHit)} / ${compact(calc.coldMaxHit)} / ${compact(calc.lightningMaxHit)}`),
      pobKvRow("Chaos Max Hit", compact(calc.chaosMaxHit)),
      pobKvRow("Str / Dex / Int", `${num(calc.strength)} / ${num(calc.dexterity)} / ${num(calc.intelligence)}`),
      pobKvRow("Movement Speed", movePct),
    ];

    grid.replaceChildren(
      h("section", { class: "gr-pob-card", "aria-label": "Offense" },
        h("h4", null, "Offense"),
        h("dl", { class: "gr-pob-kv" }, ...offenseRows)),
      h("section", { class: "gr-pob-card", "aria-label": "Defense" },
        h("h4", null, "Defense"),
        h("div", { class: "gr-pob-res-row" },
          pobResChip("Fire", calc.fireRes, calc.fireResOverCap, calc.fireResMax),
          pobResChip("Cold", calc.coldRes, calc.coldResOverCap, calc.coldResMax),
          pobResChip("Light", calc.lightningRes, calc.lightningResOverCap, calc.lightningResMax),
          pobResChip("Chaos", calc.chaosRes, calc.chaosResOverCap, calc.chaosResMax)),
        h("dl", { class: "gr-pob-kv" }, ...defenseRows)),
    );

    const tipList = calc.tips ?? [];
    tips.hidden = tipList.length === 0;
    tips.replaceChildren(...tipList.map((tip) => h("div", { class: "gr-pob-tip", dataset: { tone: tip.tone || "accent" } },
      h("b", null, tip.title),
      h("span", null, tip.detail))));
  });
}

async function refreshPobStatus() {
  const next = await tauriInvoke("pob_status", {}).catch(() => null);
  if (next) {
    applyPobStatus(next);
    renderJourneyPobBar();
    if (snap && game) gemJourney.update(snap, game, pobStatus?.calc ?? null);
    if (snap) {
      groupCtrl.update(snap, pobStatus?.calc ?? null);
      renderGear();
      renderSettings();
    } else {
      renderPob();
    }
  }
}

async function runPobCalc(patch = {}) {
  pobOptions = { ...pobOptions, ...patch };
  if (finite(patch.weaponSet) && patch.weaponSet >= 1 && patch.weaponSet <= 3) eqWs = patch.weaponSet;
  pobBusy = true;
  pobError = "";
  renderPob();
  try {
    const next = await tauriInvoke("pob_calc", {
      options: {
        skillGroup: pobOptions.skillGroup ?? null,
        weaponSet: pobOptions.weaponSet ?? null,
        bossMode: pobOptions.bossMode ?? "",
      },
    });
    if (next) applyPobStatus(next);
  } catch (err) {
    pobError = errorText(err);
  } finally {
    pobBusy = false;
    renderJourneyPobBar();
    if (snap && game) gemJourney.update(snap, game, pobStatus?.calc ?? null);
    if (snap) {
      groupCtrl.update(snap, pobStatus?.calc ?? null);
      renderGear();
      renderSettings();
    } else {
      renderPob();
    }
  }
}

function renderSkillsDps(linked, calc, activeBuild, level) {
  renderSkillsDpsInto({
    totalsEl: $("gr-skills-totals"),
    skillsEl: $("gr-skills"),
    missingEl: $("gr-skills-missing"),
    metaEl: $("gr-skills-meta"),
  }, linked, calc, activeBuild, level, { interactive: true, sigPrefix: "gear" });
}

function renderSkillsDpsInto({ totalsEl, skillsEl, missingEl, metaEl }, linked, calc, activeBuild, level, { interactive = true, sigPrefix = "gear" } = {}) {
  if (!skillsEl) return;
  const skillsDps = calc?.skillsDps ?? [];
  const equippedSkills = linked?.equippedSkills ?? [];
  const compareToGuide = Boolean(linked && activeBuild);

  const merged = [];
  const matchedEq = new Set();
  const matchedNames = new Set();

  if (skillsDps.length) {
    const sorted = [...skillsDps].sort((a, b) => {
      if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
      return (b.combinedDps ?? 0) - (a.combinedDps ?? 0);
    });
    for (const dps of sorted) {
      const eq = matchEquippedSkill(dps.name, equippedSkills, dps.weaponSet ?? null, matchedEq, dps.index ?? null)
        ?? matchEquippedSkill(dps.label, equippedSkills, dps.weaponSet ?? null, matchedEq, dps.index ?? null);
      if (eq) matchedEq.add(eq);
      matchedNames.add(normKey(dps.name));
      matchedNames.add(normKey(dps.label));
      merged.push({
        name: dps.name || dps.label,
        level: dps.level ?? eq?.level ?? null,
        quality: dps.quality ?? eq?.quality ?? null,
        weaponSet: dps.weaponSet ?? eq?.weaponSet ?? null,
        artKey: dps.artKey ?? eq?.artKey ?? null,
        supports: eq?.supports?.length ? eq.supports : (dps.supports ?? []),
        supportArtKeys: eq?.supportArtKeys ?? [],
        inGuide: eq?.inGuide ?? false,
        matchedGuideSupports: eq?.matchedGuideSupports ?? [],
        missingGuideSupports: eq?.missingGuideSupports ?? [],
        hasPob: true,
        enabled: dps.enabled !== false,
        calculated: Boolean(dps.calculated),
        pobIndex: dps.index,
        active: Boolean(dps.active || (calc?.mainSocketGroup && dps.index === calc.mainSocketGroup)),
        includeInFullDps: Boolean(dps.includeInFullDps),
        combinedDps: finite(dps.combinedDps) ? dps.combinedDps : 0,
        hitDps: finite(dps.hitDps) ? dps.hitDps : 0,
        dotDps: finite(dps.dotDps) ? dps.dotDps : 0,
        minionDps: finite(dps.minionDps) ? dps.minionDps : 0,
        averageDamage: finite(dps.averageDamage) ? dps.averageDamage : 0,
        speed: finite(dps.speed) ? dps.speed : 0,
        critChance: finite(dps.critChance) ? dps.critChance : 0,
        manaCost: finite(dps.manaCost) ? dps.manaCost : 0,
        dpsSharePct: finite(dps.dpsSharePct) ? dps.dpsSharePct : 0,
      });
    }
  }

  for (const eq of equippedSkills) {
    if (matchedEq.has(eq)) continue;
    matchedNames.add(normKey(eq.mainSkill));
    merged.push({
      name: eq.mainSkill,
      level: eq.level ?? null,
      quality: eq.quality ?? null,
      weaponSet: eq.weaponSet ?? null,
      artKey: eq.artKey ?? null,
      supports: eq.supports ?? [],
      supportArtKeys: eq.supportArtKeys ?? [],
      inGuide: Boolean(eq.inGuide),
      matchedGuideSupports: eq.matchedGuideSupports ?? [],
      missingGuideSupports: eq.missingGuideSupports ?? [],
      hasPob: false,
      enabled: true,
      calculated: false,
      pobIndex: null,
      active: false,
      includeInFullDps: false,
      combinedDps: 0,
      hitDps: 0,
      dotDps: 0,
      minionDps: 0,
      averageDamage: 0,
      speed: 0,
      critChance: 0,
      manaCost: 0,
      dpsSharePct: 0,
    });
  }

  const inGuideCount = merged.filter((s) => s.inGuide).length;
  if (metaEl) {
    setText(metaEl, merged.length
      ? (compareToGuide ? `${inGuideCount} of ${merged.length} match guide` : `${merged.length} skill groups`)
      : "");
  }

  const showTotals = Boolean(calc && (skillsDps.length > 0 || (calc.combinedDps ?? 0) > 0 || (calc.fullDps ?? 0) > 0));
  if (totalsEl) totalsEl.hidden = !showTotals;
  if (totalsEl && showTotals) {
    const totalsSig = JSON.stringify([calc.fullDps, calc.totalGemDps, Boolean(calc.totalGemDpsIncomplete), calc.activeSkillName, calc.combinedDps, inGuideCount, merged.length, compareToGuide]);
    renderIf(`${sigPrefix}-skills-totals`, totalsSig, () => {
      const cells = [];
      if (finite(calc.fullDps) && calc.fullDps > 0) {
        cells.push(h("div", { class: "gr-total-item" }, h("span", null, "Full DPS"), h("b", null, compact(calc.fullDps))));
      }
      if (finite(calc.totalGemDps) && calc.totalGemDps > 0) {
        const gemTotalLabel = calc.totalGemDpsIncomplete ? "Total across gems (partial)" : "Total across gems";
        cells.push(h("div", { class: "gr-total-item" }, h("span", null, gemTotalLabel), h("b", null, compact(calc.totalGemDps))));
      }
      cells.push(h("div", { class: "gr-total-item" },
        h("span", null, `Main skill (${calc.activeSkillName || "Active"})`),
        h("b", null, `${compact(calc.combinedDps)} DPS`)));
      if (compareToGuide) {
        cells.push(h("div", { class: "gr-total-item" }, h("span", null, "Guide match"), h("b", null, `${inGuideCount} of ${merged.length}`)));
      }
      totalsEl.replaceChildren(...cells);
    });
  }

  const drawSkills = () => {
    skillsEl.replaceChildren(...(merged.length
      ? merged.map((row) => {
          const metaParts = [row.level ? `Lv ${row.level}` : null, row.quality ? `${row.quality}% Q` : null].filter(Boolean).join(" · ");
          const missingN = row.missingGuideSupports.length;
          const guideBadge = compareToGuide
            ? (row.inGuide
                ? (missingN > 0
                    ? h("span", { class: "sd-badge", dataset: { tone: "pending" } }, `Missing ${missingN} ${missingN === 1 ? "support" : "supports"}`)
                    : h("span", { class: "sd-badge", dataset: { tone: "success" } }, "In guide"))
                : h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, "Not in guide"))
            : (row.active ? h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Main skill") : null);
          const wsBadge = row.weaponSet ? h("span", { class: "tr-ws-badge", dataset: { ws: String(row.weaponSet) } }, `Set ${row.weaponSet}`) : null;
          const fullBadge = row.includeInFullDps ? h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Full DPS") : null;
          const matchedSet = new Set(row.matchedGuideSupports.map(normKey));

          const supportChips = [
            ...row.supports.map((sup, idx) => h("span", {
              class: matchedSet.has(normKey(sup)) ? "gr-sup-chip gr-sup-matched" : "gr-sup-chip",
            }, artTile(row.supportArtKeys[idx] ?? null, "bolt", "gr-sup-ico"), sup)),
            ...row.missingGuideSupports.map((sup) => h("span", { class: "gr-sup-chip gr-sup-missing" }, `+ ${sup}`)),
          ];

          const dpsCell = row.hasPob
            ? (!row.enabled
                ? h("div", { class: "gr-skill-dps-cell" },
                    h("span", { class: "gr-dps-utility" }, "Disabled"))
                : !row.calculated
                  ? h("div", { class: "gr-skill-dps-cell" },
                      h("span", { class: "gr-dps-utility" }, "Calculation unavailable"))
                  : row.combinedDps > 0
                    ? h("div", { class: "gr-skill-dps-cell" },
                        h("div", { class: "gr-dps-top" },
                          h("span", { class: "gr-dps-val" }, `${compact(row.combinedDps)} DPS`),
                          h("span", { class: "gr-dps-share" }, `${row.dpsSharePct.toFixed(1)}%`)),
                        h("div", { class: "gr-dps-bar", style: { "--share": `${Math.min(100, Math.max(2, row.dpsSharePct)).toFixed(1)}%` } }, h("i")),
                        h("span", { class: "gr-dps-stats" }, [
                          `Hit ${compact(row.hitDps)}`,
                          `DoT ${compact(row.dotDps)}`,
                          `Avg ${compact(row.averageDamage)}`,
                          row.speed > 0 ? `${row.speed.toFixed(2)}/s` : null,
                          `Crit ${row.critChance.toFixed(0)}%`,
                          `Mana ${Math.round(row.manaCost)}`,
                        ].filter(Boolean).join(" · ")))
                    : h("div", { class: "gr-skill-dps-cell" },
                        h("span", { class: "gr-dps-utility" }, `Utility / Buff · Mana ${Math.round(row.manaCost)}`)))
            : h("div", { class: "gr-skill-dps-cell" },
                h("span", { class: "gr-dps-utility" }, metaParts || "Equipped"));

          const main = h("div", { class: "gr-skill-main" },
            h("div", { class: "gr-skill-head" },
              artTile(row.artKey, "bolt", "gr-gem-ico"),
              h("b", null, row.name),
              metaParts ? h("span", { class: "gr-skill-meta" }, metaParts) : null,
              wsBadge,
              fullBadge,
              guideBadge),
            supportChips.length ? h("div", { class: "gr-supports" }, ...supportChips) : h("span", { class: "gr-item-sub" }, "No linked supports"));

          if (interactive && row.hasPob && finite(row.pobIndex) && row.pobIndex > 0) {
            return h("button", {
              type: "button",
              class: "gr-skill",
              dataset: { active: String(row.active) },
              onclick: () => runPobCalc({ skillGroup: row.pobIndex }),
            }, main, dpsCell);
          }
          return h("article", { class: "gr-skill", dataset: { active: String(row.active) } }, main, dpsCell);
        })
      : [h("p", { class: "pw-empty" }, "No active skill groups found in character snapshot.")]));
  };
  if (interactive) renderIf(`${sigPrefix}-skills`, JSON.stringify([merged, compareToGuide]), drawSkills);
  else drawSkills();

  if (missingEl) {
    const currentLevel = finite(level) ? level : null;
    const missingSteps = (activeBuild?.steps ?? []).filter((step) =>
      step.kind === "skill"
      && (currentLevel == null || step.level <= currentLevel)
      && !matchedNames.has(normKey(step.title)));
    missingEl.hidden = missingSteps.length === 0 || !compareToGuide;
    if (!missingEl.hidden) {
      renderIf(`${sigPrefix}-skills-missing`, JSON.stringify(missingSteps.map((s) => [s.id, s.title, s.level])), () => {
        missingEl.replaceChildren(
          h("h4", null, `Missing from guide (${missingSteps.length})`),
          h("div", { class: "gr-missing-list" }, ...missingSteps.map((step) => h("div", { class: "gr-missing-card" },
            artTile(step.artKey, "bolt", "gr-gem-ico"),
            h("div", null,
              h("b", null, step.title),
              h("span", null, `Lv ${step.level}${(step.supports ?? []).length ? ` · ${step.supports.map((s) => s.name).join(", ")}` : ""}`))))));
      });
    }
  }
}

function renderSnapshotOffer() {
  const host = $("gr-offer");
  if (!host) return;
  const offer = snap?.run?.snapshotOffer ?? null;
  const charKey = snap?.activeCharacter ?? "";
  const visible = Boolean(offer && !isOfferDismissed(charKey, offer));
  host.hidden = !visible;
  if (!visible) return;
  const fileName = offer.path ? offer.path.split(/[\\/]/).pop() : "PoB2 file";
  const sig = JSON.stringify([charKey, offer.path, offer.savedTsMs, offer.level]);
  renderIf("gear-offer", sig, () => {
    const acceptBtn = h("button", {
      class: "sd-btn sd-btn-primary sd-btn-sm",
      type: "button",
      id: "gr-offer-accept",
      onclick: async () => {
        acceptBtn.disabled = true;
        try {
          const next = await tauriInvoke("accept_snapshot_offer", {});
          clearDismissedOffer(charKey);
          applySnapshot(next);
          toast(`Loaded ${fileName}`, { tone: "success" });
        } catch (err) {
          toast(errorText(err), { tone: "danger" });
        } finally {
          acceptBtn.disabled = false;
        }
      },
    }, "Accept");
    const dismissBtn = h("button", {
      class: "sd-btn sd-btn-ghost sd-btn-sm",
      type: "button",
      id: "gr-offer-dismiss",
      onclick: () => {
        dismissOffer(charKey, offer);
        renderSnapshotOffer();
      },
    }, "Dismiss");
    host.replaceChildren(
      h("div", { class: "gr-offer-meta" },
        h("b", null, `Newer PoB2 file · Level ${offer.level}`),
        h("span", null, `${fileName} · Saved ${fmtOfferTime(offer.savedTsMs)}`)),
      h("div", { class: "sd-actions" }, acceptBtn, dismissBtn),
    );
  });
}

function renderGear() {
  renderPob();
  renderSnapshotOffer();
  const url = snap.linkedPoeninjaUrl ?? "";
  const linked = snap.linkedCharacter ?? null;
  const calc = pobStatus?.calc ?? null;
  const gearKey = JSON.stringify([url, linked?.fetchedTsMs ?? 0]);
  if (gearKey !== lastGearKey) {
    lastGearKey = gearKey;
    gearFormOpen = false;
    pageFormOpen = false;
  }
  syncInput("gr-url", url);
  const badge = $("gr-badge");
  const changeBtn = $("gr-change-btn");
  const refreshBtn = $("gr-refresh-btn");
  const unlinkBtn = $("gr-unlink-btn");
  const linkForm = $("gr-link-form");
  const summary = $("gr-summary");
  const wsSwitch = $("eq-ws-switch");

  changeBtn.hidden = !linked;
  refreshBtn.hidden = !url;
  unlinkBtn.hidden = !linked;
  linkForm.hidden = Boolean(linked && !gearFormOpen);
  setText(changeBtn, gearFormOpen ? "Hide" : "Change");
  changeBtn.setAttribute("aria-expanded", String(gearFormOpen));

  const items = linked?.equippedItems ?? [];
  const hasSet3 = (calc?.weaponSetCount ?? 0) >= 3 || items.some((item) => weaponSetOfSlot(item.slot) === 3);
  if (eqWs === 3 && !hasSet3) eqWs = 1;
  wsSwitch.hidden = !linked && !calc;
  $("eq-ws-3").hidden = !hasSet3;
  for (const btn of wsSwitch.querySelectorAll("button[data-ws]")) {
    btn.setAttribute("aria-pressed", String(Number(btn.dataset.ws) === eqWs));
    btn.disabled = pobBusy;
  }

  if (!linked) {
    hideEqTooltip(true, $("gr-items"));
    setText(badge, "Not loaded");
    setData(badge, "tone", "neutral");
    summary.hidden = true;
    setText($("gr-items-meta"), "Load a character to inspect equipment");
    renderIf("gear-items", "none", () => {
      $("gr-items").replaceChildren(h("p", { class: "pw-empty" }, "Paste a PoB2 share code, pobb.in link, or poe.ninja character URL above to load your equipped gear, skills, and passive tree."));
    });
    renderSkillsDps(null, calc, snap.activeBuild ?? null, snap.run?.level ?? null);
    return;
  }

  const hasName = Boolean(linked.characterName);
  setText(badge, hasName ? `Loaded · ${linked.characterName}` : "Loaded · PoB2");
  setData(badge, "tone", "success");

  const savedAt = fmtDateTime(linked.fetchedTsMs);
  const isLocalXml = linked.source === "local_xml";
  const page = snap.characterPage ?? null;
  const savedPage = linked.pageUrl || "";
  const fromLink = Boolean(linked.url);
  const editingPage = pageFormOpen && !fromLink;
  summary.hidden = false;
  if (!summary.querySelector(":scope > .gr-char-meta")) {
    summary.replaceChildren(h("div", { class: "gr-char-meta" }), h("div", { class: "sd-actions" }));
    sigs.delete("gear-summary");
    sigs.delete("gear-summary-actions");
  }
  const [meta, actions] = summary.children;
  renderIf("gear-summary", JSON.stringify([linked.url, linked.source, linked.characterName, linked.level, linked.className, linked.ascendancy, linked.account, linked.league, linked.fetchedTsMs, snap.allocatedPassiveGraphIds.length, linked.equippedItems.length, linked.equippedSkills.length]), () => {
    const heading = hasName
      ? `${linked.characterName} — Level ${linked.level} ${linked.ascendancy || linked.className}`.trim()
      : `Level ${linked.level} ${linked.ascendancy || linked.className || "Character"}`.trim();
    const sourceText = isLocalXml
      ? `PoB2 file, saved ${savedAt}`
      : `${linked.url ? "synced" : "loaded"} ${savedAt}`;
    const summaryParts = [
      linked.account,
      linked.league,
      !linked.url && !isLocalXml ? "PoB2 paste" : null,
      `${snap.allocatedPassiveGraphIds.length} passive${snap.allocatedPassiveGraphIds.length === 1 ? "" : "s"}`,
      `${linked.equippedItems.length} gear slot${linked.equippedItems.length === 1 ? "" : "s"}`,
      `${linked.equippedSkills.length} skill${linked.equippedSkills.length === 1 ? "" : "s"}`,
      sourceText,
    ].filter(Boolean);
    meta.replaceChildren(h("b", null, heading), h("span", null, summaryParts.join(" · ")));
  });
  renderIf("gear-summary-actions", JSON.stringify([page, savedPage, fromLink, editingPage]), () => {
    actions.replaceChildren(
      pageButton(page, { id: "gr-page-open", command: "open_character_page", onError: (msg) => toast(msg, { tone: "danger" }) }) ?? "",
      fromLink ? "" : h("button", {
        class: "sd-btn sd-btn-ghost sd-btn-sm",
        type: "button",
        id: "gr-page-edit",
        "aria-expanded": String(editingPage),
        "aria-controls": "gr-page-form",
        onclick: () => togglePageForm(!pageFormOpen),
      }, savedPage ? "Change page link" : "Add page link"),
      h("a", { class: "sd-btn sd-btn-sm", href: "#tree" }, "View passives on Tree"),
    );
  });
  const form = $("gr-page-form");
  if (editingPage && !form) summary.append(pageLinkForm(savedPage, Boolean(savedPage)));
  else if (!editingPage && form) form.remove();

  setText($("gr-items-meta"), `${items.length} equipped ${items.length === 1 ? "slot" : "slots"}`);
  const activeBuild = snap.activeBuild ?? null;
  const charLevel = finite(linked.level) ? linked.level : (finite(snap.run?.level) ? snap.run.level : null);
  const itemsSig = JSON.stringify([eqWs, hasSet3, items, activeBuild?.id ?? null, charLevel]);
  renderIf("gear-items", itemsSig, () => {
    hideEqTooltip(true, $("gr-items"));
    renderPaperDoll($("gr-items"), items, {
      activeBuild,
      charLevel,
      ws: eqWs,
      allowGuide: true,
      onSwitchWs: switchEquipmentWeaponSet,
    });
  });

  renderSkillsDps(linked, calc, activeBuild, charLevel);
}

function togglePageForm(open) {
  pageFormOpen = open;
  if (snap) renderGear();
  (open ? $("gr-page-url") : $("gr-page-edit"))?.focus();
}

function pageLinkForm(value, saved) {
  const input = h("input", { class: "sd-input", id: "gr-page-url", type: "text", inputmode: "url", spellcheck: "false", autocomplete: "off", placeholder: "https://", value });
  const error = h("p", { class: "gr-page-error", id: "gr-page-error", role: "alert", hidden: true });
  const save = async (url) => {
    try {
      const next = await tauriInvoke("set_page_link", { url });
      pageFormOpen = false;
      applySnapshot(next);
      ($("gr-page-open") ?? $("gr-page-edit"))?.focus();
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
      input.focus();
    }
  };
  return h("form", {
    class: "gr-page-form",
    id: "gr-page-form",
    novalidate: true,
    onsubmit: (event) => {
      event.preventDefault();
      const url = input.value.trim();
      if (url) save(url);
      else {
        error.textContent = "Paste the page's link.";
        error.hidden = false;
        input.focus();
      }
    },
    onkeydown: (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        togglePageForm(false);
      }
    },
  },
  h("label", { class: "sd-field-label", for: "gr-page-url" }, "Page link"),
  h("div", { class: "gr-page-row" },
    input,
    h("button", { class: "sd-btn sd-btn-primary sd-btn-sm", type: "submit", id: "gr-page-save" }, "Save"),
    saved ? h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", id: "gr-page-remove", onclick: () => save(null) }, "Remove") : null,
    h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", id: "gr-page-cancel", onclick: () => togglePageForm(false) }, "Cancel")),
  error);
}

function renderPaperDoll(container, items, { activeBuild = null, charLevel = null, ws = 1, allowGuide = true, onSwitchWs = switchEquipmentWeaponSet } = {}) {
  const byKey = new Map();
  const jewels = [];
  const altWeapons = [];
  const extraItems = [];
  const weapon1ByWs = new Map();
  const weapon2ByWs = new Map();
  const dollKeys = new Set(["helmet", "amulet", "ring1", "bodyarmour", "ring2", "ring3", "gloves", "belt", "boots", "flask1", "flask2", "charm1", "charm2", "charm3"]);

  for (const item of items ?? []) {
    const key = baseSlotKey(item.slot);
    if (/^jewel/i.test(item.slot)) {
      jewels.push(item);
      continue;
    }
    const slotWs = weaponSetOfSlot(item.slot);
    if (slotWs != null && (key === "weapon1" || key === "weapon2")) {
      const map = key === "weapon1" ? weapon1ByWs : weapon2ByWs;
      if (!map.has(slotWs)) {
        map.set(slotWs, item);
        if (slotWs !== ws) altWeapons.push({ item, ws: slotWs });
        continue;
      }
    }
    if (dollKeys.has(key) && !byKey.has(key)) {
      byKey.set(key, item);
      continue;
    }
    extraItems.push(item);
  }

  const w1Item = weapon1ByWs.get(ws) ?? null;
  const w2Item = weapon2ByWs.get(ws) ?? null;
  const ring3Item = byKey.get("ring3") ?? null;
  const guide = (slotName) => (allowGuide ? guideStepForSlot(slotName, activeBuild, charLevel) : null);
  const ring3Guide = ring3Item ? null : guide("Ring 3");
  const showRing3 = Boolean(ring3Item || ring3Guide);

  const w1Label = ws === 1 ? "Weapon 1" : `Weapon 1 (Set ${ws})`;
  const w2Label = ws === 1 ? "Weapon 2" : `Weapon 2 (Set ${ws})`;

  const dollNodes = [
    eqSlotButton({ slot: w1Label, shortLabel: ws === 1 ? "Weapon 1" : `W1 (Set ${ws})`, posClass: "eq-pos-weapon1", item: w1Item, guideStep: w1Item ? null : guide(w1Label), onSwitchWs }),
    eqSlotButton({ slot: "Helmet", posClass: "eq-pos-helmet", item: byKey.get("helmet") ?? null, guideStep: byKey.has("helmet") ? null : guide("Helmet"), onSwitchWs }),
    eqSlotButton({ slot: w2Label, shortLabel: ws === 1 ? "Weapon 2" : `W2 (Set ${ws})`, posClass: "eq-pos-weapon2", item: w2Item, guideStep: w2Item ? null : guide(w2Label), onSwitchWs }),
    eqSlotButton({ slot: "Amulet", shortLabel: "Amulet", posClass: "eq-pos-amulet", size: "1x1", item: byKey.get("amulet") ?? null, guideStep: byKey.has("amulet") ? null : guide("Amulet"), onSwitchWs }),
    eqSlotButton({ slot: "Ring 1", shortLabel: "Ring 1", posClass: "eq-pos-ring1", size: "1x1", item: byKey.get("ring1") ?? null, guideStep: byKey.has("ring1") ? null : guide("Ring 1"), onSwitchWs }),
    eqSlotButton({ slot: "Body Armour", posClass: "eq-pos-body", item: byKey.get("bodyarmour") ?? null, guideStep: byKey.has("bodyarmour") ? null : guide("Body Armour"), onSwitchWs }),
    eqSlotButton({ slot: "Ring 2", shortLabel: "Ring 2", posClass: "eq-pos-ring2", size: "1x1", item: byKey.get("ring2") ?? null, guideStep: byKey.has("ring2") ? null : guide("Ring 2"), onSwitchWs }),
    showRing3 ? eqSlotButton({ slot: "Ring 3", shortLabel: "Ring 3", posClass: "eq-pos-ring3", size: "1x1", item: ring3Item, guideStep: ring3Guide, onSwitchWs }) : null,
    eqSlotButton({ slot: "Gloves", posClass: "eq-pos-gloves", item: byKey.get("gloves") ?? null, guideStep: byKey.has("gloves") ? null : guide("Gloves"), onSwitchWs }),
    eqSlotButton({ slot: "Belt", posClass: "eq-pos-belt", item: byKey.get("belt") ?? null, guideStep: byKey.has("belt") ? null : guide("Belt"), onSwitchWs }),
    eqSlotButton({ slot: "Boots", posClass: "eq-pos-boots", item: byKey.get("boots") ?? null, guideStep: byKey.has("boots") ? null : guide("Boots"), onSwitchWs }),
  ].filter(Boolean);

  const flasksNodes = [
    eqSlotButton({ slot: "Flask 1", shortLabel: "Life", posClass: "", size: "1x1", item: byKey.get("flask1") ?? null, guideStep: byKey.has("flask1") ? null : guide("Flask 1"), onSwitchWs }),
    eqSlotButton({ slot: "Charm 1", shortLabel: "Charm 1", posClass: "", size: "1x1", item: byKey.get("charm1") ?? null, guideStep: byKey.has("charm1") ? null : guide("Charm 1"), onSwitchWs }),
    eqSlotButton({ slot: "Charm 2", shortLabel: "Charm 2", posClass: "", size: "1x1", item: byKey.get("charm2") ?? null, guideStep: byKey.has("charm2") ? null : guide("Charm 2"), onSwitchWs }),
    eqSlotButton({ slot: "Charm 3", shortLabel: "Charm 3", posClass: "", size: "1x1", item: byKey.get("charm3") ?? null, guideStep: byKey.has("charm3") ? null : guide("Charm 3"), onSwitchWs }),
    eqSlotButton({ slot: "Flask 2", shortLabel: "Mana", posClass: "", size: "1x1", item: byKey.get("flask2") ?? null, guideStep: byKey.has("flask2") ? null : guide("Flask 2"), onSwitchWs }),
  ];

  const sections = [
    h("div", { class: "eq-doll", role: "group", "aria-label": "Equipped gear layout" }, ...dollNodes),
    h("div", { class: "eq-flasks", role: "group", "aria-label": "Flasks and charms" }, ...flasksNodes),
  ];

  if (jewels.length) {
    sections.push(h("div", { class: "eq-strip" },
      h("h4", { class: "eq-strip-label" }, `Socketed jewels (${jewels.length})`),
      h("div", { class: "eq-jewels" }, ...jewels.map((item) => eqSlotButton({ slot: item.slot, posClass: "", size: "1x1", item, onSwitchWs })))));
  }

  if (altWeapons.length) {
    sections.push(h("div", { class: "eq-strip" },
      h("h4", { class: "eq-strip-label" }, "Alternate weapon sets"),
      h("div", { class: "eq-alt-ws" }, ...altWeapons.map(({ item, ws: altWs }) => eqSlotButton({ slot: item.slot, posClass: "", item, altWs, onSwitchWs })))));
  }

  if (extraItems.length) {
    sections.push(h("div", { class: "eq-strip" },
      h("h4", { class: "eq-strip-label" }, `Additional equipment (${extraItems.length})`),
      h("div", { class: "eq-extra" }, ...extraItems.map((item) => eqSlotButton({ slot: item.slot, posClass: "", size: "1x1", item, onSwitchWs })))));
  }

  container.replaceChildren(...sections);
}

function renderFilter() {
  const report = snap.lootFilter;
  if (!report) return;
  const active = report.activeFilter ?? null;
  const fitBadge = $("fl-fit-badge");
  const fitLabel = {
    aligned: "Aligned",
    "too-strict": "Too strict",
    "too-loose": "Too loose",
    unknown: "Custom",
  }[report.strictnessFit] ?? "No active filter";
  const fitTone = report.strictnessFit === "aligned"
    ? (report.hiddenCount > 0 ? "pending" : "success")
    : report.strictnessFit === "too-strict"
      ? "danger"
      : report.strictnessFit === "too-loose"
        ? "pending"
        : "neutral";
  setText(fitBadge, fitLabel);
  setData(fitBadge, "tone", fitTone);

  renderIf("fl-summary", JSON.stringify([active, report.currentLevel, report.areaLevel, report.recommendedStrictness]), () => {
    const cards = [
      ["Loaded", active ? `${active.displayName}${active.isOnline ? " (Online)" : " (Local)"}` : "None detected"],
      ["Strictness", active ? active.strictnessLabel : "-"],
      [`Recommended (Lv ${report.currentLevel})`, report.recommendedStrictness],
      ["Rules", active ? `${num(active.ruleCount)} (${num(active.showCount)} Show / ${num(active.hideCount)} Hide)` : "0"],
    ];
    $("fl-summary").replaceChildren(...cards.map(([label, val]) => h("div", { class: "fl-stat" }, h("span", { class: "sd-stat-label" }, label), h("b", null, val))));
  });
  setText($("fl-advice"), report.advice || "");

  const checks = report.baseChecks ?? [];
  const hiddenBadge = $("fl-hidden-badge");
  setText(hiddenBadge, report.hiddenCount > 0 ? `${report.hiddenCount} hidden` : checks.length ? "All shown" : "No build bases");
  setData(hiddenBadge, "tone", report.hiddenCount > 0 ? "danger" : checks.length ? "success" : "neutral");
  setText($("fl-bases-meta"), checks.length ? `Tested at area Lv ${report.areaLevel} against active filter` : "Select a build with item steps to test bases");

  renderIf("fl-bases", JSON.stringify(checks), () => {
    $("fl-bases").replaceChildren(...(checks.length
      ? checks.map((entry) => {
          const tone = entry.outcome === "highlighted" ? "success" : entry.outcome === "hidden" ? "danger" : "neutral";
          const label = entry.outcome === "highlighted" ? "Highlighted" : entry.outcome === "hidden" ? "Hidden" : "Shown";
          return h(
            "div",
            { class: "fl-base-row" },
            h("b", null, entry.slot),
            h("div", null, h("b", null, entry.base), " ", h("span", null, `(${entry.itemClass} · Lv ${entry.level})`)),
            h("span", { class: "jx-mono" }, entry.ruleLine ? `line ${entry.ruleLine}` : "default"),
            h("span", { class: "sd-badge", dataset: { tone } }, label),
          );
        })
      : [h("p", { class: "pw-empty" }, "No upcoming build item bases found near your current level.")]));
  });

  setText($("fl-code"), report.levelSyncBlock || "");
  $("fl-write").disabled = !snap.settings?.docsDir;

  const installed = report.installed ?? [];
  setText($("fl-installed-meta"), `${installed.length} ${installed.length === 1 ? "filter" : "filters"} found`);
  renderIf("fl-installed", JSON.stringify(installed), () => {
    $("fl-installed").replaceChildren(...(installed.length
      ? installed.map((item) => h(
          "li",
          { class: "fl-item", dataset: { active: String(item.isActive) } },
          h("div", { class: "fl-item-main" },
            h("b", null, item.displayName),
            h("span", null, [item.fileName, item.author, item.version ? `v${item.version}` : null, `${num(item.ruleCount)} rules`].filter(Boolean).join(" · "))),
          h("div", { class: "fl-item-badges" },
            h("span", { class: "sd-badge", dataset: { tone: item.isOnline ? "accent" : "neutral" } }, item.isOnline ? "Online" : "Local"),
            h("span", { class: "sd-badge", dataset: { tone: "neutral" } }, item.strictnessLabel),
            item.isActive ? h("span", { class: "sd-badge", dataset: { tone: "success" } }, "Active") : null),
        ))
      : [h("li", { class: "pw-empty" }, "No .filter or OnlineFilters files found in your Path of Exile 2 Documents folder.")]));
  });
}

function characterStatus() {
  const { ownerReason, characterConfidence, gameClosed } = snap.run;
  const reason = {
    knownEvent: "Identified in the log",
    corroborated: "Seen in two areas",
    safeWhois: "Seen in town or a hideout",
    previous: "Last matching character",
    pick: "Chosen by you",
    viewing: "Viewing saved progress",
    newCharacter: "Waiting for another area",
    conflict: "Several names in the log",
  }[ownerReason];
  const name = snap.activeCharacter ? `${snap.activeCharacter} (${characterConfidence})` : "Waiting for character";
  return [name, reason, gameClosed && "Game closed"].filter(Boolean).join(" · ");
}

function renderCharacters() {
  const hidden = new Set(snap.progress.hiddenCharacters.map(name => name.toLowerCase()));
  const roster = new Map(snap.characters.map(c => [c.name.toLowerCase(), c]));
  const chars = snap.characterCandidates.map(name => {
    const key = name.toLowerCase();
    const entry = roster.get(key);
    roster.delete(key);
    return entry ?? { name, active: name === snap.activeCharacter, candidate: true, restore: hidden.has(key) };
  });
  chars.push(...roster.values());
  const loaded = Boolean(snap.characterLoaded);
  const waitingInOverview = !loaded;
  const holdStale = !loaded && snap.characters.length > 0;
  const gate = $("jx-char-gate");
  const hero = $("jx-hero");
  const lists = document.querySelector(".jx-lists");
  if (gate) {
    const wasHidden = gate.hidden;
    gate.hidden = !waitingInOverview;
    if (wasHidden && waitingInOverview) $("jx-stage").scrollTop = 0;
  }
  if (hero) hero.hidden = holdStale;
  if (lists) lists.hidden = holdStale;
  if (gate) {
    setText(
      $("jx-char-gate-note"),
      chars.length
        ? "Choose your character below or enter a name."
        : "Enter your character’s name below.",
    );
  }
  const waitBtn = $("char-wait-btn");
  if (waitBtn) {
    const inGameActive = snap.run.detectedInSession && !snap.run.gameClosed;
    waitBtn.disabled = !loaded || inGameActive;
    setText(waitBtn, inGameActive ? "Detected in-game" : "Wait for in-game detection");
  }
  const buildNames = new Map((snap.builds ?? []).map((b) => [b.id, b.name]));
  const charConfidence = snap.run.characterConfidence;
  const charSig = JSON.stringify([chars, loaded, snap.activeCharacter, charConfidence, snap.run.gameClosed]);
  renderIf("characters-ui", charSig, () => {
    const gateList = $("jx-char-gate-list");
    if (gateList) {
      gateList.replaceChildren(...chars.map((entry) => {
        const meta = [
          entry.level ? `Lv ${entry.level}` : null,
          entry.ascendancy || entry.className,
          entry.areaName,
          entry.selectedBuildId ? buildNames.get(entry.selectedBuildId) : null,
        ].filter(Boolean).join(" · ");
        const source = entry.snapshotSource ?? (entry.hasPoeninjaLink ? "poe.ninja" : null);
        return h(
          "li",
          null,
          h("button", {
            class: "jx-char-pick",
            type: "button",
            onclick: async () => {
              const next = await call("select_character", { name: entry.name });
              if (next) {
                treeCtrl.setInspectTarget(null);
                applySnapshot(next);
              }
            },
          },
          h("div", { class: "jx-char-pick-main" }, h("b", null, entry.restore ? `Restore ${entry.name}` : entry.name), meta ? h("span", null, meta) : null),
          entry.restore ? null : h("span", { class: "sd-badge", dataset: { tone: source ? "accent" : "neutral" } }, source ?? "Load")),
        );
      }));
    }

    const empty = $("chars-empty");
    if (empty) empty.hidden = chars.length > 0;
    const list = $("chars-list");
    if (list) {
      list.replaceChildren(...chars.map((entry) => {
        const meta = [
          entry.level ? `Lv ${entry.level}` : null,
          entry.ascendancy || entry.className,
          entry.areaName,
          entry.selectedBuildId ? buildNames.get(entry.selectedBuildId) : null,
        ].filter(Boolean).join(" · ");
        const badges = [];
        const source = entry.snapshotSource ?? (entry.hasPoeninjaLink ? "poe.ninja" : null);
        if (entry.detectedInGame && !snap.run.gameClosed) badges.push(h("span", { class: "sd-badge", dataset: { tone: "success" } }, "In-game"));
        if (source) badges.push(h("span", { class: "sd-badge", dataset: { tone: "accent" } }, source));
        return h(
          "li",
          { class: "pw-build", dataset: { active: String(entry.active) } },
          h("div", { class: "pw-build-main" }, h("b", null, entry.name), h("span", null, meta || "No recent activity")),
          h("div", { class: "fl-item-badges" }, ...badges),
          h("div", { class: "pw-build-actions" },
            h("button", {
              class: "sd-btn sd-btn-sm",
              type: "button",
              disabled: entry.active && charConfidence === "confirmed",
              onclick: async () => {
                const next = await call("select_character", { name: entry.name });
                if (next) {
                  treeCtrl.setInspectTarget(null);
                  applySnapshot(next);
                  closeDialog("characters");
                }
              },
            }, entry.restore ? `Restore ${entry.name}` : !entry.active ? "Load" : charConfidence === "confirmed" ? "Active" : snap.run.gameClosed ? "View" : "Confirm"),
            entry.candidate ? null : h("button", {
              class: "sd-btn sd-btn-ghost sd-btn-sm",
              type: "button",
              onclick: async () => {
                const next = await call("remove_character", { name: entry.name });
                if (next) {
                  treeCtrl.setInspectTarget(null);
                  applySnapshot(next);
                  toast(`Removed ${entry.name}`);
                }
              },
            }, "Remove")),
        );
      }));
    }
  });
}

function onState(next) {
  if (isOlderState(snap, next)) return;
  const changed = snap?.activeCharacter !== next.activeCharacter || !snap;
  snap = next;
  const run = next.run;
  const endgame = Boolean(next.activeCharacter && (run.mapRuns?.length || run.mapsCompleted || run.areaPart === "Maps" || (!run.areaPart && Math.max(run.level ?? 0, next.linkedCharacter?.level ?? 0) >= 65)));
  if (changed || endgame !== (startPage === "advisor")) {
    startPage = endgame ? "advisor" : "journey";
    const tab = document.querySelector('[data-nav="advisor"]');
    const first = document.querySelector('[data-nav="journey"]');
    if (endgame) first.before(tab);
    else first.after(tab);
    if (changed && !location.hash) route();
    if (!changed && endgame && document.body.dataset.view !== "advisor") {
      toast(h("span", null, "Maps reached. ", h("a", { href: "#advisor" }, "See upgrades in Advisor")));
    }
  }
  advisor.update(next);
  applyOverlayCfg(next.overlay);
  updater = next.updater ?? updater;
  if (!game) {
    loadGame();
    renderChrome();
    renderStats();
    renderCharacters();
    renderGear();
    renderFilter();
    treeCtrl.update(next);
    renderSettings();
    renderBuilds();
    renderVetting();
    renderUpdater();
    return;
  }
  const key = `${game.patch}|${next.activeBuild?.id}|${(next.activeBuild?.steps ?? []).map((step) => step.id).join()}`;
  if (key !== builtKey) {
    builtKey = key;
    buildRuler();
    pendingCenter = true;
  }
  renderChrome();
  renderCharacters();
  renderJourneyPobBar();
  gemJourney.update(next, game, pobStatus?.calc ?? null);
  renderStage();
  updateRuler();
  const focus = focusTarget(next.run);
  const focusKey = focus.level == null ? null : `${finite(next.run.level) ? "L" : "A"}:${focus.level}`;
  if (focusKey && focusKey !== lastFocus) {
    if (lastFocus !== null && !pendingCenter) {
      if (tape.clientWidth) scrollToLevel(focus.level, true);
      else pendingCenter = true;
    }
    lastFocus = focusKey;
  }
  flushCenter();
  syncView();
  refreshDetail();
  treeCtrl.update(next);
  renderStats();
  renderGear();
  groupCtrl.update(next, pobStatus?.calc ?? null);
  renderFilter();
  renderOverlay();
  renderVetting();
  renderSettings();
  renderUpdater();
  renderBuilds();
  syncGrade(next.lastGradedItem);
  if (eqTooltipAnchor && !eqTooltipAnchor.isConnected) hideEqTooltip(true);
}

async function loadGame() {
  if (gamePending) return;
  gamePending = true;
  const data = await call("get_game_data");
  gamePending = false;
  if (!data) return;
  game = indexGame(data);
  if (snap) onState(snap);
}

function route() {
  hideEqTooltip(true);
  const [rawView, rawSub] = location.hash.slice(1).split("/");
  const view = VIEWS.includes(rawView) ? rawView : startPage;
  if (view !== "overlay" && stageDrag?.cancel()) renderOverlay();
  document.body.dataset.view = view;
  journey.hidden = view !== "journey";
  treePage.hidden = view !== "tree";
  $("advisor").hidden = view !== "advisor";
  $("content").hidden = view === "journey" || view === "tree" || view === "advisor";
  if (view === "advisor" && snap) advisor.update(snap, true);
  for (const page of document.querySelectorAll(".pw-page")) page.hidden = page.dataset.page !== view;
  for (const link of document.querySelectorAll("[data-nav]")) {
    if (link.dataset.nav === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const subs = SUBVIEWS[view];
  if (subs) {
    const sub = subs.includes(rawSub) ? rawSub : subs[0];
    const page = $(view);
    page.dataset.sub = sub;
    for (const link of page.querySelectorAll(`[data-subnav="${view}"] [data-sub]`)) {
      if (link.dataset.sub === sub) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    for (const panel of page.querySelectorAll("[data-subpanel]")) {
      panel.hidden = panel.dataset.subpanel !== sub;
    }
  }
  if (view === "journey") requestAnimationFrame(() => {
    flushCenter();
    syncView();
  });
  if (view !== "tree") treeCtrl.setInspectTarget(null);
  if (view === "tree") treeCtrl.activate();
  if (view === "gear") refreshPobStatus();
  if (view === "group") groupCtrl.activate();
  if (view === "settings" && snap?.settings?.upload?.enabled) loadWebsiteCharacters();
  ensureActiveTabVisible();
}

function bindJourney() {
  $("tick-all").addEventListener("click", async () => applySnapshot(await call("tick_all_due")));
  const setLevel = async (level) => applySnapshot(await call("set_manual_level", { level }));
  $("jx-lvl-sync").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("lvl-input");
    const parsed = Number.parseInt(input.value.trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      input.focus();
      return;
    }
    input.value = "";
    await setLevel(parsed);
  });
  $("lvl-down").addEventListener("click", () => {
    if (finite(snap?.run?.level)) setLevel(Math.max(1, snap.run.level - 1));
  });
  $("lvl-up").addEventListener("click", () => {
    if (finite(snap?.run?.level)) setLevel(Math.min(100, snap.run.level + 1));
  });
  $("lvl-auto").addEventListener("click", () => setLevel(null));
  $("jx-back").addEventListener("click", () => {
    const target = focusTarget(snap?.run);
    if (target.level != null) scrollToLevel(target.level, true);
  });

  tape.addEventListener("wheel", (event) => {
    if (event.ctrlKey) return;
    event.preventDefault();
    tape.scrollLeft += event.deltaX + event.deltaY;
  }, { passive: false });
  tape.addEventListener("scroll", () => requestAnimationFrame(syncView), { passive: true });

  let pan = null;
  let suppress = false;
  tape.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest("label, input")) return;
    pan = { x: event.clientX, left: tape.scrollLeft, moved: false, id: event.pointerId };
  });
  tape.addEventListener("pointermove", (event) => {
    if (!pan) return;
    const dx = event.clientX - pan.x;
    if (!pan.moved && Math.abs(dx) > 5) {
      pan.moved = true;
      tape.dataset.panning = "";
      tape.setPointerCapture(pan.id);
    }
    if (pan.moved) tape.scrollLeft = pan.left - dx;
  });
  const endPan = () => {
    if (pan?.moved) {
      suppress = true;
      setTimeout(() => (suppress = false), 0);
    }
    delete tape.dataset.panning;
    pan = null;
  };
  tape.addEventListener("pointerup", endPan);
  tape.addEventListener("pointercancel", endPan);
  tape.addEventListener("click", (event) => {
    if (suppress) {
      event.stopPropagation();
      event.preventDefault();
    }
  }, true);

  const map = $("jx-map");
  const jump = (event) => {
    const box = map.getBoundingClientRect();
    scrollToLevel(Math.round(((event.clientX - box.left) / box.width) * 100 + 0.5), false);
  };
  map.addEventListener("pointerdown", (event) => {
    map.setPointerCapture(event.pointerId);
    jump(event);
    const move = (step) => jump(step);
    const stop = () => {
      map.removeEventListener("pointermove", move);
      map.removeEventListener("pointerup", stop);
      map.removeEventListener("pointercancel", stop);
    };
    map.addEventListener("pointermove", move);
    map.addEventListener("pointerup", stop);
    map.addEventListener("pointercancel", stop);
  });
  map.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const { first, width } = viewLevels();
    scrollToLevel(Math.round(first + width / 2) + step * 4, false);
  });
}

function bindChrome() {
  for (const node of document.querySelectorAll("[data-icon-btn]")) node.append(icon(node.dataset.iconBtn));
  $("title-upd").addEventListener("click", () => {
    location.hash = "#settings/updates";
  });
  $("banner-close").addEventListener("click", () => {
    $("banner").hidden = true;
  });
  $("scan-btn").addEventListener("click", async () => {
    const button = $("scan-btn");
    button.disabled = true;
    applySnapshot(await call("ingest_now"));
    button.disabled = false;
  });
  $("jx-bonuses-all").addEventListener("click", () => {
    showAllBonuses = !showAllBonuses;
    if (showAllBonuses) $("jx-bonuses").open = true;
    if (snap) renderBonuses(snap.run);
  });
  $("sb-dock-log").addEventListener("click", () => {
    location.hash = "#vetting/log";
  });
  $("sb-dock-filter").addEventListener("click", () => {
    location.hash = "#journey";
    route();
    gemJourney.showTimeline();
    const prep = $("jx-prep");
    if (prep) {
      prep.open = true;
      prep.scrollIntoView({ block: "nearest" });
    }
  });
  $("sb-dock-overlay").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    try {
      const visible = !Boolean(overlayState()?.visible);
      const cfg = await call("set_overlay_visible", { visible });
      applyOverlayCfg(cfg, { allowEqual: true });
      renderOverlay();
    } finally {
      button.disabled = false;
    }
  });
  for (const wrap of document.querySelectorAll(".jx-pop-wrap")) {
    wrap.addEventListener("keydown", (event) => {
      if (event.key === "Escape") wrap.dataset.dismissed = "true";
    });
    const clear = () => delete wrap.dataset.dismissed;
    wrap.addEventListener("mouseleave", clear);
    wrap.addEventListener("pointerenter", clear);
    wrap.addEventListener("focusin", (event) => {
      if (!wrap.contains(event.relatedTarget)) clear();
    });
    wrap.addEventListener("focusout", (event) => {
      if (!wrap.contains(event.relatedTarget)) clear();
    });
  }
  window.addEventListener("hashchange", route);
  window.addEventListener("resize", () => requestAnimationFrame(() => {
    syncView();
    const xpriskNode = stageNodes.get("xprisk");
    const xpriskState = overlayState()?.widgets?.xprisk;
    const stage = $("pw-stage");
    const view = overlayScreen() ?? (stage?.clientWidth > 0 && stage?.clientHeight > 0 ? { w: stage.clientWidth, h: stage.clientHeight } : null);
    if (xpriskNode && xpriskState && view) {
      placeWidgetNode(xpriskNode, xpriskState, view);
    }
    updateTabOverflow();
  }));
  const tabStrip = document.querySelector(".jx-tabs");
  if (tabStrip) {
    tabStrip.addEventListener("scroll", updateTabOverflow, { passive: true });
    tabStrip.addEventListener("wheel", (event) => {
      if (tabStrip.scrollWidth <= tabStrip.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        tabStrip.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    }, { passive: false });
  }
}

function bindBuilds() {
  const dialog = $("builds");
  const form = $("import-form");
  const input = $("import-source");
  const button = $("import-btn");
  const fileBtn = $("import-file-btn");
  const fileInput = $("import-file");
  const profilesBox = $("import-profiles");
  const profileSelect = $("import-profile-select");
  const profileBtn = $("import-profile-btn");
  const profileCancel = $("import-profile-cancel");
  const status = $("import-status");
  let pendingSource = null;

  const setStatus = (message, tone = "") => {
    setText(status, message);
    status.hidden = !message;
    if (tone) setData(status, "tone", tone);
    else delete status.dataset.tone;
  };

  const clearProfiles = () => {
    pendingSource = null;
    profilesBox.hidden = true;
    profileSelect.replaceChildren();
  };

  const setBusy = (busy, label = "Import") => {
    button.disabled = busy;
    fileBtn.disabled = busy;
    profileBtn.disabled = busy;
    profileCancel.disabled = busy;
    setText(button, busy ? "Importing..." : label);
  };

  dialog.addEventListener("close", disarmRemove);

  const submitImport = async (source, profileIndex = null) => {
    const trimmed = source.trim();
    if (!trimmed) {
      setStatus("Paste a Maxroll URL, pobb.in link, PoB2 share code, or .build JSON.", "danger");
      return;
    }
    setBusy(true);
    setStatus(profileIndex == null ? "Importing build..." : "Saving profile...");
    try {
      const args = profileIndex == null ? { source: trimmed } : { source: trimmed, profileIndex };
      const result = await tauriInvoke("import_build", args);
      if (result?.status === "chooseProfile") {
        pendingSource = trimmed;
        setText($("import-guide-title"), result.title || "Maxroll Build");
        setText($("import-guide-author"), result.author ? `by ${result.author}` : "");
        profileSelect.replaceChildren(...(result.profiles ?? []).map((profile) => {
          const detail = [
            profile.ascendancy,
            profile.skillSteps ? `${profile.skillSteps} steps` : "",
            profile.passiveCount ? `${profile.passiveCount} passives` : "",
          ].filter(Boolean).join(", ");
          return h("option", { value: String(profile.index) }, detail ? `${profile.name} (${detail})` : profile.name);
        }));
        profilesBox.hidden = false;
        setStatus("Choose which profile to import.");
      } else if (result?.status === "imported") {
        clearProfiles();
        input.value = "";
        setStatus("");
        applySnapshot(result.snapshot);
        closeDialog("builds");
        toast(`Imported ${result.build?.name ?? "build"}`, { tone: "success" });
      }
    } catch (err) {
      setStatus(errorText(err), "danger");
    } finally {
      setBusy(false);
    }
  };

  fileBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setStatus("Build file exceeds 8 MB size limit.", "danger");
      fileInput.value = "";
      return;
    }
    clearProfiles();
    setBusy(true);
    setStatus(`Importing ${file.name}...`);
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const result = await tauriInvoke("import_build_file", { fileName: file.name, bytes });
      input.value = "";
      setStatus("");
      applySnapshot(result.snapshot);
      closeDialog("builds");
      const importedCount = result?.builds?.length ?? 1;
      const chosen = result?.selected?.name ?? "build";
      toast(importedCount > 1 ? `Imported ${importedCount} builds (${chosen})` : `Imported ${chosen}`, { tone: "success" });
    } catch (err) {
      setStatus(errorText(err), "danger");
    } finally {
      fileInput.value = "";
      setBusy(false);
    }
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    clearProfiles();
    submitImport(input.value);
  });
  input.addEventListener("input", () => {
    if (!profilesBox.hidden) clearProfiles();
    if (!status.hidden) setStatus("");
  });
  profileBtn.addEventListener("click", () => {
    if (!pendingSource) return;
    const index = Number(profileSelect.value);
    if (Number.isInteger(index) && index >= 0) submitImport(pendingSource, index);
  });
  profileCancel.addEventListener("click", () => {
    clearProfiles();
    setStatus("");
  });
}

function bindPrep() {
  const setVendorFormOpen = (open) => {
    $("jx-vendor-form").hidden = !open;
    $("jx-vendor-edit").setAttribute("aria-expanded", String(open));
    vendorEditBuildId = open ? (snap?.activeBuild?.id ?? null) : null;
  };
  const setFilterFormOpen = (open) => {
    $("jx-filter-form").hidden = !open;
    $("jx-filter-edit").setAttribute("aria-expanded", String(open));
    filterEditBuildId = open ? (snap?.activeBuild?.id ?? null) : null;
  };

  $("jx-vendor-copy").addEventListener("click", async () => {
    const regex = primaryVendorRegex(snap);
    if (!regex) return;
    const ok = await call("copy_text", { text: regex.pattern });
    if (ok !== undefined) toast("Vendor regex copied", { tone: "success" });
  });
  $("jx-vendor-edit").addEventListener("click", () => {
    const open = $("jx-vendor-form").hidden;
    setVendorFormOpen(open);
    if (open) {
      const regex = primaryVendorRegex(snap);
      $("jx-vendor-input").value = regex?.pattern ?? "";
      $("jx-vendor-input").focus();
    }
  });
  $("jx-vendor-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const buildId = vendorEditBuildId ?? snap?.activeBuild?.id;
    if (!buildId) return;
    const pattern = $("jx-vendor-input").value.trim() || null;
    const next = await call("set_build_vendor_regex", { buildId, pattern });
    if (next) {
      applySnapshot(next);
      setVendorFormOpen(false);
      toast(pattern ? "Vendor regex saved" : "Vendor regex reset", { tone: "success" });
    }
  });
  $("jx-vendor-clear").addEventListener("click", async () => {
    const buildId = vendorEditBuildId ?? snap?.activeBuild?.id;
    if (!buildId) return;
    const next = await call("set_build_vendor_regex", { buildId, pattern: null });
    if (next) {
      applySnapshot(next);
      setVendorFormOpen(false);
      toast("Vendor regex reset", { tone: "success" });
    }
  });

  $("jx-filter-edit").addEventListener("click", () => {
    const open = $("jx-filter-form").hidden;
    setFilterFormOpen(open);
    if (open) {
      const existing = snap?.progress?.customLootFilters?.[filterEditBuildId] ?? "";
      $("jx-filter-input").value = existing;
      $("jx-filter-input").focus();
    }
  });
  $("jx-filter-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const buildId = filterEditBuildId ?? snap?.activeBuild?.id;
    if (!buildId) return;
    const url = $("jx-filter-input").value.trim() || null;
    const next = await call("set_build_loot_filter", { buildId, url });
    if (next) {
      applySnapshot(next);
      setFilterFormOpen(false);
      toast(url ? "Loot filter link saved" : "Loot filter link cleared", { tone: "success" });
    }
  });
  $("jx-filter-clear").addEventListener("click", async () => {
    const buildId = filterEditBuildId ?? snap?.activeBuild?.id;
    if (!buildId) return;
    const next = await call("set_build_loot_filter", { buildId, url: null });
    if (next) {
      applySnapshot(next);
      setFilterFormOpen(false);
      toast("Loot filter link cleared", { tone: "success" });
    }
  });
}

function bindVetting() {
  $("vt-export-btn").addEventListener("click", async () => {
    const path = await call("export_vetting_report");
    if (typeof path === "string") {
      setText($("vt-export-path"), `Saved to ${path}`);
      toast("Vetting report saved", { tone: "success" });
    }
  });
  mountGrader($("vt-grader-slot"));
  mountGrader($("builds-grader-slot"));
}

function bindSettings() {
  for (const id of ["st-game", "st-docs", "st-pob", "st-pob-runtime", "sy-server"]) $(id).addEventListener("input", () => dirtyInputs.add(id));
  const patchSettings = async (patch) => applySnapshot(await call("set_settings", { patch }));
  const uploadSaved = () => ({
    ...snap.settings.upload,
    groups: { ...snap.settings.upload.groups },
  });
  let uploadQueue = Promise.resolve();
  const saveUpload = (edit) => {
    const run = uploadQueue.then(async () => {
      const next = await call("set_settings", { patch: { upload: edit(uploadSaved()) } });
      if (next) applySnapshot(next);
      else renderSettings();
    });
    uploadQueue = run.catch(() => {});
    return run;
  };

  $("st-discover").addEventListener("click", async () => {
    const found = await call("discover_paths");
    if (!found) return;
    const fill = (id, value) => {
      if (value) {
        $(id).value = value;
        dirtyInputs.add(id);
      }
    };
    fill("st-game", found.gameDir);
    fill("st-docs", found.docsDir);
    fill("st-pob", found.pobDir);
    fill("st-pob-runtime", found.pobRuntimeDir);
    toast("Folders detected. Review them, then save.");
  });
  $("st-save").addEventListener("click", async () => {
    const value = (id) => $(id).value.trim() || null;
    const patch = {
      gameDir: value("st-game"),
      docsDir: value("st-docs"),
      pobDir: value("st-pob"),
      pobRuntimeDir: value("st-pob-runtime"),
    };
    for (const id of ["st-game", "st-docs", "st-pob", "st-pob-runtime"]) dirtyInputs.delete(id);
    await patchSettings(patch);
    refreshPobStatus();
    toast("Paths saved", { tone: "success" });
  });
  $("st-watch").addEventListener("change", (event) => patchSettings({ watch: event.target.checked }));
  $("st-auto-build").addEventListener("change", (event) => patchSettings({ autoSelectBuild: event.target.checked }));
  $("st-clip").addEventListener("change", (event) => patchSettings({ clipboardGrade: event.target.checked }));
  $("st-unpin").addEventListener("click", async () => {
    applySnapshot(await call("set_pinned_character", { name: null }));
    toast("Waiting for character selection or in-game detection.");
  });

  let armed = 0;
  $("st-reset").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (!armed) {
      setText(button, "Click again to reset progress");
      armed = setTimeout(() => {
        armed = 0;
        setText(button, "Reset local progress");
      }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    setText(button, "Reset local progress");
    applySnapshot(await call("reset_progress"));
    toast("Local progress reset", { tone: "success" });
  });

  $("sy-enabled").addEventListener("change", (event) => {
    const wanted = event.target.checked;
    const server = $("sy-server").value.trim();
    dirtyInputs.delete("sy-server");
    return saveUpload((upload) => ({ ...upload, server, enabled: wanted }));
  });
  $("sy-server").addEventListener("change", (event) => {
    const server = event.target.value.trim();
    dirtyInputs.delete("sy-server");
    return saveUpload((upload) => ({ ...upload, server }));
  });
  $("sy-groups").append(...GROUPS.map(([key, label]) => h("label", { class: "sd-check" }, h("input", {
    type: "checkbox",
    role: "switch",
    id: key === "gear" ? "set-up-gear" : undefined,
    dataset: { group: key },
    onchange: (event) => {
      const wanted = event.target.checked;
      return saveUpload((upload) => ({ ...upload, groups: { ...upload.groups, [key]: wanted } }));
    },
  }), label)));

  const setUpload = (next) => {
    if (next) {
      uploadView = next;
      renderUpload();
    }
  };
  bindWebsiteDeletion(() => uploadView, () => uploadQueue, (next) => {
    websiteChars = null;
    websiteCharsConfirmSlug = null;
    setUpload(next);
  });
  const runUpload = async (command, onSuccess) => {
    try {
      const next = await tauriInvoke(command, {});
      setUpload(next);
      if (onSuccess) onSuccess(next);
    } catch (err) {
      const latest = await call("upload_status");
      setUpload(latest);
      const message = errorText(err);
      if (message !== (latest?.serverError || latest?.lastError)) toast(message, { tone: "danger" });
    }
  };
  $("sy-check").addEventListener("click", () => runUpload("upload_check", (next) => {
    toast(next?.linked ? "Connected and linked" : "Connected to sync server", { tone: "success" });
  }));
  $("sy-sync").addEventListener("click", () => runUpload("upload_sync_now", () => {
    toast("Synced to wayofexile.com", { tone: "success" });
  }));
  $("sy-link").addEventListener("click", () => runUpload("upload_link_code"));
  $("sy-unlink").addEventListener("click", () => runUpload("upload_unlink", () => {
    toast("Install unlinked", { tone: "success" });
  }));
  $("sy-code-copy").addEventListener("click", async () => {
    const code = uploadView?.linkCode;
    if (!code) return;
    const ok = await call("copy_text", { text: code });
    if (ok !== undefined) toast("Link code copied", { tone: "success" });
  });
  $("sy-chars-refresh")?.addEventListener("click", () => loadWebsiteCharacters());

  const setStatus = (next) => {
    if (next) {
      updater = next;
      renderUpdater();
    }
  };
  $("up-check").addEventListener("click", async () => setStatus(await call("update_check")));
  $("up-track").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-track]");
    if (button) setStatus(await call("update_set_track", { track: button.dataset.track }));
  });
  $("up-install").addEventListener("click", async () => {
    await call("update_install");
  });
}

async function installPob() {
  if (pobInstallBusy) return "Installation is already in progress.";
  pobInstallBusy = true;
  pobError = "";
  renderPob();
  try {
    const next = await tauriInvoke("install_pob_runtime", {});
    if (next) applyPobStatus(next);
    const appSnap = await call("app_state");
    if (appSnap) applySnapshot(appSnap);
    toast("PoB2 calculation engine installed", { tone: "success" });
  } catch (err) {
    pobError = errorText(err);
  } finally {
    pobInstallBusy = false;
    renderPob();
    if (snap) renderSettings();
  }
  return pobError;
}

function bindGear() {
  $("gr-url").addEventListener("input", () => dirtyInputs.add("gr-url"));
  $("gr-url").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("gr-link-form").requestSubmit();
    }
  });
  const setStatus = (msg, tone = "neutral") => {
    const el = $("gr-status");
    setText(el, msg);
    setData(el, "tone", tone);
    el.hidden = !msg;
  };
  $("gr-change-btn").addEventListener("click", () => {
    gearFormOpen = !gearFormOpen;
    if (snap) renderGear();
    if (gearFormOpen) $("gr-url").focus();
  });
  $("gr-link-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = $("gr-url").value.trim();
    if (!url) return;
    $("gr-link-btn").disabled = true;
    setStatus(url.startsWith("http") ? "Loading character snapshot..." : "Decoding PoB2 snapshot...");
    try {
      const next = await tauriInvoke("link_poeninja_character", { url });
      dirtyInputs.delete("gr-url");
      if (!next?.linkedPoeninjaUrl) $("gr-url").value = "";
      gearFormOpen = false;
      applySnapshot(next);
      setStatus("");
      $("gr-change-btn").focus();
      toast(next?.linkedPoeninjaUrl ? "Character snapshot synced" : "PoB2 character loaded", { tone: "success" });
    } catch (err) {
      setStatus(errorText(err), "danger");
    } finally {
      $("gr-link-btn").disabled = false;
    }
  });
  $("gr-refresh-btn").addEventListener("click", async () => {
    $("gr-refresh-btn").disabled = true;
    setStatus("Refreshing character snapshot...");
    try {
      const next = await tauriInvoke("refresh_poeninja_character", {});
      applySnapshot(next);
      setStatus("");
      toast("Character snapshot refreshed", { tone: "success" });
    } catch (err) {
      setStatus(errorText(err), "danger");
    } finally {
      $("gr-refresh-btn").disabled = false;
    }
  });
  $("gr-unlink-btn").addEventListener("click", async () => {
    const typedBefore = $("gr-url").value;
    const next = await call("unlink_poeninja_character");
    if (next) {
      if ($("gr-url").value === typedBefore) dirtyInputs.delete("gr-url");
      gearFormOpen = false;
      pobOptions = { skillGroup: null, weaponSet: null, bossMode: null };
      applySnapshot(next);
      setStatus("");
      refreshPobStatus();
      toast("Character snapshot cleared", { tone: "success" });
    }
  });
  $("gr-pob-skill").addEventListener("change", (event) => {
    const idx = Number.parseInt(event.target.value, 10);
    if (Number.isInteger(idx) && idx > 0) runPobCalc({ skillGroup: idx });
  });
  $("eq-ws-switch").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-ws]");
    if (!btn) return;
    const ws = Number.parseInt(btn.dataset.ws, 10);
    if (Number.isInteger(ws) && ws >= 1 && ws <= 3) switchEquipmentWeaponSet(ws);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && eqTooltip && !eqTooltip.hidden) {
      hideEqTooltip(true);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!eqTooltipPinned || !eqTooltip || eqTooltip.hidden) return;
    if (eqTooltip.contains(event.target) || event.target.closest?.(".eq-slot")) return;
    hideEqTooltip(true);
  });
  const syncEqTooltipPosition = () => {
    if (!eqTooltip || eqTooltip.hidden) return;
    if (!eqTooltipAnchor || !eqTooltipAnchor.isConnected) {
      hideEqTooltip(true);
      return;
    }
    const contentEl = $("content");
    const anchorRect = eqTooltipAnchor.getBoundingClientRect();
    const contentRect = contentEl.getBoundingClientRect();
    if (
      contentEl.hidden
      || anchorRect.bottom < contentRect.top
      || anchorRect.top > contentRect.bottom
      || anchorRect.right < contentRect.left
      || anchorRect.left > contentRect.right
    ) {
      hideEqTooltip(true);
      return;
    }
    place(eqTooltip, eqTooltipAnchor, { side: "right", align: "start" });
  };
  $("content").addEventListener("scroll", syncEqTooltipPosition, { passive: true });
  window.addEventListener("resize", syncEqTooltipPosition, { passive: true });
  $("gr-pob-ws").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-ws]");
    if (!btn) return;
    const ws = Number.parseInt(btn.dataset.ws, 10);
    if (Number.isInteger(ws) && ws >= 1 && ws <= 3) switchEquipmentWeaponSet(ws);
  });
  $("gr-pob-boss").addEventListener("change", (event) => {
    runPobCalc({ bossMode: event.target.value });
  });
  $("gr-pob-recalc").addEventListener("click", () => runPobCalc());
  $("gr-pob-install").addEventListener("click", installPob);
  const beginCompareWait = () => {
    clearTimeout(compareSlowTimer);
    if (pobStatus?.available && pobStatus?.hasSnapshotXml) {
      syncGrade(null, "waiting", "Comparing with PoB2...");
      compareSlowTimer = setTimeout(() => {
        syncGrade(null, "waiting", "PoB2 comparison is taking longer than usual...");
      }, 2000);
    }
  };
  const endCompareWait = () => {
    clearTimeout(compareSlowTimer);
    compareSlowTimer = 0;
  };
  $("gr-compare-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const raw = $("gr-compare-input").value.trim();
    if (!raw) return;
    $("gr-compare-btn").disabled = true;
    lastGradeStatus = null;
    beginCompareWait();
    try {
      const grade = await tauriInvoke("grade_item_text", { raw });
      endCompareWait();
      if (grade) syncGrade(grade);
      else if (lastGradeStatus?.reason !== "superseded") {
        const reason = lastGradeStatus?.reason ?? classifyItemText(raw);
        syncGrade(null, reason, lastGradeStatus?.message ?? null);
      }
    } catch (err) {
      endCompareWait();
      toast(errorText(err), { tone: "danger" });
    } finally {
      endCompareWait();
      $("gr-compare-btn").disabled = false;
    }
  });
  $("gr-compare-clip").addEventListener("click", async () => {
    $("gr-compare-clip").disabled = true;
    lastGradeStatus = null;
    beginCompareWait();
    try {
      const grade = await tauriInvoke("grade_clipboard", {});
      endCompareWait();
      if (grade) syncGrade(grade);
      else if (lastGradeStatus?.reason !== "superseded") {
        const reason = lastGradeStatus?.reason ?? "not-item";
        syncGrade(null, reason, lastGradeStatus?.message ?? null);
      }
    } catch (err) {
      endCompareWait();
      toast(errorText(err), { tone: "danger" });
    } finally {
      endCompareWait();
      $("gr-compare-clip").disabled = false;
    }
  });
}

function bindFilter() {
  $("fl-copy").addEventListener("click", async () => {
    const block = snap?.lootFilter?.levelSyncBlock ?? "";
    if (!block) return;
    const ok = await call("copy_text", { text: block });
    if (ok !== undefined) toast("Level-sync filter rules copied", { tone: "success" });
  });
  $("fl-write").addEventListener("click", async () => {
    const includeActiveBase = $("fl-include-base").checked;
    const res = await call("write_level_loot_filter", { includeActiveBase });
    if (res?.snapshot) {
      applySnapshot(res.snapshot);
      setText($("fl-written-path"), `Wrote ${res.writtenPath}. Select it in Path of Exile 2 Options -> Game -> Item Filter.`);
      toast("Wrote wayofexile-level-sync.filter", { tone: "success" });
    }
  });
  $("fl-rescan").addEventListener("click", async () => {
    const report = await call("inspect_loot_filters");
    if (report) {
      const next = await call("app_state");
      if (next) applySnapshot(next);
      toast("Loot filters re-scanned", { tone: "success" });
    }
  });
}

function bindCharacters() {
  const submitName = async (inputId, closeModal) => {
    const input = $(inputId);
    const name = input.value.trim();
    if (!name) return;
    const next = await call("select_character", { name });
    if (next) {
      treeCtrl.setInspectTarget(null);
      input.value = "";
      applySnapshot(next);
      if (closeModal) closeDialog("characters");
      toast(`Loaded ${name}`, { tone: "success" });
    }
  };
  $("char-add-form").addEventListener("submit", (event) => {
    event.preventDefault();
    submitName("char-add-input", true);
  });
  $("jx-char-gate-add").addEventListener("submit", (event) => {
    event.preventDefault();
    submitName("jx-char-gate-input", false);
  });
  $("char-wait-btn").addEventListener("click", async () => {
    const next = await call("clear_active_character");
    if (next) {
      treeCtrl.setInspectTarget(null);
      applySnapshot(next);
      closeDialog("characters");
      toast("Waiting for character selection or in-game detection");
    }
  });
}

async function boot() {
  init();
  initTitlebar();
  initTelemetry();
  treeCtrl.mount();
  groupCtrl.mount();
  bindChrome();
  bindCharacters();
  bindJourney();
  bindPrep();
  bindGear();
  bindFilter();
  bindSettings();
  buildOverlayView();
  bindBuilds();
  bindVetting();
  route();
  if (!window.__TAURI__?.core?.invoke) showError("The Tauri bridge is missing. Open Way of Exile through the desktop app.");
  await advisor.listen();
  await tauriListen("wayofexile:state", onState);
  await tauriListen("wayofexile:overlay", (cfg) => {
    if (applyOverlayCfg(cfg)) renderOverlay();
  });
  await tauriListen("wayofexile:item-graded", (grade) => {
    syncGrade(grade);
  });
  await tauriListen("wayofexile:grade-status", (payload) => {
    if (payload?.reason === "superseded") {
      lastGradeStatus = payload;
      return;
    }
    lastGradeStatus = payload ?? null;
    if (payload?.reason) {
      syncGrade(null, payload.reason, payload.message ?? null);
    }
  });
  await tauriListen("wayofexile:pob-calc", (next) => {
    if (next) {
      applyPobStatus(next);
      renderJourneyPobBar();
      if (snap && game) gemJourney.update(snap, game, pobStatus?.calc ?? null);
      if (snap) {
        groupCtrl.update(snap, pobStatus?.calc ?? null);
        renderGear();
        renderSettings();
      } else {
        renderPob();
      }
    }
  });
  await tauriListen("wayofexile:updater", (status) => {
    updater = status;
    renderUpdater();
  });
  await tauriListen("wayofexile:upload", (view) => {
    uploadView = view;
    renderUpload();
  });
  const [data, state, syncStatus, pob] = await Promise.all([
    call("get_game_data"),
    call("app_state"),
    call("upload_status"),
    tauriInvoke("pob_status", {}).catch(() => null),
  ]);
  if (data) game = indexGame(data);
  if (syncStatus) uploadView = syncStatus;
  if (pob) applyPobStatus(pob);
  if (state) onState(isOlderState(snap, state) ? snap : state);
  treeCtrl.preload();
}

boot();
