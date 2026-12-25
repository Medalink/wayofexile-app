import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const EXIT_WINDOW_ON_ACTIVE_DESKTOP = 3;

const LAUNCHER = path.join(import.meta.dirname, "hidden-desktop.ps1");
const LAUNCH_ATTEMPTS = 2;
const RETRY_PAUSE_MS = 2500;
const LOG_TAIL_LINES = 20;
const MAIN_PAGE = /^(?!.*overlay\.html)/;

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

const ACTIVE_TICK_MS = 250;
const SUSPEND_GAP_MS = 2500;
const activeClock = { lastTick: performance.now(), suspendedMs: 0 };

export function activeNow() {
  const now = performance.now();
  const gap = now - activeClock.lastTick;
  if (gap > SUSPEND_GAP_MS) activeClock.suspendedMs += gap - ACTIVE_TICK_MS;
  activeClock.lastTick = now;
  return now - activeClock.suspendedMs;
}

export function activeTimeout(fn, ms) {
  const deadline = activeNow() + ms;
  let timer;
  let cleared = false;
  let unrefd = false;
  const check = () => {
    if (cleared) return;
    const remaining = deadline - activeNow();
    if (remaining > 0) {
      timer = setTimeout(check, Math.max(1, Math.ceil(remaining)));
      if (unrefd) timer.unref();
      return;
    }
    cleared = true;
    fn();
  };
  timer = setTimeout(check, ms);
  return {
    clear() {
      cleared = true;
      clearTimeout(timer);
    },
    unref() {
      unrefd = true;
      timer.unref();
      return this;
    },
  };
}

setInterval(activeNow, ACTIVE_TICK_MS).unref();

export function noteSlowWait(started, what) {
  const took = activeNow() - started;
  if (took >= SLOW_WAIT_MS) process.stdout.write(`     wait ${String(Math.round(took)).padStart(5)}ms  ${what.split("\n")[0]}\n`);
}

