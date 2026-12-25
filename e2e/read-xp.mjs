import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { activeTimeout } from "./cdp.mjs";

const SOURCE = path.join(import.meta.dirname, "fake-game.cs");
const CSC = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const READ_XP_ID = 4;
const GOLD_ROW_BGRA = Buffer.from(Array.from({ length: 16 }, () => [149, 178, 198, 255]).flat());
const GOLD_ROW_RGB = Buffer.from(Array.from({ length: 16 }, () => [198, 178, 149]).flat());
const GOLD_ROW_BGR = Buffer.from(Array.from({ length: 16 }, () => [149, 178, 198]).flat());

const READS = [
  { size: [2560, 1440], percent: 53.8, band: "none", scene: "dark" },
  { size: [1920, 1080], percent: 12.3, band: "across", scene: "dark" },
  { size: [3840, 2160], percent: 87.6, band: "after", scene: "bright" },
  { size: [3440, 1440], percent: 64.2, band: "across", scene: "dark", tone: "dim" },
  { size: [5120, 1440], percent: 99, band: "before", scene: "dark", tone: "hdr" },
  { size: [1600, 900], percent: 33.3, band: "before", scene: "dark", frame: "windowed" },
  { size: [2560, 1080], percent: 0.5, band: "none", scene: "bright" },
  { size: [2560, 1440], percent: 0, band: "after", scene: "dark" },
  { size: [2560, 1440], percent: 45, band: "none", scene: "dark" },
  { size: [2560, 1440], percent: 50, band: "across", scene: "dark" },
  { size: [2560, 1440], percent: 58, band: "before", scene: "dark" },
  { size: [2048, 1152], percent: 53.8, band: "end", scene: "dark" },
  { size: [1680, 1050], percent: 53.8, band: "end", scene: "dark" },
  { size: [2560, 1440], percent: 53.8, band: "dragged-lower", scene: "dark" },
  { size: [3440, 1440], percent: 53.8, band: "raised", scene: "dark" },
];

const REFUSALS = [
  { size: [2560, 1440], percent: "full", band: "none", scene: "dark", toast: /^The XP bar looks full\. Nothing changed\.$/ },
  { size: [2560, 1440], percent: 40, band: "none", scene: "loading", toast: /^XP bar not found\. Nothing changed\.$/ },
  { size: [2560, 1440], percent: 40, band: "none", scene: "panel", toast: /^(XP bar not found|Could not read the XP bar clearly)\. Nothing changed\.$/ },
  { size: [2560, 1440], percent: 40, band: "none", scene: "black", toast: /^The game picture is black\. .*Nothing changed\.$/ },
  { size: [1600, 900], percent: 0.5, band: "none", scene: "dark", toast: /^Could not read the XP bar clearly\. Nothing changed\.$/ },
];

const FAKE_GAME_EXE_NOT_SEEN_AS_OWNER_GAMING = "PathOfExile-e2e.exe";

function buildFakeGame(appExe) {
  const key = crypto.createHash("sha256").update(fs.readFileSync(SOURCE)).digest("hex").slice(0, 16);
  const dir = path.join(path.dirname(appExe), "e2e", `fake-game-${key}`);
  const exe = path.join(dir, FAKE_GAME_EXE_NOT_SEEN_AS_OWNER_GAMING);
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(dir, { recursive: true });
  const part = path.join(dir, `build-${process.pid}.exe`);
  const built = spawnSync(CSC, ["-nologo", "-optimize+", `-out:${part}`, SOURCE], { encoding: "utf8", windowsHide: true });
  if (built.status !== 0) throw new Error(`csc could not build the fake game: ${built.error?.message ?? ""}${built.stdout}${built.stderr}`);
  try {
    fs.renameSync(part, exe);
  } catch (error) {
    fs.rmSync(part, { force: true });
    if (!fs.existsSync(exe)) throw error;
  }
  return exe;
}

