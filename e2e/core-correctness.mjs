import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MINUTE, logWriter, areaLines, writeFixture, cleanEnv } from "./fixture.mjs";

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

const TABLET_TEXT = [
  "Item Class: Tablets",
  "Rarity: Magic",
  "Irradiated Precursor Tablet",
  "--------",
  "Item Level: 78",
  "--------",
  "Areas in Range contain additional Magic Monsters",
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

function ipcClient(cli, outDir) {
  const child = spawn(cli, ["ipc", "--out", outDir], { env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let nextId = 1;
  let buffer = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) resolve(msg.value);
        else reject(new Error(msg.error || "ipc error"));
      }
    }
  });
  return {
    call(cmd, args = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
      });
    },
    close() {
      try { child.stdin.end(); } catch {}
      child.kill();
    },
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function makeSnapshotXml({ level, className, ascName, nodeIds }) {
  const nodes = nodeIds.join(",");
  return `<PathOfBuilding2>
  <Build level="${level}" className="${className}" ascendClassName="${ascName}" targetVersion="0_1" />
  <Tree activeSpec="1">
    <Spec treeVersion="0_1" nodes="${nodes}" />
  </Tree>
  <Skills activeSkillSet="1"><SkillSet id="1" /></Skills>
  <Items activeItemSet="1"><ItemSet id="1" /></Items>
</PathOfBuilding2>\n`;
}

