import { compact, finite, h, partForRun } from "./shared.js";

const names = (gems) => gems.map((gem) => gem.name).join(" · ");
const guideName = (guide) => guide ? `${guide.from}–${guide.to} guide` : "Selected guide";
const arrow = () => h("span", { class: "jx-gem-arrow", "aria-hidden": "true" }, "→");
const normName = (value) => (value ?? "").trim().toLowerCase();
const skillFor = (skills, title) => skills.find((skill) => normName(skill.title) === normName(title));

function matchSkillDps(title, skillsDps) {
  const key = normName(title);
  if (!key || !skillsDps?.length) return null;
  return skillsDps.find((entry) => normName(entry.name) === key || normName(entry.label) === key) ?? null;
}

function guideSkills(steps, guide) {
  return steps.filter((step) => step.kind === "skill" && (!guide || step.level <= guide.to))
    .map((step) => ({ ...step, level: Math.max(step.level, guide?.from ?? 1) }));
}

function compare(skill, previous) {
  const prior = skillFor(previous?.skills ?? [], skill.title);
  const before = prior?.supports ?? [];
  const removed = [...before];
  const added = [];
  const kept = [];
  for (const support of skill.supports) {
    const index = removed.findIndex((old) => old.name === support.name);
    if (index < 0) added.push(support);
    else kept.push(...removed.splice(index, 1));
  }
  return { skill, prior, before, added, kept, removed, changed: !prior || added.length > 0 || removed.length > 0 };
}

function milestones(level, skills, guide) {
  const ready = skills.filter((skill) => skill.level <= level);
  const upcoming = skills.filter((skill) => skill.level > level);
  const now = ready.filter((skill) => skill.level === level && !skillFor(guide?.previous?.skills ?? [], skill.title));
  const current = { level, skills: ready, guide, previous: guide?.previous, focus: now[0], count: now.length };
  if (upcoming.length) {
    const at = Math.min(...upcoming.map((skill) => skill.level));
    const due = upcoming.filter((skill) => skill.level <= at);
    return [current, { level: at, skills: due, guide, previous: guide?.previous, focus: due[0], count: due.length }];
  }
  const next = guide?.next;
  if (!next?.skills.length || next.from <= level) return [current, null];
  const planned = guideSkills(next.skills, next);
  const fresh = planned.filter((skill) => !skillFor(skills, skill.title));
  const delayed = fresh.find((skill) => skill.level > next.from);
  const focus = fresh.find((skill) => skill.level === next.from) ?? delayed;
  const due = planned.filter((skill) => skill.level <= next.from);
  if (focus && focus.level > next.from) due.push(focus);
  return [current, { level: next.from, skills: due, guide: next, previous: { ...guide, skills }, focus, delayed, transition: true }];
}

function summary(row, previous) {
  const { skill, prior, before, added, kept, removed, changed } = row;
  if (!prior) {
    const from = previous ? `New skill at ${skill.level}` : `Guide level ${skill.level}`;
    return [from, added.length ? `Link ${names(added)}` : previous ? "Add skill" : "No supports listed"];
  }
  const from = names(before) || "No supports";
  if (!changed) return [from, "Unchanged"];
  const action = !added.length ? `Remove ${names(removed)}` : removed.length ? names(added) : `Add ${names(added)}`;
  return [from, action, kept.length ? `Keep ${names(kept)}` : null];
}

