import { dragExperience, experienceCurves } from "./experience.mjs";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import { EXIT_WINDOW_ON_ACTIVE_DESKTOP, STARTUP_MS, js, launch, waitFile } from "./cdp.mjs";
import { appShellChecks } from "./app-shell.mjs";
import { coreCorrectnessChecks } from "./core-correctness.mjs";
import { cFindings2Checks, sessionOwnerSimCheck } from "./session-owner-sim.mjs";
import { devhostSmoke } from "./devhost.mjs";
import { adviceProof } from "./advice-proof.mjs";
import { advisorLane } from "./advisor-page.mjs";
import { pobAdvisorChecks } from "./pob-advisor.mjs";
import { readXpBarChecks } from "./read-xp.mjs";
import { historyViewChecks } from "./history-view.mjs";
import { CHARACTER, CLASS, BUILD_NAME, POB_NAME, CHAT_MARKERS, SERVER_IP, NOTICE, AREAS, SCENES, MINUTE, stamp, logWriter, areaLines, clientLog, appendedLog, buildPlannerJson, pobXml, writeFixture, cleanEnv } from "./fixture.mjs";

const REPO = path.resolve(import.meta.dirname, "..");
const WINDOWS = process.platform === "win32";
const APP_LANES = ["journey", "builds", "act2", "pob", "advisor"];
const USAGE = `usage: node e2e/run.mjs [--only cli|app|shell|${APP_LANES.join("|")}] [--no-build] [--keep <dir>] [--shots <dir>]`;

const LATEST_FEED_VERSION = "9.9.9-beta";

const ITEM_TEXT = [
  "Item Class: Sceptres",
  "Rarity: Rare",
  "Dread Song",
  "Rattling Sceptre",
  "--------",
  "Item Level: 12",
  "--------",
  "Requires: Level 5",
  "--------",
  "+25 to maximum Mana (implicit)",
  "--------",
  "16% increased Spell Damage",
  "+12 to Spirit",
  "",
].join("\n");

const results = [];
let windowLeak = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const XP_BAR = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "app", "ui", "xp-bar.json"), "utf8"));
const XP_BAR_WIDTH = XP_BAR.width / XP_BAR.designHeight;
const XP_BAR_OFFSET = XP_BAR.centerOffset / XP_BAR.designHeight;
const XP_BAR_DEFAULT_Y = Math.round((1 - (XP_BAR.centerFromBottom - XP_BAR.height / 2) / XP_BAR.designHeight) * 10000) / 100;
const WIDGETS_IN_SCREEN_CENTRE = `[...document.querySelectorAll("#hud .pw-widget")].filter((node) => {
  if (node.hidden) return false;
  const box = node.getBoundingClientRect();
  return box.width > 0 && box.right > innerWidth * 0.25 && box.left < innerWidth * 0.75 && box.bottom > innerHeight * 0.15 && box.top < innerHeight * 0.85;
}).map((node) => node.dataset.widget)`;

function fail(what, want, saw) {
  throw new Error(`${what}\n    expected ${want}\n    saw      ${saw}`);
}

function expectEqual(what, saw, want) {
  if (JSON.stringify(saw) !== JSON.stringify(want)) fail(what, JSON.stringify(want), JSON.stringify(saw));
}

function expectTrue(what, saw) {
  if (!saw) fail(what, "a truthy value", JSON.stringify(saw));
}

function expectAbsent(what, text, needles) {
  const found = needles.filter((needle) => text.includes(needle));
  if (found.length) fail(what, "none of the private strings", JSON.stringify(found));
}

const ms = (since) => `${Math.round(performance.now() - since)}ms`.padStart(7);

async function check(name, run) {
  const started = performance.now();
  try {
    await run();
    results.push({ name, ok: true });
    process.stdout.write(`ok   ${ms(started)}  ${name}\n`);
  } catch (error) {
    results.push({ name, ok: false });
    process.stdout.write(`FAIL ${ms(started)}  ${name}\n    ${String(error.message ?? error).replace(/\n/g, "\n    ")}\n`);
  }
}

function actTwoCatchUpLog(now) {
  const log = logWriter();
  const t = now - 3 * MINUTE;
  log.raw(t, "***** LOG FILE OPENING *****");
  log.at(t + 1000, "User agent: PoE poe2_production/tags/0.5.5h");
  areaLines(log, t + 2000, "G2_town", 32);
  log.at(t + 10_000, ": You have played for 2 hours, 28 minutes, and 35 seconds.");
  areaLines(log, t + 20_000, "G2_10_1", 17);
  return log.text();
}

function cargoTargetDir() {
  const run = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked"], { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`cargo metadata failed: ${run.stderr}`);
  return JSON.parse(run.stdout).target_directory;
}

function cargoBuild(packages) {
  const args = ["build", "--locked", ...packages.flatMap((name) => ["-p", name])];
  const run = spawnSync("cargo", args, { cwd: REPO, stdio: "inherit" });
  if (run.status !== 0) throw new Error(`cargo ${args.join(" ")} failed with exit code ${run.status}`);
}

function runCli(cli, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(cli, args, { env: cleanEnv(), timeout: 60_000, windowsHide: true }, (error, out, err) => {
      if (error && (error.killed || !Number.isInteger(error.code))) reject(error);
      else resolve({ code: error?.code ?? 0, out, err });
    });
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

const readText = (file) => fs.readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(readText(file));
const lineCount = (file) => readText(file).split("\n").filter(Boolean).length;
const localOffsetMs = () => -new Date().getTimezoneOffset() * MINUTE;

async function cliLane(ctx) {
  const fx = writeFixture(path.join(ctx.root, "cli"));
  const cli = ctx.cli;
  const scan = (extra = []) => runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out, ...extra]);
  const status = async () => {
    const run = await runCli(cli, ["status", "--out", fx.out]);
    expectEqual("wayofexile status exit code", run.code, 0);
    return JSON.parse(run.out);
  };
  const privateStrings = [...CHAT_MARKERS, SERVER_IP];

  await check("cli: `wayofexile version` prints the version and exits 0", async () => {
    const run = await runCli(cli, ["version"]);
    expectEqual("exit code", run.code, 0);
    expectTrue(`output is "wayofexile <version>"`, /^wayofexile \S+\s*$/.test(run.out));
  });

  await check("cli: `wayofexile scan` reads the fixture and finds both builds", async () => {
    const run = await scan();
    expectEqual(`exit code (stderr ${run.err.trim()})`, run.code, 0);
    const report = JSON.parse(run.out);
    expectTrue("the log was found", report.ingest.logFound);
    expectTrue("events were read", report.ingest.eventsAdded > 20);
    expectEqual("builds found", report.builds.length, 2);
    expectEqual("build names", report.builds.map((b) => b.name).sort(), [BUILD_NAME, POB_NAME].sort());
    expectEqual("build formats", report.builds.map((b) => b.format).sort(), ["build", "pob2"]);
    expectEqual("the first build by name is selected", report.builds.find((b) => b.id === report.selectedBuildId)?.name, BUILD_NAME);
  });

  await check("cli: the scanned run reports level 11 in G1_12 with one death", async () => {
    const snap = await status();
    expectEqual("level", snap.run.level, 11);
    expectEqual("level source", snap.run.levelSource, "log");
    expectEqual("areaId", snap.run.areaId, "G1_12");
    expectEqual("areaName", snap.run.areaName, "Freythorn");
    expectEqual("character", snap.run.characterName, CHARACTER);
    expectEqual("deaths", snap.run.deaths, 1);
    expectEqual("patch", snap.run.patch, "0.5.5h");
    expectEqual("builds", snap.builds.length, 2);
    expectEqual("dialogueToChatOn", snap.health.dialogueToChatOn, true);
    expectEqual("configIniFound", snap.health.configIniFound, true);
    expectEqual("buildLoadedName", snap.run.buildLoadedName, "Demo.build");
    expectTrue("xp per hour and time to level are calculated", snap.run.xpPerHour > 0 && snap.run.ttlSecs > 0);
    expectEqual("level times recorded", snap.run.levelTimes.filter((t) => t.done).length, 10);
    expectEqual("campaign death loses 0 XP", snap.run.xpLostTotal, 0);
    expectEqual("campaign death loses 0% XP", snap.run.xpLostPctTotal, 0);
    expectEqual("campaign area has 0% death XP penalty", snap.run.deathXpPenaltyPct, 0);
  });

  await check("cli: the log's time zone is read as the local time zone", async () => {
    const state = readJson(path.join(fx.out, "tail-state.json"));
    expectEqual("tzOffsetMs", state.tzOffsetMs, localOffsetMs());
    const snap = await status();
    expectTrue(`the session clock runs up to now (sessionSecs ${snap.run.sessionSecs})`, snap.run.sessionSecs >= 95 * 60 + 40);
  });

  await check("cli: global/trade chat and the server address never reach journal.jsonl and no chat reaches vetting.jsonl", async () => {
    const journal = readText(path.join(fx.out, "journal.jsonl"));
    const vetting = readText(path.join(fx.out, "vetting.jsonl"));
    expectAbsent("journal.jsonl", journal, [...CHAT_MARKERS.slice(0, 2), SERVER_IP]);
    expectAbsent("vetting.jsonl", vetting, privateStrings);
    expectTrue("the journal has events", journal.length > 0);
  });

  const before = { journal: 0, vetting: 0 };
  await check("cli: new log lines add a level, passive, reward and the unmatched system notice", async () => {
    before.journal = lineCount(path.join(fx.out, "journal.jsonl"));
    fs.appendFileSync(fx.clientTxt, appendedLog(Date.now() - 20_000, { notice: true }));
    const snap = await status();
    expectEqual("level", snap.run.level, 12);
    expectEqual("areaId", snap.run.areaId, "G1_13_1");
    expectTrue("armour6 is allocated", snap.run.allocatedPassiveIds.includes("armour6"));
    expectTrue("the permanent reward was recorded", snap.run.rewardsEarned.includes("+5% to Lightning Resistance"));
    expectTrue("the notice is listed as unmatched", snap.vetting.unmatchedSystemLines.some((line) => line.text === NOTICE));
    expectEqual("journal gained exactly the new events", lineCount(path.join(fx.out, "journal.jsonl")) - before.journal, 6);
  });

  await check("cli: a second `wayofexile status` adds no duplicate events", async () => {
    const journal = lineCount(path.join(fx.out, "journal.jsonl"));
    before.vetting = lineCount(path.join(fx.out, "vetting.jsonl"));
    const snap = await status();
    expectEqual("journal lines", lineCount(path.join(fx.out, "journal.jsonl")), journal);
    expectEqual("vetting lines", lineCount(path.join(fx.out, "vetting.jsonl")), before.vetting);
    expectEqual("unmatched notices listed once", snap.vetting.unmatchedSystemLines.filter((line) => line.text === NOTICE).length, 1);
    expectEqual("level", snap.run.level, 12);
    expectEqual("pinned character", snap.progress.pinnedCharacter, CHARACTER);
  });

  await check("cli: re-ingesting from offset zero adds no duplicate journal or vetting entries", async () => {
    const journal = lineCount(path.join(fx.out, "journal.jsonl"));
    const vetting = lineCount(path.join(fx.out, "vetting.jsonl"));
    fs.rmSync(path.join(fx.out, "tail-state.json"), { force: true });
    const snap = await status();
    expectEqual("journal lines after reset", lineCount(path.join(fx.out, "journal.jsonl")), journal);
    expectEqual("vetting lines after reset", lineCount(path.join(fx.out, "vetting.jsonl")), vetting);
    expectEqual("level after reset", snap.run.level, 12);
  });

  await check("cli: clearing the pin does not lock onto a party member mid-session", async () => {
    const progressPath = path.join(fx.out, "progress.json");
    const saved = readJson(progressPath);
    saved.pinnedCharacter = null;
    fs.writeFileSync(progressPath, JSON.stringify(saved, null, 2));
    const at = Date.now() - 12_000;
    const midParty = logWriter();
    midParty.at(at, `: SecondMate (Ranger) is now level 9`);
    fs.appendFileSync(fx.clientTxt, midParty.text());
    const afterParty = await status();
    expectEqual("party level does not pin", readJson(progressPath).pinnedCharacter, null);
    expectEqual("character stays TestExile", afterParty.run.characterName, CHARACTER);
    expectEqual("level stays 12", afterParty.run.level, 12);

    const ownLog = logWriter();
    ownLog.at(at + 1000, `: ${CHARACTER} (${CLASS}) is now level 13`);
    fs.appendFileSync(fx.clientTxt, ownLog.text());
    const afterOwn = await status();
    expectEqual("own level re-pins character", afterOwn.progress.pinnedCharacter, CHARACTER);
    expectEqual("level advances to 13", afterOwn.run.level, 13);
  });

  await check("cli: a party member leveling up after session reopen does not hijack the pinned character", async () => {
    const partyLog = logWriter();
    const at = Date.now() - 8_000;
    partyLog.raw(at, "***** LOG FILE OPENING *****");
    partyLog.at(at + 1000, `: PartyMate (Monk) is now level 5`);
    partyLog.at(at + 2000, `: PartyMate has been slain.`);
    partyLog.at(at + 3000, `#Pubuser: trailing chat line for timezone`);
    fs.appendFileSync(fx.clientTxt, partyLog.text());
    const snap = await status();
    expectEqual("character remains pinned", snap.run.characterName, CHARACTER);
    expectEqual("level remains 13", snap.run.level, 13);
    expectEqual("deaths remain 1", snap.run.deaths, 1);
  });

  await check("cli: `wayofexile parse-item` grades a Ctrl+C sceptre against the build", async () => {
    const run = await runCli(cli, ["parse-item", "--out", fx.out], ITEM_TEXT);
    expectEqual(`exit code (stderr ${run.err.trim()})`, run.code, 0);
    const grade = JSON.parse(run.out);
    expectTrue(`scorePct ${grade.scorePct} is at least 60`, grade.scorePct >= 60);
    expectEqual("base", grade.base, "Rattling Sceptre");
    expectEqual("slot", grade.slot, "Weapon1");
    expectEqual("matched mods", grade.matchedMods.filter((mod) => mod.matched).length, 3);
  });

  await check("cli: switching to a new character after CharacterSelect isolates prior stats", async () => {
    const progressPath = path.join(fx.out, "progress.json");
    const saved = readJson(progressPath);
    saved.pinnedCharacter = null;
    fs.writeFileSync(progressPath, JSON.stringify(saved, null, 2));
    const altLog = logWriter();
    const at = Date.now() - 3_000;
    areaLines(altLog, at, "CharacterSelect", 1);
    areaLines(altLog, at + 1000, "G1_1", 1);
    altLog.at(at + 2000, `: AltExile (Witch) is now level 2`);
    fs.appendFileSync(fx.clientTxt, altLog.text());
    const snap = await status();
    expectEqual("first level in G1_1 is tentative", snap.run.characterConfidence, "assumed");
    expectEqual("alt character not pinned to disk", readJson(progressPath).pinnedCharacter, null);
    expectEqual("alt character active", snap.run.characterName, "AltExile");
    expectEqual("alt level", snap.run.level, 2);
    expectEqual("prior deaths not inherited", snap.run.deaths, 0);
    expectEqual("prior rewards not inherited", snap.run.rewardsEarned, []);
    expectEqual("prior passives not inherited", snap.run.allocatedPassiveIds, []);
    const noGuide = await runCli(cli, ["parse-item", "--out", fx.out], ITEM_TEXT);
    expectEqual("an unlinked alt cannot grade against the prior guide", noGuide.code, 1);
  });

  await check("cli: `wayofexile parse-item` exits 1 on text that is not an item", async () => {
    const run = await runCli(cli, ["parse-item", "--out", fx.out], "just a line of ordinary text\n");
    expectEqual("exit code", run.code, 1);
  });

  await check("cli: `wayofexile export-vetting` writes a report with no chat or server address", async () => {
    const run = await runCli(cli, ["export-vetting", "--out", fx.out]);
    expectEqual(`exit code (stderr ${run.err.trim()})`, run.code, 0);
    const file = path.join(fx.out, "vetting-report.json");
    expectTrue("vetting-report.json exists", fs.existsSync(file));
    expectEqual("the printed path", path.resolve(run.out.trim()), path.resolve(file));
    const text = readText(file);
    expectAbsent("vetting-report.json", text, privateStrings);
    const report = JSON.parse(text);
    expectAbsent("vetting-report.json other players' names", text, ["PartyMate", "SecondMate"]);
    expectTrue("the report lists the signals", report.signals.length === 16 && report.signals.find((s) => s.key === "level_up").count > 0 && report.signals.some((s) => s.key === "player_presence"));
  });

  await check("cli: an unknown subcommand exits 2", async () => {
    expectEqual("exit code", (await runCli(cli, ["frobnicate"])).code, 2);
  });

  await filterChecks(ctx, fx);
}

async function cliScenarioLane(ctx) {
  const cli = ctx.cli;
  await check("cli: an Act 2 log without level-ups reports unknown level, confirmed Act 2, and syncs via /whois and /deaths", async () => {
    const catchFx = writeFixture(path.join(ctx.root, "cli-act2"), actTwoCatchUpLog);
    const runScan = await runCli(cli, ["scan", "--game", catchFx.game, "--docs", catchFx.docs, "--pob", catchFx.pob, "--out", catchFx.out]);
    expectEqual("act2 scan exit code", runScan.code, 0);
    const readStatus = async () => {
      const run = await runCli(cli, ["status", "--out", catchFx.out]);
      expectEqual("act2 status exit code", run.code, 0);
      return JSON.parse(run.out);
    };
    const unknown = await readStatus();
    expectEqual("unconfirmed level is null", unknown.run.level, null);
    expectEqual("levelSource is unknown", unknown.run.levelSource, "unknown");
    expectEqual("areaPart is Act 2", unknown.run.areaPart, "Act 2");
    expectEqual("areaArtKey is Act 2 desert", unknown.run.areaArtKey, "zone-caravanlandscape.webp");
    expectEqual("xpPerHour is null", unknown.run.xpPerHour, null);
    expectEqual("xpNeededInLevel is null", unknown.run.xpNeededInLevel, null);
    expectEqual("projectedXpInLevel is null", unknown.run.projectedXpInLevel, null);
    expectEqual("safeRangeMin is null", unknown.run.safeRangeMin, null);
    expectEqual("safeRangeMax is null", unknown.run.safeRangeMax, null);
    expectEqual("xpPenaltyPct is null", unknown.run.xpPenaltyPct, null);
    expectEqual("deaths is null", unknown.run.deaths, null);
    expectEqual("levelTimes is empty", unknown.run.levelTimes, []);

    const otherWhois = logWriter();
    const at = Date.now() - 10_000;
    otherWhois.at(at, ": RandomTrader is a level 90 Monk in the Standard league and is currently playing in Hideout.");
    fs.appendFileSync(catchFx.clientTxt, otherWhois.text());
    const afterOther = await readStatus();
    expectEqual("other-area /whois is ignored", afterOther.run.level, null);
    expectEqual("other-area /whois does not set character", afterOther.run.characterName, null);

    const ownWhois = logWriter();
    ownWhois.at(at + 1000, ": ActTwo_Exile is a level 20 Blood Mage in the Test league (PL1) league and is currently playing in Mawdun Quarry.");
    ownWhois.at(at + 2000, ": You have died 3 times.");
    fs.appendFileSync(catchFx.clientTxt, ownWhois.text());
    const offered = await readStatus();
    expectEqual("matching lookup of an unknown name stays unknown", offered.run.characterConfidence, "none");
    expectTrue("lookup offered in switch dialog", offered.characterCandidates.includes("ActTwo_Exile"));
    fs.writeFileSync(path.join(catchFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["ActTwo_Exile"], pinnedCharacter: "ActTwo_Exile" }));
    const synced = await readStatus();
    expectEqual("matching /whois syncs character", synced.run.characterName, "ActTwo_Exile");
    expectEqual("matching /whois pins character", synced.progress.pinnedCharacter, "ActTwo_Exile");
    expectEqual("matching /whois syncs class", synced.run.characterClass, "Blood Mage");
    expectEqual("matching /whois syncs level", synced.run.level, 20);
    expectEqual("matching /whois sets levelSource log", synced.run.levelSource, "log");
    expectEqual("matching /whois computes safe band", [synced.run.safeRangeMin, synced.run.safeRangeMax], [16, 24]);
    expectEqual("matching /whois computes combat xp penalty", synced.run.xpPenaltyPct, 100);
    expectEqual("matching /whois keeps xpPerHour null", synced.run.xpPerHour, null);
    expectEqual("matching /whois does not fake levelTimes", synced.run.levelTimes, []);
    expectEqual("/deaths syncs confirmed deaths", synced.run.deaths, 3);
  });

  await check("cli: run.stats exposes slash commands, loads, time split, death telemetry, map rollups, act splits, and character switch reset", async () => {
    const base = Date.now() - 2 * 3600 * 1000;
    const statsFx = writeFixture(path.join(ctx.root, "cli-run-stats"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      log.at(base + 1_000, `Generating level 1 area "G1_town" with seed 101`);
      log.at(base + 1_500, `[LOADING SCREEN] (G1_town) Duration = 2.000 seconds`);
      log.at(base + 11_000, `Generating level 75 area "MapRustbowl" with seed 202`);
      log.at(base + 12_000, `[LOADING SCREEN] (MapRustbowl) Duration = 6.000 seconds`);
      log.at(base + 13_000, `: StatsHero is a level 80 Ranger in the Standard league and is currently playing in Rustbowl.`);
      log.at(base + 14_000, `: You have killed 1200 monsters.`);
      log.at(base + 15_000, `: You have played for 1 day, 4 hours, 12 minutes, 30 seconds.`);
      log.at(base + 16_000, `: 42 monsters remain.`);
      log.at(base + 30_000, `: StatsHero has been slain.`);
      log.at(base + 40_000, `: You have killed 1350 monsters.`);
      log.at(base + 50_000, `[WINDOW] Lost focus`);
      log.at(base + 70_000, `[WINDOW] Gained focus`);
      log.at(base + 80_000, `Generating level 78 area "MapBackwash" with seed 303`);
      log.at(base + 140_000, `Generating level 78 area "MapRustbowl" with seed 404`);
      log.at(base + 150_000, `: StatsHero (Ranger) is now level 81`);
      return log.text();
    });
    expectEqual("stats scan exit code", (await runCli(cli, ["scan", "--game", statsFx.game, "--docs", statsFx.docs, "--pob", statsFx.pob, "--out", statsFx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", statsFx.out])).out);
    const s = snap.run.stats;
    expectEqual("stats.league", s.league, "Standard");
    expectEqual("stats.kills", s.kills, 1350);
    expectEqual("stats.sessionKills", s.sessionKills, 150);
    expectEqual("stats.playedText", s.playedText, "1 day, 4 hours, 12 minutes, 30 seconds");
    expectEqual("stats.monstersRemaining cleared on AreaEntered", s.monstersRemaining, null);
    expectEqual("stats.loadCount", s.loadCount, 2);
    expectEqual("stats.loadAvgSecs", s.loadAvgSecs, 4);
    expectEqual("stats.loadMaxSecs", s.loadMaxSecs, 6);
    expectEqual("stats.loadMaxArea", s.loadMaxArea, "Rustbowl");
    expectEqual("stats.levelsGainedSession", s.levelsGainedSession, 1);
    expectEqual("stats.sessionCount", s.sessionCount, 1);
    expectEqual("stats.sessionTownSecs", s.sessionTownSecs, 10);
    expectEqual("stats.sessionUnfocusedSecs", s.sessionUnfocusedSecs, 20);
    expectTrue("stats.sessionCombatSecs > 0", s.sessionCombatSecs >= 100);
    expectTrue("stats.totalActiveSecs > 0", s.totalActiveSecs >= 110);
    expectEqual("level-up leaves no XP at risk despite map penalty", [snap.run.deathXpPenaltyPct, snap.run.projectedXpInLevel, s.deathXpAtRisk], [10, 0, 0]);
    expectTrue("stats.secsSinceLastDeath >= 100", s.secsSinceLastDeath >= 100);
    expectEqual("stats.deadliestArea.areaName", s.deadliestArea?.areaName, "Rustbowl");
    expectEqual("stats.deadliestArea.deaths", s.deadliestArea?.deaths, 1);
    expectEqual("stats.deadliestArea.xpLost", s.deadliestArea?.xpLost, 7_413_219);
    expectEqual("stats.sessionMapsCompleted", s.sessionMapsCompleted, 2);
    expectTrue("stats.mapsPerHour > 0", s.mapsPerHour > 0);
    expectEqual("stats.mapFastestSecs", s.mapFastestSecs, 49);
    expectEqual("stats.mapSlowestSecs", s.mapSlowestSecs, 60);
    expectEqual("stats.mapAvgTier", s.mapAvgTier, 12.5);
    expectEqual("stats.mapTotalPortals", s.mapTotalPortals, 2);
    expectEqual("stats.mapDeathlessStreak", s.mapDeathlessStreak, 1);
    expectEqual("stats.mapBestDeathlessStreak", s.mapBestDeathlessStreak, 1);
    expectTrue("stats.actSplits includes Act 1 through Maps", s.actSplits.length === 7 && s.actSplits[0].name === "Act 1" && s.actSplits[6].name === "Maps");
    expectEqual("stats.actSplits Maps active", s.actSplits[6].active, true);
    expectEqual("stats.actSplits Maps deaths", s.actSplits[6].deaths, 1);
    expectEqual("stats.actSplits Maps areasVisited", s.actSplits[6].areasVisited, 2);
    expectEqual("stats.actSplits Maps areasTotal", s.actSplits[6].areasTotal, 16);

    const remLog = logWriter();
    remLog.at(base + 151_000, `: 17 monsters remain.`);
    fs.appendFileSync(statsFx.clientTxt, remLog.text());
    const remSnap = JSON.parse((await runCli(cli, ["status", "--out", statsFx.out])).out);
    expectEqual("stats.monstersRemaining set from /remaining", remSnap.run.stats.monstersRemaining, 17);

    const switchLog = logWriter();
    switchLog.at(base + 152_000, `Generating level 1 area "CharacterSelect" with seed 1`);
    switchLog.at(base + 153_000, `Generating level 1 area "G1_1" with seed 2`);
    switchLog.at(base + 154_000, `: SecondHero (Witch) is now level 2`);
    switchLog.at(base + 155_000, `Generating level 2 area "G1_3" with seed 3`);
    switchLog.at(base + 156_000, `: SecondHero (Witch) is now level 3`);
    fs.appendFileSync(statsFx.clientTxt, switchLog.text());
    const switched = JSON.parse((await runCli(cli, ["status", "--out", statsFx.out])).out);
    expectEqual("character switch clears stats.league", switched.run.stats.league, null);
    expectEqual("character switch clears stats.kills", switched.run.stats.kills, null);
    expectEqual("character switch clears stats.playedText", switched.run.stats.playedText, null);
    expectEqual("character switch clears stats.deadliestArea", switched.run.stats.deadliestArea, null);
    expectEqual("character switch resets stats.mapTotalPortals", switched.run.stats.mapTotalPortals, 0);
    expectEqual("character switch clears Maps areasVisited", switched.run.stats.actSplits[6].areasVisited, 0);
  });

  await check("cli: foreign session does not leak stats into pinned character and pre-id foreign death preserves own secsSinceLastDeath and deathless streak", async () => {
    const t0 = Date.now() - 2 * 3600 * 1000;
    const foreignFx = writeFixture(path.join(ctx.root, "cli-foreign-stats"), () => {
      const log = logWriter();
      log.raw(t0, "***** LOG FILE OPENING *****");
      log.at(t0 + 1_000, `Generating level 75 area "MapRustbowl" with seed 11`);
      log.at(t0 + 11_000, `: OwnPin (Ranger) is now level 80`);
      log.at(t0 + 15_000, `: You have killed 500 monsters.`);
      log.at(t0 + 16_000, `: You have played for 1 day, 2 hours.`);
      log.at(t0 + 21_000, `Generating level 76 area "MapBackwash" with seed 12`);
      log.raw(t0 + 31_000, "***** LOG FILE OPENING *****");
      log.at(t0 + 32_000, `Generating level 78 area "MapRustbowl" with seed 13`);
      log.at(t0 + 40_000, `: You have killed 99999 monsters.`);
      log.at(t0 + 41_000, `: You have played for 99 hours.`);
      log.at(t0 + 52_000, `: AltForeign (Witch) is now level 85`);
      log.at(t0 + 92_000, `Generating level 79 area "MapBackwash" with seed 14`);
      log.at(t0 + 122_000, `: You have played for 100 hours.`);
      return log.text();
    });
    const lastForeign = new Date(t0 + 122_000);
    fs.utimesSync(foreignFx.clientTxt, lastForeign, lastForeign);
    expectEqual("foreign stats scan exit code", (await runCli(cli, ["scan", "--game", foreignFx.game, "--docs", foreignFx.docs, "--pob", foreignFx.pob, "--out", foreignFx.out])).code, 0);
    const foreignProgPath = path.join(foreignFx.out, "progress.json");
    const foreignProg = readJson(foreignProgPath);
    foreignProg.pinnedCharacter = "OwnPin";
    foreignProg.pickedCharacters = ["AltForeign"];
    foreignProg.characters = {
      OwnPin: { name: "OwnPin", className: "Ranger", level: 80, lastSeenMs: t0 + 11_000 },
      AltForeign: { name: "AltForeign", className: "Witch", level: 85, lastSeenMs: t0 + 52_000 },
    };
    fs.writeFileSync(foreignProgPath, JSON.stringify(foreignProg, null, 2));
    const foreignSnap = JSON.parse((await runCli(cli, ["status", "--out", foreignFx.out])).out);
    expectEqual("foreign session shows latest owner AltForeign", foreignSnap.activeCharacter, "AltForeign");
    const ownViewIpc = await runCli(cli, ["scan", "--game", foreignFx.game, "--docs", foreignFx.docs, "--pob", foreignFx.pob, "--out", foreignFx.out]);
    expectEqual("foreign rescan exit code", ownViewIpc.code, 0);
    const pick = await runCli(cli, ["ipc", "--out", foreignFx.out], JSON.stringify({ id: 1, cmd: "select_character", args: { name: "OwnPin" } }) + "\n");
    expectEqual("viewing saved character", pick.code, 0);
    const foreignOwnSnap = JSON.parse((await runCli(cli, ["status", "--out", foreignFx.out])).out);
    const fsStats = foreignOwnSnap.run.stats;
    expectEqual("foreign session does not add sessionCount", fsStats.sessionCount, 1);
    expectEqual("foreign session does not overwrite kills", fsStats.kills, 500);
    expectEqual("foreign session does not overwrite playedText", fsStats.playedText, "1 day, 2 hours");
    expectEqual("foreign session does not add mapsCompleted", foreignOwnSnap.run.mapsCompleted, 2);
    expectEqual("foreign session does not leak active map", foreignOwnSnap.run.mapRuns.some((m) => m.active), false);
    expectEqual("foreign session does not add totalActiveSecs", fsStats.totalActiveSecs, 21);
    expectEqual("foreign session does not add Maps act split secs", fsStats.actSplits[6].secs, 20);
    expectEqual("foreign session does not add Maps visited tiers", fsStats.actSplits[6].areasVisited, 2);

    const mapOnlyFx = writeFixture(path.join(ctx.root, "cli-map-only-session"), () => {
      const log = logWriter();
      log.raw(t0, "***** LOG FILE OPENING *****");
      log.at(t0 + 1_000, `Generating level 75 area "MapRustbowl" with seed 31`);
      log.at(t0 + 11_000, `: MapOnlyHero (Ranger) is now level 80`);
      log.raw(t0 + 21_000, "***** LOG FILE OPENING *****");
      log.at(t0 + 22_000, `Generating level 76 area "MapBackwash" with seed 32`);
      return log.text();
    });
    expectEqual("map-only session scan exit code", (await runCli(cli, ["scan", "--game", mapOnlyFx.game, "--docs", mapOnlyFx.docs, "--pob", mapOnlyFx.pob, "--out", mapOnlyFx.out])).code, 0);
    const mapOnlyUnpinned = JSON.parse((await runCli(cli, ["status", "--out", mapOnlyFx.out])).out);
    expectEqual("map-only session increments sessionCount (unpinned)", mapOnlyUnpinned.run.stats.sessionCount, 2);
    const mapOnlyProgPath = path.join(mapOnlyFx.out, "progress.json");
    const mapOnlyProg = readJson(mapOnlyProgPath);
    mapOnlyProg.pinnedCharacter = "MapOnlyHero";
    fs.writeFileSync(mapOnlyProgPath, JSON.stringify(mapOnlyProg, null, 2));
    const mapOnlyPinned = JSON.parse((await runCli(cli, ["status", "--out", mapOnlyFx.out])).out);
    expectEqual("map-only session increments sessionCount (pinned)", mapOnlyPinned.run.stats.sessionCount, 2);

    const preIdFx = writeFixture(path.join(ctx.root, "cli-preid-foreign-death"), () => {
      const log = logWriter();
      log.raw(t0, "***** LOG FILE OPENING *****");
      log.at(t0 + 1_000, `Generating level 75 area "MapRustbowl" with seed 21`);
      log.at(t0 + 11_000, `: RealHero has been slain.`);
      log.at(t0 + 21_000, `Generating level 76 area "MapBackwash" with seed 22`);
      log.at(t0 + 51_000, `: PartyGuest has been slain.`);
      log.at(t0 + 61_000, `Generating level 77 area "MapRustbowl" with seed 23`);
      log.at(t0 + 91_000, `: RealHero (Ranger) is now level 80`);
      return log.text();
    });
    fs.writeFileSync(path.join(preIdFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["RealHero"], pinnedCharacter: "RealHero" }));
    expectEqual("pre-id foreign death scan exit code", (await runCli(cli, ["scan", "--game", preIdFx.game, "--docs", preIdFx.docs, "--pob", preIdFx.pob, "--out", preIdFx.out])).code, 0);
    const preIdSnap = JSON.parse((await runCli(cli, ["status", "--out", preIdFx.out])).out);
    const ps = preIdSnap.run.stats;
    expectTrue(`secsSinceLastDeath tracks RealHero death not PartyGuest (saw ${ps.secsSinceLastDeath})`, ps.secsSinceLastDeath >= 80);
    expectEqual("foreign death removed from Backwash restores deathless streak", ps.mapDeathlessStreak, 1);
    expectEqual("foreign death removed from Backwash restores best deathless streak", ps.mapBestDeathlessStreak, 1);
    expectEqual("pre-id foreign death removed from xpLostPctTotal", preIdSnap.run.xpLostPctTotal, 10);
    expectEqual("pre-id foreign death removed from Backwash map run deaths", preIdSnap.run.mapRuns.find((m) => m.areaId === "MapBackwash")?.deaths, 0);
    expectEqual("pre-id foreign death removed from deadliestArea deaths", ps.deadliestArea?.deaths, 1);
  });

  await check("cli: death XP loss tracks campaign 0%, endgame 10%, session split, projected XP floor, level 100, and unknown-level backfill", async () => {
    const campFx = writeFixture(path.join(ctx.root, "cli-death-xp-camp"), (now) => {
      const log = logWriter();
      const t = now - 2 * 3600 * 1000;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "G1_6", 6);
      log.at(t + 4000, ": CampExile (Witch) is now level 6");
      log.at(t + 5000, ": CampExile has been slain.");
      return log.text();
    });
    expectEqual("camp scan exit code", (await runCli(cli, ["scan", "--game", campFx.game, "--docs", campFx.docs, "--pob", campFx.pob, "--out", campFx.out])).code, 0);
    const campSnap = JSON.parse((await runCli(cli, ["status", "--out", campFx.out])).out);
    expectEqual("campaign death xpLostTotal", campSnap.run.xpLostTotal, 0);
    expectEqual("campaign death xpLostPctTotal", campSnap.run.xpLostPctTotal, 0);
    expectEqual("campaign death xpLostSession", campSnap.run.xpLostSession, 0);
    expectEqual("campaign death xpLostPctSession", campSnap.run.xpLostPctSession, 0);
    expectEqual("campaign deathXpPenaltyPct", campSnap.run.deathXpPenaltyPct, 0);

    const endBase = Date.now() - 3 * 3600 * 1000;
    const endFx = writeFixture(path.join(ctx.root, "cli-death-xp-endgame"), () => {
      const log = logWriter();
      log.raw(endBase, "***** LOG FILE OPENING *****");
      areaLines(log, endBase + 1000, "MapRustbowl", 75);
      log.at(endBase + 4000, ": MapExile (Ranger) is now level 79");
      log.at(endBase + 1804_000, "Renly: Steady pace.");
      log.at(endBase + 3604_000, ": MapExile (Ranger) is now level 80");
      log.at(endBase + 4504_000, "Renly: Steady pace.");
      return log.text();
    });
    fs.writeFileSync(path.join(endFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["MapExile"] }));
    expectEqual("endgame scan exit code", (await runCli(cli, ["scan", "--game", endFx.game, "--docs", endFx.docs, "--pob", endFx.pob, "--out", endFx.out])).code, 0);
    const readEnd = async () => {
      const run = await runCli(cli, ["status", "--out", endFx.out]);
      expectEqual("endgame status exit code", run.code, 0);
      return JSON.parse(run.out);
    };
    const beforeDeath = await readEnd();
    expectEqual("level 80 map deathXpPenaltyPct", beforeDeath.run.deathXpPenaltyPct, 10);
    expectEqual("projected XP before death", beforeDeath.run.projectedXpInLevel, 17_129_116);

    const death1 = logWriter();
    death1.at(endBase + 4504_000, ": MapExile has been slain.");
    fs.appendFileSync(endFx.clientTxt, death1.text());
    const afterDeath1 = await readEnd();
    expectEqual("death 1 xpLostTotal", afterDeath1.run.xpLostTotal, 7_413_219);
    expectEqual("death 1 xpLostPctTotal", afterDeath1.run.xpLostPctTotal, 10);
    expectEqual("death 1 xpLostSession", afterDeath1.run.xpLostSession, 7_413_219);
    expectEqual("death 1 xpLostPctSession", afterDeath1.run.xpLostPctSession, 10);
    expectEqual("death 1 mapRuns[0].xpLost", afterDeath1.run.mapRuns[0].xpLost, 7_413_219);
    expectEqual("death 1 mapRuns[0].xpLostPct", afterDeath1.run.mapRuns[0].xpLostPct, 10);
    const lv80Entry = afterDeath1.run.levelTimes.find((entry) => entry.level === 80);
    expectEqual("death 1 levelTimes[80].xpLost", lv80Entry?.xpLost, 7_413_219);
    expectEqual("death 1 levelTimes[80].xpLostPct", lv80Entry?.xpLostPct, 10);
    expectEqual("projected XP drops by death loss", afterDeath1.run.projectedXpInLevel, 9_715_897);
    expectTrue("ttlSecs increases after death", afterDeath1.run.ttlSecs > beforeDeath.run.ttlSecs);

    const death2 = logWriter();
    death2.raw(endBase + 4505_000, "***** LOG FILE OPENING *****");
    areaLines(death2, endBase + 4505_000, "MapRustbowl", 75);
    death2.at(endBase + 4508_000, ": MapExile has been slain.");
    fs.appendFileSync(endFx.clientTxt, death2.text());
    const afterDeath2 = await readEnd();
    expectEqual("death 2 xpLostTotal", afterDeath2.run.xpLostTotal, 14_826_438);
    expectEqual("death 2 xpLostPctTotal", afterDeath2.run.xpLostPctTotal, 20);
    expectEqual("death 2 xpLostSession", afterDeath2.run.xpLostSession, 7_413_219);
    expectEqual("death 2 xpLostPctSession", afterDeath2.run.xpLostPctSession, 10);
    expectTrue("projected XP drops again on death 2", afterDeath2.run.projectedXpInLevel > 0 && afterDeath2.run.projectedXpInLevel < afterDeath1.run.projectedXpInLevel);

    const death3 = logWriter();
    death3.at(endBase + 4509_000, ": MapExile has been slain.");
    fs.appendFileSync(endFx.clientTxt, death3.text());
    const afterDeath3 = await readEnd();
    expectEqual("projected XP floors at 0", afterDeath3.run.projectedXpInLevel, 0);

    const death100 = logWriter();
    death100.at(endBase + 4510_000, ": MapExile (Ranger) is now level 100");
    death100.at(endBase + 4511_000, ": MapExile has been slain.");
    fs.appendFileSync(endFx.clientTxt, death100.text());
    const after100 = await readEnd();
    expectEqual("level 100 deathXpPenaltyPct is 0", after100.run.deathXpPenaltyPct, 0);
    expectEqual("level 100 death does not add xpLostTotal", after100.run.xpLostTotal, 22_239_657);
    expectEqual("level 100 death does not add xpLostPctTotal", after100.run.xpLostPctTotal, 30);
    expectEqual("level 100 death does not add xpLostSession", after100.run.xpLostSession, 14_826_438);
    expectEqual("level 100 death does not add xpLostPctSession", after100.run.xpLostPctSession, 20);

    const unkBase = Date.now() - 2 * 3600 * 1000;
    const unkFx = writeFixture(path.join(ctx.root, "cli-death-xp-unknown"), () => {
      const log = logWriter();
      log.raw(unkBase, "***** LOG FILE OPENING *****");
      areaLines(log, unkBase + 1000, "MapRustbowl", 75);
      log.at(unkBase + 4000, ": UnknownExile has been slain.");
      return log.text();
    });
    fs.writeFileSync(path.join(unkFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["UnknownExile"] }));
    expectEqual("unknown scan exit code", (await runCli(cli, ["scan", "--game", unkFx.game, "--docs", unkFx.docs, "--pob", unkFx.pob, "--out", unkFx.out])).code, 0);
    const readUnk = async () => {
      const run = await runCli(cli, ["status", "--out", unkFx.out]);
      expectEqual("unknown status exit code", run.code, 0);
      return JSON.parse(run.out);
    };
    const unkSnap = await readUnk();
    expectEqual("unknown level death xpLostPctTotal", unkSnap.run.xpLostPctTotal, 10);
    expectEqual("unknown level death xpLostTotal", unkSnap.run.xpLostTotal, 0);
    expectEqual("unknown level deathXpPenaltyPct", unkSnap.run.deathXpPenaltyPct, 10);

    const unkProgressPath = path.join(unkFx.out, "progress.json");
    const unkProgress = readJson(unkProgressPath);
    unkProgress.manualLevelOverride = 80;
    unkProgress.manualLevelSetMs = unkBase + 5000;
    fs.writeFileSync(unkProgressPath, JSON.stringify(unkProgress, null, 2));
    const manualSnap = await readUnk();
    expectEqual("manual level resolves unknown death xpLostTotal", manualSnap.run.xpLostTotal, 7_413_219);
    expectEqual("manual level keeps xpLostPctTotal", manualSnap.run.xpLostPctTotal, 10);
    expectEqual("manual level populates xpLostLevel", manualSnap.run.xpLostLevel, 7_413_219);
    expectEqual("manual level populates xpLostPctLevel", manualSnap.run.xpLostPctLevel, 10);

    unkProgress.manualLevelOverride = null;
    unkProgress.manualLevelSetMs = null;
    fs.writeFileSync(unkProgressPath, JSON.stringify(unkProgress, null, 2));
    const whoisLine = logWriter();
    whoisLine.at(unkBase + 6000, ": UnknownExile is a level 80 Ranger in the Standard league and is currently playing in Rustbowl.");
    fs.appendFileSync(unkFx.clientTxt, whoisLine.text());
    const backfilled = await readUnk();
    expectEqual("/whois backfills xpLostTotal", backfilled.run.xpLostTotal, 7_413_219);
    expectEqual("/whois backfills mapRuns[0].xpLost", backfilled.run.mapRuns[0].xpLost, 7_413_219);
    expectEqual("/whois keeps xpLostPctTotal", backfilled.run.xpLostPctTotal, 10);
    expectEqual("/whois keeps levelTimes empty", backfilled.run.levelTimes, []);
    expectEqual("/whois populates xpLostLevel", backfilled.run.xpLostLevel, 7_413_219);
    expectEqual("/whois populates xpLostPctLevel", backfilled.run.xpLostPctLevel, 10);

    const pinWhoisFx = writeFixture(path.join(ctx.root, "cli-death-xp-pin-whois"), () => {
      const log = logWriter();
      log.raw(unkBase, "***** LOG FILE OPENING *****");
      areaLines(log, unkBase + 1000, "MapRustbowl", 75);
      log.at(unkBase + 2000, ": PinWhoisExile has been slain.");
      log.at(unkBase + 3000, ": ForeignExile (Witch) is now level 85");
      log.at(unkBase + 4000, ": PinWhoisExile is a level 80 Ranger in the Standard league and is currently playing in Rustbowl.");
      return log.text();
    });
    expectEqual("pin-whois scan exit code", (await runCli(cli, ["scan", "--game", pinWhoisFx.game, "--docs", pinWhoisFx.docs, "--pob", pinWhoisFx.pob, "--out", pinWhoisFx.out])).code, 0);
    const pinWhoisProg = readJson(path.join(pinWhoisFx.out, "progress.json"));
    pinWhoisProg.pinnedCharacter = "PinWhoisExile";
    pinWhoisProg.pickedCharacters = ["PinWhoisExile"];
    fs.writeFileSync(path.join(pinWhoisFx.out, "progress.json"), JSON.stringify(pinWhoisProg, null, 2));
    const pinWhoisSnap = JSON.parse((await runCli(cli, ["status", "--out", pinWhoisFx.out])).out);
    expectEqual("pinned pre-id death survives foreign level-up (/whois) xpLostTotal", pinWhoisSnap.run.xpLostTotal, 7_413_219);
    expectEqual("pinned pre-id death survives foreign level-up (/whois) xpLostPctTotal", pinWhoisSnap.run.xpLostPctTotal, 10);
    expectEqual("pinned pre-id death survives foreign level-up (/whois) xpLostLevel", pinWhoisSnap.run.xpLostLevel, 7_413_219);
    expectEqual("pinned pre-id death survives foreign level-up (/whois) xpLostPctLevel", pinWhoisSnap.run.xpLostPctLevel, 10);
    expectEqual("pinned pre-id death survives foreign level-up (/whois) keeps levelTimes empty", pinWhoisSnap.run.levelTimes, []);
    expectEqual("pinned known character keeps its own map when a stranger levels up in the same session", pinWhoisSnap.run.mapRuns.length, 1);

    const pinLvlFx = writeFixture(path.join(ctx.root, "cli-death-xp-pin-lvl"), () => {
      const log = logWriter();
      log.raw(unkBase, "***** LOG FILE OPENING *****");
      areaLines(log, unkBase + 1000, "MapRustbowl", 75);
      log.at(unkBase + 2000, ": PinLvlExile has been slain.");
      log.at(unkBase + 3000, ": ForeignExile (Witch) is now level 85");
      log.at(unkBase + 4000, ": PinLvlExile (Ranger) is now level 81");
      return log.text();
    });
    expectEqual("pin-lvl scan exit code", (await runCli(cli, ["scan", "--game", pinLvlFx.game, "--docs", pinLvlFx.docs, "--pob", pinLvlFx.pob, "--out", pinLvlFx.out])).code, 0);
    const pinLvlProg = readJson(path.join(pinLvlFx.out, "progress.json"));
    pinLvlProg.pinnedCharacter = "PinLvlExile";
    pinLvlProg.pickedCharacters = ["PinLvlExile"];
    fs.writeFileSync(path.join(pinLvlFx.out, "progress.json"), JSON.stringify(pinLvlProg, null, 2));
    const pinLvlSnap = JSON.parse((await runCli(cli, ["status", "--out", pinLvlFx.out])).out);
    expectEqual("pinned pre-id death survives foreign level-up (level_up) xpLostTotal", pinLvlSnap.run.xpLostTotal, 7_413_219);
    expectEqual("pinned pre-id death survives foreign level-up (level_up) xpLostPctTotal", pinLvlSnap.run.xpLostPctTotal, 10);
    expectEqual("pinned pre-id death survives foreign level-up (level_up) clears new epoch xpLostLevel", pinLvlSnap.run.xpLostLevel, 0);
    expectEqual("pinned known character keeps its own map when a stranger levels up in the same session (level_up)", pinLvlSnap.run.mapRuns.length, 1);

    const partyPreWhoisFx = writeFixture(path.join(ctx.root, "cli-death-xp-party-whois"), () => {
      const log = logWriter();
      log.raw(unkBase, "***** LOG FILE OPENING *****");
      areaLines(log, unkBase + 1000, "MapRustbowl", 75);
      log.at(unkBase + 3000, ": PartyMember has been slain.");
      log.at(unkBase + 4000, ": OwnWhoisExile is a level 80 Ranger in the Standard league and is currently playing in Rustbowl.");
      return log.text();
    });
    fs.writeFileSync(path.join(partyPreWhoisFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["OwnWhoisExile"], pinnedCharacter: "OwnWhoisExile" }));
    expectEqual("party-whois scan exit code", (await runCli(cli, ["scan", "--game", partyPreWhoisFx.game, "--docs", partyPreWhoisFx.docs, "--pob", partyPreWhoisFx.pob, "--out", partyPreWhoisFx.out])).code, 0);
    const partyWhoisSnap = JSON.parse((await runCli(cli, ["status", "--out", partyPreWhoisFx.out])).out);
    expectEqual("pre-id party death dropped after /whois xpLostTotal", partyWhoisSnap.run.xpLostTotal, 0);
    expectEqual("pre-id party death dropped after /whois xpLostPctTotal", partyWhoisSnap.run.xpLostPctTotal, 0);
    expectEqual("pre-id party death dropped after /whois map deaths", partyWhoisSnap.run.mapRuns[0].deaths, 0);

    const partyPreLvlFx = writeFixture(path.join(ctx.root, "cli-death-xp-party-lvl"), () => {
      const log = logWriter();
      log.raw(unkBase, "***** LOG FILE OPENING *****");
      areaLines(log, unkBase + 1000, "MapRustbowl", 75);
      log.at(unkBase + 3000, ": PartyMember has been slain.");
      log.at(unkBase + 4000, ": OwnLvlExile (Ranger) is now level 80");
      return log.text();
    });
    fs.writeFileSync(path.join(partyPreLvlFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["OwnLvlExile"], pinnedCharacter: "OwnLvlExile" }));
    expectEqual("party-lvl scan exit code", (await runCli(cli, ["scan", "--game", partyPreLvlFx.game, "--docs", partyPreLvlFx.docs, "--pob", partyPreLvlFx.pob, "--out", partyPreLvlFx.out])).code, 0);
    const partyLvlSnap = JSON.parse((await runCli(cli, ["status", "--out", partyPreLvlFx.out])).out);
    expectEqual("pre-id party death dropped after level_up xpLostTotal", partyLvlSnap.run.xpLostTotal, 0);
    expectEqual("pre-id party death dropped after level_up xpLostPctTotal", partyLvlSnap.run.xpLostPctTotal, 0);
    expectEqual("pre-id party death dropped after level_up map deaths", partyLvlSnap.run.mapRuns[0].deaths, 0);

    const overBase = Date.now() - 5 * 3600 * 1000;
    const overFx = writeFixture(path.join(ctx.root, "cli-death-xp-overfill"), () => {
      const log = logWriter();
      log.raw(overBase, "***** LOG FILE OPENING *****");
      areaLines(log, overBase + 1000, "MapRustbowl", 75);
      log.at(overBase + 4000, ": OverExile (Ranger) is now level 79");
      for (let i = 1; i <= 5; i++) {
        if (i === 2) log.at(overBase + i * 1800_000 + 4000, ": OverExile (Ranger) is now level 80");
        else log.at(overBase + i * 1800_000 + 4000, "Renly: Steady pace.");
      }
      log.at(overBase + 10_804_000, "Renly: Plenty of time.");
      return log.text();
    });
    const overLastLine = new Date(overBase + 10_804_000);
    fs.utimesSync(overFx.clientTxt, overLastLine, overLastLine);
    expectEqual("overfill scan exit code", (await runCli(cli, ["scan", "--game", overFx.game, "--docs", overFx.docs, "--pob", overFx.pob, "--out", overFx.out])).code, 0);
    const readOver = async () => {
      const run = await runCli(cli, ["status", "--out", overFx.out]);
      expectEqual("overfill status exit code", run.code, 0);
      return JSON.parse(run.out);
    };
    const overBefore = await readOver();
    expectEqual("overfilled projection clamps to xpNeededInLevel", overBefore.run.projectedXpInLevel, overBefore.run.xpNeededInLevel);
    const overDeath = logWriter();
    overDeath.at(overBase + 10_804_000, ": OverExile has been slain.");
    fs.appendFileSync(overFx.clientTxt, overDeath.text());
    fs.utimesSync(overFx.clientTxt, overLastLine, overLastLine);
    const overAfter = await readOver();
    expectEqual("overfilled projection drops to 90% after one death", overAfter.run.projectedXpInLevel, overBefore.run.xpNeededInLevel - 7_413_219);

    const jumpBase = Date.now() - 3 * 3600 * 1000;
    const jumpFx = writeFixture(path.join(ctx.root, "cli-death-xp-whois-jump"), () => {
      const log = logWriter();
      log.raw(jumpBase, "***** LOG FILE OPENING *****");
      areaLines(log, jumpBase + 1000, "MapRustbowl", 75);
      log.at(jumpBase + 4000, ": JumpExile (Ranger) is now level 79");
      log.at(jumpBase + 3604_000, ": JumpExile (Ranger) is now level 80");
      log.at(jumpBase + 3610_000, ": JumpExile has been slain.");
      log.at(jumpBase + 3620_000, ": JumpExile is a level 82 Ranger in the Standard league and is currently playing in Rustbowl.");
      log.at(jumpBase + 3630_000, ": JumpExile (Ranger) is now level 83");
      return log.text();
    });
    expectEqual("whois-jump scan exit code", (await runCli(cli, ["scan", "--game", jumpFx.game, "--docs", jumpFx.docs, "--pob", jumpFx.pob, "--out", jumpFx.out])).code, 0);
    const jumpSnap = JSON.parse((await runCli(cli, ["status", "--out", jumpFx.out])).out);
    expectEqual("whois-jump keeps level 80 death loss", jumpSnap.run.xpLostTotal, 7_413_219);
    expectEqual("whois-jump advances epoch so level 82/83 have 0 deaths", jumpSnap.run.levelTimes.filter((e) => e.level >= 82).every((e) => e.deaths === 0 && e.xpLost === 0), true);
  });

  await check("cli: waiting mode hides PoB2 bonuses, unconfirmed/foreign Atlas points do not pollute pinned counts, and cached friend unique artKey normalizes", async () => {
    const base = Date.now() - 10 * MINUTE;
    const waitFx = writeFixture(path.join(ctx.root, "cli-waiting-bonuses-friend-art"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "G1_town", 2);
      log.at(base + 2000, ": BonusExile (Ranger) is now level 3");
      areaLines(log, base + 4000, "CharacterSelect", 1);
      return log.text();
    });
    expectEqual("waiting-mode scan exit code", (await runCli(cli, ["scan", "--game", waitFx.game, "--docs", waitFx.docs, "--pob", waitFx.pob, "--out", waitFx.out])).code, 0);
    const waitProg = readJson(path.join(waitFx.out, "progress.json"));
    waitProg.linkedCharacters = {
      BonusExile: {
        url: "https://example.invalid/pob/bonus",
        league: "Standard",
        account: "acct",
        characterName: "BonusExile",
        className: "Ranger",
        ascendancy: "",
        level: 3,
        fetchedTsMs: base + 3000,
        passiveGraphIds: [34570],
        equippedItems: [],
        equippedSkills: [],
      },
    };
    waitProg.friends = [
      {
        id: "friend-unique-legacy",
        name: "LegacyFriend",
        aliases: [],
        note: null,
        guildTag: null,
        webSlug: null,
        sourceUrl: null,
        webStats: null,
        linkedCharacter: {
          url: "https://example.invalid/pob/friend",
          league: "Standard",
          account: "friend-acct",
          characterName: "LegacyFriend",
          className: "Witch",
          ascendancy: "",
          level: 50,
          fetchedTsMs: base + 3000,
          passiveGraphIds: [],
          equippedItems: [
            {
              slot: "Boots",
              name: "Duskblight",
              base: "Rawhide Boots",
              itemClass: "Boots",
              rarity: "Unique",
              itemLevel: 50,
              mods: [],
              gradePct: null,
              verdict: null,
              artKey: "item-rawhide-boots.png",
            },
          ],
          equippedSkills: [],
        },
        pobSummary: null,
        gearFromWeb: false,
        addedTsMs: base + 1000,
        lastSyncedMs: base + 3000,
      },
    ];
    fs.writeFileSync(path.join(waitFx.out, "progress.json"), JSON.stringify(waitProg, null, 2));
    const waitSnap = JSON.parse((await runCli(cli, ["status", "--out", waitFx.out])).out);
    expectEqual("CharacterSelect assumes last played character", waitSnap.run.characterConfidence, "assumed");
    expectEqual("CharacterSelect keeps BonusExile loaded as assumed", waitSnap.activeCharacter, "BonusExile");
    const waitG12 = (waitSnap.run?.campaignBonuses ?? []).find((b) => b.stopId === "G1_2");
    expectTrue("assumed mode loads BonusExile PoB2 G1_2 bonus", waitG12?.status === "earned" && waitG12?.autoDetected === true);
    const friendBoots = waitSnap.progress?.friends?.[0]?.linkedCharacter?.equippedItems?.[0];
    expectEqual("cached friend legacy unique normalizes artKey with baseArtKey fallback", [friendBoots?.artKey, friendBoots?.baseArtKey], ["item-duskblight.png", "item-rawhide-boots.png"]);

    const atlasGuardFx = writeFixture(path.join(ctx.root, "cli-atlas-foreign-guard"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": OwnAtlas (Ranger) is now level 80");
      log.at(base + 2300, ": LookupOffline is a level 90 Witch in the Standard league who is not currently online.");
      log.at(base + 2600, ": PartyAtlas is a level 82 Monk in the Standard league and is currently playing in Rustbowl.");
      log.at(base + 3000, ": You have received 2 Breach Atlas Skill Points.");
      log.raw(base + 10_000, "***** LOG FILE OPENING *****");
      areaLines(log, base + 11_000, "MapRustbowl", 75);
      log.at(base + 12_000, ": You have received 2 Atlas Skill Points.");
      log.raw(base + 20_000, "***** LOG FILE OPENING *****");
      areaLines(log, base + 21_000, "MapBackwash", 75);
      log.at(base + 22_000, ": You have received 3 Boss Atlas Skill Points.");
      log.at(base + 23_000, ": OtherAtlas is a level 85 Monk in the Standard league and is currently playing in Backwash.");
      log.raw(base + 30_000, "***** LOG FILE OPENING *****");
      areaLines(log, base + 31_000, "MapRustbowl", 75);
      log.at(base + 32_000, ": OwnAtlas (Ranger) is now level 81");
      return log.text();
    });
    expectEqual("atlas-guard scan exit code", (await runCli(cli, ["scan", "--game", atlasGuardFx.game, "--docs", atlasGuardFx.docs, "--pob", atlasGuardFx.pob, "--out", atlasGuardFx.out])).code, 0);
    const atlasGuardProg = readJson(path.join(atlasGuardFx.out, "progress.json"));
    atlasGuardProg.pinnedCharacter = "OwnAtlas";
    atlasGuardProg.pickedCharacters = ["OwnAtlas"];
    atlasGuardProg.characters = {
      OwnAtlas: { name: "OwnAtlas", className: "Ranger", level: 81, lastSeenMs: base + 32_000 },
    };
    fs.writeFileSync(path.join(atlasGuardFx.out, "progress.json"), JSON.stringify(atlasGuardProg, null, 2));
    const atlasGuardSnap = JSON.parse((await runCli(cli, ["status", "--out", atlasGuardFx.out])).out);
    expectEqual("atlas counts use all sessions of the league, whoever owns them", atlasGuardSnap.run?.autoAtlasCounts, { Boss: 3, Breach: 2, Generic: 2 });
    expectEqual("matching-area lookup of a stranger leaves the assumed visit intact", atlasGuardSnap.run?.visitedAreas.includes("MapBackwash"), true);
  });

  await check("cli: a base-class character who moved past the Trial of the Sekhemas is reminded until a trial or an ascended class line", async () => {
    const trialFx = writeFixture(path.join(ctx.root, "cli-trial"), (now) => {
      const log = logWriter();
      const t = now - 3 * MINUTE;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "G2_town", 22);
      log.at(t + 5000, ": TrialExile (Ranger) is now level 23");
      return log.text();
    });
    fs.writeFileSync(path.join(trialFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["TrialExile"], pinnedCharacter: "TrialExile" }));
    expectEqual("trial scan exit code", (await runCli(cli, ["scan", "--game", trialFx.game, "--docs", trialFx.docs, "--pob", trialFx.pob, "--out", trialFx.out])).code, 0);
    const trials = async () => {
      const run = await runCli(cli, ["status", "--out", trialFx.out]);
      expectEqual("trial status exit code", run.code, 0);
      return JSON.parse(run.out).run.ascensionTrials.map((trial) => trial.stopId);
    };
    expectEqual("a level 23 Ranger who has not reached the trial yet is not reminded", await trials(), []);
    const at = Date.now() - 60_000;
    const past = logWriter();
    areaLines(past, at - 10_000, "G2_4_3", 23);
    fs.appendFileSync(trialFx.clientTxt, past.text());
    expectEqual("reaching Buried Shrines past the trial as a Ranger reminds about the Sekhemas", await trials(), ["G2_13"]);
    const entered = logWriter();
    areaLines(entered, at, "G2_13", 22);
    areaLines(entered, at + 10_000, "G2_town", 22);
    fs.appendFileSync(trialFx.clientTxt, entered.text());
    expectEqual("entering the trial holds the reminder until the next class line", await trials(), []);
    const failed = logWriter();
    failed.at(at + 20_000, ": TrialExile (Ranger) is now level 24");
    fs.appendFileSync(trialFx.clientTxt, failed.text());
    expectEqual("a later level-up still as Ranger brings the reminder back", await trials(), ["G2_13"]);
    const ascended = logWriter();
    ascended.at(at + 30_000, ": TrialExile (Deadeye) is now level 25");
    fs.appendFileSync(trialFx.clientTxt, ascended.text());
    expectEqual("an ascended class line clears the reminder", await trials(), []);

    const townFx = writeFixture(path.join(ctx.root, "cli-trial-town"), (now) => {
      const log = logWriter();
      const t = now - 3 * MINUTE;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "G3_town", 44);
      log.at(t + 5000, ": TownExile (Ranger) is now level 40");
      return log.text();
    });
    fs.writeFileSync(path.join(townFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["TownExile"], pinnedCharacter: "TownExile" }));
    expectEqual("town trial scan exit code", (await runCli(cli, ["scan", "--game", townFx.game, "--docs", townFx.docs, "--pob", townFx.pob, "--out", townFx.out])).code, 0);
    const town = await runCli(cli, ["status", "--out", townFx.out]);
    expectEqual("a Ranger whose log starts in the Act 3 town is reminded about the Act 2 trial only", JSON.parse(town.out).run.ascensionTrials.map((trial) => trial.stopId), ["G2_13"]);
  });

  await check("cli: a pinned character's visited zones leave out zones another character played on the same install", async () => {
    const pinFx = writeFixture(path.join(ctx.root, "cli-pin-visits"), (now) => {
      const log = logWriter();
      let t = now - 30 * MINUTE;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "G2_town", 22);
      log.at(t + 5000, ": PinExile (Ranger) is now level 25");
      areaLines(log, t + 10_000, "G2_4_3", 23);
      t += 5 * MINUTE;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "CharacterSelect", 1);
      areaLines(log, t + 5000, "G3_1", 33);
      log.at(t + 10_000, ": OtherExile (Witch) is now level 34");
      areaLines(log, t + 15_000, "G3_3", 34);
      t += 5 * MINUTE;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "CharacterSelect", 1);
      areaLines(log, t + 5000, "G2_8", 28);
      log.at(t + 10_000, ": PartyMate (Monk) is now level 30");
      areaLines(log, t + 15_000, "G2_9_1", 29);
      log.at(t + 20_000, ": PinExile (Ranger) is now level 26");
      return log.text();
    });
    expectEqual("pin scan exit code", (await runCli(cli, ["scan", "--game", pinFx.game, "--docs", pinFx.docs, "--pob", pinFx.pob, "--out", pinFx.out])).code, 0);
    const progressPath = path.join(pinFx.out, "progress.json");
    const saved = readJson(progressPath);
    saved.pinnedCharacter = "PinExile";
    saved.pickedCharacters = ["PinExile"];
    saved.characters = {
      PinExile: { name: "PinExile", className: "Ranger", level: 26, lastSeenMs: Date.now() },
      OtherExile: { name: "OtherExile", tickedStepIds: ["skill-1"], className: "Witch", level: 34, lastSeenMs: Date.now() - 5 * MINUTE },
    };
    fs.writeFileSync(progressPath, JSON.stringify(saved, null, 2));
    const run = await runCli(cli, ["status", "--out", pinFx.out]);
    expectEqual("pin status exit code", run.code, 0);
    const snap = JSON.parse(run.out);
    expectEqual("the pinned character is active", snap.run.characterName, "PinExile");
    expectEqual("visited zones are the pinned character's own, including those before a party member levelled", snap.run.visitedAreas, ["G2_4_3", "G2_8", "G2_9_1"]);
  });

  await check("cli: party members' joins, leaves, level-ups and deaths are captured for the session without the player's own character", async () => {
    const partyFx = writeFixture(path.join(ctx.root, "cli-party"), (now) => {
      const log = logWriter();
      const t = now - 10 * MINUTE;
      log.raw(t, "***** LOG FILE OPENING *****");
      areaLines(log, t + 1000, "G2_town", 22);
      log.at(t + 5000, ": OwnParty (Monk) is now level 20");
      log.at(t + 6000, ": BuddyExile has joined the area.");
      log.at(t + 7000, ": BuddyExile (Ranger) is now level 21");
      log.at(t + 8000, ": BuddyExile has been slain.");
      log.at(t + 9000, ": StrangerExile has joined the area.");
      log.at(t + 10_000, ": StrangerExile has left the area.");
      areaLines(log, t + 20_000, "G2_1", 16);
      log.at(t + 30_000, ": BuddyExile has joined the area.");
      log.at(t + 40_000, ": OwnParty has been slain.");
      return log.text();
    });
    fs.writeFileSync(path.join(partyFx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["OwnParty"] }));
    expectEqual("party scan exit code", (await runCli(cli, ["scan", "--game", partyFx.game, "--docs", partyFx.docs, "--pob", partyFx.pob, "--out", partyFx.out])).code, 0);
    const run = await runCli(cli, ["status", "--out", partyFx.out]);
    expectEqual("party status exit code", run.code, 0);
    const snap = JSON.parse(run.out);
    expectEqual("the player's own character stays active", snap.run.characterName, "OwnParty");
    expectEqual(
      "party members in first-seen order with class, level, deaths and presence in the current area",
      snap.run.party.map(({ name, class: cls, level, deaths, inArea }) => ({ name, cls, level, deaths, inArea })),
      [
        { name: "BuddyExile", cls: "Ranger", level: 21, deaths: 1, inArea: true },
        { name: "StrangerExile", cls: null, level: null, deaths: 0, inArea: false },
      ],
    );
    const presence = snap.vetting.signals.find((signal) => signal.key === "player_presence");
    expectEqual("the vetting report counts joins and leaves without naming anyone", [presence.count, presence.sample], [4, "joined"]);
  });

  await check("cli: `wayofexile import-build` imports PoB2 share codes, Maxroll planner JSON, multi-variant ZIPs, GGG Build Planner files with attribute picks, extracts vendor regexes and filters, and rejects bad inputs", async () => {
    const importOut = path.join(ctx.root, "cli-import");
    fs.mkdirSync(importOut, { recursive: true });
    const pobWithNotes = pobXmlWithAscendancy("Blood Mage").replace(
      "</PathOfBuilding2>",
      "  <Notes>\nVendor Regex:\n^xFF8800Use \"movement speed|fire skills|grenade|maximum life\" at vendors!\nLoot filter: https://www.filterblade.xyz/?game=Poe2&amp;demo=notes\n</Notes>\n</PathOfBuilding2>",
    );
    const code = pobShareCode(pobWithNotes);
    const pobRun = await runCli(cli, ["import-build", "--out", importOut], code);
    expectEqual(`import PoB2 exit code (stderr ${pobRun.err.trim()})`, pobRun.code, 0);
    const pobRes = JSON.parse(pobRun.out);
    expectEqual("imported PoB2 format", pobRes.build.format, "pob2");
    expectEqual("imported PoB2 flag", pobRes.build.imported, true);
    expectEqual("imported PoB2 name", pobRes.build.name, "Blood Mage - Ice Nova");
    expectEqual("imported PoB2 selected", pobRes.selectedBuildId, pobRes.build.id);

    const pobSnap = JSON.parse((await runCli(cli, ["status", "--out", importOut])).out);
    expectEqual("extracted PoB2 vendor regex", pobSnap.activeBuild.vendorRegexes[0]?.pattern, "\"movement speed|fire skills|grenade|maximum life\"");
    expectEqual("extracted PoB2 vendor source", pobSnap.activeBuild.vendorRegexes[0]?.source, "notes");
    expectEqual("extracted PoB2 loot filter", pobSnap.activeBuild.lootFilters[0]?.url, "https://www.filterblade.xyz/?game=Poe2&demo=notes");
    expectEqual("PoB2 AttributeOverride picks", pobSnap.activeBuild.passiveAttributes, { 23570: "dexterity" });

    const pobSecond = pobXmlWithAscendancy("Blood Mage").replace(
      "</PathOfBuilding2>",
      "  <Notes>Second distinct variant</Notes>\n</PathOfBuilding2>",
    );
    const pobSecondRun = await runCli(cli, ["import-build", "--out", importOut], pobShareCode(pobSecond));
    expectEqual(`import duplicate-name PoB2 exit code (stderr ${pobSecondRun.err.trim()})`, pobSecondRun.code, 0);
    const pobSecondRes = JSON.parse(pobSecondRun.out);
    expectTrue("distinct PoB2 codes get distinct build IDs", pobSecondRes.build.id !== pobRes.build.id);
    const afterDupSnap = JSON.parse((await runCli(cli, ["status", "--out", importOut])).out);
    expectEqual("duplicate-name PoB2 imports coexist", afterDupSnap.builds.filter((b) => b.name === "Blood Mage - Ice Nova").length, 2);

    const maxrollRaw = JSON.stringify(maxrollPlannerEnvelope());
    const maxRun = await runCli(cli, ["import-build", "--out", importOut, "--profile", "Early Mapping"], maxrollRaw);
    expectEqual(`import Maxroll exit code (stderr ${maxRun.err.trim()})`, maxRun.code, 0);
    const maxRes = JSON.parse(maxRun.out);
    expectEqual("imported Maxroll format", maxRes.build.format, "maxroll");
    expectEqual("imported Maxroll ascendancy", maxRes.build.ascendancy, "Disciple of Varashta");
    expectEqual("imported Maxroll name", maxRes.build.name, "Demo Varashta Guide (Early Mapping)");
    expectTrue("imported Maxroll has skills, items, passives", maxRes.build.skillCount >= 1 && maxRes.build.itemCount >= 1 && maxRes.build.passiveCount >= 3);
    const maxSnap = JSON.parse((await runCli(cli, ["status", "--out", importOut])).out);
    expectEqual("Maxroll fallback suggested vendor regex", maxSnap.activeBuild.vendorRegexes[0]?.source, "suggested");
    expectEqual("suggested vendor regex has a bases group and a mods group", maxSnap.activeBuild.vendorRegexes[0]?.pattern, "\"ss: Sceptres\" \"movement speed|minion|spirit\"");

    const zipPath = path.join(ctx.root, "demo-bundle.zip");
    fs.writeFileSync(zipPath, makeZip([
      { name: "lvl 1-14 - Flameblast.build", data: buildPlannerJson("lvl 1-14 - Flameblast"), compress: false },
      { name: "lvl 15-32 - Flameblast.build", data: buildPlannerJson("lvl 15-32 - Flameblast"), compress: true },
      { name: "__MACOSX/._junk.build", data: Buffer.from([0xff, 0xfe, 0x00, 0x01]), compress: false },
    ]));
    const zipRun = await runCli(cli, ["import-build", "--out", importOut, "--file", zipPath]);
    expectEqual(`import ZIP exit code (stderr ${zipRun.err.trim()})`, zipRun.code, 0);
    const zipRes = JSON.parse(zipRun.out);
    expectEqual("imported ZIP variant count", zipRes.builds.length, 2);
    expectEqual("imported ZIP first variant selected", zipRes.build.name, "lvl 1-14 - Flameblast");

    const gggBuildPath = path.join(ctx.root, "Titan Attributes.build");
    fs.writeFileSync(gggBuildPath, JSON.stringify({
      name: "Titan Attributes",
      ascendancy: "Warrior1",
      passives: [
        "melee17",
        { id: "strength17", additional_text: "<m>{<red>{Strength +5 is recommended}}" },
        { id: "strength19", additional_text: "<m>{<blue>{Intelligence +5 is recommended}}" },
        { id: "melee18", level_interval: 12 },
      ],
      skills: [{ id: "Metadata/Items/Gems/SkillGemEarthquake", level_interval: 4, support_skills: ["Metadata/Items/Gems/SupportGemFastForward"] }],
    }));
    const gggRun = await runCli(cli, ["import-build", "--out", importOut, "--file", gggBuildPath]);
    expectEqual(`import GGG-shaped .build exit code (stderr ${gggRun.err.trim()})`, gggRun.code, 0);
    const gggRes = JSON.parse(gggRun.out);
    expectEqual("plain-string and object passives both count", gggRes.build.passiveCount, 4);
    expectEqual("a skill with a single-number level_interval and string supports loads", gggRes.build.skillCount, 1);
    const gggSnap = JSON.parse((await runCli(cli, ["status", "--out", importOut])).out);
    expectEqual("Build Planner additional_text attribute picks", gggSnap.activeBuild.passiveAttributes, { 38323: "strength", 27373: "intelligence" });

    const mobalytics = await runCli(cli, ["import-build", "--out", importOut], "https://mobalytics.gg/poe-2/builds/fubgun-flameblast-oil-grenade");
    expectEqual("mobalytics URL exits 1", mobalytics.code, 1);
    expectTrue("mobalytics error explains export codes", mobalytics.err.includes("export codes"));

    const invalid = await runCli(cli, ["import-build", "--out", importOut], "not-a-valid-code");
    expectEqual("invalid code exits 1", invalid.code, 1);
  });

  await check("cli: the browser dev host serves the whole UI against `wayofexile ipc`, follows Client.txt live, and knows every app command", async () => {
    const timing = await devhostSmoke({ cli });
    process.stdout.write(`     dev host ready in ${timing.readyMs} ms, live level-up seen at ${timing.totalMs} ms\n`);
  });
}

async function filterChecks(ctx, fx) {
  const cli = ctx.cli;
  await check("cli: filter inspects local + OnlineFilters and writes level-synced override without editing user filters", async () => {
    const filterDocs = path.join(ctx.root, "filter-docs");
    const onlineDir = path.join(filterDocs, "OnlineFilters");
    fs.mkdirSync(onlineDir, { recursive: true });
    const onlineText = [
      "#Online Item Filter",
      "#name:Demo_Strict_0.5",
      "#filterVersion:0.10.4",
      "# TYPE: 3-STRICT",
      "# AUTHOR: NeverSink",
      "Hide",
      '    BaseType "Rattling Sceptre"',
      "Show",
      '    Class "Currency"',
      "    PlayAlertSound 1 200",
    ].join("\n");
    fs.writeFileSync(path.join(onlineDir, "rkyDEMO1"), onlineText);
    fs.writeFileSync(path.join(filterDocs, "poe2_production_Config.ini"), "[UI]\nitem_filter=rkyDEMO1\n");
    const filterOut = path.join(ctx.root, "cli-filter");
    const scanF = await runCli(cli, ["scan", "--game", fx.game, "--docs", filterDocs, "--pob", fx.pob, "--out", filterOut]);
    expectEqual("filter scan exit code", scanF.code, 0);
    const inspect = await runCli(cli, ["filter", "--out", filterOut]);
    expectEqual(`filter inspect exit code (${inspect.err.trim()})`, inspect.code, 0);
    const report = JSON.parse(inspect.out);
    expectEqual("active online filter detected", report.activeFilter?.displayName, "Demo_Strict_0.5");
    expectEqual("active filter marked online", report.activeFilter?.isOnline, true);
    expectEqual("strictness parsed as strict", report.activeFilter?.strictness, "strict");
    expectEqual("too-strict detected at Lv 12", report.strictnessFit, "too-strict");
    expectTrue("Rattling Sceptre flagged hidden", report.baseChecks.some((b) => b.base === "Rattling Sceptre" && b.outcome === "hidden"));
    const wrote = await runCli(cli, ["filter", "--out", filterOut, "--write", "--include-base"]);
    expectEqual(`filter write exit code (${wrote.err.trim()})`, wrote.code, 0);
    const writeRes = JSON.parse(wrote.out);
    expectTrue("written file exists", fs.existsSync(writeRes.writtenPath));
    const writtenText = fs.readFileSync(writeRes.writtenPath, "utf8");
    expectTrue("written filter highlights hidden build base", writtenText.includes("Rattling Sceptre"));
    expectTrue("written filter includes base filter below override", writtenText.includes("Base filter: Demo_Strict_0.5"));
    expectEqual("original OnlineFilters file untouched", fs.readFileSync(path.join(onlineDir, "rkyDEMO1"), "utf8"), onlineText);
  });
}

function pobXmlWithAscendancy(ascendancy) {
  return pobXml().replace('ascendClassName="None"', `ascendClassName="${ascendancy}"`);
}

function pobShareCode(xml) {
  return zlib.deflateSync(Buffer.from(xml, "utf8")).toString("base64url");
}

function bloodMageCode(level) {
  return pobShareCode(pobXmlWithAscendancy("Blood Mage").replace('<Build level="40"', `<Build level="${level}"`));
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? zlib.deflateRawSync(raw) : raw;
    const crc = zlib.crc32 ? zlib.crc32(raw) >>> 0 : 0;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function maxrollPlannerData() {
  return {
    profiles: [
      {
        name: "Campaign",
        ascendancy: "Sorceress3",
        skills: {
          steps: [
            {
              name: "Act 1 Step 1",
              skills: [
                {
                  gems: [
                    { id: "Metadata/Items/Gems/SkillGemIceNova", level: 1 },
                    { id: "Metadata/Items/Gems/SupportGemChanceToFreeze", level: 1 },
                  ],
                },
              ],
            },
            {
              name: "Act 2 & Djinns",
              skills: [
                {
                  gems: [{ id: "Metadata/Items/Gems/SkillGemMoltenCrash", level: 16 }],
                },
              ],
            },
          ],
        },
        equipment: {
          variants: [
            {
              name: "Campaign",
              items: { Weapon: 101, Helm: 102 },
            },
          ],
        },
        passives: {
          variants: [{ name: "Campaign", history: [32151, 25482, 58397, 5332] }],
        },
      },
      {
        name: "Early Mapping",
        ascendancy: "Sorceress3",
        skills: {
          steps: [
            {
              name: "Early Mapping",
              skills: [{ gems: [{ id: "Metadata/Items/Gems/SkillGemIceNova", level: 20 }] }],
            },
          ],
        },
        equipment: {
          variants: [{ name: "Early Mapping", items: { Weapon: 101 } }],
        },
        passives: {
          variants: [{ name: "Early", history: [32151, 25482, 58397] }],
        },
      },
    ],
    items: {
      "101": {
        base: "Metadata/Items/Weapons/OneHandWeapons/Sceptres/FourSceptre1",
        ilvl: 20,
        rarity: "rare",
        stats: { explicit: { "minion_skill_gem_level_+": 2, base_spirit_from_equipment: 30 } },
      },
      "102": {
        base: "Metadata/Items/Armours/Helmets/FourHelmetInt1",
        ilvl: 100,
        rarity: "rare",
        stats: { explicit: { base_maximum_life: 40, "base_fire_damage_resistance_%": 20 } },
      },
    },
  };
}

function maxrollPlannerEnvelope() {
  return {
    id: "demoplan",
    name: "Demo Varashta Guide",
    class: "Sorceress3",
    data: JSON.stringify(maxrollPlannerData()),
  };
}

function mockBuildServer() {
  const requests = [];
  const pobCode = pobShareCode(pobXmlWithAscendancy("Blood Mage"));
  const ninjaCharXml = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="95" className="Mercenary" ascendClassName="Gemling Legionnaire" mainSocketGroup="2"/>
  <Tree activeSpec="1"><Spec title="Main" nodes="32151,25482,44871" ascendancyInternalId="Mercenary3"/></Tree>
  <Skills activeSkillSet="1"><SkillSet id="1">
    <Skill enabled="true"><Gem gemId="Metadata/Items/Gem/SkillGemPlayerDefaultSpearThrow" nameSpec="Spear Throw" level="20" quality="20" enabled="true"/></Skill>
    <Skill enabled="true">
      <Gem gemId="Metadata/Items/Gems/SkillGemIceNova" nameSpec="Ice Nova" level="20" quality="20" enabled="true"/>
      <Gem gemId="Metadata/Items/Gems/SupportGemChanceToFreeze" nameSpec="Chance to Freeze" level="20" enabled="true"/>
    </Skill>
  </SkillSet></Skills>
  <Items activeItemSet="1">
    <Item id="1">Rarity: RARE
Grim Choir
Rattling Sceptre
Item Level: 82
Implicits: 0
+2 to Level of all Minion Skills
30% increased Spirit
+65 to maximum Life
    </Item>
    <Item id="2">Rarity: UNIQUE
Ghostwrithe
Tattered Robe
Item Level: 78
Implicits: 0
+100 to maximum Energy Shield
+25% to Chaos Resistance
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Body Armour" itemId="2"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>
`;
  const ninjaCharCode = pobShareCode(ninjaCharXml);
  const ninjaPobCode = pobShareCode(pobXmlWithAscendancy("Stormweaver"));
  const remixCtx = {
    state: {
      loaderData: {
        "branch-posts": {
          post: {
            title: "Demo Varashta Guide",
            author: { name: "DemoAuthor" },
            gutenbergBlock: {
              root: {
                children: [
                  {
                    type: "paragraph",
                    children: [
                      { type: "text", text: "Town Vendor Regex:" },
                      { type: "text", text: "\"movement speed|minion skills|spirit|maximum life\"" },
                      {
                        type: "link",
                        url: "https://www.filterblade.xyz/?game=Poe2&demo=varashta",
                        children: [{ type: "text", text: "Varashta Campaign Filter" }],
                      },
                    ],
                  },
                  {
                    type: "planner",
                    id: "demoplan",
                    name: "Demo Varashta Guide",
                    data: maxrollPlannerData(),
                  },
                ],
              },
            },
          },
        },
      },
    },
  };
  const guideHtml = `<!doctype html><html><body><script>window.__remixContext = ${JSON.stringify(remixCtx)};</script></body></html>`;
  const plannerJson = JSON.stringify(maxrollPlannerEnvelope());
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://mock");
    requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/poe2/build-guides/demo-varashta") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(guideHtml);
      return;
    }
    if (url.pathname === "/profiles/poe2/demoplan") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(plannerJson);
      return;
    }
    if (url.pathname === "/demo-pob/raw") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(pobCode);
      return;
    }
    if (url.pathname === "/poe2/api/data/snapshot-versions" && url.searchParams.get("league") === "forbiddenrites") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify([{ url: "forbiddenrites", name: "Forbidden Rites", snapshotName: "forbidden-rites" }]));
      return;
    }
    const account = url.searchParams.get("account");
    const charName = url.searchParams.get("name");
    if (
      url.pathname === "/poe2/pob/raw/overview/code" &&
      ((account === "heygyus-0416" && charName === "ResurrectForbidden") ||
        (account === "demo-account-0001" && charName === "DemoProfileExile")) &&
      url.searchParams.get("overview") === "forbidden-rites" &&
      url.searchParams.get("timeMachine") === "week-2"
    ) {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(ninjaCharCode);
      return;
    }
    if (url.pathname === "/poe2/pob/raw/ninja-pob-1") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(ninjaPobCode);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      server,
      requests,
      env: {
        WAYOFEXILE_MAXROLL_BASE: base,
        WAYOFEXILE_MAXROLL_PLANNER_BASE: base,
        WAYOFEXILE_POBBIN_BASE: base,
        WAYOFEXILE_POENINJA_BASE: base,
      },
    });
  }));
}

function mockFeed() {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (/\/(beta|release)\/latest\.json$/.test(request.url ?? "")) {
      const { port } = server.address();
      const asset = { signature: "dW50cnVzdGVkIGNvbW1lbnQ6IG1vY2s=", url: `http://127.0.0.1:${port}/wayofexile-setup.exe` };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: LATEST_FEED_VERSION, notes: "Mock release notes.", pub_date: "2026-01-01T00:00:00Z", platforms: { "windows-x86_64": asset, "windows-x86_64-nsis": asset } }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, base: `http://127.0.0.1:${server.address().port}` })));
}

function mockUploadServer() {
  const requests = [];
  const payloads = [];
  const state = { linked: false, accountName: "Medalink", refused: [], shareFriendGear: true, guilds: new Map() };
  const sampleFriendBase = {
    slug: "friend-exile",
    name: "FriendExile",
    class: "Witch",
    level: 88,
    patch: "0.5.5h",
    areaId: "MapRustbowl",
    areaName: "Rustbowl",
    accountName: "AllyAccount",
    syncCount: 4,
    lastSyncedAt: "2026-12-23T12:00:00Z",
    areas: {
      visitedAreas: ["MapRustbowl"],
      mapRuns: [],
      mapsCompleted: 18,
      mapAvgSecs: 210,
    },
    levels: {
      levelTimes: [],
      xpPerHour: 14500000,
    },
    deaths: {
      deaths: 2,
    },
    rewards: {
      rewardsEarned: ["+5% to Lightning Resistance"],
      campaignBonuses: [
        { stopId: "G1_2", group: "Act 1", areaName: "Clearfell", level: 2, reward: "+5% to Cold Resistance", boss: null, status: "earned", autoDetected: true },
        { stopId: "G1_11", group: "Act 1", areaName: "Hunting Grounds", level: 10, reward: "+20 to Spirit", boss: null, status: "missed", autoDetected: false },
      ],
    },
    build: {
      name: "Stormweaver Spark",
      ascendancy: "Stormweaver",
      sourceUrl: "https://pobb.in/demo-pob",
    },
  };
  const sampleGear = {
    league: "Standard",
    ascendancy: "Stormweaver",
    passiveGraphIds: [32151, 25482, 44871],
    passiveWeaponSets: { "44871": 1 },
    equippedItems: [
      { slot: "Helmet", name: "Tempest Crown", base: "Feathered Tiara", itemClass: "Helmets", rarity: "Rare", itemLevel: 82, quality: 20, explicitMods: ["+90 to maximum Life", "+34% to Lightning Resistance"], mods: ["+90 to maximum Life", "+34% to Lightning Resistance"] },
      { slot: "Body Armour", name: "Storm Shroud", base: "Hexer's Robe", itemClass: "Body Armours", rarity: "Unique", itemLevel: 80, explicitMods: ["+140 to maximum Energy Shield", "+28% to Cold Resistance"], mods: ["+140 to maximum Energy Shield", "+28% to Cold Resistance"] },
      { slot: "Weapon 1", name: "Crackling Branch", base: "Voltaic Staff", itemClass: "Staves", rarity: "Rare", itemLevel: 84, explicitMods: ["+3 to Level of all Lightning Spell Skills", "80% increased Spell Damage"], mods: ["+3 to Level of all Lightning Spell Skills", "80% increased Spell Damage"] },
      { slot: "Ring 1", name: "Voltaic Loop", base: "Topaz Ring", itemClass: "Rings", rarity: "Rare", itemLevel: 79, explicitMods: ["+42% to Lightning Resistance", "+55 to maximum Life"], mods: ["+42% to Lightning Resistance", "+55 to maximum Life"] },
    ],
    equippedSkills: [
      { mainSkill: "Spark", level: 20, quality: 20, supports: ["Arcane Tempo", "Persistence"], socketGroupIndex: 1, weaponSet: 1 },
    ],
    pob: {
      runtimeVersion: "0.14.0",
      activeSkillName: "Spark",
      dpsMetricLabel: "Full DPS",
      combinedDps: 182400,
      fullDps: 182400,
      totalGemDps: 215000,
      ehp: 31200,
      life: 1850,
      energyShield: 3420,
      mana: 1600,
      spirit: 120,
      spiritUnreserved: 20,
      fireRes: 76,
      fireResMax: 75,
      coldRes: 75,
      coldResMax: 75,
      lightningRes: 68,
      lightningResMax: 75,
      chaosRes: 12,
      chaosResMax: 75,
      skillsDps: [
        { index: 1, name: "Spark", label: "Spark", enabled: true, calculated: true, active: true, includeInFullDps: true, level: 20, quality: 20, supports: ["Arcane Tempo", "Persistence"], combinedDps: 182400, hitDps: 182400, dotDps: 0, averageDamage: 34000, speed: 5.36, critChance: 32, manaCost: 42, dpsSharePct: 84.8 },
        { index: 2, name: "Orb of Storms", label: "Orb of Storms", enabled: true, calculated: true, active: false, includeInFullDps: true, level: 19, quality: 0, supports: ["Font of Rage"], combinedDps: 32600, hitDps: 32600, dotDps: 0, averageDamage: 12000, speed: 2.71, critChance: 28, manaCost: 35, dpsSharePct: 15.2 },
      ],
    },
  };
  const friendDetailPayload = () => state.shareFriendGear
    ? { ...sampleFriendBase, groups: ["sessions", "areas", "levels", "deaths", "rewards", "builds", "gear"], gear: sampleGear }
    : { slug: sampleFriendBase.slug, name: sampleFriendBase.name, class: sampleFriendBase.class, level: sampleFriendBase.level, patch: sampleFriendBase.patch, areaId: sampleFriendBase.areaId, areaName: sampleFriendBase.areaName, accountName: sampleFriendBase.accountName, groups: ["areas", "deaths"], syncCount: sampleFriendBase.syncCount + 1, lastSyncedAt: sampleFriendBase.lastSyncedAt, areas: sampleFriendBase.areas, deaths: sampleFriendBase.deaths };
  const friendSummaryPayload = () => ({
    slug: sampleFriendBase.slug,
    name: sampleFriendBase.name,
    class: sampleFriendBase.class,
    level: sampleFriendBase.level,
    patch: sampleFriendBase.patch,
    areaName: sampleFriendBase.areaName,
    accountName: sampleFriendBase.accountName,
    groups: ["sessions", "areas", "levels", "deaths", "rewards", "builds", "gear"],
    lastSyncedAt: sampleFriendBase.lastSyncedAt,
    mapsCompleted: sampleFriendBase.areas.mapsCompleted,
    mapAvgSecs: sampleFriendBase.areas.mapAvgSecs,
    deaths: sampleFriendBase.deaths.deaths,
    bonusesEarned: 1,
    bonusesTotal: 2,
    buildName: sampleFriendBase.build.name,
    equippedItemCount: sampleGear.equippedItems.length,
    equippedSkillCount: sampleGear.equippedSkills.length,
    passiveCount: sampleGear.passiveGraphIds.length,
    ascendancy: sampleGear.ascendancy,
    dps: sampleGear.pob.fullDps,
    dpsLabel: sampleGear.pob.dpsMetricLabel,
    totalGemDps: sampleGear.pob.totalGemDps,
    ehp: sampleGear.pob.ehp,
    fireRes: sampleGear.pob.fireRes,
    coldRes: sampleGear.pob.coldRes,
    lightningRes: sampleGear.pob.lightningRes,
    chaosRes: sampleGear.pob.chaosRes,
  });
  const publicGuildPayload = (record) => ({
    slug: record.slug,
    name: record.name,
    tag: record.tag,
    description: record.description,
    memberCount: record.members.length,
    characterCount: record.members.reduce((acc, m) => acc + m.characters.length, 0),
    totalMapsCompleted: record.members.reduce((acc, m) => acc + m.characters.reduce((s, c) => s + (c.mapsCompleted ?? 0), 0), 0),
    topLevel: sampleFriendBase.level,
    createdAt: "2026-12-23T12:00:00Z",
    updatedAt: "2026-12-23T12:00:00Z",
    members: record.members,
    roster: record.members.flatMap((m) => m.characters.map((c) => ({ ...c, memberId: m.id, memberRole: m.role }))),
  });
  let inviteSeq = 1;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://mock");
    requests.push(`${request.method} ${url.pathname}`);
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const json = (status, value) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.method === "GET" && url.pathname === "/api/v1/public/characters") {
        const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const items = (!q || sampleFriendBase.name.toLowerCase().includes(q)) ? [friendSummaryPayload()] : [];
        return json(200, { characters: items });
      }
      if (request.method === "GET" && url.pathname === `/api/v1/public/characters/${sampleFriendBase.slug}`) {
        return json(200, { character: friendDetailPayload() });
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/v1/public/guilds/")) {
        const slug = url.pathname.slice("/api/v1/public/guilds/".length);
        const record = state.guilds.get(slug);
        if (!record) return json(404, { error: "not found" });
        return json(200, { guild: publicGuildPayload(record) });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/installs") {
        return json(201, { installId: "inst-demo-1", token: "tok-secret-demo-99" });
      }
      if (request.headers.authorization !== "Bearer tok-secret-demo-99" || request.headers["x-install-id"] !== "inst-demo-1") {
        return json(401, { error: "unauthorized" });
      }
      if (request.method === "GET" && url.pathname === "/api/v1/installs/me") {
        return json(200, { linked: state.linked, accountName: state.linked ? state.accountName : null });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/upload/sync") {
        payloads.push({ raw: body, parsed: JSON.parse(body) });
        const refused = state.refused;
        state.refused = [];
        return json(200, { ok: true, linked: state.linked, accountName: state.linked ? state.accountName : null, refused });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/installs/link-code") {
        return json(200, { code: "WOX-DEMO-1234" });
      }
      if (request.method === "DELETE" && url.pathname === "/api/v1/installs/me/link") {
        state.linked = false;
        response.writeHead(204);
        response.end();
        return undefined;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/guilds") {
        return json(200, {
          guilds: [...state.guilds.values()].map((record) => ({
            ...publicGuildPayload(record),
            role: record.role,
            myRole: record.role,
            myMemberId: record.myMemberId,
          })),
        });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/guilds") {
        const input = JSON.parse(body || "{}");
        const slug = String(input.name || "guild").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "guild";
        const record = {
          slug,
          name: input.name || "Guild",
          tag: input.tag || null,
          description: input.description || null,
          role: "owner",
          myMemberId: 101,
          inviteCode: `WRAE-INV-${inviteSeq++}`,
          members: [
            {
              id: 101,
              role: "owner",
              accountName: "AllyAccount",
              joinedAt: "2026-12-23T12:00:00Z",
              characters: [friendSummaryPayload()],
            },
            {
              id: 102,
              role: "member",
              accountName: "NewJoiner",
              joinedAt: "2026-12-23T12:05:00Z",
              characters: [],
            },
          ],
        };
        state.guilds.set(slug, record);
        return json(201, {
          guild: publicGuildPayload(record),
          inviteCode: record.inviteCode,
          role: record.role,
          myRole: record.role,
          myMemberId: record.myMemberId,
        });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/guilds/join") {
        const input = JSON.parse(body || "{}");
        const found = [...state.guilds.values()].find((g) => g.inviteCode === input.inviteCode);
        if (!found) return json(404, { error: "invalid invite" });
        return json(200, {
          guild: publicGuildPayload(found),
          role: "member",
          myRole: "member",
          myMemberId: 102,
          joined: false,
        });
      }
      const inviteMatch = /^\/api\/v1\/guilds\/([^/]+)\/invite$/.exec(url.pathname);
      if (request.method === "POST" && inviteMatch) {
        const record = state.guilds.get(inviteMatch[1]);
        if (!record) return json(404, { error: "not found" });
        record.inviteCode = `WRAE-INV-${inviteSeq++}`;
        return json(200, { inviteCode: record.inviteCode });
      }
      const leaveMatch = /^\/api\/v1\/guilds\/([^/]+)\/leave$/.exec(url.pathname);
      if (request.method === "DELETE" && leaveMatch) {
        state.guilds.delete(leaveMatch[1]);
        response.writeHead(204);
        response.end();
        return undefined;
      }
      return json(404, { error: "not found" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    server,
    requests,
    payloads,
    state,
    base: `http://127.0.0.1:${server.address().port}`,
  })));
}

const text = (selector) => `document.querySelector(${js(selector)})?.textContent.trim()`;
const count = (selector) => `document.querySelectorAll(${js(selector)}).length`;
const click = (selector) => `(() => { document.querySelector(${js(selector)}).click(); return true; })()`;
const appState = `window.__TAURI__.core.invoke("app_state")`;
const lastOpenedPageIs = (url) => `${appState}.then((s) => (s.health.openedPages ?? []).at(-1) === ${js(url)})`;
const historyOf = (character) => `window.__TAURI__.core.invoke("snapshot_history", ${JSON.stringify(character == null ? {} : { character })})`;
const historyFiles = (home) => {
  const root = path.join(home, "snapshot-history");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap((dir) => fs.readdirSync(path.join(root, dir)).filter((name) => name.endsWith(".json")).map((name) => path.join(root, dir, name)));
};
const invokeOutcome = (cmd, args) => `window.__TAURI__.core.invoke(${js(cmd)}, ${JSON.stringify(args)}).then(() => "done", (err) => String(err?.message ?? err))`;

async function readyOverlay(app, level) {
  const overlay = await app.attach(/overlay\.html/, 10_000);
  try {
    await overlay.until(`!document.body.hidden && document.body.dataset.edit === "false" && ${text('#hud [data-widget="xp"] .pw-xp-level')} === "${level}"`, `overlay renders level ${level} outside edit mode`, STARTUP_MS);
    return overlay;
  } catch (error) {
    overlay.detach();
    throw error;
  }
}

function buildImportLog(now) {
  const log = logWriter();
  log.at(now - 2000, "Successfully allocated passive skill id: armour7, name: Armour");
  log.at(now - 1000, `: ${CHARACTER} (${CLASS}) is now level 14`);
  return clientLog(now).text + appendedLog(now - 8000, { notice: false }) + log.text();
}

async function appLane(ctx, lane) {
  const builds = lane === "builds";
  const root = path.join(ctx.root, builds ? "app-builds" : "app");
  const fx = writeFixture(root, builds ? buildImportLog : null);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ gameDir: fx.game, docsDir: fx.docs, pobDir: fx.pob, watch: true, track: "beta" }));
  if (!builds) {
    fs.writeFileSync(path.join(home, "overlay.json"), JSON.stringify({
      visible: false,
      editMode: false,
      opacity: 0,
      fontScale: 100,
      layout: 4,
      hotkeys: { toggleOverlay: null, toggleEdit: null, copyVendor: null },
      widgets: {
        xprisk: { enabled: true, x: 49.71, y: 99.4, width: 55.23 },
        where: { enabled: false, x: 2.5, y: 9 },
      },
    }, null, 2));
  }
  const feed = await mockFeed();
  const buildSrv = await mockBuildServer();
  const uploadSrv = await mockUploadServer();
  let app = null;
  let pastedCode = null;
  const shot = async (name) => {
    if (ctx.shots) await app.screenshot(path.join(ctx.shots, `${name}.png`));
  };
  const captureWidths = async (name, selector) => {
    try {
      for (const width of [1280, 960]) {
        await app.send("Emulation.setDeviceMetricsOverride", { width, height: 860, deviceScaleFactor: 1, mobile: false });
        await app.evaluate(`document.querySelector(${js(selector)}).scrollIntoView({block:"center", inline:"center", behavior:"instant"})`);
        await app.until(`[...document.querySelectorAll(${js(selector)})].every(el=>{const r=el.getBoundingClientRect();return r.width>0 && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight && el.scrollWidth<=el.clientWidth+1})`, name + " fits at " + width);
        await shot(name + "-" + width);
      }
    } finally {
      await app.send("Emulation.clearDeviceMetricsOverride");
    }
  };
  const noBanner = async (where) => {
    const banner = await app.evaluate(`(() => { const b = document.getElementById("banner"); return b.hidden ? "" : b.textContent.trim(); })()`);
    expectEqual(`${where}: the error banner`, banner, "");
  };
  const noProblems = (where) => expectEqual(`${where}: console errors, exceptions and failed requests`, app.problems, []);
  const noWindowOnDesktopInUse = (where) => expectTrue(`${where}: the launcher found a window of the app on the desktop in use (exit code ${app.exitCode()})`, app.exitCode() !== EXIT_WINDOW_ON_ACTIVE_DESKTOP);
  const captureSummary = async (name) => {
    try {
      for (const width of [1280, 720]) {
        await app.send("Emulation.setDeviceMetricsOverride", { width, height: 860, deviceScaleFactor: 1, mobile: false });
        await app.evaluate(`document.getElementById("gr-summary").scrollIntoView({ block: "center", behavior: "instant" })`);
        await app.until(`(() => { const el = document.getElementById("gr-summary"); const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll("*")].every((kid) => kid.getBoundingClientRect().right <= r.right + 1); })()`, `${name}: the summary box fits at ${width} px`);
        const sizes = await app.evaluate(`[...document.querySelectorAll("#gr-summary button, #gr-summary a, #gr-summary label, #gr-summary input")].map((el) => parseFloat(getComputedStyle(el).fontSize))`);
        expectTrue(`${name}: buttons, fields and labels are at least 14 px at ${width} px (${sizes})`, sizes.length > 0 && sizes.every((size) => size >= 14));
        expectEqual(`${name}: the summary box shows no stray null or undefined`, /\b(null|undefined)\b/.test(await app.evaluate(text("#gr-summary"))), false);
        if (!ctx.shots) continue;
        const box = await app.evaluate(`(() => { const r = document.getElementById("gr-summary").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
        const { result } = await app.send("Page.captureScreenshot", { format: "png", clip: { x: Math.max(0, box.x - 12), y: Math.max(0, box.y - 12), width: Math.min(width, box.width + 24), height: box.height + 24, scale: 1 } });
        fs.writeFileSync(path.join(ctx.shots, `${name}-${width}.png`), Buffer.from(result.data, "base64"));
      }
    } finally {
      await app.send("Emulation.clearDeviceMetricsOverride");
    }
  };
  const progress = () => readJson(path.join(home, "progress.json"));
  const overlayFile = () => readJson(path.join(home, "overlay.json"));
  const setOverlayVisible = async (visible) => {
    const file = path.join(home, "overlay.json");
    if (fs.existsSync(file) && overlayFile().visible === visible) return;
    await app.until(`document.getElementById("ov-visible").checked !== ${visible}`, `Show Overlay switch reflects ${!visible} before toggling to ${visible}`, 10_000);
    await app.evaluate(`document.getElementById("ov-visible").click()`);
    await waitFile(() => overlayFile().visible === visible, `overlay.json records visible = ${visible}`, 10_000);
  };
  const view = async (name) => {
    await app.evaluate(`location.hash = ${js(`#${name}`)}`);
    await app.until(`document.body.dataset.view === ${js(name)}`, `the ${name} view opens`);
  };

  try {
    await check(`app: the ${lane} window starts on a hidden desktop and its page loads`, async () => {
      try {
        app = await launch({ exe: ctx.appExe, home, env: { WAYOFEXILE_UPDATE_BASE: feed.base, ...buildSrv.env } });
      } catch (error) {
        if (error.launcherExit === EXIT_WINDOW_ON_ACTIVE_DESKTOP) windowLeak = true;
        const startup = path.join(home, "startup-error.txt");
        throw new Error(`${error.message}${fs.existsSync(startup) ? `\n    startup-error.txt: ${readText(startup)}` : ""}`);
      }
      await app.until(`document.body.dataset.view === "journey" && ${count("#jx-tape .jx-tick")} === 100`, "the Journey ruler is drawn", STARTUP_MS);
      noWindowOnDesktopInUse("start");
    });
    if (!app) return;

    if (builds) await buildChecks();
    else await journeyChecks();

    await check(`app: the ${lane} window closes like a user closes it, with exit 0 and no process left`, async () => {
      noProblems("whole run");
      noWindowOnDesktopInUse("whole run");
      const pid = app.pid;
      const code = await app.close();
      app = null;
      expectEqual("launcher exit code (null means it had to be killed)", code, 0);
      await waitFile(() => !processAlive(pid), "the app process is gone", 2000);
      const winPath = path.join(home, "window.json");
      expectTrue("window.json saved on close", fs.existsSync(winPath));
      const winGeo = readJson(winPath);
      expectTrue("window.json records valid dimensions and monitor", winGeo.width >= 960 && winGeo.height >= 620 && winGeo.monitorWidth >= 640);
    });

    if (builds) {
      await check("app: page links and snapshot history survive restarts, a damaged history file loses only itself, and older data folders load and get their first entry", async () => {
        const relaunch = async (what, startView = "journey") => {
          app = await launch({ exe: ctx.appExe, home, env: { WAYOFEXILE_UPDATE_BASE: feed.base, ...buildSrv.env } });
          await app.until(`document.body.dataset.view === ${js(startView)} && document.getElementById("m-patch").textContent !== "-"`, what, STARTUP_MS);
          await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
          await view("gear");
        };
        const closeApp = async (what) => {
          const pid = app.pid;
          expectEqual(`${what} close exit code`, await app.close(), 0);
          app = null;
          await waitFile(() => !processAlive(pid), `${what}: the app process is gone`, 2000);
        };
        await relaunch("the app starts to save a page link before a restart", "advisor");
        await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(CHARACTER)} })`);
        await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: "https://pobb.in/demo-pob" })`);
        await app.until(`${text("#gr-summary")}.includes("Blood Mage") && ${text("#gr-page-open")} === "Open on pobb.in"`, "the named character loads from a pobb.in link before a restart", 10_000);
        const namedPage = "https://pobb.in/demo-pob";
        const afterCode = await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(bloodMageCode(41))} })`);
        expectEqual("a named character keeps its link when a newer code follows, without Refresh", [afterCode.linkedCharacter.pageUrl, afterCode.linkedPoeninjaUrl], [namedPage, null]);
        const clearAndLoad = async (level, what) => {
          await app.evaluate(click("#gr-unlink-btn"));
          await app.until(`document.getElementById("gr-summary").hidden === true`, `${what}: Clear unloads the named character`);
          return app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(bloodMageCode(level))} })`);
        };
        const sameAfterClear = await clearAndLoad(41, "same code after Clear");
        expectEqual("after Clear the same code takes the link back from history", sameAfterClear.linkedCharacter.pageUrl, namedPage);
        await app.until(`${text("#gr-page-open")} === "Open on pobb.in"`, "the button comes back after Clear and the same code");
        expectEqual("loading the same code after Clear keeps the link in its history entry", (await app.evaluate(historyOf(CHARACTER)))[0].pageUrl, namedPage);
        const newerAfterClear = await clearAndLoad(42, "newer code after Clear");
        expectEqual("after Clear a newer code takes the link back from history", newerAfterClear.linkedCharacter.pageUrl, namedPage);
        await app.until(`${text("#gr-page-open")} === "Open on pobb.in"`, "the button comes back after Clear and a newer code");
        await app.evaluate(click("#gr-page-edit"));
        await app.until(`Boolean(document.getElementById("gr-page-remove"))`, "the named character's page link can be removed");
        await app.evaluate(click("#gr-page-remove"));
        await app.until(`${text("#gr-page-edit")} === "Add page link"`, "Remove takes the named character's link away");
        const afterRemove = await clearAndLoad(42, "code after Remove and Clear");
        expectEqual("a link the player removed stays removed after Clear", afterRemove.linkedCharacter.pageUrl ?? null, null);
        await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(namedPage)} })`);
        await app.until(`${text("#gr-summary")}.includes("Blood Mage") && ${text("#gr-page-open")} === "Open on pobb.in"`, "the named character is loaded from its link again", 10_000);
        await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
        await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(pastedCode)} })`);
        await app.evaluate(`window.__TAURI__.core.invoke("set_page_link", { url: "https://pobb.in/demo-later" })`);
        await app.until(`${text("#gr-page-open")} === "Open on pobb.in"`, "a pasted code with a saved page link before a restart", 10_000);
        const historyBeforeRestart = { waiting: await app.evaluate(historyOf("_default")), named: await app.evaluate(historyOf(CHARACTER)) };
        await closeApp("page link saved");
        expectEqual("the waiting-mode snapshot was closed with its page link", progress().linkedCharacters?._default?.pageUrl, "https://pobb.in/demo-later");
        await relaunch("the app starts again with a saved page link");
        await app.until(`${text("#gr-page-open")} === "Open on pobb.in"`, "the saved page link is offered after a restart", 10_000);
        expectEqual("the saved page link is unchanged after a restart", (await app.evaluate(appState)).linkedCharacter?.pageUrl, "https://pobb.in/demo-later");
        expectEqual("waiting-mode history is unchanged after a restart", await app.evaluate(historyOf("_default")), historyBeforeRestart.waiting);
        expectEqual("the named character's history is unchanged after a restart", await app.evaluate(historyOf(CHARACTER)), historyBeforeRestart.named);
        const waitingDir = path.dirname(historyFiles(home).find((file) => path.basename(file) === `${historyBeforeRestart.waiting[0].id}.json`));
        fs.renameSync(waitingDir, `${waitingDir}.moved`);
        fs.writeFileSync(waitingDir, "not a folder");
        const refusedLoad = await app.evaluate(invokeOutcome("link_poeninja_character", { url: bloodMageCode(44) }));
        expectTrue(`a load whose history cannot be written is refused with a plain message naming the history folder (saw ${refusedLoad})`, refusedLoad.includes("snapshot history could not be saved") && refusedLoad.includes(path.basename(waitingDir)));
        expectEqual("a refused load changes nothing", [(await app.evaluate(appState)).linkedCharacter?.level, (await app.evaluate(appState)).linkedCharacter?.pageUrl], [72, "https://pobb.in/demo-later"]);
        fs.rmSync(waitingDir);
        fs.renameSync(`${waitingDir}.moved`, waitingDir);
        await closeApp("page link restart");
        const damaged = historyBeforeRestart.waiting[1];
        const damagedFile = historyFiles(home).find((file) => path.basename(file) === `${damaged.id}.json`);
        fs.writeFileSync(damagedFile, "{ this is not json");

        const older = progress();
        for (const linked of Object.values(older.linkedCharacters ?? {})) delete linked.pageUrl;
        fs.writeFileSync(path.join(home, "progress.json"), JSON.stringify(older, null, 2));
        await relaunch("the app starts with a progress.json from before page links");
        await app.until(`${text("#gr-summary")}.includes("Master at Arms") && ${text("#gr-page-edit")} === "Add page link"`, "a pasted snapshot from an older progress.json loads and offers Add page link", 10_000);
        await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(CHARACTER)} })`);
        await app.until(`${text("#gr-summary")}.includes("Blood Mage") && ${text("#gr-page-open")} === "Open on pobb.in"`, "a link-loaded snapshot from an older progress.json offers its link", 10_000);
        expectEqual("a damaged history file loses only its own entry", await app.evaluate(historyOf("_default")), historyBeforeRestart.waiting.filter((entry) => entry.id !== damaged.id));
        expectEqual("the other character's history is untouched by the damaged file", await app.evaluate(historyOf(CHARACTER)), historyBeforeRestart.named);
        await closeApp("older progress.json");

        fs.rmSync(path.join(home, "snapshot-history"), { recursive: true, force: true });
        const beforeHistory = progress();
        const oldDates = { _default: 1_700_000_000_000, [CHARACTER]: Date.now() + 365 * 24 * 3600 * 1000 };
        for (const [key, ts] of Object.entries(oldDates)) beforeHistory.linkedCharacters[key].fetchedTsMs = ts;
        fs.writeFileSync(path.join(home, "progress.json"), JSON.stringify(beforeHistory, null, 2));
        await relaunch("the app starts with a data folder from before snapshot history", "advisor");
        for (const [key, ts] of Object.entries(oldDates)) {
          const seeded = await app.evaluate(historyOf(key));
          expectEqual(`${key}: the loaded snapshot becomes the first history entry, dated when it was loaded`, seeded.map((entry) => [entry.character, entry.loadedTsMs, entry.level]), [[key, ts, beforeHistory.linkedCharacters[key].level]]);
        }
        expectEqual("a link-loaded snapshot from before history keeps its origin and link", (await app.evaluate(historyOf(CHARACTER))).map((entry) => [entry.origin, entry.pageUrl]), [["link", "https://pobb.in/demo-pob"]]);
        expectEqual("a pasted snapshot from before history is marked as such", (await app.evaluate(historyOf("_default")))[0].origin, "before_history");
        await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(CHARACTER)} })`);
        await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(bloodMageCode(43))} })`);
        const afterFuture = await app.evaluate(historyOf(CHARACTER));
        expectEqual("a new entry sorts after an entry dated in the future", afterFuture.map((entry) => entry.level), [43, 40]);
        await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(bloodMageCode(43))} })`);
        expectEqual("the same code again is judged against the snapshot in use and adds nothing", (await app.evaluate(historyOf(CHARACTER))).length, 2);
        await closeApp("history seeding");
        await relaunch("the app starts again after seeding", "advisor");
        expectEqual("seeding happens once", (await app.evaluate(historyOf("_default"))).length, 1);
        noProblems("page link and history restarts");
        await closeApp("after seeding");
      });
    }

    if (!builds) {
      await check("app: dragging xprisk sets manual position that survives a restart and Fit to game bar restores automatic fit", async () => {
        app = await launch({ exe: ctx.appExe, home, env: { WAYOFEXILE_UPDATE_BASE: feed.base, ...buildSrv.env } });
        await app.until(`document.body.dataset.view === "journey" && ${count("#jx-tape .jx-tick")} === 100`, "the Journey ruler is drawn on restart", STARTUP_MS);
        await view("overlay");
        await setOverlayVisible(true);
        await app.evaluate(click("#ov-edit"));
        await waitFile(() => overlayFile().editMode === true, "overlay.json records edit mode for drag test");
        const ov1 = await app.attach(/overlay\.html/, 10_000);
        try {
          await ov1.until(`!document.body.hidden && document.body.dataset.edit === "true" && !document.querySelector('#hud [data-widget="xprisk"]').hidden`, "overlay shows xprisk in edit mode for drag", STARTUP_MS);
          const before = await ov1.evaluate(`(() => { const r = document.querySelector('#hud [data-widget="xprisk"] .pw-xprisk-track').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width }; })()`);
          const previousY = overlayFile().widgets.xprisk.y;
          const targetX = Math.round(before.x - 40);
          const targetY = Math.round(before.y - 80);
          await ov1.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: before.x, y: before.y });
          await ov1.until(`document.elementFromPoint(${before.x}, ${before.y})?.closest('[data-widget="xprisk"]') != null`, "XP track accepts pointer input");
          await ov1.send("Input.dispatchMouseEvent", { type: "mousePressed", x: before.x, y: before.y, button: "left", buttons: 1, clickCount: 1 });
          await ov1.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: targetX, y: targetY, button: "left", buttons: 1 });
          await ov1.until(`document.querySelector('#hud [data-widget="xprisk"]').hasAttribute("data-dragging")`, "XP drag starts before release");
          await ov1.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetX, y: targetY, button: "left", clickCount: 1 });
          await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === false && overlayFile().widgets?.xprisk?.y < Math.min(98, previousY), "overlay.json saves manual xprisk drag with autoFit false", 8000);
        } finally {
          ov1.detach();
        }
        const savedManual = overlayFile().widgets.xprisk;
        expectEqual("manual drag persists autoFit false", savedManual.autoFit, false);
        expectTrue(`manual drag moved xprisk upward (y=${savedManual.y})`, savedManual.y < 98);
        const pid1 = app.pid;
        expectEqual("restart 1 close exit code", await app.close(), 0);
        app = null;
        await waitFile(() => !processAlive(pid1), "app process gone before relaunch", 2000);

        app = await launch({ exe: ctx.appExe, home, env: { WAYOFEXILE_UPDATE_BASE: feed.base, ...buildSrv.env } });
        await app.until(`document.body.dataset.view === "journey" && ${count("#jx-tape .jx-tick")} === 100`, "the Journey ruler is drawn after manual drag restart", STARTUP_MS);
        await view("overlay");
        const afterRestart = overlayFile().widgets.xprisk;
        expectEqual("relaunch keeps autoFit false", afterRestart.autoFit, false);
        expectEqual("relaunch keeps dragged xprisk x", afterRestart.x, savedManual.x);
        expectEqual("relaunch keeps dragged xprisk y", afterRestart.y, savedManual.y);
        expectEqual("relaunch keeps dragged xprisk width", afterRestart.width, savedManual.width);
        await app.evaluate(click("#ov-edit"));
        await waitFile(() => overlayFile().editMode === true, "overlay.json records edit mode after restart");
        const ov2 = await app.attach(/overlay\.html/, 10_000);
        try {
          await ov2.until(`!document.body.hidden && document.body.dataset.edit === "true" && !document.querySelector('#hud [data-widget="xprisk"]').hidden`, "overlay shows dragged xprisk after restart", STARTUP_MS);
          const pos = await ov2.evaluate(`(() => { const n = document.querySelector('#hud [data-widget="xprisk"]'); return { x: Number(n.style.getPropertyValue('--x')), y: Number(n.style.getPropertyValue('--y')) }; })()`);
          expectTrue(`after restart xprisk renders at manual y (${pos.y} vs ${savedManual.y})`, Math.abs(pos.y - savedManual.y) < 0.05);
          expectTrue(`after restart xprisk renders at manual x (${pos.x} vs ${savedManual.x})`, Math.abs(pos.x - savedManual.x) < 0.05);
          await app.evaluate(click("#ov-xprisk-fit"));
          await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar restores automatic fit after restart");
          await ov2.until(`(() => { const n = document.querySelector('#hud [data-widget="xprisk"]'); const expW = Math.min(100, (window.innerHeight * ${XP_BAR_WIDTH} / window.innerWidth) * 100); const halfW = expW / 2; const expX = Math.min(100 - halfW, Math.max(halfW, 50 + (window.innerHeight * ${XP_BAR_OFFSET} / window.innerWidth) * 100)); return Math.abs(Number(n.style.getPropertyValue('--x')) - expX) < 0.05 && Number(n.style.getPropertyValue('--y')) > 99; })()`, "overlay returns xprisk to automatic position");
        } finally {
          ov2.detach();
        }
        await app.evaluate(click("#ov-edit"));
        await waitFile(() => overlayFile().editMode === false, "edit mode off after drag check");
        await setOverlayVisible(false);
        const pid2 = app.pid;
        expectEqual("restart 2 close exit code", await app.close(), 0);
        noWindowOnDesktopInUse("drag-restart");
        app = null;
        await waitFile(() => !processAlive(pid2), "app process gone after drag check", 2000);
      });

      await check("app: legacy xprisk migration keeps smaller windowed placements and switches borderless to automatic", async () => {
        const cases = [
          {
            name: "windowed smaller than monitor",
            ini: "[DISPLAY]\nfullscreen=false\nborderless_windowed_fullscreen=false\nresolution_width=1280\nresolution_height=720\n",
            wantAuto: false,
            wantX: 49.71,
            wantY: 99.4,
            wantWidth: 55.23,
          },
          {
            name: "borderless fullscreen",
            ini: "[DISPLAY]\nfullscreen=false\nborderless_windowed_fullscreen=true\nresolution_width=1920\nresolution_height=1080\n",
            wantAuto: true,
            wantX: 50,
            wantY: XP_BAR_DEFAULT_Y,
            wantWidth: undefined,
          },
          {
            name: "missing config",
            ini: null,
            wantAuto: true,
            wantX: 50,
            wantY: XP_BAR_DEFAULT_Y,
            wantWidth: undefined,
          },
        ];
        for (const tc of cases) {
          const caseRoot = path.join(ctx.root, `mig-${tc.name.replace(/\W+/g, "-")}`);
          const caseFx = writeFixture(caseRoot);
          const iniPath = path.join(caseFx.docs, "poe2_production_Config.ini");
          if (tc.ini == null) fs.rmSync(iniPath, { force: true });
          else fs.writeFileSync(iniPath, tc.ini);
          const caseHome = path.join(caseRoot, "home");
          fs.mkdirSync(caseHome, { recursive: true });
          fs.writeFileSync(path.join(caseHome, "settings.json"), JSON.stringify({ gameDir: caseFx.game, docsDir: caseFx.docs, pobDir: caseFx.pob, watch: false, track: "beta" }));
          fs.writeFileSync(path.join(caseHome, "overlay.json"), JSON.stringify({
            visible: false,
            editMode: false,
            opacity: 0,
            fontScale: 100,
            layout: 4,
            widgets: {
              xprisk: { enabled: true, x: 49.71, y: 99.4, width: 55.23 },
              where: { enabled: false, x: 2.5, y: 9 },
            },
          }, null, 2));
          const migApp = await launch({ exe: ctx.appExe, home: caseHome, env: { WAYOFEXILE_UPDATE_BASE: feed.base, ...buildSrv.env } });
          try {
            await migApp.until(`document.body.dataset.view === "journey"`, `migration ${tc.name} app loads`, STARTUP_MS);
            await waitFile(() => readJson(path.join(caseHome, "overlay.json")).widgets?.xprisk?.autoFit === tc.wantAuto, `migration ${tc.name} sets autoFit=${tc.wantAuto}`, 8000);
            const migSaved = readJson(path.join(caseHome, "overlay.json"));
            expectEqual(`migration ${tc.name} xprisk x`, migSaved.widgets?.xprisk?.x, tc.wantX);
            expectEqual(`migration ${tc.name} xprisk y`, migSaved.widgets?.xprisk?.y, tc.wantY);
            expectEqual(`migration ${tc.name} xprisk width`, migSaved.widgets?.xprisk?.width, tc.wantWidth);
            expectEqual(`migration ${tc.name} leaves other widgets untouched`, migSaved.widgets?.where?.x, 2.5);
          } finally {
            const migPid = migApp.pid;
            await migApp.close().catch(() => null);
            await waitFile(() => !processAlive(migPid), `migration ${tc.name} process gone`, 2000).catch(() => null);
          }
        }
      });
    }
  } finally {
    if (app) await app.close().catch(() => null);
    await Promise.all([feed, buildSrv, uploadSrv].map(({ server }) => new Promise((resolve) => server.close(resolve))));
  }

  async function journeyChecks() {
    await check("app: auto-selects BuildPlanner build from Client.txt and switches builds in the dialog", async () => {
      await app.until(`${text("#build-btn-name")} === ${js(BUILD_NAME)}`, "Demo.build auto-selects Alpha Demo from Client.txt");
      await waitFile(() => typeof progress().selectedBuildId === "string", "progress.json records the auto-selected build");
      await app.evaluate(click("#build-btn"));
      await app.until(`${count("#builds-list li")} === 2`, "both builds are listed");
      expectEqual("the listed builds", await app.evaluate(`[...document.querySelectorAll("#builds-list li .pw-build-main b")].map((b) => b.textContent)`), [BUILD_NAME, POB_NAME]);
      await app.evaluate(click(`#builds-list li:nth-child(2) button`));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === ${js(POB_NAME)}`, "switching to the second build closes the dialog and updates the header");
      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "build dialog re-opens");
      await app.evaluate(click(`#builds-list li:first-child button`));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === ${js(BUILD_NAME)}`, "switching back to Alpha Demo closes the dialog and updates the header");
      await noBanner("select build");
    });

    await check("app: themed titlebar shows Way of Exile, Beta flag, version, live telemetry, and window controls", async () => {
      expectEqual("titlebar brand", await app.evaluate(text(".jx-title")), "Way of Exile");
      expectEqual("titlebar beta flag visible", await app.evaluate(`document.getElementById("title-beta").hidden`), false);
      expectEqual("titlebar version", await app.evaluate(text("#title-ver")), "dev");
      await app.until(`/^\\d+[MG]$/.test(document.querySelector('#telemetry b[data-t="mem"]')?.textContent.trim() ?? "")`, "runtime_stats populates memory", 6000);
      await app.until(`/^\\d+$/.test(document.querySelector('#telemetry b[data-t="fps"]')?.textContent.trim() ?? "")`, "telemetry burst populates FPS", 4000);
      expectTrue("telemetry CPU shows percent", /^\d+%$/.test(await app.evaluate(text('#telemetry b[data-t="cpu"]'))));
      expectTrue("telemetry threads populated", /^\d[\d,]*$/.test(await app.evaluate(text('#telemetry-card dd[data-t="threads"]'))));
      expectEqual("window controls present", await app.evaluate(count(".jx-winctl button")), 3);
      await app.evaluate(`(() => { const b = document.getElementById("telemetry"); b.focus(); b.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); })()`);
      expectEqual("Escape dismisses telemetry tooltip", await app.evaluate(`document.querySelector(".jx-telemetry").dataset.dismissed`), "true");
      await app.evaluate(`(() => { document.getElementById("telemetry").blur(); })()`);
      await noBanner("titlebar");
      noProblems("titlebar");
    });

    await check("app: Compact previews the next gem level without changing the character or guide", async () => {
      await app.until(`document.querySelector("#jx-compact").clientHeight > 0`, "Compact opens for a loaded build");
      expectEqual("compact level", await app.evaluate(text(".jx-gem-level")), "11");
      expectEqual("gear source", await app.evaluate(text("#jx-gear-source")), "Equipped gems unknown");
      await app.evaluate(click(".jx-gem-card:last-child"));
      expectEqual("next skill", await app.evaluate(text(".jx-gem-left b")), "Earthquake");
      await app.evaluate(click(".jx-gem-row summary"));
      expectTrue("support details open", await app.evaluate(`document.querySelector(".jx-gem-compare").clientHeight > 0`));
      await app.evaluate(click(".jx-gem-card:first-child"));
      expectEqual("current skill", await app.evaluate(text(".jx-gem-left b")), "Ice Nova");
      await shot("journey-compact");
      await app.evaluate(click("#jx-timeline-btn"));
      await app.until(`document.querySelector("#jx-tape").clientWidth > 0`, "Timeline opens the full ruler");
    });

    await check("app: Journey shows level 11, Freythorn, XP per hour and the five lanes", async () => {
      await app.until(`${text("#jx-level")} === "11"`, "the level numeral reads 11");
      await app.until(`${text("#jx-zone")} === "Freythorn"`, "the zone reads Freythorn");
      await app.until(`${text("#jx-xph")} !== "-" && ${text("#jx-xph")} !== ""`, "XP per hour is filled in");
      await app.evaluate(`document.querySelector("#xp-percent").value = "12.5"; document.querySelector("#xp-form").requestSubmit()`);
      await app.until(`!document.querySelector('#xp-form [type="button"]').hidden`, "XP field saves a reading");
      await captureWidths("xp-experience", "#xp-form");
      await app.evaluate(click('#xp-form [type="button"]'));
      await app.until(`document.querySelector('#xp-form [type="button"]').hidden`, "Use estimate clears the reading");
      expectEqual("level ticks", await app.evaluate(count("#jx-tape .jx-tick")), 100);
      expectEqual("lane columns", await app.evaluate(`[...document.querySelectorAll("#jx-tape .jx-ln")].map((l) => l.dataset.lane)`), ["areas", "skills", "items", "passives", "time"]);
      expectEqual("lane labels", await app.evaluate(`[...document.querySelectorAll("#jx-tape .jx-lbl .jx-lbl-name")].map((l) => l.textContent.trim())`), ["Areas", "Skills", "Items", "Passives", "Time"]);
      expectEqual("XP/h label", await app.evaluate(`!!([...document.querySelectorAll(".jx-stat-k")].find((l) => l.textContent.trim() === "Estimated XP/h"))`), true);
      expectEqual("active build name", await app.evaluate(text("#build-btn-name")), BUILD_NAME);
      expectEqual("deaths", await app.evaluate(text("#jx-deaths")), "1");
      expectEqual("watcher status", await app.evaluate(text("#watch-status")), "Reading Client.txt");
      expectEqual("top bar stays 44px single row", Math.round(await app.evaluate(`document.querySelector(".jx-top").getBoundingClientRect().height`)), 44);
      expectEqual("bottom bar stays 44px single row", Math.round(await app.evaluate(`document.querySelector(".jx-statusbar").getBoundingClientRect().height`)), 44);
      expectEqual("boxed nav tabs with icons", await app.evaluate(count(".jx-tabs a svg")), 10);
      expectEqual("campaign starts on Journey", await app.evaluate("document.querySelector('.jx-tabs a').dataset.nav"), "journey");
      const gameData = JSON.parse(fs.readFileSync(path.join(REPO, "crates/wayofexile-core/data/poe2_data.json"), "utf8"));
      const partCount = gameData.parts.length;
      const bonusCount = gameData.stops.filter((stop) => stop.reward).length;
      expectEqual(`bottom skyline has ${partCount} parts`, await app.evaluate(count("#sb-skyline i")), partCount);
      expectEqual("bottom skyline shows Act 1", await app.evaluate(text("#sb-part")), "Act 1");
      expectTrue("bottom sparkline XP/h populated", /\/h$/.test(await app.evaluate(text("#sb-xph"))));
      expectTrue("bottom step count populated", /^\d+\/\d+$/.test(await app.evaluate(text("#sb-steps"))));
      expectEqual("bottom status dock has 4 icon buttons", await app.evaluate(count(".jx-sb-dock .jx-dock-btn")), 4);
      expectEqual("bottom dock icons align on one horizontal row", await app.evaluate(`(() => { const b = [...document.querySelectorAll(".jx-sb-dock .jx-dock-btn")].map((el) => Math.round(el.getBoundingClientRect().top)); return new Set(b).size === 1; })()`), true);
      expectTrue("bottom skyline bars have visible height", (await app.evaluate(`document.querySelector("#sb-skyline i")?.getBoundingClientRect().height ?? 0`)) >= 3);
      await app.evaluate(`(() => { const el = document.getElementById("sb-pace"); el.focus(); el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); })()`);
      expectEqual("Escape dismisses statusbar popover", await app.evaluate(`document.getElementById("sb-pace").closest(".jx-pop-wrap").dataset.dismissed`), "true");
      await app.evaluate(`(() => { document.getElementById("sb-pace").blur(); })()`);
      expectTrue("skills lane shows the build's skills", (await app.evaluate(count('#jx-tape [data-lane="skills"] .jx-step'))) >= 2);
      expectTrue("items lane shows the build's weapon", (await app.evaluate(count('#jx-tape [data-lane="items"] .jx-step'))) >= 1);
      expectTrue("passives lane shows the build's passives", (await app.evaluate(count('#jx-tape [data-lane="passives"] .jx-step'))) >= 1);
      expectEqual("broken images", await app.evaluate(`[...document.images].filter((i) => i.getAttribute("src") && i.complete && i.naturalWidth === 0).map((i) => i.getAttribute("src").slice(0, 60))`), []);
      expectEqual("campaign bonuses badge shows 1 missed", await app.evaluate(text("#jx-bonuses-badge")), "1 missed");
      expectTrue("missed Hunting Grounds bonus appears", (await app.evaluate(text("#jx-bonuses-list"))).includes("Hunting Grounds"));
      await app.evaluate(click("#jx-bonuses-all"));
      await app.until(`${count("#jx-bonuses-list li")} === ${bonusCount}`, `Show all lists all ${bonusCount} PoE2 campaign bonuses`);
      const venom = gameData.stops.find((stop) => stop.id === "G3_4");
      expectEqual("the Venom Draught bonus lists its 1.0 options one per line", await app.evaluate(`[...document.querySelectorAll('#jx-bonuses-list li[data-stop-id="G3_4"] .jx-bonus-choices > span')].map((line) => line.textContent)`), venom.choices);
      expectTrue("each Venom Draught option line has its own row", await app.evaluate(`(() => { const lines = [...document.querySelectorAll('#jx-bonuses-list li[data-stop-id="G3_4"] .jx-bonus-choices > span')].map((line) => Math.round(line.getBoundingClientRect().top)); return lines.length === 3 && new Set(lines).size === 3; })()`));
      const bonusOverlap = await app.evaluate(`(() => {
        const items = [...document.querySelectorAll("#jx-bonuses-list > li")].filter((el) => el.getBoundingClientRect().height > 0);
        const bad = [];
        for (let i = 0; i < items.length; i += 1) {
          const li = items[i];
          const lr = li.getBoundingClientRect();
          const hit = li.querySelector(".jx-hit");
          if (hit) {
            const hr = hit.getBoundingClientRect();
            if (hr.top < lr.top - 1 || hr.bottom > lr.bottom + 1) {
              bad.push({ id: li.dataset.stopId, kind: "hit-overflow", lr: [Math.round(lr.top), Math.round(lr.bottom)], hr: [Math.round(hr.top), Math.round(hr.bottom)] });
            }
          }
          if (i + 1 < items.length) {
            const nr = items[i + 1].getBoundingClientRect();
            if (lr.bottom > nr.top + 1) {
              bad.push({ id: li.dataset.stopId, next: items[i + 1].dataset.stopId, kind: "row-overlap", bottom: Math.round(lr.bottom), nextTop: Math.round(nr.top) });
            }
          }
        }
        return bad;
      })()`);
      expectEqual("campaign bonus rows do not overflow or overlap adjacent rows", bonusOverlap, []);
      if (ctx.shots) {
        await app.evaluate(`document.querySelector('#jx-bonuses-list li[data-stop-id="G3_4"]').scrollIntoView({ block: "center" })`);
        await app.screenshot(path.join(ctx.shots, "journey-bonus-choices.png"));
        await app.screenshot(path.join(ctx.shots, "journey-bonuses-fixed.png"));
      }
      expectEqual("Clearfell Cold Resistance auto-detected with Auto badge and overrideable checkbox", await app.evaluate(`(() => { const li = document.querySelector('#jx-bonuses-list li[data-stop-id="G1_2"]'); return Boolean(li && li.querySelector("input").checked && !li.querySelector("input").disabled && li.textContent.includes("Auto")); })()`), true);
      await app.evaluate(click('#jx-bonuses-list li[data-stop-id="G1_11"] input'));
      await waitFile(() => progress().claimedBonuses?.[CHARACTER]?.G1_11 === true, "progress.json records per-character campaign bonus claim");
      await app.until(`${text("#jx-bonuses-badge")} === "2 of ${bonusCount}"`, "claiming missed bonus updates campaign bonuses badge");
      await app.evaluate(click("#jx-bonuses-all"));
      await noBanner("journey");
      noProblems("journey");

      await view("stats");
      await app.until(`${text("#rs-kpis")}.includes("XP/h") && ${text("#rs-split")}.includes("Combat")`, "Stats page renders Overview and Session breakdown");
      expectEqual("Stats top bar stays 44px single row", Math.round(await app.evaluate(`document.querySelector(".jx-top").getBoundingClientRect().height`)), 44);
      expectTrue("Stats loading screens card populated", (await app.evaluate(text("#rs-loads"))).includes("Loading screens"));
      expectTrue("Stats act splits table populated", (await app.evaluate(count("#rs-acts-table tbody tr"))) >= 7);
      expectTrue("Stats level splits table populated", (await app.evaluate(count("#rs-levels-table tbody tr"))) >= 1);
      await shot("stats-campaign");
      await view("journey");
    });

    await check("app: bundled zone, passive tree, and item/gem icons show in Journey with no broken images", async () => {
      const loaded = (selector) => `(() => { const nodes = [...document.querySelectorAll(${js(selector)})]; return nodes.length > 0 && nodes.every((i) => i.complete && i.naturalWidth > 0); })()`;
      await app.until(loaded("#jx-poster:not([hidden])"), "the Journey poster loads");
      expectTrue("the poster is bundled zone art", /art\/zones\/zone-[a-z0-9]+\.webp$/.test(await app.evaluate(`document.getElementById("jx-poster").getAttribute("src")`)));
      await app.until(loaded(".jx-map-part img"), "the act map thumbnails load");
      await app.until(loaded("img.jx-areaart"), "the area art loads");
      const tileLoaded = (lane, title) => `(() => { const step = [...document.querySelectorAll('[data-lane="${lane}"] .jx-step')].find((s) => s.querySelector(".jx-sname")?.textContent.includes(${js(title)})); const img = step?.querySelector("img.jx-ico"); return Boolean(img && img.complete && img.naturalWidth > 0 && img.getAttribute("src")?.startsWith("art/icons/")); })()`;
      await app.until(loaded('[data-lane="passives"] .jx-step img.jx-ico'), "passive tiles show icons cropped from the bundled tree atlas");
      await app.until(tileLoaded("skills", "Ice Nova"), "the Ice Nova tile loads its bundled icon");
      await app.until(tileLoaded("items", "Rattling Sceptre"), "the Rattling Sceptre tile loads its bundled icon");
      await app.until(loaded("#build-btn-art:not([hidden])"), "the ascendancy portrait shows on the build button");
      expectEqual("pending tiles with a cached icon", await app.evaluate(`[...document.querySelectorAll('[data-lane="passives"] .jx-noart[data-art-key]')].length`), 0);
      expectEqual("broken images", await app.evaluate(`[...document.images].filter((i) => i.getAttribute("src") && i.complete && i.naturalWidth === 0).map((i) => i.getAttribute("src").slice(0, 60))`), []);
      expectEqual("no trade2 cache written under art/ggg", fs.existsSync(path.join(home, "art", "ggg")), false);
      expectEqual("no trade2 cache written under art/items", fs.existsSync(path.join(home, "art", "items")), false);
      await noBanner("art");
      noProblems("art");
      await shot("journey-art");
    });

    await check("app: lines appended to Client.txt reach the open window with no Scan click", async () => {
      const at = Date.now();
      fs.appendFileSync(fx.clientTxt, appendedLog(at, { notice: false }));
      await app.until(`${text("#jx-level")} === "12" && ${text("#jx-zone")} === "Ogham Farmlands"`, "the window updates to level 12 in Ogham Farmlands", 6000);
      await app.until(`${text("#m-log")} === ${js(stamp(at + 4000).slice(11))}`, "the header shows the time of the last log line as the log wrote it");
      await noBanner("live update");
      noWindowOnDesktopInUse("live update");
    });

    await check("app: ticking a due step lowers the due count and is saved in progress.json", async () => {
      const due = async () => Number((await app.evaluate(text("#jx-donow-n"))) || 0);
      const before = await due();
      expectTrue(`there are due steps (${before})`, before >= 2);
      await app.evaluate(click("#jx-donow .jx-mini .jx-cb input"));
      await app.until(`Number(${text("#jx-donow-n")} || 0) === ${before - 1}`, "the due count drops by one");
      expectEqual("one step saved as ticked", progress().tickedStepIds.length >= 1, true);
      const ticked = progress().tickedStepIds.length;
      await app.evaluate(click("#tick-all"));
      await app.until(`${text("#jx-donow-n")} === "" && ${count("#jx-donow .jx-mini")} === 0`, "Tick all clears the due list");
      expectTrue(`Tick all saved more steps (${ticked} before)`, progress().tickedStepIds.length > ticked);
      await noBanner("ticks");
      noProblems("ticks");
      await shot("journey");
    });

    await check("app: the Overlay view opens, auto-hides on focus loss, manages hotkeys, and shows transient Ctrl+C item grade toasts", async () => {
      await view("overlay");
      const migratedState = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const screen = migratedState.overlayScreen;
      expectTrue(`app_state reports overlayScreen (saw ${JSON.stringify(screen)})`, screen && screen.width > 0 && screen.height > 0);
      const smallerWindowed = screen.width > 1920 || screen.height > 1080;
      expectEqual("legacy xprisk migration respects windowed fixture resolution", migratedState.overlay?.widgets?.xprisk?.autoFit, !smallerWindowed);
      if (smallerWindowed) {
        expectEqual("windowed legacy xprisk keeps saved width", migratedState.overlay?.widgets?.xprisk?.width, 55.23);
        expectEqual("windowed legacy xprisk keeps saved x", migratedState.overlay?.widgets?.xprisk?.x, 49.71);
      } else {
        expectEqual("full-monitor legacy xprisk clears width", migratedState.overlay?.widgets?.xprisk?.width, undefined);
      }
      expectEqual("other widgets keep saved positions during xprisk migration", migratedState.overlay?.widgets?.where?.x, 2.5);
      if (smallerWindowed) {
        await app.evaluate(click("#ov-xprisk-fit"));
        await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar switches windowed legacy xprisk to automatic");
      }
      const expFitW = Math.round(Math.min(100, ((screen.height * XP_BAR_WIDTH) / screen.width) * 100) * 100) / 100;
      await app.until(`document.getElementById("ov-xprisk-width-out").textContent === "${expFitW}% (auto)"`, `settings readout shows overlayScreen width ${expFitW}% (auto)`, 5000);
      const stageRiskW = await app.evaluate(`Number(document.querySelector('#pw-stage [data-widget="xprisk"]').style.getPropertyValue('--w'))`);
      expectTrue(`preview xprisk width matches overlayScreen (${stageRiskW} vs ${expFitW})`, Math.abs(stageRiskW - expFitW) <= 0.05);
      await app.evaluate(`document.getElementById("ov-xprisk-width").focus(); true`);
      await app.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 });
      await app.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 });
      await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === false && typeof overlayFile().widgets?.xprisk?.width === "number", "one ArrowLeft on width slider saves manual width");
      const arrowSaved = overlayFile().widgets.xprisk;
      expectTrue(`one ArrowLeft saves width near ${expFitW}% (saw ${arrowSaved.width}%)`, Math.abs(arrowSaved.width - expFitW) <= 1.0);
      await app.evaluate(click("#ov-xprisk-fit"));
      await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar restores autoFit after ArrowLeft check");

      const readyPreview = async () => {
        await app.evaluate("document.querySelector('#pw-stage [data-widget=xprisk] .pw-xprisk-track').scrollIntoView({block:'center',behavior:'instant'})");
        await app.until("(() => { const el=document.querySelector('#pw-stage [data-widget=xprisk] .pw-xprisk-track'); const r=el.getBoundingClientRect(); return el.closest('[data-widget]').contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)); })()", "XP preview is ready to drag");
      };
      await readyPreview();
      const stageBefore2px = await app.evaluate(`(() => { const r = document.querySelector('#pw-stage [data-widget="xprisk"] .pw-xprisk-track').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: stageBefore2px.x, y: stageBefore2px.y, button: "left", clickCount: 1 });
      await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: stageBefore2px.x + 2, y: stageBefore2px.y, button: "left", buttons: 1 });
      await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: stageBefore2px.x + 2, y: stageBefore2px.y, button: "left", clickCount: 1 });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expectEqual("2 px preview drag keeps autoFit true", overlayFile().widgets?.xprisk?.autoFit, true);
      expectEqual("2 px preview drag does not save width", overlayFile().widgets?.xprisk?.width, undefined);

      const previewPress = { ...stageBefore2px, button: "left", clickCount: 1 };
      await app.send("Input.dispatchMouseEvent", { ...previewPress, type: "mousePressed" });
      await app.send("Input.dispatchMouseEvent", { ...previewPress, type: "mouseMoved", y: previewPress.y - 8, buttons: 1 });
      const movingPreview = '!!document.querySelector("#pw-stage [data-widget=xprisk][data-dragging]")';
      await app.until(movingPreview, "moving the preview before leaving Overlay");
      await view("journey");
      expectEqual("leaving Overlay ends the preview drag before release", await app.evaluate(movingPreview), false);
      await app.send("Input.dispatchMouseEvent", { ...previewPress, type: "mouseReleased", y: previewPress.y - 8 });
      await view("overlay");
      await readyPreview();
      expectEqual("leaving the preview keeps automatic fit", overlayFile().widgets.xprisk.autoFit, true);

      expectEqual("snap grid defaults on for preview move check", overlayFile().snapGrid, true);
      const stageMoveStart = await app.evaluate(`(() => {
        const stage = document.getElementById("pw-stage").getBoundingClientRect();
        const widget = document.querySelector('#pw-stage [data-widget="xprisk"]');
        const r = widget.querySelector(".pw-xprisk-track").getBoundingClientRect();
        return {
          x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
          sh: stage.height, curY: (widget.getBoundingClientRect().bottom - stage.top) * 100 / stage.height,
        };
      })()`);
      await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: stageMoveStart.x, y: stageMoveStart.y, button: "left", clickCount: 1 });
      await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: stageMoveStart.x, y: stageMoveStart.y - 6, button: "left", buttons: 1 });
      await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: stageMoveStart.x, y: stageMoveStart.y - 6, button: "left", clickCount: 1 });
      await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === false, "6 px preview move turns autoFit false");
      const previewMoved = overlayFile().widgets.xprisk;
      expectEqual("move starting from automatic stores no width", previewMoved.width, undefined);
      const expStageY = stageMoveStart.curY - (6 / stageMoveStart.sh) * 100;
      expectTrue(`6 px preview move with snap on does not jump to grid (${previewMoved.y} vs ${expStageY.toFixed(2)})`, Math.abs(previewMoved.y - expStageY) <= 0.25);
      await app.until(`!document.getElementById("ov-xprisk-fit").disabled`, "Fit to game bar enables after preview move", 5000);
      await app.evaluate(click("#ov-xprisk-fit"));
      await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar restores autoFit after preview move check");
      expectEqual("vendor town-only toggle defaults on", await app.evaluate(`document.getElementById("ov-vendor-town").checked`), true);
      expectEqual("vendor auto-copy defaults off", await app.evaluate(`document.getElementById("ov-vendor-autocopy").checked`), false);
      expectEqual("auto-hide unfocused defaults on", await app.evaluate(`document.getElementById("ov-autohide").checked`), true);
      expectEqual("transient item toast defaults on", await app.evaluate(`document.getElementById("ov-item-toast").checked`), true);
      expectEqual("toggle overlay hotkey defaults off", await app.evaluate(`document.getElementById("ov-hk-toggleOverlay-on").checked`), false);
      await app.evaluate(click("#ov-hk-toggleOverlay-on"));
      await waitFile(() => overlayFile().hotkeys?.toggleOverlay === "Ctrl+Shift+O", "overlay.json records toggleOverlay hotkey");
      await app.evaluate(click("#ov-hk-toggleOverlay-on"));
      await waitFile(() => overlayFile().hotkeys?.toggleOverlay == null, "overlay.json clears toggleOverlay hotkey");
      await app.evaluate(click("#ov-visible"));
      await app.until(`document.getElementById("ov-visible").checked`, "Show Overlay stays on");
      await waitFile(() => overlayFile().visible === true, "overlay.json records visible");
      await waitFile(() => overlayFile().fontScale === 75 && overlayFile().fittedHeight > 0 && overlayFile().fittedHeight <= 1080, "first show fits the overlay to the game's 1080p config resolution (75% font)");
      const overlay = await readyOverlay(app, 12);
      try {
        await overlay.until(`document.querySelector('#hud [data-widget="vendor"]').hidden === true`, "vendor overlay stays hidden outside town");
        expectEqual("xprisk overlay stays hidden outside edit mode during campaign", await overlay.evaluate(`document.querySelector('#hud [data-widget="xprisk"]').hidden`), true);
        expectEqual("no overlay widget sits in the middle of the screen", await overlay.evaluate(WIDGETS_IN_SCREEN_CENTRE), []);

        const focused = await app.evaluate('window.__TAURI__.core.invoke("app_state")');
        const focusLoss = logWriter();
        focusLoss.at(Date.now() + 500, "[WINDOW] Lost focus");
        fs.appendFileSync(fx.clientTxt, focusLoss.text());
        await overlay.until(`document.body.hidden === true`, "overlay hides when PoE2 loses focus", 8000);
        await app.evaluate(`window.__TAURI__.event.emit("wayofexile:state", ${js(focused)})`);
        await sleep(120);
        expectTrue("an older focused state cannot reopen the overlay", await overlay.evaluate("document.body.hidden"));

        await app.evaluate(click("#ov-edit"));
        await waitFile(() => overlayFile().editMode === true, "overlay.json records edit mode");
        await overlay.until(`document.body.hidden === false && document.body.dataset.edit === "true" && document.getElementById("edit-bar").hidden === false`, "overlay reappears in edit mode even while unfocused");
        expectEqual("vendor overlay shows in edit mode for placement", await overlay.evaluate(`document.querySelector('#hud [data-widget="vendor"]').hidden`), false);
        expectEqual("xprisk overlay shows in edit mode with 19 segment dividers (20 segments)", await overlay.evaluate(`(() => { const n = document.querySelector('#hud [data-widget="xprisk"]'); const ticks = [...n.querySelectorAll('.pw-xprisk-tick')]; return !n.hidden && ticks.length === 19 && ticks.every((t, i) => t.style.left === ((i + 1) * 5) + '%'); })()`), true);
        expectEqual("xprisk edit align text reflects 20 segments (10% = 2 segments)", await overlay.evaluate(`document.querySelector('#hud [data-widget="xprisk"] .pw-xprisk-tag').textContent.includes('10% = 2 segments')`), true);
        expectEqual("no overlay widget sits in the middle of the screen in edit mode, with every widget shown", await overlay.evaluate(WIDGETS_IN_SCREEN_CENTRE), []);
        expectTrue("overlay widgets are drawn", (await overlay.evaluate(count("#hud .pw-widget:not([hidden])"))) >= 2);
        expectEqual("the overlay XP widget shows the level", await overlay.evaluate(`document.querySelector('#hud [data-widget="xp"] .pw-xp-level').textContent`), "12");
        expectEqual("the overlay XP widget hides .pw-xp-lost when session XP lost is 0", await overlay.evaluate(`document.querySelector('#hud [data-widget="xp"] .pw-xp-lost')`), null);
        const realOvSize = await overlay.evaluate(`({ w: window.innerWidth, h: window.innerHeight })`);
        expectEqual("overlayScreen matches real overlay window size", { w: screen.width, h: screen.height }, realOvSize);
        const xpBeforeJitter = overlayFile().widgets.xp;
        const xpPt = await overlay.evaluate(`(() => { const r = document.querySelector('#hud [data-widget="xp"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        await overlay.send("Input.dispatchMouseEvent", { type: "mousePressed", x: xpPt.x, y: xpPt.y, button: "left", clickCount: 1 });
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: xpPt.x + 1, y: xpPt.y + 1, button: "left", buttons: 1 });
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: xpPt.x + 1, y: xpPt.y + 1, button: "left", clickCount: 1 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expectEqual("1 px click jitter on xp widget does not move it", [overlayFile().widgets.xp.x, overlayFile().widgets.xp.y], [xpBeforeJitter.x, xpBeforeJitter.y]);

        const setOpacity = async (opacity, base = overlayFile()) => {
          const config = { ...base, opacity };
          await app.evaluate(`window.__TAURI__.core.invoke("set_overlay_config", ${js({ config, base })})`);
          await overlay.until(`Number(document.querySelector("#hud").style.getPropertyValue("--alpha")) === ${opacity / 100}`, "overlay applies opacity " + opacity);
        };
        const riskPt = await overlay.evaluate(`(() => { const n = document.querySelector('#hud [data-widget="xprisk"]'); const r = n.querySelector('.pw-xprisk-track').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, curX: Number(n.style.getPropertyValue('--x')), curY: Number(n.style.getPropertyValue('--y')), w: window.innerWidth, h: window.innerHeight }; })()`);
        await overlay.send("Input.dispatchMouseEvent", { type: "mousePressed", x: riskPt.x, y: riskPt.y, button: "left", clickCount: 1 });
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: riskPt.x + 1, y: riskPt.y, button: "left", buttons: 1 });
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: riskPt.x + 1, y: riskPt.y, button: "left", clickCount: 1 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expectEqual("1 px click jitter on xprisk keeps autoFit true", overlayFile().widgets?.xprisk?.autoFit, true);
        expectEqual("1 px click jitter on xprisk saves no width", overlayFile().widgets?.xprisk?.width, undefined);

        const setExperience = (percent) => app.evaluate(`window.__TAURI__.core.invoke("set_experience", {character: ${js(CHARACTER)}, level: 12, percent: ${percent}})`);
        const markerPercent = 'parseFloat(document.querySelector("#hud .pw-xprisk-value")?.style.left)';
        const savedBar = overlayFile().widgets.xprisk;
        const restored = [];
        for (const lock of [true, false]) {
          const initial = lock ? 30 : 20;
          await setExperience(initial);
          await overlay.until(`Math.abs(${markerPercent} - ${initial}) < 0.1`, "initial XP before interrupted drag");
          const press = { x: riskPt.x, y: riskPt.y, button: "left", clickCount: 1 };
          await overlay.send("Input.dispatchMouseEvent", { ...press, type: "mousePressed" });
          if (!lock) {
            await overlay.send("Input.dispatchMouseEvent", { ...press, type: "mouseMoved", buttons: 1, x: press.x + 8 });
            await overlay.until('!!document.querySelector("#hud [data-widget=xprisk][data-dragging]")', "moving before hiding");
          }
          await setExperience(lock ? 55 : 70);
          const toggle = lock ? () => app.evaluate(click("#ov-edit")) : setOverlayVisible;
          await toggle(false);
          await overlay.until("document.body.hidden", "overlay hides before pointer release");
          await toggle(true);
          await overlay.until('!document.body.hidden && document.body.dataset.edit === "true"', "overlay returns without mouse input");
          restored.push(Math.round(await overlay.evaluate(markerPercent)));
          await overlay.send("Input.dispatchMouseEvent", { ...press, type: "mouseReleased" });
        }
        expectEqual("locking or hiding during a press restores current XP before another mouse event", restored, [55, 70]);
        expectEqual("cancelling a drag keeps the saved placement", overlayFile().widgets.xprisk, savedBar);

        await overlay.send("Input.dispatchMouseEvent", { type: "mousePressed", x: riskPt.x, y: riskPt.y, button: "left", clickCount: 1 });
        await setOpacity(11);
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: riskPt.x + 7, y: riskPt.y - 7, button: "left", buttons: 1 });
        await setOpacity(12);
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: riskPt.x + 7, y: riskPt.y - 7, button: "left", clickCount: 1 });
        await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === false, "7 px precise xprisk move saves with snap on");
        const movedRisk = overlayFile().widgets.xprisk;
        expectEqual("overlay move from automatic saves no width", movedRisk.width, undefined);
        const expMovedX = riskPt.curX + (7 / riskPt.w) * 100;
        const expMovedY = riskPt.curY - (7 / riskPt.h) * 100;
        expectTrue(`precise xprisk move with snap on skips 20 px grid (x=${movedRisk.x} vs ${expMovedX.toFixed(2)}, y=${movedRisk.y} vs ${expMovedY.toFixed(2)})`, Math.abs(movedRisk.x - expMovedX) <= 0.15 && Math.abs(movedRisk.y - expMovedY) <= 0.15);
        for (const percent of [95, 99.9]) {
          await setExperience(percent);
          await overlay.until(`Math.abs(${markerPercent} - ${percent}) < 0.1`, "XP marker at " + percent);
          expectEqual("marker and right handle reachable at " + percent, await overlay.evaluate(`(() => {
            const reachable = (selector, atEnd = false) => {
              const node = document.querySelector("#hud " + selector);
              const r = node.getBoundingClientRect();
              const x = atEnd ? node.parentElement.getBoundingClientRect().right : r.left + r.width / 2;
              return node.contains(document.elementFromPoint(x, r.top + r.height / 2));
            };
            return reachable('.pw-xprisk-value') && reachable('.pw-xprisk-handle[data-side="right"]')
              && (${percent} === 95 || reachable('.pw-xprisk-value', true));
          })()`), true);
        }
        await app.until(`!document.getElementById("ov-xprisk-fit").disabled`, "Fit to game bar enables after overlay move", 5000);
        await app.evaluate(click("#ov-xprisk-fit"));
        await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar restores autoFit after precise move");
        await overlay.until(`(() => {
          const bar = document.querySelector('#hud [data-widget="xprisk"]');
          const r = bar.querySelector(".pw-xprisk-track").getBoundingClientRect();
          return Math.abs(Number(bar.style.getPropertyValue("--x")) - ${riskPt.curX}) < 0.05
            && Math.abs(r.left + r.width / 2 - ${riskPt.x}) < 0.5
            && Math.abs(r.top + r.height / 2 - ${riskPt.y}) < 0.5;
        })()`, "Fit to game bar returns the visible track to its original position", 5000);

        const beforeResize = overlayFile();

        const handlePt = await overlay.evaluate(`(() => { const n = document.querySelector('#hud [data-widget="xprisk"]'); const r = n.querySelector('.pw-xprisk-handle[data-side="right"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, curW: Number(n.style.getPropertyValue('--w')), vw: window.innerWidth }; })()`);
        await overlay.send("Input.dispatchMouseEvent", { type: "mousePressed", x: handlePt.x, y: handlePt.y, button: "left", clickCount: 1 });
        await setOpacity(21);
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: handlePt.x + 6, y: handlePt.y, button: "left", buttons: 1 });
        await setOpacity(22);
        await overlay.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: handlePt.x + 6, y: handlePt.y, button: "left", clickCount: 1 });
        await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === false && typeof overlayFile().widgets?.xprisk?.width === "number", "6 px precise xprisk resize saves with snap on");
        const resizedRisk = overlayFile().widgets.xprisk;
        expectEqual("the overlay resize keeps the main window edit", overlayFile().opacity, 22);
        await setOpacity(37, beforeResize);
        expectEqual("a pending main window save applies its own change", overlayFile().opacity, 37);
        expectEqual("a pending main window save keeps the overlay resize", overlayFile().widgets.xprisk, resizedRisk);
        await setOpacity(0);
        const expResizeW = handlePt.curW + ((6 * 2) / handlePt.vw) * 100;
        expectTrue(`precise xprisk resize with snap on skips 20 px grid (w=${resizedRisk.width} vs ${expResizeW.toFixed(2)})`, Math.abs(resizedRisk.width - expResizeW) <= 0.15);
        await app.until(`!document.getElementById("ov-xprisk-fit").disabled`, "Fit to game bar enables after overlay resize", 5000);
        await app.evaluate(click("#ov-xprisk-fit"));
        await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar restores autoFit after precise resize");

        try {
          const sizes = [
            [3440, 1440],
            [2560, 1440],
            [1920, 1080],
            [1920, 1200],
            [1280, 720],
            [1440, 1080],
            [1280, 1024],
            [1536, 864, 1.25],
            [1280, 720, 1.5],
          ];
          for (const [vw, vh, scale = 1] of sizes) {
            const expW = Math.min(vw, vh * XP_BAR_WIDTH);
            const expH = vh * (XP_BAR.height / XP_BAR.designHeight);
            const expCenterY = vh - vh * (XP_BAR.centerFromBottom / XP_BAR.designHeight);
            const expCenterX = Math.min(vw - expW / 2, Math.max(expW / 2, vw / 2 + vh * XP_BAR_OFFSET));
            const expLeft = expCenterX - expW / 2;
            const expRight = expCenterX + expW / 2;
            const expTop = expCenterY - expH / 2;
            const expBottom = expCenterY + expH / 2;
            const tol = 2;
            await overlay.send("Emulation.setDeviceMetricsOverride", { width: vw, height: vh, deviceScaleFactor: scale, mobile: false });
            expectEqual("XP pixel scale", await overlay.evaluate("devicePixelRatio"), scale);
            await overlay.until(`(() => { const r = document.querySelector('#hud [data-widget="xprisk"] .pw-xprisk-track').getBoundingClientRect(); return window.innerWidth === ${vw} && window.innerHeight === ${vh} && Math.abs(r.width - ${expW}) <= ${tol} && Math.abs(r.height - ${expH}) <= 1; })()`, `overlay refits xprisk to ${vw}x${vh}`, 5000);
            const geo = await overlay.evaluate(`(() => {
              const track = document.querySelector('#hud [data-widget="xprisk"] .pw-xprisk-track');
              const band = track.querySelector('.pw-xprisk-band');
              const r = track.getBoundingClientRect();
              const ticks = [...track.querySelectorAll('.pw-xprisk-tick')].map((el) => {
                const tr = el.getBoundingClientRect();
                return tr.left + tr.width / 2;
              });
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, ticks, bandBoxSizing: getComputedStyle(band).boxSizing };
            })()`);
            expectTrue(`xprisk ${vw}x${vh} fits screen (left=${geo.left}, right=${geo.right})`, geo.left >= -0.5 && geo.right <= vw + 0.5);
            expectTrue(`xprisk ${vw}x${vh} rect matches expected (saw ${JSON.stringify({ l: geo.left, r: geo.right, t: geo.top, b: geo.bottom, w: geo.width, h: geo.height })}, want ${JSON.stringify({ l: expLeft, r: expRight, t: expTop, b: expBottom, w: expW, h: expH })})`,
              Math.abs(geo.left - expLeft) <= tol
              && Math.abs(geo.right - expRight) <= tol
              && Math.abs(geo.top - expTop) <= tol
              && Math.abs(geo.bottom - expBottom) <= tol
              && Math.abs(geo.width - expW) <= tol
              && Math.abs(geo.height - expH) <= 1);
            expectEqual(`xprisk ${vw}x${vh} band uses border-box`, geo.bandBoxSizing, "border-box");
            expectEqual(`xprisk ${vw}x${vh} has 19 ticks`, geo.ticks.length, 19);
            const maxTickErr = Math.max(...geo.ticks.map((tx, i) => Math.abs(tx - (expLeft + ((i + 1) / 20) * expW))));
            expectTrue(`xprisk ${vw}x${vh} 19 ticks match 5% positions (maxErr=${maxTickErr.toFixed(2)}px)`, maxTickErr <= 1.5);
            if (scale !== 1 || vh === 1440 || vw === 1920 && vh === 1080) await dragExperience({ overlay, scale, vw, vh, expLeft, expW, shots: ctx.shots, overlayFile, progress, waitFile, expectEqual, setOpacity });
          }
          await overlay.send("Emulation.setDeviceMetricsOverride", { width: 3440, height: 1440, deviceScaleFactor: 1, mobile: false });
          await overlay.until(`window.innerWidth === 3440 && window.innerHeight === 1440`, "overlay viewport at 3440x1440 for fontScale check", 5000);
          await app.evaluate(`(() => { const el = document.getElementById("ov-font-scale"); el.value = "150"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
          await waitFile(() => overlayFile().fontScale === 150, "overlay.json saves fontScale 150");
          await overlay.until(`document.getElementById("hud").style.getPropertyValue("--ov-scale") === "1.5"`, "overlay applies 150% font scale", 5000);
          const scaledHeight = await overlay.evaluate(`document.querySelector('#hud [data-widget="xprisk"] .pw-xprisk-track').getBoundingClientRect().height`);
          expectTrue(`xprisk band height ignores fontScale at 150% (saw ${scaledHeight}px, want ~7px)`, Math.abs(scaledHeight - 7) <= 0.5);
          await app.evaluate(`(() => { const el = document.getElementById("ov-font-scale"); el.value = "75"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
          await waitFile(() => overlayFile().fontScale === 75, "overlay.json restores fontScale 75");
        } finally {
          await overlay.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
        }
        await app.evaluate(`(() => { const el = document.getElementById("ov-xprisk-width"); el.value = "42"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
        await waitFile(() => overlayFile().widgets?.xprisk?.width === 42 && overlayFile().widgets?.xprisk?.autoFit === false, "overlay.json persists manual xprisk width with autoFit false");
        await app.until(`!document.getElementById("ov-xprisk-fit").disabled`, "Fit to game bar button enables when manual");
        await app.evaluate(click("#ov-xprisk-fit"));
        await waitFile(() => overlayFile().widgets?.xprisk?.autoFit === true && overlayFile().widgets?.xprisk?.width == null, "Fit to game bar restores autoFit true and clears width");
        await app.until(`document.getElementById("ov-xprisk-fit").disabled`, "Fit to game bar button disables when auto");
        await app.evaluate(click("#ov-edit"));
        await waitFile(() => overlayFile().editMode === false, "overlay.json records edit mode off");
        await overlay.until(`document.body.dataset.edit === "false" && document.body.hidden`, "the unfocused overlay hides again after leaving edit mode");

        const focusGain = logWriter();
        focusGain.at(Date.now() + 1000, "[WINDOW] Gained focus");
        fs.appendFileSync(fx.clientTxt, focusGain.text());
        await overlay.until(`document.body.hidden === false`, "overlay reappears when PoE2 regains focus", 8000);

        await app.evaluate(click('#ov-toggles input[data-widget="item"]'));
        await waitFile(() => overlayFile().widgets?.item?.enabled === false, "item widget disabled");
        await overlay.until(`!document.body.hidden && document.querySelector('#hud [data-widget="item"]').hidden`, "the visible overlay hides the item widget");
        await app.evaluate(`window.__TAURI__.core.invoke("grade_item_text", { raw: ${js(ITEM_TEXT)} })`);
        await overlay.until(`document.getElementById("ov-toast").hidden === false && document.getElementById("ov-toast").textContent.includes("Dread Song")`, "transient item grade toast shows when item widget is off", 6000);
        await app.evaluate(click('#ov-toggles input[data-widget="item"]'));
        await waitFile(() => overlayFile().widgets?.item?.enabled === true, "item widget re-enabled");
        await overlay.until(`document.getElementById("ov-toast").hidden === true`, "enabling item widget clears transient toast");

        await shot("overlay");
        if (ctx.shots) await overlay.screenshot(path.join(ctx.shots, "overlay-window.png"));
        expectEqual("overlay page problems", overlay.problems, []);
        await app.evaluate(click("#ov-visible"));
        await waitFile(() => overlayFile().visible === false, "overlay.json records hidden", 10_000);
        await app.until(`document.getElementById("ov-visible").checked === false`, "Show Overlay switch updates off", 5000);
        await overlay.until(`document.body.hidden === true`, "the overlay page hides");
      } finally {
        overlay.detach();
      }
      await noBanner("overlay");
      noProblems("overlay");
      noWindowOnDesktopInUse("overlay");
    });

    if (!builds) {
      const appendLog = (body) => {
        const log = logWriter();
        log.at(Date.now() + 500, body);
        fs.appendFileSync(fx.clientTxt, log.text());
      };
      await readXpBarChecks({ app, appExe: ctx.appExe, home, appendLog, check, expectEqual, expectTrue, waitFile });
    }

    await check("app: leveling up shows the route from the last allocated passive to the next build passive in an overlay card", async () => {
      await setOverlayVisible(true);
      expectEqual("next passive widget defaults on", await app.evaluate(`document.querySelector('#ov-toggles input[data-widget="passive"]').checked`), true);
      expectEqual("upcoming gems shown defaults to 4", await app.evaluate(`document.getElementById("ov-gem-count").value`), "4");
      expectEqual("campaign bonus widget defaults on", await app.evaluate(`document.querySelector('#ov-toggles input[data-widget="bonus"]').checked`), true);
      const overlay = await readyOverlay(app, 12);
      try {
        await overlay.until(`document.querySelector('[data-widget="passive"]').hidden === true`, "the next passive card from the earlier level 12 line ends after its 11.6 s hold, before this level-up", 15_000);
        expectEqual("the gem strip shows the level 13 gem as upcoming with its level and one linked support", await overlay.evaluate(`[...document.querySelectorAll('[data-widget="gems"] .pw-step')].filter((li) => li.dataset.due === "false").map((li) => [li.getAttribute("aria-label"), li.closest(".pw-gem-tip").querySelector(".pw-tip-head").textContent, li.querySelectorAll(".pw-support").length])`), [["Earthquake", "Gems · Level 13", 1]]);
        await overlay.until(`Boolean(document.querySelector('[data-widget="gems"] .pw-step[aria-label="Earthquake"] .pw-socket img')?.naturalWidth)`, "the gem strip shows the Earthquake gem icon", 10_000);
        const hover = await overlay.evaluate(`(() => {
          const tile = document.querySelector('[data-widget="gems"] .pw-step[aria-label="Earthquake"] .pw-socket:not(.pw-socket-old)').getBoundingClientRect();
          const tip = document.getElementById("ov-tip");
          document.dispatchEvent(new MouseEvent("mousemove", { clientX: tile.x + tile.width / 2, clientY: tile.y + tile.height / 2 }));
          const over = { shown: !tip.hidden, text: tip.textContent };
          document.dispatchEvent(new MouseEvent("mousemove", { clientX: 1, clientY: 1 }));
          return { over, awayShown: !tip.hidden };
        })()`);
        expectTrue("hovering the Earthquake tile shows its tooltip with the linked support", hover.over.shown && hover.over.text.includes("Compressed Duration I"));
        expectEqual("moving the cursor away hides the tooltip", hover.awayShown, false);
        const levelUp = logWriter();
        levelUp.at(Date.now() + 500, `: ${CHARACTER} (${CLASS}) is now level 13`);
        fs.appendFileSync(fx.clientTxt, levelUp.text());
        await overlay.until(`document.querySelector('[data-widget="passive"]').hidden === false`, "a level-up shows the next passive at the screen edge", 10_000);
        expectEqual("next point is the first step on the real tree route", await overlay.evaluate(text("#lvl-next")), "Armour");
        expectEqual("the passive chain ends on the next node", await overlay.evaluate(`[...document.querySelectorAll(".pw-pass-node")].map((node) => node.dataset.state).at(-1)`), "next");
        await overlay.until(`[...document.querySelectorAll(".pw-pass-node img")].every((img) => img.naturalWidth > 0)`, "the passive chain draws real tree art", 10_000);
        expectEqual("no overlay widget sits in the middle of the screen during a level-up", await overlay.evaluate(WIDGETS_IN_SCREEN_CENTRE), []);
        expectEqual("the same level-up animates Earthquake into the gem strip as due", await overlay.evaluate(`(() => { const li = document.querySelector('[data-widget="gems"] .pw-step[aria-label="Earthquake"]'); return [li?.dataset.due, li?.hasAttribute("data-fresh")]; })()`), ["true", true]);
        if (ctx.shots) await capturePassive(overlay, ctx.shots, "overlay-level-card.png");
        const taken = logWriter();
        taken.at(Date.now() + 500, "Successfully allocated passive skill id: armour7, name: Armour");
        fs.appendFileSync(fx.clientTxt, taken.text());
        await overlay.until(`document.querySelector('[data-widget="passive"]').hidden === true`, "allocating the suggested passive hides the next passive before its 10 s hold ends", 5_000);
        await app.evaluate(click('#jx-donow input[aria-label="Tick Earthquake"]'));
        await overlay.until(`![...document.querySelectorAll('[data-widget="gems"] .pw-step')].some((li) => li.getAttribute("aria-label") === "Earthquake")`, "the gem strip drops the ticked gem");

        expectEqual("no bonus reminder before entering a bonus zone", await overlay.evaluate(`document.querySelector('[data-widget="bonus"]').hidden`), true);
        expectEqual("the zone widget starts off", await app.evaluate(`document.querySelector('#ov-toggles input[data-widget="where"]').checked`), false);
        await app.evaluate(click('#ov-toggles input[data-widget="where"]'));
        await waitFile(() => overlayFile().widgets?.where?.enabled === true, "overlay.json records the zone widget on");
        await setOverlayVisible(false);
        await overlay.until(`document.body.hidden === true`, "the overlay hides");
        const manor = logWriter();
        areaLines(manor, Date.now() + 500, "G1_15", 15);
        fs.appendFileSync(fx.clientTxt, manor.text());
        await overlay.until(`${text('[data-widget="where"] .pw-body')}.includes("Ogham Manor")`, "the hidden overlay learns about Ogham Manor", 10_000);
        const manorStop = JSON.parse(fs.readFileSync(path.join(REPO, "crates/wayofexile-core/data/poe2_data.json"), "utf8")).stops.find((stop) => stop.id === "G1_15");
        expectEqual("the zone widget says whether Ogham Manor has a waypoint", (await overlay.evaluate(text('[data-widget="where"] .pw-body'))).includes("Waypoint"), manorStop.waypoint);
        expectEqual("no bonus reminder while the overlay is off", await overlay.evaluate(`document.querySelector('[data-widget="bonus"]').hidden`), true);
        await setOverlayVisible(true);
        await overlay.until(`document.body.hidden === false && document.querySelector('[data-widget="bonus"]').hidden === false`, "turning the overlay back on in Ogham Manor shows the held campaign bonus reminder", 10_000);
        expectEqual("bonus reminder names the reward", await overlay.evaluate(text("#bonus-reward")), "+20 maximum Life");
        expectEqual("bonus reminder names its source", await overlay.evaluate(text("#bonus-how")), "Count Geonor");
        if (ctx.shots) await overlay.screenshot(path.join(ctx.shots, "overlay-zone-bonus.png"));
        const earned = logWriter();
        earned.at(Date.now() + 500, `: ${CHARACTER} has received +20 to maximum Life.`);
        fs.appendFileSync(fx.clientTxt, earned.text());
        await overlay.until(`document.querySelector('[data-widget="bonus"]').hidden === true`, "earning the bonus closes the reminder", 10_000);

        const pickBuild = async (name) => {
          await app.evaluate(click("#build-btn"));
          await app.until(`document.getElementById("builds").open`, "the build dialog opens");
          await app.evaluate(`(() => { [...document.querySelectorAll("#builds-list li")].find((li) => li.querySelector(".pw-build-main b")?.textContent === ${js(name)}).querySelector("button").click(); return true; })()`);
          await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === ${js(name)}`, `${name} becomes the active build`);
        };
        await pickBuild(POB_NAME);
        const choiceLevel = logWriter();
        choiceLevel.at(Date.now() + 500, `: ${CHARACTER} (${CLASS}) is now level 14`);
        fs.appendFileSync(fx.clientTxt, choiceLevel.text());
        await overlay.until(`document.querySelector('[data-widget="passive"]').hidden === false && ${text("#lvl-next")} === "Attribute: Dexterity"`, "the next level-up shows the PoB2 build's chosen attribute as the next passive", 10_000);
        expectTrue("the PoB2 chain starts from the allocated path", (await overlay.evaluate(`[...document.querySelectorAll(".pw-pass-node")].map((node) => node.dataset.state)`)).includes("current"));
        if (ctx.shots) await capturePassive(overlay, ctx.shots, "overlay-level-card-choice.png");
        await pickBuild(BUILD_NAME);
        expectEqual("overlay page problems", overlay.problems, []);
      } finally {
        overlay.detach();
      }
      await setOverlayVisible(false);
      await noBanner("level card");
      noProblems("level card");
    });

    await check("app: Vetting shows seen signals, grades pasted item text and exports the report", async () => {
      await view("vetting");
      for (const label of ["Area generation", "Character level-up", "Passive allocation"]) {
        const badge = await app.evaluate(`(() => { const a = [...document.querySelectorAll("#vt-grid .pw-signal")].find((s) => s.querySelector("h3").textContent.trim() === ${js(label)}); return a ? a.querySelector(".sd-badge").textContent.trim() : null; })()`);
        expectTrue(`${label} reads "Seen (n)" (saw ${JSON.stringify(badge)})`, /^Seen \(\d+\)$/.test(badge ?? ""));
      }
      await app.evaluate(click("#vt-export-btn"));
      await app.until(`${text("#vt-export-path")}.startsWith("Saved to ")`, "the export reports its path");
      const report = path.join(home, "vetting-report.json");
      expectTrue("vetting-report.json exists", fs.existsSync(report));
      expectAbsent("vetting-report.json", readText(report), [...CHAT_MARKERS, SERVER_IP]);
      expectTrue("the saved path is the report file", (await app.evaluate(text("#vt-export-path"))).endsWith("vetting-report.json"));
      await shot("vetting");
      await app.evaluate(click('[data-subnav="vetting"] [data-sub="grader"]'));
      await app.until(`document.getElementById("vetting").dataset.sub === "grader"`, "Vetting item grader tab opens");
      await app.evaluate(`(() => { const box = document.querySelector("#vt-grader-slot textarea"); box.value = ${js(ITEM_TEXT)}; box.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(`(() => { [...document.querySelectorAll("#vt-grader-slot button")].find((b) => b.textContent.trim() === "Grade pasted text").click(); return true; })()`);
      await app.until(`document.querySelector("#vt-grader-slot .pw-grade-card .sd-badge")`, "a grade appears");
      const badge = await app.evaluate(text("#vt-grader-slot .pw-grade-card .sd-badge"));
      expectTrue(`the verdict badge shows a score of 60 or more (saw ${badge})`, Number(/(\d+)%/.exec(badge)?.[1]) >= 60);
      expectEqual("matched mod rows", await app.evaluate(count('#vt-grader-slot .pw-mods li[data-matched="true"]')), 3);
      expectEqual("grade title", await app.evaluate(text("#vt-grader-slot .pw-grade-head b")), "Dread Song");
      await noBanner("vetting");
      noProblems("vetting");
    });

    await check("app: Settings shows the folders found, sync off, and reads the mock update feed", async () => {
      await view("settings");
      await app.until(`${text("#st-game-health")} === "Client.txt found"`, "the game folder is healthy");
      expectEqual("documents health", await app.evaluate(text("#st-docs-health")), "poe2_production_Config.ini found");
      expectEqual("dialogue health", await app.evaluate(text("#st-dialogue-health")), "output_all_dialogue_to_chat is on");
      expectEqual("PoB health", await app.evaluate(text("#st-pob-health")), "1 PoB2 builds found");
      expectEqual("the game folder field", await app.evaluate(`document.getElementById("st-game").value`), fx.game);
      expectEqual("official icon download switch removed", await app.evaluate(`document.getElementById("st-official-art")`), null);
      expectEqual("data folder art status", await app.evaluate(text("#st-data-health")), "Using bundled icons");
      await shot("settings");
      await app.evaluate(click('[data-subnav="settings"] [data-sub="sync"]'));
      await app.until(`document.getElementById("settings").dataset.sub === "sync"`, "Wayofexile.com sync tab opens");
      expectEqual("website sync is off", await app.evaluate(`document.getElementById("sy-enabled").checked`), false);
      expectEqual("sync off makes zero upload requests", uploadSrv.requests.length, 0);
      expectEqual("sync action buttons disabled while off", await app.evaluate(`document.getElementById("sy-sync").disabled && document.getElementById("sy-check").disabled`), true);

      await app.evaluate(`(() => { const el = document.getElementById("sy-server"); el.value = ${js(uploadSrv.base)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#sy-enabled"));
      await app.until(`document.getElementById("sy-enabled").checked && !document.getElementById("sy-check").disabled`, "enabling sync unlocks controls");
      const meBefore = uploadSrv.requests.filter((r) => r === "GET /api/v1/installs/me").length;
      await app.evaluate(click("#sy-check"));
      await waitFile(() => uploadSrv.requests.filter((r) => r === "GET /api/v1/installs/me").length > meBefore, "Test connection called GET /api/v1/installs/me");
      await app.until(`${text("#sy-badge")} === "Connected" && !document.getElementById("sy-sync").disabled`, "Test connection registers install and reports Connected", 8000);
      const beforeSyncCount = uploadSrv.payloads.length;
      await app.evaluate(click("#sy-sync"));
      await waitFile(() => uploadSrv.payloads.length > beforeSyncCount, "Sync now sent a fresh payload to sync server");
      await app.until(`!document.getElementById("sy-sync").disabled && ${text("#sy-log-count")}.match(/^[1-9]\\d* upload/)`, "Sync now finishes and records log entry", 8000);
      const lastUpload = uploadSrv.payloads[uploadSrv.payloads.length - 1];
      expectTrue("payload includes enabled groups", Boolean(lastUpload.parsed.sessions && lastUpload.parsed.areas && lastUpload.parsed.levels && lastUpload.parsed.deaths && lastUpload.parsed.rewards));
      expectTrue("uploaded levelTimes is non-empty", lastUpload.parsed.levels.levelTimes.length > 0);
      expectTrue("uploaded mapRuns omit xpLost and xpLostPct", lastUpload.parsed.areas.mapRuns.every((run) => !("xpLost" in run) && !("xpLostPct" in run)));
      expectTrue("uploaded levelTimes omit xpLost and xpLostPct", lastUpload.parsed.levels.levelTimes.every((entry) => !("xpLost" in entry) && !("xpLostPct" in entry)));
      expectEqual("payload omits disabled builds group", lastUpload.parsed.build, undefined);
      expectAbsent("upload payload", lastUpload.raw, [...CHAT_MARKERS, SERVER_IP, fx.game, fx.docs, fx.pob, "tok-secret-demo-99"]);
      const ipcUpload = await app.evaluate(`window.__TAURI__.core.invoke("upload_status")`);
      expectEqual("upload_status IPC does not expose bearer token", "token" in ipcUpload, false);

      await app.until(`!document.getElementById("sy-link").disabled`, "Link account button enabled");
      await app.evaluate(click("#sy-link"));
      await app.until(`!document.getElementById("sy-code-box").hidden && ${text("#sy-code")} === "WOX-DEMO-1234" && !document.getElementById("sy-sync").disabled`, "Link account displays one-time code", 8000);
      await shot("settings-sync");

      uploadSrv.state.refused = ["deaths"];
      const beforeRefuseCount = uploadSrv.payloads.length;
      await app.evaluate(click("#sy-sync"));
      await waitFile(() => uploadSrv.payloads.length > beforeRefuseCount, "Refusal sync sent payload");
      await app.until(`!document.getElementById("sy-sync").disabled && document.querySelector('#sy-groups input[data-group="deaths"]').checked === false && !document.getElementById("sy-note").hidden`, "refused group turns off locally and shows server note", 8000);

      uploadSrv.state.linked = true;
      const meBeforeLinked = uploadSrv.requests.filter((r) => r === "GET /api/v1/installs/me").length;
      await app.evaluate(click("#sy-check"));
      await waitFile(() => uploadSrv.requests.filter((r) => r === "GET /api/v1/installs/me").length > meBeforeLinked, "Linked check called GET /api/v1/installs/me");
      await app.until(`${text("#sy-badge")} === "Linked · Medalink" && !document.getElementById("sy-unlink").hidden && !document.getElementById("sy-unlink").disabled`, "linked status surfaces account name and Unlink button", 8000);
      await app.evaluate(click("#sy-unlink"));
      await app.until(`document.getElementById("sy-unlink").hidden && ${text("#sy-badge")} === "Connected" && !document.getElementById("sy-sync").disabled`, "Unlink clears linked state", 8000);
      expectTrue("DELETE /api/v1/installs/me/link was called", uploadSrv.requests.includes("DELETE /api/v1/installs/me/link"));
      await app.evaluate(click("#sy-enabled"));
      await app.until(`!document.getElementById("sy-enabled").checked && ${text("#sy-badge")} === "Off"`, "turning sync off returns badge to Off", 8000);
      const reqsWhenOff = uploadSrv.requests.length;
      await app.evaluate(`window.__TAURI__.core.invoke("ingest_now")`);
      await sleep(300);
      expectEqual("disabling sync stops background upload requests", uploadSrv.requests.length, reqsWhenOff);

      await app.evaluate(click('[data-subnav="settings"] [data-sub="updates"]'));
      await app.until(`document.getElementById("settings").dataset.sub === "updates"`, "Updates tab opens");
      await app.evaluate(click("#up-check"));
      await app.until(`document.getElementById("up-info").innerText.includes(${js(LATEST_FEED_VERSION)})`, "the mock feed version shows as Latest", 20_000);
      expectTrue("the feed was requested", feed.requests.includes("GET /beta/latest.json"));
      expectEqual("no update error", await app.evaluate(`[...document.querySelectorAll("#up-info dt")].some((d) => d.textContent.trim() === "Error")`), false);
      expectEqual("the install offer", await app.evaluate(text("#up-install")), `Install ${LATEST_FEED_VERSION}`);
      expectEqual("titlebar update offer visible", await app.evaluate(text("#title-upd")), `Update to ${LATEST_FEED_VERSION}`);
      expectEqual("the track", await app.evaluate(`document.querySelector("#up-track [aria-pressed='true']").dataset.track`), "beta");
      await shot("settings-updates");
      await noBanner("settings");
      noProblems("settings");
    });

    await check("app: Group tab, Friend Inspector, Guilds, Chat linking, and opt-in Gear upload work end to end", async () => {
      await view("settings");
      await app.evaluate(click('[data-subnav="settings"] [data-sub="sync"]'));
      await app.until(`document.getElementById("settings").dataset.sub === "sync"`, "Sync tab opens for gear upload check");
      expectEqual("opt-in gear upload checkbox starts unchecked", await app.evaluate(`document.getElementById("set-up-gear").checked`), false);
      await app.evaluate(click("#sy-enabled"));
      await app.until(`document.getElementById("sy-enabled").checked && !document.getElementById("sy-sync").disabled`, "sync enabled for gear upload check", 8000);

      const gearOffCount = uploadSrv.payloads.length;
      await app.evaluate(click("#sy-sync"));
      await waitFile(() => uploadSrv.payloads.length > gearOffCount, "sync with gear off sent payload");
      const payloadGearOff = uploadSrv.payloads[uploadSrv.payloads.length - 1];
      expectEqual("gear group omitted when #set-up-gear is unchecked", payloadGearOff.parsed.gear, undefined);
      expectEqual("chatMessages never present when gear off", "chatMessages" in payloadGearOff.parsed, false);

      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(pobShareCode(pobXmlWithAscendancy("Stormweaver")))} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("set_page_link", { url: "https://pobb.in/kept-on-this-pc" })`);
      const uploadHistory = await app.evaluate(historyOf(null));
      expectEqual("the pasted snapshot is in its history with its page link", uploadHistory[0]?.pageUrl, "https://pobb.in/kept-on-this-pc");
      await app.evaluate(click("#set-up-gear"));
      await app.until(`document.getElementById("set-up-gear").checked && window.__TAURI__.core.invoke("app_state").then(s=>s.settings.upload.groups.gear)`, "#set-up-gear saved");
      await app.until(`!document.getElementById("sy-sync").disabled`, "sync button ready");
      const gearOnReady = await app.evaluate(`(async () => { for (let i = 0; i < 40; i++) { const s = await window.__TAURI__.core.invoke("app_state"); if (s.settings.upload.groups.gear === true) return true; await new Promise((r) => setTimeout(r, 25)); } return false; })()`);
      expectTrue("upload.groups.gear persisted true", gearOnReady);
      const gearOnCount = uploadSrv.payloads.length;
      await app.evaluate(click("#sy-sync"));
      await waitFile(() => uploadSrv.payloads.length > gearOnCount, "sync with gear on sent payload");
      const payloadGearOn = uploadSrv.payloads[uploadSrv.payloads.length - 1];
      expectTrue("gear group sent when #set-up-gear is checked", Boolean(payloadGearOn.parsed.gear));
      expectAbsent("gear upload payload", payloadGearOn.raw, ["kept-on-this-pc", "pageUrl", "snapshotHistory", "xmlHash", "loadedTsMs", uploadHistory[0].id]);
      expectEqual("chatMessages never present when gear on", "chatMessages" in payloadGearOn.parsed, false);

      const socialLog = logWriter();
      const t = Date.now() + 3000;
      socialLog.at(t, `: FriendExile has joined the area.`);
      socialLog.at(t + 1000, `%<WRAE> FriendExile: check this out https://pobb.in/demo-pob`);
      socialLog.at(t + 2000, `&<WRAE> GuildMate: running T15 maps`);
      socialLog.at(t + 3000, `@From <WRAE> FriendExile: ready for boss`);
      fs.appendFileSync(fx.clientTxt, socialLog.text());

      await view("stats");
      await app.until(`${text("#rs-party-table")}.includes("FriendExile") && ${text("#rs-party-table")}.includes("WRAE")`, "Stats Session party renders enriched party member with guild tag", 8000);
      expectTrue("Stats Session party has Add friend action", (await app.evaluate(text("#rs-party-table"))).includes("Add friend"));

      await view("group");
      await app.until(`${text("#gp-party-list")}.includes("FriendExile") && ${text("#gp-party-chat")}.includes("pobb.in/demo-pob")`, "Group Active party shows roster and party chat with link button", 8000);
      expectTrue("Group Active party shows 1-click Load link button", await app.evaluate(`Boolean(document.querySelector("#gp-party-chat .gp-link-btn"))`));
      await sleep(150);
      await shot("group-party");

      await app.evaluate(click("#gp-tab-friends"));
      await app.until(`!document.getElementById("gp-friends").hidden`, "Friends sub-tab opens");
      await app.evaluate(`(() => {
        document.getElementById("gp-friend-name").value = "FriendExile";
        document.getElementById("gp-friend-note").value = "Carry aura bot";
        document.getElementById("gp-friend-form").requestSubmit();
        return true;
      })()`);
      await app.until(`${text("#gp-friends-list")}.includes("FriendExile") && ${text("#gp-friends-list")}.includes("182K") && ${text("#gp-friends-list")}.includes("Rustbowl")`, "Friend card shows live level, area, XP/h, DPS, and EHP", 10_000);
      expectTrue("Friend card shows live EHP", (await app.evaluate(text("#gp-friends-list"))).includes("31.2K EHP"));

      const awayFromGearSlots = { x: 2, y: 2 };
      await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...awayFromGearSlots });
      await app.evaluate(`([...document.querySelectorAll('#gp-friends-list .gp-friend-card button')].find((b) => b.textContent.trim() === "Inspect")).click()`);
      await app.until(`!document.getElementById("gp-inspector").hidden && ${text("#gp-insp-name")} === "FriendExile" && Boolean(document.querySelector('#gp-insp-items .eq-slot[data-slot="Helmet"]'))`, "Friend Inspector opens with PoE2 paper doll", 8000);
      expectTrue("Friend Inspector renders skills DPS", (await app.evaluate(text("#gp-insp-skills"))).includes("Spark") && (await app.evaluate(text("#gp-insp-skills"))).includes("182K"));
      await app.evaluate(`(() => {
        const slot = document.querySelector('#gp-insp-items .eq-slot[data-slot="Helmet"]');
        slot.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        slot.focus();
        return true;
      })()`);
      await app.until(`!document.getElementById("eq-tooltip").hidden && ${text("#eq-tooltip")}.includes("Tempest Crown")`, "Hovering friend paper doll slot opens #eq-tooltip", 5000);
      await sleep(150);
      await shot("group-friend-inspector");
      await app.evaluate(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await app.until(`document.getElementById("eq-tooltip").hidden`, "Escape dismisses friend tooltip", 5000);

      await app.evaluate(click("#gp-insp-tree"));
      await app.until(`document.body.dataset.view === "tree" && !document.getElementById("tr-inspect-banner").hidden`, "View passive tree enters read-only inspect mode", 10_000);
      expectTrue("Tree inspect banner names FriendExile", (await app.evaluate(text("#tr-inspect-text"))).includes("FriendExile"));
      await app.evaluate(click("#tr-inspect-exit"));
      await app.until(`document.getElementById("tr-inspect-banner").hidden`, "Return to my tree clears inspect banner", 5000);

      await view("group");
      await app.evaluate(`window.__TAURI__.core.invoke("upsert_friend", { name: "PageFriend", note: null, webSlug: null, sourceUrl: "https://pobb.in/demo-friend", guildTag: null })`);
      await app.until(`[...document.querySelectorAll("#gp-friends-list .gp-friend-card")].some((card) => card.textContent.includes("PageFriend"))`, "a friend with a page link is listed");
      await app.evaluate(`([...[...document.querySelectorAll("#gp-friends-list .gp-friend-card")].find((card) => card.textContent.includes("PageFriend")).querySelectorAll("button")].find((b) => b.textContent.trim() === "Inspect").click(), true)`);
      await app.until(`${text("#gp-insp-name")} === "PageFriend" && ${text("#gp-insp-open")} === "Open on pobb.in"`, "the friend inspector offers the friend's page");
      await app.evaluate(click("#gp-insp-open"));
      await app.until(lastOpenedPageIs("https://pobb.in/demo-friend"), "Open on pobb.in opens exactly the friend's page");
      await app.evaluate(`window.__TAURI__.core.invoke("upsert_friend", { name: "PageFriend", note: null, webSlug: null, sourceUrl: "javascript:alert(1)", guildTag: null })`);
      await app.until(`${text("#gp-insp-name")} === "PageFriend" && !document.getElementById("gp-insp-open")`, "a friend link that is not https shows no open button");
      const friendRefused = await app.evaluate(invokeOutcome("open_friend_page", { friendId: "pagefriend" }));
      expectTrue(`open_friend_page refuses a javascript: friend link (saw ${friendRefused})`, friendRefused === "No web page is saved for this friend.");
      expectEqual("a refused friend link opens nothing", (await app.evaluate(appState)).health.openedPages.at(-1), "https://pobb.in/demo-friend");
      await app.evaluate(`window.__TAURI__.core.invoke("remove_friend", { id: "pagefriend" })`);
      if (await app.evaluate(`!document.getElementById("gp-inspector").hidden`)) await app.evaluate(click("#gp-insp-close"));
      await app.evaluate(click("#gp-tab-guilds"));
      await app.until(`!document.getElementById("gp-guilds").hidden`, "Guilds sub-tab opens");
      await app.evaluate(`(() => {
        document.getElementById("gp-guild-name").value = "Wraeclast Runners";
        document.getElementById("gp-guild-tag").value = "WRAE";
        document.getElementById("gp-guild-desc").value = "Speed mapping crew";
        document.getElementById("gp-guild-create-form").requestSubmit();
        return true;
      })()`);
      await app.until(`${text("#gp-guilds-list")}.includes("Wraeclast Runners") && ${text("#gp-guilds-list")}.includes("WRAE-INV-1")`, "Guild created with invite code and roster", 10_000);
      expectTrue("Guild roster renders member stats and DPS", (await app.evaluate(text("#gp-guilds-list"))).includes("182K Full DPS") && (await app.evaluate(text("#gp-guilds-list"))).includes("31.2K EHP"));
      expectTrue("Guild roster renders newly joined member without characters", (await app.evaluate(text("#gp-guilds-list"))).includes("NewJoiner"));
      expectTrue("Guild card uses singular/plural labels accurately", (await app.evaluate(text("#gp-guilds-list"))).includes("2 members · 1 character"));
      expectTrue("Guild chat shows & message", (await app.evaluate(text("#gp-guild-chat"))).includes("running T15 maps"));
      await app.evaluate(`([...document.querySelectorAll("#gp-guilds-list button")].find((b) => b.textContent.trim() === "Rotate invite")).click()`);
      await app.until(`${text("#gp-guilds-list")}.includes("WRAE-INV-2")`, "Rotate invite updates invite code", 8000);
      await app.evaluate(`([...document.querySelectorAll("#gp-guilds-list button")].find((b) => b.textContent.trim() === "Refresh roster")).click()`);
      await sleep(250);
      const afterRosterRefresh = await app.evaluate(text("#gp-guilds-list"));
      expectTrue("Refresh roster preserves owner role and invite code", afterRosterRefresh.includes("owner") && afterRosterRefresh.includes("WRAE-INV-2"));
      const guildSyncCallsBefore = uploadSrv.requests.filter((r) => r === "GET /api/v1/guilds").length;
      await app.evaluate(click("#gp-guild-sync"));
      await app.until(`!document.getElementById("gp-guild-sync").disabled`, "Sync guilds completes", 8000);
      expectTrue("Sync guilds requests GET /api/v1/guilds", uploadSrv.requests.filter((r) => r === "GET /api/v1/guilds").length > guildSyncCallsBefore);
      const afterGuildSync = await app.evaluate(text("#gp-guilds-list"));
      expectTrue("Sync guilds deserializes role and myRole together and preserves guild", afterGuildSync.includes("Wraeclast Runners") && afterGuildSync.includes("owner") && afterGuildSync.includes("WRAE-INV-2"));
      await sleep(150);
      await shot("group-guilds");

      await app.evaluate(`([...document.querySelectorAll("#gp-guilds-list button")].find((b) => b.textContent.trim() === "Leave")).click()`);
      await app.until(`!${text("#gp-guilds-list")}.includes("Wraeclast Runners")`, "Leave guild removes guild cleanly", 8000);

      uploadSrv.state.shareFriendGear = false;
      await app.evaluate(click("#gp-tab-friends"));
      await app.until(`!document.getElementById("gp-friends").hidden`, "Friends sub-tab reopens for stale-gear clear check");
      await app.evaluate(`([...document.querySelectorAll('#gp-friends-list .gp-friend-card button')].find((b) => b.textContent.trim() === "Refresh")).click()`);
      await app.until(`!${text("#gp-friends-list")}.includes("182K") && ${text("#gp-friends-list")}.includes("0 gear · 0 skills · 0 passives")`, "Refreshing friend without gear clears stale linkedCharacter and pobSummary", 10_000);
      uploadSrv.state.shareFriendGear = true;

      await view("settings");
      await app.evaluate(click('[data-subnav="settings"] [data-sub="sync"]'));
      await app.evaluate(click("#set-up-gear"));
      await app.evaluate(click("#sy-enabled"));
      await app.until(`!document.getElementById("sy-enabled").checked`, "sync disabled again", 5000);
      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character")`);
      await noBanner("group");
      noProblems("group");
    });

    await check("app: the death card stays unfocused, replaces, tags, expires and respects its switch", async () => {
      await view("overlay");
      await setOverlayVisible(true);
      if (overlayFile().editMode) await app.evaluate(click("#ov-edit"));
      await waitFile(() => !overlayFile().editMode, "overlay locked before death");
      const base = Date.now();
      const die = async (offset) => {
        const log = logWriter();
        if (offset === 0) {
          log.at(base - 1000, '[WINDOW] Gained focus');
          log.at(base, 'Generating level 12 area "G1_13_1" with seed 33771');
        }
        log.at(base + offset, `: ${CHARACTER} has been slain.`);
        fs.appendFileSync(fx.clientTxt, log.text());
        return app.evaluate('window.__TAURI__.core.invoke("ingest_now").then(s => s.run.deathLog[0])');
      };
      const first = await die(0);
      const card = await app.attach(/death\.html/, 8000);
      try {
        const visible = 'window.__TAURI__.window.getCurrentWindow().isVisible()';
        const focused = 'window.__TAURI__.window.getCurrentWindow().isFocused()';
        const identifier = (entry) => js(entry.tsMs + ":" + entry.occurrence);
        await card.until(`document.getElementById("causes").dataset.id === ${identifier(first)}`, "first death shown");
        expectEqual("card is visible", await card.evaluate(visible), true);
        expectEqual("showing the card does not focus it", await card.evaluate(focused), false);
        expectEqual("native surface stops at the card", await card.evaluate("[innerWidth, innerHeight, document.body.scrollHeight <= document.body.clientHeight]"), [464, 128, true]);
        expectEqual("all Stats causes", await card.evaluate('[...document.querySelectorAll("#causes button")].map(b=>b.textContent)'), ["Physical", "Fire", "Cold", "Lightning", "Chaos", "Unsure"]);
        if (ctx.shots) await card.screenshot(path.join(ctx.shots, "death-card.png"));
        for (const scale of [1.25, 1.5, 1]) {
          const hit = spawnSync("pwsh", ["-NoProfile", "-File", path.join(import.meta.dirname, "overlay-hits.ps1"), app.launcherPid, app.pid, 100 * scale], { windowsHide: true, encoding: "utf8", timeout: 10000 });
          expectEqual("native hit area and placement at " + scale, hit.stdout.trim() || hit.stderr, "pass");
          await card.send("Emulation.setDeviceMetricsOverride", { width: 464, height: 128, deviceScaleFactor: scale, mobile: false });
          await card.until(`(() => {
            if (innerWidth !== 464 || innerHeight !== 128 || devicePixelRatio !== ${scale}) {
              throw new Error([innerWidth, innerHeight, devicePixelRatio].join(" / "));
            }
            const buttons = document.querySelectorAll("button");
            for (const button of buttons) {
              const r = button.getBoundingClientRect();
              const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
              if (r.right > innerWidth || r.bottom > innerHeight || hit !== button) {
                throw new Error(button.textContent + " hit " + hit?.tagName + " at " + JSON.stringify(r));
              }
            }
            return buttons.length === 7;
          })()`, "each button accepts clicks at " + scale, 2000);
          if (ctx.shots) await card.screenshot(path.join(ctx.shots, "death-card-" + scale + ".png"));
        }
        await card.send("Emulation.clearDeviceMetricsOverride");
        const second = await die(1000);
        await card.until(`document.getElementById("causes").dataset.id === ${identifier(second)}`, "the next death replaces the first");
        const point = await card.evaluate(`(() => {const r = document.querySelector('[data-cause="fire"]').getBoundingClientRect(); return {x: r.left + 6, y: r.top + 6}})()`);
        for (const type of ["mousePressed", "mouseReleased"]) await card.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
        await card.until(visible + ".then(v => !v)", "tag closes card");
        expectEqual("clicking does not focus the card", await card.evaluate(focused), false);
        expectEqual("only the replacement was tagged", await app.evaluate('window.__TAURI__.core.invoke("app_state").then(s => s.run.deathLog.slice(0,2).map(d => d.cause))'), ["fire", null]);
        await view("stats");
        await app.until("document.querySelector('#rs-deaths-table [aria-pressed=true]')?.textContent === 'Fire'", "Stats shows the tagged cause");
        await view("overlay");
        const other = logWriter();
        other.at(base + 2000, ": FriendExile has been slain.");
        fs.appendFileSync(fx.clientTxt, other.text());
        await app.evaluate('window.__TAURI__.core.invoke("ingest_now")');
        expectEqual("another player's death does not open a card", await card.evaluate(visible), false);
        await app.evaluate(click("#ov-death-card"));
        await waitFile(() => overlayFile().showDeathCard === false, "death card disabled");
        await die(3000);
        expectEqual("disabled card stays hidden", await card.evaluate(visible), false);
        await app.evaluate(click("#ov-death-card"));
        await waitFile(() => overlayFile().showDeathCard === true, "death card enabled");
        await die(4000);
        await card.until(visible, "card before dismiss");
        await card.evaluate(click("#dismiss"));
        await card.until(visible + ".then(v => !v)", "dismiss without a tag", 2000);
        await die(5000);
        await card.until(visible, "card before area");
        const transition = logWriter();
        transition.at(base + 6000, 'Generating level 12 area "G1_13_1" with seed 33773');
        fs.appendFileSync(fx.clientTxt, transition.text());
        expectEqual("dismissals do not tag deaths", await app.evaluate('window.__TAURI__.core.invoke("ingest_now").then(s => s.run.deathLog.slice(0,2).map(d => d.cause))'), [null, null]);
        await card.until(visible + ".then(v => !v)", "next area dismisses card", 2000);
        const start = Date.now();
        await die(7000);
        await card.until(visible, "card opens again");
        await card.until(visible + ".then(v => !v)", "card expires after 20 seconds", 24000);
        expectTrue("card lived for 20 seconds", Date.now() - start >= 19900);
        await captureWidths("death-settings", "#ov-death-card");
        await view("stats");
        await captureWidths("death-stats", "#rs-deaths-table [aria-pressed=true]");
        const uncertain = logWriter();
        const now = Date.now();
        uncertain.at(now, `: ${CHARACTER} has been slain.`);
        uncertain.raw(now + 1000, "***** LOG FILE OPENING *****");
        uncertain.at(now + 2000, 'Generating level 12 area "G1_13_1" with seed 33772');
        fs.appendFileSync(fx.clientTxt, uncertain.text());
        const run = await app.evaluate('window.__TAURI__.core.invoke("ingest_now").then(s=>s.run)');
        expectEqual("latest session has no confirmed owner", run.characterConfidence, "assumed");
        expectTrue("recent death still in the log", run.deathLog[0].tsMs > second.tsMs);
        await sleep(200);
        expectEqual("unclear character gets no card", await card.evaluate(visible), false);
        expectEqual("card errors", card.problems, []);
      } finally {
        card.detach();
      }
    });
  }

  async function buildChecks() {
    let lastLogMs = 0;
    await check("app: Import build imports Maxroll profiles with caching, pobb.in codes, handles Mobalytics, and removes imported builds", async () => {
      await view("journey");
      await app.until(`${text("#jx-level")} === "14" && ${count("#jx-donow .jx-mini")} > 0`, "level 14 has due steps before importing builds");
      await app.evaluate(click("#tick-all"));
      await waitFile(() => progress().tickedStepIds.length > 0, "the original character has saved ticks before switching characters");
      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog opens");

      const fillImport = (val) => `(() => { const el = document.getElementById("import-source"); el.value = ${js(val)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`;

      await app.evaluate(fillImport("https://mobalytics.gg/poe-2/builds/fubgun-flameblast-oil-grenade"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("import-status").hidden && document.getElementById("import-status").textContent.includes("export codes")`, "Mobalytics shows export-code guidance");
      expectEqual("Mobalytics made zero remote requests", buildSrv.requests.length, 0);

      await app.evaluate(fillImport("https://maxroll.gg/poe2/build-guides/demo-varashta"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("import-profiles").hidden && document.querySelectorAll("#import-profile-select option").length === 2`, "Maxroll multi-profile picker appears");
      expectEqual("Maxroll fetched guide once", buildSrv.requests.filter((r) => r === "GET /poe2/build-guides/demo-varashta").length, 1);
      await shot("builds-import");

      await app.evaluate(click("#import-profile-btn"));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "Demo Varashta Guide (Campaign)"`, "Campaign profile imports and activates");
      expectEqual("selecting profile reused local cache", buildSrv.requests.filter((r) => r === "GET /poe2/build-guides/demo-varashta").length, 1);
      expectEqual("guide vendor regex surfaces in Journey", await app.evaluate(text("#jx-vendor-code")), "\"movement speed|minion skills|spirit|maximum life\"");
      expectEqual("guide vendor regex badge reads Guide", await app.evaluate(text("#jx-vendor-src")), "Guide");
      expectTrue("guide loot filter link surfaces", (await app.evaluate(text("#jx-filter-links"))).includes("Varashta Campaign Filter"));
      expectTrue("local .filter file surfaces", (await app.evaluate(text("#jx-filter-links"))).includes("DemoLocal.filter"));
      await app.evaluate(click("#jx-vendor-copy"));
      await app.evaluate(click("#jx-vendor-edit"));
      await app.evaluate(`(() => { const el = document.getElementById("jx-vendor-input"); el.value = '"grenade|fire|movement speed"'; return true; })()`);
      await app.evaluate(click("#jx-vendor-save"));
      await app.until(`${text("#jx-vendor-code")} === '"grenade|fire|movement speed"' && ${text("#jx-vendor-src")} === "Custom"`, "custom vendor regex saves and shows Custom");

      await view("overlay");
      await setOverlayVisible(true);
      const townOverlay = await readyOverlay(app, 14);
      try {
        await townOverlay.until(`document.querySelector('#hud [data-widget="vendor"]').hidden === true`, "vendor overlay hidden before entering town");
        const toTown = logWriter();
        areaLines(toTown, Date.now() + 2000, "G2_town", 16);
        fs.appendFileSync(fx.clientTxt, toTown.text());
        await app.until(`document.getElementById("jx-prep").dataset.town === "true"`, "Journey enters town mode", 8000);
        expectEqual("Journey town heading", await app.evaluate(text("#jx-prep-h")), "Town stop");
        await townOverlay.until(`document.querySelector('#hud [data-widget="vendor"]').hidden === false`, "vendor overlay pops up in town", 8000);
        const vendorHover = await townOverlay.evaluate(`(() => {
          const button = document.querySelector('#hud [data-widget="vendor"] .pw-copy-regex');
          const box = button.getBoundingClientRect();
          document.dispatchEvent(new MouseEvent("mousemove", { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }));
          const tip = document.getElementById("ov-tip");
          const shown = { label: button.textContent, tip: tip.hidden ? "" : tip.textContent };
          document.dispatchEvent(new MouseEvent("mousemove", { clientX: 1, clientY: 1 }));
          return shown;
        })()`);
        expectEqual("vendor overlay is a Copy Regex button in town", vendorHover.label, "Copy Regex");
        expectTrue("hovering Copy Regex shows the custom regex", vendorHover.tip.includes("grenade|fire|movement speed"));
        await townOverlay.evaluate(`document.querySelector('#hud [data-widget="vendor"] .pw-copy-regex').click()`);
        await townOverlay.until(`document.querySelector('#hud [data-widget="vendor"] .pw-copy-regex').textContent === "Copied"`, "clicking Copy Regex copies it", 5000);
        await view("journey");
        await shot("journey-town");
        await view("overlay");
        await setOverlayVisible(false);
      } finally {
        townOverlay.detach();
      }
      await view("journey");

      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog re-opens");
      await app.evaluate(fillImport("https://pobb.in/demo-pob"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "Blood Mage - Ice Nova"`, "pobb.in build imports and activates");
      expectEqual("pobb.in fetched raw paste once", buildSrv.requests.filter((r) => r === "GET /demo-pob/raw").length, 1);

      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog opens for poe.ninja character import");
      await app.evaluate(fillImport("https://poe.ninja/poe2/builds/forbiddenrites/character/heygyus-0416/ResurrectForbidden?timemachine=week-2"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "ResurrectForbidden - Gemling Legionnaire - Ice Nova"`, "poe.ninja character imports with mainSocketGroup skill and activates");
      expectEqual("poe.ninja fetched snapshot-versions once", buildSrv.requests.filter((r) => r === "GET /poe2/api/data/snapshot-versions").length, 1);
      expectEqual("poe.ninja fetched character raw PoB once", buildSrv.requests.filter((r) => r === "GET /poe2/pob/raw/overview/code").length, 1);

      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog opens for poe.ninja profile character import");
      await app.evaluate(fillImport("https://poe.ninja/poe2/profile/demo-account-0001/forbiddenrites/character/DemoProfileExile?timemachine=week-2"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "DemoProfileExile - Gemling Legionnaire - Ice Nova"`, "poe.ninja profile character URL imports and activates");
      expectEqual("poe.ninja profile URL fetched snapshot-versions", buildSrv.requests.filter((r) => r === "GET /poe2/api/data/snapshot-versions").length, 2);
      expectEqual("poe.ninja profile URL fetched character raw PoB", buildSrv.requests.filter((r) => r === "GET /poe2/pob/raw/overview/code").length, 2);

      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog re-opens for poe.ninja profile cache reuse check");
      await app.evaluate(fillImport("https://poe.ninja/poe2/builds/forbiddenrites/character/demo-account-0001/DemoProfileExile?timemachine=week-2"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "DemoProfileExile - Gemling Legionnaire - Ice Nova"`, "poe.ninja builds URL reuses cached profile character snapshot");
      expectEqual("poe.ninja builds URL reused snapshot-versions cache", buildSrv.requests.filter((r) => r === "GET /poe2/api/data/snapshot-versions").length, 2);
      expectEqual("poe.ninja builds URL reused character raw PoB cache", buildSrv.requests.filter((r) => r === "GET /poe2/pob/raw/overview/code").length, 2);

      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog opens for poe.ninja PoB link import");
      await app.evaluate(fillImport("https://poe.ninja/poe2/pob/ninja-pob-1"));
      await app.evaluate(click("#import-btn"));
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "Stormweaver - Ice Nova"`, "poe.ninja PoB link imports and activates");
      expectEqual("poe.ninja fetched PoB paste once", buildSrv.requests.filter((r) => r === "GET /poe2/pob/raw/ninja-pob-1").length, 1);

      await app.evaluate(click("#build-btn"));
      await app.until(`document.getElementById("builds").open`, "builds dialog opens for ZIP upload");
      const uiZipB64 = makeZip([
        { name: "lvl 1-13 - Zip Demo.build", data: buildPlannerJson("lvl 1-13 - Zip Demo"), compress: false },
        { name: "lvl 14-14 - Zip Demo.build", data: buildPlannerJson("lvl 14-14 - Zip Demo"), compress: true },
        { name: "lvl 15-30 - Zip Demo.build", data: buildPlannerJson("lvl 15-30 - Zip Demo"), compress: true },
      ]).toString("base64");
      await app.evaluate(`(() => {
        const bin = atob(${js(uiZipB64)});
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], "zip-demo.zip", { type: "application/zip" }));
        const input = document.getElementById("import-file");
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await app.until(`!document.getElementById("builds").open && ${text("#build-btn-name")} === "lvl 14-14 - Zip Demo"`, "ZIP upload auto-selects level 14-14 variant");

      const lvlStep = logWriter();
      lvlStep.at(Date.now() + 4000, `: ${CHARACTER} (${CLASS}) is now level 15`);
      fs.appendFileSync(fx.clientTxt, lvlStep.text());
      await app.until(`${text("#build-btn-name")} === "lvl 15-30 - Zip Demo"`, "leveling up auto-advances to sibling lvl 15-30 variant", 8000);

      await app.evaluate(click("#build-btn"));
      await app.until(`${count("#builds-list li")} === 10`, "local, Maxroll, pobb.in, poe.ninja builds/profile/PoB, and all three ZIP variants appear");
      expectEqual("imported builds have Remove buttons only", await app.evaluate(count("#builds-list [data-remove-build]")), 8);
      await app.evaluate(click("#builds-list [data-remove-build]"));
      expectEqual("first Remove click arms confirmation", await app.evaluate(text("#builds-list [data-remove-build]")), "Confirm?");
      expectEqual("first Remove click does not delete yet", await app.evaluate(count("#builds-list li")), 10);
      await app.evaluate(click("#builds-list [data-remove-build]"));
      await app.until(`${count("#builds-list li")} === 9`, "second Remove click deletes the imported build");
      await app.evaluate(`document.getElementById("builds").close()`);
      await noBanner("import build");
      noProblems("import build");
    });

    await check("app: Map runs tracks active and completed endgame maps with portals, hideout pause, and deaths", async () => {
      await view("journey");
      const baseMs = Date.now() + 10_000;
      const mapLevel = 60;
      const mapLog = logWriter();
      mapLog.at(baseMs - 1000, `: ${CHARACTER} (${CLASS}) is now level ${mapLevel}`);
      mapLog.at(baseMs, `Generating level 75 area "MapRustbowl" with seed 771122`);
      mapLog.at(baseMs + 30_000, `Generating level 65 area "ExpeditionSubArea_Cavern" with seed 990011`);
      mapLog.at(baseMs + 45_000, `Generating level 75 area "MapRustbowl" with seed 771122`);
      mapLog.at(baseMs + 50_000, `: ${CHARACTER} has been slain.`);
      mapLog.at(baseMs + 60_000, `Generating level 1 area "Hideout" with seed 111111`);
      mapLog.at(baseMs + 80_000, `Generating level 75 area "MapRustbowl" with seed 771122`);
      mapLog.at(baseMs + 110_000, `Generating level 78 area "MapBackwash" with seed 882233`);
      fs.appendFileSync(fx.clientTxt, mapLog.text());
      await app.until(`!document.getElementById("jx-maps").hidden && ${count("#jx-maps-list li")} === 2`, "Map runs shows active T14 Backwash and completed T11 Rustbowl without sub-area split", 8000);
      expectTrue("active map row is T14 Backwash", (await app.evaluate(text("#jx-maps-list li:first-child"))).includes("T14") && (await app.evaluate(text("#jx-maps-list li:first-child"))).includes("Backwash"));
      const rustRow = await app.evaluate(text("#jx-maps-list li:nth-child(2)"));
      expectTrue(`completed Rustbowl shows T11, 2 portals, 1 death, 1m 30s (saw ${rustRow})`, rustRow.includes("T11") && rustRow.includes("Rustbowl") && rustRow.includes("2 portals") && rustRow.includes("1 death") && rustRow.includes("1m 30s"));
      expectTrue(`completed Rustbowl shows -1.44M XP (saw ${rustRow})`, rustRow.includes("-1.44M XP"));
      expectEqual("Journey hero XP lost badge is visible", await app.evaluate(`document.getElementById("jx-xp-lost").hidden`), false);
      expectEqual("Journey hero XP lost badge shows -1.44M XP", await app.evaluate(text("#jx-xp-lost")), "-1.44M XP");
      expectTrue("Journey hero XP lost badge tooltip marks estimate", (await app.evaluate(`document.getElementById("jx-xp-lost").title`)).includes("Est."));
      expectEqual("bottom Pace popover shows -1.44M (-10%)", await app.evaluate(text("#sb-pace-xplost")), "-1.44M (-10%)");
      expectEqual("Atlas section opens on map entry", await app.evaluate(`document.getElementById("jx-atlas").hidden`), false);
      await app.evaluate(`document.getElementById("jx-maps").scrollIntoView({ block: "center" })`);
      await shot("journey-maps");
      await app.evaluate(`(() => { const btn = document.getElementById("jx-timeline-btn"); if (btn && btn.getAttribute("aria-pressed") !== "true") btn.click(); return true; })()`);
      await app.until(`document.getElementById("jx-tape").clientWidth > 0`, "Timeline opens for death XP cell check");
      const timeCell = await app.evaluate(`(() => {
        const cell = document.querySelector('#jx-tape [data-lane="time"] .jx-when[data-kind="now"]');
        if (!cell) return null;
        return {
          level: getComputedStyle(cell).getPropertyValue("--l").trim(),
          note: cell.querySelector(".jx-time-note").textContent.trim(),
          text: cell.querySelector(".jx-time-deaths").textContent.trim(),
          title: cell.querySelector(".jx-time-deaths").title,
          scrollWidth: cell.scrollWidth,
          clientWidth: cell.clientWidth,
          scrollHeight: cell.scrollHeight,
          clientHeight: cell.clientHeight,
        };
      })()`);
      expectTrue(`timeline Time cell for level 60 shows death XP loss (saw ${JSON.stringify(timeCell)})`, timeCell && timeCell.level === String(mapLevel) && timeCell.text.includes("-1.44M"));
      expectTrue(`timeline Time cell tooltip marks estimate (saw ${JSON.stringify(timeCell)})`, timeCell && timeCell.title.includes("Est."));
      expectTrue(`timeline Time cell does not overflow horizontally (saw ${JSON.stringify(timeCell)})`, timeCell && timeCell.scrollWidth <= timeCell.clientWidth + 1);
      expectTrue(`timeline Time cell does not overflow vertically (saw ${JSON.stringify(timeCell)})`, timeCell && timeCell.scrollHeight <= timeCell.clientHeight + 1);
      await app.evaluate(`document.querySelector('#jx-tape [data-lane="time"] .jx-when[data-kind="now"]')?.scrollIntoView({ block: "end", inline: "center" })`);
      await shot("journey-timeline-xplost");
      await view("stats");
      await app.until(`${text("#rs-maps-table")}.includes("Rustbowl") && ${text("#rs-kpis")}.includes("-1.44M XP")`, "Stats endgame view shows map runs, XP lost, XP at risk, and deadliest area", 8000);
      expectTrue("Stats endgame deadliest zone shows Rustbowl", (await app.evaluate(text("#rs-kpis"))).includes("Rustbowl"));
      await shot("stats-endgame");
      await view("overlay");
      await setOverlayVisible(true);
      const mapOverlay = await readyOverlay(app, 60);
      try {
        await mapOverlay.until(`document.querySelector('#hud [data-widget="xp"] .pw-xp-lost') !== null`, "overlay XP widget shows .pw-xp-lost after map death", 8000);
        expectEqual("overlay XP widget shows -1.44M lost", await mapOverlay.evaluate(text('#hud [data-widget="xp"] .pw-xp-lost')), "· -1.44M lost");
        const xpLineFits = async (scale) => {
          const seen = await mapOverlay.evaluate(`(() => {
            const widget = document.querySelector('#hud [data-widget="xp"]');
            const meta = widget.querySelector(".pw-xp-meta");
            const probe = meta.cloneNode(false);
            probe.textContent = "XP";
            meta.after(probe);
            const oneLine = probe.getBoundingClientRect().height;
            probe.remove();
            const box = widget.getBoundingClientRect();
            return { text: meta.textContent, height: meta.getBoundingClientRect().height, oneLine, penalty: meta.querySelector(".pw-xp-penalty:not(.pw-xp-lost)")?.textContent.trim() ?? "", lost: meta.querySelector(".pw-xp-lost")?.textContent.trim() ?? "", left: box.left, right: box.right, screen: innerWidth };
          })()`);
          expectTrue(`XP line at ${scale}% font shows a combat penalty and a loss (saw ${JSON.stringify(seen)})`, seen.penalty.includes("% XP here") && seen.lost === "· -1.44M lost");
          expectTrue(`XP line at ${scale}% font is one line (saw ${JSON.stringify(seen)})`, seen.height <= seen.oneLine + 1);
          expectTrue(`XP penalty at ${scale}% font is the short form (saw ${JSON.stringify(seen)})`, /^· \d+% XP here$/.test(seen.penalty));
          expectTrue(`XP widget at ${scale}% font stays on screen (saw ${JSON.stringify(seen)})`, seen.left >= 0 && seen.right <= seen.screen);
        };
        const fontScale = async (value) => {
          await app.evaluate(`(() => { const el = document.getElementById("ov-font-scale"); el.value = ${js(String(value))}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
          await waitFile(() => overlayFile().fontScale === Number(value), `overlay.json saves fontScale ${value}`);
          await mapOverlay.until(`document.getElementById("hud").style.getPropertyValue("--ov-scale") === ${js(String(Number(value) / 100))}`, `overlay applies ${value}% font scale`, 5000);
        };
        const fontBefore = await app.evaluate(`document.getElementById("ov-font-scale").value`);
        await xpLineFits(fontBefore);
        await fontScale(150);
        await xpLineFits(150);
        await fontScale(fontBefore);
        await mapOverlay.until(`!document.querySelector('#hud [data-widget="xprisk"]').hidden`, "xprisk overlay shows outside edit mode during endgame map", 8000);
        const riskInfo = await mapOverlay.evaluate(`(() => {
          const root = document.querySelector('#hud [data-widget="xprisk"]');
          const track = root.querySelector('.pw-xprisk-track');
          const tag = root.querySelector('.pw-xprisk-tag')?.textContent?.trim() ?? "";
          const band = root.querySelector('.pw-xprisk-band');
          const tr = track.getBoundingClientRect();
          const br = band ? band.getBoundingClientRect() : null;
          const after = band ? getComputedStyle(band, '::after').backgroundImage : '';
          return {
            tag,
            width: band ? parseFloat(band.style.width) : null,
            left: band ? parseFloat(band.style.left) : null,
            mode: band?.dataset?.mode ?? null,
            boxSizing: band ? getComputedStyle(band).boxSizing : null,
            trackWidth: tr.width,
            bandRectWidth: br?.width ?? null,
            afterBg: after,
          };
        })()`);
        expectTrue(`xprisk overlay shows capped Est. label matching bar width (saw ${JSON.stringify(riskInfo)})`, riskInfo.tag.startsWith("Est. -") && riskInfo.tag.includes("at risk") && riskInfo.tag.includes("XP") && riskInfo.width != null && riskInfo.width > 0 && riskInfo.width < 10 && riskInfo.tag.startsWith(`Est. -${Math.round(riskInfo.width * 10) / 10}% at risk`));
        expectEqual("xprisk live band uses slice mode with border-box", [riskInfo.mode, riskInfo.boxSizing], ["slice", "border-box"]);
        expectTrue(`xprisk band borders stay inside computed width (${riskInfo.bandRectWidth} vs ${(riskInfo.trackWidth * riskInfo.width / 100).toFixed(2)})`, Math.abs(riskInfo.bandRectWidth - (riskInfo.trackWidth * riskInfo.width / 100)) <= 1);
        expectTrue(`xprisk right edge marks estimate with quiet dashed line (saw ${riskInfo.afterBg})`, riskInfo.afterBg.includes("repeating-linear-gradient"));
        expectTrue(`xprisk overlay does not claim full -1.44M XP when bar is under 10% (saw ${riskInfo.tag})`, !riskInfo.tag.includes("-1.44M XP"));
        expectEqual("xprisk overlay stays outside screen centre during endgame map", await mapOverlay.evaluate(WIDGETS_IN_SCREEN_CENTRE), []);
        if (ctx.shots) await mapOverlay.screenshot(path.join(ctx.shots, "overlay-xprisk.png"));
        await view("journey");
        const reading = await app.evaluate(`window.__TAURI__.core.invoke("set_experience", { character: ${js(CHARACTER)}, level: ${mapLevel}, percent: 6.3 }).then(s=>s.run)`);
        expectEqual("XP risk stops at the reading", reading.stats.deathXpAtRisk, reading.projectedXpInLevel);
        expectEqual("time to level uses the projected XP", reading.ttlSecs, Math.floor((reading.xpNeededInLevel - reading.projectedXpInLevel) * 3600 / reading.xpPerHour));
        await app.until("document.querySelector('#jx-xp-bar').ariaValueNow === '6.3'", "Journey matches the entered XP");
        const pace = await app.evaluate("[document.querySelector('#jx-xph').textContent, document.querySelector('#jx-ttl').textContent]");
        await mapOverlay.until(`document.querySelector('#hud .pw-xp-meta').textContent.startsWith(${js(pace[0] + "/h · " + pace[1])}) && document.querySelector('#hud .pw-xprisk-tag').textContent.includes("6.3% at risk")`, "locked overlay shows the same rate, time and risk");
        expectTrue("locked XP band aligns with the reading and has no handle", await mapOverlay.evaluate(`(() => {
          const band = document.querySelector('#hud .pw-xprisk-band').getBoundingClientRect();
          const track = document.querySelector('#hud .pw-xprisk-track').getBoundingClientRect();
          return Math.abs(band.left-track.left) < 1 && Math.abs(band.width/track.width-0.063)<0.005 && !document.querySelector('#hud .pw-xprisk-value');
        })()`));
        if (ctx.shots) await mapOverlay.screenshot(path.join(ctx.shots, "xp-risk-set.png"));
        await app.evaluate(click('#xp-form [type="button"]'));
        await mapOverlay.until(`Math.abs(parseFloat(document.querySelector('#hud .pw-xprisk-band')?.style.width) - ${riskInfo.width}) < 0.01`, "Use estimate restores the original band");

        const levelUpMs = baseMs - 1000;
        const deathActiveMs = baseMs + 50_000 - levelUpMs;
        const readingActiveMs = 11 * MINUTE + 1000;
        const laterMs = 5 * MINUTE;
        const runState = `window.__TAURI__.core.invoke("app_state").then((s) => s.run)`;
        const inLevelSecs = (secs) => `${runState}.then((run) => !run.gameFocused && run.levelTimes.at(-1)?.level === ${mapLevel} && run.levelTimes.at(-1)?.secs === ${secs})`;
        const autoHide = async (on) => {
          await view("overlay");
          if (await app.evaluate(`document.getElementById("ov-autohide").checked`) !== on) await app.evaluate(click("#ov-autohide"));
          await waitFile(() => (overlayFile().autoHideUnfocused !== false) === on, `overlay.json saves autoHideUnfocused ${on}`);
          await view("journey");
        };
        await autoHide(false);
        const paceLog = logWriter();
        paceLog.at(levelUpMs + readingActiveMs, `Generating level 78 area "MapBackwash" with seed 882233`);
        paceLog.at(levelUpMs + readingActiveMs, "[WINDOW] Lost focus");
        fs.appendFileSync(fx.clientTxt, paceLog.text());
        await app.until(inLevelSecs(readingActiveMs / 1000), "eleven active minutes pass after the level-up", 8000);
        const measured = await app.evaluate(`window.__TAURI__.core.invoke("set_experience", { character: ${js(CHARACTER)}, level: ${mapLevel}, percent: 30 }).then((s) => s.run)`);
        const needed = measured.xpNeededInLevel;
        const deathLoss = Math.round(needed * measured.deathXpPenaltyPct / 100);
        const perMs = Math.min((0.3 * needed + deathLoss) / readingActiveMs, 0.3 * needed / (readingActiveMs - deathActiveMs));
        const hourly = Math.round(perMs * 3_600_000);
        expectEqual("one reading after a level-up and a death measures the pace", measured.xpRateMeasured, true);
        expectTrue(`measured pace counts from the level-up (saw ${measured.xpPerHour}, want ${hourly})`, Math.abs(measured.xpPerHour - hourly) <= 1);
        expectEqual("projection starts at the reading", measured.projectedXpInLevel, Math.round(0.3 * needed));
        await app.until(`document.getElementById("xp-rate").textContent === "Measured XP/h"`, "Journey labels the pace as measured");
        const laterLog = logWriter();
        laterLog.at(levelUpMs + readingActiveMs, "[WINDOW] Gained focus");
        laterLog.at(levelUpMs + readingActiveMs + laterMs, `Generating level 78 area "MapBackwash" with seed 882233`);
        laterLog.at(levelUpMs + readingActiveMs + laterMs, "[WINDOW] Lost focus");
        fs.appendFileSync(fx.clientTxt, laterLog.text());
        lastLogMs = levelUpMs + readingActiveMs + laterMs;
        await app.until(inLevelSecs((readingActiveMs + laterMs) / 1000), "five more active minutes pass", 8000);
        const later = await app.evaluate(runState);
        const projected = Math.round(0.3 * needed + laterMs * later.xpPerHour / 3_600_000);
        expectTrue(`projection moves at the measured pace (saw ${later.projectedXpInLevel}, want ${projected})`, later.xpRateMeasured && Math.abs(later.projectedXpInLevel - projected) <= 1);
        expectEqual("time to level uses the measured pace", later.ttlSecs, Math.floor((needed - later.projectedXpInLevel) * 3600 / later.xpPerHour));
        const bandEnd = 100 * later.projectedXpInLevel / needed;
        const bandWidth = 100 * Math.min(deathLoss, later.projectedXpInLevel) / needed;
        const band = await mapOverlay.until(`(() => {
          const node = document.querySelector('#hud .pw-xprisk-band');
          const track = document.querySelector('#hud .pw-xprisk-track').getBoundingClientRect();
          const r = node?.getBoundingClientRect();
          return node && Math.abs(parseFloat(node.style.left) + parseFloat(node.style.width) - ${bandEnd}) < 0.01
            && { left: parseFloat(node.style.left), width: parseFloat(node.style.width), right: 100 * (r.right - track.left) / track.width };
        })()`, `XP band ends at the projected ${bandEnd.toFixed(2)}%`);
        expectTrue(`XP band is the death loss wide and drawn there (saw ${JSON.stringify(band)}, want width ${bandWidth}, end ${bandEnd})`, Math.abs(band.width - bandWidth) < 0.01 && Math.abs(band.right - bandEnd) < 0.2);
        await app.evaluate(click('#xp-form [type="button"]'));
        const focusLog = logWriter();
        focusLog.at(lastLogMs, "[WINDOW] Gained focus");
        fs.appendFileSync(fx.clientTxt, focusLog.text());
        await app.until(`${runState}.then((run) => run.gameFocused)`, "the game has focus again");
        await autoHide(true);
        expectEqual("map death overlay problems", mapOverlay.problems, []);
      } finally {
        mapOverlay.detach();
      }
      await setOverlayVisible(false);
      await view("journey");
      await app.evaluate(`(() => { const btn = document.getElementById("jx-timeline-btn"); if (btn && btn.getAttribute("aria-pressed") !== "true") btn.click(); return true; })()`);
      await app.until(`!document.getElementById("jx-atlas").hidden`, "Journey Timeline shows Atlas panel for auto-tracking check", 8000);
      const atlasLog = logWriter();
      atlasLog.at(lastLogMs + 1000, `: You have received 2 Atlas Skill Points.`);
      atlasLog.at(lastLogMs + 2000, `: You have received 2 Breach Atlas Skill Points.`);
      atlasLog.at(lastLogMs + 3000, `: You have received 1 Boss Atlas Skill Point.`);
      lastLogMs += 3000;
      fs.appendFileSync(fx.clientTxt, atlasLog.text());
      const atlasGame = await app.evaluate(`window.__TAURI__.core.invoke("get_game_data")`);
      const atlasCap = atlasGame.atlas.reduce((sum, tree) => sum + (tree.notables ?? 0), 0);
      await app.until(`${text("#jx-atlas-badge")} === "5/${atlasCap} · Not certain"`, "Atlas badge auto-tracks Client.txt Atlas Skill Point books", 8000);
      expectTrue("Atlas badge has explanatory tooltip", (await app.evaluate(`document.getElementById("jx-atlas-badge").title`)).includes("Client.txt") && (await app.evaluate(`document.getElementById("jx-atlas-badge").title`)).includes("PoB2"));
      const atlasSnap = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("autoAtlasCounts tracks Generic, Breach, and Boss", atlasSnap.run?.autoAtlasCounts, { Boss: 1, Breach: 2, Generic: 2 });
      await app.evaluate(`document.getElementById("jx-atlas").open = true`);
      await app.evaluate(click('#jx-atlas-rows .jx-atlas-row:first-child button[aria-label^="Add point to"]'));
      await app.until(`${text("#jx-atlas-badge")} === "6/${atlasCap} · Not certain"`, "Atlas manual + starts from auto-tracked count", 5000);
      await waitFile(() => progress().atlasOverrides?.Generic === 3 && progress().atlasCounts?.Generic === 3, "progress.json saves atlasOverrides and atlasCounts");
      await app.evaluate(`document.getElementById("jx-atlas").scrollIntoView({ block: "center" })`);
      await shot("journey-atlas-auto");
      await view("settings");
      await app.evaluate(click('[data-subnav="settings"] [data-sub="sync"]'));
      await app.until(`document.getElementById("settings").dataset.sub === "sync"`, "Wayofexile.com sync tab opens for mapRuns privacy check");
      await app.evaluate(`(() => { const el = document.getElementById("sy-server"); el.value = ${js(uploadSrv.base)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#sy-enabled"));
      await app.until(`document.getElementById("sy-enabled").checked && !document.getElementById("sy-check").disabled`, "enabling sync unlocks controls for mapRuns privacy check");
      const meBeforeMap = uploadSrv.requests.filter((r) => r === "GET /api/v1/installs/me").length;
      await app.evaluate(click("#sy-check"));
      await waitFile(() => uploadSrv.requests.filter((r) => r === "GET /api/v1/installs/me").length > meBeforeMap, "Test connection called GET /api/v1/installs/me for mapRuns privacy check");
      await app.until(`${text("#sy-badge")} === "Connected" && !document.getElementById("sy-sync").disabled`, "Test connection registers install for mapRuns privacy check", 8000);
      const beforeMapSync = uploadSrv.payloads.length;
      await app.evaluate(click("#sy-sync"));
      try {
        await waitFile(() => uploadSrv.payloads.length > beforeMapSync, "Sync now sent mapRuns payload", 8000);
      } catch (err) {
        const syErr = await app.evaluate(text("#sy-error")).catch(() => "");
        const syBadge = await app.evaluate(text("#sy-badge")).catch(() => "");
        throw new Error(`${err.message}\n    badge=${JSON.stringify(syBadge)} error=${JSON.stringify(syErr)} requests=${JSON.stringify(uploadSrv.requests)} payloads=${uploadSrv.payloads.length}`);
      }
      await app.until(`!document.getElementById("sy-sync").disabled`, "Sync now finishes for mapRuns privacy check", 8000);
      const mapUpload = uploadSrv.payloads[uploadSrv.payloads.length - 1];
      expectTrue("uploaded mapRuns is non-empty", mapUpload.parsed.areas.mapRuns.length > 0);
      expectTrue("uploaded mapRuns includes Rustbowl death", mapUpload.parsed.areas.mapRuns.some((run) => run.areaId === "MapRustbowl" && run.deaths === 1));
      expectTrue("uploaded mapRuns omit xpLost and xpLostPct", mapUpload.parsed.areas.mapRuns.every((run) => !("xpLost" in run) && !("xpLostPct" in run)));
      expectTrue("uploaded levelTimes is non-empty", mapUpload.parsed.levels.levelTimes.length > 0);
      expectTrue("uploaded levelTimes omit xpLost and xpLostPct", mapUpload.parsed.levels.levelTimes.every((entry) => !("xpLost" in entry) && !("xpLostPct" in entry)));
      await app.evaluate(click("#sy-enabled"));
      await app.until(`!document.getElementById("sy-enabled").checked && ${text("#sy-badge")} === "Off"`, "turning sync off after mapRuns privacy check", 8000);
      await view("journey");
      await noBanner("maps");
      noProblems("maps");
    });

    await check("app: Gear links & crawls poe.ninja character, Tree scrubs & toggles passives, Filter inspects & writes override", async () => {
      await view("gear");
      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = "https://poe.ninja/poe2/profile/demo-account-0001/forbiddenrites/character/NotOnLadder"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#gr-link-btn"));
      await app.until(`!document.getElementById("gr-status").hidden && ${text("#gr-status")}.includes("poe.ninja/poe2/pob/<id>")`, "404 on personal profile character suggests poe.ninja/poe2/pob/<id> fallback", 10_000);
      expectTrue("404 hint explains missing public ladder snapshot", (await app.evaluate(text("#gr-status"))).includes("no public ladder snapshot"));

      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = "https://poe.ninja/poe2/profile/demo-account-0001/forbiddenrites/character/DemoProfileExile?timemachine=week-2"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#gr-link-btn"));
      await app.until(`!document.getElementById("gr-summary").hidden && document.querySelectorAll("#gr-items .gr-card").length >= 1`, "poe.ninja profile character links and renders equipped gear", 10_000);
      expectTrue("Gear badge shows character name", (await app.evaluate(text("#gr-badge"))).includes("DemoProfileExile"));
      expectTrue("Gear renders equipped skills", (await app.evaluate(count("#gr-skills .gr-skill"))) >= 1);
      await shot("gear");
      const ninjaLoaded = (await app.evaluate(appState)).linkedCharacter;
      expectTrue(`a poe.ninja character keeps its https page address (saw ${ninjaLoaded.url})`, ninjaLoaded.url.startsWith("https://poe.ninja/poe2/"));
      expectEqual("a link load saves the link as the page link", ninjaLoaded.pageUrl, ninjaLoaded.url);
      expectEqual("a character loaded from a poe.ninja link offers its page", await app.evaluate(text("#gr-page-open")), "Open on poe.ninja");
      expectEqual("a character loaded from a link has no Add page link", await app.evaluate(`document.getElementById("gr-page-edit")`), null);
      await captureSummary("page-from-link");
      await app.evaluate(click("#gr-page-open"));
      await app.until(lastOpenedPageIs(ninjaLoaded.url), "Open on poe.ninja opens exactly the loaded address and starts no browser in an isolated home");

      await view("tree");
      await app.until(`document.getElementById("tr-empty").hidden === true`, "Passive tree graph loads into canvas", 10_000);
      expectTrue("Tree shows allocated passives from poe.ninja/Client.txt", Number(await app.evaluate(text("#tr-stat-alloc"))) >= 1);
      await app.evaluate(`(() => { const el = document.getElementById("tr-lvl"); el.value = "80"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      expectEqual("Tree scrubber updates readout", await app.evaluate(text("#tr-lvl-val")), "Lv 80");
      await app.evaluate(`(() => { const el = document.getElementById("tr-search"); el.value = "Beef"; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); return true; })()`);
      await app.until(`Boolean(document.getElementById("tr-toggle-alloc"))`, "Searching and pressing Enter selects matching node in inspector");
      const beforeToggle = await app.evaluate(text("#tr-toggle-alloc"));
      await app.evaluate(click("#tr-toggle-alloc"));
      await app.until(`document.getElementById("tr-toggle-alloc").textContent.trim() !== ${js(beforeToggle)}`, "Toggling passive allocation updates inspector");
      expectEqual("Clear manual button visible after manual toggle", await app.evaluate(`document.getElementById("tr-clear-manual").hidden`), false);
      await shot("tree");
      await app.evaluate(click("#tr-clear-manual"));
      await app.until(`document.getElementById("tr-clear-manual").hidden === true`, "Clear manual resets manual passive overrides");

      await view("filter");
      await app.until(`document.getElementById("fl-code").textContent.includes("Way of Exile level-sync override")`, "Filter tab shows generated level-sync rules");
      expectTrue("Filter tab lists DemoLocal.filter", (await app.evaluate(text("#fl-installed"))).includes("DemoLocal.filter"));
      await app.evaluate(click("#fl-write"));
      await app.until(`document.getElementById("fl-written-path").textContent.includes("wayofexile-level-sync.filter")`, "Write filter button creates wayofexile-level-sync.filter");
      expectTrue("wayofexile-level-sync.filter exists on disk", fs.existsSync(path.join(fx.docs, "wayofexile-level-sync.filter")));
      await shot("filter");

      await view("gear");
      await app.evaluate(click("#gr-change-btn"));
      await app.until(`!document.getElementById("gr-link-form").hidden`, "Change link opens Gear URL form");
      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = "https://poe.ninja/poe2/pob/ninja-pob-1"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#gr-link-btn"));
      await app.until(`document.getElementById("gr-link-form").hidden && ${text("#gr-summary")}.includes("Stormweaver")`, "poe.ninja PoB link updates Gear snapshot", 10_000);
      const pobSummary = await app.evaluate(text("#gr-summary .gr-char-meta span"));
      expectTrue(`poe.ninja PoB summary has no stray separators (saw ${pobSummary})`, !pobSummary.startsWith("·") && !pobSummary.includes("·  ·") && !pobSummary.includes("··"));
      expectTrue("poe.ninja PoB link renders equipped gear", (await app.evaluate(count("#gr-items .gr-card"))) >= 1);
      expectTrue("poe.ninja PoB link renders equipped skills", (await app.evaluate(count("#gr-skills .gr-skill"))) >= 1);
      await app.evaluate(click("#gr-unlink-btn"));
      await app.until(`document.getElementById("gr-summary").hidden === true`, "Unlink clears linked poe.ninja character");

      await view("journey");
      await app.evaluate(`(() => { const btn = document.querySelector('#jx-tape [data-lane="passives"] .jx-stepbtn'); if (!btn) return false; btn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true })); return true; })()`);
      await app.until(`document.getElementById("jx-hovertip").hidden === false && document.getElementById("jx-hovertip").textContent.includes("+")`, "Hovering passive tile shows rich tooltip with stats", 5000);
      await shot("journey-tooltip");
      await app.evaluate(`(() => { const btn = document.querySelector('#jx-tape [data-lane="passives"] .jx-stepbtn'); btn?.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true })); return true; })()`);

      await view("overlay");
      expectEqual("default overlay opacity is 0", await app.evaluate(`Number(document.getElementById("ov-opacity").value)`), 0);
      expectEqual("overlay opacity min allows 0%", await app.evaluate(`document.getElementById("ov-opacity").min`), "0");
      await app.evaluate(`(() => { const el = document.getElementById("ov-opacity"); el.value = "0"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.until(`document.getElementById("pw-stage").dataset.transparent === "true"`, "Setting opacity to 0% enables transparent overlay background");
      await app.evaluate(`(() => { const el = document.getElementById("ov-font-scale"); el.value = "120"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.until(`document.getElementById("ov-font-scale-out").textContent.trim() === "120%"`, "Font size slider updates readout to 120%");
      await app.evaluate(`(() => { const el = document.getElementById("ov-accent-color"); el.value = "#f59e0b"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await waitFile(() => overlayFile().opacity === 0 && overlayFile().fontScale === 120 && overlayFile().accentColor === "#f59e0b", "overlay.json saves 0% opacity, 120% font scale, and custom accent color");
      await shot("overlay-style");

      await view("journey");
      const toSelect = logWriter();
      areaLines(toSelect, Math.max(Date.now(), lastLogMs + 1000), "CharacterSelect", 1);
      fs.appendFileSync(fx.clientTxt, toSelect.text());
      await app.until(`${text("#char-btn-name")} === ${js(CHARACTER)} && !document.getElementById("char-state").hidden && ${text("#char-state")} === "Assumed"`, "CharacterSelect keeps last played character assumed in rail", 8000);
      expectEqual("CharacterSelect keeps gate hidden while assumed", await app.evaluate(`document.getElementById("jx-char-gate").hidden`), true);
      await app.evaluate(click("#char-btn"));
      await app.until(`document.getElementById("characters").open`, "Characters dialog opens for explicit wait");
      await app.evaluate(click("#char-wait-btn"));
      await app.until(`document.getElementById("jx-char-gate").hidden === false && document.getElementById("jx-hero").hidden === true`, "Wait for in-game detection opens waiting-for-character gate", 8000);
      expectEqual("top bar character button shows Waiting...", await app.evaluate(text("#char-btn-name")), "Waiting...");
      expectTrue("known character appears in overview picker", (await app.evaluate(text("#jx-char-gate-list"))).includes(CHARACTER));
      await shot("journey-char-wait");

      await app.evaluate(`(() => { const input = document.getElementById("jx-char-gate-input"); input.value = "SecondExile"; document.querySelector("#jx-char-gate-add button").click(); return true; })()`);
      await app.until(`document.getElementById("jx-char-gate").hidden === true && ${text("#char-btn-name")} === "SecondExile"`, "Adding/picking SecondExile loads character into overview");
      expectEqual("SecondExile has isolated empty ticks", progress().tickedStepIds, []);

      await app.evaluate(click("#char-btn"));
      await app.until(`document.getElementById("characters").open && ${count("#chars-list li")} >= 2`, "Characters dialog lists multiple known characters");
      await app.evaluate(`(() => { const row = [...document.querySelectorAll("#chars-list li")].find((li) => li.textContent.includes(${js(CHARACTER)})); row?.querySelector("button")?.click(); return true; })()`);
      await app.until(`!document.getElementById("characters").open && ${text("#char-btn-name")} === ${js(CHARACTER)}`, "Switching back to original character restores its profile");

      await noBanner("tree-gear-filter");
      noProblems("tree-gear-filter");
    });

    await check("app: Gear preserves XML paste, bare links, waiting isolation, set-specific grading, and Tree handles overrides and weapon sets 1-3", async () => {
      const encodePob = (xml) => zlib.deflateSync(Buffer.from(xml, "utf8")).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const makeDuelistXml = (set3Mods, includeClassOverride = true) => `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="72" className="Duelist" ascendClassName="Master at Arms"/>
  <Tree activeSpec="1">
    <Spec title="Weapon Sets" nodes="25482,61472,36389,53989,60620,45992,54485,51702,50042${includeClassOverride ? ",64678" : ""}" ascendancyInternalId="Duelist1">
      <WeaponSet1 nodes="61472,36389"/>
      <WeaponSet2 nodes="60620,45992,53989"/>
      <WeaponSet3 nodes="54485,57703"/>
    </Spec>
  </Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemIceNova" nameSpec="Ice Nova" level="16" quality="20" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemChanceToFreeze" nameSpec="Chance to Freeze" level="16" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
Demo Fang
Rattling Sceptre
Item Level: 70
Implicits: 0
+25 to maximum Mana
16% increased Spell Damage
    </Item>
    <Item id="2">
Rarity: RARE
Demo Edge
Rattling Sceptre
Item Level: 70
Implicits: 0
+20 to Spirit
+15% to Cold Resistance
    </Item>
    <Item id="3">
Rarity: RARE
Demo Pike
Rattling Sceptre
Item Level: 72
Implicits: 0
${set3Mods}
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Weapon 1 Swap" itemId="2"/>
      <Slot name="Weapon 1 Set 3" itemId="3"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>`;
      const duelistXml = makeDuelistXml("+40 to maximum Life\n+18% to Fire Resistance", true);
      const duelistBuildXml = makeDuelistXml("+99 to Armour\n+30% to Chaos Resistance", true);
      const duelistCode = encodePob(duelistXml);
      pastedCode = duelistCode;
      const wsBuildJson = JSON.stringify({
        name: "Demo Duelist Sets",
        author: "Fixture Author",
        ascendancy: "Duelist1",
        skills: [
          { id: "Metadata/Items/Gems/SkillGemIceNova", level_interval: [1, 80], support_skills: [] },
        ],
        inventory_slots: [],
        passives: [
          { id: "strength102" },
          { id: "strength107", weapon_set: 1 },
          { id: "rage21", weapon_set: 1 },
          { id: "strength106", weapon_set: 2 },
          { id: "armour22", weapon_set: 2 },
          { id: "rage20", weapon_set: 2 },
          { id: "strength105", weapon_set: 3 },
          { id: "attributes32", weapon_set: 3 },
          { id: "strength104" },
          { id: "projectiles18" },
        ],
      });

      const beforeChars = await app.evaluate(`window.__TAURI__.core.invoke("app_state").then((s) => s.characters.map((c) => c.name))`);
      await view("gear");
      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = "https://pobb.in/demo-pob"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#gr-link-btn"));
      await app.until(`!document.getElementById("gr-summary").hidden && ${text("#gr-summary")}.includes("Blood Mage")`, "named character saves linked snapshot before waiting-mode test", 10_000);
      const linkedState = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectTrue("named character has logged passive armour7 before waiting mode", linkedState.run.allocatedPassiveIds.includes("armour7"));
      const linkedCharEntry = linkedState.characters.find((c) => c.name === CHARACTER);
      expectEqual("pobb.in linked character reports snapshotSource pobb.in", linkedCharEntry?.snapshotSource, "pobb.in");
      expectEqual("pobb.in linked character sets hasPoeninjaLink false", linkedCharEntry?.hasPoeninjaLink, false);

      await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
      await app.until(`${text("#gr-badge")} === "Not loaded"`, "clearing active character enters waiting mode with isolated _default snapshot", 8000);
      const waiting = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("waiting does not inherit the prior build", waiting.progress.selectedBuildId, null);
      await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(linkedState.activeBuild.id)} })`);
      const gateText = await app.evaluate(`document.getElementById("jx-char-gate-list")?.textContent ?? ""`);
      expectTrue(`waiting-mode character picker shows pobb.in badge (saw ${gateText})`, gateText.includes("pobb.in") && !gateText.includes("poe.ninja"));
      expectEqual("#gr-url is a textarea preserving newlines", await app.evaluate(`document.getElementById("gr-url").tagName`), "TEXTAREA");
      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = ${js(duelistXml)}; el.dispatchEvent(new Event("input", { bubbles: true })); return el.value.includes("\\n"); })()`);
      expectTrue("#gr-url textarea preserved XML newlines", await app.evaluate(`document.getElementById("gr-url").value.includes("\\n")`));
      await app.evaluate(click("#gr-link-btn"));
      await app.until(`!document.getElementById("gr-summary").hidden && ${text("#gr-summary")}.includes("Master at Arms")`, "raw multi-line PoB2 XML loads Duelist snapshot without selecting a character", 10_000);
      const afterAnon = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("anonymous PoB2 XML paste does not create bogus characters", afterAnon.characters.map((c) => c.name).sort(), beforeChars.sort());
      expectEqual("waiting mode excludes previous character logged passive armour7 (1913)", afterAnon.allocatedPassiveGraphIds.includes(1913), false);
      const set1OnlyGrades = (afterAnon.linkedCharacter?.equippedItems ?? []).map((item) => ({ slot: item.slot, gradePct: item.gradePct, verdict: item.verdict }));
      expectTrue("Set 1 grades against active Set 1-only build", set1OnlyGrades[0]?.slot === "Weapon 1" && set1OnlyGrades[0]?.gradePct !== null && set1OnlyGrades[0]?.verdict !== null);
      expectEqual("Set 2 and Set 3 stay ungraded against Set 1-only build", set1OnlyGrades.slice(1), [
        { slot: "Weapon 1 (Set 2)", gradePct: null, verdict: null },
        { slot: "Weapon 1 (Set 3)", gradePct: null, verdict: null },
      ]);
      const set1OnlyBadges = await app.evaluate(`[...document.querySelectorAll("#gr-items .gr-card")].map((card) => ({ slot: card.querySelector(".gr-slot").textContent.trim(), badge: card.querySelector(".sd-badge").textContent.trim() }))`);
      expectEqual("Set 2 and Set 3 UI badges show neutral rarity against Set 1-only build", set1OnlyBadges.slice(1), [
        { slot: "Weapon 1 (Set 2)", badge: "Rare" },
        { slot: "Weapon 1 (Set 3)", badge: "Rare" },
      ]);
      expectEqual("anonymous PoB2 XML paste keeps Refresh hidden", await app.evaluate(`document.getElementById("gr-refresh-btn").hidden`), true);
      expectEqual("anonymous PoB2 XML paste shows Clear button", await app.evaluate(`document.getElementById("gr-unlink-btn").hidden`), false);
      expectEqual("anonymous PoB2 XML paste clears input box", await app.evaluate(`document.getElementById("gr-url").value`), "");
      expectEqual("a pasted PoB2 XML offers Add page link", await app.evaluate(text("#gr-page-edit")), "Add page link");
      expectEqual("a pasted PoB2 XML has no page to open yet", await app.evaluate(`document.getElementById("gr-page-open")`), null);
      expectTrue("raw PoB2 XML parsed item mods cleanly", (await app.evaluate(count("#gr-items .gr-mods li"))) >= 6);
      const gearSummary = await app.evaluate(text("#gr-summary"));
      expectTrue(`Gear summary notes PoB2 paste (saw ${gearSummary})`, gearSummary.includes("PoB2 paste") && gearSummary.includes("Level 72 Master at Arms"));
      const slots = await app.evaluate(`[...document.querySelectorAll("#gr-items .gr-slot")].map((el) => el.textContent.trim())`);
      expectEqual("Gear renders Weapon Set 1, 2, and 3 slots", slots, ["Weapon 1", "Weapon 1 (Set 2)", "Weapon 1 (Set 3)"]);
      expectEqual("PoB2 WeaponSet1/2/3 parsed into allocatedPassiveWeaponSets including Set 3-only and cross-set nodes", afterAnon.allocatedPassiveWeaponSets, {
        36389: 1,
        45992: 2,
        53989: 2,
        54485: 3,
        57703: 3,
        60620: 2,
        61472: 1,
      });
      await shot("gear-pob");

      await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(CHARACTER)} })`);
      await app.until(`${text("#gr-summary")}.includes("Blood Mage")`, "named character snapshot stayed untouched after waiting-mode paste", 8000);
      await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
      await app.until(`${text("#gr-summary")}.includes("Master at Arms")`, "returning to waiting mode restores _default snapshot", 8000);

      const requestsBeforePage = buildSrv.requests.length;
      const uploadRequestsBeforePage = uploadSrv.requests.length;
      const savedPage = "https://poe.ninja/poe2/profile/demo-account-0001/forbiddenrites/character/DemoProfileExile";
      await captureSummary("page-code-no-link");
      await app.evaluate(click("#gr-page-edit"));
      await app.until(`document.activeElement?.id === "gr-page-url"`, "Add page link opens one field with the cursor in it");
      await captureSummary("page-field-open");
      expectEqual("the page link field is labelled", await app.evaluate(`document.querySelector('label[for="gr-page-url"]')?.textContent.trim()`), "Page link");
      expectEqual("Add page link reports the field as open", await app.evaluate(`document.getElementById("gr-page-edit").getAttribute("aria-expanded")`), "true");
      const refusedAddresses = ["http://poe.ninja/poe2/pob/demo", "file:///C:/Windows/notepad.exe", "javascript:alert(1)", "https://user:secret@poe.ninja/poe2/pob/demo", "https://@poe.ninja/x", "https://poe.ninja/a b", "https:///no-host", "https://poe.ninja:99999/x", "https://localhost/x", "https://0x7f.1/x", "https://poe.ninja./x", "https://poe.ninja/x\"--flag", "https://poe.ninja/<b>", "https://poe.ninja/\u202egnp.exe", "https://poe.ninja/x\u200b", "https:poe.ninja/x", "localhost/x"];
      for (const refused of refusedAddresses) {
        const outcome = await app.evaluate(invokeOutcome("set_page_link", { url: refused }));
        expectTrue(`set_page_link refuses ${JSON.stringify(refused)} (saw ${outcome})`, outcome !== "done" && outcome.length > 0);
      }
      const backslash = await app.evaluate(invokeOutcome("set_page_link", { url: "https:\\\\poe.ninja\\x" }));
      expectTrue(`a backslash is refused by name (saw ${backslash})`, backslash.includes("backslash"));
      await app.evaluate(`(() => { const input = document.getElementById("gr-page-url"); input.value = "javascript:alert(1)"; document.getElementById("gr-page-form").requestSubmit(); return true; })()`);
      await app.until(`!document.getElementById("gr-page-error").hidden && ${text("#gr-page-error")}.includes("https://")`, "the field gives the app's own message, not the browser's");
      expectEqual("a refused address saves nothing", (await app.evaluate(appState)).linkedCharacter.pageUrl ?? null, null);
      await app.evaluate(`(() => { const input = document.getElementById("gr-page-url"); input.focus(); input.setSelectionRange(3, 7); return true; })()`);
      const metaBefore = await app.evaluate(text("#gr-summary .gr-char-meta"));
      await app.evaluate(`window.__TAURI__.core.invoke("toggle_passive_node", { graphId: 1913, allocated: true })`);
      await app.until(`${text("#gr-summary .gr-char-meta")} !== ${js(metaBefore)}`, "a live update redraws the summary box while the field is open");
      expectEqual("typed text, caret, focus and the shown error survive a live update", await app.evaluate(`(() => { const input = document.getElementById("gr-page-url"); return [input.value, input.selectionStart, input.selectionEnd, document.activeElement === input, !document.getElementById("gr-page-error").hidden]; })()`), ["javascript:alert(1)", 3, 7, true, true]);
      await app.evaluate(`window.__TAURI__.core.invoke("clear_manual_passives")`);
      const barePage = savedPage.slice("https://".length);
      await app.evaluate(`(() => { document.getElementById("gr-page-url").value = ${js(barePage)}; document.getElementById("gr-page-form").requestSubmit(); return true; })()`);
      await app.until(`${text("#gr-page-open")} === "Open on poe.ninja" && !document.getElementById("gr-page-form")`, "a bare poe.ninja address typed in the field is saved with https:// in front");
      expectEqual("focus moves to the open button after saving", await app.evaluate(`document.activeElement?.id`), "gr-page-open");
      expectEqual("a saved page link can be changed", await app.evaluate(text("#gr-page-edit")), "Change page link");
      await captureSummary("page-code-saved-link");
      const withPage = await app.evaluate(appState);
      expectEqual("the page link is saved with the snapshot", withPage.linkedCharacter.pageUrl, savedPage);
      expectEqual("Rust gives the page its checked address and host", withPage.characterPage, { url: savedPage, host: "poe.ninja" });
      expectEqual("a saved page link does not link the character for Refresh", withPage.linkedPoeninjaUrl, null);
      expectEqual("Refresh stays hidden with a saved page link", await app.evaluate(`document.getElementById("gr-refresh-btn").hidden`), true);
      expectEqual("progress.json keeps the page link out of poeninjaLinks", Object.values(progress().poeninjaLinks ?? {}).includes(savedPage), false);
      expectEqual("progress.json stores the page link with the waiting-mode snapshot", progress().linkedCharacters?._default?.pageUrl, savedPage);
      await app.evaluate(click("#gr-page-open"));
      await app.until(lastOpenedPageIs(savedPage), "Open on poe.ninja opens exactly the saved page link");
      const loadCode = async (code, what) => {
        const before = (await app.evaluate(appState)).linkedCharacter?.fetchedTsMs ?? 0;
        await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(code)} })`);
        await app.until(`${appState}.then((s) => (s.linkedCharacter?.fetchedTsMs ?? 0) > ${before})`, what, 10_000);
        return app.evaluate(appState);
      };
      const sameAsCode = await loadCode(duelistCode, "the same snapshot as a share code loads in waiting mode");
      expectEqual("waiting mode keeps the link for the same XML", sameAsCode.linkedCharacter.pageUrl, savedPage);
      expectEqual("a share code keeps Refresh off", sameAsCode.linkedPoeninjaUrl, null);
      const newerCode = encodePob(duelistXml.replace('<Build level="72"', '<Build level="73"'));
      const afterNewerCode = await loadCode(newerCode, "a different share code replaces the waiting-mode snapshot");
      expectEqual("in waiting mode a different XML starts without a link", afterNewerCode.linkedCharacter.pageUrl ?? null, null);
      await app.until(`${text("#gr-page-edit")} === "Add page link" && !document.getElementById("gr-page-open")`, "a different XML in waiting mode offers Add page link");
      await loadCode(duelistCode, "the first XML comes back in waiting mode");
      await app.until(`${text("#gr-page-open")} === "Open on poe.ninja"`, "the same XML in waiting mode takes its link back from history");
      const waitingHistory = await app.evaluate(historyOf("_default"));
      expectEqual("waiting-mode history: the returning XML, the different code without a link, then the XML with the saved link", waitingHistory.slice(0, 3).map((entry) => [entry.origin, entry.level, entry.pageUrl]), [["code", 72, savedPage], ["code", 73, null], ["xml", 72, savedPage]]);
      expectTrue("history entries hold no XML and no full summary", waitingHistory.every((entry) => !("xml" in entry) && !("calc" in entry) && typeof entry.xmlHash === "string"));
      expectEqual("app_state counts the history without sending it", [(await app.evaluate(appState)).snapshotHistoryCount, "snapshotHistory" in afterNewerCode], [waitingHistory.length, false]);
      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(duelistCode)} })`);
      expectEqual("the same share code twice adds no entry", (await app.evaluate(historyOf("_default"))).length, waitingHistory.length);
      const namedHistory = await app.evaluate(historyOf(CHARACTER));
      expectTrue(`the named character has its own history (${namedHistory.length})`, namedHistory.length >= 1 && namedHistory.every((entry) => entry.character === CHARACTER));
      expectTrue("waiting-mode history holds only waiting-mode snapshots", waitingHistory.every((entry) => entry.character === "_default"));
      expectEqual("the named character's pobb.in entry keeps its link", [namedHistory[0]?.origin, namedHistory[0]?.pageUrl], ["link", "https://pobb.in/demo-pob"]);
      await sleep(300);
      expectEqual("saving, opening and keeping a page link sends no request", [buildSrv.requests.slice(requestsBeforePage), uploadSrv.requests.slice(uploadRequestsBeforePage)], [[], []]);
      await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(CHARACTER)} })`);
      await app.until(`${text("#gr-summary")}.includes("Blood Mage") && ${text("#gr-page-open")} === "Open on pobb.in"`, "the named character keeps its own pobb.in page", 8000);
      await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
      await app.until(`${text("#gr-summary")}.includes("Master at Arms") && ${text("#gr-page-open")} === "Open on poe.ninja"`, "waiting mode keeps its own page link", 8000);
      await app.evaluate(click("#gr-page-edit"));
      await app.until(`document.getElementById("gr-page-url")?.value === ${js(savedPage)}`, "Change page link opens the field with the saved link");
      await app.evaluate(`document.getElementById("gr-page-url").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
      await app.until(`!document.getElementById("gr-page-form") && document.activeElement?.id === "gr-page-edit"`, "Escape closes the field and returns focus");
      await app.evaluate(click("#gr-page-edit"));
      await app.until(`Boolean(document.getElementById("gr-page-remove"))`, "a saved page link offers Remove");
      await app.evaluate(click("#gr-page-remove"));
      await app.until(`${text("#gr-page-edit")} === "Add page link" && !document.getElementById("gr-page-open")`, "Remove takes the page link away");

      await app.evaluate(click("#gr-change-btn"));
      await app.until(`!document.getElementById("gr-link-form").hidden`, "Change opens Gear input for bare host link");
      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = "pobb.in/demo-pob"; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return true; })()`);
      await app.until(`document.getElementById("gr-link-form").hidden && ${text("#gr-summary")}.includes("Blood Mage")`, "bare pobb.in link submits via Enter and loads into Gear", 10_000);
      expectEqual("bare pobb.in link keeps Refresh visible", await app.evaluate(`document.getElementById("gr-refresh-btn").hidden`), false);
      expectEqual("a pobb.in link load offers its page", await app.evaluate(text("#gr-page-open")), "Open on pobb.in");
      const pobbinPage = (await app.evaluate(appState)).linkedCharacter.url;
      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(duelistCode)} })`);
      await app.until(`${text("#gr-summary")}.includes("Master at Arms") && document.getElementById("gr-refresh-btn").hidden`, "a share code after a link load turns Refresh off", 10_000);
      expectEqual("in waiting mode a code of another character does not take the link of the one before", (await app.evaluate(appState)).linkedCharacter.pageUrl ?? null, null);
      expectEqual("and offers Add page link", await app.evaluate(text("#gr-page-edit")), "Add page link");
      const historyBeforeClear = await app.evaluate(historyOf("_default"));
      await app.evaluate(click("#gr-unlink-btn"));
      await app.until(`document.getElementById("gr-summary").hidden === true`, "Clear removes _default snapshot cleanly");
      const historyAfterClear = await app.evaluate(historyOf("_default"));
      expectEqual("Clear only unloads: every history entry stays", historyAfterClear, historyBeforeClear);
      expectEqual("Clear keeps the link in its history entry", [historyAfterClear[0]?.origin, historyAfterClear[0]?.pageUrl ?? null, historyAfterClear[1]?.origin, historyAfterClear[1]?.pageUrl], ["code", null, "link", pobbinPage]);

      await app.evaluate(`(() => { const el = document.getElementById("gr-url"); el.value = ${js(duelistCode)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(click("#gr-link-btn"));
      await app.until(`!document.getElementById("gr-summary").hidden && ${text("#gr-summary")}.includes("Master at Arms")`, "Duelist PoB2 share code reloads into waiting mode", 10_000);
      expectEqual("Clear removed the page link", await app.evaluate(text("#gr-page-edit")), "Add page link");

      const nonDuelistBuild = await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(JSON.stringify({ name: "Demo Witch Plain", author: "Fixture Author", ascendancy: "Witch1", skills: [{ id: "Metadata/Items/Gems/SkillGemIceNova", level_interval: [1, 80], support_skills: [] }], inventory_slots: [], passives: [{ id: "strength102" }] }))}, name: "Demo Witch Plain" })`);
      await view("tree");
      await app.until(`document.getElementById("tr-empty").hidden === true`, "Tree loads for standalone Master at Arms check with non-Duelist build", 10_000);
      expectEqual("Set 3 button visible from linked Master at Arms even with non-Duelist build", await app.evaluate(`document.getElementById("tr-ws-3").hidden`), false);
      await app.evaluate(`window.__TAURI__.core.invoke("delete_imported_build", { buildId: ${js(nonDuelistBuild.build.id)} })`);

      const pobBuildRes = await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(encodePob(duelistBuildXml))}, name: "Demo Duelist PoB" })`);
      expectEqual("PoB2 share code build imports weapon sets 1-3", pobBuildRes.snapshot.activeBuild?.passiveWeaponSets, {
        36389: 1,
        45992: 2,
        53989: 2,
        54485: 3,
        57703: 3,
        60620: 2,
        61472: 1,
      });

      await view("gear");
      await app.until(`document.querySelectorAll("#gr-items .gr-card").length === 3`, "Gear shows 3 weapon set items for set-specific grading", 8000);
      const grades = await app.evaluate(`[...document.querySelectorAll("#gr-items .gr-card")].map((card) => ({ slot: card.querySelector(".gr-slot").textContent.trim(), badge: card.querySelector(".sd-badge").textContent.trim() }))`);
      expectEqual("Set 1 and Set 2 grade Matched 100% while Set 3 grades against its own target (Replace 20%)", grades, [
        { slot: "Weapon 1", badge: "Matched 100%" },
        { slot: "Weapon 1 (Set 2)", badge: "Matched 100%" },
        { slot: "Weapon 1 (Set 3)", badge: "Replace 20%" },
      ]);

      const wsBuildRes = await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(wsBuildJson)}, name: "Demo Duelist Sets" })`);
      expectEqual(".build weapon_set 1-3 populates activeBuild.passiveWeaponSets", wsBuildRes.snapshot.activeBuild?.passiveWeaponSets, {
        36389: 1,
        45992: 2,
        53989: 2,
        54485: 3,
        57703: 3,
        60620: 2,
        61472: 1,
      });

      await view("tree");
      await app.until(`document.getElementById("tr-empty").hidden === true`, "Passive tree graph loads for weapon sets check", 10_000);
      expectEqual("Weapon set filter group visible", await app.evaluate(`document.getElementById("tr-ws-group").hidden`), false);
      expectEqual("Weapon set 3 button visible", await app.evaluate(`document.getElementById("tr-ws-3").hidden`), false);
      expectEqual("Weapon set 1 legend visible", await app.evaluate(`document.getElementById("tr-leg-ws1").hidden`), false);
      expectEqual("Weapon set 2 legend visible", await app.evaluate(`document.getElementById("tr-leg-ws2").hidden`), false);
      expectEqual("Weapon set 3 legend visible", await app.evaluate(`document.getElementById("tr-leg-ws3").hidden`), false);

      await app.evaluate(`(() => { const el = document.getElementById("tr-lvl"); el.value = "80"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      expectTrue("mixed base+override plan includes base graphId 59915", wsBuildRes.snapshot.activeBuild?.passiveGraphIds.includes(59915));
      await app.evaluate(`window.__TAURI__.core.invoke("toggle_passive_node", { graphId: 64678, allocated: false })`);
      await app.until(`${text("#tr-due-list")}.includes("Attack Damage")`, "Duelist class override 64678 displays as Attack Damage in due list (not base Projectile Damage)", 8000);
      expectEqual("Base node name Projectile Damage is overridden", (await app.evaluate(text("#tr-due-list"))).includes("Projectile Damage"), false);
      await app.evaluate(`([...document.querySelectorAll("#tr-due-list button")].find((b) => b.textContent.includes("Attack Damage"))).click()`);
      await app.until(`${text("#tr-inspector")}.includes("Attack Damage")`, "Selecting override node shows Attack Damage in inspector", 8000);
      await app.evaluate(click("#tr-toggle-alloc"));
      await app.until(`!${text("#tr-due-list")}.includes("Attack Damage") && document.getElementById("tr-clear-manual").hidden === true`, "Re-allocating override node via UI sends raw graphId 64678 and clears manual override", 8000);
      const afterRoundTrip = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("mixed base 59915 + override 64678 round trip leaves manualPassiveCount 0", afterRoundTrip.manualPassiveCount, 0);

      await app.evaluate(click("#tr-fit-build"));
      await sleep(350);
      const wsAllShot = ctx.shots ? path.join(ctx.shots, "tree-weapon-sets.png") : null;
      await app.evaluate(click(`#tr-ws-group [data-ws="0"]`));
      expectEqual("All filter active", await app.evaluate(`document.querySelector('#tr-ws-group [data-ws="0"]').getAttribute("aria-pressed")`), "true");
      const allBuf = await app.evaluate(`(() => { const c = document.getElementById("tr-canvas"); return [c.width, c.height]; })()`);
      expectTrue("Tree canvas has non-zero size", allBuf[0] > 0 && allBuf[1] > 0);
      if (wsAllShot) {
        await sleep(300);
        await shot("tree-weapon-sets");
      }

      await app.evaluate(click(`#tr-ws-group [data-ws="1"]`));
      expectEqual("Set 1 filter active", await app.evaluate(`document.querySelector('#tr-ws-group [data-ws="1"]').getAttribute("aria-pressed")`), "true");
      await sleep(250);
      if (ctx.shots) await shot("tree-weapon-set1-filter");
      await app.evaluate(click(`#tr-ws-group [data-ws="2"]`));
      expectEqual("Set 2 filter active", await app.evaluate(`document.querySelector('#tr-ws-group [data-ws="2"]').getAttribute("aria-pressed")`), "true");
      await app.evaluate(click(`#tr-ws-group [data-ws="3"]`));
      expectEqual("Set 3 filter active", await app.evaluate(`document.querySelector('#tr-ws-group [data-ws="3"]').getAttribute("aria-pressed")`), "true");
      await app.evaluate(click(`#tr-ws-group [data-ws="0"]`));
      expectEqual("All filter restored", await app.evaluate(`document.querySelector('#tr-ws-group [data-ws="0"]').getAttribute("aria-pressed")`), "true");

      await app.evaluate(`(() => { const el = document.getElementById("tr-lvl"); el.value = "80"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      await app.evaluate(`window.__TAURI__.core.invoke("toggle_passive_node", { graphId: 57703, allocated: false })`);
      await app.until(`Boolean(document.querySelector('#tr-due-list .tr-ws-badge[data-ws="3"]'))`, "Unallocated Set 3 node appears in due list with Set 3 badge", 8000);
      const badgeFontPx = await app.evaluate(`parseFloat(getComputedStyle(document.querySelector('#tr-due-list .tr-ws-badge[data-ws="3"]')).fontSize)`);
      expectTrue(`.tr-ws-badge font size >= 14px (saw ${badgeFontPx})`, badgeFontPx >= 14);
      await app.evaluate(`document.querySelector('#tr-due-list .tr-ws-badge[data-ws="3"]').closest("button").click()`);
      await app.until(`${text("#tr-inspector")}.includes("Weapon Set 3")`, "Selecting Set 3 node shows Weapon Set 3 badge in inspector", 8000);
      await app.evaluate(`window.__TAURI__.core.invoke("toggle_passive_node", { graphId: 57703, allocated: true })`);
      await app.until(`!document.querySelector('#tr-due-list .tr-ws-badge[data-ws="3"]')`, "Re-allocating Set 3 node clears due badge", 8000);

      await app.evaluate(`window.__TAURI__.core.invoke("delete_imported_build", { buildId: ${js(pobBuildRes.build.id)} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("delete_imported_build", { buildId: ${js(wsBuildRes.build.id)} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character")`);
      await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(CHARACTER)} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character")`);
      await view("journey");
      await noBanner("gear-pob-tree-weapon-sets");
      noProblems("gear-pob-tree-weapon-sets");
    });

    await check("app: Gear snapshot auto-ticks matching skill, item, and passive steps and persists manual untick", async () => {
      const prevSnap = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const prevBuildId = prevSnap.progress?.selectedBuildId ?? null;
      const prevManualLevel = prevSnap.progress?.manualLevelOverride ?? null;
      const charKey = prevSnap.activeCharacter ?? "_default";

      const buildXml = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="72" className="Witch" ascendClassName="Stormweaver"/>
  <Tree activeSpec="1">
    <Spec title="Default" nodes="25482"/>
  </Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemIceNova" nameSpec="Ice Nova" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemChanceToFreeze" nameSpec="Chance to Freeze" level="16" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemSpark" nameSpec="Spark" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemPrimalArmament" nameSpec="Elemental Armament I" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemArcaneSurge" nameSpec="Arcane Surge" level="16" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gem/SkillGemFireball" nameSpec="Fireball" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemBrutality" nameSpec="Brutality I" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemChanceToFreeze" nameSpec="Chance to Freeze" level="16" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
Target Sceptre
Rattling Sceptre
LevelReq: 10
Implicits: 0
+25 to maximum Mana
16% increased Spell Damage
    </Item>
    <Item id="2">
Rarity: UNIQUE
Demo Unique Blade
Shortsword
LevelReq: 10
Implicits: 0
+20 to Strength
    </Item>
    <Item id="3">
Rarity: RARE
Target Chest
Rusted Cuirass
LevelReq: 10
Implicits: 0
+40 to maximum Life
+20% to Fire Resistance
    </Item>
    <Item id="4">
Rarity: RARE
Target Set Three
Rattling Sceptre
LevelReq: 10
Implicits: 0
+40 to maximum Life
+18% to Fire Resistance
    </Item>
    <Item id="5">
Rarity: RARE
Target Ring One
Iron Ring
LevelReq: 10
Implicits: 0
+20 to maximum Life
+15% to Fire Resistance
    </Item>
    <Item id="6">
Rarity: RARE
Target Ring Two
Ruby Ring
LevelReq: 10
Implicits: 0
+20 to maximum Life
+15% to Fire Resistance
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Weapon 2" itemId="2"/>
      <Slot name="Body Armour" itemId="3"/>
      <Slot name="Weapon 1 Set 3" itemId="4"/>
      <Slot name="Ring 1" itemId="5"/>
      <Slot name="Ring 2" itemId="6"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>`;

      const makeGearXml = (weapon2Block) => `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="72" className="Witch" ascendClassName="Stormweaver"/>
  <Tree activeSpec="1">
    <Spec title="Default" nodes="25482"/>
  </Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemIceNova" nameSpec="Ice Nova" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemChanceToFreeze" nameSpec="Chance to Freeze" level="16" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemSpark" nameSpec="Spark" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemPrimalArmamentTwo" nameSpec="Elemental Armament II" level="16" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gem/SkillGemFireball" nameSpec="Fireball" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemArcaneSurge" nameSpec="Arcane Surge" level="16" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
Equipped Sceptre
Rattling Sceptre
Item Level: 70
Implicits: 0
+25 to maximum Mana
16% increased Spell Damage
    </Item>
    ${weapon2Block}
    <Item id="3">
Rarity: RARE
Equipped Chest
Rusted Cuirass
Item Level: 70
Implicits: 0
+40 to maximum Life
+15% to Cold Resistance
    </Item>
    <Item id="4">
Rarity: RARE
Equipped Set Three
Rattling Sceptre
Item Level: 70
Implicits: 0
+99 to Armour
+30% to Chaos Resistance
    </Item>
    <Item id="5">
Rarity: RARE
Equipped Ring One
Iron Ring
Item Level: 70
Implicits: 0
+20 to maximum Life
+15% to Fire Resistance
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Weapon 2" itemId="2"/>
      <Slot name="Body Armour" itemId="3"/>
      <Slot name="Weapon 1 Set 3" itemId="4"/>
      <Slot name="Ring 1" itemId="5"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>`;

      const rareWeapon2 = `<Item id="2">
Rarity: RARE
Non Unique Blade
Shortsword
Item Level: 70
Implicits: 0
+20 to Strength
    </Item>`;
      const uniqueWeapon2 = `<Item id="2">
Rarity: UNIQUE
Demo Unique Blade
Shortsword
Item Level: 70
Implicits: 0
+20 to Strength
    </Item>`;

      await app.evaluate(`window.__TAURI__.core.invoke("set_manual_level", { level: 72 })`);
      const imported = await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(buildXml)}, name: "Demo AutoTick Build" })`);
      const buildAId = imported.build.id;
      await view("journey");
      await app.until(`${text("#jx-donow-n")} === "10" && ${count("#jx-donow .jx-mini")} === 10`, "AutoTick build starts with 10 due steps in Do now", 8000);

      const byTitle = (snap, title) => (snap.activeBuild?.steps ?? []).find((step) => step.title === title);
      const snap0 = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const preSpark = byTitle(snap0, "Spark");
      await app.evaluate(`window.__TAURI__.core.invoke("tick_step", { stepId: ${js(preSpark.id)}, on: true })`);
      await app.evaluate(`window.__TAURI__.core.invoke("tick_step", { stepId: ${js(preSpark.id)}, on: false })`);
      const snapPre = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("Pre-gear tick/untick leaves untickedSteps clean for Spark", Boolean(snapPre.progress?.untickedSteps?.[charKey]?.[buildAId]?.includes(preSpark.id)), false);

      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(makeGearXml(rareWeapon2))} })`);
      await app.until(`${text("#jx-donow-n")} === "4" && ${count("#jx-donow .jx-mini")} === 4`, "PoB2 gear snapshot drops Do now from 10 to 4 (Fireball, Demo Unique Blade, Set 3, Ring2)", 8000);

      const snap1 = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const iceNova = byTitle(snap1, "Ice Nova");
      const spark = byTitle(snap1, "Spark");
      const fireball = byTitle(snap1, "Fireball");
      const weapon1 = snap1.activeBuild?.steps?.find((step) => step.label === "Weapon1");
      const chest = snap1.activeBuild?.steps?.find((step) => step.label === "BodyArmour");
      const set3 = snap1.activeBuild?.steps?.find((step) => step.label === "Weapon1Set3");
      const ring1 = snap1.activeBuild?.steps?.find((step) => step.label === "Ring1");
      const ring2 = snap1.activeBuild?.steps?.find((step) => step.label === "Ring2");
      const namedUnique = byTitle(snap1, "Demo Unique Blade");
      const beef = byTitle(snap1, "Beef");

      expectEqual("Ice Nova auto-ticked Equipped", [iceNova?.autoTicked, iceNova?.autoTickReason], [true, "Equipped"]);
      expectEqual("Spark auto-ticked tiered 1/2 supports after pre-gear tick/untick", [spark?.autoTicked, spark?.autoTickReason], [true, "Equipped · 1/2 supports"]);
      expectEqual("Fireball 0/2 supports stays due", [fireball?.autoTicked, fireball?.autoTickReason ?? null], [false, null]);
      expectEqual("Weapon1 100% auto-ticked Equipped · 100%", [weapon1?.autoTicked, weapon1?.autoTickReason], [true, "Equipped · 100%"]);
      expectEqual("BodyArmour 60% auto-ticked Close match · 60%", [chest?.autoTicked, chest?.autoTickReason], [true, "Close match · 60%"]);
      expectEqual("Weapon1Set3 20% stays due", [set3?.autoTicked, set3?.autoTickReason ?? null], [false, null]);
      expectEqual("Ring1 100% auto-ticked Equipped · 100%", [ring1?.autoTicked, ring1?.autoTickReason], [true, "Equipped · 100%"]);
      expectEqual("Ring2 stays due when only Ring 1 equipped", [ring2?.autoTicked, ring2?.autoTickReason ?? null], [false, null]);
      expectEqual("Named Unique not ticked by rare weapon", [namedUnique?.autoTicked, namedUnique?.autoTickReason ?? null], [false, null]);
      expectEqual("Passive Beef auto-ticked Allocated", [beef?.autoTicked, beef?.autoTickReason], [true, "Allocated"]);

      await app.evaluate(`(() => { const btn = [...document.querySelectorAll('#jx-tape .jx-stepbtn')].find((el) => el.textContent.includes("Spark") || el.getAttribute("aria-label")?.includes("Spark")); if (!btn) return false; btn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true })); return true; })()`);
      await app.until(`document.getElementById("jx-hovertip").hidden === false && document.getElementById("jx-hovertip").textContent.includes("Equipped · 1/2 supports")`, "Hover tooltip shows auto-tick reason for Spark", 5000);
      await app.evaluate(`(() => { const btn = [...document.querySelectorAll('#jx-tape .jx-stepbtn')].find((el) => el.textContent.includes("Spark") || el.getAttribute("aria-label")?.includes("Spark")); btn?.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true })); return true; })()`);

      await shot("journey-gear-autotick");

      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(makeGearXml(uniqueWeapon2))} })`);
      await app.until(`${text("#jx-donow-n")} === "3" && ${count("#jx-donow .jx-mini")} === 3`, "Equipping exact Unique blade drops Do now to 3", 8000);
      const snap2 = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const namedUniqueAfter = byTitle(snap2, "Demo Unique Blade");
      expectEqual("Named Unique auto-ticked when exact unique equipped", [namedUniqueAfter?.autoTicked, namedUniqueAfter?.autoTickReason], [true, "Equipped"]);

      await app.evaluate(`(() => { const btn = [...document.querySelectorAll('#jx-tape .jx-stepbtn')].find((el) => el.textContent.includes("Spark") || el.getAttribute("aria-label")?.includes("Spark")); if (!btn) return false; btn.click(); return true; })()`);
      await app.until(`document.querySelector('#jx-detail [data-detail-tick]')?.textContent?.trim() === "Untick"`, "Spark detail popover opens with Untick button", 5000);
      await app.evaluate(`document.querySelector('#jx-detail [data-detail-tick]').click()`);
      await app.until(`${text("#jx-donow-n")} === "4" && ${count("#jx-donow .jx-mini")} === 4`, "Unticking auto-ticked Spark via detail popover returns it to Do now", 8000);
      await app.evaluate(`document.getElementById("jx-detail")?.hidePopover?.()`);
      const snap3 = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectTrue("untickedSteps[charKey][buildAId] contains Spark step id", snap3.progress?.untickedSteps?.[charKey]?.[buildAId]?.includes(spark.id));
      expectEqual("Spark autoTicked false after manual untick", [byTitle(snap3, "Spark")?.autoTicked, byTitle(snap3, "Spark")?.autoTickReason ?? null], [false, null]);

      await app.evaluate(`(() => { const cb = document.querySelector('#jx-donow .jx-cb-input[aria-label="Tick Spark"]'); if (!cb) return false; cb.click(); return true; })()`);
      await app.until(`${text("#jx-donow-n")} === "3" && ${count("#jx-donow .jx-mini")} === 3`, "Re-ticking Spark via Do now checkbox removes it from Do now", 8000);
      const snap4 = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("untickedSteps cleared for Spark after re-tick", Boolean(snap4.progress?.untickedSteps?.[charKey]?.[buildAId]?.includes(spark.id)), false);

      await app.evaluate(`window.__TAURI__.core.invoke("tick_step", { stepId: ${js(beef.id)}, on: false })`);
      await app.until(`${text("#jx-donow-n")} === "4" && ${count("#jx-donow .jx-mini")} === 4`, "Unticking passive Beef returns it to Do now", 8000);
      const snapWait = await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
      expectEqual("Waiting mode does not inherit character untickedSteps", Boolean(snapWait.progress?.untickedSteps?._default?.[buildAId]?.includes(beef.id)), false);
      if (charKey !== "_default") {
        await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(charKey)} })`);
      }
      await app.evaluate(`window.__TAURI__.core.invoke("toggle_passive_node", { graphId: 25482, allocated: false })`);
      await app.evaluate(`window.__TAURI__.core.invoke("toggle_passive_node", { graphId: 25482, allocated: true })`);
      await app.until(`${text("#jx-donow-n")} === "3" && ${count("#jx-donow .jx-mini")} === 3`, "Toggling passive on Tree reconciles Journey untickedSteps", 8000);
      const snapReconciled = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("Beef untickedSteps cleared by Tree toggle", Boolean(snapReconciled.progress?.untickedSteps?.[charKey]?.[buildAId]?.includes(beef.id)), false);
      expectEqual("Beef auto-ticked Allocated after Tree toggle", [byTitle(snapReconciled, "Beef")?.autoTicked, byTitle(snapReconciled, "Beef")?.autoTickReason], [true, "Allocated"]);

      await app.evaluate(click("#tick-all"));
      await app.until(`${text("#jx-donow-n")} === "" && ${count("#jx-donow .jx-mini")} === 0`, "Tick all clears the 3 remaining due steps", 8000);
      const snapTickAll = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const tickedIds = snapTickAll.progress?.tickedStepIds ?? [];
      expectTrue("Tick all ticks Fireball, Set3, Ring2", tickedIds.includes(fireball.id) && tickedIds.includes(set3.id) && tickedIds.includes(ring2.id));
      expectEqual("Tick all does not turn Ice Nova auto-tick into manual tick", tickedIds.includes(iceNova.id), false);
      expectEqual("Tick all does not turn Weapon1 auto-tick into manual tick", tickedIds.includes(weapon1.id), false);
      expectEqual("Tick all does not turn BodyArmour auto-tick into manual tick", tickedIds.includes(chest.id), false);
      expectEqual("Tick all does not turn Named Unique auto-tick into manual tick", tickedIds.includes(namedUnique.id), false);
      expectEqual("Tick all does not turn Ring1 auto-tick into manual tick", tickedIds.includes(ring1.id), false);
      expectEqual("Tick all does not turn Beef auto-tick into manual tick", tickedIds.includes(beef.id), false);

      await view("gear");
      await app.evaluate(click("#gr-unlink-btn"));
      await view("journey");
      await app.until(`${text("#jx-donow-n")} === "6" && ${count("#jx-donow .jx-mini")} === 6`, "Unlinking gear returns the 6 previously auto-ticked steps to Do now", 8000);

      const plannerBuild = JSON.stringify({
        name: "Demo Unique Class And Future Level Build",
        skills: [
          {
            id: "Metadata/Items/Gems/SkillGemSpark",
            level_interval: [85, 100],
            support_skills: [],
          },
        ],
        inventory_slots: [
          {
            inventory_id: "Weapon1",
            unique_name: "Unique Sceptre",
            level_interval: [1, 100],
          },
        ],
      });
      const makeSingleWeaponXml = (rarity, name, base) => `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="72" className="Witch" ascendClassName="Stormweaver"/>
  <Tree activeSpec="1"><Spec title="Default" nodes=""/></Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemSpark" nameSpec="Spark" level="16" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: ${rarity}
${name}
${base}
Item Level: 70
Implicits: 0
+25 to maximum Mana
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
    </ItemSet>
  </Items>
</PathOfBuilding2>`;

      const plannerImported = await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(plannerBuild)}, name: "Demo Unique Class And Future Level Build" })`);
      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(makeSingleWeaponXml("UNIQUE", "Demo Unique Bow", "Crude Bow"))} })`);
      const snapBow = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("Unique Bow does NOT satisfy generic Unique Sceptre", byTitle(snapBow, "Unique Sceptre")?.autoTicked, false);
      expectEqual("Future Lv 85 Spark does NOT auto-tick at Lv 72", byTitle(snapBow, "Spark")?.autoTicked, false);

      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(makeSingleWeaponXml("RARE", "Demo Rare Sceptre", "Rattling Sceptre"))} })`);
      const snapRareSceptre = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("Rare Sceptre does NOT satisfy generic Unique Sceptre", byTitle(snapRareSceptre, "Unique Sceptre")?.autoTicked, false);
      expectEqual("Future Lv 85 Spark still does NOT auto-tick at Lv 72", byTitle(snapRareSceptre, "Spark")?.autoTicked, false);

      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(makeSingleWeaponXml("UNIQUE", "Demo Unique Sceptre", "Rattling Sceptre"))} })`);
      const snapUniqueSceptre = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectEqual("Unique Sceptre DOES satisfy generic Unique Sceptre", [byTitle(snapUniqueSceptre, "Unique Sceptre")?.autoTicked, byTitle(snapUniqueSceptre, "Unique Sceptre")?.autoTickReason], [true, "Equipped"]);
      expectEqual("Future Lv 85 Spark stays upcoming at Lv 72", byTitle(snapUniqueSceptre, "Spark")?.autoTicked, false);
      await view("journey");
      const futureSpark = byTitle(snapUniqueSceptre, "Spark");
      expectEqual("Future Lv 85 Spark has level 85", futureSpark?.level, 85);
      await app.until(`document.querySelector('#jx-tape .jx-step[data-step="${futureSpark.id}"]')?.getAttribute("data-state") === "next" && !${text("#jx-donow")}.includes("Spark")`, "Future Lv 85 Spark stays upcoming on the Timeline and out of Do now", 8000);

      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character")`);
      await app.evaluate(`window.__TAURI__.core.invoke("delete_imported_build", { buildId: ${js(plannerImported.build.id)} })`);

      const buildBXml = `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="72" className="Witch" ascendClassName="Stormweaver"/>
  <Tree activeSpec="1"><Spec title="Default" nodes=""/></Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemIceNova" nameSpec="Ice Nova" level="16" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemChanceToFreeze" nameSpec="Chance to Freeze" level="16" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
</PathOfBuilding2>`;
      const buildBImported = await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(buildBXml)}, name: "Demo AutoTick Build B" })`);
      const buildBId = buildBImported.build.id;

      await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
      await app.evaluate(`window.__TAURI__.core.invoke("set_manual_level", { level: 72 })`);
      await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(buildAId)} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(makeGearXml(rareWeapon2))} })`);
      const snapWaitA = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const waitASkill0 = snapWaitA.activeBuild?.steps?.find((step) => step.id === "skill-0");
      expectEqual("Waiting mode Build A starts active with null character", snapWaitA.activeCharacter, null);
      expectEqual("Waiting mode Build A skill-0 auto-ticked before untick", [waitASkill0?.autoTicked, waitASkill0?.autoTickReason], [true, "Equipped"]);

      await app.evaluate(`window.__TAURI__.core.invoke("tick_step", { stepId: "skill-0", on: false })`);
      const snapWaitAUnticked = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      expectTrue("untickedSteps._default[buildAId] contains skill-0", snapWaitAUnticked.progress?.untickedSteps?._default?.[buildAId]?.includes("skill-0"));
      expectEqual("Waiting mode Build A skill-0 suppressed after untick", snapWaitAUnticked.activeBuild?.steps?.find((step) => step.id === "skill-0")?.autoTicked, false);

      await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: "DemoRoundTripChar" })`);
      await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(buildBId)} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("clear_active_character")`);
      const waitingAgain = await app.evaluate(`window.__TAURI__.core.invoke("set_manual_level", { level: 72 })`);
      expectEqual("Build B stays with its character when returning to waiting mode", [waitingAgain.progress.selectedBuildId, waitingAgain.progress.characters.DemoRoundTripChar.selectedBuildId], [null, buildBId]);
      const snapWaitB = await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(buildBId)} })`);
      expectTrue("Build A _default untick persists across character switch", snapWaitB.progress?.untickedSteps?._default?.[buildAId]?.includes("skill-0"));
      const waitBSkill0 = snapWaitB.activeBuild?.steps?.find((step) => step.id === "skill-0");
      expectEqual("Waiting mode Build B skill-0 stays auto-ticked despite Build A _default untick", [waitBSkill0?.autoTicked, waitBSkill0?.autoTickReason], [true, "Equipped"]);

      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character")`);
      const snapAfterDeleteA = await app.evaluate(`window.__TAURI__.core.invoke("delete_imported_build", { buildId: ${js(buildAId)} })`);
      expectEqual("Deleting Build A cleans up untickedSteps._default[buildAId]", snapAfterDeleteA.progress?.untickedSteps?._default?.[buildAId] ?? null, null);
      expectEqual("Empty _default entry pruned after deleting Build A", snapAfterDeleteA.progress?.untickedSteps?._default ?? null, null);
      await app.evaluate(`window.__TAURI__.core.invoke("delete_imported_build", { buildId: ${js(buildBId)} })`);
      await app.evaluate(`window.__TAURI__.core.invoke("remove_character", { name: "DemoRoundTripChar" })`);
      if (charKey !== "_default") {
        await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(charKey)} })`);
      }
      if (prevBuildId) {
        await app.evaluate(`window.__TAURI__.core.invoke("select_build", { buildId: ${js(prevBuildId)} })`);
      }
      await app.evaluate(`window.__TAURI__.core.invoke("set_manual_level", { level: ${js(prevManualLevel)} })`);
      await noBanner("gear-autotick");
      noProblems("gear-autotick");
    });
  }
}

async function capturePassive(overlay, shots, name) {
  await overlay.until(`[...document.querySelectorAll(".pw-pass-node img")].every((img) => img.naturalWidth > 0)`, "passive art is ready for capture");
  await overlay.evaluate(`Promise.all(document.querySelector(".pw-pass").getAnimations({ subtree: true })
    .filter((animation) => Number.isFinite(animation.effect.getComputedTiming().endTime))
    .map((animation) => animation.finished.catch(() => {}))).then(() => true)`);
  await overlay.screenshot(path.join(shots, name));
}

function writeGemGuides(docs) {
  const skill = (name, ...supports) => ({
    id: `Metadata/Items/Gems/SkillGem${name}`,
    support_skills: supports.map((support) => ({ id: `Metadata/Items/Gems/SupportGem${support}` })),
  });
  const guide = (range, skills) => fs.writeFileSync(path.join(docs, "BuildPlanner", `Traps-${range}.build`),
    JSON.stringify({ name: `lvl ${range} - Shadow leveling guide`, skills }));
  const unchanged = skill("FrostBomb", "StripAway");
  guide("15-30", [
    skill("ShrapnelTrap", "Brutality", "Rearm"), skill("FreezingTrap", "IceBite", "PrimalArmament", "MagnifiedEffectTwo"),
    skill("Shroud", "MartialTempoTwo"), skill("FreezingMark", "Persistence"), skill("ElementalWeakness", "Persistence"), unchanged,
  ]);
  guide("31-51", [
    skill("ShrapnelTrap", "BrutalityTwo", "Rearm", "ConcentratedEffect"), skill("FreezingTrap", "IceBiteTwo", "PrimalArmamentTwo", "DeepFreeze"),
    skill("Shroud", "Conceal"), skill("FreezingMark", "Persistence", "EternalMark"), skill("ElementalWeakness", "HeightenedCurse", "Inspiration"),
    skill("ScrapCollector", "DissipateTwo"), { ...skill("Detonate"), level_interval: [31, 100] }, unchanged,
  ]);
  guide("52+", [skill("ClusterTrap", "BrutalityTwo"), unchanged]);
}

async function catchUpAppLane(ctx) {
  const root = path.join(ctx.root, "app-act2");
  const fx = writeFixture(root, actTwoCatchUpLog);
  writeGemGuides(fx.docs);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ gameDir: fx.game, docsDir: fx.docs, pobDir: fx.pob, watch: true, track: "beta" }));
  let app = null;
  const shot = async (name) => {
    if (ctx.shots) await app.screenshot(path.join(ctx.shots, `${name}.png`));
  };
  const progress = () => readJson(path.join(home, "progress.json"));
  try {
    await check("app: mid-campaign Act 2 hides fake level 1, syncs manually, and hands off on level-up", async () => {
      app = await launch({ exe: ctx.appExe, home });
      await app.until(`document.body.dataset.view === "journey" && ${text("#jx-zone")} === "Mawdun Quarry"`, "Act 2 Mawdun Quarry loads", STARTUP_MS);
      expectEqual("unconfirmed level shows dash", await app.evaluate(text("#jx-level")), "-");
      expectTrue("act header shows Act 2", (await app.evaluate(text("#jx-part"))).startsWith("Act 2"));
      expectTrue("pips label shows Act 2", (await app.evaluate(text("#jx-pips-label"))).startsWith("Act 2"));
      await app.until(`document.getElementById("jx-poster").getAttribute("src")?.endsWith("zone-caravanlandscape.webp")`, "Act 2 poster loads");
      expectEqual("unconfirmed xp text shows dash", await app.evaluate(text("#jx-xp-text")), "-");
      expectEqual("unconfirmed xp/h shows dash", await app.evaluate(text("#jx-xph")), "-");
      expectEqual("unconfirmed range shows dash", await app.evaluate(text("#jx-range")), "-");
      expectEqual("unconfirmed deaths shows dash", await app.evaluate(text("#jx-deaths")), "-");
      expectEqual("unconfirmed xp penalty badge is hidden", await app.evaluate(`document.getElementById("jx-penalty").hidden`), true);
      expectEqual("unconfirmed ruler playhead is hidden", await app.evaluate(`document.querySelector(".jx-now").hidden`), true);
      expectEqual("unconfirmed map marker is hidden", await app.evaluate(`document.getElementById("jx-map-now").hidden`), true);
      expectEqual("level sync form is visible", await app.evaluate(`document.getElementById("jx-lvl-sync").hidden`), false);
      await shot("act2-unknown");

      await app.evaluate(`(() => { const input = document.getElementById("lvl-input"); input.value = "20"; document.getElementById("lvl-set").click(); return true; })()`);
      await app.until(`${text("#jx-level")} === "20"`, "manual level syncs to 20");
      expectEqual("manual level hides sync form", await app.evaluate(`document.getElementById("jx-lvl-sync").hidden`), true);
      expectEqual("manual level shows +/-/Clear controls", await app.evaluate(`document.getElementById("jx-lvl-ctl").hidden`), false);
      expectEqual("manual level shows real safe band", await app.evaluate(text("#jx-range")), "16 to 24");
      expectEqual("manual level shows combat xp penalty", await app.evaluate(text("#jx-penalty")), "100% XP");
      expectEqual("manual level keeps unmeasured xp/h as dash", await app.evaluate(text("#jx-xph")), "-");
      expectEqual("manual level keeps unmeasured xp text as dash", await app.evaluate(text("#jx-xp-text")), "-");
      await waitFile(() => progress().manualLevelOverride === 20, "progress.json stores manualLevelOverride 20");
      await shot("act2-synced");

      const levelUp = logWriter();
      levelUp.at(Date.now() + 2000, ": ActTwoExile (Sorceress) is now level 21");
      fs.appendFileSync(fx.clientTxt, levelUp.text());
      await app.until(`${text("#jx-level")} === "21" && document.getElementById("jx-lvl-ctl").hidden === true`, "real level-up hands off to log level 21", 8000);
      expectEqual("trial reminder widget defaults on", await app.evaluate(`document.querySelector('#ov-toggles input[data-widget="trial"]').checked`), true);
      await app.evaluate(click("#ov-visible"));
      await waitFile(() => readJson(path.join(home, "overlay.json")).visible === true, "overlay.json records visible for the trial reminder");
      const overlay = await readyOverlay(app, 21);
      try {
        const toTown = logWriter();
        areaLines(toTown, Date.now() + 500, "G2_4_3", 23);
        toTown.at(Date.now() + 3000, ": ActTwoExile (Sorceress) is now level 22");
        areaLines(toTown, Date.now() + 4000, "G2_town", 22);
        fs.appendFileSync(fx.clientTxt, toTown.text());
        await waitFile(() => progress().pinnedCharacter === "ActTwoExile", "progress.json pins ActTwoExile after second area", 10_000);
        await overlay.until(`document.querySelector('[data-widget="trial"]').hidden === false`, "walking into town as an unascended Sorceress after Buried Shrines shows the trial reminder", 10_000);
        expectEqual("the trial reminder names the open trial", await overlay.evaluate(`[...document.querySelectorAll("#trial-list li")].map((li) => li.textContent)`), ["Trial of the Sekhemas · Act 2 · level 22"]);
        if (ctx.shots) await overlay.screenshot(path.join(ctx.shots, "overlay-trial-reminder.png"));
        const trial = logWriter();
        areaLines(trial, Date.now() + 500, "G2_13", 22);
        fs.appendFileSync(fx.clientTxt, trial.text());
        await overlay.until(`document.querySelector('[data-widget="trial"]').hidden === true`, "entering the trial closes the reminder", 10_000);
        expectEqual("trial overlay problems", overlay.problems, []);
      } finally {
        overlay.detach();
      }
      await app.evaluate(click("#ov-visible"));
      await waitFile(() => readJson(path.join(home, "overlay.json")).visible === false, "overlay.json records the Act 2 overlay hidden");
    });

    await check("app: Compact compares adjacent guides and respects gem level requirements", async () => {
      const advance = async (level) => {
        const log = logWriter();
        if (level === 30) log.at(Date.now() + 9000, "[BuildPlanner] Successfully loaded build 'Traps-15-30.build'");
        log.at(Date.now() + level * 1000, `: ActTwoExile (Sorceress) is now level ${level}`);
        fs.appendFileSync(fx.clientTxt, log.text());
        await app.until(`${text(".jx-gem-level")} === "${level}"`, `Compact reaches level ${level}`);
      };
      await advance(30);
      expectEqual("preview leaves current guide selected", await app.evaluate(text("#build-btn-name")), "lvl 15-30 - Shadow leveling guide");
      expectEqual("preview shows the next guide", await app.evaluate(text(".jx-gem-bar strong")), "31–51 guide");
      expectEqual("preview shows only the six changes available at 31", await app.evaluate(count(".jx-gem-row")), 6);
      await advance(31);
      expectEqual("six changes before Detonate", await app.evaluate(count(".jx-gem-row")), 6);
      expectEqual("gem requirement delays Detonate", await app.evaluate(text(".jx-gem-card:last-child small")), "Detonate");
      expectEqual("next gem level", await app.evaluate(text(".jx-gem-card:last-child .jx-gem-level")), "32");
      await advance(32);
      expectEqual("Detonate first at 32", await app.evaluate(text(".jx-gem-left b")), "Detonate");
      expectEqual("seven guide changes", await app.evaluate(count(".jx-gem-row")), 7);
      expectEqual("later gem requirement", await app.evaluate(text(".jx-gem-card:last-child small")), "Cluster Trap at 53");
      await app.until(`document.querySelectorAll(".jx-gem-row img.jx-gem-main").length === 7`, "skill art resolves");
      expectTrue("skill and action occupy one row", await app.evaluate(`[...document.querySelectorAll(".jx-gem-row summary")].every(row => {
        const left = row.querySelector(".jx-gem-left").getBoundingClientRect();
        const right = row.querySelector(".jx-gem-right").getBoundingClientRect();
        return left.right < right.left && left.bottom > right.top && right.bottom > left.top;
      })`));
      await shot("compact-guide");
      await app.evaluate(click(".jx-gem-bar button:last-child"));
      expectEqual("All includes the unchanged skill", await app.evaluate(count(".jx-gem-row")), 8);
      await app.evaluate(click(".jx-gem-row:nth-child(2) summary"));
      expectEqual("before and after supports", await app.evaluate(`[...document.querySelectorAll(".jx-gem-row[open] .jx-gem-support")].map(g => g.textContent)`),
        ["Brutality I", "Rearm I", "Brutality II", "Rearm I", "Concentrated Area"]);
      await shot("compact-comparison");
      await advance(53);
      expectEqual("open-ended guide selected after its first level", await app.evaluate(text("#build-btn-name")), "lvl 52+ - Shadow leveling guide");
      expectEqual("catch-up app problems", app.problems, []);
      expectTrue("no window leak on active desktop", app.exitCode() !== EXIT_WINDOW_ON_ACTIVE_DESKTOP);
      const pid = app.pid;
      const code = await app.close();
      expectEqual("catch-up app closes with exit 0", code, 0);
      await waitFile(() => !processAlive(pid), "catch-up app process is gone", 2000);
      app = null;
    });
  } finally {
    if (app) await app.close().catch(() => null);
  }
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeStoredZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

async function mockPobReleaseServer() {
  const zipBytes = makeStoredZip({
    "PoB2-Test/Launch.lua": "-- stub launch\n",
    "PoB2-Test/Modules/Main.lua": "-- stub main\n",
    "PoB2-Test/Classes/CalcsTab.lua": "-- stub calcs\n",
    "PoB2-Test/lua51.dll": Buffer.from("MZ-stub-dll"),
    "PoB2-Test/Assets/skip.png": Buffer.from("should-be-skipped"),
  });
  let serverUrl = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/repos/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/latest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        assets: [
          {
            name: "PathOfBuilding-PoE2-portable.zip",
            browser_download_url: `${serverUrl}/assets/PathOfBuilding-PoE2-portable.zip`,
          },
        ],
      }));
      return;
    }
    if (req.url === "/assets/PathOfBuilding-PoE2-portable.zip") {
      res.writeHead(200, { "content-type": "application/zip" });
      res.end(zipBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  serverUrl = `http://127.0.0.1:${port}`;
  return {
    base: serverUrl,
    env: { WAYOFEXILE_POB_RELEASE_BASE: serverUrl },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function encodePobShareCode(xml) {
  return zlib.deflateSync(Buffer.from(xml, "utf8"))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function syntheticPob2BuildXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
  <Build level="75" targetVersion="0_1" className="Ranger" ascendClassName="Deadeye" mainSocketGroup="1"/>
  <Tree activeSpec="1">
    <Spec title="Default" treeVersion="0_1" classId="2" ascendClassId="1" nodes=""/>
  </Tree>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1" includeInFullDPS="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemLightningArrow" nameSpec="Lightning Arrow" level="16" quality="20" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemMartialTempo" nameSpec="Martial Tempo" level="1" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1" includeInFullDPS="true">
        <Gem gemId="Metadata/Items/Gems/SkillGemLightningRod" nameSpec="Lightning Rod" level="15" quality="0" enabled="true"/>
        <Gem gemId="Metadata/Items/Gems/SupportGemScattershot" nameSpec="Scattershot" level="1" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Items activeItemSet="1">
    <Item id="1">
Rarity: RARE
Tempest Arc
Dualstring Bow
Quality: 20
Item Level: 75
Implicits: 0
Adds 24 to 48 Physical Damage
Adds 15 to 95 Lightning Damage
18% increased Attack Speed
+20% to Critical Damage Bonus
    </Item>
    <Item id="2">
Rarity: RARE
Gale Quiver
Broadhead Quiver
Item Level: 72
Implicits: 1
Adds 1 to 3 Physical Damage to Attacks
Adds 8 to 14 Physical Damage to Attacks
+35 to maximum Life
+22% to Fire Resistance
    </Item>
    <Item id="3">
Rarity: RARE
Storm Crest
Felt Cap
Quality: 12
Item Level: 74
Implicits: 0
+65 to maximum Life
+30% to Lightning Resistance
+18% to Cold Resistance
    </Item>
    <Item id="4">
Rarity: RARE
Bramble Ward
Strider Vest
Quality: 20
Item Level: 70
Implicits: 0
+85 to maximum Life
+35% to Fire Resistance
+28% to Cold Resistance
    </Item>
    <Item id="5">
Rarity: RARE
Spark Grips
Suede Bracers
Item Level: 71
Implicits: 0
Adds 6 to 12 Lightning Damage to Attacks
+45 to maximum Life
10% increased Attack Speed
    </Item>
    <Item id="6">
Rarity: RARE
Wind Striders
Rawhide Boots
Item Level: 70
Implicits: 0
25% increased Movement Speed
+52 to maximum Life
+24% to Cold Resistance
    </Item>
    <Item id="7">
Rarity: RARE
Cinder Cord
Rawhide Belt
Item Level: 69
Implicits: 2
{enchant}+15 to maximum Mana
+25 to maximum Life
+48 to maximum Life
+26% to Fire Resistance
    </Item>
    <Item id="8">
Rarity: RARE
Amber Talisman
Amber Amulet
Item Level: 72
Implicits: 1
+22 to Strength
+40 to maximum Life
+18% to All Elemental Resistances
    </Item>
    <Item id="9">
Rarity: RARE
Storm Band
Iron Ring
Item Level: 68
Implicits: 0
+35 to maximum Life
+12% to Fire Resistance
    </Item>
    <Item id="10">
Rarity: RARE
Dusk Loop
Iron Ring
Item Level: 62
Implicits: 0
+14 to maximum Life
    </Item>
    <Item id="11">
Rarity: MAGIC
Ultimate Life Flask
Item Level: 70
Implicits: 0
Recovers 920 Life over 3.00 Seconds
    </Item>
    <Item id="12">
Rarity: MAGIC
Ultimate Mana Flask
Item Level: 70
Implicits: 0
Recovers 360 Mana over 3.00 Seconds
    </Item>
    <Item id="13">
Rarity: MAGIC
Ruby Charm
Item Level: 65
Implicits: 0
Used when you take Fire damage from a Hit
    </Item>
    <Item id="14">
Rarity: MAGIC
Sapphire Charm
Item Level: 65
Implicits: 0
Used when you take Cold damage from a Hit
    </Item>
    <Item id="15">
Rarity: MAGIC
Topaz Charm
Item Level: 65
Implicits: 0
Used when you take Lightning damage from a Hit
    </Item>
    <Item id="16">
Rarity: RARE
Verdant Gaze
Emerald
Item Level: 75
Implicits: 0
12% increased Projectile Damage
8% increased Attack Speed with Bows
    </Item>
    <Item id="17">
Rarity: MAGIC
Thawing Charm
Item Level: 65
Implicits: 0
Used when you become Frozen
    </Item>
    <ItemSet id="1" useSecondWeaponSet="false">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Weapon 2" itemId="2"/>
      <Slot name="Helmet" itemId="3"/>
      <Slot name="Body Armour" itemId="4"/>
      <Slot name="Gloves" itemId="5"/>
      <Slot name="Boots" itemId="6"/>
      <Slot name="Belt" itemId="7"/>
      <Slot name="Amulet" itemId="8"/>
      <Slot name="Ring 1" itemId="9"/>
      <Slot name="Ring 2" itemId="10"/>
      <Slot name="Flask 1" itemId="11"/>
      <Slot name="Flask 2" itemId="12"/>
      <Slot name="Charm 1" itemId="13"/>
      <Slot name="Charm 2" itemId="14"/>
      <Slot name="Charm 3" itemId="15"/>
      <Slot name="Charm 4" itemId="17"/>
      <Slot name="Jewel 1" itemId="16"/>
    </ItemSet>
  </Items>
  <Config activeConfigSet="1">
    <ConfigSet id="1" title="Default"/>
  </Config>
</PathOfBuilding2>`;
}

const SYNTHETIC_UPGRADE_RING = [
  "Item Class: Rings",
  "Rarity: Rare",
  "Galeforce Coil",
  "Topaz Ring",
  "--------",
  "Item Level: 75",
  "--------",
  "+28% to Lightning Resistance (implicit)",
  "--------",
  "Adds 12 to 24 Physical Damage to Attacks",
  "Adds 10 to 55 Lightning Damage to Attacks",
  "+85 to maximum Life",
  "+38% to Lightning Resistance",
  "+25% to Fire Resistance",
  "+18 to Dexterity",
  "",
].join("\n");

const SYNTHETIC_MANA_FLASK = [
  "Item Class: Mana Flasks",
  "Rarity: Magic",
  "Transcendent Mana Flask",
  "--------",
  "Item Level: 75",
  "--------",
  "Recovers 180 Mana over 2.50 Seconds",
  "",
].join("\n");

function listWorkerScratchDirs(pids = null) {
  const prefixes = pids ? [...pids].map((pid) => `wayofexile-pob-worker-${pid}-`) : null;
  try {
    return new Set(
      fs
        .readdirSync(os.tmpdir())
        .filter((name) =>
          prefixes
            ? prefixes.some((prefix) => name.startsWith(prefix))
            : name.startsWith("wayofexile-pob-worker-"),
        ),
    );
  } catch {
    return new Set();
  }
}

function workersOf(app) {
  return `@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${app.pid} AND Name = 'wayofexile-app.exe'" | Where-Object {
      $_.ExecutablePath -eq $env:WAYOFEXILE_E2E_EXE -and $_.CommandLine.Contains("--pob-worker") -and $_.CommandLine.Contains("wayofexile-pob-worker-${app.pid}-")
    })`;
}

function workerQuery(app) {
  return `
    $worker = ${workersOf(app)}
    if ($worker.Count -ne 1) { throw "Expected one PoB2 worker owned by this app" }
  `;
}

function workerOutput(exe, script, what) {
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, WAYOFEXILE_E2E_EXE: exe }, windowsHide: true, encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr || what);
  return result.stdout.trim();
}

function workerWrites(app, exe) {
  const writes = workerOutput(exe, workerQuery(app) + "$worker[0].WriteOperationCount", "No worker counters");
  if (!writes) throw new Error("No worker counters");
  return Number(writes);
}

function workerPriority(app, exe) {
  return workerOutput(exe, workerQuery(app) + "(Get-Process -Id $worker[0].ProcessId).PriorityClass", "No worker priority");
}

function workerPids(app, exe) {
  return workerOutput(exe, `${workersOf(app)} | ForEach-Object { $_.ProcessId }`, "No worker list")
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
}

async function interruptComparison(app, exe) {
  const script = `
    $ErrorActionPreference = "Stop"
    Add-Type -Name Worker -Namespace Comparison -MemberDefinition '
      [System.Runtime.InteropServices.DllImport("kernel32.dll")]
      private static extern bool GetProcessIoCounters(IntPtr process, [System.Runtime.InteropServices.Out] ulong[] counters);
      public static void Interrupt(System.Diagnostics.Process worker) {
        var counters = new ulong[6];
        var handle = worker.Handle;
        if (!GetProcessIoCounters(handle, counters)) throw new Exception("Cannot watch worker reads");
        var before = counters[3];
        var written = counters[4];
        var deadline = DateTime.UtcNow.AddSeconds(5);
        Console.WriteLine("ready");
        while (DateTime.UtcNow < deadline) {
          if (!GetProcessIoCounters(handle, counters)) throw new Exception("Worker went away");
          if (counters[3] > before) {
            worker.Kill();
            if (!worker.WaitForExit(5000)) throw new Exception("Worker did not exit");
            if (!GetProcessIoCounters(handle, counters) || counters[4] != written)
              throw new Exception("Worker replied before interruption");
            return;
          }
          System.Threading.Thread.Yield();
        }
        throw new Exception("Worker never read the comparison");
      }'
    ${workerQuery(app)}
    [Comparison.Worker]::Interrupt((Get-Process -Id $worker[0].ProcessId))
  `;
  const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, WAYOFEXILE_E2E_EXE: exe }, windowsHide: true,
  });
  let error = "";
  child.stderr.on("data", data => { error += data; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(error || "Could not interrupt comparison")));
  });
  try {
    await Promise.race([done, new Promise(resolve => child.stdout.once("data", resolve))]);
    await app.evaluate(`(() => {
      document.getElementById("gr-compare-input").value = ${js(SYNTHETIC_MANA_FLASK)};
      document.getElementById("gr-compare-form").requestSubmit();
      if (!document.getElementById("gr-compare-btn").disabled) throw Error("No comparison in progress");
    })()`);
  } finally {
    await done;
  }
}

async function pobAppLane(ctx) {
  const scratchBefore = listWorkerScratchDirs();
  const launchedPids = new Set();
  const root = path.join(ctx.root, "app-pob");
  const fx = writeFixture(root, actTwoCatchUpLog);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    gameDir: fx.game,
    docsDir: fx.docs,
    pobDir: fx.pob,
    pobRuntimeDir: path.join(home, "missing-runtime"),
    watch: true,
    track: "beta",
  }));
  fs.writeFileSync(path.join(home, "overlay.json"), JSON.stringify({ visible: true, autoHideUnfocused: false }));
  const releaseSrv = await mockPobReleaseServer();
  const emptyAppData = path.join(root, "empty-appdata");
  const emptyLocalAppData = path.join(root, "empty-localappdata");
  fs.mkdirSync(emptyAppData, { recursive: true });
  fs.mkdirSync(emptyLocalAppData, { recursive: true });
  const hostRuntime = process.env.APPDATA
    ? path.join(process.env.APPDATA, "Path of Building Community (PoE2)")
    : "";
  let app = null;
  const shot = async (name) => {
    if (ctx.shots) await app.screenshot(path.join(ctx.shots, `${name}.png`));
  };
  try {
    await check("app: install_pob_runtime downloads and extracts headless PoB2 runtime from loopback server", async () => {
      app = await launch({
        exe: ctx.appExe,
        home,
        env: {
          APPDATA: emptyAppData,
          LOCALAPPDATA: emptyLocalAppData,
          ...releaseSrv.env,
        },
      });
      launchedPids.add(app.pid);
      await app.until(`document.body.dataset.view === "journey"`, "PoB lane starts", STARTUP_MS);
      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.body.dataset.view === "gear" && document.getElementById("gr-pob-install") && !document.getElementById("gr-pob-empty-actions").hidden`, "Gear shows Install PoB2 engine button when runtime is missing", 10_000);
      await app.evaluate(click("#gr-pob-install"));
      await waitFile(() => fs.existsSync(path.join(home, "pob-runtime", "Launch.lua")), "pob-runtime/Launch.lua extracted", 10_000);
      expectTrue("Modules/Main.lua extracted", fs.existsSync(path.join(home, "pob-runtime", "Modules", "Main.lua")));
      expectTrue("Classes/CalcsTab.lua extracted", fs.existsSync(path.join(home, "pob-runtime", "Classes", "CalcsTab.lua")));
      expectTrue("lua51.dll extracted", fs.existsSync(path.join(home, "pob-runtime", "lua51.dll")));
      expectEqual("Assets/skip.png skipped", fs.existsSync(path.join(home, "pob-runtime", "Assets", "skip.png")), false);
      await waitFile(() => {
        const s = readJson(path.join(home, "settings.json"));
        return s.pobRuntimeDir && path.resolve(s.pobRuntimeDir) === path.resolve(path.join(home, "pob-runtime"));
      }, "settings.pobRuntimeDir updated", 10_000);
      const settings = readJson(path.join(home, "settings.json"));
      expectEqual("settings.pobRuntimeDir updated", path.resolve(settings.pobRuntimeDir), path.resolve(path.join(home, "pob-runtime")));
    });

    const hasRealRuntime = Boolean(
      hostRuntime
      && fs.existsSync(path.join(hostRuntime, "Launch.lua"))
      && fs.existsSync(path.join(hostRuntime, "lua51.dll")),
    );
    if (!hasRealRuntime) {
      process.stdout.write("skip PoB2 live calculation checks (no local PoB2 runtime found)\n");
      return;
    }

    await check("app: PoB2 engine calculates full DPS, EHP, tips, and real Ctrl+C item deltas on Gear and Overlay", async () => {
      await app.evaluate(`window.__TAURI__.core.invoke("set_settings", { patch: { pobRuntimeDir: ${js(hostRuntime)} } })`);
      const guideJson = JSON.stringify({
        name: "Demo Lightning Deadeye Guide",
        author: "Fixture Author",
        ascendancy: "Deadeye",
        skills: [
          {
            id: "Metadata/Items/Gems/SkillGemLightningArrow",
            level_interval: [1, 80],
            support_skills: [
              { id: "Metadata/Items/Gems/SupportGemMartialTempo" },
              { id: "Metadata/Items/Gems/SupportGemLightningInfusion" },
            ],
          },
          {
            id: "Metadata/Items/Gems/SkillGemLightningRod",
            level_interval: [1, 80],
            support_skills: [
              { id: "Metadata/Items/Gems/SupportGemScattershot" },
            ],
          },
          {
            id: "Metadata/Items/Gems/SkillGemHeraldOfThunder",
            level_interval: [12, 80],
            support_skills: [],
          },
        ],
        inventory_slots: [
          {
            inventory_id: "Helm",
            additional_text: "Storm Crest\n+60 to maximum Life\n+25% to Lightning Resistance",
          },
          {
            inventory_id: "BodyArmour",
            additional_text: "Strider Vest\n+80 to maximum Life\n+30% to Fire Resistance\n+25% to Cold Resistance",
          },
          {
            inventory_id: "Ring2",
            additional_text: "Topaz Ring\n+60 to maximum Life\n+30% to Lightning Resistance\n+20% to Fire Resistance",
          },
          {
            inventory_id: "Boots",
            additional_text: "Rawhide Boots",
          },
        ],
        passives: [],
      });
      await app.evaluate(`window.__TAURI__.core.invoke("import_build", { source: ${js(guideJson)}, name: "Demo Lightning Deadeye Guide" })`);
      await app.evaluate(`window.__TAURI__.core.invoke("set_manual_level", { level: 75 })`);

      const shareCode = encodePobShareCode(syntheticPob2BuildXml());
      await app.evaluate(`(() => {
        const el = document.getElementById("gr-url");
        el.value = ${js(shareCode)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("gr-link-form").requestSubmit();
        return true;
      })()`);
      await app.until(`${text("#gr-pob-badge")}.startsWith("PoB2 ") && !document.getElementById("gr-pob-kpis").hidden`, "Gear displays real PoB2 calculation KPIs", 45_000);
      const badge = await app.evaluate(text("#gr-pob-badge"));
      expectTrue(`badge shows PoB2 version (${badge})`, /^PoB2 \S+/.test(badge));
      expectEqual("nav link displays Equipment", await app.evaluate(text('a[data-nav="gear"]')), "Equipment");
      const initialCalc = await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`);
      expectTrue("initial calc has positive DPS", (initialCalc.calc?.combinedDps ?? 0) > 0 || (initialCalc.calc?.fullDps ?? 0) > 0);
      expectTrue("initial calc has positive EHP", (initialCalc.calc?.ehp ?? 0) > 0);
      expectTrue("initial calc has positive Life", (initialCalc.calc?.life ?? 0) > 0);
      expectTrue("initial calc produces character tips", (initialCalc.calc?.tips?.length ?? 0) > 0);
      expectTrue("#gr-pob-tips renders tip cards", (await app.evaluate(count("#gr-pob-tips .gr-pob-tip"))) > 0);

      const expectedDollSlots = ["Weapon 1", "Helmet", "Weapon 2", "Amulet", "Ring 1", "Body Armour", "Ring 2", "Gloves", "Belt", "Boots"];
      const dollSlots = await app.evaluate(`[...document.querySelectorAll("#gr-items .eq-doll .eq-slot")].map((el) => el.dataset.slot)`);
      expectEqual("paper doll renders full PoE2 slot layout", dollSlots, expectedDollSlots);
      const flaskSlots = await app.evaluate(`[...document.querySelectorAll("#gr-items .eq-flasks .eq-slot")].map((el) => el.dataset.slot)`);
      expectEqual("flasks bar renders Flask 1, Charm 1..3, Flask 2", flaskSlots, ["Flask 1", "Charm 1", "Charm 2", "Charm 3", "Flask 2"]);
      expectEqual("socketed jewel renders in .eq-jewels", await app.evaluate(count("#gr-items .eq-jewels .eq-slot")), 1);
      expectEqual("Charm 4 renders in .eq-extra", await app.evaluate(count("#gr-items .eq-extra .eq-slot[data-slot='Charm 4']")), 1);

      const linkedState = await app.evaluate(`window.__TAURI__.core.invoke("app_state")`);
      const origCharName = linkedState.activeCharacter;
      const beltItem = (linkedState.linkedCharacter?.equippedItems ?? []).find((it) => it.slot === "Belt");
      expectTrue("Belt item exists with enchant/implicit/explicit split", Boolean(beltItem));
      expectEqual("Belt enchantMods contains enchant line", beltItem.enchantMods, ["+15 to maximum Mana"]);
      expectEqual("Belt implicitMods contains only implicit line", beltItem.implicitMods, ["+25 to maximum Life"]);
      expectEqual("Belt explicitMods keeps explicit mods unshifted", beltItem.explicitMods, ["+48 to maximum Life", "+26% to Fire Resistance"]);
      const bootsItem = (linkedState.linkedCharacter?.equippedItems ?? []).find((it) => it.slot === "Boots");
      expectTrue("Boots item exists", Boolean(bootsItem));
      expectEqual("modless non-unique Boots guide step produces no gradePct", bootsItem.gradePct ?? null, null);
      expectEqual("modless non-unique Boots guide step produces no verdict", bootsItem.verdict ?? null, null);
      const bootsBadge = await app.evaluate(text('#gr-items .eq-doll .eq-slot[data-slot="Boots"] .sd-badge'));
      expectEqual("modless rare Boots slot renders Rare, not Matched 100%", bootsBadge, "Rare");
      const bootsStep = (linkedState.activeBuild?.steps ?? []).find((step) => step.kind === "item" && step.title === "Rawhide Boots");
      expectTrue("exact-base modless Boots Do now step exists", Boolean(bootsStep));
      expectTrue("exact-base modless Boots Do now step still auto-ticks", bootsStep.autoTicked === true && String(bootsStep.autoTickReason ?? "").includes("Equipped"));
      const eqBadges = await app.evaluate(`[...document.querySelectorAll("#gr-items .eq-doll .eq-slot[data-equipped='true'] .sd-badge")].map((el) => el.textContent.trim())`);
      expectTrue(`equipped slots use Matched/Partial/Weak/Replace labels (saw ${JSON.stringify(eqBadges)})`, eqBadges.some((b) => /^(Matched|Partial|Weak|Replace) \d+%$/.test(b)) && eqBadges.every((b) => !/^(Upgrade|Sidegrade|Keep|Low match) \d+%$/.test(b)));
      const flaskImgs = await app.evaluate(`[...document.querySelectorAll("#gr-items .eq-flasks .eq-slot[data-slot='Flask 1'] img.eq-art, #gr-items .eq-flasks .eq-slot[data-slot='Flask 2'] img.eq-art")].map((img) => ({ src: img.getAttribute("src"), w: img.naturalWidth, h: img.naturalHeight }))`);
      expectEqual("Flask 1 and Flask 2 render single composited flask images", flaskImgs.length, 2);
      expectTrue("composited flask images load upright from bundled icons", flaskImgs.every((img) => img.src?.startsWith("art/icons/") && img.w > 0 && img.h > img.w));

      await app.evaluate(`(() => {
        const charm4 = document.querySelector('#gr-items .eq-extra .eq-slot[data-slot="Charm 4"]');
        charm4.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        charm4.focus();
        return true;
      })()`);
      await app.until(`!document.getElementById("eq-tooltip").hidden && ${text("#eq-tooltip")}.includes("Thawing Charm")`, "hovering Charm 4 opens PoE2 item tooltip", 5000);
      await app.evaluate(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await app.until(`document.getElementById("eq-tooltip").hidden`, "Escape dismisses Charm 4 tooltip", 5000);

      await app.evaluate(`document.querySelector(".eq-workspace").scrollIntoView({ block: "start" })`);
      await sleep(250);
      await shot("equipment-paperdoll");

      await app.evaluate(`(() => {
        const slot = document.querySelector('#gr-items .eq-slot[data-slot="Helmet"]');
        slot.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        slot.focus();
        return true;
      })()`);
      await app.until(`!document.getElementById("eq-tooltip").hidden && ${text("#eq-tooltip")}.includes("Storm Crest")`, "hovering Helmet opens PoE2 item tooltip", 5000);
      const tipText = await app.evaluate(text("#eq-tooltip"));
      expectTrue("tooltip includes rarity header, mods, and guide comparison", tipText.includes("Storm Crest") && tipText.includes("Felt Cap") && tipText.includes("Lightning Resistance") && tipText.includes("Guide target"));
      expectTrue(`tooltip uses Matched/Partial/Weak/Replace label (saw ${tipText})`, /(Matched|Partial|Weak|Replace) \d+%/.test(tipText) && !/(Upgrade|Sidegrade|Keep|Low match) \d+%/.test(tipText));
      await shot("equipment-tooltip");
      await app.evaluate(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await app.until(`document.getElementById("eq-tooltip").hidden`, "Escape dismisses #eq-tooltip", 5000);

      await app.until(`!document.getElementById("gr-skills-totals").hidden && ${count("#gr-skills .gr-skill")} >= 2`, "Skills & Gem DPS renders totals and multiple skill rows", 10_000);
      const totalsText = await app.evaluate(text("#gr-skills-totals"));
      expectTrue("skills totals shows Total across gems", totalsText.includes("Total across gems"));
      const skillRowsInfo = await app.evaluate(`[...document.querySelectorAll("#gr-skills .gr-skill")].map((el) => ({ text: el.textContent.trim(), active: el.dataset.active }))`);
      expectTrue("at least 2 skill rows show non-zero DPS and % share", skillRowsInfo.filter((r) => /\d/.test(r.text) && r.text.includes("%")).length >= 2);
      await app.evaluate(`document.getElementById("gr-skills-h").scrollIntoView({ block: "start" })`);
      await sleep(200);
      await shot("equipment-gems-dps");

      const firstSkillName = initialCalc.calc.activeSkillName;
      await app.evaluate(`(() => {
        const inactive = [...document.querySelectorAll("#gr-skills button.gr-skill")].find((el) => el.dataset.active !== "true");
        inactive?.click();
        return Boolean(inactive);
      })()`);
      await app.until(`document.getElementById("gr-pob-recalc").disabled === false && ${text("#gr-pob-badge")}.startsWith("PoB2 ")`, "clicking inactive skill row recalculates active skill", 30_000);
      const switchedSkillCalc = await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`);
      expectTrue(`active skill changed from ${firstSkillName} to ${switchedSkillCalc.calc.activeSkillName}`, switchedSkillCalc.calc.activeSkillName !== firstSkillName);

      await app.evaluate(`location.hash = "#journey"`);
      await app.until(`document.body.dataset.view === "journey" && !document.getElementById("jx-pob-bar").hidden && !document.getElementById("jx-compact").hidden`, "Journey shows live PoB2 bar and Compact gem guide", 10_000);
      const jxBarText = await app.evaluate(text("#jx-pob-bar"));
      expectTrue("Journey PoB2 bar shows DPS, EHP, and Equipment link", jxBarText.includes("DPS") && jxBarText.includes("EHP") && jxBarText.includes("Equipment"));
      expectEqual("Journey PoB2 bar has no literal null text", jxBarText.includes("null"), false);
      const jxCompactText = await app.evaluate(text("#jx-compact"));
      expectTrue("Journey Compact shows live per-gem DPS pill", jxCompactText.includes("DPS") && jxCompactText.includes("%"));
      await sleep(200);
      await shot("journey-pob-guide");

      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.body.dataset.view === "gear" && !document.getElementById("gr-pob-kpis").hidden`, "return to Equipment for boss/compare checks", 10_000);

      const initialDps = initialCalc.calc.fullDps > 0 ? initialCalc.calc.fullDps : initialCalc.calc.combinedDps;
      await app.evaluate(`(() => {
        const sel = document.getElementById("gr-pob-boss");
        sel.value = "Boss";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await app.until(`document.getElementById("gr-pob-recalc").disabled === false && document.getElementById("gr-pob-boss").value === "Boss" && ${text("#gr-pob-badge")}.startsWith("PoB2 ")`, "boss recalculation finishes", 30_000);
      const bossCalc = await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`);
      const bossDps = bossCalc.calc.fullDps > 0 ? bossCalc.calc.fullDps : bossCalc.calc.combinedDps;
      expectEqual("boss preset updated to Boss", bossCalc.calc.bossMode, "Boss");

      await app.evaluate(`(() => {
        const sel = document.getElementById("gr-pob-boss");
        sel.value = "None";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await app.until(`document.getElementById("gr-pob-recalc").disabled === false && document.getElementById("gr-pob-boss").value === "None" && ${text("#gr-pob-badge")}.startsWith("PoB2 ")`, "normal recalculation finishes", 30_000);
      const normalCalc = await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`);
      const normalDps = normalCalc.calc.fullDps > 0 ? normalCalc.calc.fullDps : normalCalc.calc.combinedDps;
      expectEqual("normal preset updated to None", normalCalc.calc.bossMode, "None");
      expectTrue(`normal preset changes DPS vs boss (normal=${normalDps.toFixed(1)}, boss=${bossDps.toFixed(1)}, initial=${initialDps.toFixed(1)})`, Math.abs(normalDps - bossDps) > 0.1 || Math.abs(normalDps - initialDps) > 0.1);

      await app.evaluate(`(() => {
        const input = document.getElementById("gr-compare-input");
        input.value = ${js(SYNTHETIC_UPGRADE_RING)};
        document.getElementById("gr-compare-form").requestSubmit();
        return true;
      })()`);
      await app.until(`Boolean(document.querySelector("#gr-compare-result .pw-grade-impact"))`, "Item compare renders real PoB2 impact", 20_000);
      const cmpText = await app.evaluate(text("#gr-compare-result"));
      expectTrue("compare shows Upgrade verdict", cmpText.includes("Upgrade"));
      expectTrue("compare shows % DPS delta", cmpText.includes("% Full DPS") || cmpText.includes("% Combined DPS"));
      expectTrue("compare shows % EHP delta", cmpText.includes("% EHP"));
      expectTrue("compare identifies Ring 2 slot", cmpText.includes("Ring 2"));
      expectTrue("compare mentions Lightning Res", cmpText.includes("Lightning Res"));

      await app.evaluate(`document.getElementById("gr-pob-panel").scrollIntoView({ block: "start" })`);
      await sleep(200);
      await shot("gear-pob-calc");
      await app.evaluate(`document.getElementById("gr-compare-panel").scrollIntoView({ block: "center" })`);
      await sleep(200);
      await shot("gear-pob-compare");
      const liveOverlay = await app.attach(/overlay\.html/, 10_000);
      try {
        await liveOverlay.until("!document.body.hidden", "live overlay is visible");
        await interruptComparison(app, ctx.appExe);
        const failure = "PoB2 could not compare this item. Try again or recalculate in Equipment.";
        await Promise.all([
          app.until(`!document.getElementById("gr-compare-btn").disabled && ${text("#gr-compare-result")}.includes(${js(failure)}) && !${text("#gr-compare-result")}.includes("Keep 0%")`, "Equipment explains the interrupted comparison", 8000),
          liveOverlay.until(`!document.getElementById("ov-toast").hidden && ${text("#ov-toast")}.includes(${js(failure)})`, "overlay explains the interrupted comparison", 4000),
        ]);
        await app.evaluate(`document.getElementById("gr-compare-input").value = ${js(SYNTHETIC_UPGRADE_RING)}; document.getElementById("gr-compare-form").requestSubmit()`);
        await app.until(`Boolean(document.querySelector("#gr-compare-result .pw-grade-impact")) && !${text("#gr-compare-result")}.includes(${js(failure)})`, "next comparison succeeds after PoB2 restarts", 30_000);
        await liveOverlay.until(`${text('#hud [data-widget="item"]')}.includes("Upgrade")`, "overlay shows recovered comparison");
      } finally {
        liveOverlay.detach();
      }

      await app.evaluate(`(() => {
        const input = document.getElementById("gr-compare-input");
        input.value = "not a real item";
        document.getElementById("gr-compare-form").requestSubmit();
        return true;
      })()`);
      await app.until(`${text("#gr-compare-result")}.includes("Not a PoE2 item")`, "invalid item text shows error", 10_000);
      await app.evaluate(`(() => {
        const input = document.getElementById("gr-compare-input");
        input.value = ${js(SYNTHETIC_UPGRADE_RING)};
        document.getElementById("gr-compare-form").requestSubmit();
        return true;
      })()`);
      await app.until(`Boolean(document.querySelector("#gr-compare-result .pw-grade-impact")) && !${text("#gr-compare-result")}.includes("Not a PoE2 item")`, "re-submitting valid item A clears error and re-renders impact", 20_000);

      const manaFlaskImpact = await app.evaluate(`window.__TAURI__.core.invoke("pob_compare_item", { raw: ${js(SYNTHETIC_MANA_FLASK)} })`);
      expectEqual("mana flask compares against Flask 2", manaFlaskImpact?.slot, "Flask 2");

      if (
        (normalCalc.calc.fireRes ?? 0) + 0.05 >= (normalCalc.calc.fireResMax ?? 75)
      ) {
        const capRing = [
          "Item Class: Rings",
          "Rarity: Rare",
          "Cinder Signet",
          "Iron Ring",
          "--------",
          "Item Level: 75",
          "--------",
          "+5% to Maximum Fire Resistance",
          "",
        ].join("\n");
        const capImpact = await app.evaluate(`window.__TAURI__.core.invoke("pob_compare_item", { raw: ${js(capRing)} })`);
        expectTrue(
          "cap-break ring reports Drops Fire Res below",
          (capImpact?.tips ?? []).some((tip) => tip.includes("Drops Fire Res below")),
        );
      } else {
        process.stdout.write(`skip live Fire Res cap-break check (fixture Fire Res is ${normalCalc.calc.fireRes}/${normalCalc.calc.fireResMax})\n`);
      }

      await app.evaluate(`location.hash = "#overlay"`);
      await app.until(`document.body.dataset.view === "overlay" && document.querySelector('#pw-stage [data-widget="item"] .pw-item-verdict')`, "Overlay preview renders item widget", 10_000);
      const ovItemText = await app.evaluate(text('#pw-stage [data-widget="item"]'));
      expectTrue("overlay item widget shows Upgrade", ovItemText.includes("Upgrade"));
      expectTrue("overlay item widget shows % DPS delta", ovItemText.includes("% Full DPS") || ovItemText.includes("% Combined DPS"));
      expectTrue("overlay item widget shows % EHP delta", ovItemText.includes("% EHP"));

      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.body.dataset.view === "gear" && !document.getElementById("gr-pob-kpis").hidden`, "Gear returns with active PoB2 KPIs", 10_000);
      const switchedSnap = await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: "NoXmlExile" })`);
      expectEqual("switching to NoXmlExile clears lastGradedItem", switchedSnap.lastGradedItem, null);
      await app.until(`document.getElementById("gr-pob-kpis").hidden && !document.getElementById("gr-pob-empty").hidden && !document.querySelector("#gr-compare-result .pw-grade-impact")`, "switching to character with no XML clears #gr-pob-panel and #gr-compare-result immediately", 10_000);

      await app.evaluate(`window.__TAURI__.core.invoke("grade_item_text", { raw: ${js(SYNTHETIC_UPGRADE_RING)} })`);
      await app.until(`Boolean(document.querySelector("#gr-compare-result .pw-grade-card"))`, "grading item populates compare result on NoXmlExile", 10_000);
      const unpinnedSnap = await app.evaluate(`window.__TAURI__.core.invoke("set_pinned_character", { name: null })`);
      expectEqual("set_pinned_character clears lastGradedItem", unpinnedSnap.lastGradedItem, null);
      await app.until(`!document.querySelector("#gr-compare-result .pw-grade-card")`, "set_pinned_character clears #gr-compare-result", 10_000);

      if (origCharName) {
        await app.evaluate(`window.__TAURI__.core.invoke("select_character", { name: ${js(origCharName)} })`);
        await app.until(`Boolean(document.querySelector('#gr-items .eq-slot[data-slot="Helmet"]'))`, "return to linked character", 10_000);
        await app.evaluate(`document.querySelector('#gr-items .eq-slot[data-slot="Helmet"]').click()`);
        await app.until(`!document.getElementById("eq-tooltip").hidden && document.getElementById("eq-tooltip").dataset.pinned === "true"`, "clicking Helmet pins #eq-tooltip", 5000);
        await app.evaluate(`document.getElementById("gr-unlink-btn").click()`);
        await app.until(`document.getElementById("eq-tooltip").hidden`, "unlinking character dismisses pinned #eq-tooltip", 5000);
      }

      const disabledSetsXml = syntheticPob2BuildXml().replace(
        "</SkillSet>",
        `      <Skill enabled="true" set1="false" set2="false" set3="false" slot="Weapon 1" mainActiveSkill="1">
        <Gem gemId="Metadata/Items/Gems/SkillGemLightningArrow" nameSpec="Lightning Arrow" level="1" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>`,
      );
      const disabledSetsSnap = await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(encodePobShareCode(disabledSetsXml))} })`);
      const disabledSetsSkill = (disabledSetsSnap.linkedCharacter?.equippedSkills ?? []).find((sk) => sk.socketGroupIndex === 3);
      expectTrue("enabled skill with all weapon sets false parses without panic", Boolean(disabledSetsSkill));
      expectEqual("enabled skill with all weapon sets false has null weaponSet", disabledSetsSkill.weaponSet, null);
      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character", {})`);

      const questXml = syntheticPob2BuildXml()
        .replace(
          '<Spec title="Default" treeVersion="0_1" classId="2" ascendClassId="1" nodes=""/>',
          `<Spec title="Default" treeVersion="0_1" classId="2" ascendClassId="1" nodes="34570,46213,48343,55625,22820,52660,61963,7855,30762,61559">\n      <Overrides>\n        <VariantOverride nodeId="22820" effectId="53229"/>\n        <VariantOverride nodeId="52660" effectId="1322"/>\n        <VariantOverride nodeId="61963" effectId="28333"/>\n        <VariantOverride nodeId="7855" effectId="28411"/>\n        <VariantOverride nodeId="30762" effectId="24890"/>\n        <VariantOverride nodeId="61559" effectId="29191"/>\n      </Overrides>\n    </Spec>`,
        )
        .replace(
          'Wind Striders\nRawhide Boots',
          "Duskblight\nRawhide Boots",
        )
        .replace(
          /<Item id="6">\s*Rarity: RARE/,
          `<Item id="6">\nRarity: UNIQUE`,
        )
        .replace(
          "Verdant Gaze\nEmerald",
          "Grand Spectrum\nEmerald",
        )
        .replace(
          /<Item id="16">\s*Rarity: RARE/,
          `<Item id="16">\nRarity: UNIQUE`,
        );
      const questSnap = await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(encodePobShareCode(questXml))} })`);
      const bonusById = Object.fromEntries((questSnap.run?.campaignBonuses ?? []).map((b) => [b.stopId, b]));
      expectEqual("PoB2 passive 34570 auto-detects Clearfell G1_2", [bonusById.G1_2?.status, bonusById.G1_2?.autoDetected], ["earned", true]);
      expectEqual("PoB2 passive 46213 auto-detects Freythorn G1_12", [bonusById.G1_12?.status, bonusById.G1_12?.autoDetected], ["earned", true]);
      expectTrue("PoB2 passive 46213 does not earn G3_7", bonusById.G3_7?.status !== "earned");
      expectEqual("PoB2 passive 48343 auto-detects G5_3_1", [bonusById.G5_3_1?.status, bonusById.G5_3_1?.autoDetected], ["earned", true]);
      expectEqual("PoB2 passive 55625 auto-detects G5_8_2", [bonusById.G5_8_2?.status, bonusById.G5_8_2?.autoDetected], ["earned", true]);
      expectEqual("PoB2 VariantOverride picks Sun Clan Relic on G2_6", bonusById.G2_6?.chosen, "Sun Clan Relic: 30% increased Charm Effect Duration, +1 Charm Slot");
      expectEqual("PoB2 VariantOverride picks Venom Draught of the Veil on G3_4", bonusById.G3_4?.chosen, "Venom Draught of the Veil: 30% increased Elemental Ailment Threshold");
      expectEqual("PoB2 VariantOverride picks Rakiata's Lesson on G4_3_1", [bonusById.G4_3_1?.status, bonusById.G4_3_1?.chosen], ["earned", "Rakiata's Lesson: +15% of Armour also applies to Elemental Damage, Gain Deflection Rating equal to 12% of Evasion Rating, 12% faster start of Energy Shield Recharge"]);
      expectEqual("PoB2 all 3 tattoo nodes earn G4_4_2 with combined chosen labels", [bonusById.G4_4_2?.status, bonusById.G4_4_2?.chosen], ["earned", "+5 Strength (Ngamahu) · +5% Lightning Res (Tawhoa) · +5 Intelligence (Tasalio)"]);
      const uniqueBoots = (questSnap.linkedCharacter?.equippedItems ?? []).find((it) => it.slot === "Boots");
      expectEqual("Unique item gets unique artKey with baseArtKey fallback", [uniqueBoots?.artKey, uniqueBoots?.baseArtKey], ["item-duskblight.png", "item-rawhide-boots.png"]);
      const grandSpectrum = (questSnap.linkedCharacter?.equippedItems ?? []).find((it) => it.name === "Grand Spectrum");
      expectEqual("Grand Spectrum Emerald resolves base-variant artKey", [grandSpectrum?.artKey, grandSpectrum?.baseArtKey], ["item-grand-spectrum-emerald.png", "item-emerald.png"]);
      const iconIndex = readJson(path.join(REPO, "app", "ui", "art", "icons", "index.json"));
      expectTrue("Text2 unique icons resolve in bundle", ["item-the-road-warrior.png", "item-molten-tenet.png", "item-horns-of-brynden.png", "item-omen-of-recombination.png"].every((k) => Boolean(iconIndex[k])));
      expectTrue("Internal Text unique names absent from bundle", ["item-the-immortan.png", "item-infernoclasp.png", "item-horns-of-bynden.png"].every((k) => !iconIndex[k]));
      expectEqual("Grand Spectrum Ruby, Emerald, Sapphire map to distinct icons", new Set([iconIndex["item-grand-spectrum-ruby.png"], iconIndex["item-grand-spectrum-emerald.png"], iconIndex["item-grand-spectrum-sapphire.png"]].filter(Boolean)).size, 3);
      const gemrotXml = questXml.replace(",46213,", ",14354,").replace('effectId="28333"', 'effectId="53541"');
      const gemrotSnap = await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(encodePobShareCode(gemrotXml))} })`);
      const gemrotBonus = Object.fromEntries((gemrotSnap.run?.campaignBonuses ?? []).map((b) => [b.stopId, b]));
      expectEqual("PoB2 passive 14354 auto-detects G3_7", [gemrotBonus.G3_7?.status, gemrotBonus.G3_7?.autoDetected], ["earned", true]);
      expectTrue("PoB2 passive 14354 does not earn G1_12", gemrotBonus.G1_12?.status !== "earned");
      expectEqual("PoB2 VariantOverride picks Kaom's Lesson on G4_3_1", gemrotBonus.G4_3_1?.chosen, "Kaom's Lesson: 30% increased Armour, Evasion and Energy Shield");
      const partialTattooXml = questXml.replace(",61559", "");
      const partialSnap = await app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(encodePobShareCode(partialTattooXml))} })`);
      const partialG4 = (partialSnap.run?.campaignBonuses ?? []).find((b) => b.stopId === "G4_4_2");
      expectTrue("2 of 3 Ancestral Tattoos keeps G4_4_2 unearned with partial chosen labels", partialG4?.status !== "earned" && partialG4?.chosen === "+5 Strength (Ngamahu) · +5% Lightning Res (Tawhoa)");
      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character", {})`);

      const banner = await app.evaluate(`(() => { const b = document.getElementById("banner"); return b.hidden ? "" : b.textContent.trim(); })()`);
      expectEqual("pob lane error banner", banner, "");
      expectEqual("pob lane problems", app.problems, []);
      expectTrue("no window leak on active desktop", app.exitCode() !== EXIT_WINDOW_ON_ACTIVE_DESKTOP);
      const pid = app.pid;
      const code = await app.close();
      expectEqual("pob app closes with exit 0", code, 0);
      await waitFile(() => !processAlive(pid), "pob app process is gone", 3000);
      app = null;
      const scratchAfter = listWorkerScratchDirs(launchedPids);
      const leaked = [...scratchAfter].filter((name) => !scratchBefore.has(name));
      expectEqual("no leftover worker scratch dirs created by pob lane", leaked, []);
    });

    await check("app: every loaded snapshot keeps its own PoB2 numbers in the character's history, through Clear, restarts and an older data folder", async () => {
      const env = { APPDATA: emptyAppData, LOCALAPPDATA: emptyLocalAppData, ...releaseSrv.env };
      const start = async (what) => {
        app = await launch({ exe: ctx.appExe, home, env });
        launchedPids.add(app.pid);
        await app.until(`document.body.dataset.view === "journey"`, what, STARTUP_MS);
      };
      const stop = async (what) => {
        const pid = app.pid;
        expectEqual(`${what}: the app closes with exit 0`, await app.close(), 0);
        app = null;
        await waitFile(() => !processAlive(pid), `${what}: the app process is gone`, 3000);
      };
      const atLevel = (level) => encodePobShareCode(syntheticPob2BuildXml().replace('level="75"', `level="${level}"`));
      const paste = (level) => app.evaluate(`window.__TAURI__.core.invoke("link_poeninja_character", { url: ${js(atLevel(level))} })`);
      const history = () => app.evaluate(historyOf(null));
      const numbersFor = (level, what) => app.until(`${historyOf(null)}.then((list) => list.some((entry) => entry.level === ${level}) && list.filter((entry) => entry.level === ${level}).every((entry) => entry.numbers))`, what, 60_000);
      const calcNow = async () => (await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`)).calc;
      const defaults = { skillGroup: null, weaponSet: null, bossMode: "" };

      await start("the PoB2 history check starts");
      const before = (await history()).length;
      await paste(76);
      await numbersFor(76, "the level 76 paste gets its PoB2 numbers");
      await app.until(`window.__TAURI__.core.invoke("pob_status").then((s) => s.calc != null)`, "PoB2 shows the level 76 numbers", 30_000);
      const calc76 = await calcNow();
      await paste(76);
      await paste(77);
      await numbersFor(77, "the level 77 paste gets its PoB2 numbers");
      await app.until(`window.__TAURI__.core.invoke("pob_status").then((s) => s.calc != null)`, "PoB2 shows the level 77 numbers", 30_000);
      const calc77 = await calcNow();
      const list = await history();
      expectEqual("two different pastes add two entries and the same paste twice adds none", list.length, before + 2);
      const [e77, e76] = list;
      expectEqual("the newest entries are the two pastes", [e77.level, e76.level, e77.origin, e76.origin], [77, 76, "code", "code"]);
      expectEqual("each entry keeps the numbers PoB2 calculated for it (level 76)", [e76.numbers.life, e76.numbers.ehp, e76.numbers.fullDps], [calc76.life, calc76.ehp, calc76.fullDps]);
      expectEqual("each entry keeps the numbers PoB2 calculated for it (level 77)", [e77.numbers.life, e77.numbers.ehp, e77.numbers.fullDps], [calc77.life, calc77.ehp, calc77.fullDps]);
      expectTrue(`the two snapshots have different numbers (life ${e76.numbers.life} and ${e77.numbers.life})`, e76.numbers.life !== e77.numbers.life);
      expectEqual("history numbers use the default settings and say so", e77.numbers.options, defaults);
      expectTrue(`history numbers name the PoB2 version, main skill, skill group, weapon set and boss setting (${JSON.stringify([e77.numbers.runtimeVersion, e77.numbers.activeSkillName, e77.numbers.mainSocketGroup, e77.numbers.weaponSet, e77.numbers.bossMode])})`, Boolean(e77.numbers.runtimeVersion) && Boolean(e77.numbers.activeSkillName) && Number.isInteger(e77.numbers.mainSocketGroup) && Number.isInteger(e77.numbers.weaponSet) && typeof e77.numbers.bossMode === "string");
      expectEqual("app_state counts the entries", (await app.evaluate(appState)).snapshotHistoryCount, list.length);

      await paste(78);
      await app.until(`window.__TAURI__.core.invoke("pob_status").then((s) => s.calculating)`, "the level 78 calculation is running", 10_000);
      await paste(79);
      await numbersFor(78, "the calculation running when the level 79 code was pasted lands on the level 78 entry");
      await numbersFor(79, "the level 79 paste gets its own numbers");
      const raced = await history();
      const e79 = raced.find((entry) => entry.level === 79);
      const e78 = raced.find((entry) => entry.level === 78);
      expectTrue(`the level 78 numbers arrived after the level 79 paste (computed ${e78.numbers.computedTsMs}, pasted ${e79.loadedTsMs})`, e78.numbers.computedTsMs >= e79.loadedTsMs);
      await paste(78);
      await numbersFor(78, "the level 78 code pasted alone gets numbers");
      const alone78 = (await history())[0];
      expectEqual("the late numbers are the level 78 numbers, not the newest paste's", [e78.numbers.life, e78.numbers.ehp], [alone78.numbers.life, alone78.numbers.ehp]);
      expectTrue("the level 79 entry has its own numbers", e79.numbers.life !== e78.numbers.life);

      await app.evaluate(`location.hash = "#gear"`);
      await app.until(`document.body.dataset.view === "gear" && !document.getElementById("gr-pob-kpis").hidden && !document.getElementById("gr-pob-recalc").disabled`, "Equipment shows PoB2 numbers before the boss setting changes", 30_000);
      await app.evaluate(`(() => { const sel = document.getElementById("gr-pob-boss"); sel.value = "Boss"; sel.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await app.until(`window.__TAURI__.core.invoke("pob_status").then((s) => s.calc?.bossMode === "Boss")`, "Equipment recalculates with the Map Boss setting", 30_000);
      await paste(81);
      await app.until(`window.__TAURI__.core.invoke("pob_status").then((s) => s.calc?.bossMode === "Boss")`, "the next paste is shown with the player's Map Boss setting", 30_000);
      await numbersFor(81, "a paste shown with the Map Boss setting still gets default numbers in its history");
      const e81 = (await history())[0];
      expectEqual("history numbers for a paste shown with Map Boss come from the default settings", [e81.level, e81.numbers.options], [81, defaults]);
      await sleep(300);
      expectEqual("the history calculation leaves what Equipment shows and the player's choice alone", [(await calcNow()).bossMode, await app.evaluate(`document.getElementById("gr-pob-boss").value`)], ["Boss", "Boss"]);

      const beforeClear = await history();
      await app.evaluate(`window.__TAURI__.core.invoke("unlink_poeninja_character", {})`);
      expectEqual("Clear keeps every history entry", await history(), beforeClear);
      await stop("history before restart");
      await start("the app starts again with history");
      expectEqual("a restart keeps every history entry", await history(), beforeClear);

      await paste(80);
      await numbersFor(80, "the level 80 paste gets its numbers before the folder is made older");
      await stop("history before the older data folder");
      fs.rmSync(path.join(home, "snapshot-history"), { recursive: true, force: true });
      const older = readJson(path.join(home, "progress.json"));
      const key = Object.keys(older.linkedCharacters).find((name) => older.linkedCharacters[name].level === 80);
      older.linkedCharacters[key].fetchedTsMs = 1_700_000_000_000;
      fs.writeFileSync(path.join(home, "progress.json"), JSON.stringify(older, null, 2));
      await start("the app starts with a data folder from before snapshot history");
      const seeded = await history();
      expectEqual("the loaded snapshot becomes the first entry with its own date", seeded.map((entry) => [entry.loadedTsMs, entry.level, entry.origin]), [[1_700_000_000_000, 80, "before_history"]]);
      await numbersFor(80, "the first start calculates the first entry's numbers once in the background");
      await stop("history seeding");
      await start("the app starts again with numbers for the shown snapshot");
      await sleep(2000);
      const quiet = await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`);
      expectEqual("a later start with numbers in place calculates nothing", [quiet.calc, quiet.calculating], [null, false]);
      await stop("later start");

      const [folder] = fs.readdirSync(path.join(home, "snapshot-history"));
      fs.rmSync(path.join(home, "snapshot-history"), { recursive: true, force: true });
      fs.writeFileSync(path.join(home, "snapshots", `${folder}.xml`), "<PathOfBuilding2><Build level=\"80\"/></PathOfBuilding2");
      for (const attempt of [1, 2]) {
        await start(`start ${attempt} with a snapshot PoB2 cannot calculate`);
        await app.until(`window.__TAURI__.core.invoke("pob_status").then((s) => Boolean(s.error) && !s.calculating)`, `start ${attempt} tries the snapshot PoB2 cannot calculate`, 30_000);
        await stop(`failed start ${attempt}`);
      }
      await start("start 3 with a snapshot PoB2 cannot calculate");
      await sleep(2000);
      const givenUp = await app.evaluate(`window.__TAURI__.core.invoke("pob_status")`);
      expectEqual("after two failed starts the app start leaves the snapshot alone", [givenUp.error ?? null, givenUp.calculating], [null, false]);
      expectEqual("pob history check problems", app.problems, []);
      await stop("start after two failures");
    });

    await historyViewChecks({
      ctx,
      root,
      fx,
      env: { APPDATA: emptyAppData, LOCALAPPDATA: emptyLocalAppData, ...releaseSrv.env },
      hostRuntime,
      launchedPids,
      check,
      expectEqual,
      expectTrue,
      baseXml: syntheticPob2BuildXml,
      encode: encodePobShareCode,
      processAlive,
    });
  } finally {
    if (app) await app.close().catch(() => null);
    await releaseSrv.close();
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function exeRunning(exe) {
  const script = `@(Get-CimInstance Win32_Process -Filter "Name = 'wayofexile-app.exe'" -ErrorAction Stop | Where-Object { $_.ExecutablePath -eq $env:WAYOFEXILE_E2E_EXE }).Count`;
  const run = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...process.env, WAYOFEXILE_E2E_EXE: exe }, windowsHide: true });
  const out = (run.stdout ?? "").trim();
  if (run.status !== 0 || !/^\d+$/.test(out)) {
    throw new Error(`process check failed (exit ${run.status}): ${out} ${(run.stderr ?? "").trim()}`);
  }
  return Number(out) > 0;
}

function removeTree(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { only: { type: "string" }, "no-build": { type: "boolean" }, keep: { type: "string" }, shots: { type: "string" } }, strict: true }));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (values.only && !["cli", "app", "shell", ...APP_LANES].includes(values.only)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const runCliLane = !values.only || values.only === "cli";
  const runAppLane = values.only !== "cli" && WINDOWS;
  if (values.only !== "cli" && !WINDOWS) process.stdout.write("skip app (the app lane needs Windows)\n");

  const target = path.join(cargoTargetDir(), "debug");
  const exe = (name) => path.join(target, WINDOWS ? `${name}.exe` : name);
  if (!values["no-build"]) {
    const packages = [];
    if (runCliLane) packages.push("wayofexile");
    if (runAppLane) packages.push("wayofexile-app");
    if (packages.length) cargoBuild(packages);
  }

  const root = values.keep ? path.resolve(values.keep) : fs.mkdtempSync(path.join(os.tmpdir(), "wayofexile-e2e-"));
  fs.mkdirSync(root, { recursive: true });
  const shots = values.shots ? path.resolve(values.shots) : null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const ctx = { root, cli: exe("wayofexile"), appExe: exe("wayofexile-app"), shots };

  const started = performance.now();
  try {
    const lanes = [];
    if (runCliLane) await Promise.all([check("CLI: known XP curves", () => experienceCurves(ctx)), cliLane(ctx), cliScenarioLane(ctx), coreCorrectnessChecks({ root, cli: ctx.cli, check, runCli, expectEqual, expectTrue }), cFindings2Checks({ root, cli: ctx.cli, check, expectEqual, expectTrue }), sessionOwnerSimCheck({ root, cli: ctx.cli, check, expectEqual, runs: 80, seed: 1001, jobs: 4 })]);
    if (runAppLane) {
      for (const lane of APP_LANES) {
        if (!values.only || values.only === "app" || values.only === lane) {
          if (lane === "advisor") {
            lanes.push(advisorLane(ctx, check, { workerWrites, workerPids, workerPriority }));
            continue;
          }
          lanes.push(lane === "act2" ? catchUpAppLane(ctx) : lane === "pob" ? pobAppLane(ctx) : appLane(ctx, lane));
        }
      }
      if (!values.only || values.only === "app" || values.only === "shell") lanes.push(appShellChecks({ root: ctx.root, appExe: ctx.appExe, shots: ctx.shots, check, expectEqual, expectTrue }));
    }
    const outcomes = await Promise.allSettled(lanes);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
    if (runCliLane) {
      await pobAdvisorChecks({ ctx, check, runCli, expectEqual, expectTrue });
      await check("cli: apply advisor rows to XML and reload in PoB2", () => adviceProof({ cli: ctx.cli }));
    }
    if (runAppLane) {
      await check("app: no copy of the app under test is left once all app lanes close", () => {
        expectEqual("copies of the app under test still running", exeRunning(path.resolve(ctx.appExe)), false);
      });
    }
  } finally {
    if (!values.keep) removeTree(root);
  }

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`${results.length - failed.length} of ${results.length} checks passed${failed.length ? `, ${failed.length} failed` : ""} in ${ms(started).trim()} (${Math.round(performance.now())}ms since node started)\n`);
  if (windowLeak) return EXIT_WINDOW_ON_ACTIVE_DESKTOP;
  return failed.length ? 1 : 0;
}

process.on("exit", () => fs.writeSync(1, `e2e: node exited ${Math.round(performance.now())}ms after it started\n`));
process.exitCode = await main();
