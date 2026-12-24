import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findHostPobRuntime, spawnWorkerInteractive, proofBuilds, gem } from "./pob-advisor.mjs";

const sections = ["passives", "refunds", "swaps", "runes", "anoints", "supports"];
const attr = (tag, key) => tag.match(new RegExp(" " + key + '="([^"]*)"'))?.[1];
const setAttr = (tag, key, value) =>
  tag
    .replace(new RegExp(" " + key + '="[^"]*"'), "")
    .replace(/^<\w+/, (head) => head + " " + key + '="' + value + '"');
const ids = (list) => (list || "").split(",").filter(Boolean).map(Number);
function activePart(xml, container, child, indexKey, change) {
  const id = attr(xml.match(new RegExp("<" + container + " [^>]*>"))?.[0] || "", indexKey) || "1";
  let index = 0,
    found = false;
  const result = xml.replace(new RegExp("<" + child + "\\b[^>]*>[\\s\\S]*?</" + child + ">", "g"), (part) => {
    index++;
    if ((attr(part.split(">")[0], "id") || String(index)) !== id) return part;
    found = true;
    return change(part);
  });
  assert(found, "missing " + child);
  return result;
}

function focusXml(xml, focus, support) {
  let group = 0,
    edited = false;
  const copy = activePart(xml, "Skills", "SkillSet", "activeSkillSet", (part) =>
    part.replace(/<Skill\b[^>]*>[\s\S]*?<\/Skill>/g, (skill) => {
      group++;
      skill = skill.replace(/^<Skill\b[^>]*>/, (tag) =>
        setAttr(tag, "includeInFullDPS", focus.includes(group)),
      );
      if (!support || Number(support[1]) !== group) return skill;
      let slot = 0;
      return skill.replace(/<Gem\b[^>]*\/>/g, (tag) => {
        if (++slot !== Number(support[2])) return tag;
        edited = true;
        if (!support[3]) return "";
        return gem(support[3].split("SkillGem").at(-1), support[4].replaceAll("&", "&amp;"));
      });
    }),
  );
  assert(!support || edited, "missing support");
  return copy;
}

function applyRow(xml, focus, row) {
  if (row.kind === "supports")
    return focusXml(
      xml,
      focus,
      [...row.id.split(":"), row.title].slice(0, row.id.startsWith("support-remove") ? 3 : 5),
    );
  if (row.kind === "anoints" || row.kind === "runes") {
    let itemId;
    activePart(xml, "Items", "ItemSet", "activeItemSet", (part) => {
      itemId = (part.match(/<Slot\b[^>]*>/g) || []).find(
        (tag) => attr(tag, "name") === (row.slot || "Amulet"),
      );
      return part;
    });
    const id = attr(itemId, "itemId");
    let edited = false;
    const copy = xml.replace(/<Item\b[^>]*>[\s\S]*?<\/Item>/g, (item) => {
      if (attr(item.split(">")[0], "id") !== id) return item;
      if (item.includes("{range:")) item = item.replace(/<ModRange\b[^>]*\/>/g, "");
      const value = row.title.replaceAll("&", "&amp;");
      if (row.kind === "anoints") {
        edited = true;
        if (/Allocates [^\r\n]+/.test(item)) return item.replace(/Allocates [^\r\n]+/, "Allocates " + value);
        return item.replace(
          /Implicits: (\d+)/,
          (_, n) => "Implicits: " + (+n + 1) + "\n{enchant}Allocates " + value,
        );
      }
      let socket = 0;
      const target = Number(row.id.split(":")[2]);
      const result = item.replace(/Rune: [^\r\n]*/g, (line) => {
        if (++socket !== target) return line;
        edited = true;
        return "Rune: " + value;
      });
      if (edited) return result;
      edited = true;
      return result.replace(
        /Sockets: [^\r\n]*/,
        (line) => line + "\nRune: None".repeat(target - socket - 1) + "\nRune: " + value,
      );
    });
    assert(edited, "missing equipped item");
    return copy;
  }
  return activePart(xml, "Tree", "Spec", "activeSpec", (part) => {
    if (row.weaponSet && !part.includes("<WeaponSet" + row.weaponSet + " "))
      part = part.replace("</Spec>", "<WeaponSet" + row.weaponSet + ' nodes=""/></Spec>');
    return part.replace(/<(Spec|WeaponSet\d)\b[^>]*>/g, (tag, name) => {
      const keep = ids(attr(tag, "nodes")).filter((id) => !row.removeNodes.includes(id));
      if (name === "Spec" || name === "WeaponSet" + row.weaponSet) keep.push(...row.addNodes);
      return setAttr(tag, "nodes", keep);
    });
  });
}
const pct = (a, b) => (a > 0 ? 100 * (b / a - 1) : 0);

