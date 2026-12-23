import { h, finite, choiceItem } from "./shared.js";
import { loadTreeModel, loadTreeSheet } from "./tree-loader.js";
import { createTreeRenderer } from "./tree-gl.js";
import { ascendancyIdFor, attributeChoices, choiceName, classIndexFor, drawnAscendancy, nodeView } from "./tree-model.js";
import { planLevels } from "./tree-route.js";

const GLOW = {
  due: { color: "#ffcf6b", alpha: 0.95 },
  later: { color: "#a38bff", alpha: 0.4 },
  extra: { color: "#ff5a4f", alpha: 0.85 },
  search: { color: "#fff07a", alpha: 1, pulse: 5, scale: 1.15 },
  selected: { color: "#ffffff", alpha: 1, scale: 1.1 },
};
const WS_LABEL = { 1: "Weapon Set 1", 2: "Weapon Set 2", 3: "Weapon Set 3" };
const WS_SHORT = { 1: "Set 1", 2: "Set 2", 3: "Set 3" };
const LABEL_LIMIT = 80;
const LABEL_ZOOM = 0.42;

const $ = (id) => document.getElementById(id);

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

const KIND_LABEL = { keystone: "keystone", notable: "notable", jewel: "jewel socket", normal: "small", ascStart: "ascendancy start" };

