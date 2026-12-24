import { experienceDrag } from "./experience.js";
import { isOlderState, WIDGETS, MOMENT_WIDGETS, h, finite, ignoresClicks, tips, errorText, stepLists, pobImpactSummary, tauriInvoke, tauriListen, indexGame, withWidget, createWidgetNode, fillWidget, placeWidgetNode, attachDrag, applyOverlayStyle } from "./shared.js";
import { loadTreeModel, treeSpriteUrl } from "./tree-loader.js";
import { classIndexFor, ascendancyIdFor, attributeChoices, choiceName, nodeView } from "./tree-model.js";
import { nextPassiveRoute, passiveChain, planLevels } from "./tree-route.js";

const PASSIVE_LAND_MS = 1600;
const PASSIVE_HOLD_MS = 10000;
const BONUS_HOLD_MS = 20000;
const MOMENT_FADE_MS = 600;
const FRESH_MS = PASSIVE_LAND_MS + PASSIVE_HOLD_MS;
const BONUS_REPEAT_MS = 10 * 60 * 1000;
const NODE_ART_PX = 96;
const CHAIN_MAX = { w: 260, h: 200 };
const CHAIN_STEP = 72;
const CHAIN_PAD = 34;

const hud = document.getElementById("hud");
const editBar = document.getElementById("edit-bar");
const ovToast = document.getElementById("ov-toast");
const ovTip = document.getElementById("ov-tip");
const TIP_GAP = 8;

let game = null;
let snap = null;
let cfg = null;
let toastTimer = 0;
let toastKind = null;
const nodes = new Map();
const moments = { passive: null, bonus: null, trial: null };
let levelSeen = null;
let lvlShownNext = null;
let lvlRequest = 0;
let fresh = null;
let freshTimer = 0;
let bonusShownStop = null;
let bonusPending = null;
let areaSeen = null;
const bonusRemindedAt = new Map();
let cursor = null;
let cursorCaptured = false;
let tipTarget = null;
let trialPending = null;
const trialRemindedAt = new Map();

for (const widget of WIDGETS) {
  const node = createWidgetNode(widget.id, widget.label);
  node.hidden = true;
  nodes.set(widget.id, node);
  hud.append(node);
}

const draggingXP = experienceDrag(nodes.get("xprisk"), () => snap.run, render, report);

const drag = attachDrag(hud, {
  canDrag: () => Boolean(cfg?.editMode),
  reference: () => ({ w: window.innerWidth, h: window.innerHeight }),
  snapOn: () => Boolean(cfg?.snapGrid),
  onCancel: render,
  onCommit: (id, x, y, width) => save(withWidget(
    cfg,
    id,
    id === "xprisk"
      ? { x, y, ...(width != null ? { width } : {}), autoFit: false }
      : (width != null ? { x, y, width } : { x, y }),
  )),
});

function report(cmd, err) {
  console.error(`${cmd}: ${errorText(err)}`);
}

const holds = (rect, point) => point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom;

function clickableWidgetAt(point) {
  for (const widget of WIDGETS) {
    const node = nodes.get(widget.id);
    if (node.hidden || ignoresClicks(widget.id, cfg?.widgets?.[widget.id])) continue;
    if (holds(node.getBoundingClientRect(), point)) return node;
  }
  return null;
}

function tipTargetIn(widgetNode, point) {
  return [...widgetNode.querySelectorAll("*")].findLast((node) => tips.has(node) && holds(node.getBoundingClientRect(), point)) ?? null;
}

function setCursorCapture(capture) {
  if (capture === cursorCaptured) return;
  cursorCaptured = capture;
  tauriInvoke("set_overlay_cursor_capture", { capture }).catch((err) => report("set_overlay_cursor_capture", err));
}

function placeTip(target) {
  const anchor = target.getBoundingClientRect();
  const box = ovTip.getBoundingClientRect();
  const left = Math.min(Math.max(TIP_GAP, anchor.left + anchor.width / 2 - box.width / 2), window.innerWidth - box.width - TIP_GAP);
  const above = anchor.top - box.height - TIP_GAP;
  const top = above >= TIP_GAP ? above : Math.min(anchor.bottom + TIP_GAP, window.innerHeight - box.height - TIP_GAP);
  ovTip.style.left = `${Math.round(left)}px`;
  ovTip.style.top = `${Math.round(top)}px`;
}