function problems(before, after, row, primary, build, tree) {
  const errors = [];
  const old = before.adviceMeta,
    next = after.adviceMeta;
  const a = before.calc,
    b = after.calc;
  const expected = { ...old.allocatedNodes };
  const adds = row.kind === "passives" || row.kind === "swaps" ? row.addNodes : [];
  for (const id of row.removeNodes) delete expected[id];
  for (const id of adds) expected[id] = row.weaponSet || 0;
  if (next.allocatedNodes && JSON.stringify(expected) !== JSON.stringify(next.allocatedNodes))
    errors.push("allocation");
  const p = old.points,
    q = next.points;
  const modes = [1, 2, 3].map((i) => "weaponSet" + i + "Used");
  const max = (counts) => Math.max(...modes.map((key) => counts[key]));
  const count = (nodes) => nodes.filter((id) => tree[id]?.ascendancyName).length;
  const asc = count(adds) - count(row.removeNodes);
  const normal = (row.kind === "passives" ? row.points : row.kind === "refunds" ? -row.points : 0) - asc;
  if (
    q.used - p.used !== normal ||
    p.available - q.available !== normal ||
    q.ascendancyUsed + q.secondaryAscendancyUsed - p.ascendancyUsed - p.secondaryAscendancyUsed !== asc ||
    p.ascendancyAvailable - q.ascendancyAvailable !== q.ascendancyUsed - p.ascendancyUsed ||
    p.secondaryAscendancyAvailable - q.secondaryAscendancyAvailable !==
      q.secondaryAscendancyUsed - p.secondaryAscendancyUsed ||
    (row.needsPoints || 0) !== Math.max(0, normal - Math.max(0, p.available)) ||
    q.weaponSetAvailable - p.weaponSetAvailable !== max(p) - max(q) ||
    [p, q].some((counts) =>
      modes.some(
        (key, i) =>
          counts["weaponSet" + (i + 1) + "Free"] !==
          (i >= counts.weaponSetCount
            ? 0
            : Math.max(0, counts.weaponSetAvailable + max(counts) - counts[key])),
      ),
    ) ||
    (next.allocatedNodes &&
      modes.some((key, i) => q[key] !== Object.values(expected).filter((n) => n === i + 1).length))
  )
    errors.push("points");
  const req = { Str: "strength", Dex: "dexterity", Int: "intelligence" };
  for (const [key, value] of Object.entries(next.requirements || {})) {
    const stat = req[key.slice(0, 3)];
    if (value - b[stat] > Math.max(0, (old.requirements[key] || 0) - a[stat])) errors.push(key);
  }
  if (build === "dual" && b.weaponSet === 2 && b.dexterity < Math.min(163, a.dexterity)) errors.push("bow");
  if (
    b.spiritUnreserved < Math.min(0, a.spiritUnreserved) ||
    next.manaUnreserved < Math.min(0, old.manaUnreserved) ||
    next.lifeUnreserved < Math.min(1, old.lifeUnreserved)
  )
    errors.push("reservation");
  if (
    next.warnings?.some(
      (w) =>
        !old.warnings.includes(w) &&
        !/^You have \d+ Weapon set \d+ passives available$/.test(w) &&
        !(row.needsPoints && /too many passive points/.test(w)),
    )
  )
    errors.push("warning");
  if (row.removeNodes.includes(5227)) errors.push("Hit Recently");
  if (row.removeNodes.includes(11886) || row.removeNodes.includes(8916)) errors.push("stun");
  if (["Mana Burst", "Mana Flare", "Fiery Death"].includes(row.title)) errors.push("trigger");
  if (row.title === "Inexorable Critical") errors.push("timer");
  if (primary) {
    const natural = row.original ?? row;
    const metrics = { fullDps: natural.dpsPct, ehp: natural.ehpPct };
    const weakest = pct(smallestHit(a), smallestHit(b));
    if (Math.abs(weakest - natural.weakestHitPct) > 0.15) errors.push("smallest hit=" + weakest.toFixed(2));
    if (!row.original) {
      for (const [key, stat] of Object.entries({
        ...req,
        FireResist: "fireRes",
        ColdResist: "coldRes",
        LightningResist: "lightningRes",
        ChaosResist: "chaosRes",
      })) {
        const loss = Math.min(0, b[stat] - a[stat]);
        if (Math.abs(loss - (row.statLosses?.[key] || 0)) > 0.01) errors.push(stat + " loss=" + loss);
      }
    }
    for (const [name, val] of Object.entries(natural.maxHit))
      metrics[(name === "physical" ? "phys" : name) + "MaxHit"] = val;
    for (const [stat, claimed] of Object.entries(metrics)) {
      const change = pct(a[stat], b[stat]);
      if (!Number.isFinite(change) || Math.abs(change - claimed) > 0.15)
        errors.push(stat + "=" + change.toFixed(2) + "/" + claimed.toFixed(2));
    }
  }
  return errors;
}

