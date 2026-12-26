import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { STARTUP_MS, js, launch, waitFile } from "./cdp.mjs";

const FIRST = "ChartExile";
const SECOND = "SecondExile";
const TRUTH = "TruthExile";
const CLUSTER = "ClusterExile";
const RETRY = "RetryExile";
const TWO_ARROWS = "TwoArrowsExile";
const PAGE_ONE = "https://pobb.in/history-one";
const PAGE_TWO = "https://pobb.in/history-two";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const click = (selector) => `(() => { document.querySelector(${js(selector)}).click(); return true; })()`;

const WATCH = `(() => {
  if (window.__historyCalls) return true;
  const tauri = window.__TAURI__;
  const real = tauri.core.invoke;
  window.__failHistory = 0;
  window.__failChanges = 0;
  const counted = (cmd, args, options) => {
    if (String(cmd).startsWith("snapshot_history")) window.__historyCalls.push({ cmd, ids: args?.ids?.length ?? null });
    if (cmd === "snapshot_history" && window.__failHistory > 0) {
      window.__failHistory -= 1;
      return Promise.reject("injected history failure");
    }
    if (cmd === "snapshot_history_changes" && window.__failChanges > 0) {
      window.__failChanges -= 1;
      return Promise.reject("injected changes failure");
    }
    return real(cmd, args, options);
  };
  window.__e2eInvoke = (cmd, args = {}) => real(cmd, args);
  window.__historyCalls = [];
  window.__TAURI__ = { ...tauri, core: { ...tauri.core, invoke: counted } };
  return window.__TAURI__.core.invoke === counted;
})()`;
const calls = `window.__historyCalls`;
const own = (cmd, args = {}) => `window.__e2eInvoke(${js(cmd)}, ${js(args)})`;
const entries = `document.querySelectorAll("#gr-history-log > li").length`;
const entryText = (n) => `(document.querySelector("#gr-history-log > li:nth-child(${n})")?.textContent ?? "")`;
const numbersOf = (n) => `[...document.querySelectorAll("#gr-history-log > li:nth-child(${n}) .hs-nums li")].map((li) => [li.querySelector(".hs-num-label").textContent, li.querySelector("b").textContent, li.querySelector(".hs-up, .hs-down, .hs-same")?.textContent ?? null])`;
const changesOf = (n) => `[...document.querySelectorAll("#gr-history-log > li:nth-child(${n}) .hs-changes li")].map((li) => [...li.children].map((part) => part.textContent))`;
const chartKeys = `[...document.querySelectorAll("#gr-history-charts .hs-chart")].map((chart) => chart.dataset.metric)`;
const linesOf = (metric) => `[...document.querySelectorAll('#gr-history-charts .hs-chart[data-metric="${metric}"] .hs-line')].map((line) => line.getAttribute("points").trim().split(/\\s+/).length)`;
const pointAt = (metric, i) => `Boolean(document.querySelector('#gr-history-charts .hs-chart[data-metric="${metric}"] .hs-point[data-i="${i}"]'))`;

function fnvShort(text) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(text, "utf8")) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return (hash & 0xffffffffn).toString(16).padStart(8, "0");
}

function mustReplace(xml, from, to) {
  if (!xml.includes(from)) throw new Error(`fixture is missing: ${from}`);
  return xml.replace(from, to);
}

function writeSyntheticEntry(home, character, order, xml, extra = {}) {
  const dir = path.join(home, "snapshot-history", fnvShort(character));
  fs.mkdirSync(dir, { recursive: true });
  const hash = extra.hash ?? `syn${String(order).padStart(6, "0")}`;
  const id = `${String(order).padStart(10, "0")}-${hash}`;
  fs.writeFileSync(path.join(dir, `${id}.xml.gz`), zlib.gzipSync(Buffer.from(xml, "utf8")));
  const level = extra.level ?? Number(/<Build level="(\d+)"/.exec(xml)?.[1] ?? 70);
  const entry = {
    id,
    character,
    loadedTsMs: extra.ts ?? Date.UTC(2026, 11, 2 + order, 18, 0),
    origin: extra.origin ?? "code",
    pageUrl: extra.pageUrl ?? null,
    xmlHash: hash,
    characterName: character,
    level,
    className: "Ranger",
    ascendancy: "Deadeye",
    league: "Standard",
    calc: extra.calc ?? null,
  };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(entry));
  return id;
}

