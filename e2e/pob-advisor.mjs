import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SYNTHETIC_NODES = [
  54447, 4739, 22419, 18407, 47555, 39886, 56935, 57710,
  40783, 15358, 10320, 14548, 3443, 55180, 28544,
];

const TWO_SOCKET_NODES = [
  ...SYNTHETIC_NODES,
  34520, 55575, 58002, 55668, 41437, 57424, 54425, 36130,
];

const CI_NODES = [
  ...SYNTHETIC_NODES,
  34520, 55575, 58002, 55668, 25557, 4059, 10382, 48736, 61403, 56349,
];

const BM_ASC_NODES = [
  59822, 8415, 62388, 3165, 30071, 30117, 47442, 59342, 26282, 23416,
];

const GB_NODES = [
  47175, 3936, 13397, 1207, 38323, 22928, 27373, 16725, 54811,
  57703, 16845, 63114, 21387, 53719, 27082, 3446, 32349,
];

const SAD_BASE_NODES = [
  50459, 13828, 1140, 15507, 48401, 61312, 21280, 28050,
  63888, 35901, 27500, 11825, 47374, 18049,
];

export function baseItemsXml({
  wandExtras = "Sockets: S\nRune: Iron Rune",
  amuletExtras = "Implicits: 1\n+20 to Intelligence",
  amuletSuffix = "",
  helmetExtras = "Sockets: S\nRune: Desert Rune",
  extraItems = "",
  extraSlots = "",
  bodyRune = "",
} = {}) {
  const bodyXml = bodyRune
    ? `<Item id="4">
Rarity: RARE
Synthetic Plate
Twig Tunic
LevelReq: 1
Sockets: S
Rune: ${bodyRune}
Implicits: 0
+30 to maximum Life
    </Item>`
    : "";
  const bodySlot = bodyRune ? `<Slot name="Body Armour" itemId="4"/>` : "";
  return `<Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
Synthetic Rod
Attuned Wand
LevelReq: 1
${wandExtras}
Implicits: 0
20% increased Spell Damage
+30 to maximum Mana
    </Item>
    <Item id="2">
Rarity: RARE
Synthetic Charm
Lapis Amulet
LevelReq: 1
${amuletExtras}
+50 to maximum Life
+25% to Fire Resistance
${amuletSuffix}
    </Item>
    <Item id="3">
Rarity: RARE
Synthetic Vest
Twig Circlet
LevelReq: 1
${helmetExtras}
Implicits: 0
+40 to maximum Life
    </Item>
    ${bodyXml}
    ${extraItems}
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Amulet" itemId="2"/>
      <Slot name="Helmet" itemId="3"/>
      ${bodySlot}
      ${extraSlots}
    </ItemSet>
  </Items>`;
}

export function syntheticBuildXml({
  level = 60,
  className = "Witch",
  classId = 6,
  ascClassName = "None",
  ascClassId = 0,
  nodes = SYNTHETIC_NODES,
  ws1Nodes = [],
  ws2Nodes = [],
  intOverride = "22419,18407,47555,39886,56935,57710,40783",
  strOverride = "",
  dexOverride = "",
  extraSkills = "",
  mainSkill = `<Gem gemId="Metadata/Items/Gems/SkillGemIceNova" variantId="IceNova" nameSpec="Ice Nova" level="14" quality="0" enabled="true" count="1"/>
        <Gem gemId="Metadata/Items/Gems/SkillGemAddedColdDamageSupport" variantId="AddedColdDamageSupport" nameSpec="Cold Attunement" level="1" quality="0" enabled="true" count="1"/>`,
  mainSocketGroup = 1,
  configXml = "",
  itemsXml = baseItemsXml(),
} = {}) {
  const wsXml = [
    ws1Nodes.length ? `<WeaponSet1 nodes="${ws1Nodes.join(",")}"/>` : "",
    ws2Nodes.length ? `<WeaponSet2 nodes="${ws2Nodes.join(",")}"/>` : "",
  ].join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="${level}" targetVersion="0_1" className="${className}" ascendClassName="${ascClassName}" mainSocketGroup="${mainSocketGroup}"/>
  <Tree activeSpec="1">
    <Spec treeVersion="1_0" title="Advisor E2E" nodes="${nodes.join(",")}" classId="${classId}" ascendClassId="${ascClassId}">
      ${wsXml}
      <Overrides>
        <AttributeOverride strNodes="${strOverride}" dexNodes="${dexOverride}" intNodes="${intOverride}"/>
      </Overrides>
    </Spec>
  </Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1" includeInFullDPS="false">
        ${mainSkill}
      </Skill>
      ${extraSkills}
    </SkillSet>
  </Skills>
  ${itemsXml}
  ${configXml}
</PathOfBuilding2>
`;
}

function giantsBloodXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="80" targetVersion="0_1" className="Warrior" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1">
    <Spec treeVersion="1_0" title="GB E2E" nodes="${GB_NODES.join(",")}" classId="1" ascendClassId="0">
      <Overrides>
        <AttributeOverride strNodes="3936,13397,1207,38323,22928,27373,16725,54811,57703,16845,63114,21387,53719,27082,3446" dexNodes="" intNodes=""/>
      </Overrides>
    </Spec>
  </Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" mainActiveSkill="1" includeInFullDPS="false">
        <Gem gemId="Metadata/Items/Gems/SkillGemMaceStrike" variantId="MaceStrike" nameSpec="Mace Strike" level="10" quality="0" enabled="true" count="1"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
Big Bonk
Felled Greatclub
LevelReq: 1
Implicits: 0
+20 to Strength
    </Item>
    <Item id="2">
Rarity: RARE
Off Guard
Splintered Tower Shield
LevelReq: 1
Implicits: 0
+20 to maximum Life
    </Item>
    <Item id="3">
Rarity: RARE
Test Amulet
Amber Amulet
LevelReq: 1
Implicits: 1
+200 to Strength
+50 to maximum Life
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Weapon 2" itemId="2"/>
      <Slot name="Amulet" itemId="3"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>
`;
}