async function send(w, req) {
  const reply = await w.send(req);
  if (!reply.ok) throw Error(reply.error || req.cmd);
  return reply;
}

function withOption(xml, id, value) {
  const input =
    '<Input name="' + id + '" ' + (typeof value === "boolean" ? "boolean" : "number") + '="' + value + '"/>';
  if (!xml.includes("<Config "))
    return xml.replace(
      "</PathOfBuilding2>",
      '<Config activeConfigSet="1"><ConfigSet id="1">' + input + "</ConfigSet></Config></PathOfBuilding2>",
    );
  return activePart(xml, "Config", "ConfigSet", "activeConfigSet", (part) =>
    part
      .replace(/<Input\b[^>]*\/>/g, (tag) => (attr(tag, "name") === id ? "" : tag))
      .replace("</ConfigSet>", input + "</ConfigSet>"),
  );
}

function adjacent(tree, nodes) {
  const out = new Set();
  for (const [id, n] of Object.entries(tree))
    for (const edge of n.connections || []) {
      if (nodes.has(+edge.id)) out.add(+id);
      if (nodes.has(+id)) out.add(+edge.id);
    }
  return [...out].filter((i) => !nodes.has(i) && tree[i] && !tree[i].ascendancyName);
}

function smallestHit(calc) {
  return Math.min(
    ...["phys", "fire", "cold", "lightning", "chaos"].map((key) => calc[key + "MaxHit"]).filter((n) => n > 0),
  );
}

function measured(before, after, weakest) {
  const hit = weakest === "physical" ? "physMaxHit" : weakest + "MaxHit";
  return {
    dpsPct: pct(before.fullDps, after.fullDps),
    ehpPct: pct(before.ehp, after.ehp),
    maxHit: { [weakest]: pct(before[hit], after[hit]) },
    weakestHitPct: pct(smallestHit(before), smallestHit(after)),
  };
}

async function optionGains(worker, base, xml, focus, row, id, values, weakest) {
  const gains = [];
  for (const value of values) {
    const copy = withOption(xml, id, value);
    const before = await send(worker, { ...base.args, xml: copy });
    const after = await send(worker, { ...base.args, xml: applyRow(copy, focus, row) });
    gains.push(measured(before.calc, after.calc, weakest));
  }
  return gains;
}

