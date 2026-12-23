import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { CHARACTER, CLASS, appendedLog, areaLines, buildPlannerJson, cleanEnv, logWriter, writeFixture } from "../../e2e/fixture.mjs";
import { commandDrift, defaultCli, driftProblems } from "./commands-check.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const UI = path.join(REPO, "app", "ui");
const DEV = import.meta.dirname;
const USAGE = "usage: node tools/dev/serve.mjs [--port 5178] [--cli <wayofexile.exe>] [--backdrop <game screenshot>]";

const { values: opts } = parseArgs({
  options: {
    port: { type: "string", default: "5178" },
    backdrop: { type: "string" },
    cli: { type: "string", default: defaultCli() },
  },
});
if (!fs.existsSync(opts.cli)) {
  process.stderr.write(`${opts.cli} is missing: run \`cargo build -p wayofexile --locked\` or pass --cli\n${USAGE}\n`);
  process.exit(2);
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".ttf": "font/ttf" };
const HEAD_TAG = `<script src="/__dev/bridge.js"></script>\n</head>`;

const ITEMS = {
  upgrade: ["Item Class: Sceptres", "Rarity: Rare", "Dread Song", "Rattling Sceptre", "--------", "Item Level: 12", "--------", "Requires: Level 5", "--------", "+25 to maximum Mana (implicit)", "--------", "16% increased Spell Damage", "+12 to Spirit", ""].join("\n"),
  sidegrade: ["Item Class: Sceptres", "Rarity: Rare", "Gloom Shell", "Rattling Sceptre", "--------", "Item Level: 11", "--------", "Requires: Level 5", "--------", "+25 to maximum Mana (implicit)", "--------", "+12 to Spirit", "+8 to Strength", ""].join("\n"),
  low: ["Item Class: Sceptres", "Rarity: Normal", "Rusted Sceptre", "--------", "Item Level: 8", "--------", "Requires: Level 5", ""].join("\n"),
};

function swapBuild() {
  const build = JSON.parse(buildPlannerJson().replace(/^﻿/, ""));
  build.skills[1].level_interval = [4, 12];
  build.skills[2].level_interval = [13, 40];
  build.inventory_slots[0].level_interval = [1, 12];
  build.inventory_slots.push({ inventory_id: "Weapon1", level_interval: [13, 40], additional_text: "Lupine Sceptre\n1. 20% increased Spell Damage" });
  return JSON.stringify(build);
}

const clients = new Set();
const broadcast = (message) => {
  const frame = `data: ${JSON.stringify(message)}\n\n`;
  for (const res of clients) res.write(frame);
};

function scan(fx) {
  const run = spawnSync(opts.cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out], { encoding: "utf8", env: cleanEnv(), timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`wayofexile scan failed: ${run.stderr}`);
}