function showTip(target) {
  if (target === tipTarget) return;
  tipTarget = target;
  if (!target) {
    ovTip.hidden = true;
    ovTip.replaceChildren();
    return;
  }
  ovTip.replaceChildren(...tips.get(target)());
  ovTip.hidden = false;
  placeTip(target);
}

function trackCursor(point) {
  cursor = point;
  const widget = point && cfg && !cfg.editMode && effectiveVisible() ? clickableWidgetAt(point) : null;
  const target = widget ? tipTargetIn(widget, point) : null;
  const more = widget?.querySelector(".pw-gem-more");
  setCursorCapture(Boolean(target || (more && holds(more.getBoundingClientRect(), point))));
  showTip(target);
}

function hideToast() {
  clearTimeout(toastTimer);
  toastTimer = 0;
  toastKind = null;
  ovToast.hidden = true;
  ovToast.replaceChildren();
}

function effectiveVisible() {
  if (!cfg?.visible) return false;
  if (cfg.editMode) return true;
  if (cfg.autoHideUnfocused === false) return true;
  return snap?.run?.gameFocused !== false;
}

function showItemToast(grade) {
  if (!grade || !effectiveVisible() || cfg?.transientItemToast === false || cfg?.widgets?.item?.enabled) return;
  const tone = grade.verdict === "Upgrade" ? "success" : grade.verdict === "Low match" ? "danger" : "pending";
  const impact = grade.pobImpact;
  const summary = pobImpactSummary(impact);
  const badge = impact ? [grade.verdict, summary || null].filter(Boolean).join(" · ") : `${grade.verdict} ${grade.scorePct}%`;
  const lines = impact && (impact.tips ?? []).length
    ? impact.tips.slice(0, 3).map((tip) => h("li", { dataset: { matched: "true" } }, tip))
    : (grade.matchedMods ?? []).slice(0, 4).map((mod) => h("li", { dataset: { matched: String(mod.matched) } }, mod.matched ? `${mod.actual || mod.target}` : `Missing: ${mod.target}`));
  toastKind = "item";
  ovToast.dataset.tone = tone;
  ovToast.replaceChildren(
    h("div", { class: "pw-ov-toast-head" },
      h("b", null, grade.name || grade.base),
      h("span", { class: "sd-badge", dataset: { tone } }, badge)),
    h("p", { class: "pw-ov-toast-sub" }, [impact ? `PoB2 vs ${impact.slot}` : grade.base, !impact ? grade.slot : null].filter(Boolean).join(" · ")),
    grade.pobNote ? h("p", { class: "pw-ov-toast-sub" }, grade.pobNote) : null,
    lines.length ? h("ul", { class: "pw-ov-toast-mods" }, ...lines) : null,
  );
  ovToast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 6000);
}

function showStatusToast(message) {
  if (!message || !effectiveVisible()) return;
  toastKind = "status";
  ovToast.dataset.tone = "accent";
  ovToast.replaceChildren(h("p", { class: "pw-ov-toast-msg" }, String(message)));
  ovToast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 2500);
}

function showMoment(id, content, holdMs) {
  clearTimeout(moments[id]?.timer);
  const moment = { content, timer: 0 };
  moments[id] = moment;
  delete nodes.get(id).dataset.leaving;
  moment.timer = setTimeout(() => leaveMoment(id, moment), holdMs);
  render();
}

function leaveMoment(id, moment = moments[id]) {
  if (!moment || moments[id] !== moment || nodes.get(id).dataset.leaving != null) return;
  clearTimeout(moment.timer);
  nodes.get(id).dataset.leaving = "";
  moment.timer = setTimeout(() => endMoment(id, moment), MOMENT_FADE_MS);
}