const SYNTHETIC_JEWEL = [
  "Item Class: Jewels",
  "Rarity: Rare",
  "Synthetic Spark",
  "Sapphire",
  "--------",
  "15% increased Spell Damage",
  "+10% to Cold Resistance",
  "",
].join("\n");

const LIMITED_JEWEL = [
  "Item Class: Jewels",
  "Rarity: Unique",
  "The Adorned",
  "Diamond",
  "--------",
  "Limited to: 1",
  "50% increased Effect of Jewel Socket Passive Skills containing Corrupted Magic Jewels",
  "",
].join("\n");

export const TEST_RING = [
  "Item Class: Rings",
  "Rarity: Rare",
  "Test Band",
  "Ruby Ring",
  "--------",
  "+30 to maximum Life",
  "+15% to Fire Resistance",
  "",
].join("\n");

export const gem = (id, name, level = 1) =>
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
  const staff = (weapon, mods, swap = false, anoint = "") =>
    baseItemsXml({
      amuletExtras: (anoint ? "Implicits: 1\n{enchant}Allocates " + anoint + "\n" : "Implicits: 0\n") + mods,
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
      itemsXml: staff("Felled Greatclub", "+160 to Strength\n+50 to Dexterity\n+50 to Intelligence", false, "Bloodthirsty"),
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

function makePrices() {
  const now = Date.now();
  const freshHour = new Date(now - 2 * 3600_000).toISOString();
  const staleHour = new Date(now - 48 * 3600_000).toISOString();
  return {
    league: "Synthetic",
    slug: "synthetic",
    hour: freshHour,
    divineInExalts: 100,
    items: {
      "Metadata/Items/Currency/DistilledEmotion1": { ex: 10, low: 10, high: 10, volume: 100, thin: false, hour: freshHour },
      "Metadata/Items/Currency/DistilledEmotion2": { ex: 10, low: 10, high: 10, volume: 100, thin: false, hour: freshHour },
      "Metadata/Items/Currency/DistilledEmotion3": { ex: 10, low: 10, high: 10, volume: 100, thin: false, hour: freshHour },
      "Metadata/Items/Currency/DistilledEmotion4": { ex: 0.01, low: 0.01, high: 0.01, volume: 1, thin: true, hour: freshHour },
      "Metadata/Items/Currency/DistilledEmotion5": { ex: 0.01, low: 0.01, high: 0.01, volume: 100, thin: false, hour: staleHour },
      "Metadata/Items/SoulCores/AmanamusGaze": { ex: 5, low: 5, high: 5, volume: 50, thin: false, hour: freshHour },
    },
  };
}

export function spawnWorkerInteractive(cli, runtime) {
  const proc = spawn(cli, ["pob-worker", "--runtime", runtime], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const queue = [];
  const closed = new Promise(resolve => proc.once("close", resolve));
  proc.on("close", code => {
    for (const {reject} of queue.splice(0)) reject(new Error("PoB2 worker exited " + code));
  });
  proc.stdout.setEncoding("utf8");
  proc.stderr.resume();
  proc.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line && queue.length) {
        const { resolve } = queue.shift();
        resolve(JSON.parse(line));
      }
    }
  });
  const send = (obj) => new Promise((resolve, reject) => {
    queue.push({ resolve, reject });
    proc.stdin.write(JSON.stringify(obj) + "\n");
  });
  const close = () => {
    proc.stdin.end();
    return closed;
  };
  return { send, close, pid: proc.pid };
}

export function findHostPobRuntime() {
  const hostRuntime = process.platform === "win32" && process.env.APPDATA
    ? path.join(process.env.APPDATA, "Path of Building Community (PoE2)")
    : "";
  if (
    hostRuntime
    && fs.existsSync(path.join(hostRuntime, "Launch.lua"))
    && fs.existsSync(path.join(hostRuntime, "lua51.dll"))
  ) {
    return hostRuntime;
  }
  return null;
}

function twoFocusXml() {
  return syntheticBuildXml({
    extraSkills: `<Skill enabled="true" slot="Weapon 1" mainActiveSkill="1" includeInFullDPS="false">
        <Gem gemId="Metadata/Items/Gems/SkillGemSpark" variantId="Spark" nameSpec="Spark" level="14" quality="0" enabled="true" count="1"/>
        <Gem gemId="Metadata/Items/Gems/SkillGemAddedColdDamageSupport" variantId="AddedColdDamageSupport" nameSpec="Cold Attunement" level="1" quality="0" enabled="true" count="1"/>
      </Skill>`,
  });
}