export async function waitFile(predicate, what, ms = 5000) {
  const started = activeNow();
  const end = started + ms;
  let last = "";
  while (activeNow() < end) {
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

const targetsAt = (port) => {
  const controller = new AbortController();
  const timer = activeTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ANSWER_MS).unref();
  return fetch(`http://127.0.0.1:${port}/json`, { signal: controller.signal }).then((answer) => answer.json()).finally(() => timer.clear());
};

async function findPage(port, wanted, giveUpAfter) {
  const giveUp = activeNow() + giveUpAfter;
  for (;;) {
    const page = await targetsAt(port).then((targets) => targets.find((target) => target.type === "page" && wanted.test(target.url)) ?? null, () => null);
    if (page || activeNow() >= giveUp) return page;
    await pause(25);
  }
}

const noPage = (wanted, giveUpAfter) => `no page matching ${wanted} to attach to within ${giveUpAfter / 1000} s`;

async function connect(port, wanted, giveUpAfter, fail) {
  const page = await findPage(port, wanted, giveUpAfter);
  if (!page) throw fail(noPage(wanted, giveUpAfter));
  return session(page, fail);
}

async function session(page, fail) {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const late = activeTimeout(() => reject(fail(`the DevTools socket did not open within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
    socket.onopen = () => {
      late.clear();
      resolve();
    };
    socket.onerror = () => {
      late.clear();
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
      const timer = activeTimeout(() => reject(new Error(`${method} got no answer in 10 s`)), 10000).unref();
      waiting.set(id, (msg) => {
        timer.clear();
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
    const started = activeNow();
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
      if (activeNow() > end) {
        const text = await evaluate(`document.body.innerText.replace(/\\s+/g, " ").slice(0, 300)`).catch(() => "");
        throw new Error(`${what}\n  not true after ${ms} ms\n  last value ${JSON.stringify(seen)?.slice(0, 200)}\n  page text  ${JSON.stringify(text)}`);
      }
      await pause(activeNow() - started < 100 ? 5 : 20);
    }
  };

  const screenshot = async (file) => {
    const { result, error } = await send("Page.captureScreenshot", { format: "png" });
    if (!result?.data) throw new Error(`screenshot failed: ${JSON.stringify(error)}`);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  };

  return { evaluate, until, screenshot, send, problems, detach: () => socket.close() };
}

const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

const devtoolsAnswer = (port) =>
  targetsAt(port).then(
    (targets) => [`DevTools port ${port} answered with ${targets.length} targets`, ...targets.map((target) => `  ${target.type} ${target.url.slice(0, 120)}`)],
    (error) => [`DevTools port ${port} did not answer: ${error.cause?.code ?? error.name}`],
  );

function logTail(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trimEnd();
  } catch (error) {
    return [`launcher log ${error.code}`];
  }
  if (!text) return ["launcher log empty"];
  return [`launcher log, last ${LOG_TAIL_LINES} lines`, ...text.split(/\r?\n/).slice(-LOG_TAIL_LINES).map((line) => `  ${line}`)];
}

export async function launchApp(options, attachTo) {
  const reasons = [];
  for (let attempt = 1; ; attempt++) {
    let app = null;
    try {
      app = await openApp(options);
      return await attachTo(app);
    } catch (error) {
      const leftover = (await app?.abandon()) ?? [];
      const retryable = error instanceof LauncherError && error.launcherExit !== EXIT_WINDOW_ON_ACTIVE_DESKTOP;
      if (!retryable) throw error;
      reasons.push([error.message, ...leftover].join("\n  "));
      if (attempt === LAUNCH_ATTEMPTS) throw new LauncherError(reasons.map((reason, i) => `attempt ${i + 1}: ${reason}`).join("\n"), error.launcherExit);
      process.stdout.write(`launch-retry ${reasons.at(-1).replace(/\s*\n\s*/g, " | ")}\n`);
      await pause(RETRY_PAUSE_MS);
    }
  }
}

export const launch = (options) =>
  launchApp(options, async (app) => {
    const main = await session(app.target, app.fail);
    const attach = (urlPattern, ms = 5000) => connect(app.port, urlPattern, ms, (message) => new Error(message));
    const close = async () => {
      const code = await app.close();
      main.detach();
      return code;
    };
    return { ...main, attach, close, pid: app.pid, launcherPid: app.launcherPid, exitCode: app.exitCode };
  });

async function openApp({ exe, home, env = {} }) {
  const port = await freePort();
  const closeFile = path.join(home, "e2e-close-request");
  fs.rmSync(closeFile, { force: true });
  const launcher = spawn("pwsh", ["-NoProfile", "-File", LAUNCHER, "-Parent", String(process.pid), "-CloseFile", closeFile, "-Exe", exe], {
    env: { ...ownEnvironment(home, port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const launcherLog = path.join(os.tmpdir(), `wayofexile-e2e-${launcher.pid}.log`);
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
  const fail = (message) => new LauncherError(`${message} (launcher exit code ${exitCode})${stderr ? `: ${stderr.trim()}` : ""}`, exitCode);
  launcher.stderr.on("data", (d) => (stderr += d));
  const killLauncher = () => {
    if (exitCode === null) launcher.kill();
  };
  process.on("exit", killLauncher);
  let pid;
  const abandon = async () => {
    killLauncher();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, CLOSE_MS).unref())]);
    process.off("exit", killLauncher);
    try {
      fs.rmSync(launcherLog, { force: true });
    } catch {}
    const giveUp = activeNow() + CLOSE_MS;
    while (pid && running(pid) && activeNow() < giveUp) await pause(100);
    return pid && running(pid) ? [`app pid ${pid} still running ${CLOSE_MS / 1000} s after its launcher was ended`] : [];
  };

  try {
    pid = await new Promise((resolve, reject) => {
      launcher.stdout.on("data", (d) => {
        const m = /pid (\d+)/.exec(String(d));
        if (m) resolve(Number(m[1]));
      });
      exited.then((code) => reject(fail(`the launcher ended with exit code ${code} before the app started`)));
    });
  } catch (error) {
    await abandon();
    throw error;
  }

  const target = await findPage(port, MAIN_PAGE, ATTACH_MS);
  if (!target) {
    if (exitCode !== null) {
      await abandon();
      throw fail(noPage(MAIN_PAGE, ATTACH_MS));
    }
    const seen = [`app pid ${pid} ${running(pid) ? "still running" : "gone"}`, ...(await devtoolsAnswer(port)), ...logTail(launcherLog)];
    seen.push(...(await abandon()));
    throw new LauncherError(`${noPage(MAIN_PAGE, ATTACH_MS)} while the launcher was still running\n  ${seen.join("\n  ")}`, null);
  }

  const close = async () => {
    fs.writeFileSync(closeFile, "close");
    const late = new Promise((resolve) => setTimeout(resolve, CLOSE_MS, "late").unref());
    const code = await Promise.race([exited, late]);
    if (code === "late") {
      killLauncher();
      await exited;
    }
    process.off("exit", killLauncher);
    fs.rmSync(closeFile, { force: true });
    return code === "late" ? null : code;
  };

  return { port, pid, target, launcherPid: launcher.pid, exitCode: () => exitCode, fail, abandon, close };
}