export async function coreCorrectnessChecks({ root, cli, check, runCli, expectEqual, expectTrue }) {
  await check("cli C1: sessionStart keeps last character assumed without writing progress.json, switches on other char, guards G1_1 and party deaths", async () => {
    const base = Date.now() - 4 * HOUR;
    const fx = writeFixture(path.join(root, "c1-login-confidence"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": MainExile (Ranger) is now level 81");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      return log.text();
    });
    expectEqual("c1 initial scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);

    const progPath = path.join(fx.out, "progress.json");
    const prog = readJson(progPath);
    prog.characters.AltExile = {
      name: "AltExile",
      className: "Witch",
      ascendancy: null,
      level: 40,
      areaName: "Clearfell",
      lastSeenMs: base - 10_000,
      selectedBuildId: null,
      tickedStepIds: [],
      atlasCounts: {},
      manualLevelOverride: null,
      manualLevelSetMs: null,
    };
    prog.linkedCharacters.MainExile = {
      url: "https://example.invalid/pob/main",
      league: "Standard",
      account: "acct",
      characterName: "MainExile",
      className: "Ranger",
      ascendancy: "",
      level: 80,
      fetchedTsMs: base + 2500,
      passiveGraphIds: [3251],
      equippedItems: [],
      equippedSkills: [],
    };
    fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));
    const progBefore = fs.readFileSync(progPath, "utf8");

    const freshSession = logWriter();
    freshSession.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
    areaLines(freshSession, base + 10 * MINUTE + 1000, "MapRustbowl", 75);
    freshSession.at(base + 10 * MINUTE + 2000, "Successfully allocated passive skill id: attributes2, name: Attribute");
    fs.appendFileSync(fx.clientTxt, freshSession.text());

    expectEqual("c1 scan after sessionStart", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const assumedSnap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c1 characterConfidence is assumed", assumedSnap.run.characterConfidence, "assumed");
    expectEqual("c1 characterLoaded stays true", assumedSnap.characterLoaded, true);
    expectEqual("c1 activeCharacter is MainExile", assumedSnap.activeCharacter, "MainExile");
    expectTrue("c1 snapshot loads while assumed", assumedSnap.linkedCharacter?.characterName === "MainExile");
    expectEqual("c1 progress.json untouched while assumed", fs.readFileSync(progPath, "utf8"), progBefore);

    const g11 = logWriter();
    areaLines(g11, base + 11 * MINUTE, "G1_1", 1);
    fs.appendFileSync(fx.clientTxt, g11.text());
    expectEqual("c1 scan G1_1", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const gateSnap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c1 G1_1 past act 1 falls back to none", gateSnap.run.characterConfidence, "none");
    expectEqual("c1 G1_1 past act 1 sets characterLoaded false", gateSnap.characterLoaded, false);

    const partyFx = writeFixture(path.join(root, "c1-party-death"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapRustbowl", 75);
      log.at(base + 10 * MINUTE + 2000, ": AltExile has joined the area.");
      log.at(base + 10 * MINUTE + 3000, ": AltExile has been slain.");
      return log.text();
    });
    fs.mkdirSync(partyFx.out, { recursive: true });
    const tzOffsetMs = -new Date().getTimezoneOffset() * MINUTE;
    fs.writeFileSync(path.join(partyFx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      pickedCharacters: ["MainExile"],
      selectedCharacterSessionMs: base + tzOffsetMs + 2000,
      characters: {
        MainExile: { name: "MainExile", level: 80, lastSeenMs: base + tzOffsetMs + 2000 },
        AltExile: { name: "AltExile", tickedStepIds: ["skill-2"], level: 50, lastSeenMs: base + tzOffsetMs - 5000 },
      },
    }, null, 2));
    expectEqual("c1 party death scan", (await runCli(cli, ["scan", "--game", partyFx.game, "--docs", partyFx.docs, "--pob", partyFx.pob, "--out", partyFx.out])).code, 0);
    const partySnap = JSON.parse((await runCli(cli, ["status", "--out", partyFx.out])).out);
    expectEqual("c1 partied known-alt death keeps MainExile", partySnap.activeCharacter, "MainExile");
    expectEqual("c1 partied known-alt death stays assumed", partySnap.run.characterConfidence, "assumed");
    expectEqual("c1 partied death not in MainExile deathLog", partySnap.run.deathLog.length, 0);

    const switchFx = writeFixture(path.join(root, "c1-switch-isolate"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": MainExile (Ranger) is now level 81");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      return log.text();
    });
    expectEqual("c1 switch initial scan", (await runCli(cli, ["scan", "--game", switchFx.game, "--docs", switchFx.docs, "--pob", switchFx.pob, "--out", switchFx.out])).code, 0);
    const switchProgPath = path.join(switchFx.out, "progress.json");
    const switchProg = readJson(switchProgPath);
    switchProg.pickedCharacters = ["MainExile"];
    switchProg.characterPicks = [{ tsMs: base + tzOffsetMs, name: "MainExile" }];
    switchProg.characters.AltExile = { name: "AltExile", tickedStepIds: ["skill-1"], level: 60, lastSeenMs: base - 5000 };
    fs.writeFileSync(switchProgPath, JSON.stringify(switchProg, null, 2));

    const altSession = logWriter();
    altSession.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
    areaLines(altSession, base + 10 * MINUTE + 1000, "MapBackwash", 76);
    altSession.at(base + 10 * MINUTE + 2000, "Successfully allocated passive skill id: attributes2, name: Attribute");
    altSession.at(base + 10 * MINUTE + 3000, ": AltExile has been slain.");
    fs.appendFileSync(switchFx.clientTxt, altSession.text());

    expectEqual("c1 switch scan", (await runCli(cli, ["scan", "--game", switchFx.game, "--docs", switchFx.docs, "--pob", switchFx.pob, "--out", switchFx.out])).code, 0);
    const altSnap = JSON.parse((await runCli(cli, ["status", "--out", switchFx.out])).out);
    expectEqual("c1 unpartied known-alt death switches to AltExile", altSnap.activeCharacter, "AltExile");
    expectEqual("c1 switched AltExile is confirmed", altSnap.run.characterConfidence, "confirmed");

    const checkMain = readJson(switchProgPath);
    checkMain.characterPicks.push({ tsMs: base + 10 * MINUTE + 4000 + tzOffsetMs, name: "MainExile" });
    fs.writeFileSync(switchProgPath, JSON.stringify(checkMain, null, 2));
    const mainSnap = JSON.parse((await runCli(cli, ["status", "--out", switchFx.out])).out);
    expectEqual("c1 MainExile did not receive AltExile passive", mainSnap.allocatedPassiveGraphIds, [3251]);
    expectEqual("c1 MainExile did not receive AltExile death", mainSnap.run.deathLog.length, 0);

    const ipc = ipcClient(cli, switchFx.out);
    try {
      const waited = await ipc.call("clear_active_character");
      expectEqual("c1 explicit wait sets confidence none", waited.run.characterConfidence, "none");
      expectEqual("c1 explicit wait sets characterLoaded false", waited.characterLoaded, false);
    } finally {
      ipc.close();
    }
  });

  await check("cli C2: passive events in a foreign session never touch the pinned character", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "c2-passive-guard"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": OwnChar (Ranger) is now level 80");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapBackwash", 76);
      log.at(base + 10 * MINUTE + 2000, "Successfully allocated passive skill id: attributes2, name: Attribute");
      log.at(base + 10 * MINUTE + 3000, ": ForeignChar (Witch) is now level 82");
      log.at(base + 10 * MINUTE + 4000, "Successfully allocated passive skill id: attributes3, name: Attribute");
      log.at(base + 10 * MINUTE + 5000, "Successfully unallocated passive skill id: attributes1, name: Attribute");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "OwnChar",
      tickedStepIds: ["skill-1"],
      characters: {
        OwnChar: { name: "OwnChar", tickedStepIds: ["skill-1"], className: "Ranger", level: 80, lastSeenMs: base + 2000 },
        ForeignChar: { name: "ForeignChar", tickedStepIds: ["skill-2"], className: "Witch", level: 82, lastSeenMs: base + 10 * MINUTE + 3000 },
      },
    }, null, 2));
    expectEqual("c2 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const prog = readJson(path.join(fx.out, "progress.json"));
    prog.characterPicks = [{ tsMs: base + 10 * MINUTE + 6000 + (-new Date().getTimezoneOffset() * MINUTE), name: "OwnChar" }];
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify(prog, null, 2));
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c2 passives stay OwnChar's only", snap.allocatedPassiveGraphIds, [3251]);
  });

  await check("cli C3: resolve_passives honors refunds within 24h before snapshot and manual overrides win", async () => {
    const snapTs = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "c3-passive-refunds"), () => {
      const log = logWriter();
      log.raw(snapTs - 30 * HOUR, "***** LOG FILE OPENING *****");
      areaLines(log, snapTs - 30 * HOUR + 1000, "MapRustbowl", 75);
      log.at(snapTs - 30 * HOUR + 2000, ": RefundChar (Ranger) is now level 80");
      areaLines(log, snapTs - 30 * HOUR + 2500, "MapBackwash", 76);
      log.at(snapTs - 30 * HOUR + 2700, ": RefundChar (Ranger) is now level 81");
      log.at(snapTs - 30 * HOUR + 3000, "Successfully unallocated passive skill id: attributes1, name: Attribute");
      log.raw(snapTs - 2 * HOUR, "***** LOG FILE OPENING *****");
      areaLines(log, snapTs - 2 * HOUR + 1000, "MapRustbowl", 75);
      log.at(snapTs - 2 * HOUR + 2000, ": RefundChar (Ranger) is now level 82");
      log.at(snapTs - 2 * HOUR + 3000, "Successfully unallocated passive skill id: attributes2, name: Attribute");
      log.at(snapTs - 2 * HOUR + 4000, "Successfully allocated passive skill id: attributes3, name: Attribute");
      return log.text();
    });
    expectEqual("c3 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const progPath = path.join(fx.out, "progress.json");
    const prog = readJson(progPath);
    prog.pinnedCharacter = "RefundChar";
    prog.linkedCharacters.RefundChar = {
      url: "https://example.invalid/pob/refund",
      league: "Standard",
      account: "acct",
      characterName: "RefundChar",
      className: "Ranger",
      ascendancy: "",
      level: 81,
      fetchedTsMs: snapTs,
      passiveGraphIds: [3251, 3041],
      equippedItems: [],
      equippedSkills: [],
    };
    prog.manualPassiveNodes.RefundChar = { 32474: true };
    fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c3 resolved passives", snap.allocatedPassiveGraphIds, [3251, 4140, 32474]);
    expectEqual("c3 passiveChanges added", snap.passiveChanges.added, [4140, 32474]);
    expectEqual("c3 passiveChanges removed", snap.passiveChanges.removed, [3041]);
    expectEqual("c3 passiveChanges sinceTsMs", snap.passiveChanges.sinceTsMs, snapTs - 24 * HOUR);
  });

  await check("cli C4 & C9: vetting redacts/drops private lines, purges old entries, and parses More than N monsters remain", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "c4-c9-vetting"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": Your verification code is 849201.");
      log.at(base + 3000, ": 12. SampleLadderName Level 95 Ranger: 1,234,567,890");
      log.at(base + 4000, ": OtherPlayer has invited you to a party.");
      log.at(base + 5000, ": Area modifier value 42 applied to 1,200 monsters.");
      log.at(base + 6000, ": More than 50 monsters remain.");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "vetting.jsonl"), [
      JSON.stringify({ type: "unmatched", tsMs: base, ts: "00:00:01", text: "Your security code is 123456." }),
      JSON.stringify({ type: "unmatched", tsMs: base + 1, ts: "00:00:02", text: "3. OldRankName Level 99 Witch: 9,999,999" }),
      JSON.stringify({ type: "unmatched", tsMs: base + 2, ts: "00:00:03", text: "New system alert 77 triggered." }),
      "",
    ].join("\n"));

    expectEqual("c4 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const reportPath = (await runCli(cli, ["export-vetting", "--out", fx.out])).out.trim();
    const report = readJson(reportPath);
    const texts = report.unmatchedSystemLines.map((line) => line.text);
    const rawVetting = fs.readFileSync(path.join(fx.out, "vetting.jsonl"), "utf8");
    expectTrue("c4 verification code dropped from vetting.jsonl", !rawVetting.includes("123456") && !rawVetting.includes("849201"));
    expectTrue("c4 ladder lines dropped from vetting.jsonl", !rawVetting.includes("OldRankName") && !rawVetting.includes("SampleLadderName"));
    expectTrue("c4 player invite dropped from vetting.jsonl", !rawVetting.includes("OtherPlayer"));
    expectTrue("c4 digits redacted preserving sentence shape", texts.includes("Area modifier value # applied to # monsters."));
    expectTrue("c4 purged legacy line redacted", texts.includes("New system alert # triggered."));

    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c9 More than 50 monsters remain", snap.run.stats.monstersRemaining, 50);
  });

  await check("cli C6: non-gear items and unguided gear return no verdict", async () => {
    const fx = writeFixture(path.join(root, "c6-grader"), () => {
      const log = logWriter();
      log.raw(Date.now() - MINUTE, "***** LOG FILE OPENING *****");
      return log.text();
    });
    expectEqual("c6 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const progPath = path.join(fx.out, "progress.json");
    const prog = readJson(progPath);
    prog.selectedBuildId = null;
    fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));
    const ipc = ipcClient(cli, fx.out);
    try {
      expectEqual("c6 waystone produces no verdict", await ipc.call("grade_item_text", { raw: WAYSTONE_TEXT }), null);
      expectEqual("c6 tablet produces no verdict", await ipc.call("grade_item_text", { raw: TABLET_TEXT }), null);
      expectEqual("c6 rare gear with no guide produces no 0% Low match", await ipc.call("grade_item_text", { raw: RARE_SCEPTRE_TEXT }), null);
    } finally {
      ipc.close();
    }
  });

  await check("cli C7: deathLog records own deaths newest-first and tag_death persists per character", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "c7-deaths"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": DeathHero (Ranger) is now level 80");
      log.at(base + 12_000, ": DeathHero has been slain.");
      log.at(base + 22_000, ": PartyMate has been slain.");
      log.at(base + 42_000, ": DeathHero has been slain.");
      return log.text();
    });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({ pinnedCharacter: "DeathHero" }));
    expectEqual("c7 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const ipc = ipcClient(cli, fx.out);
    try {
      const initial = await ipc.call("app_state");
      expectEqual("c7 only own deaths in deathLog", initial.run.deathLog.length, 2);
      expectTrue("c7 newest first", initial.run.deathLog[0].tsMs > initial.run.deathLog[1].tsMs);
      expectEqual("c7 areaId recorded", initial.run.deathLog[0].areaId, "MapRustbowl");
      expectEqual("c7 areaLevel recorded", initial.run.deathLog[0].areaLevel, 75);
      expectEqual("c7 secsInArea recorded", initial.run.deathLog[0].secsInArea, 42);
      expectEqual("c7 secsSincePrevDeath ignores party death", initial.run.deathLog[0].secsSincePrevDeath, 30);

      const tagged = await ipc.call("tag_death", { tsMs: initial.run.deathLog[0].tsMs, cause: "fire" });
      expectEqual("c7 tagged cause on entry", tagged.run.deathLog[0].cause, "fire");
      expectEqual("c7 deathCauses tally", tagged.run.deathCauses, { fire: 1 });
      const causesFile = readJson(path.join(fx.out, "death-causes.json"));
      expectEqual("c7 death-causes.json persisted", causesFile.DeathHero[String(initial.run.deathLog[0].tsMs)], "fire");

      const cleared = await ipc.call("tag_death", { tsMs: initial.run.deathLog[0].tsMs, cause: null });
      expectEqual("c7 cleared cause on entry", cleared.run.deathLog[0].cause, null);
      expectEqual("c7 cleared deathCauses tally", cleared.run.deathCauses, {});
    } finally {
      ipc.close();
    }
  });

  await check("cli C8: newer matching PoB2 XML triggers snapshotOffer and accept_snapshot_offer imports it", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "c8-offer"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": OfferHero (Ranger) is now level 85");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": OfferHero (Ranger) is now level 85");
      return log.text();
    });
    expectEqual("c8 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const progPath = path.join(fx.out, "progress.json");
    const prog = readJson(progPath);
    prog.linkedCharacters.OfferHero = {
      url: "",
      league: "Standard",
      account: "",
      characterName: "OfferHero",
      className: "Ranger",
      ascendancy: "Deadeye",
      level: 85,
      fetchedTsMs: base + 3000,
      passiveGraphIds: [3251],
      equippedItems: [],
      equippedSkills: [],
    };
    fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));

    fs.writeFileSync(
      path.join(fx.pob, "OtherHero.xml"),
      makeSnapshotXml({ level: 90, className: "Witch", ascName: "Blood Mage", nodeIds: [3251] }),
    );
    fs.writeFileSync(
      path.join(fx.pob, "OfferHero.xml"),
      makeSnapshotXml({ level: 84, className: "Ranger", ascName: "Deadeye", nodeIds: [3251] }),
    );
    const ipc = ipcClient(cli, fx.out);
    try {
      const noOffer = await ipc.call("app_state");
      expectEqual("c8 lower level or wrong name offers nothing", noOffer.run.snapshotOffer, null);

      const xmlPath = path.join(fx.pob, "OfferHero.xml");
      fs.writeFileSync(
        xmlPath,
        makeSnapshotXml({ level: 86, className: "Ranger", ascName: "Deadeye", nodeIds: [3251, 3041] }),
      );
      const offered = await ipc.call("app_state");
      expectTrue("c8 snapshotOffer populated", offered.run.snapshotOffer != null);
      expectEqual("c8 snapshotOffer level", offered.run.snapshotOffer.level, 86);

      const accepted = await ipc.call("accept_snapshot_offer");
      expectEqual("c8 snapshotOffer cleared after accept", accepted.run.snapshotOffer, null);
      expectEqual("c8 accepted snapshot updates level", accepted.linkedCharacter.level, 86);
      expectEqual("c8 accepted snapshot updates passives", accepted.linkedCharacter.passiveGraphIds, [3251, 3041]);
    } finally {
      ipc.close();
    }
  });

  await check("cli C party: partner level-up and death between player passives, chat replies, and Atlas points do not drop player events", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "c-party-interleaved"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": PartyLead (Ranger) is now level 85");
      log.at(base + 3000, ": SquadMate has joined the area.");
      log.at(base + 4000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      log.at(base + 5000, ": SquadMate (Monk) is now level 82");
      log.at(base + 6000, ": SquadMate has been slain.");
      log.at(base + 7000, "Successfully allocated passive skill id: attributes2, name: Attribute");
      log.at(base + 8000, ": You have killed 4200 monsters.");
      log.at(base + 9000, ": You have received 2 Atlas Skill Points");
      log.at(base + 10_000, ": PartyLead has been slain.");
      log.at(base + 11_000, ": SquadMate (Monk) is now level 83");
      log.at(base + 12_000, "Successfully unallocated passive skill id: attributes1, name: Attribute");
      log.at(base + 13_000, "Successfully allocated passive skill id: attributes3, name: Attribute");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({ pinnedCharacter: "PartyLead" }, null, 2));
    expectEqual("c-party scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c-party activeCharacter stays PartyLead", snap.activeCharacter, "PartyLead");
    expectEqual("c-party passives keep attributes2 and attributes3, refund attributes1", snap.allocatedPassiveGraphIds, [3041, 4140]);
    expectEqual("c-party kills reply recorded after partner level-up", snap.run.stats.kills, 4200);
    expectEqual("c-party atlas points recorded after partner level-up", snap.run.autoAtlasCounts.Generic, 2);
    expectEqual("c-party only own death counted", snap.run.deathLog.length, 1);
    expectEqual("c-party partner profile never created", snap.characters.some((c) => c.name === "SquadMate"), false);
    const squad = snap.run.party.find((p) => p.name === "SquadMate");
    expectTrue("c-party partner tracked in party list", squad != null);
    expectEqual("c-party partner level tracked", squad.level, 83);
    expectEqual("c-party partner deaths tracked", squad.deaths, 1);
  });

  await check("cli C party: stored partner profile is pruned on load unless explicitly picked or linked", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "c-party-stored"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": RealMain (Ranger) is now level 85");
      log.at(base + 3000, ": OldPartner has joined the area.");
      log.at(base + 4000, ": OldPartner (Monk) is now level 84");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "OldPartner",
      characters: {
        RealMain: { name: "RealMain", className: "Ranger", level: 85, lastSeenMs: base + 2000 },
        OldPartner: { name: "OldPartner", className: "Monk", level: 84, lastSeenMs: base + 4000 },
      },
    }, null, 2));
    expectEqual("c-party-stored scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c-party-stored prunes OldPartner", snap.characters.map((c) => c.name), ["RealMain"]);
    expectEqual("c-party-stored falls back to RealMain", snap.activeCharacter, "RealMain");
    const persisted = readJson(path.join(fx.out, "progress.json"));
    expectEqual("c-party-stored keeps OldPartner saved data untouched", "OldPartner" in persisted.characters, true);
    expectEqual("c-party-stored replaces excluded OldPartner pin with confirmed RealMain", persisted.pinnedCharacter, "RealMain");

    const linkedFx = writeFixture(path.join(root, "c-party-stored-linked"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": RealMain (Ranger) is now level 85");
      log.at(base + 3000, ": LinkedPartner has joined the area.");
      return log.text();
    });
    fs.mkdirSync(linkedFx.out, { recursive: true });
    fs.writeFileSync(path.join(linkedFx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "RealMain",
      characters: {
        RealMain: { name: "RealMain", className: "Ranger", level: 85, lastSeenMs: base + 2000 },
        LinkedPartner: { name: "LinkedPartner", className: "Monk", level: 84, lastSeenMs: base + 3000 },
      },
      linkedCharacters: {
        LinkedPartner: {
          url: "https://example.invalid/pob/partner",
          league: "Standard",
          account: "acct",
          characterName: "LinkedPartner",
          className: "Monk",
          ascendancy: "",
          level: 84,
          fetchedTsMs: base + 3000,
          passiveGraphIds: [3251],
          equippedItems: [],
          equippedSkills: [],
        },
      },
    }, null, 2));
    expectEqual("c-party-stored-linked scan", (await runCli(cli, ["scan", "--game", linkedFx.game, "--docs", linkedFx.docs, "--pob", linkedFx.pob, "--out", linkedFx.out])).code, 0);
    const linkedSnap = JSON.parse((await runCli(cli, ["status", "--out", linkedFx.out])).out);
    expectEqual("c-party-stored-linked excludes presence player from lists", linkedSnap.characters.some((c) => c.name === "LinkedPartner"), false);
    expectEqual("c-party-stored-linked preserves saved profile on disk", "LinkedPartner" in readJson(path.join(linkedFx.out, "progress.json")).characters, true);

    const pickedFx = writeFixture(path.join(root, "c-party-stored-picked"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": RealMain (Ranger) is now level 85");
      log.at(base + 3000, ": PickedPartner has joined the area.");
      return log.text();
    });
    fs.mkdirSync(pickedFx.out, { recursive: true });
    fs.writeFileSync(path.join(pickedFx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "RealMain",
      characters: {
        RealMain: { name: "RealMain", className: "Ranger", level: 85, lastSeenMs: base + 2000 },
        PickedPartner: { name: "PickedPartner", className: "Monk", level: 84, lastSeenMs: base + 3000 },
      },
    }, null, 2));
    expectEqual("c-party-stored-picked scan", (await runCli(cli, ["scan", "--game", pickedFx.game, "--docs", pickedFx.docs, "--pob", pickedFx.pob, "--out", pickedFx.out])).code, 0);
    const ipc = ipcClient(cli, pickedFx.out);
    try {
      const picked = await ipc.call("set_pinned_character", { name: "PickedPartner" });
      expectEqual("c-party-stored-picked presence player stays excluded even if picked", picked.characters.some((c) => c.name === "PickedPartner"), false);
      expectEqual("c-party-stored-picked presence player does not become active", picked.activeCharacter, "RealMain");
      expectEqual("c-party-stored-picked saved profile preserved", "PickedPartner" in picked.progress.characters, true);
    } finally {
      ipc.close();
    }
  });

  await check("cli C party: partner leveling before first joined line is corrected by whole-journal replay", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "c-party-before-join"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": SoloLead (Ranger) is now level 80");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapBackwash", 76);
      log.at(base + 10 * MINUTE + 2000, ": LateJoiner (Monk) is now level 79");
      log.at(base + 10 * MINUTE + 3000, ": LateJoiner has been slain.");
      log.at(base + 10 * MINUTE + 4000, "Successfully allocated passive skill id: attributes2, name: Attribute");
      return log.text();
    });
    expectEqual("c-party-before-join initial scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);

    const joinLater = logWriter();
    joinLater.at(base + 10 * MINUTE + 5000, ": LateJoiner has joined the area.");
    fs.appendFileSync(fx.clientTxt, joinLater.text());

    expectEqual("c-party-before-join rescan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("c-party-before-join restores SoloLead", snap.activeCharacter, "SoloLead");
    expectEqual("c-party-before-join removes LateJoiner profile", snap.characters.some((c) => c.name === "LateJoiner"), false);
    expectEqual("c-party-before-join recovers attributes2 passive", snap.allocatedPassiveGraphIds, [3041, 3251]);
    expectEqual("c-party-before-join drops partner death", snap.run.deathLog.length, 0);
    const partyEntry = snap.run.party.find((p) => p.name === "LateJoiner");
    expectTrue("c-party-before-join keeps partner in party list", partyEntry != null);
    expectEqual("c-party-before-join tracks partner level", partyEntry.level, 79);
    expectEqual("c-party-before-join tracks partner death", partyEntry.deaths, 1);
  });

  await check("cli [identity 0]: batch-only confirmation does not forget earlier confirmation in the same session", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id0-batch-confirm"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": MainExile (Ranger) is now level 81");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({ pickedCharacters: ["MainExile"] }));
    expectEqual("id0 scan 1", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const batch2 = logWriter();
    areaLines(batch2, base + 10_000, "MapRustbowl", 75);
    batch2.at(base + 11_000, ": Stranger (Monk) is now level 70");
    batch2.at(base + 12_000, "Successfully allocated passive skill id: attributes2, name: Attribute");
    batch2.at(base + 13_000, ": You have received 2 Atlas Skill Points.");
    fs.appendFileSync(fx.clientTxt, batch2.text());
    expectEqual("id0 scan 2", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id0 stays MainExile", snap.activeCharacter, "MainExile");
    expectEqual("id0 stays confirmed", snap.run.characterConfidence, "confirmed");
    expectEqual("id0 keeps Stranger out of characters", snap.characters.some((c) => c.name === "Stranger"), false);
    expectEqual("id0 credits attributes2 to MainExile", snap.allocatedPassiveGraphIds, [3041, 3251]);
    expectEqual("id0 credits Atlas points to MainExile", snap.run.autoAtlasCounts.Generic, 2);
  });

  await check("cli [identity 1]: stranger level-up after own level-up does not drop passives or Atlas points", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id1-stranger-after-own"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      areaLines(log, base + 4000, "MapBackwash", 76);
      log.at(base + 5000, ": Stranger (Monk) is now level 70");
      log.at(base + 6000, "Successfully allocated passive skill id: attributes2, name: Attribute");
      log.at(base + 7000, ": You have received 2 Atlas Skill Points.");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      pickedCharacters: ["MainExile"],
      characters: {
        MainExile: { name: "MainExile", className: "Ranger", level: 81, lastSeenMs: base + 10 * MINUTE + 181_000 },
        AltExile: { name: "AltExile", tickedStepIds: ["skill-2"], className: "Witch", level: 50, lastSeenMs: base + 2000 },
      },
    }, null, 2));
    expectEqual("id1 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id1 stays MainExile confirmed", [snap.activeCharacter, snap.run.characterConfidence], ["MainExile", "confirmed"]);
    expectEqual("id1 keeps both passives", snap.allocatedPassiveGraphIds, [3041, 3251]);
    expectEqual("id1 keeps Atlas points", snap.run.autoAtlasCounts.Generic, 2);
  });

  await check("cli [identity 2]: death confirmation is not wiped by a later own level-up", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id2-death-confirm-wipe"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": AltExile (Witch) is now level 50");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapRustbowl", 75);
      log.at(base + 10 * MINUTE + 2000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      log.at(base + 10 * MINUTE + 62_000, ": MainExile has been slain.");
      log.at(base + 10 * MINUTE + 63_000, "Successfully allocated passive skill id: attributes2, name: Attribute");
      log.at(base + 10 * MINUTE + 64_000, ": You have received 2 Atlas Skill Points.");
      areaLines(log, base + 10 * MINUTE + 180_000, "MapBackwash", 76);
      log.at(base + 10 * MINUTE + 181_000, ": MainExile (Ranger) is now level 81");
      log.at(base + 10 * MINUTE + 182_000, "Successfully allocated passive skill id: attributes3, name: Attribute");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      pickedCharacters: ["MainExile"],
      characters: {
        MainExile: { name: "MainExile", className: "Ranger", level: 81, lastSeenMs: base + 10 * MINUTE + 181_000 },
        AltExile: { name: "AltExile", tickedStepIds: ["skill-2"], className: "Witch", level: 50, lastSeenMs: base + 2000 },
      },
    }, null, 2));
    expectEqual("id2 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id2 preserves all three passives", snap.allocatedPassiveGraphIds, [3041, 3251, 4140]);
    expectEqual("id2 preserves Atlas points", snap.run.autoAtlasCounts.Generic, 2);
    expectEqual("id2 preserves completed map", snap.run.mapsCompleted, 1);
  });

  await check("cli [identity 3 & 5]: unconfirmed session after confirmed alt stays with alt and does not inflate main level time", async () => {
    const base = Date.now() - 4 * HOUR;
    const fx = writeFixture(path.join(root, "id3-id5-alt-session"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "G2_4_1", 22);
      log.at(base + 2000, ": MainExile (Ranger) is now level 22");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapRustbowl", 75);
      log.at(base + 10 * MINUTE + 2000, ": AltExile (Witch) is now level 92");
      log.raw(base + 20 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 20 * MINUTE + 1000, "MapBackwash", 76);
      log.at(base + 20 * MINUTE + 2000, "Successfully allocated passive skill id: attributes2, name: Attribute");
      log.at(base + 20 * MINUTE + 602_000, ": You have died 99 times.");
      log.raw(base + 40 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 40 * MINUTE + 1000, "G2_4_1", 22);
      log.at(base + 40 * MINUTE + 62_000, ": MainExile (Ranger) is now level 23");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      pickedCharacters: ["MainExile"],
      characters: {
        MainExile: { name: "MainExile", level: 22, lastSeenMs: base + 2000 },
        AltExile: { name: "AltExile", tickedStepIds: ["skill-2"], level: 92, lastSeenMs: base + 10 * MINUTE + 2000 },
      },
    }, null, 2));
    expectEqual("id3-id5 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id3 MainExile gets no alt passives", snap.allocatedPassiveGraphIds, []);
    expectEqual("id3 MainExile gets no alt maps", snap.run.mapsCompleted, 0);
    expectEqual("id3 MainExile visitedAreas excludes alt maps", snap.run.visitedAreas, ["G2_4_1"]);
    expectEqual("id3 alt /deaths reply ignored for MainExile", snap.run.deaths, null);
    const lvl22 = snap.run.levelTimes.find((entry) => entry.level === 22 && entry.done);
    expectTrue("id5 MainExile level 22 time excludes 10 min on alt", lvl22 && lvl22.secs < 120);
  });

  await check("cli [identity 4]: weapon-set bonus earned on another character does not leak into main", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id4-weapon-set"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "G1_4", 4);
      log.at(base + 2000, ": MainExile (Ranger) is now level 5");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "G1_11", 10);
      log.at(base + 10 * MINUTE + 2000, ": AltExile (Witch) is now level 10");
      log.at(base + 10 * MINUTE + 3000, ": You have received 2 Weapon Set Passive Skill Points.");
      log.raw(base + 20 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 20 * MINUTE + 1000, "G1_4", 4);
      log.at(base + 20 * MINUTE + 2000, ": MainExile (Ranger) is now level 6");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      pickedCharacters: ["MainExile"],
      characters: {
        MainExile: { name: "MainExile", level: 5, lastSeenMs: base + 2000 },
        AltExile: { name: "AltExile", tickedStepIds: ["skill-2"], level: 10, lastSeenMs: base + 10 * MINUTE + 2000 },
      },
    }, null, 2));
    expectEqual("id4 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    const g111 = snap.run.campaignBonuses.find((b) => b.stopId === "G1_11");
    expectEqual("id4 G1_11 bonus not earned for MainExile", g111?.autoDetected, false);
  });

  await check("cli [identity 6]: picked and inherited sessions keep Atlas points and store characterPicks", async () => {
    const base = Date.now() - 12 * MINUTE;
    const fx = writeFixture(path.join(root, "id6-atlas-pick"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 90");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapBackwash", 76);
      log.at(base + 10 * MINUTE + 2000, ": You have received 2 Atlas Skill Points.");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      characters: { MainExile: { name: "MainExile", level: 90, lastSeenMs: base + 2000 } },
    }, null, 2));
    expectEqual("id6 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const inheritedSnap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id6 inherited session keeps Atlas points", inheritedSnap.run.autoAtlasCounts.Generic, 2);

    const ipc = ipcClient(cli, fx.out);
    try {
      const picked = await ipc.call("select_character", { name: "MainExile" });
      expectEqual("id6 picked session confirmed", picked.run.characterConfidence, "confirmed");
      expectEqual("id6 picked session keeps Atlas points", picked.run.autoAtlasCounts.Generic, 2);
      expectTrue("id6 characterPicks stores journal time and name", picked.progress.characterPicks?.some((p) => p.name === "MainExile" && p.tsMs > 0));
    } finally {
      ipc.close();
    }
  });

  await check("cli [identity 7]: recreated character reusing a known name starts fresh", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id7-recreated"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 90");
      log.at(base + 3000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      log.at(base + 4000, ": MainExile has been slain.");
      log.at(base + 5000, ": You have received 2 Atlas Skill Points.");
      areaLines(log, base + 6000, "MapBackwash", 76);
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "G1_1", 1);
      log.at(base + 10 * MINUTE + 2000, ": MainExile (Warrior) is now level 2");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      characters: { MainExile: { name: "MainExile", level: 90, lastSeenMs: base + 2000 } },
    }, null, 2));
    expectEqual("id7 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id7 recreated level", snap.run.level, 2);
    expectEqual("id7 recreated class", snap.run.characterClass, "Warrior");
    expectEqual("id7 old passives cleared", snap.allocatedPassiveGraphIds, []);
    expectEqual("id7 old deaths cleared", snap.run.deathLog.length, 0);
    expectEqual("id7 old maps cleared", snap.run.mapsCompleted, 0);
    expectEqual("id7 old visited cleared", snap.run.visitedAreas, ["G1_1"]);
  });

  await check("cli [identity 8]: offline /whois does not confirm session", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id8-offline-whois"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "G2_4_1", 22);
      log.at(base + 10 * MINUTE + 2000, ": MainExile is a level 80 Ranger in the Standard league who is not currently online.");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      characters: { MainExile: { name: "MainExile", level: 80, lastSeenMs: base + 2000 } },
    }, null, 2));
    expectEqual("id8 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id8 offline whois does not confirm the previous name", [snap.activeCharacter, snap.run.characterConfidence], ["MainExile", "assumed"]);
  });

  await check("cli [identity 9 & privacy-uploads 3]: G1_1 fallback and Wait for detection clear characterName and stay waiting", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "id9-none-clears-name"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "G1_1", 1);
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      characters: { MainExile: { name: "MainExile", level: 80, lastSeenMs: base + 2000 } },
    }, null, 2));
    expectEqual("id9 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const g11Snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id9 G1_1 fallback confidence none", g11Snap.run.characterConfidence, "none");
    expectEqual("id9 G1_1 fallback clears characterName", g11Snap.run.characterName, null);

    const waitFx = writeFixture(path.join(root, "id9-wait-stays"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": MainExile (Ranger) is now level 81");
      return log.text();
    });
    expectEqual("id9 wait scan 1", (await runCli(cli, ["scan", "--game", waitFx.game, "--docs", waitFx.docs, "--pob", waitFx.pob, "--out", waitFx.out])).code, 0);
    const waitIpc = ipcClient(cli, waitFx.out);
    try {
      await waitIpc.call("clear_active_character");
    } finally {
      waitIpc.close();
    }
    const nonId = logWriter();
    areaLines(nonId, base + 5000, "MapBackwash", 76);
    nonId.at(base + 6000, "Successfully allocated passive skill id: attributes2, name: Attribute");
    fs.appendFileSync(waitFx.clientTxt, nonId.text());
    expectEqual("id9 wait scan 2", (await runCli(cli, ["scan", "--game", waitFx.game, "--docs", waitFx.docs, "--pob", waitFx.pob, "--out", waitFx.out])).code, 0);
    const waitSnap = JSON.parse((await runCli(cli, ["status", "--out", waitFx.out])).out);
    expectEqual("id9 wait does not re-pick old char on non-id lines", waitSnap.run.characterConfidence, "none");
    expectEqual("id9 wait clears characterName", waitSnap.run.characterName, null);
    expectEqual("id9 wait stays waitingForCharacter", waitSnap.progress.waitingForCharacter, true);
  });

  await check("cli [identity 10]: passive 24h cutoff aligns journal and snapshot clocks across time zones", async () => {
    const snapTs = Date.now() - 2 * HOUR;
    const logEndMs = snapTs - 20 * HOUR + 3000;
    const fx = writeFixture(path.join(root, "id10-clock"), () => {
      const log = logWriter();
      log.raw(snapTs - 20 * HOUR, "***** LOG FILE OPENING *****");
      areaLines(log, snapTs - 20 * HOUR + 1000, "MapRustbowl", 75);
      log.at(snapTs - 20 * HOUR + 2000, ": ClockHero (Ranger) is now level 80");
      log.at(logEndMs, "Successfully unallocated passive skill id: attributes1, name: Attribute");
      return log.text();
    });
    fs.utimesSync(fx.clientTxt, new Date(logEndMs), new Date(logEndMs));
    expectEqual("id10 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "ClockHero",
      characters: { ClockHero: { name: "ClockHero", level: 80, lastSeenMs: snapTs - 20 * HOUR } },
      linkedCharacters: {
        ClockHero: {
          url: "",
          league: "Standard",
          account: "",
          characterName: "ClockHero",
          className: "Ranger",
          ascendancy: "",
          level: 80,
          fetchedTsMs: snapTs,
          passiveGraphIds: [3251, 3041],
          equippedItems: [],
          equippedSkills: [],
        },
      },
    }, null, 2));
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id10 refund at T-20h wins over snapshot", snap.allocatedPassiveGraphIds, [3041]);
    expectEqual("id10 passiveChanges removed includes 3251", snap.passiveChanges.removed, [3251]);
  });

  await check("cli [identity 11]: mid-session log ignores stale selectedCharacterSessionMs", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "id11-stale-pick"), () => {
      const log = logWriter();
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, "Successfully allocated passive skill id: attributes1, name: Attribute");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      pickedCharacters: ["MainExile"],
      selectedCharacterSessionMs: 1700000000000,
      characters: { MainExile: { name: "MainExile", level: 80, lastSeenMs: base - 10_000 } },
    }, null, 2));
    expectEqual("id11 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("id11 stale pick on mid-session log stays assumed", snap.run.characterConfidence, "assumed");
  });

  await check("cli [privacy-uploads 0]: unknown party member leveling once stays assumed and writes no profile", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "pu0-unknown-single-area"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": SoloLead (Ranger) is now level 80");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": SoloLead (Ranger) is now level 81");
      return log.text();
    });
    expectEqual("pu0 scan 1", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const joiner = logWriter();
    joiner.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
    areaLines(joiner, base + 10 * MINUTE + 1000, "MapRustbowl", 75);
    joiner.at(base + 10 * MINUTE + 2000, ": LateJoiner (Monk) is now level 79");
    fs.appendFileSync(fx.clientTxt, joiner.text());
    expectEqual("pu0 scan 2", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("pu0 does not pin LateJoiner", snap.progress.pinnedCharacter, "SoloLead");
    expectEqual("pu0 does not write LateJoiner profile", "LateJoiner" in snap.progress.characters, false);
    expectEqual("pu0 stays assumed", snap.run.characterConfidence, "assumed");
  });

  await check("cli [privacy-uploads 1, 2, 6]: known names masked, stash line kept, codes/tokens/chat dropped, stale report sanitized", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "pu126-vetting"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": Buddy has joined the area.");
      log.at(base + 3000, ": Buddy is now the party leader.");
      log.at(base + 4000, ": You have joined Buddy's party.");
      log.at(base + 5000, ": Your stash has been updated.");
      log.at(base + 6000, ": Atlas Passive Skill Tree has been reset.");
      log.at(base + 7000, ": The instance has been closed.");
      log.at(base + 8000, ": Enter code ABCDEF to continue.");
      log.at(base + 9000, ": Session token expired.");
      log.at(base + 10_000, ": #ChanUser: hello there");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "vetting-report.json"), JSON.stringify({
      unmatchedSystemLines: [{ tsMs: base, ts: "00:00:01", text: "Your security code is 123456." }],
    }));
    expectEqual("pu126 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const clean = readJson(path.join(fx.out, "vetting-report.json"));
    expectEqual("pu2 report rewritten on open", clean.redacted, true);
    expectEqual("pu2 verification code removed", JSON.stringify(clean).includes("123456"), false);
    const reportPath = (await runCli(cli, ["export-vetting", "--out", fx.out])).out.trim();
    const report = readJson(reportPath);
    const texts = report.unmatchedSystemLines.map((line) => line.text);
    expectTrue("pu1 Buddy masked in party leader line", texts.includes("<name> is now the party leader."));
    expectTrue("pu1 Buddy masked in possessive line", texts.includes("You have joined <name>'s party."));
    expectTrue("pu1 Buddy absent from report", !JSON.stringify(report).includes("Buddy"));
    expectTrue("pu1 alphabetic code dropped", !texts.some((t) => t.includes("ABCDEF")));
    expectTrue("pu1 token line dropped", !texts.some((t) => t.toLowerCase().includes("token")));
    expectTrue("pu1 chat-shaped line dropped", !texts.some((t) => t.includes("ChanUser")));
    expectTrue("pu6 stash line survives", texts.includes("Your stash has been updated."));
    expectTrue("pu6 atlas reset line survives", texts.includes("Atlas Passive Skill Tree has been reset."));
    expectTrue("pu6 instance closed line survives", texts.includes("The instance has been closed."));
  });

  await check("cli hidden names: case-insensitive hide preserves saved data and restores it", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "hidden-case"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": MainExile (Ranger) is now level 80");
      log.at(base + 3000, ": HiddenHero has joined the area.");
      return log.text();
    });
    fs.mkdirSync(fx.out, { recursive: true });
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      hiddenCharacters: ["hiddenhero"],
      characters: {
        MainExile: { name: "MainExile", level: 80, lastSeenMs: base + 2000 },
        HiddenHero: { name: "HiddenHero", level: 55, lastSeenMs: base + 3000 },
      },
      claimedBonuses: { HiddenHero: { G1_2: true } },
      manualPassiveNodes: { HiddenHero: { 3251: true } },
    }, null, 2));
    expectEqual("hidden scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("hidden excluded from character list case-insensitively", snap.characters.some((c) => c.name === "HiddenHero"), false);
    const saved = readJson(path.join(fx.out, "progress.json"));
    expectEqual("hidden profile not deleted", "HiddenHero" in saved.characters, true);
    expectEqual("hidden claimedBonuses not deleted", saved.claimedBonuses.HiddenHero.G1_2, true);
    expectEqual("hidden manualPassiveNodes not deleted", saved.manualPassiveNodes.HiddenHero["3251"], true);
  });

  await check("cli C-R2-1 & C-R2-2: passiveChanges excludes Atlas/Brequel nodes, refunded guide step unticks, Atlas counted per league", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "cr2-atlas-passives"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": AtlasMain (Ranger) is now level 85");
      log.at(base + 2100, ": AtlasMain is a level 85 Ranger in the Standard league and is currently playing in Rustbowl.");
      log.at(base + 3000, "Successfully allocated passive skill id: melee11, name: Melee Damage");
      log.at(base + 4000, "Successfully allocated passive skill id: warcries3, name: Warcry Speed");
      log.at(base + 5000, "Successfully allocated passive skill id: AtlasDeliriumNotable1, name: The mirrors... the mirrors!");
      log.at(base + 6000, "Successfully allocated passive skill id: AtlasDeliriumNotable12, name: Notable");
      log.at(base + 7000, "Successfully unallocated passive skill id: AtlasDeliriumNotable12, name: Notable");
      log.at(base + 8000, "Successfully allocated passive skill id: RedShrinesNotable, name: Gathered Masses");
      log.at(base + 9000, "Successfully allocated passive skill id: YellowBiomeMultichoice4, name: Mountain Mastery");
      log.at(base + 10_000, "Successfully allocated passive skill id: BrequelTreeCurrency11, name: Additional Item Chance");
      log.at(base + 11_000, "Successfully unallocated passive skill id: armour6, name: Armour");
      log.raw(base + 10 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 10 * MINUTE + 1000, "MapBackwash", 76);
      log.at(base + 10 * MINUTE + 2000, ": AtlasAlt (Witch) is now level 80");
      log.at(base + 10 * MINUTE + 2100, ": AtlasAlt is a level 80 Witch in the Standard league and is currently playing in Backwash.");
      log.at(base + 10 * MINUTE + 3000, "Successfully allocated passive skill id: AtlasBreachNotable15, name: Breach Notable");
      log.raw(base + 20 * MINUTE, "***** LOG FILE OPENING *****");
      areaLines(log, base + 20 * MINUTE + 1000, "MapRustbowl", 75);
      log.at(base + 20 * MINUTE + 2000, ": AtlasMain (Ranger) is now level 86");
      return log.text();
    });
    expectEqual("cr2 scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "AtlasMain",
      characters: {
        AtlasMain: { name: "AtlasMain", level: 85, lastSeenMs: base + 2000 },
        AtlasAlt: { name: "AtlasAlt", level: 80, lastSeenMs: base + 10 * MINUTE + 2000, tickedStepIds: ["skill-1"] },
      },
      linkedCharacters: {
        AtlasMain: {
          url: "",
          league: "Standard",
          account: "",
          characterName: "AtlasMain",
          className: "Ranger",
          ascendancy: "",
          level: 85,
          fetchedTsMs: base + 1000,
          passiveGraphIds: [3251, 3041],
          equippedItems: [],
          equippedSkills: [],
        },
      },
    }, null, 2));
    const snap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("cr2-1 passiveChanges.added holds character-tree nodes only", snap.passiveChanges.added, [8800, 28564]);
    expectEqual("cr2-2 Delirium counts held notable (1, unallocated ignored)", snap.run.autoAtlasCounts.Delirium, 1);
    expectEqual("cr2-2 Generic counts RedShrinesNotable (not keystone)", snap.run.autoAtlasCounts.Generic, 1);
    expectEqual("cr2-2 Breach shared from AtlasAlt in same league", snap.run.autoAtlasCounts.Breach, 1);

    const progWithOverride = readJson(path.join(fx.out, "progress.json"));
    progWithOverride.atlasOverrides = { Delirium: 5 };
    fs.writeFileSync(path.join(fx.out, "progress.json"), JSON.stringify(progWithOverride, null, 2));
    const overrideSnap = JSON.parse((await runCli(cli, ["status", "--out", fx.out])).out);
    expectEqual("cr2-2 manual atlasOverrides still wins", overrideSnap.progress.atlasCounts.Delirium, 5);
  });

  await check("cli passives: refunded guide step is unticked", async () => {
    const base = Date.now() - 2 * HOUR;
    const fx = writeFixture(path.join(root, "refund-untick"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": StepHero (Ranger) is now level 85");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": StepHero (Ranger) is now level 85");
      log.at(base + 3000, "Successfully unallocated passive skill id: stun_threshold11, name: Titan's Determination");
      return log.text();
    });
    expectEqual("refund-untick scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const ipc = ipcClient(cli, fx.out);
    try {
      const initial = await ipc.call("app_state");
      const demoId = initial.builds.find((b) => b.name === "Alpha Demo")?.id;
      expectTrue("refund-untick found Demo build", demoId != null);
      const selected = await ipc.call("select_build", { buildId: demoId });
      const passiveStep = selected.activeBuild.steps.find((s) => s.kind === "passive" && s.passiveId === "stun_threshold11");
      expectTrue("refund-untick passive step exists", passiveStep != null);
      const progPath = path.join(fx.out, "progress.json");
      const prog = readJson(progPath);
      prog.linkedCharacters.StepHero = {
        url: "",
        league: "Standard",
        account: "",
        characterName: "StepHero",
        className: "Ranger",
        ascendancy: "",
        level: 85,
        fetchedTsMs: base + 2800,
        passiveGraphIds: [passiveStep.passiveGraphId],
        equippedItems: [],
        equippedSkills: [],
      };
      fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));
      const after = await ipc.call("app_state");
      const afterStep = after.activeBuild.steps.find((s) => s.id === passiveStep.id);
      expectEqual("refund-untick refunded guide step is not auto-ticked", afterStep.autoTicked, false);
    } finally {
      ipc.close();
    }
  });

  await check("cli deaths: tag_death rejects unknown death and same-second deaths have distinct occurrences", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "deaths-same-sec"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": TwinDeath (Ranger) is now level 80");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": TwinDeath (Ranger) is now level 81");
      log.at(base + 10_000, ": TwinDeath has been slain.");
      log.at(base + 10_000, ": TwinDeath has been slain.");
      return log.text();
    });
    expectEqual("deaths scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    const ipc = ipcClient(cli, fx.out);
    try {
      const initial = await ipc.call("app_state");
      expectEqual("same-second deaths produce 2 entries", initial.run.deathLog.length, 2);
      expectEqual("same-second occurrences", initial.run.deathLog.map((d) => d.occurrence), [1, 0]);
      let rejected = false;
      try {
        await ipc.call("tag_death", { tsMs: base + 99_000, cause: "fire" });
      } catch {
        rejected = true;
      }
      expectEqual("tag_death rejects non-existent death", rejected, true);

      const tsMs = initial.run.deathLog[0].tsMs;
      const causesPath = path.join(fx.out, "death-causes.json");
      fs.writeFileSync(causesPath, JSON.stringify({
        TwinDeath: { [String(tsMs)]: "fire", [`${tsMs}#1`]: "cold" },
      }));
      const tagged = await ipc.call("app_state");
      expectEqual("same-second deaths keep separate tags", tagged.run.deathLog.map((d) => d.cause), ["cold", "fire"]);
      expectEqual("same-second deathCauses tallied separately", tagged.run.deathCauses, { cold: 1, fire: 1 });
    } finally {
      ipc.close();
    }
  });

  await check("cli PoB2 offer: exact match rejects prefix and modified file fails acceptance", async () => {
    const base = Date.now() - HOUR;
    const fx = writeFixture(path.join(root, "offer-exact"), () => {
      const log = logWriter();
      log.raw(base, "***** LOG FILE OPENING *****");
      areaLines(log, base + 1000, "MapRustbowl", 75);
      log.at(base + 2000, ": Alice (Ranger) is now level 85");
      areaLines(log, base + 2500, "MapBackwash", 76);
      log.at(base + 2700, ": Alice (Ranger) is now level 85");
      return log.text();
    });
    expectEqual("offer-exact scan", (await runCli(cli, ["scan", "--game", fx.game, "--docs", fx.docs, "--pob", fx.pob, "--out", fx.out])).code, 0);
    fs.writeFileSync(
      path.join(fx.pob, "Alice_Alt.xml"),
      makeSnapshotXml({ level: 90, className: "Ranger", ascName: "Deadeye", nodeIds: [3251] }),
    );
    const ipc = ipcClient(cli, fx.out);
    try {
      const noPrefix = await ipc.call("app_state");
      expectEqual("Alice_Alt.xml is not offered for Alice", noPrefix.run.snapshotOffer, null);

      const exactPath = path.join(fx.pob, "Alice.xml");
      fs.writeFileSync(
        exactPath,
        makeSnapshotXml({ level: 86, className: "Ranger", ascName: "Deadeye", nodeIds: [3251, 3041] }),
      );
      const offered = await ipc.call("app_state");
      expectTrue("Alice.xml offered with size", offered.run.snapshotOffer?.size > 0);

      fs.writeFileSync(
        exactPath,
        makeSnapshotXml({ level: 99, className: "Ranger", ascName: "Deadeye", nodeIds: [3251, 3041, 4140] }),
      );
      let rejected = false;
      try {
        await ipc.call("accept_snapshot_offer");
      } catch {
        rejected = true;
      }
      expectEqual("accept_snapshot_offer rejects changed file", rejected, true);
    } finally {
      ipc.close();
    }
  });
}