async function checkMissed({
  worker,
  build,
  bases,
  tree,
  xml,
  focus,
  section,
  raw,
  main,
  weakest,
  gain,
  score,
  full,
}) {
  const issues = [];
  const [base] = bases;
  const old = base.before.adviceMeta;
  if (section === "passives") {
    const shared = new Set(
      Object.entries(old.allocatedNodes)
        .filter(([, m]) => m === 0)
        .map(([id]) => +id),
    );
    const candidates = adjacent(tree, shared).filter(
      (id) =>
        !(id in old.allocatedNodes) &&
        tree[id].stats?.length &&
        !tree[id].isKeystone &&
        !tree[id].isJewelSocket &&
        tree[id].stats.every((s) =>
          /^(\+?\d+%? (increased|to) (maximum |Melee |Spell |Minion |Projectile |Physical |Attack |Elemental |Fire |Cold |Lightning )*(Damage|Life|Armour|Evasion Rating|Energy Shield|Cast Speed|Attack Speed|Speed|Intelligence|Dexterity|Strength)|Minions deal \d+% increased Damage)$/i.test(
            s,
          ),
        ) &&
        !main.some((r) => r.addNodes.length === 1 && r.addNodes.includes(id) && !r.weaponSet),
    );
    const seed = build.length * 173;
    const sample = candidates
      .sort((a, b) => ((a * 48271 + seed) % 65537) - ((b * 48271 + seed) % 65537))
      .slice(0, full ? 10 : 2);
    const trials = sample.map((id) => ({ addNodes: [id], weaponSet: 0 }));
    if (!trials.length) {
      const twoSteps = [];
      for (const id of adjacent(tree, shared).filter(
        (i) =>
          !(i in old.allocatedNodes) &&
          !tree[i].isJewelSocket &&
          !tree[i].isKeystone &&
          tree[i].stats?.length &&
          tree[i].stats.every((s) => /^\d+% increased [a-z ]+$/i.test(s)),
      )) {
        for (const last of adjacent(tree, new Set([id]))) {
          if (
            last in old.allocatedNodes ||
            !tree[last].stats?.length ||
            tree[last].isNotable ||
            !tree[last].stats.every((s) => /^\d+% increased [a-z ]+$/i.test(s))
          )
            continue;
          if (
            !raw.some(
              (row) => row.addNodes.length === 2 && row.addNodes.includes(last) && row.addNodes.includes(id),
            )
          )
            twoSteps.push({ addNodes: [id, last], weaponSet: 0 });
        }
      }
      trials.push(
        ...twoSteps
          .sort((a, b) => ((a.addNodes[1] * 48271 + seed) % 65537) - ((b.addNodes[1] * 48271 + seed) % 65537))
          .slice(0, 2),
      );
    }
    if (build === "dual") {
      const modes = old.allocatedNodes,
        set = base.args.weaponSet;
      const roots = new Set(
        Object.keys(modes)
          .filter((id) => !modes[id] || modes[id] === set)
          .map(Number),
      );
      if (set === 1 && !main.some((r) => r.weaponSet === 1 && r.points === 0 && r.addNodes.includes(35987)))
        issues.push(["0 missing free Blur"]);
      const neighbors = adjacent(tree, roots).filter((id) => !(id in modes));
      for (const target of [35987, 56651, 38895]) {
        const first = neighbors.includes(target)
          ? target
          : neighbors.find((i) => adjacent(tree, new Set([i])).includes(target));
        if (first && !main.some((r) => r.weaponSet === set && r.addNodes.includes(target)))
          trials.push({ addNodes: first === target ? [target] : [first, target], weaponSet: set });
      }
    }
    for (const trial of trials) {
      const row = { kind: section, removeNodes: [], ...trial };
      const changed = applyRow(xml, focus, row);
      const after = await send(worker, { ...base.args, xml: changed });
      const points = after.adviceMeta.points.used - old.points.used;
      const actual = { ...row, ...measured(base.before.calc, after.calc, weakest), points, needsPoints: 0 };
      if (
        points > old.points.available ||
        gain(actual) <= 0 ||
        problems(base.before, after, actual, false, build, tree).length
      )
        continue;
      let legal = true;
      for (const other of bases.slice(1)) {
        const edited = await send(worker, { ...other.args, xml: changed });
        if (problems(other.before, edited, actual, false, build, tree).length) legal = false;
      }
      if (!legal) continue;
      const fifth = main.filter((r) => !r.needsPoints && gain(r) > 0)[4];
      if (!fifth || score(actual) > score(fifth) + 0.001 || (row.weaponSet && points === 0))
        issues.push([
          row.weaponSet ? "0 missing free weapon-set path" : "3 missing affordable node",
          row.addNodes,
          points,
          gain(actual).toFixed(2),
        ]);
    }
    console.log(build, "unlisted changes checked", trials.length);
  }
  const cases = [];
  if (build === "melee" && section === "passives")
    cases.push([45363, "conditionEnemyHeavyStunned", [false, true]]);
  if (build === "melee" && section === "anoints") {
    const replacement = main.find(
      (row) =>
        row.replaces === "Bloodthirsty" && row.checkedOptions?.some((o) => o.id === "conditionLeeching"),
    );
    if (!replacement) issues.push(["1 missing measured replacement"]);
    else cases.push([replacement.title, "conditionLeeching", [false, true]]);
  }
  if (build === "caster" && section === "anoints") cases.push([44293, "conditionFullLife", [false, true]]);
  if (build === "dual" && section === "supports") cases.push(["Close Combat II", "enemyDistance", [5, 80]]);
  for (const [key, id, values] of cases) {
    const row = raw.find((r) =>
      typeof key === "number"
        ? r.addNodes.includes(key) && r.title.includes(tree[key].name)
        : r.title === key,
    );
    if (!row) {
      issues.push(["missing condition example", key]);
      continue;
    }
    const gs = await optionGains(worker, base, xml, focus, row, id, values, weakest);
    const low = Math.min(...gs.map(gain));
    console.log(
      build,
      row.title,
      id,
      gs.map((g) => gain(g).toFixed(2)),
    );
    if (id === "enemyDistance") {
      if (!row.conditional || Math.abs(gs[0].dpsPct - gs[1].dpsPct) < 0.1) issues.push(["2 distance", key]);
    } else if (low > 0.01 && (row.conditional || Math.abs(low - gain(row)) > 0.15))
      issues.push(["1 hidden guaranteed gain", key, low.toFixed(2)]);
  }
  return issues;
}

