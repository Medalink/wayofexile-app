import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { MINUTE, stamp, cleanEnv, writeFixture } from "./fixture.mjs";

const HOUR = 60 * MINUTE;
const CHARACTER_SELECT = "CharacterSelect";
const FIRST_AREA = "G1_1";

const CHAR_PASSIVES = [
  ["attributes1", 3251],
  ["attributes2", 3041],
  ["attributes3", 4140],
  ["armour6", 38646],
  ["melee11", 8800],
  ["warcries3", 28564],
];

const ACT1_AREAS = [
  ["G1_town", "Clearfell Encampment", 1, true],
  ["G1_2", "Clearfell", 2, false],
  ["G1_3", "Mud Burrow", 3, false],
];

const LATE_AREAS = [
  ["G2_4_1", "Keth", 22, false],
  ["G2_5_1", "Mastodon Badlands", 23, false],
  ["G3_2_1", "Infested Barrens", 35, false],
];

const MAP_AREAS = [
  ["MapRustbowl", "Rustbowl", 75, true],
  ["MapBackwash", "Backwash", 76, true],
  ["MapSteamingSprings", "Steaming Springs", 77, true],
];

const AREA_NAME_BY_ID = new Map([
  ["G1_1", "The Riverbank"],
  ["HideoutFelled", "Felled Hideout"],
  ...ACT1_AREAS.map(([id, name]) => [id, name]),
  ...LATE_AREAS.map(([id, name]) => [id, name]),
  ...MAP_AREAS.map(([id, name]) => [id, name]),
]);

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randInt(rng, lo, hi) {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

export function formatLine(tsMs, seq, kind, payload) {
  const head = `${stamp(tsMs)} ${241000000 + seq * 137} ${(0x3ef232e9 + seq * 137).toString(16)} [INFO Client 4242] `;
  switch (kind) {
    case "session_start":
      return `${stamp(tsMs)} ***** LOG FILE OPENING *****\n`;
    case "closing":
      return `${head}Closing game gracefully\n`;
    case "patch":
      return `${head}User agent: PoE poe2_production/tags/${payload.version}\n`;
    case "filter":
      return `${head}[Item Filter] Finished reloading filter ${payload.id}. Result: true\n`;
    case "build":
      return `${head}[BuildPlanner] Successfully loaded build '${payload.name}'\n`;
    case "focus":
      return `${head}[WINDOW] ${payload.focused ? "Gained" : "Lost"} focus\n`;
    case "area":
      return `${head}Generating level ${payload.level} area "${payload.areaId}" with seed ${payload.seed ?? 1001}\n`;
    case "scene":
      return `${head}[SCENE] Set Source [${payload.name}]\n`;
    case "level_up":
      return `${head}: ${payload.name} (${payload.className}) is now level ${payload.level}\n`;
    case "death":
      return `${head}: ${payload.name} has been slain.\n`;
    case "whois": {
      if (payload.offline) {
        return `${head}: ${payload.name} is a level ${payload.level} ${payload.className} in the ${payload.league} league who is not currently online.\n`;
      }
      const areaName = AREA_NAME_BY_ID.get(payload.areaId) ?? payload.areaId;
      return `${head}: ${payload.name} is a level ${payload.level} ${payload.className} in the ${payload.league} league and is currently playing in ${areaName}.\n`;
    }
    case "presence":
      return `${head}: ${payload.name} has ${payload.joined ? "joined" : "left"} the area.\n`;
    case "passive_alloc":
      return `${head}Successfully allocated passive skill id: ${payload.id}, name: ${payload.name}\n`;
    case "passive_unalloc":
      return `${head}Successfully unallocated passive skill id: ${payload.id}, name: ${payload.name}\n`;
    case "atlas_points":
      return `${head}: You have received ${payload.count} ${payload.tree ? payload.tree + " " : ""}Atlas Skill Points.\n`;
    case "reward":
      return `${head}: ${payload.name ? `${payload.name} has received` : "You have received"} ${payload.bonus}.\n`;
    case "chat":
      return `${head}${payload.channel}${payload.sender}: ${payload.text}\n`;
    case "unmatched":
      return `${head}: ${payload.text}\n`;
    default:
      throw new Error(`unknown event kind ${kind}`);
  }
}

export class IpcClient {
  constructor(cli, outDir) {
    this.child = spawn(cli, ["ipc", "--out", outDir], {
      env: cleanEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.nextId = 1;
    this.buffer = "";
    this.pending = new Map();
    this.closed = false;
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.ok) resolve(msg.value);
          else reject(new Error(msg.error || "ipc error"));
        }
      }
    });
    this.child.on("exit", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("ipc exited"));
      this.pending.clear();
    });
  }

  call(cmd, args = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  }

  async close() {
    if (this.closed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { this.child.kill(); } catch {}
        resolve();
      }, 2000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { this.child.stdin.end(); } catch {}
    });
  }
}

export function makeWorkspaceDirs(root) {
  const dirs = {
    game: path.join(root, "game"),
    docs: path.join(root, "docs"),
    pob: path.join(root, "pob"),
    out: path.join(root, "out"),
    clientTxt: path.join(root, "game", "logs", "Client.txt"),
  };
  fs.mkdirSync(path.join(dirs.game, "logs"), { recursive: true });
  fs.mkdirSync(dirs.docs, { recursive: true });
  fs.mkdirSync(dirs.pob, { recursive: true });
  fs.mkdirSync(dirs.out, { recursive: true });
  fs.writeFileSync(path.join(dirs.out, "settings.json"), JSON.stringify({
    gameDir: dirs.game,
    docsDir: dirs.docs,
    pobDir: dirs.pob,
    watch: false,
    autoSelectBuild: false,
    clipboardGrade: false,
  }));
  fs.writeFileSync(dirs.clientTxt, "");
  return dirs;
}

const stories = [
  "weekMainAlt", "weekThree", "weekHardcore", "weekParty", "weekInstall", "weekAbandon", "weekEarlyMaps", "weekEarlyParty", "weekOneOff", "weekReturn",
  "silentSwitch", "otherWhois", "quietMaps", "closedPick", "latePick", "twoNamed",
  "newLeague", "riverParty", "replace", "cut", "gap", "released", "alias",
  "hiddenPick", "staleParty", "parallelAtlas", "points", "solo", "duo", "gate",
  "joined", "first", "removed", "anonymousParty", "quietDuo", "refund", "sameSecond", "tornVetting", "writeRetry",
  "partyMap", "partyStored", "partyHidden", "partyPin", "partyFirst", "doublePick",
  "bonusReturn", "trialRoute", "earlyMaps", "helpActOne", "abandonStart", "deathBeforeProof", "townShopping", "splitStart", "sideQuest",
  "confirmMap", "changeMap", "quietSelect", "recentTown", "missingStart", "restartMap", "restore",
];