function startIpc(out) {
  const child = spawn(opts.cli, ["ipc", "--out", out], { env: cleanEnv(), stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const pending = new Map();
  let next = 0;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.event) return broadcast(message);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  child.on("exit", (code) => {
    for (const settle of pending.values()) settle({ ok: false, error: `wayofexile ipc exited with code ${code}` });
    pending.clear();
  });
  const call = (cmd, args = {}) =>
    new Promise((resolve) => {
      const id = ++next;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  return { call, stop: () => child.kill() };
}

async function boot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wayofexile-dev-"));
  const fx = writeFixture(root);
  fs.writeFileSync(path.join(fx.docs, "BuildPlanner", "Demo.build"), swapBuild());
  scan(fx);
  const ipc = startIpc(fx.out);
  await ipc.call("set_overlay_visible", { visible: true });
  return { root, fx, ipc };
}

function dispose(host) {
  host.ipc.stop();
  fs.rmSync(host.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

let host = await boot();
const drift = driftProblems(commandDrift(opts.cli));
for (const problem of drift) process.stderr.write(`dev host drift: ${problem}\n`);

const level = async () => (await host.ipc.call("app_state")).value?.run?.level ?? 11;

function append(write) {
  const log = logWriter();
  write(log, Date.now());
  fs.appendFileSync(host.fx.clientTxt, log.text());
}

const MOMENTS = {
  farmlands: async () => fs.appendFileSync(host.fx.clientTxt, appendedLog(Date.now(), { notice: false })),
  levelUp: async () => {
    const next = (await level()) + 1;
    append((log, at) => log.at(at, `: ${CHARACTER} (${CLASS}) is now level ${next}`));
  },
  manor: async () => append((log, at) => areaLines(log, at, "G1_15", 15)),
  town: async () => append((log, at) => areaLines(log, at, "G2_town", 16)),
  mapEnter: async () => append((log, at) => areaLines(log, at, "MapRustbowl", 75)),
  mapDeath: async () => append((log, at) => log.at(at, `: ${CHARACTER} has been slain.`)),
  passive: async () =>
    append((log, at) => {
      log.at(at, "Successfully allocated passive skill id: armour7, name: Armour");
      log.at(at + 1000, "Successfully allocated passive skill id: stun_threshold13, name: Stun Threshold");
    }),
  focusLost: async () => append((log, at) => log.at(at, "[WINDOW] Lost focus")),
  focusGained: async () => append((log, at) => log.at(at, "[WINDOW] Gained focus")),
  gradeUpgrade: () => host.ipc.call("grade_item_text", { raw: ITEMS.upgrade }),
  gradeSidegrade: () => host.ipc.call("grade_item_text", { raw: ITEMS.sidegrade }),
  gradeLow: () => host.ipc.call("grade_item_text", { raw: ITEMS.low }),
  restart: async () => {
    const old = host;
    host = await boot();
    dispose(old);
    broadcast({ reload: "state" });
  },
};

let pending = null;
const reloads = new Set();
const notify = (kind) => {
  reloads.add(kind);
  clearTimeout(pending);
  pending = setTimeout(() => {
    broadcast({ reload: reloads.has("lab") ? "lab" : reloads.has("ui") ? "ui" : "css" });
    reloads.clear();
  }, 40);
};
fs.watch(UI, { recursive: true }, (_, file) => notify(String(file).endsWith(".css") ? "css" : "ui"));
fs.watch(DEV, { recursive: true }, () => notify("lab"));

const send = (res, status, type, body) => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

function sendFile(res, file) {
  const type = TYPES[path.extname(file)] ?? "application/octet-stream";
  if (path.basename(file) === "index.html" || path.basename(file) === "overlay.html") {
    return send(res, 200, type, fs.readFileSync(file, "utf8").replace("</head>", HEAD_TAG));
  }
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
}

function resolveUnder(base, rel) {
  const file = path.resolve(base, `.${rel}`);
  return file.startsWith(base + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

async function post(req, res, route) {
  const body = JSON.parse((await readBody(req)) || "{}");
  if (route === "/ipc") {
    const { ok, value, error } = await host.ipc.call(body.cmd, body.args ?? {});
    return send(res, 200, "application/json", JSON.stringify(ok ? { ok, value } : { ok, error }));
  }
  if (route === "/moment") {
    const moment = MOMENTS[body.name];
    if (!moment) return send(res, 404, "application/json", JSON.stringify({ ok: false, error: `no moment ${body.name}` }));
    await moment();
    return send(res, 200, "application/json", JSON.stringify({ ok: true }));
  }
  if (route === "/quit") {
    send(res, 200, "application/json", JSON.stringify({ ok: true }));
    return setImmediate(() => process.exit(0));
  }
  if (route === "/emit") {
    broadcast({ event: body.event, payload: body.payload ?? null });
    return send(res, 200, "application/json", JSON.stringify({ ok: true }));
  }
  return send(res, 404, "text/plain", "");
}

const server = http.createServer((req, res) => {
  const route = decodeURIComponent(new URL(req.url ?? "/", "http://dev").pathname);
  if (req.method === "POST") return post(req, res, route).catch((error) => send(res, 500, "application/json", JSON.stringify({ ok: false, error: String(error) })));
  if (route === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write("retry: 500\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  if (route === "/__dev/backdrop" && opts.backdrop) return sendFile(res, opts.backdrop);
  if (route === "/__dev/info") return send(res, 200, "application/json", JSON.stringify({ backdrop: Boolean(opts.backdrop), drift }));
  if (route === "/favicon.ico") return send(res, 204, "image/x-icon", "");
  if (route === "/") return sendFile(res, path.join(UI, "index.html"));
  if (route === "/overlay") return sendFile(res, path.join(DEV, "lab.html"));
  const file = route.startsWith("/__dev/") ? resolveUnder(DEV, route.slice(6)) : resolveUnder(UI, route);
  if (!file) return send(res, 404, "text/plain", "");
  sendFile(res, file);
});

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("exit", () => dispose(host));

server.listen(Number(opts.port), "127.0.0.1", () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  process.stdout.write(`dev host: ${base}/\noverlay lab: ${base}/overlay\n`);
});