function endMoment(id, moment = moments[id]) {
  if (!moment || moments[id] !== moment) return;
  clearTimeout(moment.timer);
  moments[id] = null;
  delete nodes.get(id).dataset.leaving;
  if (id === "passive") lvlShownNext = null;
  if (id === "bonus") bonusShownStop = null;
  render();
}

const momentOn = (id) => Boolean(cfg?.widgets?.[id]?.enabled) && effectiveVisible();

function passiveEnabled(state) {
  return momentOn("passive") && (state?.activeBuild?.passiveGraphIds?.length ?? 0) > 0;
}

const NODE_PX = { notable: 62, keystone: 70, jewel: 52, classStart: 40 };

async function nodeArt(model, index, ascendancy, choices, frameState) {
  const node = model.nodes[index];
  const view = nodeView(model, index, ascendancy);
  const choiceIcon = model.attributeIcons.get(choices.get(index));
  const [icon, frame] = await Promise.all([
    treeSpriteUrl(model, choiceIcon ?? view.icon, NODE_ART_PX).catch(() => null),
    treeSpriteUrl(model, node.frames?.[frameState] ?? null, NODE_ART_PX).catch(() => null),
  ]);
  return { icon, frame, kind: node.kind };
}

function chainLayout(model, chain) {
  const points = [{ x: 0, y: 0 }];
  for (let i = 1; i < chain.length; i += 1) {
    const from = model.nodes[chain[i - 1]];
    const to = model.nodes[chain[i]];
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    points.push({ x: points[i - 1].x + Math.cos(angle), y: points[i - 1].y + Math.sin(angle) });
  }
  const min = { x: Math.min(...points.map((p) => p.x)), y: Math.min(...points.map((p) => p.y)) };
  const span = { x: Math.max(...points.map((p) => p.x)) - min.x, y: Math.max(...points.map((p) => p.y)) - min.y };
  const k = Math.min(CHAIN_STEP, (CHAIN_MAX.w - 2 * CHAIN_PAD) / (span.x || 1), (CHAIN_MAX.h - 2 * CHAIN_PAD) / (span.y || 1));
  const box = { w: span.x * k + 2 * CHAIN_PAD, h: span.y * k + 2 * CHAIN_PAD };
  return {
    box,
    points: points.map((p) => ({ x: ((CHAIN_PAD + (p.x - min.x) * k) / box.w) * 100, y: ((CHAIN_PAD + (p.y - min.y) * k) / box.h) * 100 })),
  };
}

function chainView({ box, points }, art, nextName) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "pw-pass-links");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  points.slice(1).forEach((to, i) => {
    const from = points[i];
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    for (const [name, value] of Object.entries({ x1: from.x, y1: from.y, x2: to.x, y2: to.y, pathLength: 1, "vector-effect": "non-scaling-stroke" })) line.setAttribute(name, String(value));
    line.setAttribute("class", i === points.length - 2 ? "pw-pass-link pw-pass-route" : "pw-pass-link");
    line.style.setProperty("--i", String(i));
    svg.append(line);
  });
  const last = points.length - 1;
  const nodeEls = points.map((point, i) => h("span", {
    class: "pw-pass-node",
    dataset: { kind: art[i].kind, state: i === last ? "next" : i === last - 1 ? "current" : "taken" },
    style: { left: `${point.x}%`, top: `${point.y}%`, "--i": String(i), "--size": String(NODE_PX[art[i].kind] ?? 40) },
  },
  art[i].frame ? h("img", { class: "pw-pass-frame", src: art[i].frame, alt: "" }) : null,
  art[i].icon ? h("img", { class: "pw-pass-icon", src: art[i].icon, alt: "" }) : null));
  const spark = h("span", { class: "pw-pass-spark", style: { "--x0": `${points[last - 1].x}%`, "--y0": `${points[last - 1].y}%`, "--x1": `${points[last].x}%`, "--y1": `${points[last].y}%` } });
  return h("div", { class: "pw-pass" },
    h("div", { class: "pw-pass-map", style: { "--w": String(Math.round(box.w)), "--h": String(Math.round(box.h)) } }, svg, ...nodeEls, spark),
    h("p", { class: "pw-pass-name", id: "lvl-next" }, nextName));
}