function gemRow(row, target, linked, tile, pobCalc) {
  const { skill, prior, before, added, kept, changed } = row;
  const [from, action, hint] = summary(row, target.previous);
  const link = (gem) => tile(gem.artKey, "bolt", "jx-gem-link");
  const dpsEntry = matchSkillDps(skill.title, pobCalc?.skillsDps);
  const equipped = linked?.equippedSkills?.find((entry) => normName(entry.mainSkill) === normName(skill.title));
  const missingSet = new Set((equipped?.missingGuideSupports ?? []).map(normName));
  const group = (title, supports, missingList = []) => h("div", null, h("b", null, title),
    supports == null ? "Not in guide" : supports.length || missingList.length ? [
      ...supports.map((gem) => h("span", { class: "jx-gem-support" }, link(gem), gem.name)),
      ...missingList.map((name) => h("span", { class: "jx-gem-support jx-gem-missing" }, `+ ${name}`)),
    ] : "No supports listed");
  const dpsBadge = dpsEntry && dpsEntry.enabled !== false && dpsEntry.calculated !== false && finite(dpsEntry.combinedDps) && dpsEntry.combinedDps > 0
    ? h("span", { class: "jx-gem-dps" }, `${compact(dpsEntry.combinedDps)} DPS${finite(dpsEntry.dpsSharePct) && dpsEntry.dpsSharePct > 0 ? ` · ${Math.round(dpsEntry.dpsSharePct)}%` : ""}`)
    : null;
  const statsCol = dpsEntry
    ? h("div", { class: "jx-gem-stats" },
        h("b", null, "PoB2 live stats"),
        h("dl", null,
          dpsEntry.enabled === false
            ? h("div", null, h("dt", null, "Status"), h("dd", null, "Disabled"))
            : dpsEntry.calculated === false
              ? h("div", null, h("dt", null, "Status"), h("dd", null, "Calculation unavailable"))
              : [
                  h("div", null, h("dt", null, "Combined DPS"), h("dd", null, dpsEntry.combinedDps > 0 ? compact(dpsEntry.combinedDps) : "Utility")),
                  dpsEntry.combinedDps > 0 && h("div", null, h("dt", null, "Hit / DoT"), h("dd", null, `${compact(dpsEntry.hitDps)} / ${compact(dpsEntry.dotDps)}`)),
                  dpsEntry.combinedDps > 0 && h("div", null, h("dt", null, "Avg Hit"), h("dd", null, compact(dpsEntry.averageDamage))),
                  h("div", null, h("dt", null, "Speed"), h("dd", null, finite(dpsEntry.speed) ? `${dpsEntry.speed.toFixed(2)}/s` : "-")),
                  h("div", null, h("dt", null, "Crit"), h("dd", null, `${finite(dpsEntry.critChance) ? dpsEntry.critChance.toFixed(1) : "0.0"}%`)),
                  h("div", null, h("dt", null, "Mana"), h("dd", null, finite(dpsEntry.manaCost) ? String(Math.round(dpsEntry.manaCost)) : "0")),
                ]))
    : null;
  const guideSupports = skill.supports.map((gem) => ({
    ...gem,
    missing: missingSet.has(normName(gem.name)),
  }));
  const guideCol = h("div", null, h("b", null, guideName(target.guide)),
    guideSupports.length ? guideSupports.map((gem) =>
      h("span", { class: gem.missing ? "jx-gem-support jx-gem-missing" : "jx-gem-support" }, link(gem), gem.missing ? `${gem.name} (missing)` : gem.name)) : "No supports listed");
  return h("details", { class: "jx-gem-row" },
    h("summary", null,
      h("span", { class: "jx-gem-left" }, tile(skill.artKey, "bolt", "jx-gem-main"),
        h("span", null, h("b", null, skill.title), h("small", null, from))),
      arrow(),
      h("span", { class: "jx-gem-right", dataset: { tone: !changed ? "same" : !prior && target.previous ? "new" : "change" } },
        h("span", null, action, hint && h("small", null, hint)),
        h("span", { class: "jx-gem-right-meta" },
          dpsBadge,
          h("span", { class: "jx-gem-icons" }, (changed ? added : kept).map(link))))),
    h("div", { class: "jx-gem-compare" },
      target.previous && group(guideName(target.previous), prior && before),
      guideCol,
      equipped && group(
        linked.characterName ? `${linked.characterName} · Gear snapshot` : "Gear snapshot · PoB2",
        equipped.supports.map((name, idx) => ({ name, artKey: equipped.supportArtKeys?.[idx] ?? null })),
        equipped.missingGuideSupports ?? [],
      ),
      statsCol));
}