function makeCalc(n) {
  return {
    options: { skillGroup: null, weaponSet: null, bossMode: "" },
    summary: {
      runtimeVersion: n.ver ?? "0.27.1",
      source: "character",
      activeSkillName: n.skill ?? "Lightning Arrow",
      mainSocketGroup: n.group ?? 1,
      weaponSet: n.ws ?? 1,
      weaponSetCount: 2,
      bossMode: n.boss ?? "",
      computedTsMs: n.ts ?? 1,
      dpsMetricLabel: n.label ?? "Full DPS",
      fullDps: n.full ?? 0,
      combinedDps: n.combined ?? 0,
      totalDps: n.combined ?? n.full ?? 0,
      ehp: n.ehp ?? 9000,
      life: n.life ?? 1500,
      energyShield: n.es ?? 0,
      mana: 600,
      spirit: 100,
      fireRes: n.res?.[0] ?? 40,
      coldRes: n.res?.[1] ?? 52,
      lightningRes: n.res?.[2] ?? 45,
      chaosRes: -60,
    },
  };
}

function withLevel(xml, level) {
  return xml.replace(/<Build level="\d+"/, `<Build level="${level}"`);
}

function withNodes(xml, nodes) {
  return xml.replace(/nodes="[^"]*"/, `nodes="${nodes.join(",")}"`);
}

const HERALD = `      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1" includeInFullDPS="false">
        <Gem gemId="Metadata/Items/Gems/SkillGemHeraldOfThunder" nameSpec="Herald of Thunder" level="10" quality="0" enabled="true"/>
      </Skill>
`;
const INFUSION = `\n        <Gem gemId="Metadata/Items/Gems/SupportGemLightningInfusion" nameSpec="Lightning Infusion" level="1" quality="0" enabled="true"/>`;
const TEMPO = `nameSpec="Martial Tempo" level="1" quality="0" enabled="true"/>`;
const SCATTERSHOT = `\n        <Gem gemId="Metadata/Items/Gems/SupportGemScattershot" nameSpec="Scattershot" level="1" quality="0" enabled="true"/>`;

export function historyPastes(baseXml) {
  const first = withNodes(withLevel(baseXml(), 76), [49285, 6287, 7651]);
  const second = withNodes(withLevel(first, 78), [49285, 7651, 38776, 57816, 33542, 44017])
    .replace("Storm Crest\nFelt Cap", "Crown of Ash\nFelt Cap")
    .replace("Adds 6 to 12 Lightning Damage to Attacks\n+45 to maximum Life", "Adds 6 to 12 Lightning Damage to Attacks\n+60 to maximum Life")
    .replace(TEMPO, `${TEMPO}${INFUSION}`)
    .replace("    </SkillSet>", `${HERALD}    </SkillSet>`);
  const third = withNodes(withLevel(second, 80), [49285, 38776, 57816, 33542, 44017, 59542])
    .replace(HERALD, "")
    .replace(SCATTERSHOT, "")
    .replace(`\n      <Slot name="Ring 2" itemId="10"/>`, "");
  const fourth = withLevel(third, 81).replace('mainSocketGroup="1"', 'mainSocketGroup="2"');
  for (const [name, xml, needle] of [["second", second, "Crown of Ash"], ["second", second, "Lightning Infusion"], ["second", second, "Herald of Thunder"], ["third", third, "59542"]]) {
    if (!xml.includes(needle)) throw new Error(`the ${name} history paste lacks ${needle}`);
  }
  if (third.includes("Scattershot") || third.includes('"Ring 2"') || !fourth.includes('mainSocketGroup="2"')) throw new Error("the history pastes did not change as planned");
  return [first, second, third, fourth];
}

const EXPECTED_CHANGES = [
  [],
  [
    ["Helmet", "Storm Crest \u2192  to Crown of Ash"],
    ["Gloves", "Spark Grips, new mods"],
    ["Skills", "Added Herald of Thunder"],
    ["Supports", "Added Lightning Attunement to Lightning Arrow"],
    ["Passives", "4 added, 1 removed"],
    ["Notables", "Added Quick Fingers"],
    ["Keystones", "Added Resolute Technique"],
  ],
  [
    ["Ring 2", "Removed Dusk Loop"],
    ["Skills", "Removed Herald of Thunder"],
    ["Supports", "Removed Multishot I from Lightning Rod"],
    ["Passives", "1 added, 1 removed"],
    ["Notables", "Removed Pierce the Heart"],
    ["Ascendancy", "Added Far Shot"],
  ],
];