async function showPassiveMoment(state) {
  const request = ++lvlRequest;
  const model = await loadTreeModel();
  if (!model || request !== lvlRequest || !passiveEnabled(state)) return;
  const build = state.activeBuild;
  const run = state.run ?? {};
  const isAscendancy = (id) => {
    const index = model.bySkill.get(id);
    return index !== undefined && Boolean(model.nodes[index].ascendancy);
  };
  const classIndex = classIndexFor(model, build.ascendancy) ?? classIndexFor(model, run.characterClass);
  const route = nextPassiveRoute(model, {
    allocatedSkills: state.allocatedPassiveGraphIds ?? [],
    plannedSkills: build.passiveGraphIds,
    levels: planLevels(build, isAscendancy),
    classIndex,
    lastKey: run.allocatedPassiveIds?.at(-1) ?? null,
  });
  if (!route) return;
  const ascendancy = ascendancyIdFor(model, build.ascendancy);
  const choices = attributeChoices(model, build);
  const chain = passiveChain(model, route, classIndex);
  const art = await Promise.all(chain.map((index, i) => nodeArt(model, index, ascendancy, choices, i === chain.length - 1 ? 1 : 2)));
  if (request !== lvlRequest || !passiveEnabled(state)) return;
  const base = nodeView(model, route.next, ascendancy).name || "Passive";
  const choice = choiceName(choices.get(route.next));
  lvlShownNext = model.nodes[route.next].skill;
  showMoment("passive", [chainView(chainLayout(model, chain), art, choice ? `${base}: ${choice}` : base)], PASSIVE_LAND_MS + PASSIVE_HOLD_MS);
}

function markFresh(state, fromLevel) {
  const level = state.run.level;
  const { due } = stepLists(state);
  const ids = due.filter((step) => (step.kind === "skill" || step.kind === "item") && step.level > fromLevel && step.level <= level).map((step) => step.id);
  if (!ids.length) return;
  fresh = { ids: new Set(ids), since: Date.now() };
  clearTimeout(freshTimer);
  freshTimer = setTimeout(() => {
    fresh = null;
    render();
  }, FRESH_MS);
  render();
}

function zoneBonus(state) {
  const run = state?.run ?? {};
  if (!run.areaId) return null;
  return (run.campaignBonuses ?? []).find((bonus) => bonus.status !== "earned" && (bonus.stopId === run.areaId || (run.areaName && bonus.areaName === run.areaName))) ?? null;
}

const bonusKey = (state, bonus) => `${state?.run?.characterName ?? ""}|${bonus.stopId}`;

function showBonusMoment(state, bonus) {
  const choices = game?.stopById?.get(bonus.stopId)?.choices ?? [];
  bonusShownStop = bonus.stopId;
  bonusRemindedAt.set(bonusKey(state, bonus), Date.now());
  showMoment("bonus", [h("div", { class: "pw-bonus" },
    h("p", { class: "pw-bonus-reward", id: "bonus-reward" }, bonus.reward),
    choices.length ? h("ul", { class: "pw-bonus-choices" }, ...choices.map((choice) => h("li", null, choice))) : null,
    bonus.boss ? h("p", { class: "pw-bonus-how" }, "Get it from ", h("b", { id: "bonus-how" }, bonus.boss)) : null)], BONUS_HOLD_MS);
}

function showPendingBonus(state) {
  if (!bonusPending || !game || !momentOn("bonus")) return;
  const bonus = zoneBonus(state);
  if (!bonus || bonusKey(state, bonus) !== bonusPending) {
    bonusPending = null;
    return;
  }
  bonusPending = null;
  showBonusMoment(state, bonus);
}

const openTrials = (state) => state?.run?.ascensionTrials ?? [];

function showTrialMoment(state) {
  trialRemindedAt.set(state?.run?.characterName ?? "", Date.now());
  showMoment("trial", [h("div", { class: "pw-bonus" },
    h("p", { class: "pw-bonus-reward" }, "Not ascended yet"),
    h("ul", { class: "pw-bonus-choices", id: "trial-list" }, ...openTrials(state).map((trial) => h("li", null, `${trial.areaName} · ${trial.group} · level ${trial.level}`))))], BONUS_HOLD_MS);
}