export function createGemJourney(tile, center) {
  const byId = (id) => document.getElementById(id);
  const head = byId("jx-guide-head");
  const compact = byId("jx-compact");
  const timeline = byId("jx-timeline");
  const compactBtn = byId("jx-compact-btn");
  const timelineBtn = byId("jx-timeline-btn");
  let timelineSelected = false;
  let signature;
  let selection;
  let preview;
  let all = false;

  function display() {
    const full = head.hidden || timelineSelected;
    compact.hidden = full;
    timeline.hidden = !full;
    compactBtn.setAttribute("aria-pressed", String(!full));
    timelineBtn.setAttribute("aria-pressed", String(full));
  }

  function showTimeline() {
    timelineSelected = !head.hidden;
    display();
    center();
  }

  timelineBtn.onclick = showTimeline;
  compactBtn.onclick = () => {
    timelineSelected = false;
    display();
  };

  function update(snap, game, pobCalc = null) {
    const { activeBuild: build, gemProgression: guide, run, linkedCharacter: linked } = snap;
    const skills = guideSkills(build?.steps ?? [], guide);
    head.hidden = !Number.isFinite(run.level) || !skills.length || (!snap.characterLoaded && (snap.characters?.length || !run.hasRealEvents));
    display();
    if (head.hidden) return;
    const art = game.stopById.get(run.areaId)?.artKey ?? run.areaArtKey ?? partForRun(game, run)?.artKey;
    const key = JSON.stringify([snap.activeCharacter, build.id, run.level]);
    const dpsSig = (pobCalc?.skillsDps ?? []).map((entry) => [entry.name, Math.round(entry.combinedDps), Math.round(entry.dpsSharePct)]);
    const nextSignature = JSON.stringify([key, run.levelSource, run.areaName, run.areaPart, art, build.name, skills, guide, linked?.characterName, linked?.fetchedTsMs, linked?.equippedSkills, pobCalc?.computedTsMs, dpsSig]);
    if (signature === nextSignature) return;
    signature = nextSignature;
    const [current, next] = milestones(run.level, skills, guide);
    if (selection !== key) {
      selection = key;
      preview = !!next && (!current.skills.length || (next.transition && run.level === guide.to));
      all = false;
      compact.scrollTop = 0;
    }
    preview = !!next && preview;
    byId("jx-guide-title").textContent = run.areaName ? [run.areaPart, run.areaName].filter(Boolean).join(" · ") : build.name;
    byId("jx-gear-source").textContent = linked?.equippedSkills?.length ? (linked.characterName ? `Gear snapshot · ${linked.characterName}` : "Gear snapshot · PoB2") : "Equipped gems unknown";

    const card = (point, title, subtitle) => h("button", { type: "button", class: "jx-gem-card", disabled: !next },
      point === current && art && h("img", { class: "jx-gem-scene", alt: "", src: `art/zones/${art}` }),
      h("span", { class: "jx-gem-level" }, String(point.level)),
      h("span", null, h("b", null, title), h("small", null, subtitle)),
      point.focus && tile(point.focus.artKey, "bolt", "jx-gem-main"));
    const label = (point) => point.focus.title + (point.count > 1 ? ` +${point.count - 1}` : "");
    const left = card(current, run.levelSource === "manual" ? "Current · Manual" : "Current",
      current.focus ? label(current) : guideName(guide));
    const right = next ? card(next, next.transition ? "Next guide" : "Next",
      next.delayed ? [next.focus !== next.delayed && label(next), `${next.delayed.title} at ${next.delayed.level}`].filter(Boolean).join(" · ")
        : next.focus ? label(next) : guideName(next.guide))
      : h("div", { class: "jx-gem-card" }, h("span", null, h("b", null, "Next"), h("small", null, "No later gems in guide")));
    const heading = h("strong");
    const changesBtn = h("button", { type: "button", class: "sd-btn sd-btn-sm" });
    const allBtn = h("button", { type: "button", class: "sd-btn sd-btn-sm" });
    const filters = h("div", { class: "sd-btn-group", role: "group", "aria-label": "Show gems" }, changesBtn, allBtn);
    const rows = h("div");
    function draw() {
      const target = preview ? next : current;
      const comparisons = target.skills.map((skill) => compare(skill, target.previous))
        .sort((a, b) => Number(b.skill.level === target.level) - Number(a.skill.level === target.level));
      const changes = comparisons.filter((row) => row.changed);
      const showAll = all || !changes.length || !target.previous;
      heading.textContent = preview && !next.transition ? `Level ${next.level} · ${guideName(guide)}` : guideName(target.guide);
      filters.hidden = !target.previous || !changes.length;
      changesBtn.textContent = `Changes ${changes.length}`;
      allBtn.textContent = `All ${comparisons.length}`;
      if (next) right.setAttribute("aria-pressed", String(preview));
      for (const [button, active] of [[left, !preview], [changesBtn, !showAll], [allBtn, showAll]]) {
        button.setAttribute("aria-pressed", String(active));
      }
      rows.replaceChildren(...(showAll ? comparisons : changes).map((row) => gemRow(row, target, linked, tile, pobCalc)));
      if (!comparisons.length) rows.append(h("p", { class: "pw-empty" }, "No guide gems at this level"));
    }
    left.onclick = () => { preview = false; draw(); };
    if (next) right.onclick = () => { preview = true; draw(); };
    changesBtn.onclick = () => { all = false; draw(); };
    allBtn.onclick = () => { all = true; draw(); };
    compact.replaceChildren(h("div", { class: "jx-gem-cards" }, left, arrow(), right),
      h("div", { class: "jx-gem-bar" }, heading, filters), rows);
    draw();
  }

  return { update, showTimeline };
}
