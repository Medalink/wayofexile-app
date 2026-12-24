import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { launch, js, STARTUP_MS, waitFile } from "./cdp.mjs";
import { mockSyncServer } from "./app-shell.mjs";
import { areaLines, buildPlannerJson, logWriter } from "./fixture.mjs";
import { proofBuilds, TEST_RING } from "./pob-advisor.mjs";

const character = "Larkspur";
const league = "Conquerors of Wraeclast";
const slug = "conquerors-of-wraeclast";
const runtime = path.join(process.env.APPDATA ?? "", "Path of Building Community (PoE2)");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const jsonIn = (folder) => {
  const names = fs.readdirSync(folder);
  const name = names.find((f) => f.endsWith(".json"));
  if (!name) throw new Error(`no .json file in ${folder}, saw ${JSON.stringify(names)}`);
  return path.join(folder, name);
};
const status = `document.getElementById("advisor").dataset.status`;
const selected = `document.querySelector('.ad-row[aria-pressed="true"]')`;
const gen = `Number(document.getElementById("advisor").dataset.generation)`;
const invoke = (app, name, args = {}) =>
  app.evaluate(
    `window.__TAURI__.core.invoke(${js(name)},${js(args)}).catch(e=>{throw new Error(${js(name)}+" "+String(e))})`,
  );
async function click(app, sel) {
  const point = await app.evaluate(`(() => {
    const el = document.querySelector(${js(sel)});
    if (!el) return null;
    el.scrollIntoView({ block:"center", behavior:"instant" });
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    const target = document.elementFromPoint(x,y);
    return { x, y, visible: el.contains(target), actual:target?.outerHTML.slice(0,100), open:el.closest("details")?.open };
  })()`);
  assert(point?.visible, "control visible " + sel + " " + JSON.stringify(point));
  const { x, y } = point;
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await app.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function key(app, name) {
  const code = { Enter: 13, Space: 32, Tab: 9, Escape: 27, ArrowDown: 40, End: 35 }[name];
  for (const type of ["keyDown", "keyUp"])
    await app.send("Input.dispatchKeyEvent", {
      type,
      key: name === "Space" ? " " : name,
      code: name,
      text: type === "keyDown" && name === "Enter" ? "\r" : "",
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
    });
}
const afterLayout = (app) =>
  app.evaluate(
    "document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))",
  );
const size = async (app, width) => {
  await app.send("Emulation.setDeviceMetricsOverride", {
    width,
    height: Math.max(768, Math.round(width * 0.625)),
    deviceScaleFactor: 1,
    mobile: false,
  });
  await afterLayout(app);
};

function fixture(home, server, xml, options = {}) {
  fs.mkdirSync(path.join(home, "snapshots"), { recursive: true });
  const hash = Buffer.from(character).reduce(
    (h, n) => BigInt.asUintN(64, (h ^ BigInt(n)) * 1099511628211n),
    14695981039346656037n,
  );
  const file = path.join(home, "snapshots", hash.toString(16).slice(-8) + ".xml");
  const ids =
    xml
      ?.match(/<Spec [^>]*nodes="([^"]*)"/)?.[1]
      .split(",")
      .map(Number) ?? [];
  const linked = {
    url: "",
    league,
    account: "",
    characterName: character,
    className: xml?.match(/<Build [^>]*className="([^"]*)"/)?.[1] ?? "Huntress",
    ascendancy: xml?.match(/<Build [^>]*ascendClassName="(?!None)([^"]*)"/)?.[1] ?? "",
    level: 89,
    fetchedTsMs: Date.now() - (options.age ?? 900000),
    passiveGraphIds: ids,
  };
  const progress = {
    pinnedCharacter: character,
    characterPicks: [{ name: character, tsMs: Date.now() - 86400000 }],
    pickedCharacters: [character],
    manualLevelOverride: 89,
    manualLevelSetMs: Date.now(),
    characters: {
      [character]: {
        name: character,
        className: linked.className,
        level: 89,
        lastSeenMs: Date.now(),
        manualLevelOverride: 89,
      },
    },
    linkedCharacters: {},
  };
  if (xml) {
    fs.writeFileSync(file, xml);
    progress.linkedCharacters[character] = linked;
  }
  write(path.join(home, "settings.json"), {
    pobRuntimeDir: options.missing ? null : runtime,
    gameDir: home,
    watch: false,
    upload: { enabled: false, server, groups: {} },
  });
  write(path.join(home, "progress.json"), options.unknown ? {} : progress);
}

async function plainEquipment(exe, home, xml, base) {
  const api = await mockSyncServer();
  let app;
  try {
    fixture(home, api.base, xml.replace('level="89"', 'level="40"'));
    const settings = path.join(home, "settings.json");
    write(settings, {
      ...read(settings),
      upload: { enabled: true, server: api.base, groups: { gear: true } },
    });
    const file = path.join(home, "progress.json");
    const p = read(file);
    delete p.manualLevelOverride;
    delete p.manualLevelSetMs;
    delete p.characters[character].manualLevelOverride;
    p.characters[character].level = p.linkedCharacters[character].level = 40;
    p.linkedCharacters[character].fetchedTsMs = base - 2000;
    p.characters[character].lastSeenMs = base - 1000;
    write(file, p);
    const log = logWriter();
    log.raw(base, "***** LOG FILE OPENING *****");
    areaLines(log, base + 1000, "G2_10_1", 32);
    log.at(base + 3000, ": " + character + " (Huntress) is now level 40");
    log.at(base + 4000, "[WINDOW] Lost focus");
    const logFile = path.join(home, "logs", "Client.txt");
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, log.text());
    app = await launch({ exe, home });
    await app.until(
      "!!window.__TAURI__ && document.body.dataset.view==='journey'",
      "campaign opens Journey",
      STARTUP_MS,
    );
    await invoke(app, "ingest_now");
    const confirmed = await invoke(app, "select_character", { name: character });
    assert.equal(confirmed.run.characterConfidence, "confirmed");
    await click(app, "[data-nav=gear]");
    const calc = async () => (await invoke(app, "pob_calc", { options: { bossMode: "" } })).calc;
    const initial = await calc();
    const up = logWriter();
    up.at(base + 8000, ": " + character + " (Huntress) is now level 41");
    fs.appendFileSync(logFile, up.text());
    const entered = await invoke(app, "ingest_now");
    assert.equal(entered.run.level, 41);
    const after = (await invoke(app, "pob_status")).calc;
    await invoke(app, "upload_sync_now");
    const body = api.payloads.at(-1)?.parsed;
    assert(body);
    const compare = await invoke(app, "pob_compare_item", { raw: TEST_RING });
    const recalc = await calc();
    const summary = (c) => c && [c.combinedDps, c.life, c.ehp].map((n) => Number(n.toFixed(3)));
    console.log(
      "plain parity",
      path.basename(exe),
      JSON.stringify({
        before: summary(initial),
        after: summary(after),
        recalc: summary(recalc),
        ehpDelta: compare.ehpDeltaPct,
        upload: summary(body.gear?.pob),
        body: Object.keys(body),
      }),
    );
    for (const result of [initial, after, recalc]) if (result) delete result.computedTsMs;
    return { initial, after, recalc, compare, body };
  } finally {
    if (app) await app.close();
    await new Promise((resolve) => api.server.close(resolve));
  }
}