export async function pobAdvisorChecks({ ctx, check, runCli, expectEqual, expectTrue }) {
  const runtime = findHostPobRuntime();
  if (!runtime) {
    process.stdout.write("skip PoB2 advisor CLI checks (no local PoB2 runtime found)\n");
    return;
  }

  const dir = path.join(ctx.root, "cli-pob-advisor");
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, content) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content);
    return p;
  };

  const xmlPath = write("synthetic.xml", syntheticBuildXml());
  const xmlLowLvl = write("low-level.xml", syntheticBuildXml({ level: 16 }));
  const xmlTwoFocus = write("two-focus.xml", twoFocusXml());
  const xmlBloodMage = write("blood-mage.xml", syntheticBuildXml({
    ascClassName: "Blood Mage",
    ascClassId: 2,
    nodes: [...SYNTHETIC_NODES, ...BM_ASC_NODES],
  }));
  const xmlWs = write("weapon-set.xml", syntheticBuildXml({
    nodes: [...SYNTHETIC_NODES, 34520],
    ws1Nodes: [28544],
    ws2Nodes: [34520],
  }));
  const xmlCorrupt = write("corrupt-amulet.xml", syntheticBuildXml({
    itemsXml: baseItemsXml({ amuletSuffix: "Corrupted" }),
  }));
  const xmlImplicitAnoint = write("implicit-anoint.xml", syntheticBuildXml({
    itemsXml: baseItemsXml({
      amuletExtras: "Implicits: 2\n+20 to Intelligence\nAllocates Against the Elements",
    }),
  }));
  const xmlSocketBound = write("socket-bound.xml", syntheticBuildXml({
    itemsXml: baseItemsXml({
      helmetExtras: "Sockets: S\nRune: Atziri's Soul Core of Devotion",
    }),
  }));
  const xmlAugLimit = write("aug-limit.xml", syntheticBuildXml({
    itemsXml: baseItemsXml({
      helmetExtras: "Sockets: S\nRune: Kurgal's Gaze",
      bodyRune: "Iron Rune",
    }),
  }));
  const xmlLineage = write("lineage.xml", syntheticBuildXml({
    extraSkills: `<Skill enabled="true" slot="Weapon 1" mainActiveSkill="1" includeInFullDPS="false">
        <Gem gemId="Metadata/Items/Gems/SkillGemSpark" variantId="Spark" nameSpec="Spark" level="14" quality="0" enabled="true" count="1"/>
        <Gem gemId="Metadata/Items/Gems/SkillGemDiallasDesireSupport" variantId="DiallasDesireSupport" nameSpec="Dialla's Desire" level="1" quality="0" enabled="true" count="1"/>
      </Skill>`,
  }));
  const xmlCi = write("ci.xml", syntheticBuildXml({ nodes: CI_NODES }));
  const xmlGb = write("giants-blood.xml", giantsBloodXml());
  const xmlSad = write("stand-and-deliver.xml", syntheticBuildXml({
    className: "Ranger",
    classId: 2,
    nodes: SAD_BASE_NODES,
    intOverride: "",
    dexOverride: "13828,1140,15507,48401,61312,21280,28050,63888,35901,27500,11825,47374,18049",
    mainSkill: `<Gem gemId="Metadata/Items/Gems/SkillGemSpark" variantId="Spark" nameSpec="Spark" level="14" quality="0" enabled="true" count="1"/>`,
    itemsXml: baseItemsXml({
      amuletExtras: "Implicits: 1\n+150 to Intelligence",
    }),
  }));
  const xmlTwoSockets = write("two-sockets.xml", syntheticBuildXml({
    nodes: TWO_SOCKET_NODES,
    itemsXml: baseItemsXml({
      extraItems: `<Item id="10">
Rarity: UNIQUE
The Adorned
Diamond
Limited to: 1
Implicits: 0
50% increased Effect of Jewel Socket Passive Skills containing Corrupted Magic Jewels
      </Item>`,
      extraSlots: `<Slot name="Jewel 28544" itemId="10"/>`,
    }),
  }));
  const jewelPath = write("jewel.txt", SYNTHETIC_JEWEL);
  const limitedJewelPath = write("limited-jewel.txt", LIMITED_JEWEL);
  const ringPath = write("ring.txt", TEST_RING);
  const pricesPath = write("prices.json", JSON.stringify(makePrices()));

  const runAdvise = async (xml, section, extra = []) => {
    const run = await runCli(ctx.cli, [
      "pob-advise",
      "--xml", xml,
      "--section", section,
      "--runtime", runtime,
      "--json",
      ...extra,
    ]);
    expectEqual(`pob-advise ${path.basename(xml)} ${section} exit (stderr ${run.err.trim()})`, run.code, 0);
    return JSON.parse(run.out);
  };

  await check("cli: pob-advise evaluates all 6 sections with real calcs, legality, prices, and honest grouping", async () => {
    const passives = await runAdvise(xmlPath, "passives", ["--objective", "damage"]);
    expectTrue("passives has runtimeVersion and treeVersion", Boolean(passives.advice.runtimeVersion && passives.advice.treeVersion));
    expectTrue("passives evaluated >= 1 candidate", passives.totalCalcs >= 1);
    expectTrue("passives baseline dps > 0", passives.advice.baseline.dps > 0);
    expectTrue("passives points marked estimated", passives.advice.points.estimated === true);
    expectTrue("passives returns conditions", Array.isArray(passives.advice.conditions) && passives.advice.conditions.length > 0);
    expectTrue("passives returns positive damage upgrades", passives.advice.rows.length > 0 && passives.advice.rows.every((r) => r.dpsPct > 0 && !r.conditional && r.measured));
    expectTrue("passives maxChunkMs <= 2000", passives.maxChunkMs <= 2000);
    expectTrue("passives default focus includes group 1", passives.advice.focusSkills.includes(1));

    const refunds = await runAdvise(xmlCi, "refunds", ["--objective", "damage"]);
    expectTrue("refunds evaluated >= 1 candidate", refunds.totalCalcs >= 1);
    expectTrue("refunds rows are measured and removable", refunds.advice.rows.length > 0 && refunds.advice.rows.every((r) => r.removeNodes.length > 0 && r.measured));
    expectTrue("unmeasured refunds are not in main rows", refunds.advice.unmeasuredRows.every((r) => !r.measured));
    const short = await runAdvise(xmlPath, "refunds", ["--objective", "damage"]);
    expectTrue("existing Intelligence shortfall blocks every refund through an attribute node",
      !short.advice.rows.length && short.advice.unmeasuredRows.length > 0 &&
      short.advice.unmeasuredRows.every((r) => !r.removeNodes.includes(40783)));

    const swaps = await runAdvise(xmlPath, "swaps", ["--objective", "damage"]);
    expectTrue("swaps evaluated >= 1 candidate", swaps.totalCalcs >= 1);
    expectTrue("swaps returns neutral point swaps", swaps.advice.rows.every((r) => r.addNodes.length === r.removeNodes.length && r.dpsPct > 0));

    const anoints = await runAdvise(xmlPath, "anoints", ["--objective", "damage", "--prices", pricesPath]);
    expectTrue("anoints evaluated >= 1 candidate", anoints.totalCalcs >= 1);
    expectTrue("anoints returns rows with emotion metadata ids", anoints.advice.rows.length > 0 && anoints.advice.rows.some((r) => r.cost.length > 0 && r.cost[0].itemId.startsWith("Metadata/Items/Currency/")));
    await check("cli: round 3 rule 7 ranks by gain with a small penalty for thin or stale prices", async () => {
      const rows = anoints.advice.rows;
      assert(rows.some((r) => r.priceThin || r.priceStale));
      for (const [index, row] of rows.entries()) {
        assert.equal(row.scoreUnit, "pct");
        assert(Math.abs(row.score - row.dpsPct * (row.priceThin || row.priceStale ? 0.95 : 1)) < 1e-6);
        if (index) assert(rows[index - 1].score >= row.score);
      }
    });

    const runes = await runAdvise(xmlPath, "runes", ["--objective", "damage", "--prices", pricesPath]);
    await check("cli: round 3 rule 4 groups rune tiers, intersecting refunds and longer paths", async () => {
      const options = runes.advice.rows.flatMap((r) => r.alternatives || []);
      assert(options.length > 0);
      const family = (r) => r.id.replace(/:(Lesser |Greater |Perfect )/, ":");
      assert.equal(new Set(runes.advice.rows.map(family)).size, runes.advice.rows.length);
      for (const r of runes.advice.rows) {
        for (const option of r.alternatives || []) assert.equal(family(r), family(option));
      }
      const removed = refunds.advice.rows.flatMap((r) => r.removeNodes);
      assert.equal(new Set(removed).size, removed.length);
      assert(refunds.advice.rows.every((r) => r.removeNodes.length <= 12 && !/ \+\d+$/.test(r.title)));
      const dual = await runAdvise(write("spear.xml", proofBuilds().dual), "passives", ["--objective", "damage"]);
      const { weaponSetCount, weaponSet1Free, weaponSet2Free, weaponSet3Free } = dual.advice.points;
      assert.equal(weaponSetCount, 2);
      assert.equal(weaponSet1Free - weaponSet2Free, 2);
      assert.equal(weaponSet3Free, 0);
      assert(dual.advice.rows.some((r) => r.title.startsWith("Weapon set 1") && r.points === 0));
      const longer = dual.advice.rows.find((r) => r.extends && r.title.includes("Lightning Rod"));
      assert(longer && longer.detail.includes("Beyond") && longer.detail.includes("DPS"));
      assert(
        dual.advice.rows.some(
          (r) => r.id === longer.extends && r.addNodes.every((n) => longer.addNodes.includes(n)),
        ),
      );
      assert(dual.advice.rows.every((r, i, rows) => !i || rows[i - 1].needsPoints <= r.needsPoints));
    });
    expectTrue("runes evaluated >= 1 candidate", runes.totalCalcs >= 1);
    expectTrue("runes omit inactive Bonded lines", runes.advice.rows.every((r) => !String(r.detail || "").includes("Bonded:")));
    expectTrue("runes resolve GameData Metadata ids", runes.advice.rows.some((r) => r.cost.length > 0 && r.cost[0].itemId.startsWith("Metadata/")));
    expectTrue("runes with Runic Ward go to conditionalRows", runes.advice.conditionalRows.every((r) => r.assumes.length > 0));

    const supports = await runAdvise(xmlPath, "supports", ["--objective", "damage", "--focus", "1"]);
    expectTrue("supports evaluated >= 1 candidate (E-R2-17)", supports.totalCalcs >= 1);
    expectTrue("supports exclude legacy gems", ![...supports.advice.rows, ...supports.advice.conditionalRows].some((r) => r.title === "Shock Conduction II" || r.title === "Overextend"));
    expectTrue("supports conditional rows name assumptions", supports.advice.conditionalRows.every((r) => r.assumes.length > 0));
    expectTrue("supports maxChunkMs <= 2000", supports.maxChunkMs <= 2000);
  });

  await workerCases({ cli: ctx.cli, runtime, check, twoFocus: fs.readFileSync(xmlTwoFocus, "utf8") });

  await check("cli: engine 7 treats unknown price age and invalid files as untrusted", async () => {
    const prices = makePrices();
    prices.hour = "yesterday";
    for (const entry of Object.values(prices.items)) delete entry.hour;
    const unknown = await runAdvise(xmlPath, "anoints", [
      "--prices",
      write("unknown.json", JSON.stringify(prices)),
    ]);
    assert(unknown.advice.rows.some((r) => r.priceStale && r.priceNote === "Price age unknown"));
    assert(!unknown.advice.rows.some((r) => r.scoreUnit === "pct_per_ex"));
    const invalid = await runAdvise(xmlPath, "anoints", ["--prices", write("invalid.json", "{")]);
    assert(invalid.advice.rows.length && invalid.advice.rows.every((r) => !r.priceEx));
  });

  await check("cli: worker state, build-token cursors, failed-load recovery, and cursor replay", async () => {
    const w = spawnWorkerInteractive(ctx.cli, runtime);
    try {
      const l1 = await w.send({
        cmd: "load",
        xml: fs.readFileSync(xmlPath, "utf8"),
        source: "buildA",
        adviceMode: true,
      });
      expectTrue("load1 ok with buildToken", l1.ok && Boolean(l1.adviceMeta?.buildToken));
      const tok1 = l1.adviceMeta.buildToken;

      const a1 = await w.send({ cmd: "advise", section: "passives", cursor: 0, buildToken: tok1 });
      expectTrue("advise1 ok with matching token", a1.ok && a1.advice.buildToken === tok1);

      const a1Repeat = await w.send({ cmd: "advise", section: "passives", cursor: 0, buildToken: tok1 });
      expectTrue("repeat cursor 0 returns identical row count", a1Repeat.ok && a1Repeat.advice.rows.length === a1.advice.rows.length);

      const aBogus = await w.send({ cmd: "advise", section: "passives", cursor: 9999, buildToken: tok1 });
      expectTrue("unissued cursor rejected", !aBogus.ok && String(aBogus.error).includes("stale cursor"));

      const l2 = await w.send({
        cmd: "load",
        xml: fs.readFileSync(xmlTwoFocus, "utf8"),
        source: "buildB",
        adviceMode: true,
      });
      const tok2 = l2.adviceMeta.buildToken;
      expectTrue("load2 issued new buildToken", l2.ok && tok2 !== tok1);

      const staleTok = await w.send({ cmd: "advise", section: "passives", cursor: 0, buildToken: tok1 });
      expectTrue("old buildToken rejected", !staleTok.ok && String(staleTok.error).includes("stale cursor"));

      const uncachedNonZero = await w.send({ cmd: "advise", section: "passives", cursor: 5, buildToken: tok2 });
      expectTrue("non-zero cursor without section cache rejected", !uncachedNonZero.ok && String(uncachedNonZero.error).includes("stale cursor"));

      const badLoad = await w.send({ cmd: "load", xml: "this is not xml", source: "broken", adviceMode: true });
      expectTrue("broken load fails", !badLoad.ok);
      const afterFail = await w.send({ cmd: "advise", section: "passives", cursor: 0, buildToken: tok2 });
      expectTrue("refused load keeps the previous token usable", afterFail.ok);

      await w.send({ cmd: "quit" });
    } finally {
      await w.close();
    }
  });

  await check("cli: plain pob-calc does not flag includeInFullDPS or switch metric to Full DPS", async () => {
    const run = await runCli(ctx.cli, [
      "pob-calc",
      "--xml", xmlTwoFocus,
      "--skill-group", "2",
      "--compare", ringPath,
      "--json",
    ]);
    expectEqual(`pob-calc exit (stderr ${run.err.trim()})`, run.code, 0);
    const out = JSON.parse(run.out);
    expectEqual("plain load fullDps stays 0", out.calc.fullDps, 0);
    expectEqual("plain load uses Combined DPS", out.calc.dpsMetricLabel, "Combined DPS");
    expectEqual("compare uses Combined DPS", out.compare.dpsMetricLabel, "Combined DPS");
  });

  await check("cli: engine 5 falls back from stale focus and ignores mistyped conditions", async () => {
    const w = spawnWorkerInteractive(ctx.cli, runtime);
    try {
      const result = await w.send({
        cmd: "load",
        xml: syntheticBuildXml(),
        adviceMode: true,
        focusSkills: [99],
        conditions: { multiplierRage: true, enemyDistance: true, noSuchSetting: 1 },
      });
      assert(result.ok, result.error);
      assert.deepEqual(result.adviceMeta.focusSkills, [1]);
      assert.deepEqual(result.adviceMeta.rejectedFocusSkills, [99]);
      assert.deepEqual(result.adviceMeta.rejectedConditions, ["enemyDistance", "multiplierRage", "noSuchSetting"]);
    } finally {
      await w.close();
    }

    const partial = await runAdvise(xmlPath, "supports", ["--focus", "1,99"]);
    expectTrue("partial invalid focus keeps valid group 1", partial.advice.focusSkills.includes(1));
    expectTrue(
      "partial invalid focus reports rejected [99]",
      (partial.advice.rejectedFocusSkills || []).includes(99),
    );
  });

  await check("cli: legality rules (budgets, ascendancy, weapon set, level, socket-bound, augment limit, lineage, corrupt, Giant's Blood)", async () => {
    const low = await runAdvise(xmlLowLvl, "runes", ["--objective", "damage"]);
    expectEqual("level 16 ascendancyAvailable is 0", low.advice.points.ascendancyAvailable, 0);
    expectTrue("level 16 available points uses 4 quest points (not 24)", low.advice.points.available <= 6);
    expectTrue("level 16 offers no level 30+ Perfect/Greater runes", !low.advice.rows.some((r) => /Perfect|Greater/.test(r.title)));

    const bm = await runAdvise(xmlBloodMage, "passives", ["--objective", "damage"]);
    expectEqual("Blood Mage ascendancyAvailable is 0", bm.advice.points.ascendancyAvailable, 0);
    expectTrue("Blood Mage offers no Blood Mage notables when 8/8 used", ![...bm.advice.rows, ...bm.advice.conditionalRows].some((r) => /Blood Mage/.test(r.detail)));

    const wsRef = await runAdvise(xmlWs, "refunds", ["--objective", "damage"]);
    expectTrue("weapon set refunds return usable points", [...wsRef.advice.rows, ...wsRef.advice.unmeasuredRows].every(r => r.points > 0 && !(r.removeNodes.length === 1 && r.removeNodes.includes(34520))));
    const wsSwaps = await runAdvise(xmlWs, "swaps", ["--objective", "damage"]);
    expectTrue("weapon set node is not swapped for a normal node", !wsSwaps.advice.rows.some((r) => !r.weaponSet && r.removeNodes.includes(34520)));

    const corrupt = await runAdvise(xmlCorrupt, "anoints", ["--objective", "damage"]);
    expectEqual("corrupted amulet has 0 anoint rows", corrupt.advice.rows.length, 0);
    expectTrue("corrupted amulet explains why", String(corrupt.advice.sectionNote || "").includes("corrupted"));

    const impl = await runAdvise(xmlImplicitAnoint, "anoints", ["--objective", "damage"]);
    expectTrue("implicit anoint fills replaces", impl.advice.rows.length > 0 && impl.advice.rows.every((r) => r.replaces === "Against the Elements"));

    const sb = await runAdvise(xmlSocketBound, "runes", ["--objective", "damage"]);
    expectTrue("socket-bound helmet rune is not offered for replacement", ![...sb.advice.rows, ...sb.advice.conditionalRows].some((r) => r.slot === "Helmet"));

    const aug = await runAdvise(xmlAugLimit, "runes", ["--objective", "damage"]);
    expectTrue("AncientAugment limitId blocks Amanamu's Gaze in another slot", ![...aug.advice.rows, ...aug.advice.conditionalRows].some((r) => r.title === "Amanamu's Gaze"));

    const lin = await runAdvise(xmlLineage, "supports", ["--focus", "1"]);
    expectTrue("Dialla's Desire already in group 2 is blocked in group 1", ![...lin.advice.rows, ...lin.advice.conditionalRows].some((r) => r.title === "Dialla's Desire"));

    const gb = await runAdvise(xmlGb, "refunds", ["--objective", "damage"]);
    expectTrue("refunding Giant's Blood with 2H+Shield is dropped", ![...gb.advice.rows, ...gb.advice.unmeasuredRows].some((r) => r.removeNodes.includes(32349)));
  });

  await check("cli: Chaos Inoculation immunity, unset Stand and Deliver condition, and disabled condition stays false", async () => {
    const ci = await runAdvise(xmlCi, "refunds", ["--objective", "balanced"]);
    expectTrue("CI baseline marks chaos immune", (ci.advice.baseline.immune || []).includes("chaos"));
    expectTrue("CI weakest max hit is not chaos", ci.advice.baseline.weakest !== "chaos");
    const ciRef = [...ci.advice.rows, ...ci.advice.unmeasuredRows].find((r) => r.removeNodes.includes(56349));
    if (ciRef) {
      expectTrue("refunding CI marks chaos immunityLost", (ciRef.immunityLost || []).includes("chaos"));
    }

    const sad = await runAdvise(xmlSad, "passives", ["--objective", "damage"]);
    const sadRow = sad.advice.conditionalRows.find((r) => r.title === "Stand and Deliver");
    expectTrue("Stand and Deliver is separated into conditionalRows", Boolean(sadRow));
    expectTrue("Stand and Deliver names Distance to enemy assumption", Boolean(sadRow && sadRow.assumes.some((a) => /distance to enemy/i.test(a.text))));
    expectTrue("Stand and Deliver not in main rows", !sad.advice.rows.some((r) => r.title === "Stand and Deliver"));

    const w = spawnWorkerInteractive(ctx.cli, runtime);
    try {
      const l = await w.send({
        cmd: "load",
        xml: fs.readFileSync(xmlPath, "utf8"),
        source: "condTest",
        adviceMode: true,
        conditions: { usePowerCharges: false },
      });
      const cond = (l.adviceMeta?.conditions || []).find((c) => c.id === "usePowerCharges");
      if (cond) {
        expectEqual("disabled bool condition stays false", cond.value, false);
      }
      await w.send({ cmd: "quit" });
    } finally {
      await w.close();
    }
  });

  await check("cli: fast path matches --slow across all 6 sections on synthetic build", async () => {
    for (const section of ["passives", "refunds", "swaps", "anoints", "runes", "supports"]) {
      const fast = await runAdvise(xmlPath, section, ["--objective", "balanced"]);
      const slow = await runAdvise(xmlPath, section, ["--objective", "balanced", "--slow"]);
      expectEqual(`equiv ${section} row count`, fast.advice.rows.length, slow.advice.rows.length);
      for (let i = 0; i < Math.min(fast.advice.rows.length, slow.advice.rows.length); i++) {
        const f = fast.advice.rows[i];
        const s = slow.advice.rows[i];
        expectEqual(`equiv ${section}[${i}] id`, f.id, s.id);
        expectTrue(`equiv ${section}[${i}] dpsPct`, Math.abs(f.dpsPct - s.dpsPct) < 1e-4);
        expectTrue(`equiv ${section}[${i}] ehpPct`, Math.abs(f.ehpPct - s.ehpPct) < 1e-4);
      }
    }
  });

  await check("cli: pob-calc --compare evaluates jewel against allocated empty jewel socket and respects jewel limit", async () => {
    const run = await runCli(ctx.cli, [
      "pob-calc",
      "--xml", xmlPath,
      "--runtime", runtime,
      "--compare", jewelPath,
      "--json",
    ]);
    expectEqual(`pob-calc jewel exit (stderr ${run.err.trim()})`, run.code, 0);
    const out = JSON.parse(run.out);
    expectTrue("compare chose Jewel socket", String(out.compare?.slot ?? "").startsWith("Jewel"));
    expectTrue("jewel compare shows positive dps delta", (out.compare?.dpsDeltaPct ?? 0) > 0);

    const limRun = await runCli(ctx.cli, [
      "pob-calc",
      "--xml", xmlTwoSockets,
      "--runtime", runtime,
      "--compare", limitedJewelPath,
      "--json",
    ]);
    expectEqual(`pob-calc limited jewel exit (stderr ${limRun.err.trim()})`, limRun.code, 0);
    const limOut = JSON.parse(limRun.out);
    expectEqual("limited jewel compares only against existing copy socket", limOut.compare?.slot, "Jewel 28544");
  });
}