export function createTreeController({ call, applySnapshot, toast }) {
  let model = null;
  let renderer = null;
  let rendererSig = "";
  let loading = false;
  let allocatedRaw = new Map();
  let planRaw = new Map();
  let linkedRaw = new Map();
  let failed = false;
  let snap = null;
  let lastActiveCharacter = undefined;
  let inspectTarget = null;
  let scrubLevel = 1;
  let userScrubbed = false;
  let buildOnly = false;
  let searchQuery = "";
  let selectedId = null;
  let hoveredId = null;
  let fitDoneForBuild = null;
  let mounted = false;
  let inspSig = "";
  let dueSig = "";
  let extraSig = "";
  let pendingFocusId = null;
  let labelCtx = null;

  const drag = { active: false, moved: false, lastX: 0, lastY: 0 };

  let planLevelById = new Map();
  let planWeaponSetById = new Map();
  let allocWeaponSetById = new Map();
  let linkedAllocatedSet = new Set();
  let allocatedSet = new Set();
  let attributeChoiceByIndex = new Map();
  let searchMatches = new Set();
  let weaponSetFilter = 0;

  function isVisible() {
    const page = $("tree");
    return Boolean(page && !page.hidden);
  }

  function nodeOf(id) {
    const index = model?.bySkill.get(id);
    return index === undefined ? null : nodeView(model, index, buildAscendancy(), buildClassName());
  }

  function canonicalId(id) {
    return nodeOf(id)?.skill ?? id;
  }

  function indexOf(id) {
    return model?.bySkill.get(id);
  }

  function indices(ids) {
    const out = [];
    for (const id of ids) {
      const index = indexOf(id);
      if (index !== undefined) out.push(index);
    }
    return out;
  }

  function rebuildDerived() {
    planLevelById = new Map();
    planRaw = new Map();
    allocatedRaw = new Map();
    linkedAllocatedSet = new Set();
    linkedRaw = new Map();
    planWeaponSetById = new Map();
    allocWeaponSetById = new Map();
    if (inspectTarget) {
      for (const id of inspectTarget.passiveGraphIds ?? []) {
        const key = canonicalId(id);
        allocatedRaw.set(key, id);
        linkedAllocatedSet.add(key);
        if (!linkedRaw.has(key)) linkedRaw.set(key, id);
      }
      allocatedSet = new Set(allocatedRaw.keys());
      for (const [rawId, ws] of Object.entries(inspectTarget.passiveWeaponSets ?? {})) {
        const setNum = Number(ws);
        if (setNum >= 1 && setNum <= 3) allocWeaponSetById.set(canonicalId(Number(rawId)), setNum);
      }
      attributeChoiceByIndex = new Map();
      return;
    }
    const build = snap?.activeBuild;
    const levels = planLevels(build, (id) => Boolean(nodeOf(id)?.ascendancy));
    for (const [id, level] of levels) {
      const key = canonicalId(id);
      if (!planLevelById.has(key)) {
        planLevelById.set(key, level);
        planRaw.set(key, id);
      }
    }
    for (const id of snap?.allocatedPassiveGraphIds ?? []) allocatedRaw.set(canonicalId(id), id);
    allocatedSet = new Set(allocatedRaw.keys());
    for (const id of snap?.linkedCharacter?.passiveGraphIds ?? []) {
      const key = canonicalId(id);
      linkedAllocatedSet.add(key);
      if (!linkedRaw.has(key)) linkedRaw.set(key, id);
    }
    for (const [rawId, ws] of Object.entries(build?.passiveWeaponSets ?? {})) {
      const setNum = Number(ws);
      if (setNum >= 1 && setNum <= 3) planWeaponSetById.set(canonicalId(Number(rawId)), setNum);
    }
    for (const [rawId, ws] of Object.entries(snap?.allocatedPassiveWeaponSets ?? {})) {
      const setNum = Number(ws);
      if (setNum >= 1 && setNum <= 3) allocWeaponSetById.set(canonicalId(Number(rawId)), setNum);
    }
    attributeChoiceByIndex = model ? attributeChoices(model, build) : new Map();
  }

  function weaponSetOf(id) {
    if (allocatedSet.has(id)) {
      if (allocWeaponSetById.has(id)) return allocWeaponSetById.get(id);
      if (linkedAllocatedSet.has(id)) return 0;
      return planWeaponSetById.get(id) ?? 0;
    }
    if (planLevelById.has(id)) return planWeaponSetById.get(id) ?? 0;
    return 0;
  }

  function weaponSetPresence() {
    let has1 = false;
    let has2 = false;
    let has3 = false;
    for (const id of new Set([...planLevelById.keys(), ...allocatedSet])) {
      const ws = weaponSetOf(id);
      if (ws === 1) has1 = true;
      else if (ws === 2) has2 = true;
      else if (ws === 3) has3 = true;
    }
    const refAsc = inspectTarget ? inspectTarget.ascendancy : snap?.linkedCharacter?.ascendancy;
    const refCls = inspectTarget ? inspectTarget.className : snap?.linkedCharacter?.className;
    const linkedAsc = model ? ascendancyIdFor(model, refAsc) : null;
    const linkedClsIdx = model
      ? (classIndexFor(model, refAsc) ?? classIndexFor(model, refCls))
      : null;
    const linkedClsName = linkedClsIdx == null ? null : model.classes[linkedClsIdx].name;
    const isDuelist = buildAscendancy() === "Duelist1"
      || buildClassName() === "Duelist"
      || linkedAsc === "Duelist1"
      || linkedClsName === "Duelist";
    const hasManifold = allocatedSet.has(50042) || planLevelById.has(50042);
    const hasAny = has1 || has2 || has3;
    return { has1, has2, has3, hasAny, showSet3: has3 || isDuelist || hasManifold, showGroup: hasAny || isDuelist || hasManifold };
  }

  function nodeName(node) {
    const choice = choiceName(attributeChoiceByIndex.get(node.index));
    return choice ? `${node.name}: ${choice}` : node.name;
  }

  function updateSearch() {
    searchMatches = new Set();
    const q = searchQuery.trim().toLowerCase();
    if (!q || !model) return;
    const ascendancy = buildAscendancy();
    const className = buildClassName();
    const shown = drawnAscendancy(model, ascendancy);
    for (const base of model.nodes) {
      if (base.hidden || base.kind === "classStart" || (base.ascendancy && base.ascendancy !== shown)) continue;
      const node = nodeView(model, base.index, ascendancy, className);
      if (node.name.toLowerCase().includes(q) || node.stats.some((line) => line.toLowerCase().includes(q)) || node.choices.some((lines) => lines.some((line) => line.toLowerCase().includes(q)))) searchMatches.add(node.skill);
    }
  }

  function buildAscendancy() {
    if (!model) return null;
    if (inspectTarget) return ascendancyIdFor(model, inspectTarget.ascendancy);
    return ascendancyIdFor(model, snap?.activeBuild?.ascendancy)
      ?? ascendancyIdFor(model, snap?.linkedCharacter?.ascendancy)
      ?? ascendancyIdFor(model, snap?.run?.characterClass);
  }

  function buildClassName() {
    if (!model) return null;
    if (inspectTarget) {
      const index = classIndexFor(model, inspectTarget.ascendancy) ?? classIndexFor(model, inspectTarget.className);
      return index == null ? null : model.classes[index].name;
    }
    const index = classIndexFor(model, snap?.activeBuild?.ascendancy)
      ?? classIndexFor(model, snap?.linkedCharacter?.ascendancy)
      ?? classIndexFor(model, snap?.linkedCharacter?.className)
      ?? classIndexFor(model, snap?.run?.characterClass);
    return index == null ? null : model.classes[index].name;
  }

  function applyRendererState() {
    if (!renderer) return;
    renderer.setCenterClass(buildClassName());
    renderer.setAscendancy(buildAscendancy());
    renderer.setChoices(attributeChoiceByIndex);

    const due = [];
    const later = [];
    for (const [id, level] of planLevelById) {
      if (allocatedSet.has(id)) continue;
      (level <= scrubLevel ? due : later).push(id);
    }
    const extra = planLevelById.size ? [...allocatedSet].filter((id) => !planLevelById.has(id)) : [];
    const wsByIndex = new Map();
    for (const id of new Set([...planLevelById.keys(), ...allocatedSet])) {
      const ws = weaponSetOf(id);
      if (ws >= 1 && ws <= 3) {
        const idx = indexOf(id);
        if (idx !== undefined) wsByIndex.set(idx, ws);
      }
    }
    const presence = weaponSetPresence();
    if (weaponSetFilter > 0 && (!presence.showGroup || (weaponSetFilter === 3 && !presence.showSet3))) {
      weaponSetFilter = 0;
    }
    const keepForWs = (id) => {
      const ws = weaponSetOf(id);
      return ws === 0 || ws === weaponSetFilter;
    };
    const selCanon = selectedId != null ? canonicalId(selectedId) : null;
    let focus = null;
    if (buildOnly) {
      const baseFocus = [...new Set([...planLevelById.keys(), ...allocatedSet, ...searchMatches, ...(selCanon != null ? [selCanon] : [])])];
      focus = weaponSetFilter > 0
        ? indices(baseFocus.filter((id) => keepForWs(id) || searchMatches.has(id) || id === selCanon))
        : indices(baseFocus);
    } else if (weaponSetFilter > 0 && model) {
      focus = [];
      for (const base of model.nodes) {
        if (keepForWs(base.skill) || searchMatches.has(base.skill) || base.skill === selCanon) focus.push(base.index);
      }
    }
    const wsEntries = [...wsByIndex.entries()];
    const sig = JSON.stringify([buildClassName(), buildAscendancy(), [...allocatedSet], due, later, extra, wsEntries, weaponSetFilter, [...searchMatches], selectedId, buildOnly]);
    if (sig === rendererSig) return;
    rendererSig = sig;
    renderer.setNodeStates(indices(allocatedSet), indices(due));
    renderer.setWeaponSets(wsByIndex);
    renderer.clearEffects();
    renderer.highlight(indices(later), GLOW.later);
    renderer.highlight(indices(due), GLOW.due);
    renderer.highlight(indices(extra), GLOW.extra);
    renderer.highlight(indices(searchMatches), GLOW.search);
    if (selectedId != null) renderer.highlight(indices([selectedId]), GLOW.selected);

    renderer.setFocus(focus);
  }

  function fitBuildOrAll() {
    if (!renderer) return false;
    const focus = indices(new Set([...planLevelById.keys(), ...allocatedSet]));
    const main = focus.filter((index) => !model.nodes[index].ascendancy);
    if (main.length) renderer.fit(main, { padding: 40 });
    else renderer.fitAll({ padding: 16 });
    return true;
  }

  function focusNode(id) {
    const node = nodeOf(id);
    if (!node || !renderer) {
      pendingFocusId = id;
      ensureLoaded();
      return;
    }
    selectedId = id;
    fitDoneForBuild = snap?.activeBuild?.id ?? "";
    renderer.moveTo({ x: node.x, y: node.y, zoom: Math.max(renderer.camera.zoom, 0.35) }, 0.6);
    applyRendererState();
    renderInspector();
  }

  function drawLabels() {
    const canvas = $("tr-labels");
    if (!canvas || !renderer) return;
    const { width, height } = renderer.size();
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    labelCtx ??= canvas.getContext("2d");
    const ctx = labelCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const zoom = renderer.camera.zoom;
    const wanted = [];
    const consider = (id, strong) => {
      const node = nodeOf(id);
      if (!node?.name || !renderer.isDrawn(node.index)) return;
      const [sx, sy] = renderer.worldToScreen(node.x, node.y);
      if (sx < -40 || sy < -40 || sx > width + 40 || sy > height + 40) return;
      wanted.push({ sx, sy: sy - node.radius * zoom - 6, text: nodeName(node), strong });
    };
    if (selectedId != null) consider(selectedId, true);
    if (hoveredId != null && hoveredId !== selectedId) consider(hoveredId, true);
    if (searchMatches.size <= 35) for (const id of searchMatches) consider(id, false);
    if (zoom >= LABEL_ZOOM) {
      for (const node of model.nodes) {
        if (wanted.length >= LABEL_LIMIT) break;
        if (node.kind === "keystone" || node.kind === "notable") consider(node.skill, false);
      }
    }
    if (!wanted.length) return;
    ctx.font = "600 14px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    for (const item of wanted.slice(0, LABEL_LIMIT)) {
      const tw = ctx.measureText(item.text).width;
      ctx.fillStyle = item.strong ? "rgba(8, 9, 12, 0.92)" : "rgba(8, 9, 12, 0.72)";
      ctx.fillRect(item.sx - tw / 2 - 6, item.sy - 19, tw + 12, 21);
      ctx.fillStyle = item.strong ? "#fff6df" : "#e6dcc4";
      ctx.fillText(item.text, item.sx, item.sy - 1);
    }
  }

  function renderInspector() {
    const box = $("tr-inspector");
    if (!box) return;
    const node = selectedId != null ? nodeOf(selectedId) : null;
    const allocated = node ? allocatedSet.has(node.skill) : false;
    const planLevel = node ? (planLevelById.get(node.skill) ?? null) : null;
    const ws = node ? weaponSetOf(node.skill) : 0;
    const nextSig = node ? `${node.skill}|${allocated}|${planLevel}|${ws}|${scrubLevel}|${Boolean(inspectTarget)}` : "none";
    if (nextSig === inspSig) return;
    inspSig = nextSig;

    if (!node) {
      box.replaceChildren(h("p", { class: "pw-empty" }, inspectTarget ? "Click any passive node on the tree to inspect stats." : "Click any passive node on the tree to inspect stats or mark it allocated."));
      return;
    }
    const badges = [
      h("span", { class: "sd-badge", dataset: { tone: node.kind === "keystone" ? "accent" : node.kind === "notable" ? "pending" : "neutral" } }, KIND_LABEL[node.kind] ?? node.kind),
    ];
    if (node.ascendancy) {
      const ascendancy = node.ascendancy === drawnAscendancy(model, buildAscendancy()) ? buildAscendancy() : node.ascendancy;
      badges.push(h("span", { class: "sd-badge", dataset: { tone: "accent" } }, model.ascendancyNames.get(ascendancy) ?? ascendancy));
    }
    if (ws > 0) {
      badges.push(h("span", { class: "tr-ws-badge", dataset: { ws: String(ws) } }, WS_LABEL[ws]));
    }
    if (planLevel != null) {
      badges.push(h("span", { class: "sd-badge", dataset: { tone: planLevel <= scrubLevel ? "accent" : "neutral" } }, `Planned Lv ${planLevel}`));
    }
    badges.push(h("span", { class: "sd-badge", dataset: { tone: allocated ? "success" : "neutral" } }, allocated ? "Allocated" : "Not allocated"));

    const stats = node.stats.length || !node.choices.length
      ? [node.stats.length
        ? h("ul", { class: "tr-stats" }, node.stats.map((line) => h("li", null, line)))
        : h("p", { class: "pw-empty" }, "Travel or class start node.")]
      : [];
    const choices = node.choices.length
      ? [h("b", { class: "tr-choices-head" }, "Choose one"), h("ul", { class: "tr-stats" }, node.choices.map(choiceItem))]
      : [];

    box.replaceChildren(
      h("div", { class: "tr-insp-head" }, h("b", null, nodeName(node) || "Passive node")),
      h("div", { class: "tr-badges" }, ...badges),
      ...stats,
      ...choices,
      inspectTarget ? null : h("div", { class: "sd-actions" },
        h("button", {
          class: allocated ? "sd-btn" : "sd-btn sd-btn-primary",
          type: "button",
          id: "tr-toggle-alloc",
          onclick: () => toggleNode(node.skill, !allocated),
        }, allocated ? "Mark unallocated" : "Mark allocated"),
      ),
    );
  }

  async function toggleNode(skill, allocated) {
    if (inspectTarget) return;
    const graphId = allocatedRaw.get(skill) ?? linkedRaw.get(skill) ?? planRaw.get(skill) ?? skill;
    const next = await call("toggle_passive_node", { graphId, allocated });
    if (next) {
      applySnapshot(next);
      toast(allocated ? "Passive marked allocated" : "Passive marked unallocated", { tone: "success" });
    }
  }

  function nodeButton(node, badge, ws = 0) {
    return h("li", null,
      h("button", { class: "tr-node-btn", type: "button", onclick: () => focusNode(node.skill) },
        h("span", { class: "tr-node-name" }, nodeName(node) || `Node #${node.skill}`),
        h("span", { class: "tr-node-tags" },
          ws > 0 ? h("span", { class: "tr-ws-badge", dataset: { ws: String(ws) } }, WS_SHORT[ws]) : null,
          badge)));
  }

  function syncUi() {
    if (!mounted || !isVisible()) return;
    const empty = $("tr-empty");
    if (empty) {
      empty.hidden = Boolean(renderer);
      const msg = $("tr-empty-msg");
      if (msg) {
        msg.textContent = loading
          ? "Loading the Path of Exile 2 passive tree..."
          : failed
            ? "This window cannot draw the passive tree because WebGL2 is unavailable."
            : "The passive tree could not be loaded.";
      }
    }

    const scrubEl = $("tr-lvl");
    if (scrubEl && document.activeElement !== scrubEl) scrubEl.value = String(scrubLevel);
    const lvlReadout = $("tr-lvl-val");
    if (lvlReadout) lvlReadout.textContent = `Lv ${scrubLevel}`;

    const totalPlan = planLevelById.size;
    let dueTotal = 0;
    let allocInPlan = 0;
    const dueMissing = [];
    for (const [id, lvl] of planLevelById.entries()) {
      const alloc = allocatedSet.has(id);
      if (alloc) allocInPlan += 1;
      if (lvl <= scrubLevel) {
        dueTotal += 1;
        if (!alloc) {
          const node = nodeOf(id);
          if (node) dueMissing.push({ node, level: lvl });
        }
      }
    }
    const extraNodes = [];
    for (const id of allocatedSet) {
      if (totalPlan > 0 && !planLevelById.has(id)) {
        const node = nodeOf(id);
        if (node) extraNodes.push(node);
      }
    }
    const rank = (k) => (k === "keystone" ? 0 : k === "notable" ? 1 : k === "jewel" ? 2 : 3);
    dueMissing.sort((a, b) => rank(a.node.kind) - rank(b.node.kind) || a.level - b.level);

    const statAlloc = $("tr-stat-alloc");
    const statDue = $("tr-stat-due");
    const statPlan = $("tr-stat-plan");
    if (statAlloc) statAlloc.textContent = `${allocatedSet.size}`;
    if (statDue) statDue.textContent = `${allocInPlan}/${dueTotal}`;
    if (statPlan) statPlan.textContent = `${totalPlan}`;

    const clearBtn = $("tr-clear-manual");
    if (clearBtn) clearBtn.hidden = Boolean(inspectTarget) || !(snap?.manualPassiveCount > 0);

    const banner = $("tr-inspect-banner");
    const bannerText = $("tr-inspect-text");
    if (banner && bannerText) {
      banner.hidden = !inspectTarget;
      if (inspectTarget) {
        const count = allocatedSet.size || (inspectTarget.passiveGraphIds?.length ?? 0);
        bannerText.textContent = `Viewing ${inspectTarget.name}'s passive tree (${count} nodes)`;
      }
    }

    const presence = weaponSetPresence();
    const wsGroup = $("tr-ws-group");
    if (wsGroup) {
      wsGroup.hidden = !presence.showGroup;
      const ws3Btn = $("tr-ws-3");
      if (ws3Btn) ws3Btn.hidden = !presence.showSet3;
      for (const btn of wsGroup.querySelectorAll("[data-ws]")) {
        btn.setAttribute("aria-pressed", String(Number(btn.dataset.ws) === weaponSetFilter));
      }
    }
    const legWs1 = $("tr-leg-ws1");
    const legWs2 = $("tr-leg-ws2");
    const legWs3 = $("tr-leg-ws3");
    if (legWs1) legWs1.hidden = !presence.hasAny;
    if (legWs2) legWs2.hidden = !presence.hasAny;
    if (legWs3) legWs3.hidden = !presence.showSet3;

    const searchBadge = $("tr-search-count");
    if (searchBadge) {
      searchBadge.hidden = !searchQuery.trim();
      searchBadge.textContent = `${searchMatches.size} match${searchMatches.size === 1 ? "" : "es"}`;
    }

    const dueList = $("tr-due-list");
    const nextDueSig = `${totalPlan}|${scrubLevel}|${dueMissing.slice(0, 40).map((d) => `${d.node.skill}:${d.level}:${weaponSetOf(d.node.skill)}`).join(",")}`;
    if (dueList && nextDueSig !== dueSig) {
      dueSig = nextDueSig;
      if (!totalPlan) {
        dueList.replaceChildren(h("li", { class: "pw-empty" }, inspectTarget ? "Read-only friend passive tree." : "Select or import a build to track passive progression."));
      } else if (!dueMissing.length) {
        dueList.replaceChildren(h("li", { class: "pw-empty" }, `Every planned node through Lv ${scrubLevel} is allocated.`));
      } else {
        dueList.replaceChildren(...dueMissing.slice(0, 40).map(({ node, level }) => nodeButton(node,
          h("span", { class: "sd-badge", dataset: { tone: node.kind === "keystone" ? "accent" : node.kind === "notable" ? "pending" : "neutral" } }, `Lv ${level}`),
          weaponSetOf(node.skill))));
      }
    }

    const extraSection = $("tr-extra-box");
    const extraList = $("tr-extra-list");
    const nextExtraSig = extraNodes.slice(0, 30).map((n) => `${n.skill}:${weaponSetOf(n.skill)}`).join(",");
    if (extraSection && extraList) {
      extraSection.hidden = extraNodes.length === 0;
      if (nextExtraSig !== extraSig) {
        extraSig = nextExtraSig;
        extraList.replaceChildren(...extraNodes.slice(0, 30).map((node) => nodeButton(
          node,
          h("span", { class: "sd-badge", dataset: { tone: "danger" } }, "Off-plan"),
          weaponSetOf(node.skill),
        )));
      }
    }

    renderInspector();
  }

  function attachModel(nextModel) {
    renderer?.destroy();
    renderer = null;
    rendererSig = "";
    fitDoneForBuild = null;
    failed = false;
    model = nextModel;
    if (!model) return;
    rebuildDerived();
    updateSearch();
    if (isVisible()) ensureRenderer();
  }

  function ensureRenderer() {
    if (renderer || failed || !model) return;
    try {
      renderer = createTreeRenderer($("tr-canvas"), model, { loadSheet: loadTreeSheet, onRestore: () => {
        attachModel(model);
        settleCamera();
      } });
    } catch {
      failed = true;
      return;
    }
    renderer.onFrame(drawLabels);
    applyRendererState();
  }

  function settleCamera() {
    if (!renderer || !isVisible()) return;
    if (pendingFocusId != null && nodeOf(pendingFocusId)) {
      const id = pendingFocusId;
      pendingFocusId = null;
      focusNode(id);
      return;
    }
    const buildId = inspectTarget ? `inspect:${inspectTarget.name}:${(inspectTarget.passiveGraphIds ?? []).length}` : (snap?.activeBuild?.id ?? "");
    if (fitDoneForBuild !== buildId && fitBuildOrAll()) fitDoneForBuild = buildId;
    renderer.requestDraw();
  }

  async function ensureLoaded() {
    if (loading || model) return;
    loading = true;
    syncUi();
    const next = await loadTreeModel();
    loading = false;
    if (next) attachModel(next);
    syncUi();
    settleCamera();
  }

  function stagePoint(event) {
    const rect = $("tr-canvas").getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  function setHover(id) {
    if (id === hoveredId) return;
    hoveredId = id;
    const canvas = $("tr-canvas");
    canvas.style.cursor = id != null ? "pointer" : "grab";
    const tip = $("tr-hover");
    const node = id != null ? nodeOf(id) : null;
    if (tip) {
      if (node) {
        const planLvl = planLevelById.get(node.skill);
        const ws = weaponSetOf(node.skill);
        const sub = [KIND_LABEL[node.kind] ?? node.kind, ws > 0 ? WS_LABEL[ws] : null, planLvl != null ? `Lv ${planLvl}` : null, allocatedSet.has(node.skill) ? "Allocated" : null].filter(Boolean).join(" · ");
        tip.replaceChildren(
          h("b", null, nodeName(node) || `Node #${node.skill}`),
          h("span", { class: "tr-tip-sub" }, sub),
          ...node.stats.slice(0, 3).map((line) => h("span", { class: "tr-tip-stat" }, line)),
          node.choices.length ? h("span", { class: "tr-tip-stat" }, `Choose one of ${node.choices.length}`) : null,
        );
        tip.hidden = false;
      } else {
        tip.hidden = true;
      }
    }
    renderer?.requestDraw();
  }

  function hitSkill(event) {
    if (!renderer) return null;
    const [sx, sy] = stagePoint(event);
    const index = renderer.hitTest(sx, sy);
    return index == null ? null : model.nodes[index].skill;
  }

  function mount() {
    if (mounted) return;
    mounted = true;
    const canvas = $("tr-canvas");
    if (!canvas) return;

    canvas.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      drag.active = true;
      drag.moved = false;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      canvas.setPointerCapture(event.pointerId);
    });

    canvas.addEventListener("pointermove", (event) => {
      if (drag.active) {
        const dx = event.clientX - drag.lastX;
        const dy = event.clientY - drag.lastY;
        if (Math.abs(dx) + Math.abs(dy) > 0) {
          if (Math.hypot(dx, dy) > 3) drag.moved = true;
          drag.lastX = event.clientX;
          drag.lastY = event.clientY;
          renderer?.panBy(dx, dy);
        }
        return;
      }
      setHover(hitSkill(event));
    });

    canvas.addEventListener("pointerup", (event) => {
      if (!drag.active) return;
      drag.active = false;
      if (!drag.moved) {
        selectedId = hitSkill(event);
        applyRendererState();
        renderInspector();
      }
    });
    canvas.addEventListener("pointercancel", () => { drag.active = false; });
    canvas.addEventListener("lostpointercapture", () => { drag.active = false; });
    canvas.addEventListener("pointerleave", () => setHover(null));

    canvas.addEventListener("dblclick", (event) => {
      if (inspectTarget) return;
      const id = hitSkill(event);
      if (id != null) toggleNode(id, !allocatedSet.has(id));
    });

    canvas.addEventListener("wheel", (event) => {
      event.preventDefault();
      if (!renderer) return;
      const [sx, sy] = stagePoint(event);
      renderer.zoomAt(sx, sy, Math.exp(-event.deltaY * 0.0015));
    }, { passive: false });

    const rescrub = (level) => {
      scrubLevel = clamp(level, 1, 100);
      userScrubbed = true;
      applyRendererState();
      syncUi();
    };
    $("tr-lvl").addEventListener("input", (event) => rescrub(Number.parseInt(event.target.value, 10) || 1));
    $("tr-lvl-down").addEventListener("click", () => rescrub(scrubLevel - 1));
    $("tr-lvl-up").addEventListener("click", () => rescrub(scrubLevel + 1));
    $("tr-lvl-mine").addEventListener("click", () => {
      rescrub(snap?.run?.level || 1);
      userScrubbed = false;
    });
    $("tr-search").addEventListener("input", (event) => {
      searchQuery = event.target.value;
      updateSearch();
      applyRendererState();
      syncUi();
    });
    $("tr-search").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && searchMatches.size) focusNode([...searchMatches][0]);
    });
    $("tr-fit-build").addEventListener("click", fitBuildOrAll);
    $("tr-fit-all").addEventListener("click", () => renderer?.fitAll({ padding: 16, duration: 0.5 }));
    $("tr-ws-group")?.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-ws]");
      if (!btn) return;
      weaponSetFilter = Number(btn.dataset.ws) || 0;
      applyRendererState();
      syncUi();
    });
    $("tr-build-only").addEventListener("change", (event) => {
      buildOnly = event.target.checked;
      applyRendererState();
    });
    $("tr-clear-manual").addEventListener("click", async () => {
      if (inspectTarget) return;
      const next = await call("clear_manual_passives");
      if (next) {
        applySnapshot(next);
        toast("Cleared manual passive overrides", { tone: "success" });
      }
    });
    $("tr-inspect-exit")?.addEventListener("click", () => {
      setInspectTarget(null);
    });
    $("tr-reload").addEventListener("click", () => ensureLoaded());

    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => {
        if (!isVisible() || !renderer) return;
        if (fitDoneForBuild !== (snap?.activeBuild?.id ?? "")) settleCamera();
        else renderer.requestDraw();
      }).observe(canvas);
    }
  }

  function update(nextSnap) {
    const nextActive = nextSnap?.activeCharacter ?? null;
    const activeChanged = lastActiveCharacter !== undefined && nextActive !== lastActiveCharacter;
    lastActiveCharacter = nextActive;
    snap = nextSnap;
    if (!userScrubbed && finite(nextSnap?.run?.level)) scrubLevel = clamp(nextSnap.run.level, 1, 100);
    if (activeChanged && inspectTarget) {
      setInspectTarget(null);
      return;
    }
    rebuildDerived();
    applyRendererState();
    if (isVisible()) {
      syncUi();
      settleCamera();
    }
  }

  function activate() {
    ensureLoaded();
    ensureRenderer();
    syncUi();
    requestAnimationFrame(settleCamera);
  }

  function getNode(id) {
    return nodeOf(id);
  }

  function setInspectTarget(target) {
    inspectTarget = target && typeof target === "object" ? target : null;
    selectedId = null;
    hoveredId = null;
    rendererSig = "";
    inspSig = "";
    dueSig = "";
    extraSig = "";
    fitDoneForBuild = null;
    rebuildDerived();
    updateSearch();
    applyRendererState();
    if (isVisible()) {
      syncUi();
      settleCamera();
    }
  }

  function getInspectTarget() {
    return inspectTarget;
  }

  function preload() {
    ensureLoaded();
  }

  return { mount, update, activate, getNode, focusNode, preload, setInspectTarget, getInspectTarget };
}