function sample(rows, full, seed) {
  if (full) return rows;
  const chosen = new Set(rows.slice(0, 2));
  if (rows.length > 2)
    chosen.add(rows[2 + (((Math.imul(seed, 1664525) + 1013904223) >>> 0) % (rows.length - 2))]);
  for (const target of ["Mana Burst", "Fiery Death", "Inexorable Critical", 5227, 11886, 34201, 42065]) {
    const row = rows.find(
      (r) => r.title === target || r.removeNodes.includes(target) || r.addNodes.includes(target),
    );
    if (row) chosen.add(row);
  }
  return [...chosen];
}

async function sectionRows(advice, buildToken, section) {
  const raw = [];
  let calcs = 0,
    cursor = 0,
    weakest,
    chunks = 0,
    firstRows,
    longest = 0;
  const start = performance.now();
  do {
    const t = performance.now();
    const { advice: chunk } = await send(advice, { cmd: "advise", section, buildToken, cursor });
    if (firstRows == null && chunk.rows.length) firstRows = Math.round(performance.now() - start);
    calcs += chunk.calcs;
    chunks++;
    longest = Math.max(longest, performance.now() - t);
    raw.push(...chunk.rows);
    weakest = chunk.baseline.weakest;
    cursor = chunk.done ? null : chunk.nextCursor;
  } while (cursor != null);
  const ms = Math.round(performance.now() - start);
  return { raw, weakest, ms, chunks, longest, calcs, firstRows };
}