function play(seed, group) {
  const rng = mulberry32(seed);
  const seconds = () => randInt(rng, 24, 590);
  const hero = (name, level, league = "Standard") => ({
    name, level, league, deaths: 0, areas: new Set(), maps: [], times: [], skills: new Set(), elapsed: 0,
  });
  const a = hero("Valen", 90);
  const b = hero("Kira", ["latePick", "alias", "parallelAtlas", "quietDuo"].includes(group) ? 85 : 35);
  const n = hero("Sprout", 1, "Dawn");
  const guest = hero("Moss", 1);
  const roster = [a, b];
  a.level = randInt(rng, 78, 96);
  b.level = b.level < 60 ? randInt(rng, 30, 43) : randInt(rng, 78, 93);
  const profile = ({ name, level }) => ({ name, level, tickedStepIds: ["skill-" + name] });
  const progress = { pinnedCharacter: a.name, characters: { Valen: profile(a), Kira: profile(b) }, tickedStepIds: profile(a).tickedStepIds };
  if (["solo", "quietMaps", "anonymousParty", "helpActOne", "earlyMaps", "bonusReturn", "sideQuest"].includes(group)) {
    delete progress.characters.Kira;
    roster.pop();
  }
  if (["first", "missingStart", "partyFirst", "partyPin", "deathBeforeProof"].includes(group)) {
    progress.characters = {};
    progress.pinnedCharacter = null;
    progress.tickedStepIds = [];
    roster.length = 0;
  }
  let time = Date.UTC(2024, 2, 1) + (seed % 1000000) * 1000;
  let player, map, areaId;
  const log = [];
  const trees = new Map();
  function tree(who) {
    if (!trees.has(who.league)) trees.set(who.league, new Set());
    return trees.get(who.league);
  }
  function truth(who) {
    return {
      name: who.name, level: who.seenLevel ?? null, deaths: who.deaths, secs: who.elapsed,
      levels: who.times.map(t => [t.level, t.secs, t.deaths]),
      maps: who.maps.map(m => [m.area, m.secs, m.deaths]), areas: [...who.areas].sort(),
      passives: [...who.skills].sort(), atlas: tree(who).size,
    };
  }
  const named = new Set();
  function line(kind, data = {}, dt = seconds()) {
    time += dt * 1000;
    player.elapsed += dt;
    if (player.times.length) player.times.at(-1).secs += dt;
    if (map) map.secs += dt;
    if (kind === "area") {
      areaId = data.areaId;
      map = null;
      if (areaId.startsWith("Map")) {
        map = { area: areaId, secs: 0, deaths: 0 };
        player.maps.push(map);
      }
      if (!["CharacterSelect", "HideoutFelled", "G1_town"].includes(areaId)) player.areas.add(areaId);
    }
    if (kind === "level_up" && data.name === player.name) {
      player.seenLevel = player.level = data.level;
      if (data.level === 2) player.times.push({ level: 1, secs: player.elapsed, deaths: 0 });
      player.times.push({ level: data.level, secs: 0, deaths: 0 });
    }
    if (kind === "whois" && data.name === player.name) player.seenLevel = data.level;
    if (kind === "death" && data.name === player.name) {
      player.deaths++;
      if (map) map.deaths++;
      if (player.times.length) player.times.at(-1).deaths++;
    }
    const text = formatLine(time, log.length + 1, kind, data);
    if ((kind === "death" || kind === "level_up") && data.name === player.name &&
        progress.characters[player.name] && !progress.hiddenCharacters?.includes(player.name)) named.add(player.name);
    log.push({ time, text, truth: truth(player), named: named.size === 1 && named.has(player.name) });
  }
  const area = (id, dt) => line("area", { areaId: id, level: id.startsWith("Map") ? 76 : id.startsWith("G1") ? 2 : 35, seed: randInt(rng, 1, 1e7) }, dt);
  const nextMap = () => area(pick(rng, MAP_AREAS)[0]);
  function start(who, place, select = false) {
    if (log.length) log.at(-1).end = true;
    named.clear();
    player = who;
    map = null;
    time += randInt(rng, 2100, 8800) * 1000;
    if (select) area("CharacterSelect", 0);
    else line("session_start", {}, 0);
    area(place, randInt(rng, 3, 30));
  }
  const level = (who = player) => line("level_up", { name: who.name, level: who.level + 1, className: "Witch" });
  const die = (who = player, dt) => line("death", { name: who.name }, dt);
  const whois = (who) => line("whois", { name: who.name, level: who.level, className: "Witch", league: who.league, areaId });
  const passive = (index, refund = false) => {
    const id = CHAR_PASSIVES[index][0];
    player.skills[refund ? "delete" : "add"](id);
    line(refund ? "passive_unalloc" : "passive_alloc", { id, name: "Attribute" });
  };
  function atlas(count, refund = false) {
    for (let i = 1; i <= count; i++) {
      tree(player)[refund ? "delete" : "add"](i);
      line(refund ? "passive_unalloc" : "passive_alloc", { id: "AtlasDeliriumNotable" + (i === 7 ? "7_" : i), name: "Notable" }, 2);
    }
  }
  function choose(who, delay = 0.5) {
    const offset = new Date(time).getTimezoneOffset() * MINUTE;
    log.at(-1).pick = { tsMs: time + delay * 1000 - offset, name: who.name };
    log.at(-1).view = truth(who);
  }
  if (group.startsWith("week")) {
    roster.length = 0;
    const unlisted = group === "weekEarlyParty" || group === "weekOneOff";
    const early = group === "weekEarlyMaps" || unlisted;
    const three = group === "weekThree";
    const hardcore = group === "weekHardcore";
    const returning = group === "weekReturn";
    const fresh = group === "weekInstall" || returning;
    const other = hero("Alder", 38);
    if (early) {
      a.level = progress.characters.Valen.level = unlisted ? randInt(rng, 44, 58) : randInt(rng, 49, 59);
      guest.level = 65;
      delete progress.characters.Kira;
    } else if (three) {
      a.level = progress.characters.Valen.level = 10;
      b.level = progress.characters.Kira.level = 24;
      progress.characters.Alder = profile(other);
    } else if (fresh) {
      progress.characters = {};
      progress.pinnedCharacter = null;
      progress.tickedStepIds = [];
    } else if (hardcore || group === "weekAbandon") {
      delete progress.characters.Kira;
    }
    let current = a;
    const length = randInt(rng, 10, 30);
    for (let i = 0; i < length; i++) {
      const stage = i % 4;
      const place = (id, level) => line("area", { areaId: id, level, seed: randInt(rng, 1, 1e7) });
      const next = who => {
        if (log.length) log.at(-1).end = true;
        if (!roster.includes(who)) roster.push(who);
        player = who;
        map = null;
        named.clear();
        time += randInt(rng, 2, 8) * HOUR;
        line("session_start", {}, 0);
        line("patch", { version: "0.5.5h" }, 1);
        line("focus", { focused: true }, 1);
        line("filter", { id: "Amber" }, 2);
        area(CHARACTER_SELECT, 18);
      };
      let expected;
      if (returning) {
        const alt = stage === 1;
        next(alt ? b : a);
        if (alt) {
          place("G3_town", 44);
          place("G3_2_1", 35);
          level();
          place("G3_3", 36);
          if (i === 1) choose(b);
          place("G3_5", 37);
          if (i === 1) level();
        } else {
          place("HideoutFelled", 65);
          place("MapRustbowl", 75);
          if (!i || i === 2) level();
          else if (!stage) die();
          place("MapBackwash", 76);
          if (!i) level();
          place("HideoutFelled", 65);
        }
        expected = player.name;
      } else if (early) {
        next(a);
        if (i === 0) {
          place("G4_1_1", 52);
          level();
        } else {
          place("HideoutFelled", 65);
          place("MapLowA", 65);
          if (unlisted) {
            const member = group === "weekOneOff" ? hero("Guest" + i, 65) : guest;
            if (stage !== 0) die(member);
            if (stage === 1) {
              level(member);
              member.level++;
            }
            if (stage === 3) die();
          } else if (stage === 1) {
            if (i > 1) level();
            die();
          }
          if (stage === 2) place("MapBackwash", 65);
          place("HideoutFelled", 65);
        }
        expected = a.name;
      } else if (three) {
        const [who, id, lvl] = [[a, "G1_12", 11], [other, "G3_5", 36], [b, "G2_4_1", 22], [other, "G3_town", 44]][stage];
        next(who);
        place(id, lvl);
        if (!stage) die();
        expected = who.name;
      } else if (hardcore) {
        if (stage === 1) current = hero("Sapling" + i, 1);
        next(current);
        place(stage === 1 || stage === 2 ? FIRST_AREA : i === 0 ? "MapRustbowl" : "G1_3", i === 0 ? 75 : 1);
        if (stage === 2) {
          level();
          area("G1_2");
          level();
        } else if (!stage) die();
        expected = stage === 1 ? null : current.name;
      } else if (fresh && i < 4) {
        next(i === 2 ? n : a);
        if (i === 2) {
          area(FIRST_AREA);
          level();
          area("G1_2");
          level();
          expected = n.name;
        } else {
          nextMap();
          if (i === 1) {
            level();
            area(pick(rng, MAP_AREAS.filter(([id]) => id !== areaId))[0]);
            level();
          } else if (i === 3) level();
          expected = i ? a.name : null;
        }
      } else if (group === "weekAbandon") {
        next(stage === 1 ? hero("Sprout" + i, 1) : a);
        if (stage === 1) {
          area(FIRST_AREA);
          if (i % 8 === 1) {
            level();
            expected = player.name;
          } else expected = null;
        } else {
          place(["MapRustbowl", "", "HideoutFelled", "G_Endgame_Town"][stage], 65);
          if (!stage) die();
          expected = a.name;
        }
      } else {
        const who = group === "weekMainAlt" && stage === 1 ? b : a;
        next(who);
        if (who === b) place("G3_2_1", 35);
        else if (stage === 3) place("HideoutFelled", 65);
        else nextMap();
        if (group === "weekParty") {
          line("presence", { name: guest.name, joined: true });
          level(guest);
          die(guest);
          line("presence", { name: guest.name, joined: false });
        }
        if (stage < 2) die();
        expected = who.name;
      }
      passive(i % CHAR_PASSIVES.length);
      line("closing");
      log.at(-1).expectOwner = expected;
      if (returning && player === a) log.at(-1).provisional = a.name;
    }
  } else if (["bonusReturn", "sideQuest", "helpActOne", "trialRoute", "townShopping"].includes(group)) {
    start(a, "MapRustbowl");
    die();
    start(a, "HideoutFelled", true);
    if (group === "trialRoute") {
      line("area", { areaId: "G2_13", level: 22 });
      area("Sanctum_1_Foyer_1");
      area("Sanctum_1");
      line("area", { areaId: "G2_13", level: 22 });
    } else {
      area("G1_town");
      if (group === "townShopping") {
        line("build", { name: "Town gear" });
        area("HideoutFelled");
      } else if (group === "helpActOne") {
        area("G1_2");
        level(guest);
        guest.level++;
        area("G1_4");
        level(guest);
        die(guest);
        log.at(-1).party = true;
      } else {
        area(pick(rng, ["G1_3", "G1_12", "G1_2"]));
        if (group === "bonusReturn") line("reward", { name: a.name, bonus: "+30 to Spirit" });
        else line("filter", { id: "Route" });
      }
    }
    passive(1);
    if (group !== "trialRoute") log.at(-1).expectOwner = a.name;
    start(a, "HideoutFelled");
    passive(2);
    log.at(-1).expectOwner = a.name;
  } else if (group === "earlyMaps") {
    a.level = progress.characters.Valen.level = randInt(rng, 60, 64);
    start(a, "MapBackwash");
    passive(1);
    nextMap();
    log.at(-1).expectOwner = a.name;
  } else if (group === "splitStart" || group === "abandonStart") {
    b.level = progress.characters.Kira.level = randInt(rng, 4, 11);
    if (group === "abandonStart") {
      start(guest, FIRST_AREA);
      level();
      passive(0);
    }
    roster.push(n);
    start(n, FIRST_AREA, true);
    level();
    passive(1);
    start(n, "G1_town", true);
    area("G1_2");
    level();
    log.at(-1).named = true;
    passive(2);
    die();
  } else if (group === "deathBeforeProof") {
    roster.push(a);
    player = a;
    area("MapRustbowl", 0);
    passive(0);
    start(a, "MapBackwash");
    die();
    start(a, "MapRustbowl");
    level();
    area("MapBackwash");
    level();
    log.at(-1).provisional = a.name;
  } else if (group.startsWith("party")) {
    guest.level = 87;
    if (group === "partyStored" || group === "partyPin") progress.characters.Moss = { name: guest.name, level: 87 };
    if (group === "partyPin") progress.pinnedCharacter = guest.name;
    if (group === "partyHidden") progress.hiddenCharacters = [guest.name];
    start(a, "MapBackwash");
    die(guest);
    passive(1);
    level(guest);
    area("MapSteamingSprings");
    die(guest);
    nextMap();
    for (const step of log.slice(1)) {
      step.party = true;
      step.expectOwner = roster.length ? a.name : null;
    }
  } else if (["doublePick", "confirmMap", "changeMap", "quietSelect", "restartMap"].includes(group)) {
    start(a, "MapBackwash");
    die();
    passive(2);
    if (group === "quietSelect") {
      named.clear();
      area("CharacterSelect", randInt(rng, 1000, 1750));
      player = b;
      area("G3_2_1");
    } else if (group === "restartMap") {
      const previous = map;
      const seed = Number(log[1].text.match(/seed (\d+)/)[1]);
      time += seconds() * 1000;
      named.clear();
      line("session_start", {}, 0);
      map = null;
      area("HideoutFelled");
      line("area", { areaId: previous.area, level: 76, seed });
      player.maps.pop();
      map = previous;
    } else {
      if (group === "doublePick") {
        choose(b, 356);
        log.at(-1).firstPick = log.at(-1).pick;
      }
      choose(group === "changeMap" ? b : a, 360);
      time += 360000;
      a.elapsed += 360;
      map.secs += 360;
      if (group === "changeMap") {
        named.clear();
        player = b;
        map = { area: areaId, secs: 0, deaths: 0 };
        b.maps.push(map);
        b.areas.add(areaId);
      } else log.at(-1).view = truth(a);
      player.skills.add("attributes2");
      line("passive_alloc", { id: "attributes2", name: "Attribute" }, 480);
      log.at(-1).expectOwner = player.name;
    }
    die();
  } else if (group === "recentTown") {
    start(b, "G3_2_1");
    die();
    start(a, "MapBackwash");
    passive(1);
    start(a, pick(rng, ["HideoutFelled", "G1_town"]));
    passive(2);
    log.at(-1).expectOwner = a.name;
    die();
  } else if (group === "missingStart") {
    roster.push(a);
    player = a;
    area("MapBackwash", 0);
    passive(1);
    const amount = { sessions: 1, seconds: a.elapsed, maps: 1, deaths: 0, passives: 1 };
    start(a, "MapRustbowl");
    level();
    area("MapSteamingSprings");
    level();
    log.at(-1).unclearHistory = amount;
    log.at(-1).provisional = a.name;
  } else if (group === "restore") {
    progress.hiddenCharacters = [b.name];
    start(b, "G3_2_1");
    level();
    log.at(-1).restore = b.name;
  } else if (group === "first" || group === "riverParty") {
    roster.push(n);
    start(n, FIRST_AREA);
    if (group === "riverParty") level(guest);
    level();
    area("G1_2");
    level();
    if (group === "riverParty") line("presence", { name: guest.name, joined: false });
    passive(1);
  } else if (group === "otherWhois") {
    start(a, pick(rng, ["G1_town", "HideoutFelled", "MapRustbowl"]));
    whois(guest);
    passive(0);
    die();
  } else if (group === "released") {
    progress.pinnedCharacter = null;
    start(b, "G3_2_1");
    die();
    log.at(-1).ticks = profile(b).tickedStepIds;
  } else if (group === "staleParty") {
    progress.characters.Moss = { name: guest.name, level: 88 };
    start(a, "MapRustbowl");
    passive(1);
    die(guest);
    die();
  } else if (group === "gate" || group === "closedPick" || group === "hiddenPick") {
    if (group === "hiddenPick") progress.hiddenCharacters = [a.name];
    start(group === "gate" ? n : a, group === "gate" ? FIRST_AREA : "MapRustbowl");
    if (group !== "gate") level();
    line("closing");
    choose(b);
    start(b, "G3_2_1");
    passive(2);
  } else {
    start(a, "MapRustbowl");
    if (group === "quietMaps") whois(a);
    else level();
    passive(0);
    if (group === "solo" || group === "duo") {
      const extra = randInt(rng, 0, 4);
      for (let i = 0; i < extra; i++) {
        nextMap();
        if (rng() < 0.5) die();
      }
    }
    if (group === "gap") {
      time += 3 * 24 * HOUR;
      die(a, 0);
    } else if (group === "replace" || group === "cut" || group === "sameSecond") {
      const prev = log.at(-1);
      if (group === "replace") {
        start(a, "MapBackwash");
        level();
        nextMap();
      } else {
        time += group === "cut" ? 3 * 24 * HOUR : 0;
        map = null;
        named.clear();
        if (group === "cut") area("MapBackwash", 0);
        die(a, 0);
      }
      log[log.indexOf(prev) + 1].replace = true;
      passive(1);
    } else if (group === "tornVetting" || group === "writeRetry") {
      log.at(-1).fault = group;
      die();
    } else if (group === "twoNamed") {
      player = b;
      map = null;
      time += seconds() * 1000;
      line("level_up", { name: b.name, className: "Witch", level: b.level + 1 }, 0);
      area("G3_2_1");
      die();
    } else if (group === "latePick") {
      start(a, "MapBackwash");
      passive(2);
      nextMap();
      passive(1);
      choose(b);
      if (seed % 2) {
        named.clear();
        player = b;
        player.maps.push({ area: areaId, secs: 0, deaths: 0 });
        player.areas.add(areaId);
        map = null;
        time += 1000;
        area("MapSteamingSprings", 0);
      } else start(b, "MapSteamingSprings", true);
      die();
    } else if (["parallelAtlas", "points", "alias", "newLeague"].includes(group)) {
      if (group === "alias") {
        a.league = b.league = "Dawn of the Hunt";
        progress.linkedCharacters = { Valen: { characterName: "Valen", className: "Witch", url: "", account: "", ascendancy: "", league: "dawn", level: 90, fetchedTsMs: 1, equippedItems: [], equippedSkills: [] } };
      }
      atlas(8);
      if (group === "points") line("atlas_points", { count: 3, tree: "Delirium" });
      if (group === "newLeague") {
        roster.push(n);
        start(n, FIRST_AREA);
        level();
        area("G1_2");
        level();
        whois(n);
      } else if (group !== "points") {
        b.league = group === "alias" ? a.league : "Dawn";
        start(b, "MapBackwash");
        level();
        if (group === "alias") whois(b);
        else {
          atlas(3);
          atlas(1, true);
          start(a, "MapRustbowl");
          die();
        }
      }
    } else if (["quietMaps", "joined", "anonymousParty", "solo", "refund"].includes(group)) {
      start(a, "MapBackwash");
      if (group === "joined") line("presence", { name: guest.name, joined: true });
      if (["anonymousParty", "joined"].includes(group)) die(guest);
      passive(1);
      if (group === "refund") passive(1, true);
      area("HideoutFelled");
      nextMap();
      start(a, "MapSteamingSprings");
      die();
    } else {
      if (group === "removed") progress.hiddenCharacters = [b.name];
      start(b, b.level < 60 ? "G3_2_1" : "MapSteamingSprings", true);
      level();
      passive(1);
      const before = a.elapsed;
      start(a, "MapBackwash", true);
      if (group === "duo") die();
      passive(2);
      nextMap();
      start(b, b.level < 60 ? "G3_2_1" : "MapBackwash");
      level();
      if (group === "quietDuo") {
        const amount = { sessions: 1, seconds: a.elapsed - before, maps: 2, deaths: 0, passives: 1 };
        log.at(-1).unclearHistory = amount;
        die();
        start(a, "MapRustbowl");
        die();
        log.at(-1).possibleHistory = amount;
      }
    }
  }
  log.at(-1).end = true;
  return { seed, group, progress, log, totals: roster.map(truth) };
}

function measure({ run: r, activeCharacter }) {
  return {
    name: activeCharacter, level: r.level, deaths: r.deathLog.length, secs: r.stats.totalActiveSecs,
    levels: r.levelTimes.map(t => [t.level, t.secs, t.deaths]),
    maps: r.mapRuns.map(m => [m.areaId, m.secs, m.deaths]).reverse(), areas: [...r.visitedAreas].sort(),
    passives: [...r.allocatedPassiveIds].filter(id => CHAR_PASSIVES.some(([p]) => p === id)).sort(),
    atlas: r.autoAtlasCounts.Delirium ?? 0,
  };
}

