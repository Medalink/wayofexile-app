import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MINUTE, CHARACTER } from "./fixture.mjs";
import { IpcClient, formatLine, makeWorkspaceDirs } from "./session-owner-sim.mjs";

const name = "Mooncrest";
const start = Date.UTC(2025, 2, 3, 10);

async function play(root, cli, label, test, known = true, opening = "level_up", base = start) {
  const dir = makeWorkspaceDirs(path.join(root, label));
  const progress = path.join(dir.out, "progress.json");
  fs.writeFileSync(progress, JSON.stringify({ pickedCharacters: [name] }));
  let seq = 0;
  const line = (minute, kind, data = {}) => formatLine(base + minute * MINUTE, ++seq, kind, data);
  const minuteAt = (ms) => (ms - base) / MINUTE;
  const area = minute => line(minute, "area", { areaId: "MapRustbowl", level: 76, seed: seq });
  const level = (minute, value) => line(minute, "level_up", { name, className: "Witch", level: value });
  const focus = (minute, focused) => line(minute, "focus", { focused });
  const die = minute => line(minute, "death", { name });
  const whois = minute => line(minute, "whois", { name, className: "Witch", level: 80, league: "Standard", areaId: "MapRustbowl" });
  const ipc = new IpcClient(cli, dir.out);
  const append = async (...events) => {
    fs.appendFileSync(dir.clientTxt, events.join(""));
    return (await ipc.call("ingest_now")).run;
  };
  const set = async (percent, level = 80, character = name) =>
    (await ipc.call("set_experience", { character, level, percent })).run;
  const readings = () => JSON.parse(fs.readFileSync(progress)).experience?.[name] ?? [];
  try {
    const initial = await append(line(-61, "session_start"), area(-60), known ? level(-60, 79) : "", area(-30), opening === "whois" ? whois(0) : level(0, 80));
    await test({ initial, append, area, level, focus, die, set, readings, progress, ipc, minuteAt });
  } finally {
    await ipc.close();
  }
}

const pct = run => 100 * run.projectedXpInLevel / run.xpNeededInLevel;
const pace = run => 100 * run.xpPerHour / run.xpNeededInLevel;
const close = (value, target) => assert(Math.abs(value - target) < 0.01, `expected ${target}, got ${value}`);

