import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findHostPobRuntime, spawnWorkerInteractive, syntheticBuildXml, baseItemsXml } from "./pob-advisor.mjs";

const sections = ["passives", "refunds", "swaps", "anoints", "runes", "supports"];
const attr = (tag, key) => tag.match(new RegExp(" " + key + '="([^"]*)"'))?.[1];
const setAttr = (tag, key, value) =>
  tag
    .replace(new RegExp(" " + key + '="[^"]*"'), "")
    .replace(/^<\w+/, (head) => head + " " + key + '="' + value + '"');
const ids = (list) => (list || "").split(",").filter(Boolean).map(Number);
const gem = (id, name, level = 1) =>
  '<Gem gemId="Metadata/Items/Gems/SkillGem' +
  id +
  '" variantId="' +
  id +
  '" nameSpec="' +
  name +
  '" level="' +
  level +
  '" quality="0" enabled="true" count="1"/>';

export function proofBuilds() {
  const staff = (weapon, mods, swap = false) =>
    baseItemsXml({
      amuletExtras: "Implicits: 0\n" + mods,
      extraItems: swap
        ? '<Item id="5">\nRarity: RARE\nPractice Bow\nGemini Bow\nSockets: S\nRune: Iron Rune\nImplicits: 0\n</Item>'
        : "",
      extraSlots: swap ? '<Slot name="Weapon 1 Swap" itemId="5"/>' : "",
    }).replace("Attuned Wand", weapon);
  const caster = {
    level: 90,
    className: "Sorceress",
    classId: 7,
    mainSkill: gem("Spark", "Spark", 20) + gem("ControlledDestructionSupport", "Controlled Destruction"),
    itemsXml: staff("Attuned Wand", "+160 to Intelligence\n+30 to Dexterity\n+30 to Strength"),
  };
  const ws1Nodes = [33053, 17726, 11826];
  const ws2Nodes = [61312, 21280, 28050, 63888, 35901];
  const dex = [1140, 15507, 48401, 10909, 16489, 48568, 26786, 42250, 16484, 18923, 24922, 34201];
  return {
    melee: syntheticBuildXml({
      level: 88,
      className: "Warrior",
      classId: 6,
      nodes: [
        47175, 3936, 13397, 1207, 38323, 6015, 35426, 48631, 22616, 51052, 22558, 20547, 33340, 51267, 11886,
        34412, 25915, 8916, 14654, 58295, 47263,
      ],
      strOverride: "13397,1207,38323,6015,35426,48631,22616,51052,22558,14654,58295,47263",
      intOverride: "",
      mainSkill: gem("Sunder", "Sunder", 20) + gem("BrutalitySupport", "Brutality I"),
      itemsXml: staff("Felled Greatclub", "+160 to Strength\n+50 to Dexterity\n+50 to Intelligence"),
    }),
    caster: syntheticBuildXml(caster),
    minion: syntheticBuildXml({
      ...caster,
      className: "Witch",
      classId: 1,
      mainSkill: gem("SkeletalArsonist", "Skeletal Arsonist", 18) + gem("MultishotSupportTwo", "Multishot II"),
      itemsXml: staff("Attuned Wand", "+160 to Intelligence\n+40 to Dexterity\n+40 to Strength\n+200 to Spirit"),
    }),
    dual: syntheticBuildXml({
      level: 89,
      className: "Huntress",
      classId: 8,
      nodes: [50459, 13828, ...dex, 46402, 50342, 5227, 30905, 64140, 3985, ...ws1Nodes, ...ws2Nodes],
      ws1Nodes,
      ws2Nodes,
      dexOverride: dex.join(","),
      intOverride: "",
      mainSkill: gem("LightningSpear", "Lightning Spear", 20) + gem("MultishotSupportTwo", "Multishot II"),
      extraSkills:
        '<Skill enabled="true" slot="Weapon 1 Swap" set1="false" set2="true" mainActiveSkill="1">' +
        gem("LightningArrow", "Lightning Arrow", 20) +
        "</Skill>",
      itemsXml: staff(
        "Grand Spear",
        "+90 to Dexterity\n+50 to Strength\n+50 to Intelligence\n+200 to Evasion Rating",
        true,
      ),
    }).replace('<Skill enabled="true"', '<Skill set1="true" set2="false" enabled="true"'),
  };
}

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
      skill = skill.replace(/^<Skill\b[^>]*>/, (tag) => setAttr(tag, "includeInFullDPS", focus.includes(group)));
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
      itemId = (part.match(/<Slot\b[^>]*>/g) || []).find((tag) => attr(tag, "name") === (row.slot || "Amulet"));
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
  return activePart(xml, "Tree", "Spec", "activeSpec", (part) =>
    part.replace(/<(Spec|WeaponSet\d)\b[^>]*>/g, (tag, name) => {
      const keep = ids(attr(tag, "nodes")).filter((id) => !row.removeNodes.includes(id));
      if (name === "Spec") keep.push(...row.addNodes);
      return setAttr(tag, "nodes", keep);
    }),
  );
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
  for (const id of adds) expected[id] = 0;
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
      (w) => !old.warnings.includes(w) && !(row.needsPoints && /too many passive points/.test(w)),
    )
  )
    errors.push("warning");
  if (row.removeNodes.includes(5227)) errors.push("Hit Recently");
  if (row.removeNodes.includes(11886) || row.removeNodes.includes(8916)) errors.push("stun");
  if (["Mana Burst", "Mana Flare", "Fiery Death"].includes(row.title)) errors.push("trigger");
  if (row.title === "Inexorable Critical") errors.push("timer");
  if (primary) {
    const metrics = { fullDps: row.dpsPct, ehp: row.ehpPct };
    for (const [name, val] of Object.entries(row.maxHit))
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

function sample(rows, full, seed) {
  if (full) return rows;
  const chosen = new Set(rows.slice(0, 2));
  if (rows.length > 2) chosen.add(rows[2 + (((Math.imul(seed, 1664525) + 1013904223) >>> 0) % (rows.length - 2))]);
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
    longest = 0;
  const start = performance.now();
  do {
    const t = performance.now();
    const { advice: chunk } = await send(advice, { cmd: "advise", section, buildToken, cursor });
    calcs += chunk.calcs;
    chunks++;
    longest = Math.max(longest, performance.now() - t);
    raw.push(...chunk.rows);
    weakest = chunk.baseline.weakest;
    cursor = chunk.done ? null : chunk.nextCursor;
  } while (cursor != null);
  const ms = Math.round(performance.now() - start);
  return { raw, weakest, ms, chunks, longest, calcs };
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
      const mismatches = Object.keys(x).filter((k) => JSON.stringify(x[k], round) !== JSON.stringify(y[k], round));
      if (mismatches.length) different.push([id, mismatches]);
    }
  }
  function round(k, v) {
    return typeof v === "number" ? Number(v.toFixed(5)) : v;
  }
  return different;
}