function showPendingTrial(state) {
  if (trialPending == null || !momentOn("trial")) return;
  const name = state?.run?.characterName ?? "";
  if (trialPending !== name || !state?.run?.inTown || !openTrials(state).length) {
    trialPending = null;
    return;
  }
  trialPending = null;
  showTrialMoment(state);
}

function watchTrials(state, previous) {
  if (moments.trial && !openTrials(state).length) leaveMoment("trial");
  const run = state?.run ?? {};
  if (!previous || !run.areaId || (previous.areaId === run.areaId && previous.name === run.characterName)) return;
  if (moments.trial && !run.inTown) leaveMoment("trial");
  trialPending = null;
  if (!run.inTown || !openTrials(state).length) return;
  const last = trialRemindedAt.get(run.characterName ?? "");
  if (last != null && Date.now() - last < BONUS_REPEAT_MS) return;
  trialPending = run.characterName ?? "";
  showPendingTrial(state);
}

function watchArea(state) {
  const areaId = state?.run?.areaId ?? null;
  const name = state?.run?.characterName ?? null;
  const previous = areaSeen;
  areaSeen = { name, areaId };
  watchTrials(state, previous);
  const here = zoneBonus(state);
  if (bonusShownStop != null && here?.stopId !== bonusShownStop) leaveMoment("bonus");
  if (!previous || !areaId || (previous.areaId === areaId && previous.name === name)) return;
  bonusPending = null;
  if (!here) return;
  const last = bonusRemindedAt.get(bonusKey(state, here));
  if (last != null && Date.now() - last < BONUS_REPEAT_MS) return;
  bonusPending = bonusKey(state, here);
  showPendingBonus(state);
}

function watchLevel(state) {
  const name = state?.run?.characterName ?? null;
  const level = state?.run?.level;
  const previous = levelSeen;
  levelSeen = { name, level };
  if (lvlShownNext != null && (state?.allocatedPassiveGraphIds ?? []).includes(lvlShownNext)) leaveMoment("passive");
  if (!previous || !name || previous.name !== name) return;
  if (!Number.isFinite(level) || !Number.isFinite(previous.level) || level <= previous.level) return;
  if (passiveEnabled(state)) showPassiveMoment(state);
  if (effectiveVisible()) markFresh(state, previous.level);
}

function applyCfg(next, { allowEqual = false } = {}) {
  if (!next) return false;
  if (cfg) {
    const heldRev = finite(cfg.revision) ? cfg.revision : 0;
    const nextRev = finite(next.revision) ? next.revision : 0;
    if (allowEqual ? nextRev < heldRev : nextRev <= heldRev) return false;
  }
  cfg = next;
  return true;
}

async function save(next) {
  const base = cfg;
  cfg = next;
  render();
  try {
    const saved = await tauriInvoke("set_overlay_config", { config: next, base });
    applyCfg(saved, { allowEqual: true });
  } catch (err) {
    if (cfg === next) cfg = base;
    report("set_overlay_config", err);
  }
  render();
}

function renderMoment(node, id, state) {
  const moment = moments[id];
  node.hidden = !(state?.enabled && (moment || cfg.editMode));
  if (node.hidden) return;
  if (!drag.isDragging(id)) placeWidgetNode(node, state);
  const body = node.querySelector(".pw-body");
  if (moment) {
    if (body.firstChild !== moment.content[0]) body.replaceChildren(...moment.content);
  } else if (snap && game) {
    fillWidget(node, id, snap, game);
  }
}

