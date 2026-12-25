import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { activeTimeout } from "./cdp.mjs";
import { CHARACTER, CLASS, logWriter } from "./fixture.mjs";
import { commandDrift, driftProblems } from "../tools/dev/commands-check.mjs";

const SERVE = path.join(import.meta.dirname, "..", "tools", "dev", "serve.mjs");
const SMOKE_MS = 8000;

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const within = (promise, what) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = activeTimeout(() => reject(new Error(`${what} did not happen within ${SMOKE_MS / 1000} s`)), SMOKE_MS).unref();
    }),
  ]).finally(() => timer.clear());
};

function startServer(cli, port) {
  const child = spawn(process.execPath, [SERVE, "--port", String(port), "--cli", cli], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const ready = new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("overlay lab:")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`serve.mjs exited with ${code} before it was ready: ${stderr.trim()}`)));
  });
  const stop = async () => {
    const exited = new Promise((resolve) => child.on("exit", resolve));
    await fetch(`http://127.0.0.1:${port}/quit`, { method: "POST" }).catch(() => {});
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
    child.kill();
  };
  return { ready, stop, stderr: () => stderr };
}

async function stateEvents(response, wanted) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  return within(
    (async () => {
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the event stream ended");
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop();
        for (const frame of frames) {
          const data = frame.split("\n").find((line) => line.startsWith("data: "));
          const message = data ? JSON.parse(data.slice(6)) : null;
          if (message?.event === "wayofexile:state" && wanted(message.payload)) {
            reader.cancel().catch(() => {});
            return message.payload;
          }
        }
      }
    })(),
    "the state event",
  );
}

export async function devhostSmoke({ cli }) {
  const started = performance.now();
  const port = await freePort();
  const server = startServer(cli, port);
  try {
    await within(server.ready, "the dev host starting");
    const base = `http://127.0.0.1:${port}`;
    const readyMs = Math.round(performance.now() - started);

    const page = await (await fetch(`${base}/`)).text();
    if (!page.includes('src="/__dev/bridge.js"') || !page.includes('id="jx-level"')) throw new Error("GET / did not return the main window with the bridge injected");
    const ipc = async (cmd, args = {}) => (await (await fetch(`${base}/ipc`, { method: "POST", body: JSON.stringify({ cmd, args }) })).json());
    const state = await ipc("app_state");
    if (!state.ok || state.value.run.level !== 11) throw new Error(`app_state did not report level 11: ${JSON.stringify(state).slice(0, 200)}`);
    const refused = await ipc("update_install");
    if (refused.ok || !/desktop app only/.test(refused.error)) throw new Error(`a desktop-only command should say so: ${JSON.stringify(refused)}`);

    const eventsAbort = new AbortController();
    const eventsTimer = activeTimeout(() => eventsAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), SMOKE_MS).unref();
    const events = await fetch(`${base}/events`, { signal: eventsAbort.signal }).finally(() => eventsTimer.clear());
    const log = logWriter();
    log.at(Date.now(), `: ${CHARACTER} (${CLASS}) is now level 12`);
    fs.appendFileSync(state.value.health.clientLogPath, log.text());
    await stateEvents(events, (snapshot) => snapshot.run.level === 12);

    const problems = driftProblems(commandDrift(cli));
    if (problems.length) throw new Error(problems.join("\n"));
    return { readyMs, totalMs: Math.round(performance.now() - started) };
  } finally {
    await server.stop();
  }
}