export async function experienceCurves({ root, cli }) {
  const failed = [];
  const verify = async (label, test, known, opening, base) => {
    try {
      await play(root, cli, label, test, known, opening, base);
    } catch (error) {
      failed.push(label + ": " + error.message);
    }
  };
  const SECOND = 1000;
  const CROSSED = "the log second ended before the check finished";
  const startOfSecond = async () => {
    while (Date.now() % SECOND > 200 || Date.now() % SECOND < 50) await new Promise((resolve) => setTimeout(resolve, 5));
    return Math.floor(Date.now() / SECOND) * SECOND;
  };
  for (const deathFirst of [false, true]) {
    const label = `death in the reading's log second, ${deathFirst ? "death first" : "reading first"}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await play(root, cli, `${label} ${attempt}`, async ({ append, area, die, set, minuteAt }) => {
          const second = await startOfSecond();
          await append(area(minuteAt(second)));
          let run;
          if (deathFirst) {
            await append(die(minuteAt(second)));
            run = await set(30);
          } else {
            await set(30);
            run = await append(die(minuteAt(second)));
          }
          if (Math.floor(Date.now() / SECOND) * SECOND !== second) throw new Error(CROSSED);
          assert(Math.abs(pct(run) - (deathFirst ? 30 : 20)) < 0.5, `expected ${deathFirst ? 30 : 20}%, got ${pct(run)}`);
        }, true, "level_up", Math.floor(Date.now() / SECOND) * SECOND - 30 * MINUTE);
        break;
      } catch (error) {
        if (error.message !== CROSSED || attempt === 2) {
          failed.push(label + ": " + error.message);
          break;
        }
      }
    }
  }
  for (const [first, second, seconds] of [[30, 35, 10], [41.3, 42, 3], [30, 30, 10], [30, 29, 10], [50, 5, 60], [30, 32, 300], [30, 35, 599]]) {
    await verify("correction-" + first + "-" + second + "-" + seconds, async ({ initial, append, area, set, readings }) => {
      await set(first);
      await append(area(seconds / 60));
      const corrected = await set(second);
      close(pct(corrected), second);
      assert.equal(corrected.xpRateMeasured, false);
      assert.equal(corrected.xpPerHour, initial.xpPerHour);
      assert.equal(readings().length, first === 50 || second === 35 && seconds === 10 ? 1 : 2);
      if (first === 50) {
        await append(area(20), area(31));
        close(pace(await set(35)), 60);
      }
    });
  }
  await verify("hideout break", async ({ initial, append, area, set }) => {
    await append(area(20));
    await set(30);
    await append(area(32));
    const after = await set(30);
    assert.equal(after.xpRateMeasured, false);
    assert.equal(after.xpPerHour, initial.xpPerHour);
    close(pct(await append(area(41))), 30 + pace(initial) * 9 / 60);
  });
  for (const repeated of [false, true]) {
    await verify("barely moving " + repeated, async ({ initial, append, area, set }) => {
      await append(area(20));
      await set(30);
      await append(area(32));
      if (repeated) {
        await set(30);
        await append(area(44));
      }
      const result = await set(30.1);
      assert.equal(result.xpRateMeasured, false);
      assert.equal(result.xpPerHour, initial.xpPerHour);
      close(pct(await append(area(repeated ? 74 : 62))), 30.1 + pace(initial) / 2);
    });
  }
  await verify("slow with no estimate", async ({ append, area, set }) => {
    await set(30);
    await append(area(12));
    const result = await set(30.1);
    assert.equal(result.xpRateMeasured, true);
    close(pace(result), 0.5);
  }, false);
  for (const increment of [1.5, 1.6]) {
    await verify("one tenth boundary " + increment, async ({ append, area, set }) => {
      await set(30);
      await append(area(10));
      assert.equal((await set(30 + increment)).xpRateMeasured, increment === 1.6);
    });
  }
  await verify("short maps", async ({ append, area, set, readings }) => {
    for (let minute = 0; minute <= 40; minute += 4) {
      await append(area(minute));
      const result = await set(20 + minute);
      assert.equal(result.xpRateMeasured, minute >= 12);
      if (minute >= 12) close(pace(result), 60);
    }
    assert.equal(readings().length, 11);
  });
  await verify("correction threshold", async ({ append, area, set, readings }) => {
    const first = await set(20);
    const at = await append(area(1));
    const shown = Math.round(pct(at) * 10) / 10;
    await set(shown + 3);
    assert.equal(readings().length, 2);
    await set(Number((shown + 6.1).toFixed(1)));
    assert.equal(readings().length, 2);
    assert.equal(readings()[0].percent, first.experienceReading.percent);
  });
  for (const action of ["set zero", "replace", "next level", "use estimate", "new pace"]) {
    await verify("loss after " + action, async ({ append, area, die, level, set, ipc }) => {
      await set(4);
      const death = await append(die(2));
      const loss = death.deathLog[0].xpLost;
      assert(loss > 0 && loss < death.xpNeededInLevel / 10);
      await append(area(3));
      if (action === "next level") await append(level(4, 81));
      if (action === "use estimate") await set(null);
      if (action === "set zero") await set(0);
      if (action === "replace") await set(10);
      if (action === "new pace") {
        await append(area(12));
        await set(5);
      }
      const { run } = await ipc.call("app_state");
      for (const value of [run.xpLostSession, run.xpLostTotal, run.mapRuns.find(map => map.deaths).xpLost, run.deathLog[0].xpLost]) assert.equal(value, loss);
      assert.equal(run.xpLostLevel, action === "next level" ? 0 : loss);
      assert.equal(run.deathLog[0].xpLostPct, 7);
    });
  }
  await verify("recent pace", async ({ append, area, set, readings }) => {
    await append(area(30));
    await set(10);
    await append(...[50, 70, 90, 110, 130, 150].map(area));
    await set(30);
    await append(area(170));
    close(pace(await set(50)), 60);
    close(pct(await append(area(200))), 80);
    await set(7);
    assert.equal(readings().length, 1, "lower reading without death drops older values");
  });
  await verify("clock back", async ({ append, area, die, set, initial }) => {
    await append(area(20));
    await set(30);
    const result = await append(area(-40), die(-35));
    assert.equal(result.xpRateMeasured, true);
    close(pct(result), 20 + 30 * 5 / 20);
  });
  await verify("same active time", async ({ append, area, die, set }) => {
    await append(area(20), die(20));
    close(pct(await set(30)), 30);
    close(pct(await append(die(20))), 20);
  });
  await verify("one zero reading at the moment of a death", async ({ initial, append, area, die, set }) => {
    await append(area(20), die(20));
    const result = await set(0);
    assert.equal(result.xpRateMeasured, false);
    assert.equal(result.xpPerHour, initial.xpPerHour);
    close(pct(result), 0);
  });
  await verify("death between lower values", async ({ append, die, area, set, readings }) => {
    await set(30);
    await append(die(5), area(10));
    const result = await set(25);
    assert.equal(readings().length, 2);
    assert.equal(result.xpRateMeasured, true);
    close(pace(result), 30);
  });
  for (const [death, reading] of [[8, 14], [3, 18]]) {
    await verify("one reading after a death at minute " + death, async ({ append, area, die, set }) => {
      await append(die(death), area(12));
      const result = await set(reading);
      assert.equal(result.xpRateMeasured, true);
      close(pace(result), 120);
      close(pct(result), reading);
      assert.equal(result.ttlSecs, Math.floor(3600 * (result.xpNeededInLevel - result.projectedXpInLevel) / result.xpPerHour));
      close(pct(await append(area(20))), reading + 16);
    });
  }
  await verify("one reading before ten minutes", async ({ initial, append, area, set, readings }) => {
    await append(area(6));
    const early = await set(6);
    assert.equal(early.xpRateMeasured, false);
    assert.equal(early.xpPerHour, initial.xpPerHour);
    await append(area(12));
    const later = await set(12);
    assert.equal(readings().length, 2);
    assert.equal(later.xpRateMeasured, true);
    close(pace(later), 60);
  });
  await verify("one reading on the next level", async ({ append, area, level, set }) => {
    await append(area(6));
    await set(10);
    await append(level(13, 81), area(25));
    const result = await set(12, 81);
    assert.equal(result.xpRateMeasured, true);
    close(pace(result), 60);
  });
  await verify("one reading with a manual level", async ({ initial, ipc, append, area, set }) => {
    await ipc.call("set_manual_level", { level: 80 });
    await append(area(12));
    const result = await set(12);
    assert.equal(result.xpRateMeasured, false);
    assert.equal(result.xpPerHour, initial.xpPerHour);
  });
  await verify("level running before the log", async ({ append, area, set }) => {
    await append(area(12));
    const first = await set(12);
    assert.equal(first.xpRateMeasured, false);
    assert.equal(first.xpPerHour, null);
    await append(area(24));
    const second = await set(24);
    assert.equal(second.xpRateMeasured, true);
    close(pace(second), 60);
  }, true, "whois");
  await verify("pace unknown", async ({ append, area, set }) => {
    await set(30);
    const result = await append(area(20), area(40));
    assert.equal(result.xpPerHour, null);
    assert.equal(result.ttlSecs, null);
    close(pct(result), 30);
    assert.equal(result.experienceAgeSecs, 2400);
    close(pace(await set(50)), 30);
  }, false);
  await verify("floor", async ({ initial, append, area, die, set }) => {
    await set(4);
    const result = await append(die(2));
    const lost = Math.round(initial.xpNeededInLevel * 0.04 + initial.xpPerHour / 30);
    for (const value of [result.xpLostLevel, result.xpLostSession, result.xpLostTotal, result.deathLog[0].xpLost, result.mapRuns[0].xpLost]) {
      assert.equal(value, lost);
    }
    assert.equal(result.stats.deathXpAtRisk, 0);
    close(pct(result), 0);
    close(pct(await append(area(7))), pace(initial)/12);
  });
  const recorded = progress => Object.values(JSON.parse(fs.readFileSync(progress)).experienceLosses?.[name] ?? {});
  for (const view of [false, true]) {
    for (const batch of [false, true]) {
      await verify("saved loss view=" + view + " batch=" + batch, async ({ initial, append, die, level, set, ipc, progress }) => {
        const pick = name => ipc.call("select_character", { name });
        await set(4);
        if (view) await pick("Larkmere");
        const first = Math.round(initial.xpNeededInLevel * 0.04 + initial.xpPerHour / 30);
        const second = Math.round(initial.xpPerHour / 60);
        const expected = [[first, 7], [second, 2]];
        if (batch) {
          await append(die(2), die(3), level(5, 81));
        } else {
          await append(die(2));
          assert.deepEqual(recorded(progress), expected.slice(0, 1));
          await append(die(3));
          if (view) await pick(name);
          await append(level(5, 81));
        }
        assert.deepEqual(recorded(progress), expected);
        const { run } = view ? await pick(name) : await ipc.call("app_state");
        assert.equal(run.level, 81);
        assert.equal(run.xpLostTotal, first + second);
        assert.equal(run.xpLostLevel, 0);
        assert.deepEqual(run.deathLog.map(d => [d.level, d.xpLost, d.xpLostPct]), [[80, second, 2], [80, first, 7]]);
      });
    }
  }
  await verify("manual level death", async ({ initial, ipc, append, die, set, progress }) => {
    await ipc.call("set_manual_level", { level: 85 });
    const manual = await set(50, 85);
    const result = await append(die(2));
    const loss = Math.round(manual.xpNeededInLevel * 0.1);
    assert.deepEqual([result.deathLog[0].level, result.xpLostLevel, result.xpLostPctLevel], [85, loss, 10]);
    close(pct(result), 40 + pace(manual) / 30);
    assert.deepEqual(recorded(progress), []);
    const { run } = await ipc.call("set_manual_level", { level: null });
    assert.deepEqual([run.deathLog[0].level, run.xpLostLevel, run.xpLostPctLevel], [80, Math.round(initial.xpNeededInLevel / 10), 10]);
  });
  await verify("manual loss stays temporary on later reads", async ({ ipc, append, die, set, progress }) => {
    await ipc.call("set_manual_level", { level: 80 });
    await set(4);
    await append(die(2));
    await ipc.call("set_manual_level", { level: null });
    await append(die(3), die(3));
    assert.deepEqual(recorded(progress), [[1141941, 2], [0, 0]]);
  });
  await verify("levels and undo", async ({ initial, set, level, append, focus, progress, ipc }) => {
    for (const value of [-1, 100, 20.01]) await assert.rejects(set(value));
    await assert.rejects(set(12,79));
    await assert.rejects(set(12,80,"Sunmist"));
    for (const value of [0, 8, 99.9]) {
      const run = await set(value);
      close(pct(run), value);
      assert.equal(run.stats.deathXpAtRisk, Math.min(Math.round(run.xpNeededInLevel / 10), run.projectedXpInLevel));
    }
    const saved = JSON.parse(fs.readFileSync(progress));
    saved.experience[name][0].level = 79;
    fs.writeFileSync(progress, JSON.stringify(saved));
    assert.equal((await ipc.call("app_state")).run.experienceReading, null);
    await set(30);
    const cleared = await set(null);
    for (const key of ["xpPerHour", "projectedXpInLevel", "ttlSecs", "experienceReading"]) assert.equal(cleared[key], initial[key]);
    await set(35);
    const future = Math.ceil((Date.now() - start) / MINUTE) + 3;
    const next = await append(level(future,81),focus(future-1,false));
    assert.equal(next.experienceReading, null);
    close(pct(next), 0);
    close(pct(await set(68.7,81)), 68.7);
  });
  for (const scenario of ["steady", "deaths", "break", "faster", "slower"]) {
    const errors = [];
    for (let count = 0; count <= 3; count++) {
      await verify(scenario + count, async ({ initial, append, area, focus, die, set }) => {
        const end = 10 * Math.max(1, count);
        const after = scenario === "faster" ? 1.5 : scenario === "slower" ? 0.5 : 1;
        const actual = t => Math.min(20, t) + Math.max(0, t - 20) * after
          - (scenario === "deaths" ? [15, 35].filter(d => d <= t).length * 10 : 0);
        let run, pause = 0, now;
        for (let t = 5; t <= end + 30; t += 5) {
          if (scenario === "break" && t === 20) {
            await append(focus(15, false), focus(35, true));
            pause = 20;
          }
          run = await append(scenario === "deaths" && [15, 35].includes(t) ? die(t + pause) : area(t + pause));
          if (t <= end && count && t % 10 === 0) run = await set(actual(t));
          if (t === end) now = pct(run) - actual(t);
        }
        const speed = count === 0 ? pace(initial) : count < 3 ? 60 : after * 60;
        assert.equal(run.xpRateMeasured, count >= 1);
        close(pace(run), speed);
        close(now, count ? 0 : pace(initial) / 6 - 10);
        const projected = actual(end) + now + speed / 2 - (scenario === "deaths" ? end < 15 ? 20 : 10 : 0);
        close(pct(run), projected);
        assert.equal(run.ttlSecs, Math.floor(3600 * (run.xpNeededInLevel - run.projectedXpInLevel) / run.xpPerHour));
        errors.push([speed, now, pct(run) - actual(end + 30)].map(x => Number(x.toFixed(2))));
      });
    }
    console.log("XP curve", scenario, JSON.stringify(errors));
  }
  assert.equal(failed.join("\n"), "");
}

export async function dragExperience({ overlay, vw, vh, expLeft, expW, scale, shots, overlayFile, progress, waitFile, expectEqual, setOpacity }) {
  const saved = overlayFile().widgets.xprisk;
  const handle = 'document.querySelector("#hud .pw-xprisk-value")';
  const mouse = (type, x, y) => overlay.send("Input.dispatchMouseEvent", {
    type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1,
  });
  const read = () => progress().experience?.[CHARACTER]?.at(-1);
  const state = progress().experience;
  const marker = await overlay.evaluate(`(() => {const r=${handle}.getBoundingClientRect();return {x:r.left+r.width/2+4,y:r.bottom-9}})()`);
  for (const dx of [0, 2]) {
    await mouse("mousePressed", marker.x, marker.y);
    await mouse("mouseReleased", marker.x + dx, marker.y);
    await overlay.evaluate('window.__TAURI__.core.invoke("app_state")');
    expectEqual("click or jitter leaves XP unchanged", progress().experience, state);
  }
  for (const cancel of [true, false]) {
    const before = read();
    const { x, y } = await overlay.evaluate(`(() => {
      const r = ${handle}.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.bottom - 6 };
    })()`);
    const to = Math.round(expLeft + expW * (cancel ? 0.82 : (vw === 1920 ? 0.123 : vw === 2560 ? 0.357 : 0.687) + (scale - 1) * 0.2));
    const expected = 100 * (to - expLeft) / expW;
    const output = handle + '.querySelector("output").textContent';
    const offset = 4;
    await mouse("mousePressed", x + offset, y - 3);
    if (vw === 3440 && !cancel) await setOpacity(30);
    await mouse("mouseMoved", to + offset, y - 3);
    if (vw === 3440 && !cancel) await setOpacity(0);
    await overlay.until(`Math.abs(parseFloat(${output}) - ${expected}) <= 0.16`, "drag follows game pixels at " + vw);
    if (cancel) {
      await overlay.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    } else if (shots) {
      await overlay.screenshot(path.join(shots, `xp-drag-${vw}x${vh}-${scale}.png`));
    }
    await mouse("mouseReleased", to + offset, y - 3);
    await overlay.until(output + ' === ""', "drag ended");
    if (cancel) {
      expectEqual("Escape cancels set XP at " + vw, read(), before);
    } else {
      await waitFile(() => Math.abs(read()?.percent - expected) <= 0.16, "Set XP follows game pixels at " + vw);
      await overlay.until(`Math.abs(parseFloat(${handle}.style.left) - ${expected}) <= 0.16`, "saved marker follows game bar");
      console.log("XP drag", vw, vh, scale, "pixel", to, "expected", expected.toFixed(3), "saved", read().percent);
    }
    expectEqual("XP drag leaves the bar in place at " + vw, overlayFile().widgets.xprisk, saved);
  }
}