function startFakeGame(exe, desktop) {
  const child = spawn(exe, [desktop], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const lines = [];
  let waiting = null;
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data));
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (waiting) {
      const deliver = waiting;
      waiting = null;
      deliver(line);
    } else {
      lines.push(line);
    }
  });
  const next = (ms = 15_000) => (lines.length
    ? Promise.resolve(lines.shift())
    : new Promise((resolve, reject) => {
      const timer = activeTimeout(() => {
        waiting = null;
        reject(new Error(`the fake game did not answer${stderr ? `: ${stderr.trim()}` : ""}`));
      }, ms);
      waiting = (line) => {
        timer.clear();
        resolve(line);
      };
    }));
  const ask = (command) => {
    child.stdin.write(`${command}\n`);
    return next();
  };
  const send = async (command) => {
    const reply = await ask(command);
    if (!reply.startsWith("ok")) throw new Error(`the fake game answered "${reply}" to "${command}"`);
    return reply;
  };
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => child.kill(), 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.end("quit\n");
  });
  return { ready: next(), ask, send, stop };
}

function changedFiles(dir, since, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "webview2") changedFiles(full, since, found);
    } else if (fs.statSync(full).mtimeMs >= since) {
      found.push(full);
    }
  }
  return found;
}

export async function readXpBarChecks({ app, appExe, home, appendLog, check, expectEqual, expectTrue, waitFile }) {
  const overlayFile = () => JSON.parse(fs.readFileSync(path.join(home, "overlay.json"), "utf8"));
  const state = () => app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
  const reads = async () => (await state()).health.xpBarReads;
  const toasts = () => app.evaluate("window.__xpToasts.slice()");
  let game = null;

  await check("app: the Read XP bar hotkey reads a fake game's XP bar once per press and changes nothing when unsure", async () => {
    const since = Date.now() - 1000;
    try {
      game = startFakeGame(buildFakeGame(appExe), `wayofexile-e2e-${app.launcherPid}`);
      expectEqual("the fake game opens on the app's hidden desktop", await game.ready, "ready");
      await app.evaluate(`window.__xpToasts = []; window.__TAURI__.event.listen("wayofexile:hotkey-toast", (event) => window.__xpToasts.push(event.payload)).then(() => true)`);
      await app.evaluate(`location.hash = "#overlay"`);
      await app.until(`document.body.dataset.view === "overlay"`, "the Overlay view opens");

      expectEqual("Read XP bar is off after loading an overlay.json whose hotkeys have no readXp", overlayFile().hotkeys?.readXp ?? null, null);
      expectEqual("Read XP bar defaults off", await app.evaluate(`document.getElementById("ov-hk-readXp-on").checked`), false);
      expectEqual("Read XP bar shows its fallback chord", await app.evaluate(`document.getElementById("ov-hk-readXp-key").textContent`), "Ctrl+Shift+X");
      expectTrue("Read XP bar says what it reads", await app.evaluate(`document.getElementById("ov-hk-readXp-note").textContent.includes("one thin strip of the screen around the XP bar")`));

      await game.send("show 2560 1440 53.8 none dark");
      const readsOff = await reads();
      const offReply = await game.ask(`press ${app.pid} ${READ_XP_ID}`);
      expectTrue(`a press while switched off reaches the app or finds no listener (saw ${offReply})`, offReply === "ok" || offReply === "error no hotkey thread");
      await new Promise((resolve) => setTimeout(resolve, 800));
      expectEqual("a press while Read XP bar is off captures nothing", await reads(), readsOff);
      expectEqual("a press while Read XP bar is off shows no toast", await toasts(), []);

      await app.evaluate(`document.getElementById("ov-hk-readXp-on").click(); true`);
      await waitFile(() => overlayFile().hotkeys?.readXp === "Ctrl+Shift+X", "overlay.json records the readXp hotkey");
      await app.evaluate(`document.getElementById("ov-hk-readXp-key").click(); document.getElementById("ov-hk-readXp-key").focus(); true`);
      await app.until(`document.getElementById("ov-hk-readXp-key").textContent === "Press keys..."`, "the Read XP bar key waits for a chord");
      await app.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers: 10, key: "R", code: "KeyR", windowsVirtualKeyCode: 82, nativeVirtualKeyCode: 82 });
      await app.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 10, key: "R", code: "KeyR", windowsVirtualKeyCode: 82, nativeVirtualKeyCode: 82 });
      await waitFile(() => overlayFile().hotkeys?.readXp === "Ctrl+Shift+R", "overlay.json records the rebound readXp chord");
      await app.until(`document.getElementById("ov-hk-readXp-key").textContent === "Ctrl+Shift+R"`, "the Read XP bar row shows the new chord");

      const press = async (what) => {
        const before = (await toasts()).length;
        const readsBefore = await reads();
        await game.send(`press ${app.pid} ${READ_XP_ID}`);
        await app.until(`window.__xpToasts.length > ${before}`, `${what}: the hotkey toast arrives`, 10_000);
        const after = await toasts();
        expectEqual(`${what}: one press shows one toast`, after.length, before + 1);
        return { toast: after.at(-1), captures: (await reads()) - readsBefore };
      };
      const show = async (scenario) => {
        const [width, height] = scenario.size;
        const reply = await game.send(`show ${width} ${height} ${scenario.percent} ${scenario.band} ${scenario.scene} ${scenario.frame ?? "borderless"} ${scenario.tone ?? "sdr"}`);
        expectEqual(`the fake game client area is ${width}x${height}`, reply, `ok ${width} ${height}`);
        return `${width}x${height} ${scenario.frame ?? "borderless"} ${scenario.tone ?? "sdr"} at ${scenario.percent}% with the band ${scenario.band}`;
      };

      const errors = [];
      for (const scenario of READS) {
        const what = await show(scenario);
        const { toast, captures } = await press(what);
        expectEqual(`${what}: one press makes one capture`, captures, 1);
        const read = /^XP set to (\d+\.\d)%$/.exec(toast);
        expectTrue(`${what}: the toast reports the XP that was set (saw "${toast}")`, read);
        const value = Number(read[1]);
        errors.push(Math.abs(value - scenario.percent));
        expectTrue(`${what}: read ${value}% is within 0.2 points`, Math.abs(value - scenario.percent) <= 0.2);
        expectEqual(`${what}: the saved reading is the toast's value`, (await state()).run.experienceReading?.percent, value);
      }
      process.stdout.write(`     Read XP bar: largest error ${Math.max(...errors).toFixed(2)} points over ${errors.length} reads\n`);

      for (const scenario of REFUSALS) {
        const what = await show(scenario);
        const before = JSON.stringify((await state()).run.experienceReading);
        const { toast, captures } = await press(what);
        expectEqual(`${what}: one press makes one capture`, captures, 1);
        expectTrue(`${what}: the toast gives the reason (saw "${toast}")`, scenario.toast.test(toast));
        expectEqual(`${what}: nothing changed`, JSON.stringify((await state()).run.experienceReading), before);
      }

      await app.evaluate(`window.__xpFocus = []; window.__TAURI__.event.listen("wayofexile:state", (event) => window.__xpFocus.push(event.payload.run.gameFocused)).then(() => true)`);
      const focusedBefore = (await state()).run.gameFocused;
      const focusLine = (focused) => (focused ? "[WINDOW] Gained focus" : "[WINDOW] Lost focus");
      await show({ size: [2560, 1440], percent: 40, band: "none", scene: "loading" });
      appendLog(focusLine(!focusedBefore));
      const refused = await press("a log line written just before a refused press");
      expectEqual("a log line written just before a refused press: the press is refused", refused.toast, "XP bar not found. Nothing changed.");
      await app.until(`window.__xpFocus.includes(${!focusedBefore})`, "a log line read by a refused press still reaches the window", 3000);
      appendLog(focusLine(focusedBefore));
      await app.until(`window.__xpFocus.at(-1) === ${focusedBefore}`, "the focus line written back reaches the window", 5000);

      await game.send("show 2560 1440 53.8 none dark");
      await game.send("front on");
      const before = JSON.stringify((await state()).run.experienceReading);
      const covered = await press("another window in front");
      expectEqual("another window in front: no capture", covered.captures, 0);
      expectEqual("another window in front: the toast says why", covered.toast, "Path of Exile 2 is not in front. Click the game and press again. Nothing changed.");
      expectEqual("another window in front: nothing changed", JSON.stringify((await state()).run.experienceReading), before);
      await game.send("front off");

      const holders = changedFiles(home, since).filter((file) => {
        const bytes = fs.readFileSync(file);
        return [GOLD_ROW_BGRA, GOLD_ROW_RGB, GOLD_ROW_BGR].some((pattern) => bytes.includes(pattern));
      });
      expectEqual("no file in the app home holds bar pixels", holders.map((file) => path.relative(home, file)), []);

      await app.evaluate(`document.getElementById("ov-hk-readXp-on").click(); true`);
      await waitFile(() => overlayFile().hotkeys?.readXp == null, "overlay.json clears the readXp hotkey");
    } finally {
      await game?.stop();
    }
  });
}