function differences(a, b, key = "", out = []) {
  if (a === b) return out;
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) differences(a[k], b[k], key ? key + "." + k : k, out);
  } else out.push(`${key} ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  return out;
}

function checkHistory(run, actual, truth, failures, at) {
  const included = run.unclearHistory;
  const excluded = run.possibleHistory;
  function bound(field, extra, missing) {
    if (extra > (included?.[field] ?? 0) || missing > (excluded?.[field] ?? 0)) {
      failures.add(at + " unmarked " + field + " +" + extra + " -" + missing);
    }
  }
  function compareList(key) {
    const remaining = truth[key].map(x => JSON.stringify(x));
    let extra = 0;
    for (const item of actual[key]) {
      const i = remaining.indexOf(JSON.stringify(item));
      if (i < 0) extra++;
      else remaining.splice(i, 1);
    }
    bound(key, extra, remaining.length);
  }
  if (actual.name !== truth.name || actual.level !== truth.level || actual.deaths !== truth.deaths) {
    failures.add(at + " incorrect player, level or death count");
  }
  const delta = actual.secs - truth.secs;
  bound("seconds", delta, -delta);
  let extra = 0, missing = 0;
  for (const [i, [lvl, secs, deaths]] of actual.levels.entries()) {
    const expected = truth.levels[i];
    if (lvl !== expected?.[0] || deaths !== expected?.[2]) failures.add(at + " foreign level or death");
    const diff = secs - (expected?.[1] ?? 0);
    extra += Math.max(0, diff);
    missing += Math.max(0, -diff);
  }
  if (actual.levels.length !== truth.levels.length) failures.add(at + " missing level");
  bound("seconds", extra, missing);
  compareList("maps");
  compareList("areas");
  compareList("passives");
  if (actual.atlas !== truth.atlas && (!run.atlasUncertain || Math.abs(actual.atlas - truth.atlas) > (run.unclearAtlasCounts?.Delirium ?? 0))) {
    failures.add(at + " unmarked Atlas difference");
  }
}

function observe(snap, truth, stats, failures, at) {
  const actual = measure(snap);
  const confidence = snap.run.characterConfidence;
  const group = stats[confidence];
  group.count++;
  const errors = differences(actual, truth);
  if (errors.length) {
    group.wrong++;
    group.seconds += Math.abs(actual.secs - truth.secs);
    for (const k of new Set(errors.map(s => s.split(/[. ]/)[0]))) group.fields[k] = (group.fields[k] ?? 0) + 1;
    if (snap.run.atlasUncertain && actual.atlas !== truth.atlas) stats.uncertainAtlasErrors++;
    if (confidence === "confirmed") checkHistory(snap.run, actual, truth, failures, at);
  }
}

function normalizeSnapshotForCompare(snap) {
  const { sequence, ...state } = snap;
  return state;
}

async function feed(cli, scenario, dir, mode, stats, failures) {
  const { log, progress } = scenario;
  const progressPath = path.join(dir.out, "progress.json");
  fs.writeFileSync(progressPath, JSON.stringify(progress));
  const ipc = new IpcClient(cli, dir.out);
  try {
    let pending = "", snap, asked = false, askedInArea = false;
    let known = Object.entries(progress.characters).some(([name, p]) => p.tickedStepIds?.length && !progress.hiddenCharacters?.includes(name));
    let newStart = false, eligible = false, unexpected = false;
    for (const [i, step] of log.entries()) {
      if (step.replace) fs.writeFileSync(dir.clientTxt, "");
      pending += step.text;
      if (mode === "batch" && i + 1 < log.length && !step.fault && !step.pick && !log[i + 1].replace) continue;
      const parts = mode === "halves" ? [pending.slice(0, pending.length >> 1), pending.slice(pending.length >> 1)] : [pending];
      for (const part of parts) {
        fs.appendFileSync(dir.clientTxt, part);
        const mtime = new Date(step.time);
        fs.utimesSync(dir.clientTxt, mtime, mtime);
        const previous = snap;
        if (log[i - 1]?.fault === "writeRetry" && part.endsWith("\n")) {
          const block = path.join(dir.out, "tail-state.json.tmp");
          fs.mkdirSync(block);
          try {
            await ipc.call("ingest_now").then(() => failures.add("unwritable position accepted"), () => {});
          } finally {
            fs.rmdirSync(block);
          }
        }
        snap = await ipc.call("ingest_now");
        if (!part.endsWith("\n") && previous) {
          const changed = differences(measure(snap), measure(previous));
          if (changed.length) failures.add("partial line " + changed[0]);
        }
      }
      pending = "";
      if (mode === "line") {
        if (step.text.includes('area "G1_1"')) newStart = true;
        if (step.text.includes('area "Map') || step.text.includes('area "G3_')) newStart = false;
        if (step.provisional && (snap.activeCharacter !== step.provisional || snap.run.characterConfidence !== "assumed")) failures.add(i + " provisional identity");
        const noMapOwner = scenario.group === "hiddenPick" && progress.characters.Kira.level < 60 && snap.run.areaId?.startsWith("Map");
        if (noMapOwner && snap.run.mapsCompleted) failures.add(i + " low character has a map");
        if (known && !newStart && !noMapOwner) {
          eligible = true;
          if (!snap.characterLoaded) {
            unexpected = true;
            failures.add(i + " gate with known character");
          }
        }
        if (snap.run.characterConfidence === "confirmed" || step.pick) {
          known = true;
          newStart = false;
        }
        if (scenario.group === "twoNamed" && step.end && snap.activeCharacter !== step.truth.name) failures.add("named player lost");
        observe(snap, step.truth, stats, failures, i);
        if (step.party && step.end) {
          stats.partySessions++;
          if (askedInArea || !snap.characterLoaded) stats.partyQuestions++;
        }
        if ("expectOwner" in step && (step.expectOwner ? snap.activeCharacter !== step.expectOwner : snap.run.characterConfidence === "confirmed")) {
          failures.add(i + " wrong session owner " + snap.activeCharacter);
        }
        if (step.restore && (!snap.characterCandidates.includes(step.restore) || snap.activeCharacter === step.restore)) failures.add("restore missing");
        if (step.named) {
          stats.named++;
          if (snap.run.characterConfidence === "confirmed" && snap.activeCharacter === step.truth.name) stats.confirmedNamed++;
          else failures.add(i + " missing known identity after level or death");
        }
        for (const key of ["unclearHistory", "possibleHistory"]) {
          if (!step[key]) continue;
          for (const [field, amount] of Object.entries(step[key])) {
            if (snap.run[key]?.[field] !== amount) failures.add(i + " incorrect " + key + "." + field);
          }
        }
        if (!snap.characterLoaded) {
          asked = true;
          if (snap.run.areaId && snap.run.areaId !== CHARACTER_SELECT) askedInArea = true;
        }
        if (step.end) {
          if (eligible) stats.knownSessions++;
          if (unexpected) stats.knownGates++;
          eligible = unexpected = false;
          stats.sessions++;
          if (asked) stats.questions++;
          if (askedInArea) stats.questionsInArea++;
          asked = askedInArea = false;
        }
      }
      if (step.fault === "tornVetting") {
        fs.appendFileSync(path.join(dir.out, "vetting.jsonl"), '{"cut"');
        await ipc.call("export_vetting_report");
      }
      if (step.ticks) {
        fs.writeFileSync(progressPath, JSON.stringify(progress));
        snap = await ipc.call("app_state");
      }
      if (step.ticks && JSON.stringify(snap.progress.tickedStepIds) !== JSON.stringify(step.ticks)) failures.add("wrong profile edits");
      if (step.pick && scenario.group === "weekReturn") {
        snap = await selectAt(ipc, progressPath, step.pick);
      } else if (step.pick) {
        const saved = JSON.parse(fs.readFileSync(progressPath, "utf8"));
        if (step.firstPick) (saved.characterPicks ??= []).push(step.firstPick);
        (saved.characterPicks ??= []).push(step.pick);
        fs.writeFileSync(progressPath, JSON.stringify(saved));
        snap = await ipc.call("app_state");
        if (snap.activeCharacter !== step.view.name) failures.add("pick ignored");
        if (mode === "line") observe(snap, step.view, stats, failures, "pick");
      }
    }
    const final = normalizeSnapshotForCompare(snap);
    if (mode === "line") {
      for (const truth of scenario.totals) {
        if (progress.hiddenCharacters?.includes(truth.name)) continue;
        const view = await ipc.call("select_character", { name: truth.name });
        if (view.activeCharacter !== truth.name) failures.add("cannot inspect " + truth.name);
        observe(view, truth, stats, failures, "view " + truth.name);
        if (["quietSelect", "changeMap", "confirmMap", "doublePick", "restartMap"].includes(scenario.group)) {
          const errors = differences(measure(view), truth);
          if (errors.length) failures.add("saved " + truth.name + " " + errors[0]);
        }
      }
    }
    return final;
  } finally {
    await ipc.close();
  }
}

async function selectAt(ipc, file, { name, tsMs }) {
  await ipc.call("select_character", { name });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved.characterPicks.at(-1).tsMs = saved.selectedCharacterSessionMs = tsMs;
  for (const profile of Object.values(saved.characters)) {
    if (profile.lastSeenMs > tsMs) profile.lastSeenMs = tsMs;
  }
  fs.writeFileSync(file, JSON.stringify(saved));
  return ipc.call("app_state");
}

async function* weekSessions(ipc, dir, log) {
  let lines = "";
  for (const step of log) {
    lines += step.text;
    if (!step.end && !step.pick) continue;
    fs.appendFileSync(dir.clientTxt, lines);
    lines = "";
    let snap = await ipc.call("ingest_now");
    if (step.pick) snap = await selectAt(ipc, path.join(dir.out, "progress.json"), step.pick);
    if (step.end) yield [step, snap];
  }
}

async function compareWeek(cli, scenario, root, stats, failures) {
  const dir = makeWorkspaceDirs(root);
  fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify(scenario.progress));
  const snapshots = [];
  const ipc = new IpcClient(cli, dir.out);
  try {
    for await (const [step, snap] of weekSessions(ipc, dir, scenario.log)) {
      stats.sessions++;
      if (step.provisional && snap.run.characterConfidence !== "assumed") failures.add("main lost provisional status");
      if (snap.activeCharacter !== step.expectOwner) failures.add("session " + stats.sessions + " expected " + step.expectOwner + " saw " + snap.activeCharacter);
      if (step.expectOwner && (scenario.group !== "weekInstall" || snapshots.length >= 2)) {
        stats.knownSessions++;
        if (!snap.characterLoaded) stats.knownGates++;
      }
      if (step.expectOwner === null && snap.progress.tickedStepIds.length) failures.add("picker shows old ticks");
      if (["weekParty", "weekEarlyParty", "weekOneOff"].includes(scenario.group) && snap.run.deathLog.length !== step.truth.deaths) failures.add("party death");
      snapshots.push(normalizeSnapshotForCompare(snap));
    }
  } finally {
    await ipc.close();
  }
  let count = 0;
  for (const [i, step] of scenario.log.entries()) {
    if (!step.end) continue;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    const cold = await feed(cli, { ...scenario, log: scenario.log.slice(0, i + 1) }, makeWorkspaceDirs(root), "batch", stats, failures);
    const diff = differences(snapshots[count++], cold);
    if (diff.length) failures.add("session " + count + " vs full " + diff.slice(0, 3).join(", "));
  }
}

function statsRow() {
  const category = () => ({ count: 0, wrong: 0, seconds: 0, fields: {} });
  return { knownGates: 0, knownSessions: 0, total: 0, failed: 0, named: 0, confirmedNamed: 0, uncertainAtlasErrors: 0, sessions: 0, questions: 0, questionsInArea: 0, partySessions: 0, partyQuestions: 0, confirmed: category(), assumed: category(), none: category() };
}

async function weekTotals(cli, scenario, root) {
  const dir = makeWorkspaceDirs(root);
  const file = path.join(dir.out, "progress.json");
  fs.writeFileSync(file, JSON.stringify(scenario.progress));
  const ipc = new IpcClient(cli, dir.out);
  try {
    let final;
    const owners = [];
    for await (const [step, snap] of weekSessions(ipc, dir, scenario.log)) {
      final = snap;
      owners.push({ expected: step.expectOwner, shown: snap.activeCharacter });
    }
    const saved = fs.readFileSync(file);
    const totals = [];
    for (const { name } of scenario.totals) {
      fs.writeFileSync(file, saved);
      const view = final.activeCharacter === name ? final : await ipc.call("select_character", { name });
      if (view.activeCharacter !== name) throw new Error("Cannot inspect " + name);
      totals.push(measure(view));
    }
    return { totals, owners };
  } finally {
    await ipc.close();
  }
}

async function compareBeta(cli, beta, scenario, root, stats, failures) {
  const before = await weekTotals(beta, scenario, path.join(root, "before"));
  const after = await weekTotals(cli, scenario, path.join(root, "after"));
  stats.compared ??= { characters: 0, sessions: 0, owners: [0, 0], seconds: [0, 0], maps: [0, 0], deaths: [0, 0], passives: [0, 0] };
  for (const [i, { expected, shown }] of after.owners.entries()) {
    stats.compared.sessions++;
    const old = before.owners[i].shown;
    if (old !== expected) stats.compared.owners[0]++;
    if (shown !== expected) stats.compared.owners[1]++;
    if (shown !== expected && old === expected) {
      failures.add("session " + (i + 1) + " expected " + expected + " saw " + shown);
      (stats.exceptions ??= []).push([scenario.seed, i + 1, "owner", old, shown]);
    }
  }
  for (const [i, played] of scenario.totals.entries()) {
    stats.compared.characters++;
    const error = result => ({
      seconds: Math.abs(result.secs - played.secs),
      maps: Math.abs(result.maps.length - played.maps.length),
      deaths: Math.abs(result.deaths - played.deaths),
      passives: result.passives.filter(id => !played.passives.includes(id)).length
        + played.passives.filter(id => !result.passives.includes(id)).length,
    });
    const old = error(before.totals[i]), current = error(after.totals[i]);
    for (const field of Object.keys(old)) {
      stats.compared[field][0] += old[field];
      stats.compared[field][1] += current[field];
      if (current[field] > old[field]) {
        failures.add(played.name + " " + field + " error " + old[field] + " -> " + current[field]);
        (stats.exceptions ??= []).push([scenario.seed, played.name, field, old[field], current[field]]);
      }
    }
  }
}

async function runPool({ cli, seeds, jobs, onlyGroup, tmpRoot, beta }) {
  const groups = beta ? stories.filter(name => name.startsWith("week")) : stories;
  if (onlyGroup && !stories.includes(onlyGroup)) throw new Error("Unknown group " + onlyGroup);
  const byGroup = new Map();
  const distinct = new Set();
  let cursor = 0, failed = 0, firstFailure;
  async function worker() {
    while (cursor < seeds.length) {
      const seed = seeds[cursor++];
      const group = onlyGroup ?? groups[seed % groups.length];
      const scenario = play(seed, group);
      distinct.add(createHash("sha256").update(scenario.log.map(x => x.text).join("")).digest("hex"));
      const root = path.join(tmpRoot, String(seed));
      const failures = new Set();
      if (!byGroup.has(group)) byGroup.set(group, statsRow());
      const stats = byGroup.get(group);
      stats.total++;
      let reference;
      if (group.startsWith("week")) {
        try {
          if (beta) await compareBeta(cli, beta, scenario, root, stats, failures);
          else await compareWeek(cli, scenario, root, stats, failures);
        } catch (err) {
          failures.add(err.message);
        } finally {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        }
      } else for (const mode of ["batch", "line", "halves"]) {
        const dir = makeWorkspaceDirs(root);
        try {
          const out = await feed(cli, scenario, dir, mode, stats, failures);
          reference ??= out;
          const diff = differences(out, reference);
          if (diff.length) failures.add(mode + " vs batch " + diff.slice(0, 5).join(", "));
        } catch (err) {
          failures.add(mode + ": " + err.message);
        } finally {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        }
      }
      if (failures.size) {
        stats.failed++;
        failed++;
        stats.example ??= seed + " " + [...failures].slice(0, 3).join(" | ");
        firstFailure ??= stats.example;
      }
    }
  }
  await Promise.all(Array.from({ length: jobs }, worker));
  return { total: seeds.length, distinct: distinct.size, failed, byGroup, firstFailure };
}

export async function sessionOwnerSimCheck({ root, cli, check, expectEqual, runs = 160, seed = 1001, jobs = 4 }) {
  await check(`sim: ${runs} player histories through batch, line and split writes`, async () => {
    const seeds = Array.from({ length: runs }, (_, i) => seed + i);
    const res = await runPool({ cli, seeds, jobs, tmpRoot: path.join(root, "sim-runs") });
    expectEqual(res.firstFailure ?? "sim failures", res.failed, 0);
  });
}
export async function cFindings2Checks({ root, cli, check, expectEqual, expectTrue }) {
  const mk = (name) => makeWorkspaceDirs(path.join(root, name));
  const writeLines = (dir, items) => {
    let seq = 1;
    let text = "";
    for (const [tsMs, kind, payload = {}] of items) {
      text += formatLine(tsMs, seq++, kind, payload);
    }
    fs.appendFileSync(dir.clientTxt, text);
    const modified = new Date(items.at(-1)[0]);
    fs.utimesSync(dir.clientTxt, modified, modified);
  };
  const now = Date.now();
  const base = now - 4 * HOUR;

  const main = "MainExile";
  const alt = "OldAlt";
  const fresh = "NewExile";
  const buddy = "Buddy";
  const mapA = "MapRustbowl", mapB = "MapBackwash";
  const known = (level, other) => ({
    pinnedCharacter: main,
    characters: Object.fromEntries([[main, level], [alt, other]].filter(([, lvl]) => lvl).map(([name, level]) =>
      [name, { name, level, tickedStepIds: ["skill-0"] }])),
    tickedStepIds: ["skill-0"],
  });
  const xp = (name, level) => ["level_up", { name, level, className: name === main ? "Ranger" : name === buddy ? "Witch" : "Monk" }];
  const slain = (name) => ["death", { name }];
  const skill = (id) => ["passive_alloc", { id, name: "Attribute" }];
  const opening = ["session_start"];
  const areaLevels = { G1_town: 15, G1_12: 11, G2_13: 22, MapBackwash: 65, MapRustbowl: 75, HideoutFelled: 1, CharacterSelect: 1 };
  let fixture = 0;
  const withLog = (suite) => (label, progress, run) => check(suite + " " + label, async () => {
    const dir = mk("fit-" + ++fixture);
    writeFixture(path.dirname(dir.out), () => "");
    const saved = path.join(dir.out, "progress.json");
    fs.writeFileSync(saved, JSON.stringify(progress));
    const ipc = new IpcClient(cli, dir.out);
    let at = now - 24 * HOUR;
    const feed = async (...items) => {
      const rows = items.map(item => {
        at += 60000;
        return typeof item === "string" ? [at, "area", { areaId: item, level: areaLevels[item] ?? (Number(item.at(-1)) || 1) }] : [at, ...item];
      });
      writeLines(dir, rows);
      return ipc.call("ingest_now");
    };
    const pick = name => ipc.call("select_character", { name });
    const edits = async (...ids) => {
      const build = (await ipc.call("app_state")).builds.find(b => b.name === "Alpha Demo");
      await ipc.call("select_build", { buildId: build.id });
      for (const stepId of ids) await ipc.call("tick_step", { stepId, on: true });
      await ipc.call("set_manual_level", { level: 90 });
      return build.id;
    };
    const pickAt = name => selectAt(ipc, saved, { name, tsMs: Math.floor(at / 1000) * 1000 + 1000 - new Date(at).getTimezoneOffset() * MINUTE });
    const replay = async () => {
      const full = mk("fit-" + ++fixture);
      writeFixture(path.dirname(full.out), () => "");
      fs.copyFileSync(saved, path.join(full.out, "progress.json"));
      fs.copyFileSync(dir.clientTxt, full.clientTxt);
      const cold = new IpcClient(cli, full.out);
      try {
        return await cold.call("ingest_now");
      } finally {
        await cold.close();
      }
    };
    try {
      await run({ feed, pick, pickAt, replay, edits, ipc, jump: ms => { at += ms; }, disk: () => JSON.parse(fs.readFileSync(saved, "utf8")) });
    } finally {
      await ipc.close();
    }
  });
  const case44 = withLog("C-FINDINGS-6");
  const savedAlt = "AltExile";
  const named = (name, level, saved = true) => ({ name, level, tickedStepIds: saved ? ["skill-0"] : [] });
  const stored = (...profiles) => ({
    pinnedCharacter: profiles[0].name, tickedStepIds: profiles[0].tickedStepIds,
    characters: Object.fromEntries(profiles.map(p => [p.name, p])),
  });
  const closing = ["closing"];
  const town = "G_Endgame_Town";
  const home = "HideoutFelled";
  const bank = FIRST_AREA;
  const enter = (areaId, level) => ["area", { areaId, level }];
  await withLog("XP")("a pick moves an earlier map without moving the readings", known(80, 80), async ({ feed, pickAt, replay, ipc }) => {
    const set = (character, percent) => ipc.call("set_experience", { character, level: 80, percent });
    const owner = s => [s.activeCharacter, s.run.level, s.run.experienceReading?.percent ?? null, s.run.mapRuns.map(m => m.areaId)];
    await feed(opening, mapA, xp(main, 80));
    await set(main, 12.5);
    await feed(closing, opening, mapA, xp(alt, 80));
    await set(alt, 41.3);
    const quiet = await feed(closing, opening, mapB);
    expectEqual("last player has the quiet map", owner(quiet), [alt, 80, 41.3, [mapB, mapA]]);
    await pickAt(main);
    for (const state of [await feed(home, closing), await replay()]) {
      expectEqual("only the map moves on click or replay", owner(state), [main, 80, 12.5, [mapB, mapA]]);
    }
    const back = await feed(opening, home, slain(alt));
    expectEqual("the other reading stays on its character", owner(back), [alt, 80, 41.3, [mapA]]);
    const next = await feed(xp(alt, 81));
    expectEqual("next level ends only this reading", owner(next), [alt, 81, null, [mapA]]);
    expectEqual("original level retains its own reading", owner(await pickAt(main)), [main, 80, 12.5, [mapB, mapA]]);
  });
  for (const started of [false, true]) await case44("everyday 0 " + (started ? "levelled" : "unnamed"), stored(named("Dorvane", 90)), async ({ feed }) => {
    await feed(opening, mapA, slain("Dorvane"), closing, opening, mapB, closing);
    await feed(opening, CHARACTER_SELECT, bank, ...(started ? [xp("Fenwisp", 2)] : []), closing);
    const hideout = await feed(opening, CHARACTER_SELECT, enter(home, 65), skill("attributes24"), closing);
    expectEqual("hideout after abandoned start", [hideout.activeCharacter, hideout.run.allocatedPassiveIds], ["Dorvane", ["attributes24"]]);
    await feed(opening, home, ["chat", { channel: "@", sender: "Brakkel", text: "trade" }], ["presence", { name: "Brakkel", joined: true }], ["presence", { name: "Brakkel", joined: false }], ["passive_unalloc", { id: "attributes23", name: "Attribute" }], skill("attributes25"), closing);
    const end = await feed(opening, enter(town, 65), closing);
    expectEqual("endgame town stays on main", [end.activeCharacter, end.run.allocatedPassiveIds], ["Dorvane", ["attributes24", "attributes25"]]);
  });
  await case44("everyday 1 friend", stored(named("Marrowind", 52, false)), async ({ feed }) => {
    await feed(opening, "G4_1_1", xp("Marrowind", 53), opening, "G4_1_1", xp("Marrowind", 54));
    const s = await feed(opening, CHARACTER_SELECT, "G1_town", "G1_2", xp("Ozrick", 3), "G1_3", xp("Ozrick", 4), slain("Ozrick"), "G1_town", closing);
    expectEqual("provisional is not uploadable", [s.activeCharacter, s.run.characterConfidence], ["Ozrick", "assumed"]);
  });
  await case44("everyday 2 mid-season", {}, async ({ feed }) => {
    const s = await feed(opening, mapA, mapB, skill("attributes28"), opening, "MapSteamingSprings", xp("Tessmoor", 84), mapA, xp("Tessmoor", 85), skill("attributes29"), opening, mapB, slain("Orlinde"), opening, bank, xp("Pimlet", 2), "G1_town", "G1_2", xp("Pimlet", 3), opening, mapA, opening, "G1_4", xp("Pimlet", 4), opening, mapB, ["presence", { name: "Tessmoor", joined: true }], xp("Tessmoor", 86));
    expectEqual("no maps for level four", [s.run.mapsCompleted, s.activeCharacter], [0, null]);
    const mainSession = await feed(opening, mapA, slain("Orlinde"));
    expectEqual("offer the death name", [mainSession.characterLoaded, mainSession.characterCandidates[0]], [false, "Orlinde"]);
  });
  await case44("everyday 3 closest level", stored(named("Arvenne", 10), named("Bosklin", 24), named("Cindra", 38)), async ({ feed }) => {
    await feed(opening, "G1_4", slain("Arvenne"));
    const s = await feed(opening, CHARACTER_SELECT, enter("G3_town", 44), enter("G3_5", 36), enter("G3_town", 44), closing);
    expectEqual("quiet Act 3", s.activeCharacter, "Cindra");
    expectEqual("quiet Act 2", (await feed(opening, enter("G2_4_1", 22))).activeCharacter, "Bosklin");
  });
  await case44("everyday 4 assumed death", stored(named("Marrowind", 22, false)), async ({ feed }) => {
    await feed(opening, enter("G2_5_1", 23), xp("Marrowind", 23), opening, home, opening, home, opening, home);
    const s = await feed(opening, CHARACTER_SELECT, enter("G2_town", 32), enter("G2_5_1", 23), slain("Marrowind"), enter("G2_town", 32), enter("G2_5_1", 23), ["reward", { name: "Marrowind", bonus: "+10% to Cold Resistance"}], closing);
    expectEqual("shown name keeps its death", [s.activeCharacter, s.run.characterConfidence, s.run.deathLog.length], ["Marrowind", "assumed", 1]);
  });
  await case44("everyday 5 repeat riverbank", stored(named("Halvardson", 42)), async ({ feed }) => {
    await feed(opening, "G3_3", slain("Halvardson"), CHARACTER_SELECT, bank, skill("attributes1"), closing);
    const s = await feed(opening, CHARACTER_SELECT, bank, xp("Halvardotter", 2), "G1_town", "G1_2", xp("Halvardotter", 3));
    expectEqual("first bank was not orphaned", [s.activeCharacter, s.run.allocatedPassiveIds], ["Halvardotter", ["attributes1"]]);
  });
  await case44("everyday 6 gate choices", stored(named("Halvard", 50)), async ({ feed }) => {
    const s = await feed(opening, "G3_3", slain("Halvard"), opening, CHARACTER_SELECT, bank, xp("Halvardson", 2), "G1_2", xp("Halvardson", 3), slain("Halvardson"), opening, CHARACTER_SELECT, bank);
    expectEqual("picker hides previous ticks", [s.characterLoaded, s.progress.tickedStepIds], [false, []]);
  });
  const altSession = ["G3_town", enter("G3_2_1", 35), xp(savedAlt, 36), skill("melee11"), enter("G3_3", 36), xp(savedAlt, 37), slain(savedAlt)];
  const mainSession = [opening, mapA, xp(main, 91), mapB, xp(main, 92)];
  await case44("1 main keeps choices and time", {}, async ({ feed, edits, ipc, pick, disk, jump }) => {
    jump(24 * HOUR - 20 * MINUTE);
    await feed(opening, home, mapA, skill("attributes1"), mapB, home);
    const id = await edits("skill-0", "item-0");
    await feed(...mainSession);
    await ipc.call("tick_step", { stepId: "skill-1", on: true });
    await feed(CHARACTER_SELECT, ...altSession);
    const firstPick = await pick(savedAlt);
    expectEqual("picked alt owns named events", [firstPick.activeCharacter, firstPick.run.allocatedPassiveIds, firstPick.run.deathLog.length], [savedAlt, ["melee11"], 1]);
    const p = disk().characters;
    expectEqual("both profiles retain current choices", [p[main]?.selectedBuildId, p[savedAlt]?.selectedBuildId, p[main]?.tickedStepIds, p[savedAlt]?.tickedStepIds], [id, id, ["skill-0", "item-0", "skill-1"], ["skill-0", "item-0", "skill-1"]]);
    const s = await pick(main);
    expectEqual("first evening stayed on main", s.run.allocatedPassiveIds, ["attributes1"]);
  });
  const laterAlt = [opening, "G3_town", enter("G3_3", 36), skill("melee12"), xp(savedAlt, 38), enter("G3_4", 37), xp(savedAlt, 39), slain(savedAlt)];
  await case44("2 beta profile", stored(named(main, 93), { ...named(savedAlt, 37), detectedInJournalMs: Date.now(), tickedStepIds: ["skill-4"] }), async ({ feed }) => {
    const s = await feed(opening, mapA, mapB, ...mainSession, CHARACTER_SELECT, ...altSession, opening, mapA, xp(main, 93), ...laterAlt);
    expectEqual("saved alt has both sessions", [s.activeCharacter, s.run.level, s.run.deathLog.length, s.run.allocatedPassiveIds], [savedAlt, 39, 2, ["melee11", "melee12"]]);
  });
  await case44("3 edit before party evidence", {}, async ({ feed, edits, ipc }) => {
    const id = await edits("skill-0", "item-0");
    await feed(opening, mapB, xp(buddy, 88), mapA, xp(buddy, 89));
    await ipc.call("tick_step", { stepId: "skill-1", on: true });
    await ipc.call("tick_step", { stepId: "item-0", on: false });
    await ipc.call("set_manual_level", { level: 91 });
    const s = await feed(["presence", { name: buddy, joined: true }]);
    expectEqual("latest choices return", [s.progress.selectedBuildId, s.progress.tickedStepIds, s.progress.manualLevelOverride], [id, ["skill-0", "skill-1"], 91]);
  });
  await case44("4 stored alt offered first", stored(named(main, 93), named(savedAlt, 37, false)), async ({ feed }) => {
    const s = await feed(opening, home, mapA, xp(main, 94), home, ...laterAlt);
    expectEqual("stored alt offered", s.characterCandidates[0], savedAlt);
  });
  await case44("4 click named stretch", known(90), async ({ feed, pick, jump }) => {
    jump(24 * HOUR - 9 * MINUTE);
    await feed(CHARACTER_SELECT, ...altSession);
    const s = await pick(savedAlt);
    expectEqual("claim named stretch", [s.activeCharacter, s.run.level, s.run.allocatedPassiveIds, s.run.deathLog.length], [savedAlt, 37, ["melee11"], 1]);
  });
  await case44("5 provisional across sessions", {}, async ({ feed }) => {
    const s = await feed(opening, home, mapB, xp(buddy, 88), mapA, xp(buddy, 89));
    expectEqual("upload stays closed", s.run.characterConfidence, "assumed");
    const next = await feed(opening, mapB, xp(buddy, 90));
    expectEqual("same name next session stays assumed", next.run.characterConfidence, "assumed");
  });

  await case44("intervening name blocks proof", {}, async ({ feed }) => {
    await feed(opening, mapA, xp(main, 83), mapB, xp(main, 84));
    const s = await feed(opening, mapA, slain(buddy), slain(main), xp(main, 85), mapB, xp(main, 86));
    expectEqual("other death blocks proof for the session", s.run.characterConfidence, "assumed");
    const again = await feed(opening, mapB, xp(main, 87));
    expectEqual("later uninterrupted level stays assumed", again.run.characterConfidence, "assumed");
  });
  await case44("edit first log-only name", {}, async ({ feed, ipc }) => {
    await feed(opening, mapB, xp(main, 88), mapA, xp(main, 89));
    const edited = await ipc.call("tick_step", { stepId: "skill-0", on: true });
    expectEqual("tick alone cannot confirm proof", edited.run.characterConfidence, "assumed");
    expectEqual("save only the holder", edited.progress.choicesFromGate, { name: main });
  });
  await case44("first levels across sessions", {}, async ({ feed }) => {
    const s = await feed(opening, mapA, xp(main, 83), opening, mapB, xp(main, 84));
    expectEqual("uninterrupted levels in separate sessions", s.run.characterConfidence, "assumed");
  });
  await case44("low nameless map", known(36), async ({ feed, pick }) => {
    const s = await feed(opening, mapA, closing);
    expectEqual("map stays unassigned", s.activeCharacter, null);
    expectEqual("no quiet map for level 36", (await pick(main)).run.mapRuns.length, 0);
  });
  await case44("maps then riverbank without character select", known(73, 89), async ({ feed, pick }) => {
    await feed(opening, home, xp(main, 73));
    const s = await feed(opening, home, mapA, home, mapB, home, bank, xp(alt, 2), "G1_2", xp(alt, 3), slain(alt), closing);
    expectEqual("riverbank keeps the new character", [s.activeCharacter, s.run.level, s.run.deathLog.length, s.run.mapRuns.length], [alt, 3, 1, 0]);
    const prior = await pick(main);
    expectEqual("maps remain on the earlier character", [prior.run.mapRuns.length, prior.run.deathLog.length], [2, 0]);
  });
  await case44("five quiet maps stay with the last player", known(89, 73), async ({ feed, pick }) => {
    await feed(opening, "MapSteamingSprings", xp(main, 89));
    const quiet = await feed(opening, home, ...[mapA, mapB, "MapSteamingSprings", mapA, mapB].map(id => enter(id, 75)), closing);
    expectEqual("quiet maps between confirmed sessions", [quiet.activeCharacter, quiet.run.characterConfidence], [main, "assumed"]);
    const s = await feed(opening, mapA, slain(main));
    expectEqual("five unclear maps on level 89", [s.run.mapRuns.length, s.run.unclearHistory.maps], [7, 5]);
    expectEqual("no maps on closer level 73", (await pick(alt)).run.mapRuns.length, 0);
  });
  await case44("endgame town keeps the most recent eligible character", known(89, 73), async ({ feed }) => {
    await feed(opening, mapA, xp(main, 89));
    const s = await feed(opening, enter(town, 65), closing);
    expectEqual("town after level 89", [s.activeCharacter, s.run.characterConfidence], [main, "assumed"]);
  });

  const case42 = withLog("C-FINDINGS-4");
  await case42("play 0 two clicks in a map", known(90, 40), async ({ feed, pick, jump }) => {
    jump(24 * HOUR - 6 * MINUTE);
    await feed(opening, mapB, slain(main));
    await pick(alt);
    const back = await pick(main);
    expectEqual("last click wins", [back.activeCharacter, back.run.characterConfidence], [main, "confirmed"]);
    jump(10 * MINUTE);
    const s = await feed(skill("attributes2"), mapA);
    expectEqual("later play belongs to main", [s.activeCharacter, s.run.allocatedPassiveIds], [main, ["attributes2"]]);
  });
  for (const state of ["unknown", "stored", "hidden", "first"]) {
    const p = state === "first" ? {} : known(90);
    if (state === "stored") p.characters[buddy] = named(buddy, 87, false);
    if (state === "hidden") p.hiddenCharacters = [buddy];
    await case42("play 1 party without join " + state, p, async ({ feed, pick, jump }) => {
      jump(24 * HOUR - 16 * MINUTE);
      await feed(opening, mapA, closing);
      const s = await feed(opening, home, mapB, slain(buddy), skill("attributes3"), xp(buddy, 88), "MapSteamingSprings", slain(buddy), mapA, mapB);
      if (state !== "first") expectEqual("quiet party evening", [s.activeCharacter, s.run.characterConfidence, s.run.allocatedPassiveIds], [main, "assumed", ["attributes3"]]);
      else expectTrue("unproven friend", s.run.characterConfidence !== "confirmed");
      await pick(main);
      jump(4 * MINUTE);
      const later = await feed(slain(buddy));
      expectEqual("party death after a pick", [later.activeCharacter, later.run.deathLog.length], [main, 0]);
    });
  }
  for (const bankStart of [true, false]) await case42("upload 0 choices before " + (bankStart ? "a start" : "two deaths"), {}, async ({ feed, edits, pick }) => {
    await feed(opening, bankStart ? bank : mapA);
    const id = await edits("skill-0", "item-0");
    if (bankStart) await feed(xp(main, 2), "G1_2", xp(main, 3));
    else await feed(slain(main), "MapSteamingSprings", slain(main));
    const s = await pick(main);
    expectEqual("keep pre-name build and ticks", [s.progress.selectedBuildId, s.progress.tickedStepIds], [id, ["skill-0", "item-0"]]);
  });

  const case45 = withLog("C-FINDINGS-7");
  const startup = [opening, ["patch", { version: "0.5.5h" }], ["focus", { focused: true }], CHARACTER_SELECT];
  const sen = "Sennerit";
  const low = seed => ["area", { areaId: "MapLowA", level: 65, seed }];
  const mercenary = level => ["level_up", { name: sen, className: "Mercenary", level }];
  const actFour = [...startup, enter("G4_1_1", 52), mercenary(58), skill("attributes1"), enter("G4_1_2", 53), closing];
  await case45("0 first five map sessions", stored(named(sen, 57)), async ({ feed }) => {
    await feed(...actFour);
    const first = await feed(...startup, home, low(1), skill("attributes2"), mercenary(59), slain(sen), low(2), home, closing);
    const quiet = await feed(...startup, home, low(3), skill("attributes3"), low(4), home, closing);
    await feed(...startup, home, low(5), mercenary(60), skill("attributes4"), home, closing);
    const end = await feed(...startup, home, low(6), skill("attributes5"), home, closing);
    expectEqual("named and quiet maps at 59", [first.activeCharacter, first.run.characterConfidence, quiet.activeCharacter, quiet.run.characterConfidence], [sen, "confirmed", sen, "assumed"]);
    expectEqual("all maps, death and passives", [end.run.mapRuns.length, end.run.deathLog.length, end.run.allocatedPassiveIds], [6, 1, [1, 2, 3, 4, 5].map(i => "attributes" + i)]);
  });
  await case45("0 live click at 59", stored(named(sen, 57)), async ({ feed, pick, jump }) => {
    jump(24 * HOUR - 20 * MINUTE);
    await feed(...actFour, ...startup, home, enter(mapA, 65), skill("attributes2"), mercenary(59), slain(sen), enter(mapB, 65));
    const s = await pick(sen);
    expectEqual("live character owns both maps", [s.run.characterConfidence, s.run.level, s.run.mapRuns.length, s.run.deathLog.length], ["confirmed", 59, 2, 1]);
  });
  await case45("0 known death beats a higher level", known(90, 36), async ({ feed }) => {
    const s = await feed(opening, mapA, slain(alt));
    expectEqual("named player owns the map", [s.activeCharacter, s.run.deathLog.length, s.run.mapRuns.length], [alt, 1, 1]);
  });
  await case45("0 nameless fallback and unknown name", known(45, 44), async ({ feed }) => {
    const quiet = await feed(...startup, mapA, closing);
    expectEqual("level 45 is enough for quiet play", [quiet.activeCharacter, quiet.run.characterConfidence], [main, "assumed"]);
    const stranger = await feed(...startup, mapB, slain(buddy));
    expectEqual("offer the unknown name", [stranger.activeCharacter, stranger.characterCandidates[0]], [main, buddy]);
  });
  await case45("0 explicit pick in a nameless map below 45", known(44), async ({ feed, pick, jump }) => {
    jump(24 * HOUR - 10 * MINUTE);
    const before = await feed(...startup, mapA, skill("attributes2"));
    expectEqual("no automatic fallback below 45", before.activeCharacter, null);
    const chosen = await pick(main);
    expectEqual("the player can claim the map", [chosen.activeCharacter, chosen.run.characterConfidence, chosen.run.mapRuns.length, chosen.run.allocatedPassiveIds], [main, "confirmed", 1, ["attributes2"]]);
  });
  await case45("1 a friend levels again", {}, async ({ feed }) => {
    const friend = level => ["level_up", { name: "Brakkel", className: "Warrior", level }];
    await feed(...startup, home, mapB, friend(88), skill("attributes1"), mapA, friend(89), home, closing);
    await feed(...startup, home, "MapSteamingSprings", skill("attributes2"), home, closing);
    const third = await feed(...startup, home, mapB, friend(90), skill("attributes3"), home, closing);
    const last = await feed(...startup, home, mapB, xp("Dorvane", 91), slain("Dorvane"), home, closing);
    expectEqual("repeated levels cannot open uploads", [third.run.characterConfidence, last.characterCandidates[0]], ["assumed", "Dorvane"]);
  });
  await case45("2 process lines before select", stored(named("Dorvane", 90), named("Pelliko", 35)), async ({ feed }) => {
    await feed(...startup, mapA, slain("Dorvane"), closing);
    const s = await feed(...startup, home, closing);
    expectEqual("both openings follow the chosen owner", [s.activeCharacter, s.run.stats.totalActiveSecs, s.run.unclearHistory.seconds], ["Dorvane", 660, 300]);
  });
  await case45("3 a copy leaves manual level and Atlas on the main", {}, async ({ feed, edits, ipc, jump, pick, disk }) => {
    jump(24 * HOUR - 20 * MINUTE);
    await feed(opening, home, mapA, skill("attributes1"), mapB, home);
    const id = await edits("skill-0", "item-0");
    await ipc.call("set_atlas", { treeId: "Generic", delta: 6 });
    await feed(opening, mapA, xp("Dorvane", 91), mapB, xp("Dorvane", 92));
    await ipc.call("tick_step", { stepId: "skill-1", on: true });
    await feed(CHARACTER_SELECT, "G3_town", enter("G3_2_1", 35), xp("Pelliko", 36), skill("melee11"), enter("G3_3", 36), xp("Pelliko", 37), slain("Pelliko"));
    const s = await pick("Pelliko");
    const { Dorvane: a, Pelliko: b } = disk().characters;
    expectEqual("only build and ticks copied", [s.run.level, b.selectedBuildId, b.tickedStepIds, b.manualLevelOverride ?? null, b.atlasOverrides?.Generic ?? null], [37, id, ["skill-0", "item-0", "skill-1"], null, null]);
    expectEqual("main keeps both corrections", [a.manualLevelOverride, a.atlasOverrides.Generic], [90, 6]);
  });

  const case46 = withLog("C-FINDINGS-8");
  const brakkel = "Brakkel";
  const warrior = level => ["level_up", { name: brakkel, className: "Warrior", level }];
  const seen = joined => ["presence", { name: brakkel, joined }];
  const map65 = id => enter(id, 65);
  const springs = "MapSteamingSprings";
  for (const variant of ["unlisted", "joined", "left", "one-off", "pick friend"]) {
    await case46("0 party below 60 " + variant, stored(named(sen, 57)), async ({ feed, jump, pick }) => {
      jump(24 * HOUR - 44 * MINUTE);
      await feed(...startup, enter("G4_1_1", 52), mercenary(58), skill("attributes1"), closing);
      const party = await feed(...startup, home, map65(mapA), skill("attributes2"), ...(variant === "joined" ? [seen(true)] : []),
        slain(brakkel), map65(mapB), warrior(66), home, closing);
      const quiet = await feed(...startup, home, map65(mapA), skill("attributes3"), ...(variant === "left" ? [seen(false)] : []), home, closing);
      expectTrue("party session retained", quiet.run.allocatedPassiveIds.includes("attributes2"));
      if (variant !== "left") expectEqual("owner and suggestion", [party.activeCharacter, party.run.characterConfidence, party.characterCandidates.includes(brakkel)], [sen, "assumed", variant !== "joined"]);
      const running = await feed(...startup, home, map65(mapA), skill("attributes4"), slain(brakkel), map65(mapB));
      if (variant === "pick friend") {
        expectEqual("explicit friend pick", (await pick(brakkel)).run.characterConfidence, "confirmed");
        jump(12 * MINUTE);
        const returned = await feed(seen(true));
        expectEqual("join excludes the picked friend", [returned.activeCharacter, returned.run.deathLog.length], [sen, 0]);
        return;
      }
      expectEqual("no gate before the pick", running.activeCharacter, sen);
      if (variant === "one-off") {
        await feed(mercenary(59), closing);
        const next = await feed(...startup, home, map65(springs), slain("Quillon"), skill("attributes5"));
        expectEqual("one-off name", [next.activeCharacter, next.run.allocatedPassiveIds.length, next.run.deathLog.length], [sen, 5, 0]);
        return;
      }
      await pick(sen);
      jump(12 * MINUTE);
      await feed(skill("attributes5"), slain(brakkel), closing);
      const next = await feed(...startup, home, map65(springs), warrior(67), skill("armour6"));
      expectEqual("all six passives, no party death", [next.activeCharacter, next.run.characterConfidence, next.run.allocatedPassiveIds.length, next.run.deathLog.length], [sen, "assumed", 6, 0]);
    });
  }
  for (const proof of ["pick", "death", "level"]) {
    await case46("0 level 44 map by " + proof, stored(named(sen, 44)), async ({ feed, jump, pick }) => {
      jump(24 * HOUR - 11 * MINUTE);
      await feed(...startup, home, mapA, skill("attributes1"));
      if (proof === "pick") await pick(sen);
      else await feed(proof === "death" ? slain(sen) : mercenary(44));
      jump(8 * MINUTE);
      const s = await feed(closing, ...startup, home, mapB, skill("attributes2"));
      expectEqual("next quiet map", [s.activeCharacter, s.run.characterConfidence, s.run.allocatedPassiveIds.length], [sen, "assumed", 2]);
    });
  }
  await case46("0 proven mapper does not raise the bar", stored(named(sen, 44), named(main, 57)), async ({ feed }) => {
    await feed(...startup, home, mapA, slain(sen), closing);
    await feed(...startup, enter("G4_1_1", 52), xp(main, 58), closing);
    const s = await feed(...startup, home, mapB, slain(brakkel));
    expectEqual("most recent eligible player", s.activeCharacter, main);
  });
  for (const choices of [false, true]) {
    await case46("1 pick the main after a provisional friend " + choices, {}, async ({ feed, jump, pick, edits }) => {
      jump(24 * HOUR - 23 * MINUTE);
      if (choices) await edits("skill-0");
      const first = await feed(...startup, home, enter(mapB, 76), warrior(88), skill("attributes1"), mapA, warrior(89), home, closing);
      expectEqual("first proof", [first.activeCharacter, first.run.characterConfidence], [brakkel, "assumed"]);
      await feed(...startup, home, mapA, skill("attributes2"));
      await pick("Dorvane");
      jump(6 * MINUTE);
      await feed(skill("attributes3"), closing);
      const third = await feed(...startup, home, enter(springs, 77), warrior(90), skill("armour6"), home, closing);
      const quiet = await feed(...startup, home, enter(springs, 77), skill("warcries3"));
      expectEqual("friend stays provisional after levelling", [third.activeCharacter, third.run.characterConfidence], [brakkel, "assumed"]);
      expectEqual("quiet session stays assumed", [quiet.activeCharacter, quiet.run.characterConfidence], [brakkel, "assumed"]);
    });
  }
  for (const choices of [false, true]) {
    for (const confirm of [false, true]) {
      await case46("3 return to main " + (choices ? "with edits " : "without edits ") + (confirm ? "picked" : "unpicked"), {}, async ({ feed, edits, jump, pickAt, replay }) => {
        jump(-4 * 24 * HOUR);
        const player = "Dorvane", second = "Pelliko";
        const level = (name, level) => ["level_up", { name, level, className: name === player ? "Ranger" : "Witch" }];
        const open = [opening, CHARACTER_SELECT];
        const map = [...open, home, mapA];
        const backwash = enter(mapB, 76);
        const initial = await feed(...map, level(player, 91), skill("attributes1"), backwash, level(player, 92), home, closing);
        expectEqual("main inferred", [initial.activeCharacter, initial.run.characterConfidence], [player, "assumed"]);
        const build = choices && await edits("skill-0", "item-0");
        jump(20 * HOUR);
        await feed(...open, enter("G3_town", 44), enter("G3_2_1", 35), level(second, 36), skill("melee11"), enter("G3_3", 36));
        await pickAt(second);
        const alt = await feed(enter("G3_5", 37), level(second, 37), closing);
        expectEqual("picked alt owns its lines", [alt.activeCharacter, alt.run.characterConfidence, alt.run.allocatedPassiveIds], [second, "confirmed", ["melee11"]]);
        expectEqual("alt owns the opening in Act 3", alt.run.stats.totalActiveSecs, 540);
        jump(20 * HOUR);
        const named = await feed(...map, level(player, 93), skill("attributes2"), backwash);
        expectEqual("main returns without a click", [named.activeCharacter, named.run.characterConfidence], [player, "assumed"]);
        if (confirm) expectEqual("click confirms main", (await pickAt(player)).run.characterConfidence, "confirmed");
        await feed(home, closing);
        jump(20 * HOUR);
        const quiet = await feed(...map, skill("attributes3"), backwash, home, closing);
        expectEqual("quiet maps stay on main", [quiet.activeCharacter, quiet.run.characterConfidence], [player, "assumed"]);
        jump(20 * HOUR);
        const died = await feed(...map, slain(player), backwash, closing);
        for (const [mode, s] of [["incremental", died], ["full", await replay()]]) {
          expectEqual(mode + " main owns its maps and death", [s.activeCharacter, s.run.characterConfidence, s.run.deathLog.length, s.run.allocatedPassiveIds, s.run.mapRuns.length],
            [player, confirm ? "confirmed" : "assumed", 1, ["attributes1", "attributes2", "attributes3"], 8]);
          if (choices) expectEqual(mode + " saved build and ticks", [s.progress.selectedBuildId, s.progress.tickedStepIds], [build, ["skill-0", "item-0"]]);
        }
      });
    }
  }
  await case46("3 another Riverbank start cannot confirm the main", {}, async ({ feed, edits }) => {
    await feed(...startup, mapA, xp(main, 91), mapB, xp(main, 92), closing);
    await edits("skill-0");
    await feed(...startup, bank, xp(fresh, 2), "G1_2", xp(fresh, 3), closing);
    const s = await feed(...startup, mapA, slain(main));
    expectEqual("main stays assumed", [s.activeCharacter, s.run.characterConfidence, s.run.deathLog.length], [main, "assumed", 1]);
  });
  for (const mode of ["offered", "typed", "other name"]) {
    await case46("2 earlier maps " + mode, {}, async ({ feed, jump, pick }) => {
      jump(24 * HOUR - 45 * MINUTE);
      const pim = level => xp("Pimlet", level);
      await feed(...startup, bank, pim(2), skill("melee11"), "G1_town", "G1_2", pim(3), "G1_3", pim(4), closing);
      const quiet = await feed(...startup, home, mapA, skill("attributes1"), ...(mode === "other name" ? [slain(brakkel)] : []), enter(mapB, 76), home, closing);
      expectEqual("low alt never owns these maps", quiet.activeCharacter, null);
      if (mode === "typed") await feed(...startup, home, mapA, skill("attributes2"), home, closing);
      await feed(...startup, home, mapA, skill("attributes3"), ...(mode === "typed" ? [] : [slain("Orlinde")]), enter(mapB, 76),
        ...(mode === "typed" ? [] : [["level_up", { name: "Orlinde", className: "Sorceress", level: 93 }]]));
      await pick("Orlinde");
      jump(21 * MINUTE);
      const s = await feed(skill("armour6"));
      const prior = mode === "typed" ? ["attributes1", "attributes2"] : mode === "offered" ? ["attributes1"] : [];
      expectEqual("credit unowned history and prefix", [s.activeCharacter, s.run.allocatedPassiveIds, s.run.deathLog.length], ["Orlinde", [...prior, "attributes3", "armour6"], mode === "typed" ? 0 : 1]);
      expectTrue("unclear map history", s.run.unclearHistory.passives >= prior.length + 1);
    });
  }
  await case46("2 own line recovers quiet maps", known(44), async ({ feed }) => {
    await feed(...startup, home, mapA, skill("attributes1"), closing);
    const s = await feed(...startup, home, mapB, slain(main));
    expectEqual("first own map line is proof", [s.run.unclearHistory.passives, s.run.mapRuns.length], [1, 2]);
  });

  const case43 = withLog("C-FINDINGS-5");
  await case43("0a missed bonus", known(45), async ({ feed }) => {
    const snap = await feed(opening, CHARACTER_SELECT, "G3_town", "G1_town", "G1_12", ["reward", { name: main, bonus: "+30 to Spirit" }], skill("attributes1"), "G1_town");
    expectEqual("bonus area owner", [snap.activeCharacter, snap.run.allocatedPassiveIds], [main, ["attributes1"]]);
    expectTrue("bonus credited", snap.run.rewardsEarned.some(reward => reward.includes("Spirit")));
    expectTrue("low area remains unclear", snap.run.unclearHistory.seconds > 0);
    expectEqual("selection keeps character", (await feed(CHARACTER_SELECT)).activeCharacter, main);
  });
  await case43("0b early maps", known(63), async ({ feed }) => {
    const snap = await feed(opening, "G_Endgame_Town", mapB, skill("attributes1"), mapA, "G_Endgame_Town");
    expectEqual("two maps at 63", [snap.activeCharacter, snap.run.mapRuns.length, snap.run.allocatedPassiveIds], [main, 2, ["attributes1"]]);
    await feed(CHARACTER_SELECT);
  });
  for (const other of [null, 30]) await case43(other ? "0d trial with alt" : "0c solo trial", known(90, other), async ({ feed }) => {
    await feed(opening, mapA, slain(main));
    const snap = await feed(CHARACTER_SELECT, "HideoutFelled", "G2_13", "Sanctum_1_Foyer_1", "Sanctum_1", "G2_13", skill("attributes1"), skill("attributes2"), "HideoutFelled", skill("attributes3"));
    expectEqual("trial is attributed but unclear", [snap.characterLoaded, snap.run.unclearHistory.passives], [true, 3]);
    expectEqual("low area did not replace recent", (await feed(CHARACTER_SELECT, "HideoutFelled", skill("armour6"))).activeCharacter, main);
  });
  await case43("0e quiet map after proof", known(63), async ({ feed }) => {
    await feed(opening, mapA, slain(main));
    const snap = await feed(opening, mapB, skill("attributes1"));
    expectEqual("map without proof stays unclear", [snap.activeCharacter, snap.run.characterConfidence, snap.run.unclearHistory.passives], [main, "assumed", 1]);
  });
  await case43("1 split start with abandoned alt", known(90, 8), async ({ feed }) => {
    await feed(opening, CHARACTER_SELECT, FIRST_AREA, xp(fresh, 2), skill("melee11"));
    const second = await feed(CHARACTER_SELECT, "G1_town", "G1_2", xp(fresh, 3), skill("melee12"), "G1_3", xp(fresh, 4), skill("melee13"), "G1_4", xp(fresh, 5), slain(fresh));
    expectEqual("new character owns second session", [second.activeCharacter, second.run.characterConfidence, second.run.deathLog.length], [fresh, "confirmed", 1]);
    const third = await feed(opening, "G1_5", xp(fresh, 6), skill("melee14"));
    expectEqual("continued new start", [third.activeCharacter, third.run.level, third.run.allocatedPassiveIds.length], [fresh, 6, 4]);
  });
  await case43("2 helping a friend", known(90), async ({ feed }) => {
    const name = "Newbie";
    const s = await feed(opening, CHARACTER_SELECT, "HideoutFelled", skill("attributes1"), "G1_town", "G1_2", xp(name, 2), xp(name, 3), "G1_town", "G1_4", xp(name, 4), skill("attributes2"), slain(name), "HideoutFelled");
    expectEqual("friend cannot unlock sync", [s.activeCharacter, s.run.characterConfidence, s.run.deathLog.length, s.characterCandidates.includes(name)], [main, "assumed", 0, true]);
  });
  const evening = (feed, i) => feed(opening, "HideoutFelled", mapA, skill("attributes" + i), mapB);
  for (const mode of ["proof", "click", "build"]) await case43("3-" + mode + " first log begins in maps", {}, async ({ feed, pick, edits }) => {
    if (mode === "build") await edits("skill-0");
    for (let i = 1; i <= 3; i++) await evening(feed, i);
    await feed(opening, "HideoutFelled", mapA, slain(main), mapB, slain(main));
    const s = mode === "proof" ? await feed(opening, mapA, xp(main, 91), mapB, xp(main, 92)) : await pick(main);
    expectEqual("same-name deaths and prior play recovered", [s.run.allocatedPassiveIds.length, s.run.deathLog.length, s.run.unclearHistory.passives, s.run.unclearHistory.deaths], [3, 2, 3, 2]);
  });
  await case43("3-running click inside map", {}, async ({ feed, pick, jump }) => {
    await feed(opening, "HideoutFelled", mapA);
    jump(24 * HOUR - 18 * MINUTE);
    await feed(opening, "MapSteamingSprings", skill("attributes2"));
    const s = await pick(main);
    expectEqual("earlier stretch credited", [s.run.allocatedPassiveIds, s.run.unclearHistory.passives], [["attributes2"], 1]);
  });
  for (const mode of ["presence", "pick", "removed"]) await case43("4-" + mode + " provisional first name", {}, async ({ feed, pick, edits, ipc, disk }) => {
    for (let i = 1; i <= 3; i++) await evening(feed, i);
    const id = await edits("skill-0", "item-0");
    const holder = await feed(opening, mapB, xp(buddy, 88), mapA, xp(buddy, 89));
    expectEqual("provisional owner sees choices", holder.progress.selectedBuildId, id);
    if (mode === "presence") {
      const gate = await feed(["presence", { name: buddy, joined: true }]);
      expectEqual("gate immediately shows recovered choices", [gate.progress.selectedBuildId, gate.progress.tickedStepIds], [id, ["skill-0", "item-0"]]);
    }
    if (mode === "removed") await ipc.call("remove_character", { name: buddy });
    const s = mode === "pick" ? await pick(main) : await feed(opening, mapA, xp(main, 91), mapB, xp(main, 92));
    expectEqual("gate choices travel with first history", [s.progress.selectedBuildId, s.progress.tickedStepIds, s.progress.manualLevelOverride, s.run.unclearHistory.passives], [id, ["skill-0", "item-0"], mode === "pick" ? null : 90, mode === "pick" ? 0 : 3]);
    expectEqual("only an explicit pick leaves the holder intact", Boolean(disk().characters[buddy]?.selectedBuildId), mode === "pick");
  });
  await case43("4-chain new start ends provisional ownership", {}, async ({ feed, pick, edits, disk }) => {
    await evening(feed, 1);
    const id = await edits("skill-0");
    await feed(opening, mapA, xp(main, 91), mapB, xp(main, 92));
    await feed(CHARACTER_SELECT, FIRST_AREA, xp(fresh, 2), "G1_2", xp(fresh, 3));
    const snap = await pick(alt);
    expectEqual("later pick cannot take prior play or choices", [snap.run.allocatedPassiveIds, disk().characters[main]?.selectedBuildId], [[], id]);
  });
  await case43("5 gate after removal", {}, async ({ feed, edits, ipc, pick }) => {
    await edits("skill-0", "item-0");
    await feed(opening, mapA, xp(main, 91), mapB, xp(main, 92));
    await ipc.call("remove_character", { name: main });
    const id = await edits("skill-1");
    const s = await feed(CHARACTER_SELECT, FIRST_AREA, xp("FreshExile", 2), "G1_2", xp("FreshExile", 3));
    expectEqual("new gate choices go to fresh character", [s.progress.selectedBuildId, s.progress.tickedStepIds], [id, ["skill-1"]]);
    expectEqual("restore preserves earlier set", (await pick(main)).progress.tickedStepIds, ["skill-0", "item-0"]);
  });

  await check("cli: two live clicks return to the player and a log-only name cannot undo a later pick", async () => {
    const dir = mk("pick-order");
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [now - 180000, "session_start"],
        [now - 175000, "area", { areaId: "MapBackwash", level: 76 }],
        [now - 170000, "level_up", { name: "Ember", level: 80, className: "Witch" }],
        [now - 165000, "area", { areaId: "MapRustbowl", level: 76 }],
        [now - 160000, "level_up", { name: "Ember", level: 81, className: "Witch" }],
      ]);
      const start = await ipc.call("ingest_now");
      expectEqual("first proof is provisional", start.run.characterConfidence, "assumed");
      await ipc.call("select_character", { name: "Gale" });
      const later = Date.now() + 5000;
      writeLines(dir, [[later, "death", { name: "Ember" }]]);
      const after = await ipc.call("ingest_now");
      expectEqual("log alone cannot reverse Gale", [after.activeCharacter, after.run.characterConfidence, after.run.deathLog.length], ["Gale", "confirmed", 0]);
      await ipc.call("select_character", { name: "Frost" });
      const back = await ipc.call("select_character", { name: "Gale" });
      expectEqual("second click wins", [back.activeCharacter, back.run.characterConfidence], ["Gale", "confirmed"]);
      writeLines(dir, [[later + 1000, "passive_alloc", { id: "attributes2", name: "Attribute" }]]);
      const next = await ipc.call("ingest_now");
      expectEqual("next line follows the last click", [next.activeCharacter, next.run.allocatedPassiveIds], ["Gale", ["attributes2"]]);
    } finally {
      await ipc.close();
    }
  });

  for (const released of [false, true]) {
    await check("cli: keep edits made before first confirmation " + (released ? "on 0.1.16" : "live"), async () => {
      const dir = mk("before-name-" + released);
      writeFixture(path.dirname(dir.out), () => "");
      const ipc = new IpcClient(cli, dir.out);
      try {
        writeLines(dir, [[base, "session_start"], [base + 1000, "area", { areaId: "MapRustbowl", level: 76 }]]);
        const build = (await ipc.call("ingest_now")).builds.find(b => b.name === "Alpha Demo");
        const expected = { selectedBuildId: build.id, tickedStepIds: ["skill-0", "item-0"], atlasOverrides: { Generic: 6 }, manualLevelOverride: 95 };
        if (released) {
          fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
            ...expected, characters: {}, pinnedCharacter: null, atlasCounts: { Generic: 6 }, manualLevelSetMs: now,
          }));
        } else {
          await ipc.call("select_build", { buildId: build.id });
          for (const stepId of expected.tickedStepIds) await ipc.call("tick_step", { stepId, on: true });
          await ipc.call("set_atlas", { treeId: "Generic", delta: 6 });
          await ipc.call("set_manual_level", { level: 95 });
        }
        for (const [i, areaId] of ["MapRustbowl", "MapBackwash"].entries()) {
          if (i) writeLines(dir, [[base + 3000, "area", { areaId, level: 76 }]]);
          writeLines(dir, [[base + (2 + 2 * i) * 1000, "level_up", { name: "Valen", className: "Witch", level: 90 + i }]]);
          const snap = await ipc.call("ingest_now");
          if (i) expectEqual("first proof stays assumed", snap.run.characterConfidence, "assumed");
          for (const [k, value] of Object.entries(expected)) expectEqual(k, snap.progress[k], value);
        }
      } finally {
        await ipc.close();
      }
    });
  }

  await check("cli: an unknown lookup never takes progress from the previous assumed character", async () => {
    const dir = mk("unrecognized-level");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      characters: { North: {name: "North", level: 82} },
    }));
    writeLines(dir, [
      [base, "session_start"],
      [base + 1000, "area", {areaId: "MapBackwash", level: 76}],
      [base + 2000, "level_up", {name: "West", className: "Witch", level: 81}],
      [base + 3000, "session_start"],
      [base + 4000, "area", {areaId: "MapRustbowl", level: 75}],
      [base + 5000, "passive_alloc", {id: "attributes2", name: "Attribute"}],
      [base + 6000, "session_start"],
      [base + 7000, "area", {areaId: "MapSteamingSprings", level: 77}],
      [base + 8000, "whois", {name: "East", level: 80, className: "Monk", league: "Standard", areaId: "MapSteamingSprings"}],
    ]);
    const ipc = new IpcClient(cli, dir.out);
    try {
      const snap = await ipc.call("ingest_now");
      expectTrue("unknown whois never confirms", snap.run.characterConfidence !== "confirmed");
      expectEqual("West keeps the passive while assumed", [snap.activeCharacter, snap.run.allocatedPassiveIds], ["West", ["attributes2"]]);
      expectEqual("East is only offered", snap.characterCandidates, ["East"]);
    } finally {
      await ipc.close();
    }
  });

  await check("cli: two low levels, late presence, and an unnamed act one chain", async () => {
    const dir = mk("low-levels");
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", {areaId: "G1_1", level: 1}],
        [base + 2000, "passive_alloc", {id: "attributes1", name: "Attribute"}],
        [base + 3000, "session_start"],
        [base + 4000, "area", {areaId: "G1_2", level: 2}],
      ]);
      expectEqual("gate continues", (await ipc.call("ingest_now")).run.characterConfidence, "none");
      writeLines(dir, [[base + 5000, "level_up", {name: "East", className: "Witch", level: 2}]]);
      const named = await ipc.call("ingest_now");
      expectEqual("named on next login", named.run.allocatedPassiveIds, ["attributes1"]);
      writeLines(dir, [[base + 6000, "level_up", {name: "West", className: "Monk", level: 2}]]);
      expectEqual("two candidates", (await ipc.call("ingest_now")).run.characterConfidence, "none");
      writeLines(dir, [[base + 7000, "presence", {name: "wEsT", joined: false}]]);
      const resolved = await ipc.call("ingest_now");
      expectEqual("party member excluded, one area only", [resolved.activeCharacter, resolved.run.characterConfidence], ["East", "assumed"]);
    } finally {
      await ipc.close();
    }
  });

  await check("cli: later confirmation cannot claim a stretch shared with another candidate", async () => {
    const dir = mk("ambiguous-start");
    writeLines(dir, [
      [base, "session_start"],
      [base + 1000, "area", {areaId: "G1_1", level: 1}],
      [base + 2000, "level_up", {name: "East", className: "Witch", level: 2}],
      [base + 3000, "level_up", {name: "West", className: "Monk", level: 2}],
      [base + 4000, "passive_alloc", {id: "attributes1", name: "Attribute"}],
      [base + 5000, "session_start"],
      [base + 6000, "area", {areaId: "G1_2", level: 2}],
      [base + 7000, "level_up", {name: "East", className: "Witch", level: 3}],
      [base + 8000, "area", {areaId: "G1_3", level: 3}],
      [base + 9000, "level_up", {name: "East", className: "Witch", level: 4}],
    ]);
    const ipc = new IpcClient(cli, dir.out);
    try {
      const {run} = await ipc.call("ingest_now");
      expectEqual("later identity", [run.characterName, run.characterConfidence], ["East", "confirmed"]);
      expectEqual("claimed play", [run.stats.totalActiveSecs, run.allocatedPassiveIds], [4, []]);
    } finally {
      await ipc.close();
    }
  });

  await check("cli: a build reload and new area separate two known players without character select", async () => {
    const dir = mk("reload-switch");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "East", selectedBuildId: "east-plan", tickedStepIds: ["skill-0"],
      characters: {
        East: {name: "East", level: 2, selectedBuildId: "east-plan", tickedStepIds: ["skill-0"]},
        West: {name: "West", level: 3, selectedBuildId: "west-plan", tickedStepIds: ["skill-1"]},
      },
    }));
    writeLines(dir, [
      [base, "session_start"],
      [base + 1000, "area", {areaId: "G1_1", level: 1}],
      [base + 2000, "level_up", {name: "East", className: "Witch", level: 2}],
      [base + 3000, "passive_alloc", {id: "attributes1", name: "Attribute"}],
      [base + 5000, "build", {name: "West.build"}],
      [base + 6000, "area", {areaId: "G1_2", level: 2}],
      [base + 8000, "level_up", {name: "WEST", className: "Monk", level: 3}],
      [base + 9000, "death", {name: "West"}],
      [base + 10000, "passive_alloc", {id: "attributes2", name: "Attribute"}],
    ]);
    const ipc = new IpcClient(cli, dir.out);
    try {
      const snap = await ipc.call("ingest_now");
      expectEqual("canonical character", snap.activeCharacter, "West");
      expectEqual("own passive", snap.run.allocatedPassiveIds, ["attributes2"]);
      expectEqual("own death", snap.run.deathLog.length, 1);
      expectEqual("own time", snap.run.stats.totalActiveSecs, 5);
      expectEqual("incoming ticks", snap.progress.tickedStepIds, ["skill-1"]);
      expectEqual("outgoing ticks", snap.progress.characters.East.tickedStepIds, ["skill-0"]);
      writeLines(dir, [[base + 11000, "death", {name: "East"}]]);
      const split = await ipc.call("ingest_now");
      expectEqual("second name keeps own death", [split.activeCharacter, split.run.deathLog.length], ["East", 1]);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 0]: new G1_1 char, existing alt, and partner death never freeze on old pin", async () => {
    const dir = mk("cf2-owner0");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile", pickedCharacters: ["MainExile"],
      characters: { MainExile: { name: "MainExile", className: "Ranger", level: 91, areaName: "Backwash", lastSeenMs: base } },
    }));
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "MapBackwash", level: 76 }],
        [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
        [base + 420_000, "session_start"],
        [base + 421_000, "area", { areaId: "G1_1", level: 1 }],
      ]);
      await ipc.call("ingest_now");
      let snap = await ipc.call("app_state");
      expectEqual("owner0 gate on G1_1", snap.run.characterConfidence, "none");

      writeLines(dir, [
        [base + 422_000, "level_up", { name: "NewAlt", className: "Witch", level: 2 }],
        [base + 425_000, "area", { areaId: "G1_town", level: 1 }],
        [base + 426_000, "area", { areaId: "G1_2", level: 2 }],
      ]);
      await ipc.call("ingest_now");
      snap = await ipc.call("app_state");
      expectEqual("owner0 NewAlt active", snap.activeCharacter, "NewAlt");
      expectEqual("owner0 one level is provisional", snap.run.characterConfidence, "assumed");
      const edited = await ipc.call("set_manual_level", { level: 3 });
      expectEqual("editing a provisional profile cannot confirm it", edited.run.characterConfidence, "assumed");
      expectEqual("owner0 NewAlt area G1_2", snap.run.areaId, "G1_2");
      expectEqual("owner0 NewAlt level 2", snap.run.level, 2);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 1]: unknown partner leveling/dying in two maps never takes session or pins", async () => {
    const dir = mk("cf2-owner1");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile", pickedCharacters: ["MainExile"],
      characters: { MainExile: { name: "MainExile", className: "Ranger", level: 91, lastSeenMs: base } },
    }));
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
        [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
        [base + 100_000, "session_start"],
        [base + 101_000, "area", { areaId: "MapBackwash", level: 76 }],
        [base + 102_000, "death", { name: "Stranger" }],
        [base + 103_000, "passive_alloc", { id: "attributes2", name: "Attribute" }],
        [base + 104_000, "area", { areaId: "MapSteamingSprings", level: 77 }],
        [base + 105_000, "level_up", { name: "Stranger", className: "Monk", level: 70 }],
      ]);
      await ipc.call("ingest_now");
      const snap = await ipc.call("app_state");
      expectEqual("owner1 stays MainExile", snap.activeCharacter, "MainExile");
      expectEqual("owner1 stays assumed", snap.run.characterConfidence, "assumed");
      expectEqual("owner1 keeps attributes2", snap.run.allocatedPassiveIds, ["attributes2"]);
      expectEqual("owner1 Stranger not in characters", snap.characters.some((c) => c.name === "Stranger"), false);
      expectEqual("owner1 Stranger not pinned", snap.progress.pinnedCharacter, "MainExile");
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 2 & data 0]: closed-game pick does not claim finished session; look-at pick uses view override", async () => {
    const dir = mk("cf2-owner2");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      characters: {
        MainExile: { name: "MainExile", className: "Ranger", level: 91, lastSeenMs: base },
        AltExile: { name: "AltExile", className: "Witch", level: 23, lastSeenMs: base - 10_000 },
      },
    }));
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "G2_4_1", level: 22 }],
        [base + 2000, "level_up", { name: "AltExile", className: "Witch", level: 23 }],
        [base + 100_000, "session_start"],
        [base + 101_000, "area", { areaId: "MapRustbowl", level: 75 }],
        [base + 102_000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
        [base + 103_000, "passive_alloc", { id: "attributes1", name: "Attribute" }],
        [base + 104_000, "death", { name: "MainExile" }],
        [base + 105_000, "closing"],
      ]);
      await ipc.call("ingest_now");
      const afterPick = await ipc.call("select_character", { name: "AltExile" });
      expectTrue("closing the game is distinct from losing focus", afterPick.run.gameClosed);
      expectEqual("owner2 closed-game pick opens the requested profile", [afterPick.activeCharacter, afterPick.run.characterConfidence], ["AltExile", "assumed"]);
      expectEqual("owner2 finished passive stays off AltExile", afterPick.run.allocatedPassiveIds, []);
      expectEqual("owner2 finished death stays off AltExile", afterPick.run.deathLog.length, 0);

      const live = Date.now() - 10_000;
      writeLines(dir, [
        [live, "session_start"],
        [live + 1000, "area", { areaId: "G2_5_1", level: 23 }],
        [live + 2000, "level_up", { name: "AltExile", className: "Witch", level: 24 }],
        [live + 3000, "passive_alloc", { id: "attributes3", name: "Attribute" }],
      ]);
      await ipc.call("ingest_now");
      const viewSnap = await ipc.call("select_character", { name: "MainExile" });
      expectEqual("new session clears the closed flag", viewSnap.run.gameClosed, false);
      expectEqual("owner2 view override shows MainExile", viewSnap.activeCharacter, "MainExile");
      expectEqual("owner2 view override is assumed", viewSnap.run.characterConfidence, "assumed");
      expectEqual("owner2 view override excludes AltExile passive", viewSnap.run.allocatedPassiveIds, ["attributes1"]);
      expectEqual("owner2 view override excludes AltExile area", viewSnap.run.areaId, "MapRustbowl");
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 3]: process events in foreign session reset focus, session clock, and patch", async () => {
    const dir = mk("cf2-owner3");
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
        [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
        [base + 3_600_000, "closing"],
        [base + 7_200_000, "session_start"],
        [base + 7_201_000, "patch", { version: "1.0.3" }],
        [base + 7_202_000, "focus", { focused: true }],
        [base + 7_203_000, "area", { areaId: "G2_4_1", level: 22 }],
        [base + 7_204_000, "level_up", { name: "AltExile", className: "Witch", level: 30 }],
        [base + 7_210_000, "area", { areaId: CHARACTER_SELECT, level: 1 }],
        [base + 7_211_000, "area", { areaId: "MapBackwash", level: 76 }],
        [base + 7_271_000, "level_up", { name: "MainExile", className: "Ranger", level: 92 }],
      ]);
      await ipc.call("ingest_now");
      const snap = await ipc.call("app_state");
      expectEqual("owner3 gameFocused restored", snap.run.gameFocused, true);
      expectEqual("owner3 patch updated", snap.run.patch, "1.0.3");
      expectTrue("owner3 sessionSecs reset (not 3600+)", snap.run.sessionSecs < 120);
      expectEqual("owner3 areaSecs measured", snap.run.areaSecs, 60);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 4]: G1_1 mule falls back to previous owner in maps and counts Atlas across all league sessions", async () => {
    const dir = mk("cf2-owner4");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile", pickedCharacters: ["MainExile"],
      characters: { MainExile: { name: "MainExile", className: "Ranger", level: 91, lastSeenMs: base } },
    }));
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
        [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
        [base + 10_000, "session_start"],
        [base + 11_000, "area", { areaId: "G1_1", level: 1 }],
        [base + 20_000, "session_start"],
        [base + 21_000, "area", { areaId: "MapBackwash", level: 76 }],
        [base + 22_000, "passive_alloc", { id: "attributes1", name: "Attribute" }],
        [base + 23_000, "atlas_points", { count: 2 }],
        [base + 24_000, "passive_alloc", { id: "AtlasDeliriumNotable1", name: "Delirium" }],
        [base + 30_000, "session_start"],
        [base + 31_000, "area", { areaId: "MapSteamingSprings", level: 77 }],
        [base + 32_000, "death", { name: "MainExile" }],
      ]);
      await ipc.call("ingest_now");
      const snap = await ipc.call("app_state");
      expectEqual("owner4 MainExile recovers attributes1", snap.allocatedPassiveGraphIds, [3251]);
      expectEqual("owner4 Generic Atlas points counted", snap.run.autoAtlasCounts.Generic, 2);
      expectEqual("owner4 Delirium Atlas notable counted", snap.run.autoAtlasCounts.Delirium, 1);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 5]: removing AltExile keeps its sessions off MainExile and preserves saved data", async () => {
    const dir = mk("cf2-owner5");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: "MainExile",
      characters: {
        MainExile: { name: "MainExile", className: "Ranger", level: 91, lastSeenMs: base },
        AltExile: { name: "AltExile", className: "Witch", level: 23, lastSeenMs: base + 5000 },
      },
    }));
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
        [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
        [base + 10_000, "session_start"],
        [base + 11_000, "area", { areaId: "G2_4_1", level: 22 }],
        [base + 12_000, "level_up", { name: "AltExile", className: "Witch", level: 23 }],
        [base + 13_000, "passive_alloc", { id: "attributes2", name: "Attribute" }],
        [base + 14_000, "death", { name: "AltExile" }],
        [base + 20_000, "session_start"],
        [base + 21_000, "area", { areaId: "MapBackwash", level: 76 }],
        [base + 22_000, "level_up", { name: "MainExile", className: "Ranger", level: 92 }],
      ]);
      await ipc.call("ingest_now");
      const snap = await ipc.call("remove_character", { name: "AltExile" });
      expectEqual("owner5 AltExile passive never moves to MainExile", snap.run.allocatedPassiveIds, []);
      expectEqual("owner5 AltExile area never moves to MainExile", snap.run.visitedAreas.includes("G2_4_1"), false);
      expectEqual("owner5 AltExile hidden from list", snap.characters.some((c) => c.name === "AltExile"), false);
      expectEqual("owner5 AltExile saved profile preserved", "AltExile" in snap.progress.characters, true);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [owner 6]: leading unnamed sessions backfill identically on incremental and full read", async () => {
    const dir = mk("cf2-owner6-inc");
    const fullDir = mk("cf2-owner6-full");
    const lines = [
      [base, "area", { areaId: "MapRustbowl", level: 75 }],
      [base + 1000, "passive_alloc", { id: "attributes1", name: "Attribute" }],
      [base + 10_000, "session_start"],
      [base + 11_000, "area", { areaId: "MapBackwash", level: 76 }],
      [base + 12_000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
      [base + 20_000, "session_start"],
      [base + 21_000, "area", { areaId: "G2_4_1", level: 22 }],
      [base + 22_000, "level_up", { name: "AltExile", className: "Witch", level: 23 }],
      [base + 23_000, "passive_alloc", { id: "attributes2", name: "Attribute" }],
    ];
    writeLines(dir, lines.slice(0, 3));
    writeLines(fullDir, lines);
    const inc = new IpcClient(cli, dir.out);
    const full = new IpcClient(cli, fullDir.out);
    try {
      await inc.call("ingest_now");
      writeLines(dir, lines.slice(3));
      await inc.call("ingest_now");
      const incSnap = await inc.call("app_state");
      await full.call("ingest_now");
      const fullSnap = await full.call("app_state");
      expectEqual("owner6 inc and full agree", differences(normalizeSnapshotForCompare(incSnap), normalizeSnapshotForCompare(fullSnap))
        .filter(d => !d.startsWith("settings.") && !d.startsWith("health.clientLogPath")), []);
    } finally {
      await inc.close();
      await full.close();
    }
  });

  await check("C-FINDINGS-2 [data 1]: edits made while assumed with null pin survive confirmation", async () => {
    const dir = mk("cf2-data1");
    fs.writeFileSync(path.join(dir.out, "progress.json"), JSON.stringify({
      pinnedCharacter: null,
      characters: {
        MainExile: { name: "MainExile", className: "Ranger", level: 91, lastSeenMs: base, atlasCounts: { Generic: 4 } },
      },
    }));
    const ipc = new IpcClient(cli, dir.out);
    try {
      writeLines(dir, [
        [base, "session_start"],
        [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
      ]);
      await ipc.call("ingest_now");
      await ipc.call("set_manual_level", { level: 97 });
      await ipc.call("set_atlas", { treeId: "Generic", delta: 2 });
      writeLines(dir, [[base + 2000, "death", { name: "MainExile" }]]);
      await ipc.call("ingest_now");
      const snap = await ipc.call("app_state");
      expectEqual("data1 manual level survived", snap.progress.manualLevelOverride, 97);
      expectEqual("data1 atlas override survived", snap.progress.atlasOverrides.Generic, 6);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [data 4]: exported vetting-report.json survives status, restart, and new partner lines", async () => {
    const dir = mk("cf2-data4");
    writeLines(dir, [
      [base, "session_start"],
      [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
      [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 91 }],
      [base + 3000, "unmatched", { text: "Area modifier value 42 applied." }],
    ]);
    const reportFile = path.join(dir.out, "vetting-report.json");
    let ipc = new IpcClient(cli, dir.out);
    try {
      await ipc.call("ingest_now");
      await ipc.call("export_vetting_report");
      expectEqual("data4 report exists after export", fs.existsSync(reportFile), true);
      expectEqual("data4 report marked redacted", JSON.parse(fs.readFileSync(reportFile, "utf8")).redacted, true);
    } finally {
      await ipc.close();
    }
    ipc = new IpcClient(cli, dir.out);
    try {
      await ipc.call("app_state");
      expectEqual("data4 report survives restart", fs.existsSync(reportFile), true);
      writeLines(dir, [[base + 4000, "presence", { name: "NewPartner", joined: true }]]);
      await ipc.call("ingest_now");
      expectEqual("data4 report survives mid-session cleanup", fs.existsSync(reportFile), true);
    } finally {
      await ipc.close();
    }
  });

  await check("C-FINDINGS-2 [data 5]: own character chat message does not hide or freeze character summary", async () => {
    const dir = mk("cf2-data5");
    writeLines(dir, [
      [base, "session_start"],
      [base + 1000, "area", { areaId: "MapRustbowl", level: 75 }],
      [base + 2000, "level_up", { name: "MainExile", className: "Ranger", level: 81 }],
      [base + 3000, "chat", { channel: "%", sender: "MainExile", text: "ready when you are" }],
      [base + 4000, "area", { areaId: "MapBackwash", level: 76 }],
      [base + 5000, "level_up", { name: "MainExile", className: "Ranger", level: 83 }],
    ]);
    const ipc = new IpcClient(cli, dir.out);
    try {
      await ipc.call("ingest_now");
      const snap = await ipc.call("app_state");
      const main = snap.characters.find((c) => c.name === "MainExile");
      expectTrue("data5 MainExile still in characters", main != null);
      expectEqual("data5 MainExile level updated to 83", main.level, 83);
    } finally {
      await ipc.close();
    }
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "200" },
      seed: { type: "string", default: "1" },
      jobs: { type: "string", default: String(Math.min(8, os.cpus().length)) },
      cli: { type: "string" },
      beta: { type: "string" },
      group: { type: "string" },
      cases: { type: "boolean", default: false },
      "no-shrink": { type: "boolean", default: false },
    },
    strict: true,
  });
  const runs = Number(values.runs);
  const baseSeed = Number(values.seed);
  const jobs = Math.min(8, Math.max(1, Number(values.jobs)));
  const cli = values.cli
    ? path.resolve(values.cli)
    : path.resolve(import.meta.dirname, "..", "target", "debug", process.platform === "win32" ? "wayofexile.exe" : "wayofexile");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "woex-sim-"));
  const started = performance.now();
  try {
    let caseFailed = 0;
    if (values.cases) {
      const check = async (name, fn) => {
        try {
          await fn();
          process.stdout.write(`ok   ${name}\n`);
        } catch (err) {
          caseFailed += 1;
          process.stdout.write(`FAIL ${name}\n     ${String(err.message ?? err).replace(/\n/g, "\n     ")}\n`);
        }
      };
      const expectEqual = (what, saw, want) => {
        if (JSON.stringify(saw) !== JSON.stringify(want)) {
          throw new Error(`${what}: expected ${JSON.stringify(want)}, saw ${JSON.stringify(saw)}`);
        }
      };
      const expectTrue = (what, saw) => {
        if (!saw) throw new Error(`${what}: expected truthy, saw ${JSON.stringify(saw)}`);
      };
      await cFindings2Checks({ root: tmpRoot, cli, check, expectEqual, expectTrue });
    }
    const seeds = runs > 0 ? Array.from({ length: runs }, (_, i) => baseSeed + i) : [];
    const res = await runPool({ cli, seeds, jobs, onlyGroup: values.group, tmpRoot, beta: values.beta });
    const elapsed = Math.round(performance.now() - started);
    console.log("sim", res.total, "logs", res.distinct, "distinct", res.failed, "failed", elapsed, "ms");
    for (const [name, row] of [...res.byGroup].sort()) console.log(name, JSON.stringify(row));
    process.exitCode = (res.failed || caseFailed) ? 1 : 0;
    if (values.beta) return;
    const weeks = [...res.byGroup].filter(([name]) => name.startsWith("week")).map(([, row]) => row);
    console.log("weeks", weeks.reduce((n, row) => n + row.total, 0), "sessions compared", weeks.reduce((n, row) => n + row.sessions, 0));
    const rows = [...res.byGroup.values()];
    const sum = key => rows.reduce((total, row) => total + row[key], 0);
    console.log("gates with known character outside a new start", sum("knownGates"), "of", sum("knownSessions"));
    if (sum("partySessions")) console.log("interruptions per 100 party sessions", (100 * sum("partyQuestions") / sum("partySessions")).toFixed(2));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("session-owner-sim.mjs")) {
  await main();
}