export async function advisorLane(ctx, check, { workerWrites, workerPids, workerPriority }) {
  const root = path.join(ctx.root, "advisor");
  const requests = [];
  let code = 200;
  const api = http.createServer((req, res) => {
    if (req.url.startsWith("/repos/")) {
      setTimeout(() => {
        res.writeHead(503);
        res.end();
      }, 900);
      return;
    }
    requests.push({
      path: req.url,
      tag: req.headers["if-none-match"],
      auth: req.headers.authorization,
      id: req.headers["x-install-id"],
    });
    const item = { ex: 2, low: 1, high: 3, volume: 100, thin: false };
    const items = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => ["Metadata/Items/Currency/DistilledEmotion" + (i + 1), item]),
    );
    res.writeHead(code, { "Content-Type": "application/json", ETag: '"market-v1"' });
    res.end(
      code === 200
        ? JSON.stringify({ slug, league, hour: new Date(Date.now() - 7200000).toISOString(), items })
        : "",
    );
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const server = "http://127.0.0.1:" + api.address().port;
  const { dual } = proofBuilds();
  let app, launchedAt;
  const start = async (home, extra = {}) => {
    const env = { APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local") };
    for (const folder of Object.values(env)) fs.mkdirSync(folder, { recursive: true });
    Object.assign(env, extra, { WAYOFEXILE_POB_RELEASE_BASE: server });
    launchedAt = performance.now();
    app = await launch({ exe: ctx.appExe, home, env });
    await app.until(
      "!!document.querySelector('#advisor .ad-list') && !!window.__TAURI__",
      "Advisor shell",
      STARTUP_MS,
    );
    await size(app, 1280);
    await app.until(
      `${status}!==undefined || document.body.dataset.view==="journey"`,
      "Advisor shell",
      STARTUP_MS,
    );
  };
  const shot = async (name) => {
    if (!ctx.shots) return;
    await app.until("!document.querySelector('.ad-map:not([data-drawn])')", "route artwork");
    await afterLayout(app);
    await app.screenshot(path.join(ctx.shots, "advisor-" + name + ".png"));
  };
  const stop = async () => {
    if (!app) return;
    const launched = app;
    app = null;
    assert.equal(await launched.close(), 0);
    assert.deepEqual(launched.problems, []);
  };
  const test = async (name, fn) =>
    check("app: Advisor " + name, async () => {
      try {
        await fn();
      } finally {
        await stop();
      }
    });
  const page = () => invoke(app, "pob_advice", { character });
  const rows = () => app.until(`!!${selected}`, "first rows", 30000);
  const ready = () => app.until(`${status}==="ready"`, "all six sections", 90000);
  const waitState = async (state) => {
    await app.until(`${status}===${js(state)}`, state, 20000);
    await afterLayout(app);
  };
  const home = path.join(root, "main");
  try {
    if (fs.existsSync(path.join(runtime, "lua51.dll"))) {
      await test("keeps campaign Equipment, comparisons and upload after level-up", async () => {
        const base = Date.now() - 90000;
        const reference = process.env.ADVISOR_REFERENCE;
        const before =
          reference && (await plainEquipment(reference, path.join(root, "reference"), dual, base));
        const result = await plainEquipment(ctx.appExe, path.join(root, "campaign-plain"), dual, base);
        assert(result.after && result.body.gear.pob);
        assert.deepEqual(result.after, result.initial);
        assert.deepEqual(result.recalc, result.initial);
        if (before) assert.deepEqual(result, before);
      });
      if (process.env.ADVISOR_PARITY_ONLY) return;
      await test("keeps the Equipment resistance warning after an advice reload", async () => {
        const dir = path.join(root, "resistance");
        fixture(dir, server, dual.replace("+25% to Fire Resistance", "+165% to Fire Resistance"));
        await start(dir);
        await rows();
        const generation = await app.evaluate(gen);
        const original = (await invoke(app, "pob_status")).calc;
        await invoke(app, "set_manual_level", { level: 90 });
        await app.until(`${gen}>${generation} && !!${selected}`, "same snapshot at a new live level", 30000);
        const calc = (await invoke(app, "pob_status")).calc;
        assert.deepEqual(calc, original);
        assert(calc.fireRes >= calc.fireResMax, "Fire resistance capped on Equipment");
        const raw = TEST_RING.replace("+15% to Fire Resistance", "-180% to Fire Resistance");
        const impact = await invoke(app, "pob_compare_item", { raw });
        assert(
          impact.tips.some((t) => t.includes("Drops Fire Res below")),
          JSON.stringify(impact.tips),
        );
      });
      let plainRing;
      const normalOptions = { skillGroup: 2, weaponSet: 2, bossMode: "None" };
      let normalRing;
      const startEquipment = async (name, env) => {
        const dir = path.join(root, name);
        fixture(dir, server, dual);
        const progress = path.join(dir, "progress.json");
        const p = read(progress);
        p.manualLevelOverride =
          p.characters[character].manualLevelOverride =
          p.characters[character].level =
          p.linkedCharacters[character].level =
            40;
        write(progress, p);
        await start(dir, env);
        assert.equal(await app.evaluate("document.body.dataset.view"), "journey");
        await click(app, "[data-nav=gear]");
        return dir;
      };
      await test("captures Equipment comparisons before visiting Advisor", async () => {
        await startEquipment("comparisons");
        plainRing = await invoke(app, "pob_compare_item", { raw: TEST_RING });
        const normal = await invoke(app, "pob_calc", { options: normalOptions });
        assert.equal(normal.calc.weaponSet, 2);
        normalRing = await invoke(app, "pob_compare_item", { raw: TEST_RING });
        assert.notDeepEqual(normalRing, plainRing);
      });
      const gradeRing = () => invoke(app, "grade_item_text", { raw: TEST_RING });
      await test("publishes the verdict before announcing the item", async () => {
        await startEquipment("announce");
        await app.evaluate(`(async () => {
          window.announcements = [];
          let last = null;
          const listen = window.__TAURI__.event.listen;
          await listen("wayofexile:state", e => { last = e.payload.lastGradedItem; });
          await listen("wayofexile:item-graded", e => window.announcements.push([last, e.payload]));
        })()`);
        const result = await gradeRing();
        assert(result?.pobImpact);
        await app.until("window.announcements.length", "grade event");
        assert.deepEqual(await app.evaluate("window.announcements"), [[result, result]]);
      });
      for (const advice of [false, true]) {
        await test("updates the last item for new Equipment settings " + (advice ? "after Advisor" : "before Advisor"), async () => {
          await startEquipment(advice ? "after-advice" : "before-advice");
          assert.deepEqual((await gradeRing()).pobImpact, plainRing);
          await app.evaluate(`(async () => {
            window.equipmentChanges = [];
            await window.__TAURI__.event.listen("wayofexile:state", e => {
              window.equipmentChanges.push(e.payload.lastGradedItem);
            });
          })()`);
          let options = {};
          for (const patch of [{ weaponSet: 2 }, { skillGroup: 2 }, { bossMode: "None" }]) {
            if (advice) await invoke(app, "pob_advice", { character, retry: true });
            await app.evaluate("window.equipmentChanges.length = 0");
            options = { ...options, ...patch };
            const next = await invoke(app, "pob_calc", { options });
            const group = options.skillGroup ?? 1;
            assert.equal(next.calc.mainSocketGroup, group);
            assert.equal(next.calc.weaponSet, group, "each skill in this build uses its own weapon set");
            if (options.bossMode) assert.equal(next.calc.bossMode, options.bossMode);
            const expected = await invoke(app, "pob_compare_item", { raw: TEST_RING });
            if (options.bossMode) assert.deepEqual(expected, normalRing);
            await app.until("window.equipmentChanges.at(-1)?.pobImpact", "updated verdict");
            const states = await app.evaluate("window.equipmentChanges");
            assert.equal(states[0], null, "hide the previous verdict while recalculating");
            for (const verdict of states.filter(Boolean)) assert.deepEqual(verdict.pobImpact, expected);
            assert.deepEqual((await invoke(app, "app_state")).lastGradedItem.pobImpact, expected);
          }
        });
      }
      const restoredVerdict = async (reason) => {
        await app.until('window.__TAURI__.core.invoke("app_state").then(s => !!s.lastGradedItem?.pobImpact)', reason, 10000);
        return (await invoke(app, "app_state")).lastGradedItem;
      };
      await test("keeps the new Equipment verdict when Advisor interrupts recalculation", async () => {
        await startEquipment("interrupted");
        assert((await gradeRing()).pobImpact);
        const result = await app.evaluate(`(async () => {
          const { core, event } = window.__TAURI__;
          const stop = await event.listen("wayofexile:state", ({ payload }) => {
            if (payload.lastGradedItem) return;
            stop();
            document.querySelector("[data-nav=advisor]").click();
          });
          return core.invoke("pob_calc", { options: ${js(normalOptions)} }).catch(String);
        })()`);
        assert.equal(result, "PoB2 calculation superseded");
        assert.deepEqual((await restoredVerdict("verdict after Advisor interrupted Equipment")).pobImpact, normalRing);
      });
      await test("recalculates an absent verdict with unchanged Equipment options", async () => {
        const dir = await startEquipment("retry");
        await invoke(app, "pob_calc", { options: normalOptions });
        const original = await gradeRing();
        assert(original?.pobImpact);
        const file = path.join(dir, "last-item.json");
        fs.unlinkSync(file);
        assert.equal((await invoke(app, "app_state")).lastGradedItem, null);
        await invoke(app, "pob_calc", { options: normalOptions });
        assert.deepEqual(await restoredVerdict("verdict after Recalculate"), original);
      });
      await test("drops queued items before they reach PoB2", async () => {
        await startEquipment("queue");
        await invoke(app, "pob_compare_item", { raw: TEST_RING });
        const before = workerWrites(app, ctx.appExe);
        const results = await app.evaluate(`(async () => {
          const invoke = window.__TAURI__.core.invoke;
          const calc = invoke("pob_calc", { options: ${js(normalOptions)} });
          const requests = [];
          for (let i = 0; i < 8; i++) {
            await new Promise(resolve => setTimeout(resolve, 6));
            requests.push(invoke("grade_item_text", {
              raw: ${js(TEST_RING)}.replace("Test Band", "Queued Band " + i)
            }));
          }
          await new Promise(resolve => setTimeout(resolve, 12));
          requests.push(invoke("grade_item_text", { raw: ${js(TEST_RING)} }));
          await calc;
          return Promise.all(requests);
        })()`);
        const writes = workerWrites(app, ctx.appExe) - before;
        console.log("PoB2 worker writes for reload and burst", writes);
        assert.deepEqual(results.at(-1)?.pobImpact, normalRing);
        assert.deepEqual((await invoke(app, "app_state")).lastGradedItem, results.at(-1));
        assert(writes > 0 && writes <= 3, "expected writes for the reload, at most one active item and the last copy, saw " + writes);
      });
      await test("closing while comparing keeps the previous verdict", async () => {
        const dir = await startEquipment("closing");
        assert((await gradeRing()).pobImpact);
        const file = path.join(dir, "last-item.json");
        const previous = read(file);
        assert.equal(previous.grade.name, "Test Band");
        await invoke(app, "pob_advice", { character, retry: true });
        await app.evaluate(`(() => {
          window.__TAURI__.core.invoke("grade_item_text", { raw: ${js(TEST_RING.replace("Test Band", "Pending Band"))} });
          return true;
        })()`);
        await stop();
        assert.deepEqual(read(file), previous);
      });
      const verifyComparison = async (expected) => {
        const started = performance.now();
        const actual = await invoke(app, "pob_compare_item", { raw: TEST_RING });
        const ms = Math.round(performance.now() - started);
        console.log("Advisor comparison", ms, actual.dpsMetricLabel, actual.ehpDeltaPct);
        assert.deepEqual(actual, expected);
        assert(ms < 500, "loaded comparison took " + ms + " ms");
        return ms;
      };

      await test("shows trade-offs and keeps the reader's place", async () => {
        const dir = path.join(root, "tradeoffs");
        const gear = dual
          .replace("Rune: Desert Rune", "Rune: Mind Rune")
          .replace(
            "Lapis Amulet\nLevelReq: 1\nImplicits: 0",
            "Lapis Amulet\nLevelReq: 1\nImplicits: 1\n{enchant}Allocates Light on your Feet",
          )
          .replace(
            '<ItemSet id="1">',
            `<Item id="6">
Rarity: RARE
Trail Boots
Rawhide Boots
LevelReq: 1
Sockets: S
Rune: Farrul's Rune of the Chase
Implicits: 0
</Item>
<Item id="7">
Rarity: RARE
Trail Vest
Rusted Cuirass
LevelReq: 1
Sockets: S
Rune: Mind Rune
Implicits: 0
</Item>
<ItemSet id="1"><Slot name="Boots" itemId="6"/><Slot name="Body Armour" itemId="7"/>`,
          );
        fixture(dir, server, gear);
        const prefs = path.join(dir, "advisor.json");
        write(prefs, { [character]: 7 });
        await start(dir);
        await ready();
        const result = await page();
        const verify = (label, fn) => check("app: Advisor " + label, fn);
        await verify("automatic choice starts at the top and keeps one page", async () => {
          assert(
            await app.evaluate(
              "document.querySelector('.ad-row').ariaPressed==='true' && document.querySelectorAll('.ad-row').length<=60",
            ),
          );
          assert(!(await app.evaluate("document.querySelector('.ad-top').innerText.includes('Assumed')")));
        });
        await verify("cache names the engine rules", async () => {
          const file = await waitFile(() => jsonIn(path.join(dir, "advisor-cache")), "Advisor cache saved after all six sections");
          assert(read(file).rules?.length);
        });
        for (const [kind, slot, stat] of [
          ["runes", "Boots", "Movement Speed"],
          ["runes", "Helmet", "Mana"],
          ["anoints", "Amulet", "Hinder"],
          ["swaps", null, "Stun"],
          ["refunds", null, ""],
        ]) {
          await verify("Gives up on " + (slot || kind), async () => {
            await click(app, "[data-filter=" + kind + "]");
            const row = result.sections[kind].rows.find((r) =>
              slot ? r.slot === slot : kind === "refunds" || r.title.includes("Heavy Ammunition"),
            );
            assert(row, kind + " fixture");
            const selector = '.ad-row[data-id="' + row.id + '"]';
            await click(app, selector);
            const [line, panel] = await app.evaluate(
              "[document.querySelector(" +
                js(selector) +
                ").innerText,document.querySelector('.ad-results').innerText]",
            );
            if (kind === "anoints" || kind === "runes") {
              const group = await app.evaluate(
                "document.querySelector(" + js(selector) + ").getAttribute('aria-describedby')",
              );
              const heading = await app.evaluate("document.getElementById(" + js(group) + ")?.innerText");
              assert(
                heading?.includes("Replaces " + row.replaces) &&
                  heading.includes("Gives up:") &&
                  heading.toLowerCase().includes(stat.toLowerCase()),
                "shared replacement for " + slot,
              );
              assert(!line.includes("Gives up:") && !line.includes(row.replaces));
            } else assert(line.includes("Gives up:"));
            assert(panel.includes("Gives up:") && panel.toLowerCase().includes(stat.toLowerCase()), panel);
            await app.evaluate("document.querySelector('.ad-results').scrollIntoView({block:'nearest'})");
            await shot("gives-up-" + (slot || kind).toLowerCase());
            if (slot === "Boots" || slot === "Amulet") {
              await click(app, ".ad-row");
              for (const width of [960, 1280]) {
                await size(app, width);
                await app.evaluate("document.querySelector('.ad-list').scrollTop=0;true");
                await shot(kind + "-" + width);
                assert(
                  await app.evaluate(
                    "[...document.querySelectorAll('.ad-replacement,.ad-list,.ad-side')].every(el=>el.scrollWidth<=el.clientWidth+1)",
                  ),
                );
              }
              assert(
                await app.evaluate(
                  "[...document.querySelectorAll('.ad-row')].every(r=> !r.innerText.includes('Gives up:') && !r.innerText.includes('Replaces '))",
                ),
              );
              assert(
                await app.evaluate("!document.querySelector('.ad-alt')?.textContent.includes('Gives up:')"),
              );
            }
          });
        }
        await verify("keyboard Show more brings a new grouped rune into view", async () => {
          await click(app, "[data-filter=runes]");
          const previous = await app.evaluate("[...document.querySelectorAll('.ad-row')].map(el=>el.dataset.id)");
          await click(app, ".ad-row");
          await key(app, "Tab");
          await app.until("document.activeElement.matches('[data-more=main]')", "tab to Show more");
          await key(app, "Enter");
          await afterLayout(app);
          const focus = await app.evaluate(`(()=>{
            const el=document.activeElement, rect=el.getBoundingClientRect();
            const visible=y=>el.contains(document.elementFromPoint(rect.x+rect.width/2,y));
            return {id:el.dataset.id, visible:visible(rect.top+5)&&visible(rect.bottom-5), top:rect.top,bottom:rect.bottom};
          })()`);
          assert(focus.id && !previous.includes(focus.id) && focus.visible, JSON.stringify(focus));
        });
        await verify("All keeps each replacement and its own stat lines", async () => {
          await click(app, "[data-filter=all]");
          assert(
            await app.evaluate(
              "[...document.querySelectorAll('.ad-row:is([data-kind=runes],[data-kind=anoints])')].some(el=>el.innerText.includes('Replaces ') && el.innerText.includes('Gives up:'))",
            ),
          );
        });
        await verify("support alternatives beat an empty socket", async () => {
          const group = result.sections.supports.rows.find((r) => !r.lineage);
          const options = [group, ...group.alternatives];
          const empty = options.find((r) => r.id.startsWith("support-remove:"));
          assert(empty && options.every((o) => o.score >= empty.score));
          assert(options.every((o, i) => !i || o.score <= options[i - 1].score));
        });
        await verify("dismissal selects the next decision at the same position", async () => {
          await click(app, "[data-filter=passives]");
          await click(app, ".ad-row:nth-of-type(12)");
          const pos = await app.evaluate("document.querySelector('.ad-list').scrollTop");
          const next = await app.evaluate("document.querySelectorAll('.ad-row')[12].dataset.id");
          await click(app, "[data-dismiss=skip]");
          await app.until("document.activeElement.dataset.id===" + js(next), "same index after skip");
          assert(Math.abs(pos - (await app.evaluate("document.querySelector('.ad-list').scrollTop"))) < 50);
          assert.equal(typeof read(prefs)[character], "object");
        });
        for (const kind of ["runes", "anoints", "supports"])
          await verify("Done covers one " + kind + " slot", async () => {
            await click(app, "[data-filter=" + kind + "]");
            const id = await app.evaluate(`${selected}.dataset.id`);
            const match = kind === "anoints" ? "anoint:" : id.split(":").slice(0, 3).join(":") + ":";
            await click(app, "[data-dismiss=done]");
            await app.until(
              "![...document.querySelectorAll('.ad-row')].some(r=>r.dataset.id.startsWith(" +
                js(match) +
                "))",
              "no stale alternative for " + kind,
            );
          });
        await verify("unsaved choices stay in this session", async () => {
          fs.renameSync(prefs, prefs + ".saved");
          fs.mkdirSync(prefs);
          await click(app, "[data-filter=all]");
          await click(app, "[data-dismiss=skip]");
          await app.until(
            "document.querySelector('.ad-top').textContent.includes('Could not save your choices') && !!document.querySelector('.ad-row')",
            "save failure keeps rows",
          );
          assert(Object.values((await page()).preferences.dismissed).filter((s) => s === "skip").length >= 2);
          await shot("unsaved");
        });
      });
      await test("answers several questions before applying one change", async () => {
        const dir = path.join(root, "batch");
        fixture(dir, server, dual);
        await start(dir);
        await ready();
        const saved = await page();
        const row = saved.sections.anoints.conditional.find(
          (r) => r.assumes.filter((q) => q.kind === "bool").length >= 2,
        );
        assert(row);
        await click(app, "[data-filter=anoints]");
        const selector = '.ad-row[data-id="' + row.id + '"]';
        for (let i = 0; i < 8 && !(await app.evaluate("!!document.querySelector(" + js(selector) + ")")); i++)
          await click(app, "[data-more=conditional]");
        await click(app, selector);
        const ids = row.assumes
          .filter((q) => q.kind === "bool")
          .slice(0, 2)
          .map((q) => q.id);
        const no = (id) => '.ad-question[data-question="' + id + '"] button:nth-of-type(2)';
        await click(app, no(ids[0]));
        await app.until("document.getElementById('ad-apply')?.hidden===false", "Apply before calculating");
        assert.equal(await app.evaluate(gen), saved.generation);
        await click(app, no(ids[1]));
        await shot("batch");
        await click(app, "#ad-apply");
        await app.until(`${gen}>${saved.generation}&&!!${selected}`, "batched answers applied", 30000);
        const after = await page();
        assert(ids.every((id) => after.preferences.conditions[id] === false));
        assert.equal(after.generation, saved.generation + 1);
        await app.until(
          "document.activeElement.matches(" + js(no(ids[1])) + ")",
          "the matching No button has focus",
        );
        await key(app, "Tab");
        await key(app, "Enter");
        await app.until("document.getElementById('ad-apply')?.hidden===false", "one answer edited");
        await click(app, "[data-filter=all]");
        await app.until(
          `${gen}>${after.generation} && !!${selected}`,
          "leaving the row applies the edit",
          30000,
        );
        assert(!Object.hasOwn((await page()).preferences.conditions, ids[1]));
      });
      await test("keeps the running calculation after picking the same character", async () => {
        const dir = path.join(root, "same-character");
        fixture(dir, server, dual);
        await start(dir);
        await rows();
        const prior = await app.evaluate(gen);
        assert.equal(await app.evaluate(status), "loading", "the character is picked during the run");
        await invoke(app, "select_character", { name: character });
        await ready();
        assert.equal(await app.evaluate(gen), prior, "the same character keeps its calculation");
        await click(app, ".ad-row[data-kind=supports]");
        await app.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: 300,
          y: 460,
          deltaX: 0,
          deltaY: 1200,
        });
        await app.until(
          "document.querySelector('.ad-list').scrollTop>500",
          "list scrolled before changing skills",
        );
        await click(app, ".ad-pick:has(strong) summary");
        await click(app, '.ad-skills input[value="1"]');
        await click(app, '.ad-skills input[value="2"]');
        await click(app, ".ad-skills .sd-btn-primary");
        await app.until(
          `${gen}>${prior} && ${status}==="loading" && !!document.querySelector(".ad-row") && !${selected}`,
          "incoming rows drawn while prior selection is missing",
          20000,
        );
        assert.equal(await app.evaluate("document.querySelector('.ad-list').scrollTop"), 0);
        await shot("recalculating");
        await ready();
        assert(
          await app.evaluate(
            "document.querySelector('.ad-list').scrollTop===0 && document.querySelector('.ad-row').ariaPressed==='true'",
          ),
        );
      });
      const idleAfter = (secs) => ({ WAYOFEXILE_POB_IDLE_SECS: String(secs) });
      const scratchOf = (dir, launched = app) =>
        fs.readdirSync(path.join(dir, "temp")).filter((name) => name.startsWith(`wayofexile-pob-worker-${launched.pid}-`));
      const workerIn = (dir) => {
        const [only, ...others] = scratchOf(dir);
        assert(only && !others.length, "one PoB2 worker scratch folder, saw " + JSON.stringify([only, ...others]));
        return only;
      };
      const watchEngine = () =>
        app.evaluate(`(async () => {
          window.engineEvents = [];
          for (const name of ["wayofexile:pob-calc", "wayofexile:advice", "wayofexile:advice-paused", "wayofexile:item-graded"])
            await window.__TAURI__.event.listen(name, () => window.engineEvents.push(name));
          return true;
        })()`);
      const settled = async (name, args) => {
        await app.evaluate(`window.settled = null;
          window.__TAURI__.core.invoke(${js(name)},${js(args)}).then(value => { window.settled = { value }; }, error => { window.settled = { error: String(error) }; }); true`);
        const { value, error } = await app.until("window.settled", name + " settles", 60000);
        if (error) throw new Error(name + " " + error);
        return value;
      };
      const idleStop = async (dir, worker, secs) => {
        await waitFile(() => !scratchOf(dir).includes(worker), "idle PoB2 worker stops", (secs + 20) * 1000);
        assert.deepEqual(scratchOf(dir), []);
        assert.deepEqual(workerPids(app, ctx.appExe), []);
      };
      const closeLeavesNoWorker = async (dir) => {
        const launched = app;
        await stop();
        assert.deepEqual(workerPids(launched, ctx.appExe), []);
        assert.deepEqual(scratchOf(dir, launched), []);
      };
      await test("stops the idle PoB2 worker and reloads it for the next copied item", async () => {
        const secs = 10;
        const dir = await startEquipment("idle-equipment", idleAfter(secs));
        await invoke(app, "pob_calc", { options: normalOptions });
        assert.deepEqual((await gradeRing()).pobImpact, normalRing);
        const first = workerIn(dir);
        await watchEngine();
        const used = performance.now();
        while (performance.now() - used < secs * 1500) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          assert.deepEqual(await invoke(app, "pob_compare_item", { raw: TEST_RING }), normalRing);
        }
        assert.equal(workerIn(dir), first, "use closer together than the idle time keeps the worker");
        const calc = (await invoke(app, "pob_status")).calc;
        const item = (await invoke(app, "app_state")).lastGradedItem;
        await idleStop(dir, first, secs);
        assert.deepEqual(await app.evaluate("window.engineEvents"), []);
        assert.deepEqual((await invoke(app, "pob_status")).calc, calc);
        assert.deepEqual((await invoke(app, "app_state")).lastGradedItem, item);
        const began = performance.now();
        const copied = await settled("grade_item_text", { raw: TEST_RING });
        console.log("First copied item after an idle stop (ms)", Math.round(performance.now() - began));
        assert.deepEqual(copied.pobImpact, normalRing);
        assert.notEqual(workerIn(dir), first, "the next item starts a new worker");
        await app.evaluate(`window.__TAURI__.core.invoke("pob_calc", { options: ${js({ ...normalOptions, bossMode: "pinnacle" })} }); true`);
        await closeLeavesNoWorker(dir);
      });
      await test("keeps a finished Advisor page when its idle PoB2 worker stops", async () => {
        const secs = 2;
        const dir = path.join(root, "idle-advisor");
        fixture(dir, server, dual);
        await start(dir, idleAfter(secs));
        await rows();
        const seen = new Set(scratchOf(dir));
        const watch = setInterval(() => scratchOf(dir).forEach((name) => seen.add(name)), 50);
        const began = performance.now();
        try {
          await ready();
        } finally {
          clearInterval(watch);
        }
        const run = Math.round(performance.now() - began);
        console.log("Advisor run after its first rows with a 2 s idle time (ms)", run);
        assert(run > secs * 1000, "the run outlasts the idle time");
        assert.equal(seen.size, 1, "one worker serves the whole run, saw " + JSON.stringify([...seen]));
        assert.deepEqual((await gradeRing()).pobImpact, plainRing);
        const before = await page();
        const calc = (await invoke(app, "pob_status")).calc;
        const item = (await invoke(app, "app_state")).lastGradedItem;
        await watchEngine();
        assert.deepEqual(await invoke(app, "pob_compare_item", { raw: TEST_RING }), plainRing);
        await waitFile(() => !scratchOf(dir).length, "idle PoB2 worker stops", (secs + 20) * 1000);
        assert.deepEqual(workerPids(app, ctx.appExe), []);
        assert.deepEqual(await app.evaluate("window.engineEvents"), []);
        assert.deepEqual((await invoke(app, "pob_status")).calc, calc);
        assert.deepEqual((await invoke(app, "app_state")).lastGradedItem, item);
        const after = await page();
        assert.deepEqual([after.generation, after.status, after.sections], [before.generation, before.status, before.sections]);
        const first = await invoke(app, "pob_advice", { character, retry: true });
        await waitFile(() => scratchOf(dir).length, "a retry starts a PoB2 worker", 10000);
        const second = await invoke(app, "pob_advice", { character, retry: true });
        assert(second.generation > first.generation && second.status === "loading", "the second retry replaces the first while its build loads");
        const deadline = performance.now() + 60000;
        let retried = second;
        while (retried.status === "loading" && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          retried = await page();
        }
        assert.deepEqual([retried.generation, retried.status, retried.error], [second.generation, "ready", null]);
        await closeLeavesNoWorker(dir);
      });
      let uninterrupted;
      const rowsOf = (sections) => JSON.parse(JSON.stringify(sections, (key, value) => (key === "priceHour" ? undefined : value)));
      for (const copied of [false, true])
        await test("finishes a run paused past the idle time with the rows of an uninterrupted run" + (copied ? " after a copied item" : ""), async () => {
          if (!uninterrupted) {
            const reference = path.join(root, "idle-reference");
            fixture(reference, server, dual);
            await start(reference);
            await ready();
            uninterrupted = rowsOf((await page()).sections);
            await stop();
          }
          const secs = 10;
          const dir = path.join(root, copied ? "idle-resume-copied" : "idle-resume");
          fixture(dir, server, dual);
          await start(dir, idleAfter(secs));
          await rows();
          const first = workerIn(dir);
          await click(app, ".ad-row");
          const picked = await app.evaluate(`${selected}.dataset.id`);
          const log = logWriter();
          const now = Date.now();
          log.raw(now - 2000, "***** LOG FILE OPENING *****");
          log.at(now, "[WINDOW] Gained focus");
          fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
          fs.writeFileSync(path.join(dir, "logs", "Client.txt"), log.text());
          await invoke(app, "ingest_now");
          await invoke(app, "set_overlay_visible", { visible: true });
          await invoke(app, "set_overlay_edit_mode", { editMode: true });
          await app.until("document.querySelector('.ad-count')?.textContent.includes('Paused')", "run pauses for the game", 10000);
          assert.equal(await app.evaluate(status), "loading", "paused before the run finished");
          const generation = await app.evaluate(gen);
          const shown = await app.evaluate("document.querySelectorAll('.ad-row').length");
          await idleStop(dir, first, secs);
          await app.evaluate(`window.rowCounts = [];
            requestAnimationFrame(function track() { rowCounts.push(document.querySelectorAll('.ad-row').length); if (${status}==="loading") requestAnimationFrame(track); }); true`);
          let replacement;
          if (copied) {
            assert.deepEqual(await settled("pob_compare_item", { raw: TEST_RING }), plainRing);
            replacement = workerIn(dir);
          }
          if (copied) await click(app, "#ad-now");
          else {
            const focus = async (line) => {
              const written = log.text().length;
              log.at(Date.now(), "[WINDOW] " + line);
              fs.appendFileSync(path.join(dir, "logs", "Client.txt"), log.text().slice(written));
              await invoke(app, "ingest_now");
            };
            await focus("Lost focus");
            await waitFile(() => scratchOf(dir).length, "the run starts a new PoB2 worker", 10000);
            await focus("Gained focus");
          }
          await ready();
          const resumed = workerIn(dir);
          if (copied) assert.equal(resumed, replacement, "the resumed run uses the worker the copied item started");
          else assert.notEqual(resumed, first, "the resumed run starts a new worker");
          const result = await page();
          assert.equal(result.generation, generation);
          assert.equal(result.error, null);
          assert.deepEqual(rowsOf(result.sections), uninterrupted);
          assert(Math.min(...(await app.evaluate("window.rowCounts"))) >= shown, "rows already shown stay while the run resumes");
          assert.equal(await app.evaluate(`${selected}.dataset.id`), picked);
          await closeLeavesNoWorker(dir);
        });
      const finishedPage = async (generation) => {
        const deadline = performance.now() + 90000;
        for (;;) {
          const current = await page();
          if (current.generation === generation && current.status !== "loading" && current.priceStatus !== "loading")
            return current;
          assert(performance.now() < deadline, "calculation " + generation + " did not finish");
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      };
      const fullCalculation = async () =>
        finishedPage((await invoke(app, "pob_advice", { character, retry: true })).generation);
      await test("re-ranks a goal change during a run, a tagged death, another guide and league without calculating", async () => {
        const dir = path.join(root, "rerank");
        fixture(dir, server, dual);
        await start(dir);
        await rows();
        const generation = await app.evaluate(gen);
        assert.equal(await app.evaluate(status), "loading", "the goal changes during the run");
        await click(app, '[data-goal="survival"]');
        await app.until("document.querySelector('[data-goal=survival]').ariaPressed==='true'", "goal applied");
        assert.equal(await app.evaluate(status), "loading", "the run carries on after the goal change");
        assert.equal(await app.evaluate(gen), generation);
        await ready();
        const goal = await finishedPage(generation);
        assert.equal(goal.preferences.objective, "survival");
        const goalFull = await fullCalculation();
        assert(goalFull.generation > generation);
        assert.deepEqual(rowsOf(goal.sections), rowsOf(goalFull.sections), "the run ends with the rows of a full calculation for the new goal");
        const writes = workerWrites(app, ctx.appExe);
        for (const objective of ["damage", "survival"]) {
          await click(app, `[data-goal="${objective}"]`);
          await app.until(`document.querySelector('[data-goal=${objective}]').ariaPressed==='true'`, "goal " + objective);
          const regoaled = await page();
          assert.deepEqual([regoaled.generation, regoaled.preferences.objective], [goalFull.generation, objective]);
        }
        const log = logWriter();
        const at = Date.now() - 60000;
        log.raw(at, "***** LOG FILE OPENING *****");
        areaLines(log, at + 1000, "MapRustbowl", 75);
        for (let i = 1; i <= 3; i++) log.at(at + i * 5000, ": " + character + " has been slain.");
        log.at(at + 20000, "[WINDOW] Lost focus");
        fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
        fs.writeFileSync(path.join(dir, "logs", "Client.txt"), log.text());
        const deaths = (await invoke(app, "ingest_now")).run.deathLog;
        assert.equal(deaths.length, 3, "the log records three deaths");
        for (const { tsMs, occurrence } of deaths) await invoke(app, "tag_death", { tsMs, occurrence, cause: "fire" });
        const tagged = await page();
        assert.deepEqual([tagged.generation, tagged.target, tagged.taggedTarget], [goalFull.generation, "fire", true]);
        assert.notDeepEqual(rowsOf(tagged.sections), rowsOf(goalFull.sections), "a fire death re-ranks the rows");
        const guide = await invoke(app, "import_build_file", {
          fileName: "advisor-guide.build",
          bytes: [...Buffer.from("\ufeff" + buildPlannerJson("Advisor Guide").replace(/^\ufeff/, ""))],
        });
        assert.equal(guide.snapshot.activeBuild?.id, guide.selected.id);
        assert.equal((await page()).generation, goalFull.generation, "another guide keeps the rows");
        const progress = path.join(dir, "progress.json");
        const moved = read(progress);
        moved.linkedCharacters[character].league = "Dawn of the Hunt";
        moved.linkedCharacters[character].fetchedTsMs += 1000;
        write(progress, moved);
        await invoke(app, "ingest_now");
        assert.equal((await page()).generation, goalFull.generation, "another league keeps the rows");
        await app.until(
          `window.__TAURI__.core.invoke("pob_advice",{character:${js(character)}}).then(p=>p.priceStatus==="offline")`,
          "the other league has no prices from this server",
          15000,
        );
        const league = await finishedPage(goalFull.generation);
        assert.equal(workerWrites(app, ctx.appExe), writes, "re-ranking sends nothing to PoB2");
        const full = await fullCalculation();
        assert.deepEqual(rowsOf(league.sections), rowsOf(full.sections), "re-ranked rows match a full calculation");
        assert.deepEqual([full.target, full.preferences.objective, full.priceStatus], ["fire", "survival", "offline"]);
        const level = (await invoke(app, "set_manual_level", { level: 90 })).run.level;
        assert.equal(level, 90);
        const levelled = await page();
        assert(levelled.generation > full.generation && levelled.status === "loading", "a new level calculates again");
        await finishedPage(levelled.generation);
        assert(workerWrites(app, ctx.appExe) > writes, "the new level reaches PoB2");
      });
      await test("opens saved results without PoB2 and compares the next copied item as before", async () => {
        const dir = path.join(root, "saved");
        fixture(dir, server, dual);
        await start(dir);
        await ready();
        const finished = await page();
        const equipment = (await invoke(app, "pob_status")).calc;
        const verdict = (await gradeRing()).pobImpact;
        assert(equipment && verdict);
        await waitFile(() => jsonIn(path.join(dir, "advisor-cache")), "Advisor results saved");
        await stop();
        await start(dir);
        const seen = new Set();
        const watch = setInterval(() => scratchOf(dir).forEach((name) => seen.add(name)), 25);
        try {
          await ready();
          const reopened = await page();
          assert.deepEqual(rowsOf(reopened.sections), rowsOf(finished.sections));
          await app.until('window.__TAURI__.core.invoke("pob_status").then(s => !!s.calc)', "Equipment numbers restored", 10000);
          assert.deepEqual((await invoke(app, "pob_status")).calc, equipment);
          await new Promise((resolve) => setTimeout(resolve, 3000));
        } finally {
          clearInterval(watch);
        }
        assert.deepEqual([...seen], [], "no PoB2 worker while serving saved results");
        assert.deepEqual(workerPids(app, ctx.appExe), []);
        assert.deepEqual((await gradeRing()).pobImpact, verdict);
        assert.equal(workerIn(dir), `wayofexile-pob-worker-${app.pid}-1`, "the copied item starts the first worker");
        assert.equal(workerPriority(app, ctx.appExe), "BelowNormal", "the game keeps the CPU first");
        assert.deepEqual((await invoke(app, "pob_status")).calc, equipment);
        await stop();
        fixture(dir, server, dual.replace("+25% to Fire Resistance", "+165% to Fire Resistance"));
        await start(dir);
        await waitState("loading");
        await rows();
        assert.equal(workerIn(dir), `wayofexile-pob-worker-${app.pid}-1`, "new gear calculates again");
        await ready();
        await invoke(app, "pob_calc", { options: normalOptions });
        await fullCalculation();
        await stop();
        await start(dir);
        await ready();
        await waitFile(() => scratchOf(dir).length, "other Equipment options need PoB2 once", 10000);
        const defaults = await app.until('window.__TAURI__.core.invoke("pob_status").then(s => s.calc)', "default Equipment numbers", 20000);
        await waitFile(() => {
          const files = fs.readdirSync(path.join(dir, "advisor-cache")).map((name) => path.join(dir, "advisor-cache", name));
          const newest = files.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0];
          const { options } = read(newest).equipment;
          return options.skillGroup == null && options.weaponSet == null;
        }, "the default Equipment numbers are saved", 10000);
        await stop();
        await start(dir);
        await ready();
        await app.until('window.__TAURI__.core.invoke("pob_status").then(s => !!s.calc)', "Equipment numbers restored again", 10000);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        assert.deepEqual(scratchOf(dir), [], "the next open needs no PoB2 worker");
        assert.deepEqual((await invoke(app, "pob_status")).calc, defaults);
      });
      await test("reads the game log before starting PoB2 when the game has focus at open", async () => {
        const dir = path.join(root, "game-focused");
        fixture(dir, server, dual);
        const settings = path.join(dir, "settings.json");
        write(settings, { ...read(settings), watch: true });
        const log = logWriter();
        const now = Date.now();
        log.raw(now - 600000, "***** LOG FILE OPENING *****");
        for (let i = 0; i < 300000; i++) log.at(now - 590000, "Got Instance Details from login server");
        areaLines(log, now - 30000, "MapRustbowl", 75);
        log.at(now - 5000, "[WINDOW] Gained focus");
        fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
        fs.writeFileSync(path.join(dir, "logs", "Client.txt"), log.text());
        await start(dir);
        await rows();
        const opened = await page();
        assert(!opened.paused, "the focused main window lets the run start");
        const logRead = fs.statSync(path.join(dir, "journal.jsonl")).birthtimeMs;
        const worker = fs.statSync(path.join(dir, "temp", workerIn(dir))).birthtimeMs;
        console.log("First PoB2 worker after the first log read (ms)", Math.round(worker - logRead));
        assert(worker >= logRead, "PoB2 starts only after the first log read settles whether to pause");
        const shift = await app.evaluate(`(async () => {
          const p = await window.__TAURI__.core.invoke("pob_advice", { character: ${js(character)} });
          const before = ${selected}.dataset.id;
          const passives = p.sections.passives;
          const better = Array.from({ length: 40 }, (_, i) => ({ ...passives.rows[0], id: "passive:better:" + i, score: passives.rows[0].score + 40 - i }));
          await window.__TAURI__.event.emit("wayofexile:advice", {
            generation: p.generation, revision: p.revision + 0.5, status: "loading", baseline: p.baseline, target: p.target,
            sections: { passives: { ...passives, rows: [...better, ...passives.rows] } },
          });
          let shown = false;
          for (let i = 0; i < 30 && !shown; i++) {
            await new Promise(requestAnimationFrame);
            shown = !!document.querySelector('[data-id="passive:better:0"]');
          }
          return { before, shown, after: ${selected}?.dataset.id };
        })()`);
        assert(shift.shown, "better suggestions arrive during the run");
        assert.equal(shift.after, shift.before, "the highlighted suggestion stays while better ones arrive");
      });
      requests.length = 0;

      await test("loads both weapon sets, draws the selected route and compares during a run", async () => {
        fixture(home, server, dual);
        await start(home);
        await waitState("loading");
        await app.evaluate(`window.framesSeen=[]; window.started=performance.now();
          requestAnimationFrame(function track(now){framesSeen.push(now); if(${status}==="loading")requestAnimationFrame(track);}); true`);
        await shot("loading");
        await check("app: Advisor shows numbers as soon as the load finishes", async () => {
          await app.until("!!document.querySelector('.ad-skills')", "skills from load", 30000);
          assert(
            await app.evaluate(
              "document.querySelector('.ad-heading').innerText.includes('Damage / sec') && document.querySelector('.ad-heading').innerText.includes('Effective life')",
            ),
            "header numbers at load",
          );
        });
        await rows();
        const first = Math.round(performance.now() - launchedAt);
        const automatic = await app.evaluate(`${selected}.dataset.id`);
        await app.until("document.querySelectorAll('.ad-row').length>=3", "three suggestions");
        assert.equal(await app.evaluate(`${selected}.dataset.id`), automatic);
        await click(app, ".ad-row:nth-of-type(3)");
        const picked = await app.evaluate(`${selected}.dataset.id`);
        await app.until(
          "document.querySelector('.ad-list').scrollHeight>document.querySelector('.ad-list').clientHeight+500",
          "list can scroll",
        );
        await app.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: 300,
          y: 460,
          deltaX: 0,
          deltaY: 450,
        });
        await app.until("document.querySelector('.ad-list').scrollTop>300", "wheel scroll");
        const before = await app.evaluate(gen);
        assert.equal(await app.evaluate(status), "loading");
        const compare = await verifyComparison(plainRing);
        await app.until(
          `document.getElementById("advisor").dataset.firstPage==="true"`,
          "first four sections",
          60000,
        );
        const firstPage = Math.round(performance.now() - launchedAt);
        assert.equal(await app.evaluate(`${selected}.dataset.id`), picked);
        await ready();
        const frames = await app.evaluate(`framesSeen.slice(1).map((t,i)=>t-framesSeen[i])`);
        const ms = Math.round(performance.now() - launchedAt);
        assert.equal(await app.evaluate(`${selected}.dataset.id`), picked);
        assert(
          await app.evaluate("document.querySelector('.ad-list').scrollTop>300"),
          "wheel stays scrolled",
        );
        const memory = await invoke(app, "runtime_stats");
        console.log("Advisor timings (ms)", {
          first,
          firstPage,
          compare,
          ms,
          frames: frames.length,
          over33: frames.filter((n) => n > 33).length,
          longest: Math.max(...frames),
          memoryMiB: Math.round(memory.memoryBytes / 1048576),
        });
        const result = await page();
        assert.equal(result.generation, before);
        assert.equal(result.status, "ready");
        assert.equal(result.meta.characterLevel, 89);
        assert.deepEqual(result.meta.weaponSetsWithItems, [1, 2]);
        assert.deepEqual(result.meta.focusSkills, [1]);
        assert.equal(Object.keys(result.sections).length, 6);
        assert(result.sections.passives.rows.some((r) => r.weaponSet === 1));
        assert(result.sections.anoints.rows.some((r) => r.priceEx > 0));
        const firstKinds = await app.evaluate(
          "[...document.querySelectorAll('.ad-row')].slice(0,10).map(n=>n.dataset.kind)",
        );
        assert(new Set(firstKinds).size >= 3);
        assert(
          await app.evaluate(
            "['Damage','Survival','Effective life','Cost'].every(label=>document.querySelector('.ad-row').ariaLabel.includes(label))",
          ),
        );
        assert((await invoke(app, "pob_status")).calc.dpsMetricLabel === "Combined DPS");
        assert(result.sections.supports.rows.some((r) => r.lineage && r.alternatives.length > 0));
        assert(result.sections.supports.rows.some((r) => !r.lineage && r.alternatives.length > 0));
        await click(app, '[data-filter="all"]');
        await shot("all");
        await click(app, "[data-filter=runes]");
        const glacial = result.sections.runes.rows.find(
          (r) => r.title === "Perfect Glacial Rune" && r.slot === "Helmet",
        );
        assert(glacial && glacial.maxHit.fire < -10 && glacial.statLosses.FireResist < 0);
        assert.equal(glacial.weakestHitPct, 0);
        await click(app, '.ad-row[data-id="' + glacial.id + '"]');
        assert(
          await app.evaluate(`[".ad-side .ad-results .ad-loss", ".ad-row[aria-pressed=true] .ad-loss"].every(sel=> {
          const text=document.querySelector(sel)?.innerText;
          return text?.includes("Fire resistance") && text.includes("Fire hit");
        })`),
        );
        await shot("losses");
        await click(app, '[data-filter="passives"]');
        const route = () =>
          app.until(
            `document.querySelector(".ad-map")?.dataset.row===${selected}?.dataset.id`,
            "selection and route agree",
          );
        await route();
        const row = await app.evaluate(`${selected}.dataset.id`);
        await click(app, '.ad-row[aria-pressed="true"]');
        await app.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "ArrowDown",
          code: "ArrowDown",
          windowsVirtualKeyCode: 40,
        });
        await route();
        assert.notEqual(await app.evaluate(`${selected}.dataset.id`), row);
        for (const width of [1280, 960, 1600]) {
          await size(app, width);
          await route();
          await app.until(
            `[...document.querySelectorAll('.ad-art')].some(i=>i.complete&&i.naturalWidth>0)`,
            "passive icons",
          );
          await shot("main-" + width);
          assert(
            await app.evaluate(
              "['#advisor','.jx-top','.ad-list','.ad-side'].every(s=>{const el=document.querySelector(s);return el.scrollWidth<=el.clientWidth+1})",
            ),
          );
          assert(
            await app.evaluate(
              `["char-btn-name","build-btn-name"].every(id=>{const el=document.getElementById(id);return el.clientWidth>0 && el.clientWidth>=el.scrollWidth})`,
            ),
            "character and build names fit at " + width,
          );
          assert(
            await app.evaluate(
              "document.querySelector('.ad-results').getBoundingClientRect().bottom <= document.querySelector('.ad-side').getBoundingClientRect().bottom",
            ),
            "route and gain fit at " + width,
          );
        }
        await size(app, 1280);
        const storm = result.sections.passives.rows.filter((r) => r.title.includes("Flash Storm"));
        assert.equal(storm.length, 1);
        assert(storm[0].alternatives?.length);
        await click(app, '.ad-row[data-id="' + storm[0].id + '"]');
        await shot("payment");
        await click(app, '[data-filter="swaps"]');
        if (result.sections.swaps.rows.length) {
          await route();
          await shot("swap");
        }
        await click(app, '[data-filter="runes"]');
        const tiered = result.sections.runes.rows.find((r) => r.alternatives?.length);
        assert(tiered);
        await click(app, '.ad-row[data-id="' + tiered.id + '"]');
        await click(app, ".ad-alt summary");
        await shot("runes");
        await click(app, '[data-filter="anoints"]');
        await shot("anoints");
        await click(app, "[data-more=main]");
        assert(
          await app.evaluate(
            "document.activeElement.matches('.ad-row') && document.querySelector('.ad-list').scrollTop>0",
          ),
          "mouse Show more keeps the reader's place",
        );
        await click(app, "[data-filter=passives]");
        await key(app, "Tab");
        await app.until("document.activeElement.matches('[data-filter=swaps]')", "tab to next filter");
        await click(app, "[data-filter=all]");
        await key(app, "Tab");
        await app.until(
          "document.activeElement.matches('[data-filter=passives]')",
          "keyboard reached Passives",
        );
        await click(app, '[data-filter="supports"]');
        await shot("supports");
        await click(app, ".ad-alt summary");
        await app.until(
          "document.querySelector('.ad-alt[open] > div')?.innerText.includes('over removing Multishot II')",
          "gain over removing the support",
        );
        await app.evaluate(
          "document.querySelector('.ad-alt[open] > summary').scrollIntoView({block:'start',behavior:'instant'});true",
        );
        await shot("support-options");
        const cached = performance.now();
        await click(app, '[data-nav="journey"]');
        await app.until("document.body.dataset.view==='journey'", "leave Advisor");
        await click(app, '[data-nav="advisor"]');
        await app.until(`document.body.dataset.view==='advisor'&&${status}==="ready"`, "cached reopening");
        assert.equal(await app.evaluate(gen), before);
        console.log("Advisor cached reopening (ms)", Math.round(performance.now() - cached));
        const prefsFile = path.join(home, "advisor.json");
        await click(app, '[data-dismiss="done"]');
        await app.until("!!document.querySelector('[data-filter=hidden]')", "dismissed row");
        assert(Object.values(read(prefsFile)[character].dismissed).includes("done"));
        await click(app, '[data-filter="all"]');
        const conditional = Object.values(result.sections)
          .flatMap((s) => s.conditional)
          .find((r) => r.assumes.some((q) => q.kind === "bool"));
        const answerable =
          conditional ??
          Object.values(result.sections)
            .flatMap((s) => s.rows)
            .find((r) => r.checkedOptions?.some((q) => q.kind === "bool"));
        assert(answerable, "fixture needs a fight condition");
        await click(app, '[data-filter="' + answerable.kind + '"]');
        const question = `.ad-row[data-id="${answerable.id}"]`;
        for (let i = 0; i < 15 && !(await app.evaluate(`!!document.querySelector(${js(question)})`)); i++) {
          await click(app, answerable.conditional ? "[data-more=conditional]" : "[data-more=main]");
          assert(
            await app.evaluate(
              "document.activeElement.matches('.ad-row') && document.querySelector('.ad-list').scrollTop>0",
            ),
            "Show more keeps the reader's place",
          );
        }
        await click(app, question);
        await app.evaluate("document.querySelector('.ad-question button').scrollIntoView({block:'center'})");
        await shot("question");
        assert(await app.evaluate("document.querySelector('.ad-question[role=group]').ariaLabel.length>0"));
        await click(app, ".ad-question button:nth-of-type(2)");
        assert.equal(await app.evaluate(gen), before);
        await click(app, "#ad-apply");
        await app.until(`${gen}>${before}&&!!${selected}`, "answer starts a new run", 30000);
        const answered = await app.evaluate(gen);
        assert(Object.keys(read(prefsFile)[character].conditions).length > 0);
        await app.until(
          "document.querySelector('.ad-question [aria-pressed=true]')===document.activeElement",
          "answer remains focused",
        );
        assert.equal(await app.evaluate(`${selected}.dataset.id`), answerable.id);
        await click(app, ".ad-pick:not(:has(strong)) summary");
        await app.until(
          "!!document.querySelector('.ad-pick[open] [data-remove]') && document.querySelector('.ad-pick[open]').innerText.includes('No')",
          "plain answer and removal control",
        );
        await shot("answered");
        await key(app, "Escape");
        await app.until("!document.querySelector('.ad-pick[open]')", "Escape closes answers");
        await click(app, ".ad-pick:has(strong) summary");
        await app.until("!!document.querySelector('.ad-pick[open] .ad-skills input')", "skills opened");
        await shot("skills");
        await click(app, '.ad-skills input[value="1"]');
        await click(app, '.ad-skills input[value="2"]');
        await click(app, ".ad-skills .sd-btn-primary");
        await app.until(
          `${gen}>${answered}&&document.querySelector('.ad-pick strong')?.innerText.includes('Lightning Arrow')`,
          "focus changes weapon set",
          30000,
        );
        const changed = await app.evaluate(gen);
        assert.deepEqual(read(prefsFile)[character].focusSkills, [2]);
        await check("app: Advisor answers and a different focus skill keep the plain comparison", () =>
          verifyComparison(plainRing),
        );
        await app.until(
          "document.activeElement.matches('.ad-pick:has(strong) summary')",
          "Skills keeps focus",
        );
        await click(app, '[data-goal="balanced"]');
        await key(app, "Tab");
        await app.until("document.activeElement.matches('[data-goal=damage]')", "Tab to Damage");
        await key(app, "Space");
        await app.until(
          `document.querySelector('[data-goal=damage]').ariaPressed==='true'&&!!${selected}`,
          "objective re-ranks the running calculation",
          30000,
        );
        assert.equal(await app.evaluate(gen), changed, "a new objective keeps the calculation");
        assert.equal(read(prefsFile)[character].objective, "damage");
        await app.until("document.activeElement.matches('[data-goal=damage]')", "objective keeps focus");
        await ready();
        await app.until(
          "document.activeElement.matches('[data-goal=damage]')",
          "objective retains focus through chunks",
        );
        await verifyComparison(plainRing);
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0], {
          path: "/api/v1/public/prices/" + slug,
          tag: undefined,
          auth: undefined,
          id: undefined,
        });
      });
      const dir = path.join(home, "prices");
      const expire = () => {
        const file = jsonIn(dir);
        const cached = read(file);
        assert.equal(cached.etag, '"market-v1"');
        write(file, { ...cached, checkedMs: 0 });
      };
      await test("keeps per-character choices after restart and revalidates prices by ETag", async () => {
        expire();
        code = 304;
        await start(home);
        await rows();
        const result = await page();
        console.log("Advisor restart to rows (ms)", Math.round(performance.now() - launchedAt));
        assert.equal(result.preferences.objective, "damage");
        assert.equal(result.status, "ready");
        assert(fs.readdirSync(path.join(home, "advisor-cache")).length <= 3);
        assert.deepEqual(result.meta.focusSkills, [2]);
        assert(Object.keys(result.preferences.conditions).length > 0);
        assert(Object.values(result.preferences.dismissed).includes("done"));
        assert.equal(requests.at(-1).tag, '"market-v1"');
        assert.equal(result.priceStatus, "ready");
        await invoke(app, "select_character", { name: "Kite" });
        await click(app, '[data-nav="advisor"]');
        await waitState("snapshot");
        assert.equal(
          (await invoke(app, "pob_advice", { character: "Kite" })).preferences.objective,
          "balanced",
        );
        await shot("no-snapshot");
        await click(app, "[data-state=snapshot] button");
        await app.until("document.activeElement.id==='gr-url'", "load field focused");
        await invoke(app, "select_character", { name: character });
      });
      await test("keeps the last good prices when offline", async () => {
        expire();
        code = 503;
        await start(home);
        await rows();
        const result = await page();
        assert.equal(result.priceStatus, "offline");
        assert(result.priceHour);
        await shot("offline");
        code = 304;
        await click(app, "#ad-retry-prices");
        await app.until(
          "document.querySelector('.ad-price').textContent.includes('Prices ')",
          "explicit price retry",
        );
        assert.equal(await app.evaluate(gen), result.generation);
        assert.equal(await app.evaluate(status), "ready");
      });
      await test("old snapshot, unknown prices and no better supports", async () => {
        code = 404;
        const dir = path.join(root, "old");
        const noSupport = dual.replace(/<Gem [^>]*nameSpec="Multishot II"[^>]*\/>/, "");
        fixture(dir, server, noSupport, { age: 259200000 });
        await start(dir);
        await rows();
        assert.equal((await page()).priceStatus, "missing");
        await click(app, "[data-filter=all]");
        await key(app, "Tab");
        await app.until("document.activeElement.matches('[data-filter=passives]')", "Tab during loading");
        await shot("old-snapshot");
        await shot("no-prices");
        await ready();
        assert(
          await app.evaluate("document.activeElement.matches('[data-filter=passives]')"),
          "streaming leaves keyboard on Passives",
        );
        await click(app, '[data-filter="supports"]');
        await app.until("!!document.querySelector('[data-state=empty]')", "empty result");
        await shot("empty");
        await click(app, "[data-state=empty] button");
        for (let attempt = 0; attempt < 2; attempt++) {
          await click(app, ".ad-fresh button");
          await app.until(
            "document.activeElement.id==='gr-url' && !document.getElementById('gr-link-form').hidden",
            "update opens the paste field",
          );
          await click(app, '[data-nav="advisor"]');
          await app.until("document.body.dataset.view==='advisor'", "returned to Advisor");
          await ready();
        }
      });
      await test("restores hidden choices, retires completed changes and preserves other characters", async () => {
        const dir = path.join(root, "choices");
        code = 200;
        fixture(dir, server, dual);
        const prefs = path.join(dir, "advisor.json");
        const other = { objective: 7, focusSkills: "future", pinned: true };
        write(prefs, {
          Other: other,
          [character]: { objective: "speed", pinned: true, conditions: { enemyDistance: 50 } },
        });
        await start(dir);
        await rows();
        assert.equal((await page()).preferences.objective, "balanced");
        await ready();
        await click(app, "[data-filter=passives]");
        await click(app, "[data-dismiss=done]");
        await app.until("!!document.querySelector('[data-filter=hidden]')", "one done");
        await click(app, "[data-filter=runes]");
        await click(app, "[data-dismiss=skip]");
        await app.until("document.activeElement.matches('.ad-row')", "dismissal selects the next row");
        await click(app, "[data-filter=hidden]");
        await app.until("document.querySelectorAll('.ad-row').length===2", "two hidden rows");
        const labels = await app.evaluate("document.querySelector('.ad-list').innerText");
        assert(labels.includes("Done") && labels.includes("Not for me"));
        await shot("hidden");
        const saved = read(prefs);
        assert.deepEqual(saved.Other, other);
        assert(saved[character].pinned && saved[character].doneAt > 0);
        assert(Object.keys(saved[character].dismissed).some((k) => k.startsWith("rune:") && k.includes("@")));
        await click(app, ".ad-side .sd-actions button");
        await app.until("document.querySelectorAll('.ad-row').length===1", "one restore");
        await click(app, ".ad-side .sd-actions button");
        await app.until(
          "document.querySelector('[data-filter=all]').ariaPressed==='true' && document.activeElement.matches('.ad-row')",
          "all restored and focused",
        );
        await stop();
        const progress = path.join(dir, "progress.json");
        const next = read(progress);
        next.linkedCharacters[character].fetchedTsMs += 25000;
        write(progress, next);
        write(prefs, saved);
        await start(dir);
        await rows();
        const current = await page();
        assert.equal(current.status, "ready");
        assert.deepEqual(Object.values(current.preferences.dismissed), ["skip"]);
        assert.deepEqual(read(prefs).Other, other);
        await stop();
        const file = jsonIn(path.join(dir, "advisor-cache"));
        write(file, { ...read(file), version: "old-engine" });
        await start(dir);
        await waitState("loading");
        await rows();
        assert.notEqual((await page()).version, "old-engine");
        await click(app, ".ad-pick:not(:has(strong)) summary");
        assert(await app.evaluate("document.querySelector('.ad-pick[open]').innerText.includes('5 m')"));
        await click(app, "[data-remove=enemyDistance]");
        await app.until("!document.querySelector('[data-remove]')", "removed one answer");
        assert.deepEqual(read(prefs)[character].conditions, {});
      });
      await test("uses a live map session, tagged deaths and character passives, and pauses for the game", async () => {
        const dir = path.join(root, "campaign");
        fixture(dir, server, dual);
        const logFile = path.join(dir, "logs", "Client.txt");
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        await start(dir);
        const base = Date.now() - 100000;
        const log = logWriter();
        log.raw(base, "***** LOG FILE OPENING *****");
        areaLines(log, base + 1000, "G2_10_1", 32);
        log.at(base + 4000, ": " + character + " (Huntress) is now level 89");
        log.at(base + 5000, "[WINDOW] Lost focus");
        fs.writeFileSync(logFile, log.text());
        const entered = await invoke(app, "ingest_now");
        assert.equal(entered.run.areaId, "G2_10_1");
        const campaign = await invoke(app, "select_character", { name: character });
        assert.equal(campaign.run.characterConfidence, "confirmed");
        await click(app, '[data-nav="journey"]');
        await app.until(
          "document.body.dataset.view==='journey'&&document.querySelector('.jx-tabs a').dataset.nav==='journey'",
          "campaign order",
        );
        const map = logWriter();
        areaLines(map, base + 6000, "MapRustbowl", 75);
        map.at(base + 10000, "[WINDOW] Gained focus");
        for (let i = 1; i <= 3; i++) map.at(base + 10000 + i * 8000, ": " + character + " has been slain.");
        fs.appendFileSync(logFile, map.text());
        const playing = await invoke(app, "ingest_now");
        assert(playing.run.gameFocused && !playing.run.gameClosed);
        assert.equal(playing.run.deathLog.length, 3);
        await app.until(
          "document.body.dataset.view==='journey'&&document.querySelector('.jx-tabs a').dataset.nav==='advisor'&&!!document.querySelector('.sd-toast a[href=\"#advisor\"]')",
          "map notice leaves Journey open",
        );
        await shot("maps");
        for (const { tsMs, occurrence } of playing.run.deathLog)
          await invoke(app, "tag_death", { tsMs, occurrence, cause: "fire" });
        await invoke(app, "set_manual_level", { level: 92 });
        await click(app, "[data-nav=advisor]");
        await rows();
        const focused = await page();
        assert(
          !focused.paused && focused.meta.characterLevel === 92,
          "focused main window overrides stale game focus",
        );
        await invoke(app, "set_overlay_visible", { visible: true });
        await invoke(app, "set_overlay_edit_mode", { editMode: true });
        await app.until("!document.hasFocus()", "focus leaves main window");
        await invoke(app, "set_manual_level", { level: 93 });
        await app.until(`${gen}>${focused.generation} && ${status}==="loading"`, "new level while playing");
        await app.until(
          "document.querySelector('.ad-count')?.textContent.includes('Paused')",
          "waiting until the game loses focus",
        );
        await shot("paused");
        await check("app: Advisor offers Calculate now while paused", async () =>
          assert(await app.evaluate("!!document.getElementById('ad-now')")),
        );
        const parked = await page();
        assert(!parked.meta);
        await invoke(app, "runtime_stats");
        const samples = [];
        for (let i = 0; i < 5; i++) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          samples.push((await invoke(app, "runtime_stats")).cpuPercent);
        }
        console.log("Advisor game foreground CPU (%)", samples.map((n) => n.toFixed(2)).join(","));
        const still = await page();
        assert.equal(parked.generation, still.generation);
        assert(!still.meta && !Object.keys(still.sections).length);
        await click(app, "#ad-now");
        await rows();
        assert.equal(await app.evaluate(gen), parked.generation);
        const background = logWriter();
        background.at(base + 44000, "[WINDOW] Lost focus");
        fs.appendFileSync(logFile, background.text());
        await invoke(app, "ingest_now");
        await ready();
        const result = await page();
        assert.equal(result.target, "fire");
        assert(
          result.taggedTarget &&
            (await app.evaluate(
              "document.querySelector('.ad-results').textContent.includes('Fire hit (tagged deaths)')",
            )),
        );
        assert.equal(result.meta.characterLevel, 93);
        const plain = (await invoke(app, "pob_status")).calc;
        assert.equal(plain.dpsMetricLabel, "Combined DPS");
        const single = result.sections.passives.rows.find(row => row.addNodes.length === 1);
        assert(single, "Advisor recommends a passive reachable in one point");
        const [graphId] = single.addNodes;
        const snap = await invoke(app, "toggle_passive_node", { graphId, allocated: true });
        assert(snap.passiveChanges.added.includes(graphId));
        await app.until(
          `${gen}>${result.generation} && document.querySelector(".ad-fresh")?.textContent.includes("live change applied")`,
          "live passive applied",
          30000,
        );
        assert((await page()).meta.passiveDelta.applied.includes(graphId));
        await rows();
        await shot("confirmed");
        const normal = await invoke(app, "pob_calc", {
          options: normalOptions,
        });
        assert.equal(normal.calc.weaponSet, 2);
        assert.equal(normal.calc.dpsMetricLabel, "Combined DPS");
        assert.equal(normal.calc.life, 1288);
        const second = await page();
        await app.until(
          `window.__TAURI__.core.invoke("pob_advice",{character:${js(character)}}).then(p=>p.generation===${second.generation} && !!p.meta)`,
          "reload with selected skills",
          15000,
        );
        await invoke(app, "set_manual_level", { level: 94 });
        await app.until(
          `${gen}>${second.generation} && !!${selected}`,
          "advisor refresh after another level",
          30000,
        );
        const saved = (await invoke(app, "pob_status")).calc;
        await check(
          "app: Advisor retains Equipment comparison options after live level and tree changes",
          () => verifyComparison(normalRing),
        );
        assert.equal(saved.activeSkillName, normal.calc.activeSkillName);
        assert.equal(saved.weaponSet, 2);
        assert.equal(saved.bossMode, "None");
        assert.equal(saved.life, normal.calc.life);
        assert.equal(saved.combinedDps, normal.calc.combinedDps);
        console.log(
          "Advisor retained plain choice",
          saved.activeSkillName,
          saved.weaponSet,
          saved.combinedDps,
          saved.life,
        );
      });
      await test("expires a stale game focus without another log entry", async () => {
        const dir = path.join(root, "expiry");
        fixture(dir, server, dual);
        await start(dir);
        await invoke(app, "set_overlay_visible", { visible: true });
        await invoke(app, "set_overlay_edit_mode", { editMode: true });
        await app.until("!document.hasFocus()", "focus leaves main window");
        const log = logWriter();
        const last = Date.now() - 294000;
        log.raw(last - 2000, "***** LOG FILE OPENING *****");
        log.at(last, "[WINDOW] Gained focus");
        fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
        fs.writeFileSync(path.join(dir, "logs", "Client.txt"), log.text());
        await invoke(app, "ingest_now");
        await invoke(app, "set_manual_level", { level: 91 });
        await app.until("!!document.getElementById('ad-now')", "paused before five minutes");
        await app.until(
          "!document.getElementById('ad-now') && !!" + selected,
          "automatic resume on expiry",
          20000,
        );
        console.log("Advisor log age at resume (s)", Math.round((Date.now() - last) / 1000));
      });

      for (const [name, xml, expected] of [
        ["new-tree", dual.replace('treeVersion="1_0"', 'treeVersion="99_9"'), "99_9"],
        ["failed", "<not-xml>", "Calculation failed"],
      ]) {
        await test("explains " + name, async () => {
          const dir = path.join(root, name);
          fixture(dir, server, xml);
          await start(dir);
          await waitState("error");
          assert((await app.evaluate("document.querySelector('#advisor').innerText")).includes(expected));
          await shot(name);
          const failed = await app.evaluate(gen);
          await click(app, "#ad-retry");
          await app.until(`${gen}>${failed}&&${status}==="error"`, "retry starts another calculation", 30000);
          await app.until("document.activeElement.id==='ad-retry'", "retry keeps focus");
        });
      }
    }
    await test("missing runtime offers installation", async () => {
      const dir = path.join(root, "runtime");
      fixture(dir, server, dual, { missing: true });
      await start(dir);
      await waitState("runtime");
      await shot("no-runtime");
      await click(app, "#ad-install");
      await app.until("document.querySelector('#ad-install').ariaDisabled==='true'", "install progress");
      await shot("installing");
      await app.until(
        "document.querySelector('#advisor').innerText.includes('Installation failed')",
        "failed install",
      );
      await shot("install-failure");
      await app.until("document.activeElement.id==='ad-install'", "installer retains focus");
      await key(app, "Enter");
      await app.until("document.querySelector('#ad-install').ariaDisabled==='true'", "retry by keyboard");
      await app.until("document.querySelector('#ad-install').ariaDisabled==='false'", "retry ends");
      await click(app, "#ad-folder");
      await app.until("document.activeElement.id==='st-pob-runtime'", "existing folder field");
      await shot("existing-folder");
    });
    await test("asks for a character when none is selected", async () => {
      const dir = path.join(root, "unknown");
      fixture(dir, server, null, { unknown: true });
      await start(dir);
      await click(app, '[data-nav="advisor"]');
      await waitState("unknown");
      await shot("unknown");
    });
  } finally {
    if (app) await app.close();
    api.close();
  }
}