export async function historyViewChecks({ ctx, root, fx, env, hostRuntime, launchedPids, check, expectEqual, expectTrue, baseXml, encode, processAlive }) {
  const home = path.join(root, "home-history-view");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ gameDir: fx.game, docsDir: fx.docs, pobDir: fx.pob, pobRuntimeDir: hostRuntime, watch: true, track: "beta" }));
  const pastes = historyPastes(baseXml);
  let app = null;
  const start = async (what) => {
    app = await launch({ exe: ctx.appExe, home, env });
    launchedPids.add(app.pid);
    await app.until(`document.body.dataset.view === "journey"`, what, STARTUP_MS);
    expectTrue(`${what}: the page's history calls are counted`, await app.evaluate(WATCH));
  };
  const stop = async (what) => {
    const pid = app.pid;
    expectEqual(`${what}: the app closes with exit 0`, await app.close(), 0);
    app = null;
    await waitFile(() => !processAlive(pid), `${what}: the app process is gone`, 3000);
  };
  const paste = (xml) => app.evaluate(own("link_poeninja_character", { url: encode(xml) }));
  const history = () => app.evaluate(own("snapshot_history"));
  const calculated = (what) => app.until(`${own("pob_status")}.then((s) => s.calc != null && !s.calculating)`, what, 60_000);
  const fmt = (list, hasEs) => app.evaluate(`(() => {
    const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
    const num = (v) => Math.round(v).toLocaleString("en-US");
    const dps = (n) => (n.fullDps > 0 ? n.fullDps : n.combinedDps > 0 ? n.combinedDps : 0);
    const low = (n) => [["Fire", n.fireRes], ["Cold", n.coldRes], ["Lightning", n.lightningRes]].reduce((a, b) => (b[1] < a[1] ? b : a));
    const rows = (n) => [["DPS", compact.format(dps(n)), dps(n)], ["Effective HP", compact.format(n.ehp), n.ehp], ["Life", num(n.life), n.life], ...(${js(hasEs)} ? [["Energy shield", num(n.energyShield), n.energyShield]] : []), ["Lowest resistance", low(n)[0] + " " + Math.round(low(n)[1]) + "%", low(n)[1]]];
    const fmts = { DPS: (v) => compact.format(v), "Effective HP": (v) => compact.format(v), Life: num, "Energy shield": num, "Lowest resistance": (v) => Math.round(v) + "%" };
    const list = ${js(list)};
    return list.map(([cur, prev]) => rows(cur).map(([label, text, value], i) => {
      if (!prev) return [label, text, null];
      const diff = value - rows(prev)[i][2];
      if (fmts[label](Math.abs(diff)) === fmts[label](0)) return [label, text, "same"];
      return [label, text, (diff > 0 ? "\\u25B2 +" : "\\u25BC \\u2212") + fmts[label](Math.abs(diff))];
    }));
  })()`);

  try {
    await check("app: Equipment History shows a chart per number and a log of what each paste changed, read only while Equipment is open", async () => {
      await start("the history view check starts");
      await app.evaluate(own("select_character", { name: FIRST }));
      await paste(pastes[0]);
      await calculated("the first paste is calculated while Journey is shown");
      await app.until(`${own("snapshot_history")}.then((list) => list.length === 1 && list[0].numbers != null)`, "the first paste gets its numbers", 60_000);
      await app.evaluate(`window.__historyCalls.length = 0`);
      await app.evaluate(own("set_page_link", { url: PAGE_ONE }));
      await sleep(500);
      expectEqual("nothing of the history is read while Equipment is closed", await app.evaluate(calls), []);

      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`!document.getElementById("gr-history").hidden && ${entries} === 1 && ${entryText(1)}.includes("First snapshot")`, "one entry shows only its log entry", 15_000);
      expectEqual("one entry shows no chart", await app.evaluate(`document.getElementById("gr-history-charts").hidden`), true);
      expectEqual("opening Equipment reads the list once and the changes of the shown entries once", await app.evaluate(calls), [{ cmd: "snapshot_history", ids: null }, { cmd: "snapshot_history_changes", ids: 1 }]);
      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey"`, "back on Journey", 5000);
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.body.dataset.view === "gear"`, "Equipment again", 5000);
      await sleep(500);
      expectEqual("opening Equipment again with nothing new reads nothing", (await app.evaluate(calls)).length, 2);

      for (const [i, xml] of pastes.slice(1).entries()) {
        await paste(xml);
        if (i === 0) await app.evaluate(own("set_page_link", { url: PAGE_TWO }));
        await app.until(`${entries} === ${i + 2} && !${entryText(1)}.includes("Not calculated yet") && document.querySelector("#gr-history-log > li:nth-child(1) .hs-what")`, `paste ${i + 2} appears with its numbers and changes while Equipment is open`, 90_000);
      }
      const list = await history();
      expectEqual("the four pastes are four entries, newest first", list.map((item) => item.level), [81, 80, 78, 76]);
      expectTrue("every paste has its numbers", list.every((item) => item.numbers));
      const [e4, e3, e2, e1] = list;
      expectEqual("the first three were calculated with the same main skill and the fourth with another", [e1, e2, e3, e4].map((item) => item.numbers.activeSkillName === e1.numbers.activeSkillName), [true, true, true, false]);
      expectEqual("the log text matches what Rust found changed", [await app.evaluate(changesOf(4)), await app.evaluate(changesOf(3)), await app.evaluate(changesOf(2))], EXPECTED_CHANGES);
      expectTrue("the oldest entry says it is the first", (await app.evaluate(entryText(4))).includes("First snapshot"));
      expectTrue("a paste that only changes the main skill says nothing changed", (await app.evaluate(entryText(1))).includes("Same gear, skills and passives"));
      const hasEs = list.some((item) => item.numbers.energyShield > 0);
      const [want2, want3] = await fmt([[e2.numbers, e1.numbers], [e3.numbers, e2.numbers]], hasEs);
      expectEqual("the second entry shows its numbers with the difference to the first", await app.evaluate(numbersOf(3)), want2);
      expectEqual("the third entry shows its numbers with the difference to the second", await app.evaluate(numbersOf(2)), want3);
      expectEqual("a different main skill gives no difference", (await app.evaluate(numbersOf(1))).map((row) => row[2]), (hasEs ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]).map(() => null));
      expectTrue("a different main skill says so", (await app.evaluate(entryText(1))).includes("Not compared: other main skill"));
      expectTrue("the level difference is shown", (await app.evaluate(entryText(3))).includes("Level 78 \u25B2 +2"));

      const wantCharts = ["dps", "ehp", "life", ...(hasEs ? ["es"] : []), "res", "level"];
      expectEqual("one chart per number", await app.evaluate(chartKeys), wantCharts);
      expectEqual("the DPS chart does not join the snapshot with another main skill", await app.evaluate(linesOf("dps")), [3]);
      expectEqual("the level chart joins all four", await app.evaluate(linesOf("level")), [4]);

      await app.evaluate(`(() => { const svg = document.querySelector('#gr-history-charts .hs-chart[data-metric="dps"] .hs-svg'); svg.focus(); svg.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); return true; })()`);
      await app.until(`document.querySelector("#gr-history-log > li[aria-current=true]")?.dataset.id === ${js(e3.id)}`, "the left arrow in a chart selects the previous snapshot in the log", 3000);
      expectEqual("every chart marks the selected snapshot", await app.evaluate(`[...document.querySelectorAll("#gr-history-charts .hs-point.is-selected")].map((p) => p.dataset.i)`), wantCharts.map(() => "2"));
      expectTrue("the keyboard tooltip names the date, level and value", (await app.evaluate(`document.querySelector('.hs-chart[data-metric="dps"] .hs-tip:not([hidden])')?.textContent ?? ""`)).includes("Level 80"));
      await app.evaluate(`document.querySelector('.hs-chart[data-metric="dps"] .hs-svg').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
      await app.until(`document.activeElement?.closest("#gr-history-log > li")?.dataset.id === ${js(e3.id)}`, "Enter moves to that snapshot's log entry", 3000);
      await app.evaluate(`document.querySelector('#gr-history-log > li:nth-child(4) .hs-pick').click()`);
      expectEqual("selecting a log entry marks its point", await app.evaluate(`document.querySelector('.hs-chart[data-metric="level"] .hs-point.is-selected')?.dataset.i`), "0");

      await app.evaluate(click(`#hs-page-${e1.id}`));
      await app.until(`${own("app_state")}.then((s) => (s.health.openedPages ?? []).at(-1) === ${js(PAGE_ONE)})`, "the page button of the oldest entry opens its own address", 5000);
      await app.evaluate(click(`#hs-page-${e2.id}`));
      await app.until(`${own("app_state")}.then((s) => (s.health.openedPages ?? []).at(-1) === ${js(PAGE_TWO)})`, "the page button of the second entry opens its own address", 5000);
      expectEqual("an unknown entry opens nothing", await app.evaluate(`${own("open_history_page", { entryId: "../../progress" })}.then(() => "opened", (err) => String(err))`), "No web page is saved for this snapshot.");

      await app.evaluate(own("select_character", { name: SECOND }));
      await paste(pastes[0]);
      await app.until(`document.getElementById("gr-history-meta").textContent === "1 snapshot" && ${entries} === 1`, "the second character shows only its own entry", 15_000);
      const secondKeys = (await history()).map((item) => item.character);
      await app.evaluate(own("select_character", { name: FIRST }));
      await app.until(`document.getElementById("gr-history-meta").textContent === "4 snapshots"`, "the first character shows its four entries again", 15_000);
      expectEqual("the two characters stay apart", await app.evaluate(`[...document.querySelectorAll("#gr-history-log > li")].map((li) => li.dataset.id)`), list.map((item) => item.id));
      expectTrue(`the second character's entry is its own (${secondKeys} and ${list[0].character})`, secondKeys.length === 1 && secondKeys[0] !== list[0].character);
      expectEqual("history view problems", app.problems, []);
      await stop("history view");
    });

    await check("app: Equipment History shows 5 entries then Show more adds 20, gaps for missing numbers and keeps a damaged XML to its own entry", async () => {
      if (app) await stop("history view left open");
      const folder = path.join(home, "snapshot-history", fs.readdirSync(path.join(home, "snapshot-history")).find((dir) => fs.readdirSync(path.join(home, "snapshot-history", dir)).some((name) => name.endsWith(".json") && JSON.parse(fs.readFileSync(path.join(home, "snapshot-history", dir, name), "utf8")).character === FIRST)));
      const files = fs.readdirSync(folder).filter((name) => name.endsWith(".json") && /^\d+-/.test(name)).sort();
      const [file1, file2, , file4] = files;
      const newest = JSON.parse(fs.readFileSync(path.join(folder, file4), "utf8"));
      const copies = [];
      for (let n = 5; n <= 26; n += 1) {
        const id = `${String(n).padStart(10, "0")}-copy${n}`;
        const entry = { ...newest, id, xmlHash: `copy${n}`, loadedTsMs: newest.loadedTsMs + (n - 4) * 3_600_000, calc: n === 7 ? null : newest.calc };
        fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify(entry));
        fs.copyFileSync(path.join(folder, file4.replace(/\.json$/, ".xml.gz")), path.join(folder, `${id}.xml.gz`));
        copies.push(id);
      }
      fs.writeFileSync(path.join(folder, file2.replace(/\.json$/, ".xml.gz")), "not a gzip file");
      const id1 = file1.replace(/\.json$/, "");
      const id2 = file2.replace(/\.json$/, "");

      await start("the app starts with 26 history entries");
      await sleep(500);
      expectEqual("nothing of the history is read at start while Equipment is closed", await app.evaluate(calls), []);
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 5 && !document.getElementById("gr-history-more").hidden && document.querySelectorAll("#gr-history-log .hs-what").length === 5`, "the log shows 5 entries and Show more", 20_000);
      expectEqual("changes are asked for the 5 shown entries only", await app.evaluate(calls), [{ cmd: "snapshot_history", ids: null }, { cmd: "snapshot_history_changes", ids: 5 }]);
      await app.evaluate(`document.querySelector('.hs-chart[data-metric="level"] .hs-svg').dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }))`);
      await app.until(`${entries} === 6 && document.querySelector("#gr-history-log > li:last-child")?.dataset.id === ${js(id1)} && document.querySelector("#gr-history-log > li:last-child .hs-what")`, "Home in a chart shows the oldest entry after the 5 shown ones", 10_000);
      expectEqual("selecting the oldest point asks only for its own changes", (await app.evaluate(calls)).at(-1), { cmd: "snapshot_history_changes", ids: 1 });
      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey" && document.querySelectorAll("#gr-history *").length < 10`, "leaving Equipment drops the panel's elements", 5000);
      const before = (await app.evaluate(calls)).length;
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 6 && document.querySelectorAll("#gr-history-charts .hs-chart").length > 0`, "coming back draws the panel again", 5000);
      expectEqual("coming back reads nothing", (await app.evaluate(calls)).length, before);
      await app.evaluate(click("#gr-history-more"));
      await app.until(`${entries} === 26 && !document.getElementById("gr-history-more").hidden && document.querySelectorAll("#gr-history-log .hs-what").length === 26`, "first Show more adds 20 entries", 20_000);
      expectEqual("first Show more asks only for the 20 new entries not yet read", (await app.evaluate(calls)).at(-1), { cmd: "snapshot_history_changes", ids: 20 });
      expectEqual("first Show more moves the focus to the first new entry", await app.evaluate(`document.activeElement?.closest("#gr-history-log > li") === document.querySelector("#gr-history-log > li:nth-child(6)")`), true);
      const callsBeforeSecondMore = (await app.evaluate(calls)).length;
      await app.evaluate(click("#gr-history-more"));
      await app.until(`${entries} === 26 && document.getElementById("gr-history-more").hidden && document.querySelectorAll("#gr-history-log .hs-what").length === 26 && ${entryText(26)}.includes("First snapshot")`, "second Show more reveals the final page and hides the button", 20_000);
      expectEqual("second Show more does not re-read already loaded changes", (await app.evaluate(calls)).length, callsBeforeSecondMore);
      expectEqual("second Show more moves the focus to the first new entry", await app.evaluate(`document.activeElement?.closest("#gr-history-log > li") === document.querySelector("#gr-history-log > li:nth-child(26)")`), true);
      const byId = (id) => `(document.querySelector('#gr-history-log > li[data-id="${id}"]')?.textContent ?? "")`;
      expectTrue("the entry with a damaged XML says its changes are not available", (await app.evaluate(byId(id2))).includes("Changes not available"));
      const after = await app.evaluate(byId(files[2].replace(/\.json$/, "")));
      expectTrue(`the next entry compares with the oldest readable one and says so (${after})`, after.includes("Changes since") && after.includes("Crown of Ash") && after.includes("Far Shot"));
      expectTrue("the oldest entry is still the first", (await app.evaluate(byId(id1))).includes("First snapshot"));
      const gap = copies[2];
      expectTrue("an entry without numbers says so", (await app.evaluate(byId(gap))).includes("Not calculated yet"));
      const chrono = (await history()).map((item) => item.id).reverse();
      const at = chrono.indexOf(gap);
      expectEqual("an entry without numbers leaves a gap in the DPS chart, not a zero, and stays in the level chart", [await app.evaluate(pointAt("dps", at)), await app.evaluate(pointAt("level", at))], [false, true]);
      expectEqual("the DPS line breaks at the gap and at the other main skill", await app.evaluate(linesOf("dps")), [3, 3, 19]);
      expectEqual("history view restart problems", app.problems, []);
      await stop("history view with 26 entries");
    });

    await check("app: Equipment History compares honestly across DPS measures, zero DPS, missing numbers, gem levels, reordered mods and swaps", async () => {
      if (app) await stop("history view left open");
      const base = baseXml();
      const reorderedMods = mustReplace(
        base,
        "+65 to maximum Life\n+30% to Lightning Resistance",
        "+30% to Lightning Resistance\n+65 to maximum Life",
      );
      const swappedRingsAndCharms = mustReplace(
        mustReplace(
          mustReplace(
            mustReplace(reorderedMods, '<Slot name="Ring 1" itemId="9"/>', '<Slot name="Ring 1" itemId="10"/>'),
            '<Slot name="Ring 2" itemId="10"/>',
            '<Slot name="Ring 2" itemId="9"/>',
          ),
          '<Slot name="Charm 1" itemId="13"/>',
          '<Slot name="Charm 1" itemId="14"/>',
        ),
        '<Slot name="Charm 2" itemId="14"/>',
        '<Slot name="Charm 2" itemId="13"/>',
      );
      const gemUpgraded = mustReplace(
        swappedRingsAndCharms,
        'nameSpec="Lightning Arrow" level="16" quality="20"',
        'nameSpec="Lightning Arrow" level="20" quality="23"',
      );
      const t0 = Date.UTC(2026, 11, 2, 18, 0);
      const day = 86_400_000;
      const ids = [
        writeSyntheticEntry(home, TRUTH, 1, withLevel(base, 70), {
          ts: t0,
          calc: makeCalc({ label: "Full DPS", full: 50000, combined: 20000, res: [40, 52, 45] }),
        }),
        writeSyntheticEntry(home, TRUTH, 2, withLevel(reorderedMods, 71), {
          ts: t0 + day,
          calc: makeCalc({ label: "Combined DPS", full: 0, combined: 21000, res: [-20, 10, 5] }),
        }),
        writeSyntheticEntry(home, TRUTH, 3, withLevel(swappedRingsAndCharms, 72), {
          ts: t0 + 2 * day,
          calc: null,
        }),
        writeSyntheticEntry(home, TRUTH, 4, withLevel(swappedRingsAndCharms, 73), {
          ts: t0 + 3 * day,
          calc: makeCalc({ label: "Combined DPS", full: 0, combined: 22000, res: [-35, 10, 5] }),
        }),
        writeSyntheticEntry(home, TRUTH, 5, withLevel(swappedRingsAndCharms, 74), {
          ts: t0 + 4 * day,
          calc: makeCalc({ label: "Combined DPS", full: 0, combined: 0, res: [-35, 10, 5] }),
        }),
        writeSyntheticEntry(home, TRUTH, 6, withLevel(gemUpgraded, 75), {
          ts: t0 + 5 * day,
          calc: makeCalc({ label: "Combined DPS", full: 0, combined: 30000, res: [-35, 10, 5] }),
        }),
      ];

      await start("the truth history check starts");
      await app.evaluate(own("select_character", { name: TRUTH }));
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 5 && document.querySelectorAll("#gr-history-log .hs-what").length === 5`, "initial 5 truth entries load", 20_000);
      await app.evaluate(click("#gr-history-more"));
      await app.until(`${entries} === 6 && document.querySelectorAll("#gr-history-log .hs-what").length === 6`, "all 6 truth entries load", 20_000);

      const byId = (id) => `(document.querySelector('#gr-history-log > li[data-id="${id}"]')?.textContent ?? "")`;
      const numsById = (id) => `[...document.querySelectorAll('#gr-history-log > li[data-id="${id}"] .hs-nums li')].map((li) => [li.querySelector(".hs-num-label").textContent, li.querySelector("b").textContent, li.querySelector(".hs-up, .hs-down, .hs-same")?.textContent ?? null])`;
      const changesById = (id) => `[...document.querySelectorAll('#gr-history-log > li[data-id="${id}"] .hs-changes li')].map((li) => [...li.children].map((part) => part.textContent))`;

      const e2Nums = await app.evaluate(numsById(ids[1]));
      expectEqual("different DPS measure gives no DPS delta while other numbers still compare", e2Nums.map((r) => r[2]), [null, "same", "same", "\u25BC \u221260%"]);
      expectTrue("different DPS measure says so", (await app.evaluate(byId(ids[1]))).includes("DPS not compared: other DPS measure"));
      expectTrue("reordered helmet mods report no change", (await app.evaluate(byId(ids[1]))).includes("Same gear, skills and passives"));
      expectEqual("DPS chart does not join Full DPS and Combined DPS points", await app.evaluate(linesOf("dps")), []);
      expectEqual("res chart still joins Full DPS and Combined DPS entries", await app.evaluate(linesOf("res")), [2, 3]);

      expectEqual("swapped rings report once and charms are omitted", await app.evaluate(changesById(ids[2])), [["Ring 1 and Ring 2", "Swapped"]]);

      const e4Nums = await app.evaluate(numsById(ids[3]));
      expectEqual("entry after Not calculated yet compares numbers with nearest older calculated entry", e4Nums.map((r) => r[2]), ["\u25B2 +1K", "same", "same", "\u25BC \u221215%"]);
      expectTrue("entry after Not calculated yet names which date numbers were compared with", (await app.evaluate(byId(ids[3]))).includes("Numbers compared with "));
      expectEqual("DPS chart keeps its gap at Not calculated yet", await app.evaluate(pointAt("dps", 2)), false);

      const e5Nums = await app.evaluate(numsById(ids[4]));
      expectEqual("zero DPS renders as dash with no delta", e5Nums[0], ["DPS", "-", null]);
      expectEqual("zero DPS leaves a gap in the DPS chart", await app.evaluate(pointAt("dps", 4)), false);
      const e6Nums = await app.evaluate(numsById(ids[5]));
      expectEqual("DPS after zero DPS shows no delta", e6Nums[0], ["DPS", "30K", null]);

      expectTrue("gem level and quality changes are reported", (await app.evaluate(byId(ids[5]))).includes("Lightning Arrow level 16 to 20"));

      const twoArrows = (first, second, tree = '<WeaponSet1 nodes="7651"/>') => {
        const group = ({ level, quality, support, name }) => `<Skill enabled="true" slot="Weapon 1" mainActiveSkill="1"><Gem gemId="Metadata/Items/Gems/SkillGemLightningArrow" nameSpec="Lightning Arrow" level="${level}" quality="${quality}" enabled="true"/><Gem gemId="Metadata/Items/Gems/SupportGem${support}" nameSpec="${name}" level="1" quality="0" enabled="true"/></Skill>`;
        const skills = `<SkillSet id="1">${group(first)}${group(second)}</SkillSet>`;
        return base
          .replace(/<SkillSet id="1">[\s\S]*?<\/SkillSet>/, skills)
          .replace(/(<Spec title="Default"[^>]*?) nodes="[^"]*"\/>/, `$1 nodes="49285,6287">${tree}</Spec>`);
      };
      const tempo = { level: 16, quality: 20, support: "MartialTempo", name: "Martial Tempo" };
      const scatter = { level: 10, quality: 0, support: "Scattershot", name: "Scattershot" };
      const pairs = [
        twoArrows(tempo, scatter),
        twoArrows({ ...tempo, level: 10, quality: 0 }, { ...scatter, level: 16, quality: 20 }),
        twoArrows({ ...tempo, level: 13, quality: 0 }, { ...scatter, level: 19, quality: 20 }),
        twoArrows({ ...tempo, level: 13, quality: 0 }, { ...scatter, level: 19, quality: 20 }, '<WeaponSet2 nodes="7651"/>'),
      ].map((xml, i) => writeSyntheticEntry(home, TWO_ARROWS, i + 1, xml, { ts: t0 + i * day, calc: null }));
      const found = await app.evaluate(own("snapshot_history_changes", { character: TWO_ARROWS, ids: pairs }));
      const changesOf = (i) => found.find((entry) => entry.id === pairs[i]).changes;
      expectEqual("two gems of one skill that exchange their supports are no level change", changesOf(1).skillChanges ?? [], []);
      expectEqual("two gems of one skill that both level up list their levels before and after", (changesOf(2).skillChanges ?? []).map((c) => [c.beforeLevels, c.afterLevels, c.beforeQualities]), [[[16, 10], [19, 13], []]]);
      expectEqual("a passive moved to the other weapon set is counted", [changesOf(2).passives.weaponSetChanged, changesOf(3).passives.weaponSetChanged], [0, 1]);

      expectEqual("truth history problems", app.problems, []);
      await stop("truth history");
    });

    await check("app: Equipment History picks nearest chart point by pixels and retries failed loads without looping", async () => {
      if (app) await stop("history view left open");
      const base = baseXml();
      const t0 = Date.UTC(2026, 2, 1, 12, 0);
      const day = 86_400_000;
      const clusterTimes = [0, 2, 4, 6, 8].map((m) => t0 + m * 60_000).concat([t0 + 90 * day, t0 + 90 * day + 60_000]);
      const clusterDps = [10000, 90000, 30000, 75000, 50000, 60000, 65000];
      clusterTimes.forEach((ts, i) => {
        writeSyntheticEntry(home, CLUSTER, i + 1, withLevel(base, 70 + i), {
          ts,
          calc: makeCalc({ label: "Full DPS", full: clusterDps[i], combined: clusterDps[i] }),
        });
      });

      const retryIds = [1, 2, 3].map((n) => writeSyntheticEntry(home, RETRY, n, withLevel(base, 80 + n), {
        ts: t0 + n * day,
        calc: makeCalc({ label: "Full DPS", full: 10000 * n, combined: 10000 * n }),
      }));

      await start("the cluster and retry check starts");
      await app.evaluate(own("select_character", { name: CLUSTER }));
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 5 && document.querySelectorAll("#gr-history-log .hs-what").length === 5`, "cluster entries load", 20_000);
      for (let i = 0; i < 5; i += 1) {
        await app.evaluate(`document.querySelector('.hs-chart[data-metric="dps"]').scrollIntoView({ block: "center" })`);
        await sleep(80);
        const hit = await app.evaluate(`(() => {
          const svg = document.querySelector('.hs-chart[data-metric="dps"] .hs-svg');
          const pt = svg.querySelector('.hs-point[data-i="${i}"]');
          const r = pt.getBoundingClientRect();
          const x = r.x + r.width / 2;
          const y = r.y + r.height / 2;
          svg.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: y, bubbles: true }));
          const tip = document.querySelector('.hs-chart[data-metric="dps"] .hs-tip:not([hidden])')?.dataset.i ?? null;
          svg.dispatchEvent(new MouseEvent("click", { clientX: x, clientY: y, bubbles: true }));
          const sel = document.querySelector('.hs-chart[data-metric="dps"] .hs-point.is-selected')?.dataset.i ?? null;
          return { tip: tip == null ? null : Number(tip), sel: sel == null ? null : Number(sel) };
        })()`);
        expectEqual(`pointing and clicking clustered point ${i} selects point ${i}`, hit, { tip: i, sel: i });
      }

      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey"`, "back to Journey before retry check", 5000);
      await app.evaluate(`window.__historyCalls.length = 0; window.__failHistory = 1;`);
      await app.evaluate(own("select_character", { name: RETRY }));
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.getElementById("gr-history-retry") != null`, "failed snapshot_history shows Try again button", 10_000);
      expectTrue("failed snapshot_history shows error text", (await app.evaluate(`document.getElementById("gr-history").textContent`)).includes("History not available"));
      const afterFail = await app.evaluate(`window.__historyCalls.filter((c) => c.cmd === "snapshot_history").length`);
      await app.evaluate(own("ingest_now"));
      await sleep(300);
      expectEqual("failed snapshot_history does not loop on state publish", await app.evaluate(`window.__historyCalls.filter((c) => c.cmd === "snapshot_history").length`), afterFail);
      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey"`, "leave Equipment after failure", 5000);
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 3 && document.querySelectorAll("#gr-history-log .hs-what").length === 3`, "returning to Equipment retries snapshot_history and succeeds", 15_000);

      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey"`, "back to Journey before changes error check", 5000);
      await app.evaluate(`window.__historyCalls.length = 0; window.__failChanges = 1;`);
      await app.evaluate(own("select_character", { name: CLUSTER }));
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 5 && document.querySelectorAll("#gr-history-log .hs-what").length === 5`, "failed snapshot_history_changes still renders status blocks", 15_000);
      expectEqual("failed snapshot_history_changes shows Changes not available on all listed entries", await app.evaluate(`[...document.querySelectorAll("#gr-history-log .hs-what")].every((el) => el.textContent.includes("Changes not available"))`), true);
      const afterChangesFail = await app.evaluate(`window.__historyCalls.filter((c) => c.cmd === "snapshot_history_changes").length`);
      await app.evaluate(own("ingest_now"));
      await sleep(300);
      expectEqual("failed snapshot_history_changes does not loop on state publish", await app.evaluate(`window.__historyCalls.filter((c) => c.cmd === "snapshot_history_changes").length`), afterChangesFail);
      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey"`, "leave Equipment after changes failure", 5000);
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`${entries} === 5 && document.querySelectorAll("#gr-history-log .hs-what").length === 5 && ![...document.querySelectorAll("#gr-history-log .hs-what")].every((el) => el.textContent.includes("Changes not available"))`, "returning to Equipment retries snapshot_history_changes", 15_000);

      expectEqual("retry check saved retry character entries", retryIds.length, 3);
      expectEqual("cluster and retry problems", app.problems, []);
      await stop("cluster and retry");
    });
  } finally {
    if (app) await app.close().catch(() => null);
  }
}