export async function workerCases({ cli, runtime, check, twoFocus, rounds = 1 }) {
  const w = spawnWorkerInteractive(cli, runtime);
  const xml = syntheticBuildXml();
  const request = async (cmd, args) => {
    const response = await w.send({ cmd, ...args });
    assert(response.ok, response.error);
    return response;
  };
  const load = (opts) => request("load", { xml, adviceMode: true, ...opts });
  const advise = async (l, section = "refunds", cursor = 0) =>
    (await request("advise", { section, cursor, buildToken: l.adviceMeta.buildToken })).advice;
  try {
    const equipment = { options: { skillGroup: 2, bossMode: "Boss" }, needsSummary: true };
    const live = {
      xml: twoFocus,
      equipment,
      level: 75,
      focusSkills: [1],
      passiveDelta: { added: [34520], removed: [28544] },
    };
    const compareRing = async () => (await request("compare_item", { rawText: TEST_RING })).compare;
    await check("cli: repeated comparisons preserve variant overrides across passive changes and bad items", async () => {
      const variant = twoFocus
        .replace('nodes="', 'nodes="7855,61963,')
        .replace("<Overrides>", '<Overrides><VariantOverride nodeId="7855" effectId="47471"/><VariantOverride nodeId="61963" effectId="53541"/>');
      const plain = await load({ xml: variant, adviceMode: false, ...equipment.options });
      assert.equal(plain.calc.fireRes, -16);
      const expected = await compareRing();
      assert.equal(expected.fireResDelta, 15);
      const active = await load({ ...live, xml: variant });
      assert.deepEqual(active.adviceMeta.passiveDelta.applied.slice().sort((a, b) => a - b), [28544, 34520]);
      const actual = [await compareRing(), await compareRing(), await compareRing()];
      const broken = await w.send({ cmd: "compare_item", rawText: "invalid item" });
      assert.equal(broken.ok, false);
      actual.push(await compareRing());
      for (const comparison of actual) assert.deepEqual(comparison, expected);
    });
    await check("cli: raising the maximum at exactly capped Fire Res keeps the verdict", async () => {
      const capped = syntheticBuildXml({ itemsXml: baseItemsXml({ helmetExtras: "" }) })
        .replace("+25% to Fire Resistance", "+135% to Fire Resistance");
      const base = await load({ xml: capped, adviceMode: false });
      assert.equal(base.calc.fireRes, 75);
      assert.equal(base.calc.fireResMax, 75);
      assert.equal(base.calc.fireResOverCap, 0);
      const rawText = ["Item Class: Helmets", "Rarity: Rare", "Higher Limit", "Twig Circlet", "--------",
        "+40 to maximum Life", "+3% to Maximum Fire Resistance", ""].join("\n");
      const { compare } = await request("compare_item", { rawText });
      assert.equal(compare.fireResDelta, 0);
      assert.equal(compare.ehpDelta, 0);
      assert.equal(compare.verdict, "Keep", JSON.stringify(compare.tips));
      assert(compare.tips.includes("Max Fire Res 78% (you have 75%)"));
    });
    await check("cli: comparing before the first passive chunk preserves routes", async () => {
      const routes = async (compare) => {
        const current = await load(live);
        if (compare) await compareRing();
        const paths = {};
        let chunk;
        do {
          chunk = await advise(current, "passives", chunk?.nextCursor);
          for (const row of chunk.rows) paths[row.id] = row.addNodes;
        } while (!chunk.done);
        return paths;
      };
      const before = await routes(false);
      const after = await routes(true);
      assert(Object.keys(before).length && Object.values(before).every(path => path.length));
      assert.deepEqual(after, before);
    });
    await check("cli: engine 0 rejects an unknown tree and recovers", async () => {
      const valid = await load();
      const invalid = await w.send({ cmd: "load", xml: xml.replace('treeVersion="1_0"', 'treeVersion="9_9"') });
      assert(!invalid.ok && invalid.error.includes("9_9") && invalid.error.includes(valid.runtimeVersion));
      assert.equal((await load()).adviceMeta.points.used, valid.adviceMeta.points.used);
    });
    await check("cli: engine 1 uses live level and reports applied and ignored passives", async () => {
      const base = await load({ level: 61 });
      const next = await load({ level: 61, passiveDelta: { added: [34520, 99999999, 54447] } });
      assert.equal(next.adviceMeta.characterLevel, 61);
      assert.equal(next.adviceMeta.points.available, base.adviceMeta.points.available - 1);
      assert.deepEqual(next.adviceMeta.passiveDelta, { applied: [34520], ignored: [99999999, 54447] });
      const chunk = await advise(next);
      assert.equal(chunk.characterLevel, 61);
      assert.deepEqual(chunk.passiveDelta, next.adviceMeta.passiveDelta);
    });
    await check("cli: engine 2 a malformed load cannot poison a later build or save a copy", async () => {
      const baseline = await advise(await load());
      const bad = await w.send({ cmd: "load", xml: "this is not xml" });
      assert(!bad.ok);
      assert((await w.send({ cmd: "compare_item", rawText: TEST_RING })).ok);
      assert.deepEqual((await advise(await load())).rows, baseline.rows);
      assert(
        !fs.existsSync(
          path.join(
            process.env.TEMP,
            "wayofexile-pob-worker-" + w.pid,
            "Path of Building (PoE2)",
            "Builds",
            "~~temp~~.xml",
          ),
        ),
      );
    });
    await check("cli: engine 3 reports existing shortfalls and unknown attributes", async () => {
      const short = syntheticBuildXml({
        nodes: SYNTHETIC_NODES.slice(0, 8),
        intOverride: SYNTHETIC_NODES.slice(2, 8).join(","),
      }).replace('level="14"', 'level="20"');
      const missing = await load({ xml: short });
      const live = await load({ xml: short, passiveDelta: { added: [40783] } });
      assert(live.adviceMeta.unknownAttributeNodes.includes(40783));
      const known = await load({
        xml: short,
        passiveDelta: { added: [40783], attributes: { 40783: "Intelligence" } },
      });
      assert(!known.adviceMeta.unknownAttributeNodes.length);
      assert(known.calc.intelligence > missing.calc.intelligence);
      const chunk = await advise(known);
      assert(chunk.baselineProblems.some((p) => /Intelligence/.test(p)));
      assert(!chunk.rows.some((r) => r.removeNodes.includes(40783)));
    });
    await check("cli: engine 4 compare and load use the focus groups' Full DPS", async () => {
      const focused = await load({ xml: twoFocus, focusSkills: [1, 2] });
      const delta = (await request("compare_item", { rawText: SYNTHETIC_JEWEL })).compare;
      const chunk = await advise(focused);
      assert(Math.abs(chunk.baseline.dps - focused.calc.fullDps) < 0.01);
      assert(focused.calc.skillsDps.filter((g) => g.includeInFullDps).length === 2);
      assert.equal(delta.dpsMetricLabel, "Full DPS");
      assert(delta.tips.some((t) => t.includes("Spark") && t.includes("Ice Nova")));
      await load({
        xml: twoFocus.replaceAll('includeInFullDPS="false"', 'includeInFullDPS="true"'),
        adviceMode: false,
      });
      const plain = (await request("compare_item", { rawText: SYNTHETIC_JEWEL })).compare;
      assert(Math.abs(plain.dpsDeltaPct - delta.dpsDeltaPct) < 0.001);
    });
    await check("cli: round 3 rule 5 uses the saved focus set and names the mixed survival set", async () => {
      const xml = proofBuilds().dual;
      const explicit = await load({ xml, focusSkills: [2], skillGroup: 2, weaponSet: 2 });
      const saved = await load({ xml, focusSkills: [2] });
      assert.equal(saved.calc.weaponSet, 2);
      assert.equal(saved.calc.mainSocketGroup, 2);
      assert.equal(saved.calc.ehp, explicit.calc.ehp);
      const both = await load({ xml, focusSkills: [1, 2] });
      const mixed = await advise(both);
      assert.equal(mixed.baseline.survivalWeaponSet, both.calc.weaponSet);
      assert(mixed.sectionNote.includes("Survival uses weapon set " + both.calc.weaponSet));
    });
    await check(
      "cli: round 3 rule 6 assumptions identify the setting and distinguish explicit false",
      async () => {
        const base = await load();
        const chunk = await advise(base, "passives");
        const options = chunk.rows
          .flatMap((r) => [...r.assumes, ...(r.checkedOptions || [])])
          .filter((a) => a.kind === "bool");
        assert(
          options.length > 0 && options.every((a) => a.text && a.id && a.label && typeof a.value === "boolean"),
        );
        const { id } = options[0];
        const answered = await load({ conditions: { [id]: false } });
        assert(answered.adviceMeta.conditions.some((o) => o.id === id && o.explicit && o.value === false));
      },
    );
    await check("cli: round 3 rule 8 keeps a valid build through refusals and reports bad options", async () => {
      const prior = await load();
      for (const bad of ["not xml", "<Other/>", xml.replace('treeVersion="1_0"', 'treeVersion="9_9"')]) {
        assert(!(await w.send({ cmd: "load", xml: bad })).ok);
        assert.equal((await advise(prior)).buildToken, prior.adviceMeta.buildToken);
        await request("compare_item", { rawText: TEST_RING });
      }
      const args = {
        level: "89",
        focusSkills: [1, -1, 1.5, null, "1"],
        conditions: { conditionLeeching: null, conditionFullLife: "yes" },
      };
      const tolerant = await load(args);
      for (const reply of [tolerant.adviceMeta, await advise(tolerant)]) {
        assert.equal(reply.characterLevel, prior.adviceMeta.characterLevel);
        assert.deepEqual(reply.rejectedFocusSkills, args.focusSkills.slice(1));
        assert.deepEqual(reply.rejectedConditions, ["conditionFullLife", "conditionLeeching", "level"]);
      }
      const short = syntheticBuildXml({
        nodes: SYNTHETIC_NODES.slice(0, 8),
        intOverride: SYNTHETIC_NODES.slice(2, 8).join(","),
      });
      const attribute = (value) =>
        load({ xml: short, passiveDelta: { added: [40783], attributes: { 40783: value } } });
      const chosen = await attribute("Str");
      assert.equal(chosen.calc.strength, (await attribute("Strength")).calc.strength);
      assert(!chosen.adviceMeta.unknownAttributeNodes.length);
      assert((await attribute("unknown")).adviceMeta.rejectedConditions.includes("passiveDelta.attributes.40783"));
    });
    await check("cli: engine 6 rejects another process's first build token", async () => {
      const second = spawnWorkerInteractive(cli, runtime);
      try {
        const prior = await load();
        const other = await second.send({ cmd: "load", xml, adviceMode: true });
        assert.notEqual(prior.adviceMeta.buildToken, other.adviceMeta.buildToken);
        const rejected = await second.send({
          cmd: "advise",
          section: "passives",
          buildToken: prior.adviceMeta.buildToken,
        });
        assert(!rejected.ok && rejected.error.includes("stale cursor"));
      } finally {
        await second.close();
      }
    });
    await check("cli: engine 8 keeps memory bounded across reloads and compares", async () => {
      const overheadLimitMs = 100;
      const measureRounds = async (count) => {
        let maxOverhead = 0,
          maxChunk = 0,
          maxCompare = 0;
        for (let round = 1; round <= count; round++) {
          const current = await load();
          for (const section of ["passives", "refunds", "swaps", "anoints", "runes", "supports"]) {
            let cursor = 0;
            do {
              const start = performance.now();
              const chunk = await advise(current, section, cursor);
              const ms = performance.now() - start;
              maxChunk = Math.max(maxChunk, ms);
              maxOverhead = Math.max(maxOverhead, ms - chunk.elapsedMs);
              const compareStart = performance.now();
              await request("compare_item", { rawText: TEST_RING });
              maxCompare = Math.max(maxCompare, performance.now() - compareStart);
              cursor = chunk.done ? null : chunk.nextCursor;
            } while (cursor != null);
          }
        }
        return { maxChunk, maxOverhead, maxCompare };
      };
      let measured = await measureRounds(rounds);
      if (measured.maxOverhead >= overheadLimitMs) {
        const first = measured;
        measured = await measureRounds(rounds);
        console.log("engine8-overhead-retry", { first, again: measured });
      }
      const { maxOverhead } = measured;
      const bytes = Number(
        execFileSync("pwsh", ["-NoProfile", "-Command", "(Get-Process -Id " + w.pid + ").PrivateMemorySize64"], {
          windowsHide: true,
          encoding: "utf8",
        }),
      );
      console.log({ rounds, bytes, ...measured });
      assert(bytes > 0 && bytes < 500_000_000);
      assert(maxOverhead < overheadLimitMs);
    });
  } finally {
    await w.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await workerCases({
    cli: path.resolve("target/debug/wayofexile.exe"),
    runtime: findHostPobRuntime(),
    twoFocus: twoFocusXml(),
    rounds: Number(process.argv[2] || 1),
    check: async (name, run) => {
      try {
        await run();
        console.log("ok", name);
      } catch (error) {
        console.error(name, error);
        process.exitCode = 1;
      }
    },
  });
}
