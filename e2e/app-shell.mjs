import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { js } from "./cdp.mjs";
import { MINUTE, logWriter, areaLines, writeFixture } from "./fixture.mjs";

const LAUNCHER = path.join(import.meta.dirname, "hidden-desktop.ps1");
const LONG_NAME = "ValeriaStormbreakerRune";
const HOUR = 60 * MINUTE;

const WAYSTONE_TEXT = [
  "Item Class: Waystones",
  "Rarity: Rare",
  "Grim Passage",
  "Waystone (Tier 12)",
  "--------",
  "Item Level: 79",
  "--------",
  "65% increased Waystone Drop Chance",
  "",
].join("\n");

const RARE_SCEPTRE_TEXT = [
  "Item Class: Sceptres",
  "Rarity: Rare",
  "Dread Song",
  "Rattling Sceptre",
  "--------",
  "Item Level: 12",
  "--------",
  "Requires: Level 5",
  "--------",
  "16% increased Spell Damage",
  "+12 to Spirit",
  "",
].join("\n");

const RARE_HELMET_TEXT = [
  "Item Class: Helmets",
  "Rarity: Rare",
  "Iron Crown",
  "Twig Circlet",
  "--------",
  "Item Level: 20",
  "--------",
  "+35 to maximum Life",
  "+18% to Fire Resistance",
  "",
].join("\n");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

function encodePobShareCode(xml) {
  return zlib.deflateSync(Buffer.from(xml, "utf8")).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function makePobXml({ level, className = "Witch", ascendancy = "Stormweaver", itemName = "Dread Spire" }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="${level}" className="${className}" ascendClassName="${ascendancy}" targetVersion="0_1" mainSocketGroup="1"/>
  <Tree activeSpec="1">
    <Spec title="Default" treeVersion="0_1" classId="3" ascendClassId="1" nodes="32151,25482,44871"/>
  </Tree>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
${itemName}
Voltaic Staff
Item Level: 82
+3 to Level of all Lightning Spell Skills
80% increased Spell Damage
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem gemId="Metadata/Items/Gems/SkillGemSpark" nameSpec="Spark" level="20" quality="20" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
</PathOfBuilding2>`;
}

export function mockSyncServer() {
  const requests = [];
  const payloads = [];
  const deletedSlugs = [];
  const state = {
    mode: "ok",
    deletions: [],
    characters: [
      { name: "Zed_", slug: "zed", class: "Witch", level: 85, lastSyncedAt: new Date(Date.now() - 10 * MINUTE).toISOString() },
      { name: "Zed", slug: "zed-3fa9c1d2", class: "Monk", level: 40, lastSyncedAt: new Date(Date.now() - 20 * MINUTE).toISOString() },
      { name: "ChatOnlyFriend", slug: "chatonlyfriend", class: "Ranger", level: 70, lastSyncedAt: new Date(Date.now() - 30 * MINUTE).toISOString() },
    ],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push(`${req.method} ${url.pathname}`);
      if (state.mode === "offline" && (url.pathname.startsWith("/api/v1/installs/me/characters"))) {
        req.socket.destroy();
        return;
      }
      const json = (code, data) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.method === "POST" && url.pathname === "/api/v1/installs") {
        return json(201, { installId: "inst-shell-1", token: "tok-shell-secret" });
      }
      if (state.mode === "401" && url.pathname.startsWith("/api/v1/installs/me/characters")) {
        return json(401, { error: "unauthorized", message: "Invalid install credentials." });
      }
      if (req.headers.authorization !== "Bearer tok-shell-secret" || req.headers["x-install-id"] !== "inst-shell-1") {
        return json(401, { error: "unauthorized", message: "Invalid install credentials." });
      }
      if (state.guilds && ["/api/v1/guilds", "/api/v1/guilds/join"].includes(url.pathname)) {
        const guild = { name: "Fernhollow", slug: "fernhollow", role: "owner", inviteCode: "WXYZ9876" };
        state.guilds.push(() => json(200, req.method === "GET" ? { guilds: [guild] } : { guild }));
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/v1/installs/me") {
        state.deletions.push([state.uploadEnabled(), body]);
        if (state.mode === "offline") return req.socket.destroy();
        if (state.mode === "delete-error") return json(503, { error: "unavailable" });
        if ([404, 405, 501].includes(state.mode)) return json(state.mode, {});
        if (state.mode === "timeout") return;
        if (state.mode === "gone" || state.mode === "delete-rejected") return json(401, {});
        if (state.mode === "closing") {
          state.finish = () => {
            state.characters = [];
            state.mode = "gone";
            res.destroy();
          };
          return;
        }
        state.characters = [];
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "GET" && url.pathname === "/api/v1/installs/me") {
        if (state.mode === "gone" || state.mode === "missing") return json(401, {});
        if (state.mode === "unavailable") return json(503, {});
        return json(200, { linked: !!state.link, accountName: state.link || null });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/upload/sync") {
        if (state.mode === "rejected") return json(401, {});
        payloads.push({ raw: body, parsed: JSON.parse(body || "{}") });
        return json(200, { ok: true, linked: !!state.link, accountName: state.link || null, refused: [] });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/installs/me/characters") {
        if (state.mode === "old-server") {
          return json(404, { error: "not_found", message: "Resource not found." });
        }
        return json(200, { characters: state.characters });
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/v1/installs/me/characters/")) {
        const slug = url.pathname.slice("/api/v1/installs/me/characters/".length);
        deletedSlugs.push(slug);
        if (state.mode === "old-server") {
          return json(404, { error: "not_found", message: "Resource not found." });
        }
        const idx = state.characters.findIndex((c) => c.slug === slug);
        if (idx < 0) {
          return json(404, { error: "character_not_found", message: "Character not found." });
        }
        state.characters.splice(idx, 1);
        res.writeHead(204);
        res.end();
        return undefined;
      }
      return json(404, { error: "not_found", message: "Resource not found." });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ server, base: `http://127.0.0.1:${server.address().port}`, requests, payloads, deletedSlugs, state });
  }));
}

function mockPoeNinjaServer() {
  const requests = [];
  const state = {
    code: encodePobShareCode(makePobXml({ level: 85, itemName: "Initial Spire" })),
    lastModified: null,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/poe2/api/data/snapshot-versions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ url: "standard", name: "Standard", snapshotName: "standard" }]));
      return;
    }
    if (url.pathname === "/poe2/pob/raw/overview/code") {
      const headers = { "content-type": "text/plain; charset=utf-8" };
      if (state.lastModified) headers["last-modified"] = state.lastModified;
      res.writeHead(200, headers);
      if (state.holdCode) state.holdCode.then(() => res.end(state.code));
      else res.end(state.code);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ server, base: `http://127.0.0.1:${server.address().port}`, requests, state });
  }));
}

async function launchWithViewport({ exe, home, env = {} }) {
  const port = await freePort();
  const closeFile = path.join(home, "e2e-close-request");
  fs.rmSync(closeFile, { force: true });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(WAYOFEXILE_.*|WEBVIEW2_.*)$/i.test(name)));
  const launcher = spawn("pwsh", ["-NoProfile", "-File", LAUNCHER, "-Parent", String(process.pid), "-CloseFile", closeFile, "-Exe", exe], {
    env: {
      ...inherited,
      WAYOFEXILE_HOME: home,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --lang=en-US --force-prefers-reduced-motion`,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let exitCode = null;
  let stderr = "";
  const exited = new Promise((resolve) => {
    launcher.on("exit", (code) => {
      exitCode = code;
      resolve(code);
    });
  });
  launcher.stderr.on("data", (d) => { stderr += d; });
  await new Promise((resolve, reject) => {
    launcher.stdout.on("data", (d) => {
      const m = /pid (\d+)/.exec(String(d));
      if (m) resolve(Number(m[1]));
    });
    exited.then((code) => reject(new Error(`launcher ended with exit ${code}: ${stderr.trim()}`)));
  });

  let page = null;
  const deadline = Date.now() + 20_000;
  while (!page && Date.now() < deadline) {
    page = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })
      .then((res) => res.json())
      .then((targets) => targets.find((target) => target.type === "page" && !/overlay\.html/.test(target.url)) ?? null, () => null);
    if (!page) await sleep(25);
  }
  if (!page) {
    launcher.kill();
    throw new Error("no main WebView2 page found within 20 s");
  }

  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("CDP websocket failed"));
  });

  const problems = [];
  const waiting = new Map();
  let nextId = 0;
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const fn = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (fn) fn(msg);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      problems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      problems.push(`console error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 10_000).unref();
    waiting.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    socket.send(JSON.stringify({ id, method, params }));
  });
  for (const domain of ["Runtime", "Log", "Page"]) await send(`${domain}.enable`);

  const evaluate = async (expression) => {
    const { result, error } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (error) throw new Error(error.message);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const until = async (expression, what, ms = 8000) => {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (err) {
        last = err.message;
      }
      await sleep(25);
    }
    throw new Error(`${what}\n  not true after ${ms} ms (last: ${JSON.stringify(last)})`);
  };
  const setViewport = async (width, height) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(100);
  };
  const screenshot = async (file) => {
    const { result, error } = await send("Page.captureScreenshot", { format: "png" });
    if (!result?.data) throw new Error(`screenshot failed: ${JSON.stringify(error)}`);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  };
  const close = async () => {
    fs.writeFileSync(closeFile, "close");
    const late = new Promise((resolve) => setTimeout(resolve, 10_000, "late").unref());
    const code = await Promise.race([exited, late]);
    if (code === "late") {
      launcher.kill();
      await exited;
    }
    socket.close();
    fs.rmSync(closeFile, { force: true });
    return code === "late" ? null : code;
  };
  return { evaluate, until, setViewport, screenshot, close, problems };
}

