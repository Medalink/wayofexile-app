import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const EXIT_WINDOW_ON_ACTIVE_DESKTOP = 3;

const LAUNCHER = path.join(import.meta.dirname, "hidden-desktop.ps1");
const LAUNCH_ATTEMPTS = 2;
const RETRY_PAUSE_MS = 2500;

class LauncherError extends Error {
  constructor(message, launcherExit) {
    super(message);
    this.launcherExit = launcherExit;
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UNSAFE_IN_CODE = { "<": "\\u003C", ">": "\\u003E", "/": "\\u002F" };

export const SLOW_WAIT_MS = 300;

export function noteSlowWait(started, what) {
  const took = performance.now() - started;
  if (took >= SLOW_WAIT_MS) process.stdout.write(`     wait ${String(Math.round(took)).padStart(5)}ms  ${what.split("\n")[0]}\n`);
}

export async function waitFile(predicate, what, ms = 5000) {
  const started = performance.now();
  const end = started + ms;
  let last = "";
  while (performance.now() < end) {
    try {
      const value = predicate();
      if (value) {
        noteSlowWait(started, what);
        return value;
      }
    } catch (error) {
      last = error.message;
    }
    await pause(10);
  }
  throw new Error(`${what}\n  not true after ${ms} ms ${last}`);
}

export const js = (value) => (JSON.stringify(value) ?? "undefined").replace(/[<>/]/g, (c) => UNSAFE_IN_CODE[c]);

export const STARTUP_MS = 20000;
const ATTACH_MS = STARTUP_MS;
const ANSWER_MS = 2000;
const CLOSE_MS = 10000;

const ownEnvironment = (home, port) => {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(WAYOFEXILE_.*|WEBVIEW2_.*)$/i.test(name)));
  return { ...inherited, WAYOFEXILE_HOME: home, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --lang=en-US --force-prefers-reduced-motion` };
};

async function connect(port, wanted, giveUpAfter, fail) {
  let page = null;
  const giveUp = performance.now() + giveUpAfter;
  while (!page && performance.now() < giveUp) {
    page = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(ANSWER_MS) })
      .then((answer) => answer.json())
      .then((targets) => targets.find((target) => target.type === "page" && wanted.test(target.url)) ?? null, () => null);
    if (!page) await pause(25);
  }
  if (!page) throw fail(`no page matching ${wanted} to attach to within ${giveUpAfter / 1000} s`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(fail(`the DevTools socket did not open within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
    socket.onopen = () => {
      clearTimeout(late);
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(late);
      reject(fail("the DevTools socket did not open"));
    };
  });

  const problems = [];
  const waiting = new Map();
  let next = 0;
  socket.onmessage = (message) => {
    const msg = JSON.parse(message.data);
    if (msg.id) {
      const answer = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (typeof answer === "function") answer(msg);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      problems.push(`exception: ${d.exception?.description ?? d.text}`);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      problems.push(`console error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    } else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      problems.push(`log error: ${msg.params.entry.text} ${msg.params.entry.url ?? ""}`.trim());
    } else if (msg.method === "Network.loadingFailed" && !msg.params.canceled) {
      problems.push(`request failed: ${msg.params.errorText} ${msg.params.blockedReason ?? ""}`.trim());
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => reject(new Error(`${method} got no answer in 10 s`)), 10000).unref();
      waiting.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  for (const domain of ["Runtime", "Log", "Network", "Page"]) await send(`${domain}.enable`);

  const evaluate = async (expression) => {
    const { result, error } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (error) throw new Error(`evaluate failed: ${error.message}`);
    if (result.exceptionDetails) throw new Error(`evaluate threw: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    return result.result.value;
  };

  const until = async (expression, what, ms = 5000) => {
    const started = performance.now();
    const end = started + ms;
    let seen;
    for (;;) {
      try {
        seen = await evaluate(expression);
        if (seen) {
          noteSlowWait(started, what);
          return seen;
        }
      } catch (error) {
        seen = error.message;
      }
      if (performance.now() > end) {
        const text = await evaluate(`document.body.innerText.replace(/\\s+/g, " ").slice(0, 300)`).catch(() => "");
        throw new Error(`${what}\n  not true after ${ms} ms\n  last value ${JSON.stringify(seen)?.slice(0, 200)}\n  page text  ${JSON.stringify(text)}`);
      }
      await pause(performance.now() - started < 100 ? 5 : 20);
    }
  };

  const screenshot = async (file) => {
    const { result, error } = await send("Page.captureScreenshot", { format: "png" });
    if (!result?.data) throw new Error(`screenshot failed: ${JSON.stringify(error)}`);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  };

  return { evaluate, until, screenshot, send, problems, detach: () => socket.close() };
}

export async function launch(options) {
  let last = null;
  for (let attempt = 0; attempt < LAUNCH_ATTEMPTS; attempt++) {
    if (attempt) await pause(RETRY_PAUSE_MS);
    try {
      return await start(options);
    } catch (error) {
      last = error;
      const retryable = error instanceof LauncherError && error.launcherExit !== null && error.launcherExit !== EXIT_WINDOW_ON_ACTIVE_DESKTOP;
      if (!retryable) throw error;
    }
  }
  throw last;
}

async function start({ exe, home, env = {} }) {
  const port = await freePort();
  const closeFile = path.join(home, "e2e-close-request");
  fs.rmSync(closeFile, { force: true });
  const launcher = spawn("pwsh", ["-NoProfile", "-File", LAUNCHER, "-Parent", String(process.pid), "-CloseFile", closeFile, "-Exe", exe], {
    env: { ...ownEnvironment(home, port), ...env },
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
    launcher.on("error", (error) => {
      stderr += `pwsh did not start: ${error.message}`;
      exitCode = -1;
      resolve(exitCode);
    });
  });
  const startFailed = (message) => new LauncherError(`${message} (launcher exit code ${exitCode})${stderr ? `: ${stderr.trim()}` : ""}`, exitCode);
  launcher.stderr.on("data", (d) => (stderr += d));
  const killLauncher = () => {
    if (exitCode === null) launcher.kill();
  };
  process.on("exit", killLauncher);

  const pid = await new Promise((resolve, reject) => {
    launcher.stdout.on("data", (d) => {
      const m = /pid (\d+)/.exec(String(d));
      if (m) resolve(Number(m[1]));
    });
    exited.then((code) => reject(startFailed(`the launcher ended with exit code ${code} before the app started`)));
  });

  let main;
  try {
    main = await connect(port, /^(?!.*overlay\.html)/, ATTACH_MS, startFailed);
  } catch (error) {
    killLauncher();
    throw error;
  }

  const attach = (urlPattern, ms = 5000) => connect(port, urlPattern, ms, (message) => new Error(message));

  const close = async () => {
    fs.writeFileSync(closeFile, "close");
    const late = new Promise((resolve) => setTimeout(resolve, CLOSE_MS, "late").unref());
    const code = await Promise.race([exited, late]);
    if (code === "late") {
      killLauncher();
      await exited;
    }
    main.detach();
    process.off("exit", killLauncher);
    fs.rmSync(closeFile, { force: true });
    return code === "late" ? null : code;
  };

  return { ...main, attach, close, pid, launcherPid: launcher.pid, exitCode: () => exitCode };
}