function compareRows(fast, slow) {
  const byId = (rows) => new Map(rows.map((row) => [row.id, row]));
  const a = byId(fast),
    b = byId(slow);
  const different = [];
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id),
      y = b.get(id);
    if (!x || !y) different.push([id, x ? "fast only" : "slow only"]);
    else {
      const mismatches = Object.keys(x).filter(
        (k) => JSON.stringify(x[k], round) !== JSON.stringify(y[k], round),
      );
      if (mismatches.length) different.push([id, mismatches]);
    }
  }
  function round(k, v) {
    return typeof v === "number" ? Number(v.toFixed(5)) : v;
  }
  return different;
}

async function verifyBuild({
  cli,
  runtime,
  xml,
  build,
  full,
  focusSkills,
  slow,
  timeOnly,
  parity,
  weaponSet,
  sectionFilter,
}) {
  const advice = spawnWorkerInteractive(cli, runtime);
  const workers = Array.from(
    {
      length: timeOnly
        ? 0
        : build === "snapshot" && full
          ? process.argv.includes("--reserve-worker")
            ? 2
            : 3
          : 1,
    },
    () => spawnWorkerInteractive(cli, runtime),
  );
  const [verifier] = workers;
  let failed = 0;
  try {
    let skillGroup;
    if (weaponSet) {
      const initial = await send(advice, { cmd: "load", xml, weaponSet });
      const group = initial.calc.skillsDps
        .filter((g) => g.enabled && g.weaponSet === weaponSet)
        .sort((a, b) => b.combinedDps - a.combinedDps)[0];
      assert(group, "no skill for requested set");
      skillGroup = group.index;
      if (!focusSkills.length) focusSkills = [skillGroup];
    }
    const options = { cmd: "load", xml, adviceMode: true, focusSkills, slow, weaponSet, skillGroup };
    const load = await send(advice, options);
    const results = new Map();
    if (weaponSet) assert.equal(load.calc.weaponSet, weaponSet);
    const { buildToken, focusSkills: focus, treeVersion } = load.adviceMeta;
    if (build === "snapshot") console.log(load.adviceMeta.points);
    const tree = JSON.parse(
      fs.readFileSync(path.join(runtime, "TreeData", treeVersion, "tree.json"), "utf8"),
    ).nodes;
    const baseXml = focusXml(xml, focus);
    const sets = [load.calc.weaponSet];
    activePart(xml, "Items", "ItemSet", "activeItemSet", (part) => {
      for (const slot of part.match(/<Slot\b[^>]*>/g) || []) {
        if (!Number(attr(slot, "itemId")) || !/^Weapon [12]( Swap( 2)?)?$/.test(attr(slot, "name"))) continue;
        const ws = slot.includes(" Swap 2") ? 3 : slot.includes(" Swap") ? 2 : 1;
        if (!sets.includes(ws)) sets.push(ws);
      }
      return part;
    });
    const bases = [];
    if (verifier)
      for (const weaponSet of sets) {
        const skillGroup = load.calc.skillsDps.find((g) => g.weaponSet === weaponSet && g.enabled)?.index;
        const args = {
          cmd: "load",
          weaponSet,
          skillGroup: weaponSet === sets[0] ? load.calc.mainSocketGroup : skillGroup,
        };
        const before = await send(verifier, { ...args, xml: baseXml });
        assert(
          before.adviceMeta.allocatedNodes && before.adviceMeta.requirements && before.adviceMeta.warnings,
        );
        assert.equal(before.calc.weaponSet, weaponSet);
        bases.push({ args, before });
      }
    console.log(
      build,
      load.runtimeVersion,
      treeVersion,
      focus,
      bases.map(({ before: b }) => [
        b.calc.weaponSet,
        b.adviceMeta.points.used,
        b.calc.fullDps,
        b.calc.dexterity,
      ]),
    );
    const requested = sections.filter((name) => !sectionFilter || sectionFilter.includes(name));
    assert(requested.length, "no sections selected");
    let firstPage = 0;
    const altBases = new Map();
    let prefetched;
    for (const [index, section] of requested.entries()) {
      const { raw, weakest, ms, chunks, longest, calcs, firstRows } =
        prefetched ?? (await sectionRows(advice, buildToken, section));
      if (parity) results.set(section, raw);
      firstPage += ms;
      if (section === "passives") console.log(build, "first passive rows", firstRows, "ms");
      if (!sectionFilter && section === "runes") console.log(build, "first page", firstPage, "ms");
      const gain = (row) => row.dpsPct + 0.5 * (row.ehpPct + (row.weakestHitPct ?? row.maxHit[weakest] ?? 0));
      const score = (row) => gain(row) / Math.max(1, row.points);
      const ranked = raw
        .filter(
          (r) =>
            r.measured &&
            (section === "refunds" ||
              r.dpsPct > 1e-6 ||
              r.ehpPct + Math.max(...Object.values(r.maxHit)) > 1e-6),
        )
        .sort(
          (a, b) =>
            a.needsPoints - b.needsPoints ||
            score(b) - score(a) ||
            gain(b) - gain(a) ||
            a.points - b.points ||
            a.title.localeCompare(b.title) ||
            a.id.localeCompare(b.id),
        );
      const main = ranked.filter((r) => !r.conditional && !r.assumes.length);
      const conditional = !main.length && section === "anoints";
      const listed = conditional ? ranked.slice(0, 5) : main;
      if (build === "snapshot") {
        const seen = new Set();
        const display = listed
          .filter((r) => section === "refunds" || (gain(r) > 0 && !r.immunityLost.length))
          .filter((row) => {
            const keys =
              section === "refunds"
                ? row.removeNodes
                : section === "runes"
                  ? [row.id.replace(/:(Perfect |Lesser |Greater )/, ":")]
                  : [row.id];
            if (keys.some((k) => seen.has(k))) return false;
            keys.forEach((k) => seen.add(k));
            return true;
          });
        console.log(
          "shown",
          display.length,
          load.adviceMeta.focusNames,
          weakest,
          JSON.stringify(
            display
              .slice(0, 5)
              .map((r) => [
                r.title,
                r.slot,
                r.replaces,
                r.points,
                r.needsPoints,
                r.dpsPct.toFixed(2),
                r.ehpPct.toFixed(2),
                r.maxHit[weakest]?.toFixed(2),
                r.id,
                r.assumes.map((a) => a.text || a),
              ]),
          ),
        );
      }
      const chosen = timeOnly ? [] : sample(listed, full, 73 + sections.indexOf(section));
      const missed =
        verifier && build !== "snapshot"
          ? await checkMissed({
              worker: verifier,
              build,
              bases,
              tree,
              xml: baseXml,
              focus,
              section,
              raw,
              main,
              weakest,
              gain,
              score,
              full,
            })
          : [];
      failed += missed.length;
      if (missed.length) console.error(build, section, "missed", JSON.stringify(missed));
      const failures = [];
      const counts = {};
      const pendingRows = [...chosen];
      async function verifyRows(worker) {
        while (pendingRows.length) {
          const row = pendingRows.shift();
          const copy = applyRow(baseXml, focus, row);
          const errors = new Set();
          for (const { args, before } of bases) {
            const after = await send(worker, { ...args, xml: copy });
            assert.equal(after.calc.weaponSet, args.weaponSet);
            for (const problem of problems(before, after, row, args.weaponSet === sets[0], build, tree))
              errors.add(problem);
          }
          if (full && conditional) {
            for (const option of row.assumes.filter((o) => o.kind === "bool")) {
              const states = await optionGains(
                worker,
                bases[0],
                baseXml,
                focus,
                row,
                option.id,
                [false, true],
                weakest,
              );
              if (Math.abs(gain(states[Number(option.value)]) - gain(row)) > 0.15)
                errors.add("stated condition");
              console.log(
                build,
                row.id,
                option.id,
                "off/on",
                states.map((g) => gain(g).toFixed(2)),
              );
            }
          }
          if (full && row.checkedOptions?.length) {
            const results = [gain(row.original ?? row)];
            const tests = row.checkedOptions.map((o) => [o]);
            if (tests.length > 1) tests.push(row.checkedOptions);
            for (const options of tests) {
              const trial = options.reduce(
                (doc, option) => withOption(doc, option.id, !option.value),
                baseXml,
              );
              const { args } = bases[0];
              const key = options.map((o) => o.id).join(",");
              if (!altBases.has(key)) altBases.set(key, send(worker, { ...args, xml: trial }));
              const baseline = await altBases.get(key);
              const after = await send(worker, { ...args, xml: applyRow(trial, focus, row) });
              results.push(gain(measured(baseline.calc, after.calc, weakest)));
            }
            if (Math.abs(Math.min(...results) - gain(row)) > 0.15)
              errors.add("condition=" + results.map((n) => n.toFixed(2)).join("/"));
          }
          if (errors.size) {
            failures.push([row.id, row.title, ...errors]);
            for (const e of errors) counts[e.split("=")[0]] = (counts[e.split("=")[0]] || 0) + 1;
          }
        }
      }
      const next = requested[index + 1];
      [prefetched] = await Promise.all([
        next && !full && !timeOnly && build !== "snapshot"
          ? sectionRows(advice, buildToken, next)
          : undefined,
        ...workers.map(verifyRows),
      ]);
      failed += failures.length;
      console.log(
        build,
        section,
        failures.length + "/" + chosen.length,
        conditional ? "conditional examples, main" : "of",
        main.length,
        calcs + " calcs",
        ms + "ms",
        chunks + " chunks",
        Math.round(longest) + "ms max",
        JSON.stringify(counts),
        JSON.stringify(full ? failures : failures.slice(0, 3)),
      );
    }
    if (parity) {
      const reference = await send(advice, { ...options, slow: true });
      for (const [section, rows] of results) {
        const slowRun = await sectionRows(advice, reference.adviceMeta.buildToken, section);
        const diffs = compareRows(rows, slowRun.raw);
        console.log(
          build,
          section,
          "slow",
          slowRun.calcs + " calcs",
          slowRun.ms + "ms",
          diffs.length + " different of " + rows.length,
          JSON.stringify(diffs.slice(0, 4)),
        );
        failed += diffs.length;
      }
    }
  } finally {
    await Promise.all([advice.close(), ...workers.map((w) => w.close())]);
  }
  return failed;
}