function writeAppShellLog(now) {
  const log = logWriter();
  const base = now - 26 * HOUR;
  log.raw(base, "***** LOG FILE OPENING *****");
  log.at(base + 1000, "User agent: PoE poe2_production/tags/0.5.5h");
  areaLines(log, base + 2000, "MapRustbowl", 75);
  log.at(base + 3000, `: ${LONG_NAME} (Stormweaver) is now level 85`);
  for (let i = 0; i < 30; i += 1) {
    log.at(base + 5000 + i * 20_000, `: ${LONG_NAME} has been slain.`);
  }
  const earlierToday = now - 2 * HOUR;
  log.raw(earlierToday, "***** LOG FILE OPENING *****");
  log.at(earlierToday + 1000, "User agent: PoE poe2_production/tags/0.5.5h");
  areaLines(log, earlierToday + 2000, "MapRustbowl", 75);
  for (let i = 0; i < 25; i += 1) {
    log.at(earlierToday + 5000 + i * 10_000, `: ${LONG_NAME} has been slain.`);
  }
  log.at(earlierToday + 260_000, ": You have died 55 times.");
  const current = now - 2 * MINUTE;
  log.raw(current, "***** LOG FILE OPENING *****");
  log.at(current + 1000, "User agent: PoE poe2_production/tags/0.5.5h");
  areaLines(log, current + 2000, "MapRustbowl", 75);
  log.at(current + 3000, ": Zed has joined the area.");
  log.at(current + 4000, "#ChatOnlyFriend: hello from global");
  return log.text();
}