function render() {
  if (!cfg) return;
  const shownWindow = effectiveVisible();
  if (!shownWindow || !cfg.editMode) drag.cancel();
  document.body.hidden = !shownWindow;
  if (!shownWindow || (toastKind === "item" && cfg.widgets?.item?.enabled)) hideToast();
  for (const id of MOMENT_WIDGETS) {
    if (moments[id] && !(shownWindow && cfg.widgets?.[id]?.enabled)) {
      if (id === "bonus" && !shownWindow && cfg.widgets?.bonus?.enabled && snap) {
        const bonus = zoneBonus(snap);
        if (bonus) {
          bonusRemindedAt.delete(bonusKey(snap, bonus));
          bonusPending = bonusKey(snap, bonus);
        }
      }
      if (id === "trial" && !shownWindow && cfg.widgets?.trial?.enabled && snap?.run?.inTown) {
        trialRemindedAt.delete(snap.run.characterName ?? "");
        trialPending = snap.run.characterName ?? "";
      }
      endMoment(id);
      return;
    }
  }
  if (shownWindow && snap) showPendingBonus(snap);
  if (shownWindow && snap) showPendingTrial(snap);
  document.body.dataset.edit = String(Boolean(cfg.editMode));
  editBar.hidden = !cfg.editMode;
  applyOverlayStyle(hud, cfg);
  for (const widget of WIDGETS) {
    const node = nodes.get(widget.id);
    const state = cfg.widgets?.[widget.id];
    if (MOMENT_WIDGETS.has(widget.id)) {
      renderMoment(node, widget.id, state);
      continue;
    }
    const townAllowed = widget.id !== "vendor" || Boolean(cfg.editMode) || cfg.vendorTownOnly === false || Boolean(snap?.run?.inTown);
    const riskAllowed = widget.id !== "xprisk" || Boolean(cfg.editMode) || (snap?.run?.deathXpPenaltyPct ?? 0) > 0;
    const shown = Boolean(state?.enabled) && townAllowed && riskAllowed;
    node.hidden = !shown;
    if (widget.id === "xprisk" && (draggingXP(shownWindow && shown && cfg.editMode) || drag.isDragging(widget.id))) continue;
    if (!shown) continue;
    if (!drag.isDragging(widget.id)) placeWidgetNode(node, state, { w: window.innerWidth, h: window.innerHeight });
    if (snap && game) fillWidget(node, widget.id, { ...snap, overlay: cfg, fresh }, game);
  }
  if (tipTarget && !tipTarget.isConnected) showTip(null);
  trackCursor(cursor);
}

document.getElementById("lock-btn").addEventListener("click", async () => {
  try {
    const saved = await tauriInvoke("set_overlay_edit_mode", { editMode: false });
    if (applyCfg(saved, { allowEqual: true })) render();
  } catch (err) {
    report("set_overlay_edit_mode", err);
  }
});

async function boot() {
  await tauriListen("wayofexile:state", (next) => {
    if (isOlderState(snap, next)) return;
    snap = next;
    applyCfg(next.overlay);
    if (!next.lastGradedItem && toastKind === "item") hideToast();
    render();
    watchLevel(next);
    watchArea(next);
  });
  await tauriListen("wayofexile:overlay", (next) => {
    if (applyCfg(next)) render();
  });
  await tauriListen("wayofexile:item-graded", (grade) => {
    if (snap) snap = { ...snap, lastGradedItem: grade };
    render();
    if (toastKind === "status") hideToast();
    showItemToast(grade);
  });
  await tauriListen("wayofexile:grade-status", (payload) => {
    if (payload?.reason === "failed" && payload?.message) {
      showStatusToast(payload.message);
    }
  });
  await tauriListen("wayofexile:overlay-cursor", trackCursor);
  document.addEventListener("mousemove", (event) => trackCursor({ x: event.clientX, y: event.clientY }));
  window.addEventListener("resize", () => { if (cfg) render(); });
  await tauriListen("wayofexile:hotkey-toast", (message) => {
    showStatusToast(message);
  });
  try {
    const [data, state] = await Promise.all([tauriInvoke("get_game_data"), tauriInvoke("app_state")]);
    game = indexGame(data);
    if (!isOlderState(snap, state)) snap = state;
    applyCfg(snap.overlay);
    levelSeen ??= { name: snap.run?.characterName ?? null, level: snap.run?.level };
    areaSeen ??= { name: snap.run?.characterName ?? null, areaId: snap.run?.areaId ?? null };
    render();
    if (passiveEnabled(snap)) loadTreeModel();
  } catch (err) {
    report("startup", err);
  }
}

boot();