async function verifyBuild({ cli, runtime, xml, build, full, focusSkills, slow, timeOnly, parity, weaponSet }) {
  const advice = spawnWorkerInteractive(cli, runtime);
  const workers = Array.from({ length: timeOnly ? 0 : build === "snapshot" && full ? 3 : 1 }, () =>
    spawnWorkerInteractive(cli, runtime),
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
        assert(before.adviceMeta.allocatedNodes && before.adviceMeta.requirements && before.adviceMeta.warnings);
        assert.equal(before.calc.weaponSet, weaponSet);
        bases.push({ args, before });
      }
    console.log(
      build,
      load.runtimeVersion,
      treeVersion,
      focus,
      bases.map(({ before: b }) => [b.calc.weaponSet, b.adviceMeta.points.used, b.calc.fullDps, b.calc.dexterity]),
    );
    for (const section of sections) {
      const { raw, weakest, ms, chunks, longest, calcs } = await sectionRows(advice, buildToken, section);
      if (parity) results.set(section, raw);
      const gain = (row) => row.dpsPct + 0.5 * (row.ehpPct + (row.maxHit[weakest] || 0));
      const score = (row) => gain(row) / Math.max(1, row.points);
      const ranked = raw
        .filter(
          (r) =>
            r.measured &&
            (section === "refunds" || r.dpsPct > 1e-6 || r.ehpPct + Math.max(...Object.values(r.maxHit)) > 1e-6),
        )
        .sort(
          (a, b) =>
            score(b) - score(a) ||
            gain(b) - gain(a) ||
            a.points - b.points ||
            a.title.localeCompare(b.title) ||
            a.id.localeCompare(b.id),
        );
      const main = ranked.filter((r) => !r.conditional && !r.assumes.length);
      const conditional = !main.length && section === "anoints";
      const listed = conditional ? ranked.slice(0, 5) : main;
      if (build === "snapshot")
        console.log(
          load.adviceMeta.focusNames,
          weakest,
          JSON.stringify(
            listed
              .filter((r) => section === "refunds" || (gain(r) > 0 && !r.immunityLost.length))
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
                r.assumes,
              ]),
          ),
        );
      const chosen = timeOnly ? [] : sample(listed, full, 73 + sections.indexOf(section));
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
          if (errors.size) {
            failures.push([row.id, row.title, ...errors]);
            for (const e of errors) counts[e.split("=")[0]] = (counts[e.split("=")[0]] || 0) + 1;
          }
        }
      }
      await Promise.all(workers.map(verifyRows));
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

export async function adviceProof({ cli, file, full, focusSkills, slow, timeOnly, parity, only, weaponSet }) {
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
      });
    }
    return failed;
  }
  const failures = await Promise.all([lane(), lane()]);
  console.log("advice proof", Math.round(performance.now() - start) + "ms");
  assert.equal(failures.reduce((sum, count) => sum + count, 0), 0, "rows that did not hold");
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
  });
}