export async function appShellChecks({ root, appExe, shots, check, expectEqual, expectTrue }) {
  const dir = path.join(root, "app-shell");
  const now = Date.now();
  const fx = writeFixture(dir, () => writeAppShellLog(now));
  const modified = new Date(now - 2 * MINUTE + 4000);
  fs.utimesSync(fx.clientTxt, modified, modified);
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });

  const syncSrv = await mockSyncServer();
  const ninjaSrv = await mockPoeNinjaServer();

  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    gameDir: fx.game,
    docsDir: fx.docs,
    pobDir: fx.pob,
    dataDir: fx.out,
    watch: true,
    clipboardGrade: true,
    autoSelectBuild: false,
    upload: {
      enabled: true,
      server: syncSrv.base,
      groups: { sessions: true, areas: true, levels: true, deaths: true, rewards: true, builds: false, gear: false },
    },
  }, null, 2));

  const oldTs = Date.now() - 2 * HOUR;
  fs.writeFileSync(path.join(home, "progress.json"), JSON.stringify({
    pinnedCharacter: LONG_NAME,
    selectedBuildId: null,
    selectedCharacterSessionMs: 0,
    characters: {
      [LONG_NAME]: {
        name: LONG_NAME,
        className: "Witch",
        ascendancy: "Stormweaver",
        level: 85,
        lastSeenMs: oldTs,
      },
    },
    poeninjaLinks: {
      [LONG_NAME]: `https://poe.ninja/poe2/builds/standard/character/demo-acc/${LONG_NAME}`,
    },
    linkedCharacters: {
      [LONG_NAME]: {
        url: `https://poe.ninja/poe2/builds/standard/character/demo-acc/${LONG_NAME}`,
        league: "Standard",
        account: "demo-acc",
        characterName: LONG_NAME,
        className: "Witch",
        ascendancy: "Stormweaver",
        level: 85,
        fetchedTsMs: oldTs,
        passiveGraphIds: [32151, 25482, 44871],
        passiveWeaponSets: {},
        passiveVariantOverrides: {},
        equippedItems: [],
        equippedSkills: [],
      },
    },
  }, null, 2));

  const offerPath = path.join(fx.pob, `${LONG_NAME}.xml`);
  fs.writeFileSync(offerPath, makePobXml({ level: 86, itemName: "Accepted Spire" }));
  const offerTime = new Date(Date.now() - 30 * MINUTE);
  fs.utimesSync(offerPath, offerTime, offerTime);

  const characterToast = async (win, message) => {
    await win.until('!document.getElementById("sy-sync").disabled', "Sync now enabled");
    const status = 'window.__TAURI__.core.invoke("upload_status").then(s => s.lastError)';
    const before = await win.evaluate(status);
    await win.evaluate('document.getElementById("sy-sync").click()');
    await win.until(`[...document.querySelectorAll(".sd-toast")].some(el => el.innerText.includes(${js(message)}))`, "Sync now toast " + message, 2500);
    const after = await win.evaluate(status);
    expectTrue("character prompts are never saved as errors", !after || after === before && !after.includes(message));
  };
  let app = null;
  try {
    app = await launchWithViewport({
      exe: appExe,
      home,
      env: { WAYOFEXILE_POENINJA_BASE: ninjaSrv.base },
    });
    await app.until(`document.getElementById("char-btn-name")?.textContent.trim() === ${js(LONG_NAME)}`, "app shell booted with assumed character", 15_000);

    await check("shell 1: rail shows full 23-letter assumed name separately with distinct tone and tooltip", async () => {
      await app.until(`(() => {
        const bg = getComputedStyle(document.getElementById("char-dot")).backgroundColor;
        return document.getElementById("char-dot").dataset.tone === "accent" && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
      })()`, "char dot painted accent background", 5000);
      const info = await app.evaluate(`(() => {
        const btn = document.getElementById("char-btn");
        const name = document.getElementById("char-btn-name");
        const state = document.getElementById("char-state");
        const dot = document.getElementById("char-dot");
        const dotStyle = getComputedStyle(dot);
        return {
          text: name.textContent.trim(),
          stateHidden: state.hidden,
          stateText: state.textContent.trim(),
          tone: dot.dataset.tone,
          bg: dotStyle.backgroundColor,
          aria: btn.getAttribute("aria-label") || "",
          title: btn.title || "",
          clipped: name.scrollWidth > name.clientWidth + 1,
        };
      })()`);
      expectEqual("rail name is full 23 letters with no prefix", info.text, LONG_NAME);
      expectEqual("assumed badge visible", info.stateHidden, false);
      expectEqual("assumed badge text", info.stateText, "Assumed");
      expectEqual("char dot tone is accent", info.tone, "accent");
      expectTrue("char dot has solid background distinct from pending hollow ring", info.bg !== "rgba(0, 0, 0, 0)" && info.bg !== "transparent");
      expectTrue("aria-label names character and assumed", info.aria.includes(LONG_NAME) && info.aria.toLowerCase().includes("assumed"));
      expectTrue("title names character and assumed", info.title.includes(LONG_NAME) && info.title.toLowerCase().includes("assumed"));
      expectEqual("23-letter name not clipped at default width", info.clipped, false);

      for (const width of [960, 1000, 1280, 1600]) {
        await app.setViewport(width, 860);
        const rail = await app.evaluate(`(() => {
          const tabs = [...document.querySelectorAll(".jx-tabs a")];
          const nav = document.querySelector(".jx-tabs");
          const navRect = nav.getBoundingClientRect();
          const settingsRect = tabs.at(-1).getBoundingClientRect();
          const charBtn = document.getElementById("char-btn");
          const buildBtn = document.getElementById("build-btn");
          const overflowShown = nav.dataset.overflowEnd === "true" || nav.dataset.overflowStart === "true";
          const allFit = settingsRect.right <= navRect.right + 1;
          return {
            tabCount: tabs.length,
            allFit,
            overflowShown,
            navScrollWidth: nav.scrollWidth,
            navClientWidth: nav.clientWidth,
            charAria: charBtn.getAttribute("aria-label") || "",
            buildAria: buildBtn.getAttribute("aria-label") || "",
            buildTitle: buildBtn.title || "",
          };
        })()`);
        expectEqual(`10 tabs present at ${width}px`, rail.tabCount, 10);
        expectEqual(`all 10 tabs visible at ${width}px`, rail.allFit, true);
        expectTrue(`build button has accessible name at ${width}px`, rail.buildAria.length > 0 && rail.buildTitle.length > 0);
        expectTrue(`character button has accessible name at ${width}px`, rail.charAria.includes(LONG_NAME));
        if (shots) await app.screenshot(path.join(shots, `shell-rail-${width}.png`));
      }
      await app.setViewport(1280, 860);
    });

    await check("shell: assumed character gets a toast without a saved sync error", async () => {
      await app.evaluate('location.hash = "#settings/sync"');
      await app.until('document.body.dataset.view === "settings"', "sync settings");
      try {
        await characterToast(app, "Confirm this character before syncing.");
      } finally {
        await app.evaluate('location.hash = "#journey"');
      }
    });
    await check("shell 2: assumed character refuses both automatic and forced upload", async () => {
      await app.evaluate(`window.__TAURI__.core.invoke("ingest_now")`);
      await sleep(300);
      expectEqual("no automatic sync while assumed", syncSrv.payloads.length, 0);
      const forcedErr = await app.evaluate(`window.__TAURI__.core.invoke("upload_sync_now").then(() => null, (e) => String(e))`);
      expectTrue("forced sync returns clear refusal while assumed", forcedErr && forcedErr.toLowerCase().includes("confirm"));
      expectEqual("no forced upload sent while assumed", syncSrv.payloads.length, 0);
    });

    await check("shell 1b: switch dialog lets player confirm assumed character in one click", async () => {
      await app.evaluate(`document.getElementById("char-btn").click()`);
      await app.until(`document.getElementById("characters").open`, "character dialog opened");
      const btnInfo = await app.evaluate(`(() => {
        const btn = document.querySelector('#chars-list .pw-build[data-active="true"] .pw-build-actions button');
        return btn ? { text: btn.textContent.trim(), disabled: btn.disabled } : null;
      })()`);
      expectEqual("assumed row button is enabled Confirm", btnInfo, { text: "Confirm", disabled: false });
      await app.evaluate(`document.querySelector('#chars-list .pw-build[data-active="true"] .pw-build-actions button').click()`);
      await app.until(`!document.getElementById("characters").open && document.getElementById("char-dot").dataset.tone === "success"`, "confirm closes dialog and turns dot green", 8000);
      expectEqual("assumed badge hidden after confirm", await app.evaluate(`document.getElementById("char-state").hidden`), true);
      expectTrue("no character error after confirmation", await app.evaluate('!document.getElementById("sy-error").innerText.includes("Confirm this character") && document.getElementById("sy-badge").innerText !== "Error"'));
    });

    await check("shell 2b [uploads 4]: confirmed character syncs once, uploads final timers on focus loss, and does not re-upload on focus gain", async () => {
      const waitSyncDeadline = Date.now() + 8000;
      while (syncSrv.payloads.length < 1 && Date.now() < waitSyncDeadline) {
        await sleep(200);
      }
      if (syncSrv.payloads.length === 0) {
        await app.evaluate(`window.__TAURI__.core.invoke("upload_sync_now")`);
        await sleep(300);
      }
      const afterConfirmCount = syncSrv.payloads.length;
      expectTrue("confirmed character uploaded at least once", afterConfirmCount >= 1);
      const posted = syncSrv.payloads.at(-1).parsed;
      expectEqual("upload schema, owner and deaths", [posted.schemaVersion, posted.character.name, posted.deaths.deaths], [1, LONG_NAME, 55]);
      expectTrue("website accepts maps and levels", posted.areas.mapRuns.length <= 200 && posted.areas.mapRuns.every(m => m.secs <= 86400 && m.tier <= 30) && posted.levels.levelTimes.length <= 100);
      expectTrue("website accepts campaign statuses", posted.rewards.campaignBonuses.every(b => ["earned", "missed", "upcoming"].includes(b.status)));

      const focusLoss = logWriter();
      const ts = Date.now() - 1000;
      focusLoss.at(ts, "[WINDOW] Lost focus");
      fs.appendFileSync(fx.clientTxt, focusLoss.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => !s.run.gameFocused)`, "game focus loss ingested", 8000);
      const deadline = Date.now() + 36_000;
      while (syncSrv.payloads.length < afterConfirmCount + 1 && Date.now() < deadline) {
        await sleep(500);
      }
      expectEqual("focus loss uploaded final timers once", syncSrv.payloads.length, afterConfirmCount + 1);

      const duplicate = logWriter();
      duplicate.at(Date.now(), "[WINDOW] Lost focus");
      fs.appendFileSync(fx.clientTxt, duplicate.text());
      await app.evaluate(`window.__TAURI__.core.invoke("ingest_now")`);
      await sleep(1000);
      expectEqual("duplicate unfocused event does not re-upload", syncSrv.payloads.length, afterConfirmCount + 1);

      const focusGain = logWriter();
      focusGain.at(Date.now(), "[WINDOW] Gained focus");
      fs.appendFileSync(fx.clientTxt, focusGain.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.gameFocused)`, "game focus gain ingested", 8000);
      const gainWaitDeadline = Date.now() + 32_000;
      while (Date.now() < gainWaitDeadline) {
        if (syncSrv.payloads.length > afterConfirmCount + 1) break;
        await sleep(500);
      }
      expectEqual("focus gain after loss does not send a second upload", syncSrv.payloads.length, afterConfirmCount + 1);
    });

    await check("shell 2c [uploads 0-3]: no auto-delete; Settings reviews Zed vs Zed_, Keep, old server, offline, and 401", async () => {
      expectEqual("no automatic DELETE requests after sync", syncSrv.deletedSlugs.length, 0);

      await app.evaluate(`location.hash = "#settings/sync"`);
      await app.until(`document.body.dataset.view === "settings" && document.querySelectorAll("#sy-chars-body .sy-char-row").length === 3`, "website characters listed in Settings", 8000);

      const statusNote = await app.evaluate(`document.getElementById("sy-note").textContent.trim()`);
      expectEqual("sync status shows party warning for Zed", statusNote, "Zed was in your party and is on the website. Review in Settings.");

      const rows = await app.evaluate(`([...document.querySelectorAll("#sy-chars-body .sy-char-row")].map((row) => ({
        slug: row.dataset.slug,
        name: row.querySelector("b")?.textContent.trim(),
        partyBadge: row.textContent.includes("Seen in your party"),
      })))`);
      const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]));
      expectEqual("Zed_ is not flagged as party member", bySlug.zed?.partyBadge, false);
      expectEqual("Zed is flagged as party member", bySlug["zed-3fa9c1d2"]?.partyBadge, true);
      expectEqual("ChatOnlyFriend is not flagged as party member", bySlug.chatonlyfriend?.partyBadge, false);

      const fontAudit = await app.evaluate(`(() => {
        const panel = document.getElementById("sy-chars-body");
        const row = panel.querySelector(".sy-char-row");
        const btns = [...panel.querySelectorAll("button")];
        return {
          bodyPx: row ? Number.parseFloat(getComputedStyle(row).fontSize) : 0,
          minBtnPx: btns.length ? Math.min(...btns.map((b) => Number.parseFloat(getComputedStyle(b).fontSize))) : 0,
        };
      })()`);
      expectTrue("website characters body text >= 16px", fontAudit.bodyPx >= 16);
      expectTrue("website characters controls >= 14px", fontAudit.minBtnPx >= 14);

      if (shots) {
        await app.setViewport(1280, 860);
        await app.evaluate(`document.getElementById("sy-chars-h").scrollIntoView({ block: "start" })`);
        await sleep(100);
        await app.screenshot(path.join(shots, "shell-settings-website-chars-1280.png"));
      }

      await app.evaluate(`(() => {
        const row = document.querySelector('#sy-chars-body .sy-char-row[data-slug="zed-3fa9c1d2"]');
        const keep = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "Keep");
        keep.click();
      })()`);
      await app.until(`document.getElementById("sy-note").hidden && document.getElementById("sb-sync").hidden`, "Keep clears both party notices", 6000);
      expectTrue("Zed marked Kept after clicking Keep", await app.evaluate(`document.querySelector('#sy-chars-body .sy-char-row[data-slug="zed-3fa9c1d2"]').textContent.includes("Kept")`));

      await app.evaluate(`(() => {
        const row = document.querySelector('#sy-chars-body .sy-char-row[data-slug="zed-3fa9c1d2"]');
        const del = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "Delete");
        del.click();
      })()`);
      await app.until(`Boolean(document.querySelector('#sy-chars-body .sy-char-confirm'))`, "inline delete confirmation shown");
      const confirmText = await app.evaluate(`document.querySelector('#sy-chars-body .sy-char-confirm p').textContent.trim()`);
      expectTrue("confirm names Zed and mentions re-upload", confirmText.includes("Zed") && confirmText.toLowerCase().includes("uploaded again"));
      await app.evaluate(`(() => {
        const btn = [...document.querySelectorAll('#sy-chars-body .sy-char-confirm button')].find((b) => b.textContent.trim() === "Confirm delete");
        btn.click();
      })()`);
      await app.until(`document.querySelectorAll("#sy-chars-body .sy-char-row").length === 2`, "Zed deleted from list", 6000);
      expectEqual("deleted exact slug from server list, not Zed_", syncSrv.deletedSlugs, ["zed-3fa9c1d2"]);
      expectTrue("Zed_ remains on server", syncSrv.state.characters.some((c) => c.slug === "zed" && c.name === "Zed_"));

      syncSrv.state.mode = "old-server";
      await app.evaluate(`document.getElementById("sy-chars-refresh").click()`);
      await app.until(`document.getElementById("sy-chars-body").textContent.includes("does not support")`, "old server message shown", 6000);

      syncSrv.state.mode = "ok";
      await app.evaluate(`document.getElementById("sy-chars-refresh").click()`);
      await app.until(`document.querySelectorAll("#sy-chars-body .sy-char-row").length === 2`, "old server did not permanently block future loads", 6000);

      syncSrv.state.mode = "offline";
      await app.evaluate(`document.getElementById("sy-chars-refresh").click()`);
      await app.until(`document.getElementById("sy-chars-body").textContent.toLowerCase().includes("reach")`, "offline message shown", 6000);

      syncSrv.state.mode = "401";
      await app.evaluate(`document.getElementById("sy-chars-refresh").click()`);
      await app.until(`document.getElementById("sy-chars-body").textContent.includes("401")`, "401 message shown", 6000);

      syncSrv.state.mode = "ok";
    });

    await check("shell 3: grade commands give three distinct answers and never leave stale verdicts", async () => {
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.body.dataset.view === "gear"`, "Equipment view opened");

      const submitCompare = async (text) => {
        await app.evaluate(`(() => {
          const input = document.getElementById("gr-compare-input");
          input.value = ${js(text)};
          document.getElementById("gr-compare-form").requestSubmit();
        })()`);
        await sleep(250);
        return app.evaluate(`document.getElementById("gr-compare-result").textContent.trim()`);
      };

      const notItem = await submitCompare("just plain text");
      expectEqual("not-item message", notItem, "Not a PoE2 item.");

      const waystone = await submitCompare(WAYSTONE_TEXT);
      expectEqual("non-gear message", waystone, "No verdict for this item type.");

      const gearNoGuide = await submitCompare(RARE_SCEPTRE_TEXT);
      expectEqual("gear without guide/snapshot engine message", gearNoGuide, "Select a guide or load a character snapshot to grade gear.");

      const builds = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => s.builds)`);
      expectTrue("fixture has at least one build", builds.length > 0);
      await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(builds[0].id)} })`);
      await sleep(200);

      const helmetNoSlot = await submitCompare(RARE_HELMET_TEXT);
      expectEqual("guide without target for slot shows true message", helmetNoSlot, "Your guide has no target for this slot. Load a character snapshot to compare it with PoB2.");

      const graded = await submitCompare(RARE_SCEPTRE_TEXT);
      expectTrue("rare sceptre produces a verdict with guide selected", graded.includes("Dread Song"));

      const afterWaystone = await submitCompare(WAYSTONE_TEXT);
      expectEqual("copying waystone clears old verdict and shows non-gear message", afterWaystone, "No verdict for this item type.");
      const snapAfter = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("lastGradedItem cleared in state", snapAfter.lastGradedItem, null);
      await sleep(200);
      expectEqual("old verdict does not reappear", await app.evaluate(`document.getElementById("gr-compare-result").textContent.trim()`), "No verdict for this item type.");

      const afterWaiting = await app.evaluate(`(async () => {
        const emit = window.__TAURI__.event.emit;
        await emit("wayofexile:grade-status", { reason: "waiting", message: "Comparing with PoB2..." });
        const waitingText = document.getElementById("gr-compare-result").textContent.trim();
        await emit("wayofexile:grade-status", { reason: "non-gear" });
        const afterText = document.getElementById("gr-compare-result").textContent.trim();
        return { waitingText, afterText };
      })()`);
      expectEqual("waiting state shown via single compare writer", afterWaiting.waitingText, "Comparing with PoB2...");
      expectEqual("identical result after waiting replaces Comparing... [screens 0]", afterWaiting.afterText, "No verdict for this item type.");

      await submitCompare(RARE_SCEPTRE_TEXT);
      const afterSuperseded = await app.evaluate(`(async () => {
        await window.__TAURI__.event.emit("wayofexile:grade-status", { reason: "superseded" });
        return document.getElementById("gr-compare-result").textContent.trim();
      })()`);
      expectTrue("superseded status leaves existing verdict untouched [screens 6]", afterSuperseded.includes("Dread Song"));

    });

    await check("shell 5 [screens 2]: Equipment shows truthful source/date, Amulet fits at 1280, and auto-refresh uses XML hash", async () => {
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`!document.getElementById("gr-offer").hidden`, "snapshot offer banner visible", 6000);
      const offerText = await app.evaluate(`document.getElementById("gr-offer").textContent`);
      expectTrue("offer shows level 86", offerText.includes("86"));
      expectTrue("offer shows filename", offerText.includes(`${LONG_NAME}.xml`));

      await app.evaluate(`document.getElementById("gr-offer-dismiss").click()`);
      await app.until(`document.getElementById("gr-offer").hidden`, "dismiss hides offer");
      await app.evaluate(`localStorage.removeItem(${js(`woex.dismissedOffer.${LONG_NAME}`)}); location.reload();`);
      await app.until(`!document.getElementById("gr-offer").hidden`, "offer reappears after clearing dismiss", 10_000);

      await app.evaluate(`document.getElementById("gr-offer-accept").click()`);
      await app.until(`document.getElementById("gr-offer").hidden`, "accept hides offer", 8000);
      const afterAccept = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("accepted snapshot level is 86", afterAccept.linkedCharacter?.level, 86);
      expectEqual("accepted snapshot source is local_xml", afterAccept.linkedCharacter?.source, "local_xml");
      expectEqual("snapshotOffer cleared after accept", afterAccept.run?.snapshotOffer, null);

      await app.setViewport(1280, 860);
      const eqInfo = await app.evaluate(`(() => {
        const summary = document.getElementById("gr-summary")?.textContent || "";
        const amulet = document.querySelector('.eq-pos-amulet .eq-slot-empty, .eq-pos-amulet .eq-slot-label');
        return {
          summary,
          amuletText: amulet?.textContent.trim() || "",
          amuletClipped: amulet ? amulet.scrollWidth > amulet.clientWidth + 1 : false,
        };
      })()`);
      expectTrue("Equipment summary shows PoB2 file, saved date", eqInfo.summary.includes("PoB2 file, saved ") && !eqInfo.summary.includes("crawled"));
      expectTrue("Equipment shows resolved passives without a false refresh pause", eqInfo.summary.includes(`${afterAccept.allocatedPassiveGraphIds.length} passives`) && !eqInfo.summary.includes("automatic refresh paused"));
      expectEqual("Amulet label text is Amulet", eqInfo.amuletText, "Amulet");
      expectEqual("Amulet label is not clipped at 1280px", eqInfo.amuletClipped, false);
      if (shots) {
        await app.screenshot(path.join(shots, "shell-equipment-accepted-1280.png"));
      }

      ninjaSrv.state.code = encodePobShareCode(makePobXml({ level: 85, itemName: "Lower Spire" }));
      ninjaSrv.state.lastModified = new Date(Date.now() + 60_000).toUTCString();
      const progPath = path.join(home, "progress.json");
      const clearCache = () => {
        const cacheDir = path.join(home, "builds", "cache");
        if (fs.existsSync(cacheDir)) {
          for (const f of fs.readdirSync(cacheDir)) {
            if (f.startsWith("poeninja-char-")) fs.rmSync(path.join(cacheDir, f), { force: true });
          }
        }
      };
      clearCache();
      const enterMap = logWriter();
      const t = Date.now();
      areaLines(enterMap, t - 4000, "MapBackwash", 76);
      fs.appendFileSync(fx.clientTxt, enterMap.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.areaId === "MapBackwash")`, "watcher saw MapBackwash", 8000);
      const enterHideout = logWriter();
      areaLines(enterHideout, t - 1000, "HideoutTiny", 70);
      fs.appendFileSync(fx.clientTxt, enterHideout.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.areaId === "HideoutTiny")`, "watcher saw HideoutTiny", 8000);
      await sleep(1000);
      const afterRefresh = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("different hash at level 85 (< 86) keeps accepted file even with newer Last-Modified", afterRefresh.linkedCharacter?.level, 86);

      await app.close();
      app = null;
      const prog = JSON.parse(fs.readFileSync(progPath, "utf8"));
      prog.linkedCharacters[LONG_NAME].fetchedTsMs = Date.now() - 20 * MINUTE;
      fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));
      clearCache();
      ninjaSrv.state.code = encodePobShareCode(makePobXml({ level: 87, itemName: "Upgraded Spire" }));
      ninjaSrv.state.lastModified = null;
      app = await launchWithViewport({
        exe: appExe,
        home,
        env: { WAYOFEXILE_POENINJA_BASE: ninjaSrv.base },
      });
      await app.until(`document.getElementById("char-btn-name")?.textContent.trim() === ${js(LONG_NAME)}`, "app restarted for level 87 remote check", 15_000);
      const now2 = Date.now();
      const m = logWriter();
      areaLines(m, now2 - 1000, "MapNewHash", 76);
      fs.appendFileSync(fx.clientTxt, m.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.areaId === "MapNewHash")`, "watcher saw MapNewHash", 8000);
      const h2 = logWriter();
      areaLines(h2, now2, "HideoutTiny", 70);
      fs.appendFileSync(fx.clientTxt, h2.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.areaId === "HideoutTiny")`, "watcher saw HideoutTiny", 8000);
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.linkedCharacter?.level === 87)`, "different hash at level 87 (>= 86) without Last-Modified replaces accepted file", 10_000);
    });

    const char2 = "MapRefreshExile";
    const refreshAfterMap = async (player, changed) => {
      const switchLog = logWriter();
      const swTs = Date.now() - 2000;
      switchLog.raw(swTs, "***** LOG FILE OPENING *****");
      switchLog.at(swTs + 100, "User agent: PoE poe2_production/tags/0.5.5h");
      switchLog.at(swTs + 200, `: ${player} (Stormweaver) is now level 85`);
      areaLines(switchLog, swTs + 300, "HideoutTiny", 70);
      fs.appendFileSync(fx.clientTxt, switchLog.text());
      await app.evaluate(`window.__TAURI__.core.invoke("ingest_now")`);
      await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(player)} })`);
      const builds = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => s.builds)`);
      await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(builds[0].id)} })`);
      const linkUrl = `https://poe.ninja/poe2/builds/standard/character/demo-acc/${player}`;
      const linkSnap = await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(linkUrl)} })`);

      const progPath = path.join(home, "progress.json");
      const prog = JSON.parse(fs.readFileSync(progPath, "utf8"));
      const backdated = Date.now() - 20 * MINUTE;
      if (!prog.linkedCharacters?.[player]) {
        throw new Error(`linkedCharacters missing ${player}: pinned=${prog.pinnedCharacter} keys=${Object.keys(prog.linkedCharacters ?? {})} linkActive=${linkSnap?.activeCharacter}`);
      }
      prog.linkedCharacters[player].fetchedTsMs = backdated;
      fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));
      const seenBackdated = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => s.linkedCharacter?.fetchedTsMs)`);
      expectEqual("backdated fetchedTsMs visible to app", seenBackdated, backdated);

      if (!changed) {
        await app.evaluate(`window.__TAURI__.core.invoke("grade_item_text", { raw: ${js(RARE_SCEPTRE_TEXT)} })`);
        await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => Boolean(s.lastGradedItem))`, "verdict exists before map refresh");
      }

      const cacheDir = path.join(home, "builds", "cache");
      if (fs.existsSync(cacheDir)) {
        for (const f of fs.readdirSync(cacheDir)) {
          if (f.startsWith("poeninja-char-")) fs.rmSync(path.join(cacheDir, f), { force: true });
        }
      }

      const fetchCountBefore = ninjaSrv.requests.filter((r) => r === "GET /poe2/pob/raw/overview/code").length;
      const enterMap = logWriter();
      const t = Date.now();
      areaLines(enterMap, t - 1000, "MapRustbowl", 76);
      fs.appendFileSync(fx.clientTxt, enterMap.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.areaId === "MapRustbowl")`, "watcher saw MapRustbowl", 8000);
      const afterMap = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => ({ hasGrade: Boolean(s.lastGradedItem), char: s.activeCharacter, build: s.activeBuild?.id }))`);
      if (changed) {
        ninjaSrv.state.code = encodePobShareCode(makePobXml({ level: 88, itemName: "Renewed Spire" }));
        ninjaSrv.state.holdCode = changed.promise;
      }
      const enterHideout = logWriter();
      areaLines(enterHideout, t, "HideoutTiny", 70);
      fs.appendFileSync(fx.clientTxt, enterHideout.text());
      await app.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.areaId === "HideoutTiny")`, "watcher saw HideoutTiny", 8000);
      const afterHideout = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => ({ hasGrade: Boolean(s.lastGradedItem), char: s.activeCharacter, build: s.activeBuild?.id }))`);

      const deadline = Date.now() + 10_000;
      while (ninjaSrv.requests.filter((r) => r === "GET /poe2/pob/raw/overview/code").length <= fetchCountBefore && Date.now() < deadline) {
        await sleep(200);
      }
      const afterCount = ninjaSrv.requests.filter((r) => r === "GET /poe2/pob/raw/overview/code").length;
      if (afterCount <= fetchCountBefore) {
        const diag = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => ({ char: s.activeCharacter, conf: s.run.characterConfidence, level: s.run.level, areaId: s.run.areaId, inTown: s.run.inTown, url: s.linkedPoeninjaUrl, fetchedTsMs: s.linkedCharacter?.fetchedTsMs, mapRuns: s.run.mapRuns.slice(-2) }))`);
        throw new Error(`auto-refresh fetched poe.ninja after map: before=${fetchCountBefore} after=${afterCount} reqs=${JSON.stringify(ninjaSrv.requests)} diag=${JSON.stringify(diag)}`);
      }
      if (changed) {
        await app.evaluate(`(() => {
          window.__TAURI__.core.invoke("grade_item_text", { raw: ${js(RARE_SCEPTRE_TEXT)} });
          return true;
        })()`);
        changed.resolve();
        await app.until(`window.__TAURI__.core.invoke("app_state").then(s =>
          s.linkedCharacter?.level === 88 && s.linkedCharacter.fetchedTsMs > ${backdated} && s.lastGradedItem?.name === "Dread Song")`,
          "new snapshot has the item compared during refresh", 10000);
        return;
      }
      await sleep(500);
      const snap = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      if (snap.lastGradedItem === null) {
        throw new Error(`verdict lost after unchanged refresh: afterMap=${JSON.stringify(afterMap)} afterHideout=${JSON.stringify(afterHideout)} afterFetchChar=${snap.activeCharacter} afterFetchBuild=${snap.activeBuild?.id} afterFetchTs=${snap.linkedCharacter?.fetchedTsMs}`);
      }
    };
    await check("shell 4: unchanged poe.ninja auto-refresh after map preserves verdict", () => refreshAfterMap(char2));

    await check("shell 4b: Advisor reload preserves completed and in-flight Equipment comparisons", async () => {
      const results = await app.evaluate(`(async () => {
        const invoke = window.__TAURI__.core.invoke;
        const grade = () => invoke("grade_item_text", { raw: ${js(RARE_SCEPTRE_TEXT)} });
        const reload = () => invoke("pob_advice", { character: ${js(char2)}, retry: true });
        const verdict = () => invoke("app_state").then(s => s.lastGradedItem);
        const first = await grade();
        const advice = await reload();
        const kept = await verdict();
        const [second] = await Promise.all([grade(), reload()]);
        return { first, kept, second, saved: await verdict(), status: advice.status };
      })()`);
      expectTrue("Equipment returned a verdict", results.first);
      expectTrue("Advisor can load or needs its runtime", ["loading", "ready", "runtime"].includes(results.status));
      expectEqual("an Advisor reload keeps the stored verdict", results.kept, results.first);
      expectTrue("a competing reload cannot cancel the item", results.second);
      expectEqual("overlapping comparison was stored", results.saved, results.second);
      expectEqual("Advisor keeps Equipment impact", results.second.pobImpact, results.first.pobImpact);
    });

    await check("shell 4c: a changed poe.ninja refresh keeps the item compared during the fetch", async () => {
      const changed = Promise.withResolvers();
      try {
        await refreshAfterMap("SecondMapExile", changed);
      } finally {
        changed.resolve();
        delete ninjaSrv.state.holdCode;
      }
    });

    await check("shell 6: deaths table shows date+time, caps at 50 rows, keeps focus and roving tabindex", async () => {
      const switched = await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(LONG_NAME)} })`);
      expectEqual("switching players clears the previous verdict", switched.lastGradedItem, null);
      await app.evaluate(`location.hash = "#stats"`);
      await app.until(`document.body.dataset.view === "stats" && document.querySelectorAll("#rs-deaths-table tbody tr").length > 0`, "deaths table rendered", 8000);

      const initial = await app.evaluate(`(() => {
        const rows = [...document.querySelectorAll("#rs-deaths-table tbody tr")];
        const firstTime = rows[0]?.children[0]?.textContent.trim() || "";
        const moreBtn = document.querySelector("#rs-deaths-table .st-deaths-more");
        const firstGroupButtons = [...(rows[0]?.querySelectorAll(".sd-btn-group button") || [])];
        return {
          rowCount: rows.length,
          firstTime,
          moreText: moreBtn ? moreBtn.textContent.trim() : null,
          tabZeroCount: firstGroupButtons.filter((b) => b.tabIndex === 0).length,
          tabMinusCount: firstGroupButtons.filter((b) => b.tabIndex === -1).length,
        };
      })()`);
      expectEqual("capped at 50 rows initially", initial.rowCount, 50);
      expectTrue("first death timestamp uses locale date+time (not ISO)", initial.firstTime.length > 0 && !/^\d{4}-\d{2}-\d{2} /.test(initial.firstTime));
      expectEqual("show all button shown", initial.moreText, "Show all 55 deaths");
      expectEqual("exactly one tab stop in first row", initial.tabZeroCount, 1);
      expectEqual("other five buttons have tabindex -1", initial.tabMinusCount, 5);

      await app.evaluate(`(() => {
        const btn = document.querySelector("#rs-deaths-table tbody tr .sd-btn-group button[tabindex='0']");
        btn.focus();
        btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      })()`);
      const afterArrow = await app.evaluate(`(() => ({
        activeCause: document.activeElement?.dataset?.cause || null,
        activeTabIndex: document.activeElement?.tabIndex ?? null,
      }))()`);
      expectEqual("ArrowRight moves focus to fire", afterArrow.activeCause, "fire");
      expectEqual("focused button gets tabindex 0", afterArrow.activeTabIndex, 0);

      await app.evaluate(`document.activeElement.click()`);
      await app.until(`document.querySelector('#rs-deaths-table tbody tr button[data-cause="fire"][aria-pressed="true"]')`, "fire tag persisted", 6000);
      const afterTag = await app.evaluate(`(() => {
        const pressed = document.querySelector('#rs-deaths-table tbody tr button[data-cause="fire"][aria-pressed="true"]');
        const unpressed = document.querySelector('#rs-deaths-table tbody tr button[data-cause="cold"]');
        return {
          focusedCause: document.activeElement?.dataset?.cause || null,
          focusedPressed: document.activeElement?.getAttribute("aria-pressed"),
          focusedTabIndex: document.activeElement?.tabIndex ?? null,
          pressedBg: getComputedStyle(pressed).backgroundColor,
          unpressedBg: getComputedStyle(unpressed).backgroundColor,
          pressedColor: getComputedStyle(pressed).color,
          unpressedColor: getComputedStyle(unpressed).color,
        };
      })()`);
      expectEqual("keyboard focus stays on tagged fire button", afterTag.focusedCause, "fire");
      expectEqual("focused button is aria-pressed true", afterTag.focusedPressed, "true");
      expectEqual("tagged button keeps tabindex 0", afterTag.focusedTabIndex, 0);
      expectTrue("pressed cause style visibly differs from unpressed", afterTag.pressedBg !== afterTag.unpressedBg || afterTag.pressedColor !== afterTag.unpressedColor);

      await app.evaluate(`document.activeElement.click()`);
      await app.until(`document.querySelector('#rs-deaths-table tbody tr:first-child button[data-cause="fire"][aria-pressed="false"]')`, "fire untagged", 6000);
      const afterUntag = await app.evaluate(`({
        focusedCause: document.activeElement?.dataset?.cause || null,
        focusedTabIndex: document.activeElement?.tabIndex ?? null,
      })`);
      expectEqual("focus stays on fire after untagging", afterUntag.focusedCause, "fire");
      expectEqual("untagged focused button keeps tabindex 0", afterUntag.focusedTabIndex, 0);

      await app.evaluate(`document.querySelectorAll("#rs-deaths-table tbody tr")[10].querySelector('button[data-cause="cold"]').focus()`);
      const targetBeforePush = await app.evaluate(`({
        ts: document.activeElement?.dataset?.deathTs || null,
        occ: document.activeElement?.dataset?.deathOcc || null,
        cause: document.activeElement?.dataset?.cause || null,
      })`);
      const beforeDeath = await app.evaluate('window.__TAURI__.core.invoke("app_state")');
      const extraDeath = logWriter();
      const dTs = Date.now() + 10_000;
      extraDeath.raw(dTs - 6000, "***** LOG FILE OPENING *****");
      extraDeath.at(dTs - 5000, "User agent: PoE poe2_production/tags/0.5.5h");
      areaLines(extraDeath, dTs - 4000, "MapRustbowl", 75);
      extraDeath.at(dTs, `: ${LONG_NAME} has been slain.`);
      fs.appendFileSync(fx.clientTxt, extraDeath.text());
      await app.evaluate(`window.__TAURI__.core.invoke("ingest_now")`);
      try {
        await app.until(`document.querySelector("#rs-deaths-table .st-deaths-more")?.textContent.trim() === "Show all 56 deaths"`, "new death ingested into table", 8000);
      } catch (err) {
        const diag = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => ({ active: s.activeCharacter, name: s.run.characterName, conf: s.run.characterConfidence, deaths: s.run.deathLog.length, area: s.run.areaId, more: document.querySelector("#rs-deaths-table .st-deaths-more")?.textContent }))`);
        throw new Error(`${err.message} diag=${JSON.stringify(diag)} problems=${JSON.stringify(app.problems)}`);
      }
      await app.evaluate(`window.__TAURI__.event.emit("wayofexile:state", ${js(beforeDeath)})`);
      await app.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      expectEqual("late pre-death snapshot cannot roll Stats back", await app.evaluate('document.querySelector("#rs-deaths-table .st-deaths-more")?.textContent.trim()'), "Show all 56 deaths");
      const targetAfterPush = await app.evaluate(`({
        ts: document.activeElement?.dataset?.deathTs || null,
        occ: document.activeElement?.dataset?.deathOcc || null,
        cause: document.activeElement?.dataset?.cause || null,
      })`);
      expectEqual("focus survives live death push on row 11", targetAfterPush, targetBeforePush);

      if (shots) {
        await app.setViewport(1280, 860);
        await app.screenshot(path.join(shots, "shell-stats-deaths-1280.png"));
      }

      await app.evaluate(`(() => {
        const more = document.querySelector("#rs-deaths-table .st-deaths-more");
        more.focus();
        more.click();
      })()`);
      await app.until(`document.querySelectorAll("#rs-deaths-table tbody tr").length === 56`, "Show all expands to 56 rows");
      expectTrue("focus stays on Show first 50 button after expanding", await app.evaluate(`document.activeElement?.classList.contains("st-deaths-more") === true`));
    });

    await check("shell 8: an unknown owner cannot sync and a lookup only offers a choice", async () => {
      await app.evaluate('location.hash = "#journey"');
      const unknown = logWriter();
      const start = Date.now() + 15_000;
      unknown.raw(start, "***** LOG FILE OPENING *****");
      areaLines(unknown, start + 1000, "G1_1", 1);
      unknown.at(start + 2000, ": AmberQuill is a level 2 Witch in the Standard league and is currently playing in The Riverbank.");
      await sleep(500);
      const sent = syncSrv.payloads.length;
      fs.appendFileSync(fx.clientTxt, unknown.text());
      await app.evaluate('window.__TAURI__.core.invoke("ingest_now")');
      await app.until('!document.getElementById("jx-char-gate").hidden && document.getElementById("jx-char-gate-list").textContent.includes("AmberQuill")', "unknown character offers lookup as a choice");
      await check("shell: Sync now repairs rejection and reports an unknown owner", async () => {
        const before = syncSrv.requests.length;
        await app.evaluate('location.hash = "#settings/sync"');
        await app.until('document.body.dataset.view === "settings" && !document.getElementById("sy-sync").disabled', "sync button ready");
        await characterToast(app, "No confirmed character to sync yet.");
        expectEqual("no error badge for a missing character", await app.evaluate('document.getElementById("sy-badge").innerText === "Error"'), false);
        expectTrue("saved connection checked first", syncSrv.requests.slice(before).includes("GET /api/v1/installs/me"));
      });
      await app.evaluate('location.hash = "#journey"');
      const refused = await app.evaluate('window.__TAURI__.core.invoke("upload_sync_now").then(() => null, String)');
      expectTrue("unknown owner refused", refused?.includes("No confirmed character"));
      await sleep(1200);
      expectEqual("no automatic or forced upload for an unknown character", syncSrv.payloads.length, sent);
      if (shots) await app.screenshot(path.join(shots, "shell-journey-unknown-1280.png"));
    });

    expectEqual("app-shell page problems", app.problems, []);
  } finally {
    if (app) await app.close().catch(() => null);
    await new Promise((resolve) => syncSrv.server.close(resolve));
    await new Promise((resolve) => ninjaSrv.server.close(resolve));
  }

  await check("shell: restore a removed owner and report late party names across restarts without sync", async () => {
    const dir = path.join(root, "shell-paused");
    const home = path.join(dir, "home");
    const at = Date.now() - MINUTE;
    const fx = writeFixture(dir, () => {
      const log = logWriter();
      log.raw(at, "***** LOG FILE OPENING *****");
      areaLines(log, at + 1000, "MapBackwash", 76);
      log.at(at + 4000, "Closing game gracefully");
      return log.text();
    });
    const server = await mockSyncServer();
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      gameDir: fx.game, docsDir: fx.docs, pobDir: fx.pob, dataDir: fx.out,
      watch: true, clipboardGrade: false, autoSelectBuild: false, upload: { enabled: true, server: server.base },
    }));
    fs.writeFileSync(path.join(home, "progress.json"), JSON.stringify({
      pickedCharacters: ["Ember"], hiddenCharacters: ["Frost"],
      characters: { Ember: { name: "Ember", level: 85 }, Frost: { name: "Frost", level: 2 } },
    }));
    let win;
    const capture = async (name, selector) => {
      for (const width of [1280, 960]) {
        await win.setViewport(width, 860);
        await win.until(`(() => {
          const el = document.querySelector(${js(selector)});
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
        })()`, name + " fits " + width);
        if (shots) await win.screenshot(path.join(shots, `shell-${name}-${width}.png`));
      }
    };
    try {
      win = await launchWithViewport({ exe: appExe, home });
      await win.until('document.getElementById("char-btn-name").textContent.includes("Ember")', "assumed owner");
      await win.evaluate('document.getElementById("char-btn").click()');
      await win.until('document.querySelector("#chars-list button").textContent === "View"', "closed game offers View");
      await win.evaluate('document.getElementById("characters").close()');
      const error = await win.evaluate('window.__TAURI__.core.invoke("upload_sync_now").then(() => null, String)');
      expectTrue("closed game gives a way to resume", error?.includes("when the game is running"));
      await win.evaluate('window.__TAURI__.core.invoke("upload_check")');
      await win.evaluate('location.hash = "#settings/sync"');
      await win.until('document.querySelectorAll("#sy-chars-body .sy-char-row").length === 3 && document.getElementById("sy-paused").textContent.includes("when the game is running")', "paused sync line");
      await capture("sync-paused", "#sy-paused");
      await check("shell: closed game shows the character toast over an existing website error", async () => {
        server.state.mode = "unavailable";
        await win.evaluate('window.__TAURI__.core.invoke("upload_check").catch(String)');
        server.state.mode = "ok";
        await win.until('document.getElementById("sy-error").innerText.includes("503")', "existing website error");
        await characterToast(win, "Confirm your character when the game is running to resume sync.");
        expectTrue("website error stays in the panel", await win.evaluate('document.getElementById("sy-error").innerText.includes("503")'));
      });
      await win.evaluate('location.hash = "#journey"');
      const reads = () => server.requests.filter(r => r === "GET /api/v1/installs/me/characters").length;
      const before = reads();
      const log = logWriter();
      log.raw(at + 10000, "***** LOG FILE OPENING *****");
      areaLines(log, at + 11000, "G1_1", 1);
      log.at(at + 15000, ": Frost (Witch) is now level 2");
      log.at(at + 16000, ": Zed has left the area.");
      fs.appendFileSync(fx.clientTxt, log.text());
      await win.evaluate('window.__TAURI__.core.invoke("ingest_now")');
      await win.until('document.getElementById("jx-char-gate-list").textContent.includes("Restore Frost")', "Restore in gate");
      await win.until('document.getElementById("sb-sync").title.includes("Zed")', "party notice outside Settings");
      await capture("restore", "#jx-char-gate-list");
      await win.close();
      win = await launchWithViewport({ exe: appExe, home });
      await win.until('document.getElementById("sb-sync").title.includes("Zed")', "notice survives restart");
      await capture("party-notice", "#sb-sync-notice");
      expectEqual("late notice needs no network refresh", reads(), before);
      expectEqual("no upload while assumed or unknown", server.payloads.length, 0);
      await win.evaluate('document.getElementById("char-btn").click()');
      await win.until('document.querySelector("#chars-list").textContent.includes("Restore Frost")', "Restore in switch dialog");
      await win.evaluate('[...document.querySelectorAll("#chars-list button")].find(b => b.textContent === "Restore Frost").click()');
      await win.until('document.getElementById("char-btn-name").textContent.includes("Frost")', "removed character restored");
      expectEqual("no page problems", win.problems, []);
    } finally {
      if (win) await win.close().catch(() => null);
      await new Promise(resolve => server.server.close(resolve));
    }
  });

  await check("shell: a log-only name needs a click before sync even after later levels", async () => {
    const dir = path.join(root, "shell-first-name");
    const home = path.join(dir, "home");
    const at = Date.now() - MINUTE;
    const fx = writeFixture(dir, () => {
      const log = logWriter();
      log.raw(at, "***** LOG FILE OPENING *****");
      areaLines(log, at + 1000, "HideoutFelled", 1);
      areaLines(log, at + 3000, "MapBackwash", 75);
      log.at(at + 5000, ": Buddy (Witch) is now level 88");
      areaLines(log, at + 7000, "MapRustbowl", 75);
      log.at(at + 9000, ": Buddy (Witch) is now level 89");
      return log.text();
    });
    const server = await mockSyncServer();
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      gameDir: fx.game, docsDir: fx.docs, pobDir: fx.pob, dataDir: fx.out,
      watch: true, clipboardGrade: false, autoSelectBuild: false, upload: { enabled: true, server: server.base },
    }));
    let win;
    try {
      win = await launchWithViewport({ exe: appExe, home });
      await win.until('document.getElementById("char-btn-name").textContent.includes("Buddy") && !document.getElementById("char-state").hidden', "assumed name in the rail");
      const refused = await win.evaluate('window.__TAURI__.core.invoke("upload_sync_now").then(() => null, String)');
      expectTrue("first proof blocks manual sync", refused?.includes("Confirm this character"));
      await sleep(1200);
      expectEqual("first proof blocks automatic sync", server.payloads.length, 0);
      const log = logWriter();
      log.raw(at + 20000, "***** LOG FILE OPENING *****");
      areaLines(log, at + 21000, "MapBackwash", 75);
      log.at(at + 23000, ": Buddy (Witch) is now level 90");
      fs.appendFileSync(fx.clientTxt, log.text());
      await win.evaluate('window.__TAURI__.core.invoke("ingest_now")');
      const stillBlocked = await win.evaluate('window.__TAURI__.core.invoke("upload_sync_now").then(() => null, String)');
      expectTrue("another level still blocks manual sync", stillBlocked?.includes("Confirm this character"));
      await sleep(1200);
      expectEqual("another level still blocks automatic sync", server.payloads.length, 0);
      await win.evaluate('document.getElementById("char-btn").click()');
      await win.evaluate(`document.querySelector('#chars-list .pw-build[data-active="true"] .pw-build-actions button').click()`);
      await win.until('window.__TAURI__.core.invoke("upload_status").then(s => s.totalUploads > 0)', "one click allows sync", 10_000);
      const sent = server.payloads[0].parsed.character;
      expectEqual("first synced level", [sent.name, sent.level], ["Buddy", 90]);
    } finally {
      if (win) await win.close().catch(() => null);
      await new Promise(resolve => server.server.close(resolve));
    }
  });

  const staleDir = path.join(root, "app-shell-stale");
  const staleFx = writeFixture(staleDir, (now) => {
    const log = logWriter();
    const base = now - 3 * HOUR;
    const quiet = base - 2 * HOUR;
    log.raw(quiet - HOUR, "***** LOG FILE OPENING *****");
    areaLines(log, quiet - HOUR + 1000, "MapRustbowl", 75);
    log.at(quiet - HOUR + 5000, ": StaleLogExile (Stormweaver) is now level 84");
    log.raw(quiet, "***** LOG FILE OPENING *****");
    for (const [i, id] of ["MapBackwash", "MapRustbowl", "MapSteamingSprings", "MapBackwash", "MapRustbowl"].entries()) {
      areaLines(log, quiet + i * 15 * MINUTE + 1000, id, 75);
    }
    log.at(quiet + 3657_000, "[WINDOW] Lost focus");
    log.raw(base, "***** LOG FILE OPENING *****");
    log.at(base + 1000, "User agent: PoE poe2_production/tags/0.5.5h");
    areaLines(log, base + 2000, "MapRustbowl", 75);
    log.at(base + 5000, ": StaleLogExile (Stormweaver) is now level 85");
    log.at(base + 6000, ": You have died 55 times.");
    return log.text();
  });
  const staleTime = new Date(staleFx.lastMs - 3 * HOUR + 6000);
  fs.utimesSync(staleFx.clientTxt, staleTime, staleTime);
  const staleHome = path.join(staleDir, "home");
  fs.mkdirSync(staleHome, { recursive: true });
  fs.writeFileSync(path.join(staleHome, "progress.json"), JSON.stringify({
    pinnedCharacter: "StaleLogExile",
    pickedCharacters: ["StaleLogExile"],
    guilds: [{ slug: "local", name: "Local" }, { slug: "fern", name: "Fern", role: "owner", remote: true, inviteCode: "ABCD1234" }],
    characters: {
      StaleLogExile: { name: "StaleLogExile", level: 85 },
      CinderSage: { name: "CinderSage", level: 73, tickedStepIds: ["skill-1"] },
    },
  }));
  const staleSync = await mockSyncServer();
  fs.writeFileSync(path.join(staleHome, "settings.json"), JSON.stringify({
    gameDir: staleFx.game,
    docsDir: staleFx.docs,
    pobDir: staleFx.pob,
    dataDir: staleFx.out,
    watch: true,
    clipboardGrade: false,
    autoSelectBuild: false,
    upload: {
      enabled: true,
      server: staleSync.base,
      groups: { sessions: true, areas: true, levels: true, deaths: true, rewards: true, builds: false, gear: false },
    },
  }, null, 2));
  let staleApp = null;
  try {
    staleApp = await launchWithViewport({ exe: appExe, home: staleHome });
    await staleApp.until(`window.__TAURI__.core.invoke("app_state").then((s) => s.run.characterName === "StaleLogExile")`, "stale log app booted", 15_000);
    await check("shell 9: first sync after a quiet session keeps the confirmed player and marks only uncertain play", async () => {
      await staleApp.until('window.__TAURI__.core.invoke("upload_status").then(s => s.totalUploads > 0)', "automatic startup sync", 10_000);
      const posted = staleSync.payloads[0].parsed;
      expectEqual("first upload includes quiet maps", [posted.character.name, posted.character.level, posted.deaths.deaths, posted.areas.mapRuns.length], ["StaleLogExile", 85, 55, 6]);
      expectEqual("confirmed rail has no assumed badge", await staleApp.evaluate('document.getElementById("char-state").hidden'), true);
      for (const [page, id] of [["journey", "jx-history-note"], ["stats", "rs-history-note"]]) {
        await staleApp.evaluate(`location.hash = "#${page}"`);
        await staleApp.until(`document.body.dataset.view === "${page}" && document.getElementById("${id}").offsetHeight > 0`, page + " shows unclear time");
        for (const width of [1280, 960]) {
          await staleApp.setViewport(width, 860);
          const note = await staleApp.evaluate(`(() => {
            const el = document.getElementById("${id}");
            const box = el.getBoundingClientRect();
            return [el.textContent, getComputedStyle(el).fontSize, box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && el.scrollWidth <= el.clientWidth];
          })()`);
          expectEqual(`${page} totals at ${width}`, note, ["1h 00m may belong to another of your characters.", "16px", true]);
          if (shots) await staleApp.screenshot(path.join(shots, `shell-history-${page}-${width}.png`));
        }
      }
    });
    await check("shell 7 [uploads 5]: stale log (>30m old) with gameFocused=true stops heartbeat uploads", async () => {
      const snap = await staleApp.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("stale log still reports gameFocused true", snap.run.gameFocused, true);
      expectEqual("StaleLogExile confirmed before sync", snap.run.characterConfidence, "confirmed");
      await staleApp.evaluate(`window.__TAURI__.core.invoke("upload_sync_now")`);
      const beforeCount = staleSync.payloads.length;
      expectTrue("initial upload sent", beforeCount >= 1);
      const statePath = path.join(staleHome, "upload-state.json");
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      expectEqual("lastTimersRunning saved false for stale log", st.lastTimersRunning, false);
      st.lastSyncMs = Date.now() - 11 * MINUTE;
      fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
      await staleApp.evaluate(`window.__TAURI__.core.invoke("ingest_now")`);
      await sleep(800);
      expectEqual("no heartbeat upload sent for stale log", staleSync.payloads.length, beforeCount);
    });

    await check("shell: after cancel, failed website deletion and retry, local progress stays and sync remains off", async () => {
      const read = (name) => JSON.parse(fs.readFileSync(path.join(staleHome, name), "utf8"));
      const { state } = staleSync;
      state.uploadEnabled = () => read("settings.json").upload.enabled;
      const progress = read("progress.json");
      const originalLog = fs.readFileSync(staleFx.clientTxt, "utf8");
      const capture = async (name) => {
        for (const width of [1280, 960]) {
          await staleApp.setViewport(width, 860);
          expectTrue("confirmation fits at " + width, await staleApp.evaluate("(()=>{const d=document.getElementById('delete-website');return d.scrollWidth <= d.clientWidth && d.scrollHeight <= d.clientHeight})()"));
          if (shots) await staleApp.screenshot(path.join(shots, `delete-${name}-${width}.png`));
        }
      };
      const open = 'document.getElementById("delete-website").open';
      const button = 'document.getElementById("sy-delete-all")';
      const clickDelete = () => staleApp.evaluate('document.getElementById("delete-confirm").click()');
      await staleApp.setViewport(1280, 860);
      await staleApp.evaluate('location.hash = "#settings/sync"');
      await staleApp.until(button + ".disabled === false && document.querySelectorAll('.sy-char-row').length === 3", "ready to delete");
      await staleApp.evaluate(button + ".click()");
      await staleApp.until(open, "confirmation open");
      expectEqual("safe default focus", await staleApp.evaluate("document.activeElement.textContent"), "Cancel");
      await staleApp.evaluate("document.activeElement.click()");
      expectEqual("cancel leaves uploads on", [state.uploadEnabled(), state.deletions.length], [true, 0]);
      await staleApp.evaluate(button + ".click()");
      await staleApp.until(open, "reopen confirmation");
      await capture("dialog");
      state.mode = "delete-error";
      await clickDelete();
      await staleApp.until('document.getElementById("delete-error").textContent.includes("503")', "failure reported");
      expectEqual("off on disk at DELETE, empty body, website data retained", [state.deletions, state.characters.length], [[[false, ""]], 3]);
      expectTrue("retry retains credentials", !!read("upload-state.json").token);
      await capture("failure");
      state.mode = "offline";
      await clickDelete();
      await staleApp.until('document.getElementById("delete-error").innerText.includes("Could not reach")', "offline failure");
      const error = await staleApp.evaluate('document.getElementById("delete-error").innerText');
      expectTrue("offline states what remains", error.includes("Uploads are off") && error.includes("may still be") && !error.includes("/api/"));
      expectEqual("retry stays disabled on disk and retains data", [state.deletions[1], state.characters.length], [[false, ""], 3]);
      await capture("offline");
      for (const mode of [404, 405, 501, "timeout"]) {
        const expected = mode === "timeout"
          ? "The website did not answer. It may already have deleted the data."
          : "This website cannot delete everything from the app yet. Nothing was deleted.";
        await check("shell: website deletion " + mode, async () => {
          state.mode = mode;
          await clickDelete();
          await staleApp.until('!document.getElementById("delete-error").hidden && !document.getElementById("delete-confirm").disabled', mode + " allows retry", 20000);
          const message = await staleApp.evaluate('document.getElementById("delete-error").innerText');
          expectTrue(mode + " reports result: " + message, message.includes(expected) && message.includes("Uploads are off"));
          if (mode === 405 || mode === "timeout") await capture(mode === 405 ? "unsupported" : mode);
        });
      }
      state.mode = "ok";
      await clickDelete();
      await staleApp.until("!" + open + " && " + button + ".disabled", "success closes confirmation and clears registration");
      expectEqual("retry while off", state.deletions, Array(7).fill([false, ""]));
      await check("shell: deleting removes only remote guilds", async () => {
        expectEqual("remote guild gone", read("progress.json").guilds.map(g => g.slug), ["local"]);
        expectEqual("remaining progress intact", read("progress.json"), { ...progress, guilds: progress.guilds.filter(g => !g.remote) });
        await staleApp.until('window.__TAURI__.core.invoke("app_state").then(s=>s.progress.guilds.length===1)', "only local guild remains");
      });
      expectEqual("local log preserved", fs.readFileSync(staleFx.clientTxt, "utf8"), originalLog);
      expectEqual("website deleted, sync off, credentials cleared", [state.characters.length, state.uploadEnabled(), read("upload-state.json").token], [0, false, null]);
      const before = staleSync.requests.length;
      await staleApp.evaluate('window.__TAURI__.core.invoke("ingest_now")');
      await staleApp.evaluate('window.__TAURI__.core.invoke("upload_sync_now").catch(String)');
      await sleep(500);
      expectEqual("no re-registration after deletion", staleSync.requests.length, before);
      await staleApp.close();
      staleApp = await launchWithViewport({ exe: appExe, home: staleHome });
      await staleApp.until('document.body.dataset.view === "advisor" && window.__TAURI__.core.invoke("upload_status").then(s=>!s.enabled && !s.registered)', "restart keeps uploads disabled");
      await staleApp.evaluate('location.hash = "#settings/sync"');
      await staleApp.until('document.body.dataset.view === "settings" && document.getElementById("sy-badge").textContent === "Off"', "restarted with uploads off");
      await staleApp.evaluate('window.__TAURI__.core.invoke("ingest_now")');
      await staleApp.evaluate('window.__TAURI__.core.invoke("upload_sync_now").catch(String)');
      await sleep(500);
      expectEqual("restart and manual sync cannot upload", [state.uploadEnabled(), staleSync.requests.length], [false, before]);
      await staleApp.evaluate('document.getElementById("sy-enabled").click()');
      await staleApp.until('window.__TAURI__.core.invoke("upload_status").then(s=>s.enabled && s.registered)', "explicitly enabled again", 10000);
      expectTrue("new registration after opt-in", staleSync.requests.slice(before).includes("POST /api/v1/installs"));
    });

    const restartSync = async (home) => {
      await staleApp.close();
      staleApp = await launchWithViewport({ exe: appExe, home });
      await staleApp.until('document.body.dataset.view === "advisor"', "restarted");
      await staleApp.evaluate('location.hash = "#settings/sync"');
      await staleApp.until('document.body.dataset.view === "settings"', "back to website settings");
    };
    const copied = path.join(staleDir, "copy");
    fs.mkdirSync(copied);
    for (const file of ["progress.json", "settings.json", "upload-state.json"]) {
      fs.copyFileSync(path.join(staleHome, file), path.join(copied, file));
    }
    await check("shell: close during deletion, then retry against a missing installation", async () => {
      const { state } = staleSync;
      const confirm = async () => {
        await staleApp.until('!document.getElementById("sy-delete-all").disabled', "ready to delete again");
        await staleApp.evaluate('document.getElementById("sy-delete-all").click()');
        await staleApp.until('document.getElementById("delete-website").open', "confirm again");
        await staleApp.evaluate('document.getElementById("delete-confirm").click()');
      };
      state.mode = "closing";
      await confirm();
      for (let i = 0; !state.finish && i < 200; i++) await sleep(25);
      expectTrue("deletion is pending with uploads off", state.finish && !state.uploadEnabled());
      await staleApp.close();
      state.finish();
      staleApp = await launchWithViewport({ exe: appExe, home: staleHome });
      await staleApp.until('document.body.dataset.view === "advisor"', "restart after pending delete");
      await staleApp.evaluate('location.hash = "#settings/sync"');
      await confirm();
      await staleApp.until('!document.getElementById("delete-website").open && document.body.innerText.includes("no longer knows this installation")', "401 completes deletion and explains why");
      expectEqual("credentials cleared after 401", [state.uploadEnabled(), JSON.parse(fs.readFileSync(path.join(staleHome,"upload-state.json"))).token], [false, null]);
    });
    const invoke = (command, args = {}) => staleApp.evaluate(`window.__TAURI__.core.invoke("${command}", ${JSON.stringify(args)})`);
    const uploadFile = () => JSON.parse(fs.readFileSync(path.join(copied, "upload-state.json")));
    const { state, requests } = staleSync;
    const reject = async () => {
      state.mode = "rejected";
      await staleApp.evaluate('window.__TAURI__.core.invoke("upload_sync_now").catch(String)');
      await staleApp.until('window.__TAURI__.core.invoke("upload_status").then(s=>s.lastError?.includes("401"))', "upload rejected");
      state.mode = "ok";
    };
    const reconnect = async action => {
      if (action === "opt-in") {
        for (const enabled of [false, true]) {
          await staleApp.evaluate('document.getElementById("sy-enabled").click()');
          await staleApp.until(`window.__TAURI__.core.invoke("upload_status").then(s => s.enabled === ${enabled})`, "uploads " + enabled);
        }
      } else {
        await invoke(action);
      }
      await staleApp.until('window.__TAURI__.core.invoke("upload_status").then(s => s.registered && !s.authRejected && !s.busy)', "connected after " + action);
    };
    state.link = "Fernwick";
    state.mode = "ok";
    await restartSync(copied);
    await invoke("upload_check");
    const original = uploadFile();
    await reject();
    await check("shell: rejection keeps the linked identity available for deletion", async () => {
      const saved = uploadFile();
      expectEqual("same linked installation", [saved.installId, saved.token, saved.accountName, saved.authRejected],
        [original.installId, original.token, "Fernwick", true]);
      expectEqual("Delete everything remains available", await staleApp.evaluate('document.getElementById("sy-delete-all").disabled'), false);
    });
    await check("shell: a copied installation stays rejected after restart and the sidebar opens sync settings", async () => {
      const before = requests.length;
      await restartSync(copied);
      await invoke("ingest_now");
      await sleep(1000);
      expectEqual("no automatic registration or upload on restart", requests.slice(before).filter(r => r.startsWith("POST")), []);
      await staleApp.evaluate('location.hash = "#journey"');
      await staleApp.until('!document.getElementById("sb-sync").hidden && document.getElementById("sb-sync-notice").textContent === "Uploads paused"', "rejected notice", 2000);
      await staleApp.evaluate('document.getElementById("sb-sync").click()');
      await staleApp.until('location.hash === "#settings/sync" && document.body.dataset.view === "settings"', "notice opens sync settings");
    });
    await check("shell: failed identity check leaves the rejection paused", async () => {
      const before = requests.length;
      state.mode = "unavailable";
      await staleApp.evaluate('window.__TAURI__.core.invoke("upload_sync_now").catch(String)');
      state.mode = "ok";
      expectEqual("no registration or sync after a 503", requests.slice(before), ["GET /api/v1/installs/me"]);
      expectEqual("still rejected", uploadFile().authRejected, true);
    });
    for (const action of ["upload_sync_now", "upload_check", "opt-in"]) {
      for (const missing of [false, true]) {
        await check("shell: " + action + (missing ? " replaces a missing identity" : " preserves a linked identity"), async () => {
          state.mode = "ok";
          if (!uploadFile().authRejected) await reject();
          state.mode = missing ? "missing" : "ok";
          const before = requests.length;
          await reconnect(action);
          const activity = requests.slice(before).filter(r => !r.includes("characters"));
          expectEqual("probe the saved connection first", activity[0], "GET /api/v1/installs/me");
          expectEqual("registration only after a second 401", activity.filter(r => r === "POST /api/v1/installs").length, missing ? 1 : 0);
          if (!missing) expectEqual("account link survives", uploadFile().accountName, "Fernwick");
          if (action === "upload_sync_now") expectTrue("manual sync uploads", activity.includes("POST /api/v1/upload/sync"));
        });
      }
    }
    await check("shell: a single DELETE rejection keeps the installation for retry", async () => {
      state.mode = "ok";
      await invoke("upload_check");
      state.mode = "delete-rejected";
      const before = requests.length;
      await staleApp.evaluate(`window.__TAURI__.core.invoke("upload_delete_all", {server:${JSON.stringify(staleSync.base)}}).catch(String)`);
      expectEqual("verify the 401", requests.slice(before), ["DELETE /api/v1/installs/me", "GET /api/v1/installs/me"]);
      expectTrue("identity retained", !!uploadFile().token);
      expectEqual("uploads stay off", (await invoke("upload_status")).enabled, false);
    });
    await check("shell: stale guild sync, create and join cannot restore remote guilds after deletion", async () => {
      state.mode = "ok";
      if (!(await invoke("upload_status")).enabled) {
        await staleApp.evaluate('document.getElementById("sy-enabled").click()');
        await staleApp.until('window.__TAURI__.core.invoke("upload_status").then(s => s.enabled && s.registered && !s.authRejected)', "uploads on again");
      }
      await invoke("upload_check");
      state.guilds = [];
      await staleApp.evaluate(`(() => {
        const call = window.__TAURI__.core.invoke;
        window.guildResults = Promise.all([call("sync_guilds"), call("create_guild", {name:"Fernhollow"}), call("join_guild", {inviteCode:"WXYZ9876"})]);
        return true;
      })()`);
      for (let i = 0; i < 120 && state.guilds.length < 3; i++) await sleep(25);
      expectEqual("all three in flight", state.guilds.length, 3);
      await invoke("upload_delete_all", { server: staleSync.base });
      for (const finish of state.guilds) finish();
      await staleApp.evaluate("window.guildResults.then(() => true)");
      expectEqual("remote guild stays deleted", (await invoke("app_state")).progress.guilds.map(g => g.slug), ["local"]);
    });
  } finally {
    if (staleApp) await staleApp.close().catch(() => null);
    await new Promise((resolve) => staleSync.server.close(resolve));
  }
}