export async function adviceProof({
  cli,
  file,
  full,
  focusSkills,
  slow,
  timeOnly,
  parity,
  only,
  weaponSet,
  sectionFilter,
}) {
  const runtime = findHostPobRuntime();
  if (!runtime) return console.log("skip advice proof (PoB2 unavailable)");
  const builds = file ? { snapshot: fs.readFileSync(file, "utf8") } : proofBuilds();
  const pending = Object.entries(builds).filter(([build]) => !only || build === only);
  assert(pending.length);
  const start = performance.now();
  async function lane() {
    let failed = 0;
    while (pending.length) {
      const [build, xml] = pending.shift();
      failed += await verifyBuild({
        cli,
        runtime,
        xml,
        build,
        full,
        focusSkills: focusSkills || (file || weaponSet ? [] : [1]),
        slow,
        timeOnly,
        parity,
        weaponSet,
        sectionFilter,
      });
    }
    return failed;
  }
  const failures = await Promise.all([lane(), lane()]);
  console.log("advice proof", Math.round(performance.now() - start) + "ms");
  assert.equal(
    failures.reduce((sum, count) => sum + count, 0),
    0,
    "rows that did not hold",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  await adviceProof({
    cli: option("--cli") || path.resolve("target/debug/wayofexile.exe"),
    file: option("--xml"),
    weaponSet: Number(option("--weapon-set")) || undefined,
    full: args.includes("--full"),
    focusSkills: option("--focus")?.split(",").map(Number),
    parity: args.includes("--parity"),
    slow: args.includes("--slow"),
    timeOnly: args.includes("--time-only"),
    only: option("--only"),
    sectionFilter: option("--sections")?.split(","),
  });
}
