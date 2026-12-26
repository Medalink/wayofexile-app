# Way of Exile IPC and Data Contract

Single source of truth for types shared across `crates/wayofexile-core`, `app/src/`, and `app/ui/`. All JSON payloads over Tauri IPC use `camelCase` field names unless noted as raw file schemas.

## On-disk layout (`<data>` directory)

Isolated under `WAYOFEXILE_HOME` when set, next to the exe when portable (`settings.json` beside exe), otherwise `%APPDATA%\com.wayofexile.desktop\settings.json` and `Documents\Way of Exile\out\`.

Each actor owns its own file (no mixed writes):

- `settings.json`: `Settings` (game dir, docs dir, pob2 dir, `pobRuntimeDir`, data dir, watch on/off, clipboard grading on/off, update track, window placement, `upload` config).
- `tail-state.json`: `TailState` (`logPath`, `byteOffset`, `fileLen`, `lastLineTs`, `lastLineText`).
- `journal.jsonl`: Append-only newline-delimited `LogEvent` records (privacy-clean: never stores global `#` or trade `$` chat or server IPs). Local party (`%`), guild (`&`), and whisper (`@From` / `@To`) chat messages stay strictly on this machine, are excluded from `vetting.jsonl` and `vetting-report.json`, and are never uploaded. Other players' names appear only in level-up, death, `/whois`, joined/left-the-area, and local chat records, stay on this machine, and are never uploaded.
- `vetting.jsonl`: Append-only `VettingEntry` records (matched gameplay signal categories + unmatched `: ` system lines for beta testing on new patches; all chat channels and instance server lines are excluded).
- `upload-state.json`: `UploadState` (`server`, `installId`, `token`, `linked`, `accountName`, `lastPayloadHash`, `lastSyncMs`, `totalUploads`, `log`; credentials clear automatically when switching servers and `token` is never returned over IPC).
- `progress.json`: `ProgressState` (`selectedBuildId`, `pinnedCharacter`, `tickedStepIds`, `untickedSteps`, `claimedBonuses`, `atlasCounts`, `atlasOverrides`, `manualLevelOverride`, `recentKeys`, `friends`, `guilds`).
- `overlay.json`: `OverlayConfig` (`visible`, `editMode`, `opacity`, `snapGrid`, `widgets` map of `id -> { enabled, x, y, width, ignoreClicks, autoFit }`, `layout`, `fittedHeight`, `revision`). `revision` increments on every write and never goes back while the app runs, even when the file is deleted or reset (values sent in through `set_overlay_config` are ignored). Windows ignore an overlay config from `wayofexile:state`, `wayofexile:overlay` or `app_state` whose `revision` is not newer than the one they hold, and a command's own reply whose `revision` is older. `x`/`y` are screen percentages of each widget's anchor: top-left for most, bottom-centre for `xp` and `xprisk`, bottom-left for `gems`, bottom-right for `gear`, top-right for `vendor` and `passive`. No default position sits in the middle of the screen (25–75% across, 15–85% down). `xprisk` aligns over PoE2's bottom-center 20-segment XP bar (19 ticks at 5% intervals) and shows only during endgame combat or in edit mode. When `xprisk.autoFit` is `true` or absent (migrating older saved positions once to automatic only in fullscreen, borderless, or when `poe2_production_Config.ini` cannot be read, and keeping windowed placements smaller than the primary monitor with `autoFit: false`, without moving other widgets), the UI derives, from `app/ui/xp-bar.json`, its centre (`50%` shifted `-1.11 / 1440` × height, clamped to screen bounds), width (`1910 / 1440` × height, capped to screen width), vertical centre (`11 / 1440` × height above the bottom edge), and bar height (`7 / 1440` × height, independent of `fontScale`) from the overlay window's logical screen size (`overlayScreen` on `AppSnapshot` in the settings preview, `window.innerWidth`/`innerHeight` in `overlay.html`). `xprisk` is exempt from snap-to-grid during moves and resizes; all widgets require 4 px of travel before a drag starts. Moving `xprisk` from automatic stores only `x`, `y`, and `autoFit: false` (no `width`); resizing or moving the width slider stores `width` and `autoFit: false`; **Fit to game bar** restores `autoFit: true`. When `overlayScreen` is absent and `xprisk` is automatic, the width slider is disabled and does not save a guess. `passive` (the next passive after a level-up: the last three nodes on your path and the next one, held 10 s after it lands) `bonus` (the campaign bonus when you enter its zone, held 20 s) and `trial` (open Trials of Ascendancy when an unascended character enters town, held 20 s) show only during their moment, or in edit mode. A level-up also animates the newly due gems and gear into the `gems` and `gear` strips. `gems`, `gear`, `item` and `vendor` take clicks by default; the `vendor` widget is a Copy Regex button shown in town. When `layout` is below the current layout (4), loading resets every widget's position to the defaults (keeping `xprisk` on automatic fit), keeps its on/off and click settings, and drops widgets that no longer exist. The first time the overlay is shown and `fittedHeight` is null, the app sets `fontScale` from the screen height (1440 logical px = 100%, rounded to 5, clamped to 75–150) and records that height in `fittedHeight`; it never refits after that. The height comes from `[DISPLAY] resolution_height` in `poe2_production_Config.ini` (divided by the Windows display scale) when the game is not in borderless windowed mode, otherwise from the primary monitor. A `fontScale` other than 100 counts as the player's own choice and is kept. `hotkeys` holds four optional global chords (`toggleOverlay`, `toggleEdit`, `copyVendor`, `readXp`), all off by default; a file without `readXp` loads with it off. Hotkeys are never registered with Windows in an isolated home (`WAYOFEXILE_HOME` or `--home`); there only the app's own hotkey message loop runs, so e2e can post `WM_HOTKEY` to it. A `WM_HOTKEY` for a chord that is switched off is ignored. Pressing `readXp` reads the XP bar once: only when the window in front has class `POEWindowClass`, title `Path of Exile 2` and an image name starting with `PathOfExile` and ending in `.exe` (in an isolated home, the topmost visible window of another process on the app's desktop stands in for the foreground window). It reads the log up to date, needs a known character below level 100, copies one thin strip of the screen around the XP bar (`app/ui/xp-bar.json` holds the bar geometry shared by the `xprisk` widget and the reader) into memory, finds the 19 dividers (as dark grooves 3 to 7 px above the bottom edge at 1440 high, below the `xprisk` track and tag at their automatic position; it tries the lowest groove row, then both rows, then the upper one) and the end of the gold fill, drops the pixels, reads the log again and stops if the level or death count changed, and saves the percentage through `set_experience` for the shown character and level. A black picture (exclusive fullscreen), a missing divider comb, a full bar or an unclear fill changes nothing. `health.xpBarReads` counts captures since the app started.
- `death-causes.json`: Per-character map of death `tsMs` strings to player-chosen damage causes (`"physical" | "fire" | "cold" | "lightning" | "chaos" | "unsure"`). Owned separately from `progress.json`.
- `art/`: Optional local icon overrides read before the bundled game-extracted WebP icons in `app/ui/art/icons/`. Dark-masked zone banners live in `app/ui/art/zones/`; passive tree data and art are bundled in `app/ui/art/tree/` (`data.json`, `atlas.json`, WebP sheets) and read by the UI directly.
- `builds/`: Imported builds (`.xml` PoB2 exports, `.build` Build Planner files, `.maxroll.json` Maxroll profiles) plus `cache/` (24h local cache for fetched Maxroll guides/planners, `poe.ninja` characters/PoBs, and `pobb.in` pastes).
- `snapshots/`: Per-character raw PoB2 XML snapshots (`<short_hash(char_key)>.xml`) saved on character import/refresh for real PoB2 calculations and deleted on unlink, character removal, or progress reset.
- `snapshot-history/<short_hash(char_key)>/`: every character snapshot ever loaded, kept on this PC and never uploaded. Each save (pasted code or XML, link load, Refresh, automatic refresh, accepted local PoB2 file) adds `<order>-<xmlHash>.json` (a `SnapshotHistoryEntry`) and `<same>.xml.gz` (the full PoB2 XML, gzip) for the character the snapshot is stored under, so waiting-mode (`_default`) snapshots that name their character land in that character's history. `<order>` is one more than the highest order in the folder, so a new entry always sorts after the existing ones whatever the clock says; `loadedTsMs` keeps the real load time. A save whose trimmed XML hashes the same as the snapshot in use (or, with none in use, the newest entry) adds nothing; it only sets that entry's `pageUrl` when the load brings a link, and never clears it. Entries are looked up by the hash in their file name. Each entry file is read on its own, so a damaged file loses only its own entry. If the entry cannot be written the load is refused with a message naming the folder and nothing else changes. `start-calc.json` holds the XML hash with PoB2 version and how often the app start tried to calculate missing numbers for them; after two tries no start tries again until either changes. Nothing deletes history: not Clear, not a newer paste, not hiding or switching characters, not Reset local progress. On the first start with history, and before any save for a character without entries, the snapshot loaded at that moment becomes the first entry dated with its own `fetchedTsMs` and origin `before_history` (or `link` / `local_file`). `SnapshotHistoryEntry`: `id`, `character` (the key), `loadedTsMs`, `origin` (`code`, `xml`, `link`, `refresh`, `auto_refresh`, `local_file`, `before_history`), `pageUrl`, `xmlHash`, `characterName`, `level`, `className`, `ascendancy`, `league`, `calc` (`null` until PoB2 has calculated that XML with the default settings, then `{ options: PobCalcOptions, summary: PobCalcSummary }`). Only results requested with the default settings (no skill group, weapon set or boss setting) are kept, attached to the newest entry with the hash of the XML they were calculated from, even when a newer snapshot was loaded while they ran. Results from the advisor's plain summary and from a saved Advisor page count when their settings are the defaults. When the shown result used other settings and the entry has no numbers yet, one more calculation with the default settings runs in the background on the same worker after it, without changing the shown numbers or the player's choices. At start, if the shown character's current entry has no numbers and a PoB2 runtime is installed, one background calculation runs; otherwise nothing is calculated at start.
- `pob-runtime/`: Optional headless Path of Building 2 runtime installed on demand by `install_pob_runtime` (`Launch.lua`, `GameVersions.lua`, `manifest.xml`, `lua51.dll`, `lua-utf8.dll`, and `.lua`/`.json` files under `lua/`, `Classes/`, `Data/`, `Modules/`, `TreeData/`).

## Game data (`GameData` embedded in `wayofexile-core`)

`get_game_data() -> GameDataView` returns:
- `patch: string`
- `xp: number[]` (100 entries, index 0 = level 1 cumulative XP)
- `towns: Record<string, string>`
- `hideout: string`
- `atlasFrom: number` (65)
- `atlas: { id, name, notables }[]`
- `parts: { name, note, from, to, artKey?, acts: number[], linear: boolean }[]`: `acts` lists the game act numbers (`WorldAreas.Act`) shown in that part, `linear` marks acts played zone by zone in order; endgame parts start at `atlasFrom`
- `stops: { id, kind, name, level, group, artKey?, waypoint, reward?, choices: string[], boss?, trial, quest: string[] }[]` (`choices` lists a campaign bonus's options when the player picks one, empty otherwise)

## Snapshot (`AppSnapshot`, returned by `app_state` and emitted on `wayofexile:state`)

Each window ignores snapshots with a lower `sequence` than its current state. The counter starts before reading each snapshot. Overlay edits and their replies also use `overlay.revision` because they can arrive without a snapshot.

The running or last session determines character confidence. Only a confirmed identity can sync. A pick, a linked profile or saved choices establish a known name. A pin alone is insufficient. A known player's level-up or death confirms the session. When nobody known fits, two level-ups by one candidate in different play areas can establish the player. Deaths alone cannot establish a new name. Names seen joining or leaving the party cannot own a stretch.

The last pick wins even between log lines. A switch during play carries the current area, map and focus across the cut. Character select counts focused time up to the switch under the 30-minute gap rule. Restarting the game resets the clock. Returning to the same map ID and seed resumes that run. A removed name seen in the current session can appear in `characterCandidates` for restoration through `select_character`.

`unclearHistory` counts included stretches that also fit another known character and unnamed stretches attributed to the first proven player. `possibleHistory` counts the converse, stretches credited to another character that could fit this one. Seconds measure focused play. Maps count starts, areas count first visits and passives count character allocations and refunds. Neither field changes the sync decision. With an unknown league, `unclearAtlasCounts` reports the other characters' held notables by tree.

```json
{
  "sequence": 1,
  "characterCandidates": ["names offered for selection without claiming their sessions"],
  "settings": {
    "gameDir": "string | null",
    "docsDir": "string | null",
    "pobDir": "string | null",
    "pobRuntimeDir": "string | null",
    "dataDir": "string",
    "watch": true,
    "clipboardGrade": true,
    "autoSelectBuild": true,
    "track": "beta | release | null",
    "upload": {
      "enabled": false,
      "server": "",
      "groups": { "sessions": true, "areas": true, "levels": true, "deaths": true, "rewards": true, "builds": false, "gear": false }
    }
  },
  "health": {
    "clientLogFound": true,
    "clientLogPath": "string | null",
    "dialogueToChatOn": true,
    "configIniFound": true,
    "configFilterId": "string | null",
    "localFilters": ["NeverSink.filter"],
    "buildCount": 2,
    "pobCount": 5,
    "artPackCount": 0,
    "watching": true,
    "lastReadTsMs": 0,
    "hotkeyErrors": {},
    "xpBarReads": 0,
    "openedPages": ["https://poe.ninja/..."]
  },
  "run": {
    "hasRealEvents": true,
    "characterConfidence": "confirmed | assumed | none",
    "ownerReason": "knownEvent | safeWhois | pick | viewing | newCharacter | corroborated | previous | conflict | none",
    "gameClosed": false,
    "atlasUncertain": true,
    "unclearAtlasCounts": { "Delirium": 3 },
    "unclearHistory": { "sessions": 1, "seconds": 345, "maps": 2, "areas": 1, "deaths": 0, "passives": 1 },
    "possibleHistory": { "sessions": 0, "seconds": 0, "maps": 0, "areas": 0, "deaths": 0, "passives": 0 },
    "patch": "0.5.5h",
    "characterName": "string | null (null when characterConfidence is none)",
    "characterClass": "string | null (null when characterConfidence is none)",
    "level": "number | null (null when characterConfidence is none)",
    "levelSource": "log | manual | unknown",
    "areaId": "G1_12",
    "areaName": "Freythorn",
    "areaLevel": "number | null",
    "areaPart": "string | null",
    "areaArtKey": "string | null",
    "visitedAreas": ["G1_1", "G1_2"],
    "inTown": false,
    "gameFocused": true,
    "xpPerHour": "number | null",
    "xpRateMeasured": false,
    "experienceReading": "null | { level, percent, tsMs, activeMs, levelDeaths }",
    "experienceAgeSecs": "number | null",
    "ttlSecs": "number | null",
    "projectedXpInLevel": "number | null",
    "xpNeededInLevel": "number | null",
    "safeRangeMin": "number | null",
    "safeRangeMax": "number | null",
    "xpPenaltyPct": "number | null",
    "sessionSecs": 11040,
    "areaSecs": 185,
    "loadSecs": 34.2,
    "deaths": "number | null",
    "xpLostTotal": 0,
    "xpLostPctTotal": 0,
    "xpLostSession": 0,
    "xpLostPctSession": 0,
    "xpLostLevel": 0,
    "xpLostPctLevel": 0,
    "deathXpPenaltyPct": 0,
    "deathLog": [
      {
        "tsMs": 1700000000000,
        "occurrence": 0,
        "ts": "19:12:04",
        "level": 86,
        "areaId": "MapRustbowl",
        "areaName": "Rustbowl",
        "areaLevel": 75,
        "secsInArea": 92,
        "secsSincePrevDeath": 640,
        "xpLost": 0,
        "xpLostPct": 10,
        "cause": "physical | fire | cold | lightning | chaos | unsure | null"
      }
    ],
    "deathCauses": { "physical": 1 },
    "snapshotOffer": { "path": "string", "savedTsMs": 1700000000000, "level": 86, "size": 124567 },
    "levelTimes": [{ "level": 1, "secs": 420, "deaths": 0, "xpLost": 0, "xpLostPct": 0, "done": true }],
    "buildLoadedName": "string | null",
    "filterLoadedId": "string | null",
    "filterLoadedOk": true,
    "rewardsEarned": ["+10% Cold Resistance"],
    "autoAtlasCounts": { "Generic": 2 },
    "campaignBonuses": [
      { "stopId": "G1_2", "group": "Act 1", "areaName": "Clearfell", "level": 2, "reward": "+10% Cold Resistance", "boss": "Beira of the Rotten Pack", "status": "earned | missed | upcoming", "autoDetected": true, "chosen": "string | undefined" }
    ],
    "ascensionTrials": [
      { "stopId": "G2_13", "areaName": "Trial of the Sekhemas", "group": "Act 2", "level": 22 }
    ],
    "party": [
      { "name": "string", "class": "string | null", "level": "number | null", "deaths": 0, "inArea": true, "lastSeenTs": "19:06:02", "guildTag": "string | null" }
    ],
    "chatMessages": [
      { "tsMs": 0, "ts": "19:06:05", "channel": "party | guild | whisper", "sender": "string", "guildTag": "string | null", "text": "string", "outgoing": false, "links": ["https://pobb.in/..."] }
    ],
    "mapRuns": [
      { "areaId": "MapRustbowl", "areaName": "Rustbowl", "areaLevel": 75, "tier": 11, "startedTs": "19:10:00", "secs": 184, "deaths": 0, "xpLost": 0, "xpLostPct": 0, "portals": 2, "active": true }
    ],
    "mapsCompleted": 3,
    "mapAvgSecs": "number | null",
    "stats": {
      "league": "string | null",
      "kills": "number | null",
      "sessionKills": "number | null",
      "playedText": "string | null",
      "monstersRemaining": "number | null",
      "sessionCount": 1,
      "totalActiveSecs": 11040,
      "levelsGainedSession": 3,
      "sessionCombatSecs": 8400,
      "sessionTownSecs": 2640,
      "sessionUnfocusedSecs": 300,
      "loadCount": 12,
      "loadAvgSecs": 2.85,
      "loadMaxSecs": 6.4,
      "loadMaxArea": "string | null",
      "deathXpAtRisk": 0,
      "deathFarmingSecsLost": "number | null",
      "secsSinceLastDeath": "number | null",
      "deadliestArea": { "areaName": "Rustbowl", "deaths": 2, "xpLost": 15300 },
      "sessionMapsCompleted": 3,
      "mapsPerHour": 12.5,
      "mapFastestSecs": 140,
      "mapSlowestSecs": 240,
      "mapAvgTier": 11.0,
      "mapTotalPortals": 5,
      "mapDeathlessStreak": 1,
      "mapBestDeathlessStreak": 2,
      "actSplits": [{ "name": "Act 1", "secs": 1800, "deaths": 0, "areasVisited": 12, "areasTotal": 14, "active": false }]
    },
    "allocatedPassiveIds": ["energy_shield15"],
    "recentLog": [{ "ts": "19:04:18", "kind": "area", "text": "Generating level 11 area \"G1_12\"" }]
  },
  "builds": [
    { "id": "path-hash", "path": "string", "name": "string", "author": "string", "format": "build | pob2 | maxroll", "ascendancy": "string", "skillCount": 11, "itemCount": 13, "passiveCount": 104, "imported": false, "sourceUrl": "string?" }
  ],
  "activeBuild": {
    "id": "string",
    "name": "string",
    "author": "string",
    "format": "build | pob2 | maxroll",
    "ascendancy": "string",
    "ascendancyArtKey": "string | null",
    "passiveGraphIds": [44871],
    "passivePlanCap": 80,
    "passiveAttributes": { "44871": "strength | dexterity | intelligence" },
    "passiveWeaponSets": { "44871": 1 },
    "vendorRegexes": [{ "label": "string", "pattern": "string", "source": "guide | notes | suggested | custom" }],
    "lootFilters": [{ "label": "string", "url": "https://..." }],
    "steps": [
      {
        "id": "skill-0",
        "kind": "skill | item | passive",
        "label": "Skill | Weapon1 | Notable | Keystone | Ascendancy",
        "level": 1,
        "title": "string",
        "sub": "string",
        "artKey": "string | null",
        "supports": [{ "name": "string", "artKey": "string | null" }],
        "mods": ["string"],
        "passiveId": "string | null",
        "passiveGraphId": 44871,
        "autoTicked": false
      }
    ]
  },
  "progress": {
    "selectedBuildId": "string | null",
    "pinnedCharacter": "string | null",
    "tickedStepIds": ["string"],
    "untickedSteps": { "CharacterName": { "build-id": ["string"] } },
    "claimedBonuses": { "CharacterName": { "G1_11": true } },
    "atlasCounts": { "Generic": 0 },
    "atlasOverrides": { "Generic": 4 },
    "manualLevelOverride": null,
    "recentKeys": ["string"],
    "customVendorRegexes": { "build-id": "\"movement speed|spirit\"" },
    "customLootFilters": { "build-id": "https://www.filterblade.xyz/..." },
    "friends": [
      { "id": "lowercase-name", "name": "string", "aliases": [], "note": "string | null", "guildTag": "string | null", "webSlug": "string | null", "sourceUrl": "string | null", "webStats": "FriendWebStats | null", "linkedCharacter": "LinkedCharacter | null", "pobSummary": "PobCalcSummary | null", "addedTsMs": 0, "lastSyncedMs": "number | null" }
    ],
    "guilds": [
      { "slug": "string", "name": "string", "tag": "string | null", "description": "string | null", "role": "string | null", "remote": true, "memberCount": 1, "characterCount": 1, "inviteCode": "string | null", "members": [], "syncedTsMs": "number | null" }
    ]
  },
  "overlay": {
    "visible": false,
    "editMode": false,
    "opacity": 92,
    "snapGrid": true,
    "vendorTownOnly": true,
    "autoCopyVendorInTown": false,
    "autoHideUnfocused": true,
    "transientItemToast": true,
    "upcomingGemCount": 4,
    "hotkeys": { "toggleOverlay": null, "toggleEdit": null, "copyVendor": null, "readXp": null },
    "widgets": {
      "where": { "enabled": false, "x": 1, "y": 9 },
      "xp": { "enabled": true, "x": 50, "y": 94.5 },
      "xprisk": { "enabled": true, "x": 50, "y": 99.48, "autoFit": true },
      "donow": { "enabled": false, "x": 1, "y": 12 },
      "gems": { "enabled": true, "x": 0.5, "y": 74 },
      "gear": { "enabled": true, "x": 99.5, "y": 72, "ignoreClicks": false },
      "item": { "enabled": true, "x": 0.5, "y": 30 },
      "vendor": { "enabled": true, "x": 88.5, "y": 2, "ignoreClicks": false },
      "passive": { "enabled": true, "x": 88.5, "y": 8.5 },
      "bonus": { "enabled": true, "x": 0.5, "y": 14 },
      "trial": { "enabled": true, "x": 0.5, "y": 22 }
    },
    "layout": 4,
    "fittedHeight": 1440,
    "revision": 1
  },
  "overlayScreen": { "width": 3440, "height": 1440 },
  "lastGradedItem": {
    "name": "string",
    "base": "string",
    "itemClass": "string",
    "rarity": "Normal | Magic | Rare | Unique",
    "itemLevel": 12,
    "slot": "Weapon1",
    "scorePct": 84,
    "verdict": "Upgrade | Sidegrade | Keep | Low match",
    "matchedMods": [{ "target": "string", "actual": "string", "matched": true }],
    "pobNote": "string | undefined (optional note when PoB2 comparison was unavailable)",
    "pobImpact": {
      "slot": "Ring 2",
      "dpsMetricLabel": "Full DPS | Combined DPS",
      "dpsDelta": 1240,
      "dpsDeltaPct": 27.8,
      "ehpDelta": 1820,
      "ehpDeltaPct": 19.8,
      "lifeDelta": 80,
      "esDelta": 0,
      "armourDelta": 0,
      "evasionDelta": 0,
      "spiritDelta": 0,
      "fireResDelta": 0,
      "coldResDelta": 0,
      "lightningResDelta": 35,
      "chaosResDelta": 0,
      "strDelta": 0,
      "dexDelta": 0,
      "intDelta": 0,
      "verdict": "Upgrade",
      "tips": ["+27.8% DPS (+1.24K)"]
    }
  },
  "characters": [
    {
      "name": "string",
      "className": "string | null",
      "ascendancy": "string | null",
      "level": 90,
      "areaName": "string | null",
      "lastSeenMs": 0,
      "selectedBuildId": "string | null",
      "hasPoeninjaLink": false,
      "snapshotSource": "poe.ninja | pobb.in | PoB2 | null",
      "active": true,
      "detectedInGame": false
    }
  ],
  "linkedPoeninjaUrl": "string | null",
  "snapshotHistoryCount": 0,
  "characterPage": "{ url, host } | null",
  "friendPages": { "friend-id": { "url": "https://...", "host": "pobb.in" } },
  "linkedCharacter": {
    "url": "string",
    "league": "string",
    "account": "string",
    "characterName": "string",
    "className": "string",
    "ascendancy": "string",
    "level": 90,
    "fetchedTsMs": 0,
    "source": "local_xml | undefined",
    "pageUrl": "string | undefined",
    "passiveGraphIds": [44871],
    "passiveWeaponSets": { "44871": 1 },
    "passiveVariantOverrides": { "52660": 51539 },
    "equippedItems": [
      {
        "slot": "Body Armours",
        "name": "string",
        "base": "string",
        "itemClass": "Body Armours",
        "rarity": "Rare",
        "itemLevel": 80,
        "mods": ["string"],
        "gradePct": 85,
        "verdict": "Upgrade",
        "artKey": "string | null",
        "baseArtKey": "string | undefined",
        "quality": 20,
        "sockets": "S S",
        "properties": ["Armour: 450"],
        "requirements": ["Requires Level 75", "Requires 120 Str"],
        "enchantMods": ["string"],
        "implicitMods": ["string"],
        "explicitMods": ["string"],
        "corrupted": false,
        "guideSlotTarget": "string | null",
        "matchedMods": [{ "target": "string", "actual": "string", "matched": true }]
      }
    ],
    "equippedSkills": [
      {
        "mainSkill": "Spark",
        "level": 20,
        "quality": 20,
        "supports": ["Arcane Tempo"],
        "inGuide": true,
        "artKey": "string | null",
        "supportArtKeys": ["string | null"],
        "socketGroupIndex": 1,
        "weaponSet": 1,
        "matchedGuideSupports": ["Arcane Tempo"],
        "missingGuideSupports": ["Persistence"]
      }
    ]
  },
  "allocatedPassiveGraphIds": [44871],
  "allocatedPassiveWeaponSets": { "44871": 1 },
  "passiveChanges": { "added": [44871], "removed": [12345], "sinceTsMs": 1700000000000 },
  "manualPassiveCount": 0,
  "vetting": {
    "signals": [
      { "key": "session_start", "label": "Log file opening", "count": 1, "sample": "string | null" },
      { "key": "patch_version", "label": "Patch version", "count": 1, "sample": "0.5.5h" },
      { "key": "area_entered", "label": "Area generation", "count": 4, "sample": "string | null" },
      { "key": "scene_changed", "label": "Scene name", "count": 4, "sample": "string | null" },
      { "key": "loading_screen", "label": "Loading duration", "count": 4, "sample": "string | null" },
      { "key": "level_up", "label": "Character level-up", "count": 0, "sample": null },
      { "key": "death", "label": "Character slain", "count": 0, "sample": null },
      { "key": "passive_allocated", "label": "Passive allocation", "count": 0, "sample": null },
      { "key": "points_received", "label": "Skill or Atlas points", "count": 0, "sample": null },
      { "key": "reward_received", "label": "Permanent reward", "count": 0, "sample": null },
      { "key": "npc_dialogue", "label": "NPC dialogue", "count": 0, "sample": null },
      { "key": "chat_command", "label": "/played, /deaths, /kills, /whois", "count": 0, "sample": null },
      { "key": "build_loaded", "label": "BuildPlanner load", "count": 1, "sample": "string | null" },
      { "key": "filter_loaded", "label": "Item Filter reload", "count": 1, "sample": "string | null" },
      { "key": "window_focus", "label": "Window focus", "count": 2, "sample": "string | null" }
    ],
    "unmatchedSystemLines": [{ "ts": "19:04:18", "text": "string" }],
    "cleanupError": "string | undefined (set when vetting.jsonl privacy cleanup failed)"
  },
  "updater": {
    "version": "0.0.0-dev",
    "isDev": true,
    "track": "beta",
    "checking": false,
    "installing": false,
    "offerVersion": null,
    "offerNotes": "",
    "latestFeedVersion": null,
    "error": null
  }
}
```

A `suggested` vendor regex has two quoted groups, and the game shows only items that match both: what to buy (`"(Glass Shank|ss: (Helmets|Rings))"`: weapon and off-hand base names from the build plus `ss: (<item class>)` for armour and jewellery slots), then which mods to look for (`"ss: (Amulets|Rings)|movement speed|maximum life"`; repeating the jewellery classes keeps every ring, amulet and belt visible). A build without known item classes gets only the mods group.

`activeBuild.steps[].autoTickReason` is an optional string omitted when `autoTicked` is `false` and present when `autoTicked` is `true` (for example `"Allocated"`, `"Equipped"`, `"Equipped · 1/2 supports"`, `"Equipped · 100%"`, or `"Close match · 60%"`). `progress.untickedSteps` maps each character key (or `"_default"` in waiting mode) to a map of build ID to step IDs manually unticked while auto-ticked.

`linkedCharacter.equippedItems[].verdict` keeps the `ItemVerdict` enum (`Upgrade`, `Sidegrade`, `Keep`, `Low match`) over IPC; the Equipment paper doll and Equipment tooltip label equipped matches as `Matched`, `Partial`, `Weak`, and `Replace`. Modless non-unique guide steps are skipped when grading equipped items so base-only steps do not produce false `100%`/`0%` grades. `campaignBonuses[].chosen` is an optional label resolved from PoB2 `<Overrides><VariantOverride>` selections when available.

`xpLost*`, `levelTimes[].xpLost*`, and `mapRuns[].xpLost*` keep the projected loss recorded per character and death in `progress.experienceLosses` after a saved reading. Each loss follows the character and level at death, including when another character is open or the same read includes a level change. Later readings, level changes and Use estimate leave these amounts intact. A manual level applies to current-level deaths in the band and log without saving the override's losses. Other deaths use the nominal 10% endgame penalty (0% in campaign, safe areas, and at level 100). `Client.txt` does not log exact XP bar progress or Omen of Amelioration triggers, so in-game loss floors at 0% and excludes unlogged reductions. `projectedXpInLevel` floors at 0 on each death. Website upload payloads use dedicated `UploadMapRun` and `UploadLevelTime` structs that omit `xpLost` and `xpLostPct`.

## Tauri Commands

- `get_game_data() -> GameDataView`
- `app_state() -> AppSnapshot`
- `discover_paths() -> DiscoveredPaths`
- `set_settings(patch: SettingsPatch) -> AppSnapshot` (validates and canonicalizes `patch.upload.server` when `patch.upload.enabled` is true; rejects non-HTTPS remote origins, credentials, paths, or queries)
- `ingest_now() -> AppSnapshot`
- `select_build(build_id: String) -> AppSnapshot`
- `import_build(source: String, name: Option<String>, profile_index: Option<usize>) -> ImportBuildResult` (`{ status: "imported", build, snapshot }` or `{ status: "chooseProfile", title, author, sourceUrl, profiles }`; supports Maxroll PoE2 guide/planner URLs, `poe.ninja` PoE2 `/poe2/profile/<account>/<league>/character/<name>`, `/poe2/builds/<league>/character/<account>/<name>`, and `/poe2/pob/<id>` URLs, `pobb.in` links, PoB2 share codes, PoB2 XML, `.build` JSON, and Maxroll planner JSON; directs Mobalytics URLs to export codes or `.zip` / `.build` file import)
- `import_build_file(file_name: String, bytes: Vec<u8>) -> ImportFileResult` (imports uploaded `.zip` multi-variant Build Planner archives such as Mobalytics exports, `.build`, or `.xml` files; auto-selects the variant matching the player's current level when known)
- `delete_imported_build(build_id: String) -> AppSnapshot` (deletes only files under `<data>/builds/`)
- `set_build_vendor_regex(build_id: String, pattern: Option<String>) -> AppSnapshot` (sets or resets custom vendor search regex, max 250 chars)
- `set_build_loot_filter(build_id: String, url: Option<String>) -> AppSnapshot` (sets or clears custom `https://` loot filter link for the build)
- `copy_text(text: String) -> Result<(), String>` (copies text to the Windows clipboard; no-op in isolated test mode)
- `tick_step(step_id: String, on: bool) -> AppSnapshot`
- `tick_all_due() -> AppSnapshot`
- `toggle_campaign_bonus(stop_id: String, claimed: bool) -> AppSnapshot` (marks or unmarks a campaign permanent bonus manually in `progress.json`)
- `tag_death(tsMs: i64, occurrence?: u32, cause: String | null) -> AppSnapshot` (records or clears the player-chosen damage cause `"physical" | "fire" | "cold" | "lightning" | "chaos" | "unsure"` for the exact death `(tsMs, occurrence)` in `death-causes.json`, updating `run.deathLog[].cause` and `run.deathCauses`; `occurrence` defaults to `0` so two deaths in the same second stay distinct)
- `set_atlas(tree_id: String, delta: i32) -> AppSnapshot` (starts from the effective count: `atlasOverrides[id]`, else non-zero saved `atlasCounts[id]`, else `run.autoAtlasCounts[id]`; saves the clamped result to both `atlasOverrides` and `atlasCounts`)
- `overlay.showDeathCard` defaults to true. A confirmed character's death on the locked overlay opens a non-activating card at the top centre for up to 20 seconds. The next area or `dismiss_death_card()` hides it without tagging. Its cause buttons use `tag_death` with the same timestamp and occurrence as Stats.
- `set_experience(character: String, level: u8, percent: Option<f64>) -> AppSnapshot` saves 0–99.9% to one decimal place for the displayed character and level. Pass null to use the estimate again. `run.experienceReading` holds the last reading. Without a pace the UI shows its age from `run.experienceAgeSecs`. Within five active minutes, readings within three percentage points of the displayed value stay in the history. Larger corrections replace the last reading. A lower correction or later decrease without a death resets the history. A nonpositive measured rate or one below a tenth of the estimate falls back to the estimate. Without an estimate any positive measurement counts. `run.xpRateMeasured` uses the latest reading and its newest predecessor at least ten active minutes earlier. When no reading qualifies and the level began with a level-up in the log, with no manual level, the level-up counts as 0% at zero active time, so one reading ten or more active minutes into the level measures the pace and also moves the projection after it. A level from `/whois` or a log that began mid-level needs two readings. Deaths between the start and the reading add their XP loss back, and the pace never exceeds the reading divided by the active time since a death, which covers a death that floored the bar at 0%. The level death count orders events tied in active time.
- `set_manual_level(level: Option<u8>) -> AppSnapshot`
- `set_pinned_character(name: Option<String>) -> AppSnapshot`
- `select_character(name: String) -> AppSnapshot` (loads or creates a per-character profile with its own build, ticked steps, atlas counts, bonuses, `poe.ninja` link, passives, and manual level)
- `clear_active_character() -> AppSnapshot` (returns the overview to waiting for character selection or in-game detection)
- `remove_character(name: String) -> AppSnapshot` (removes a saved character profile and its per-character state)
- `reset_progress() -> AppSnapshot`
- `grade_item_text(raw: String) -> Option<ItemGrade>` (returns `null` for non-items, non-gear items such as waystones and tablets, and gear when neither a guide match nor a PoB2 snapshot is available; clears `lastGradedItem` and emits `wayofexile:grade-status` so stale verdicts never linger; when PoB2 comparison fails or times out without a heuristic grade, returns a minimal `ItemGrade` carrying `pobNote`)
- `grade_clipboard() -> Option<ItemGrade>` (same return and `wayofexile:grade-status` semantics as `grade_item_text` for the current clipboard text)
- `set_overlay_config(config: OverlayConfig, base?: OverlayConfig) -> OverlayConfig`. Both windows send the settings they edited as `base`. The workspace applies changes to the latest saved settings under its write lock. Widget position, width and automatic fit change together, independently of visibility and click handling. Omitting `base` replaces the configuration.
- `set_overlay_visible(visible: bool) -> OverlayConfig`
- `set_overlay_edit_mode(edit_mode: bool) -> OverlayConfig`
- `set_overlay_cursor_capture(capture: bool) -> ()` (the overlay window takes mouse input while the cursor is over a widget whose `ignoreClicks` is off, and lets clicks through to the game otherwise)
- `export_vetting_report() -> String` (writes sanitized report JSON into `<data>/vetting-report.json` and returns path)
- `read_local_art(key: String) -> Option<String>` (returns base64 data URL for validated filename in `<data>/art/`)
- `update_info() -> UpdaterStatus`
- `update_check() -> UpdaterStatus`
- `update_set_track(track: String) -> UpdaterStatus`
- `update_install() -> Result<(), String>`
- `upload_status() -> UploadStatusView` (`{ enabled, server, serverError, registered, authRejected, connected, linked, accountName, linkCode, busy, lastSyncMs, totalUploads, lastError, note, partyWarning, log: [{ atMs, ok, groups, bytes, message }] }`; never exposes `token` or `installId`)
- `authRejected` pauses automatic uploads across restarts. Test connection, Sync now and enabling uploads first check the saved identity with `GET /api/v1/installs/me`. Only another 401 permits new registration. Sync now completes this check before requiring a confirmed character.
- `partyWarning` reports unkept website characters seen in the party. The app checks the cached list for this server on startup and as the journal changes, even while uploads are paused. Keep and Delete clear the notice for the reviewed name.
- `upload_check() -> Result<UploadStatusView, String>` (registers via `POST /api/v1/installs` if needed and calls `GET /api/v1/installs/me` with `Authorization: Bearer <token>` and `x-install-id: <installId>`)
- Sync now shows character confirmation prompts as toasts and leaves `lastError` for connection and upload failures.
- `upload_sync_now() -> Result<UploadStatusView, String>` (uploads privacy-filtered `UploadPayload` `{ schemaVersion, appVersion, groups, character, sessions?, areas?, levels?, deaths?, rewards?, build?, gear? }` via `POST /api/v1/upload/sync`; both automatic and forced sync require `run.characterConfidence === "confirmed"`; `gear` is opt-in and default `false`, includes capped equipped items, skills, passive nodes, weapon sets, and optional PoB2 summary when available, and never includes `chatMessages`; switches off any groups returned in `refused` locally without modifying `enabled` or `server`; background auto-sync enforces a 30s minimum interval, exponential backoff on failure/429, persists an HTTP 401 pause across restarts until manual check, sync or a new opt-in, always hashes with running timers zeroed and stores `lastTimersRunning` so final values upload once when timers stop (focus lost or last log line at least 30 minutes old), runs a dedicated 10-minute heartbeat timer only while focused with a fresh log line, never deletes website characters automatically, and refreshes `GET /api/v1/installs/me/characters` at most once a day after a successful sync to show a review note for any unkept party member)
- `upload_link_code() -> Result<UploadStatusView, String>` (requests a one-time link code via `POST /api/v1/installs/link-code`)
- `upload_delete_all(server: String) -> Result<UploadStatusView, String>` saves uploads as disabled before `DELETE /api/v1/installs/me` on the confirmed server. A 204 clears saved credentials, cached website characters and remote guilds. A 401 only does so when checking the installation also returns 401. Local guilds stay. Other responses and timeouts leave the connection available for retry with uploads off.
- `upload_unlink() -> Result<UploadStatusView, String>` (unlinks this install via `DELETE /api/v1/installs/me/link`)
- `upload_list_characters() -> WebsiteCharactersView` (calls `GET /api/v1/installs/me/characters` and annotates rows with `seenInParty` from join/leave lines only and `kept` per server and name; returns `status: "unsupported"` when an older server lacks the route without recording anything as done)
- `upload_delete_character(slug: String, name: String) -> WebsiteCharactersView` (calls `DELETE /api/v1/installs/me/characters/{slug}` using the slug returned by the server list; treats `2xx` and `404 { "error": "character_not_found" }` as gone, every other `404`/`405`/`501` as `"unsupported"`, then re-reads the list)
- `upload_keep_character(name: String) -> WebsiteCharactersView` (remembers a party-member name as kept for the current server and clears its review warning from `upload_status().note`)
- `toggle_passive_node(graph_id: u32, allocated: bool) -> AppSnapshot` (sets a manual passive allocation override for the active character)
- `clear_manual_passives() -> AppSnapshot` (clears manual passive allocation overrides for the active character)
- `link_poeninja_character(url: String) -> AppSnapshot` (loads a character snapshot from a PoB2 share code, PoB2 XML, `pobb.in/<id>`, `poe.ninja/poe2/pob/<id>`, or `poe.ninja/poe2/profile/<account>/<league>/character/<name>` / `/poe2/builds/<league>/character/<account>/<name>` URL—even when no character is selected yet—grades equipped gear against the active build, and auto-ticks matching skills, gear, and passives for due build steps)
- `refresh_poeninja_character() -> AppSnapshot` (re-crawls the active character's linked remote URL; automatic refreshes also run when entering town or a hideout after a map on the same 15-minute cooldown while `characterConfidence === "confirmed"`, skipping invalidation when the fetched XML is unchanged, re-running any last item comparison without clearing it when the XML changed, and leaving an accepted local PoB2 XML snapshot untouched until a newer `poe.ninja` snapshot exists)
- `unlink_poeninja_character() -> AppSnapshot` (clears the linked `poe.ninja` URL and cached gear/passive snapshot for the active character)
- `set_page_link(url: Option<String>) -> AppSnapshot` (saves or, with `null`, removes `linkedCharacter.pageUrl`, the web page a character loaded from a share code or XML came from. Accepted: `https://` addresses, or a bare host with a dot such as `pobb.in/<id>`, which is saved with `https://` in front. The host must be ASCII letters, digits, dots and hyphens with at least one dot and a letter in its last label, the port at most 65535; no user name or password, spaces, invisible or Unicode format characters, backslash, or `" < > ^ | ` ` `. It makes no network request and leaves `linkedPoeninjaUrl`, Refresh, the snapshot and the upload unchanged. It is refused for a character loaded from a link, whose page is that link. Loading from a link sets `pageUrl` to the link. A later code, XML or local PoB2 file for a named character keeps its link, or after Clear takes it from the character's newest history entry; in waiting mode (`_default`) a link is carried over only from the same XML. Clear removes it with the snapshot; its history entry keeps it. Saving or removing it also updates the history entry of the snapshot in use; a removed link stays removed.)
- `snapshot_history(character?: String) -> Vec<SnapshotHistoryItem>` (the history of the named character key, or of the shown character, newest first. `SnapshotHistoryItem` has the entry fields without XML or full summary, and `numbers: null | { options, runtimeVersion, mainSocketGroup, weaponSet, bossMode, computedTsMs, activeSkillName, dpsMetricLabel, fullDps, combinedDps, totalDps, ehp, life, energyShield, mana, spirit, fireRes, coldRes, lightningRes, chaosRes, physMaxHit, fireMaxHit, coldMaxHit, lightningMaxHit, chaosMaxHit }`. `app_state` carries only `snapshotHistoryCount`, the number of readable entries for the shown character, cached per file.)
- `snapshot_history_changes(character?: String, ids: Vec<String>) -> Vec<SnapshotChanges>` (for each named entry of that character, or of the shown character, what changed since the next older entry: `{ id, status: "first" | "unavailable" | "changed", sinceId, changes: null | { gear: [{ slot, before, after, newMods, beforeQuality?, afterQuality?, swapped? }], skills: { added, removed }, skillChanges?: [{ skill, beforeLevels, afterLevels, beforeQualities, afterQualities }], supports: { added: [{ skill, support }], removed }, passives: { added, removed, attributesChanged, weaponSetChanged, notables: { added, removed }, keystones, ascendancy } } }`. Mod lists compare regardless of order while keeping duplicates. Pure ring and weapon swaps report one entry with `swapped: true`; pure charm and flask reorders are omitted. Both XMLs are read from `<data>/snapshot-history/`, parsed like a pasted code and dropped again. When the older entry's XML cannot be read, `sinceId` names the next older entry that can; when this entry's XML cannot be read, or none older can, the status is `unavailable`. Unknown ids are left out; the result is newest first. `SnapshotHistoryItem.page` is `{ url, host }` for the entry's own page link, checked like `characterPage`.)
- `open_history_page(character?: String, entry_id: String) -> ()` opens the saved page of that history entry like `open_character_page`. The id is only compared with the names of the entry files, never used as a path.
- `open_character_page() -> ()` and `open_friend_page(friend_id: String) -> ()` take no address from the page. Rust reads the active character's `pageUrl` (or its `url` from older files), or the first of the friend's `sourceUrl` and `linkedCharacter` page that passes the check, checks it again like `set_page_link`, and opens it in the default browser. In an isolated home (`WAYOFEXILE_HOME` or `--home`) no browser starts: the address is appended to `health.openedPages` instead, which is empty otherwise. `AppSnapshot.characterPage` and `AppSnapshot.friendPages` (by friend id) hold `{ url, host }` for exactly the links these commands would open (`host` without a leading `www.` when a dotted host remains); the page shows an open button only from them.
- `accept_snapshot_offer() -> AppSnapshot` (verifies the offered file's `savedTsMs` and `size` still match disk, records the hash of the last `poe.ninja` XML seen for that character and the accepted level, imports the file as the active character's snapshot, and sets `linkedCharacter.source = "local_xml"` so automatic `poe.ninja` refreshes replace it only when a newer fetched XML has a different hash and level at least the accepted level)
- `inspect_loot_filters() -> LootFilterReport` (reads local `*.filter` and subscribed `OnlineFilters/*` files, checks strictness vs current level, evaluates active build item bases, and produces a level-synced `.filter` override block)
- `write_level_loot_filter(include_active_base: bool) -> WriteFilterResult` (`{ writtenPath, snapshot }`; writes `<docs>/wayofexile-level-sync.filter` atomically without modifying existing user filters)
- `pob_advice(character, preferences?, retry?, retryPrices?, runNow?) -> Page` starts or resumes work for the displayed character snapshot. The app stores each character's `{ focusSkills, conditions, objective, dismissed, doneAt }` in `advisor.json`. Only changed fields are written. Done covers other replacements for the same socket or amulet until a newer snapshot arrives. If storage fails, the page returns a `saveError` and the choices remain active for this session. Item dismissals include the equipped item in their key. A new objective, tagged death, guide, league or price ranks the finished rows again in the same generation. Saved results whose calculation inputs match are served without starting PoB2. `retry` requests a new calculation. `retryPrices` refreshes prices in the current generation. `runNow` resumes the current run even when the game has focus. The initial page reports `generation`, `revision`, `status`, preferences, market status, and any results already available. Status is one of `unknown`, `snapshot`, `runtime`, `loading`, `ready`, or `error`.
- `wayofexile:advice-paused` reports whether new background calls are paused for the game. Only a fresh game focus signal with log activity in the last five minutes pauses Advisor, and focusing the main window always resumes work. The client keeps the last three completed builds under `advisor-cache/`, keyed by the loaded XML, live inputs, options, PoB2 version and a hash of both Lua scripts and the ranking version. The ordinary summary for Equipment, Journey and upload is separate from the advice calculation.
- `wayofexile:advice` carries a page or a partial update of a section. Ignore other generations and older revisions. Merge sections by name, replacing each changed section's ranked `rows`, `conditional`, `note`, and `done`. The load publishes skill choices, applied changes, available points, a damage and survival baseline, and a target damage type before the first section arrives. When `taggedTarget` is true, the target comes from the most frequent tagged death type. Otherwise survival ranks by the change in the smallest maximum hit across types. Rows include optional `givesUp` stat lines from the removed rune, anoint or passives, `weakestHitPct`, `statLosses`, `lineage` and an optional `itemKey`.
- The desktop client refreshes public league prices hourly per server and league. A failed check can retry after five minutes or on explicit request. It stores the last successful snapshot and ETag under `prices/` and sends no account, install or character identifiers.
- `pob_status() -> PobEngineStatus` (`{ generation, revision, available, runtimeDir, runtimeVersion, hasSnapshotXml, source, error, calculating, calc }`; `calculating` is true while a calculation for the shown snapshot runs; `generation` rises whenever the active character, build or runtime changes and whenever a background calculation starts, `revision` rises with every status built, and the UI ignores a status with a lower generation, or a lower revision within the same generation, than one it already applied; non-blocking status and cached calculation summary matching the active PoB2 XML; `calc` includes `dpsMetricLabel`, `totalGemDps`, `totalGemDpsIncomplete`, `skillsDps` (`PobSkillDps[]`), `accuracyHitChance`, `isAttack`, dynamic `fireResMax`/`coldResMax`/`lightningResMax`/`chaosResMax`, and `missingFireRes`/`missingColdRes`/`missingLightningRes`). Each `PobSkillDps` entry contains `{ index, name, label, enabled, calculated, active, includeInFullDps, weaponSet, level, quality, supports, combinedDps, hitDps, dotDps, minionDps, averageDamage, speed, critChance, hitChance, manaCost, dpsSharePct, artKey }`. `totalGemDps` sums `combinedDps` across enabled calculated entries with positive DPS, `totalGemDpsIncomplete` is `true` when any enabled entry has `calculated: false`, and `dpsSharePct` is each enabled calculated entry's percentage share of `totalGemDps`.
- `pob_calc(options: Option<PobCalcOptions>) -> Result<PobEngineStatus, String>` (runs the PoB2 worker process with optional `{ skillGroup, weaponSet, bossMode }`, caches the summary, emits `wayofexile:pob-calc`, and returns status). The worker stops after 2 minutes without a request (`WAYOFEXILE_POB_IDLE_SECS` overrides the seconds) and the next request starts it again with the cached build and options, without changing status, summaries, Advisor results or the shown item verdict. An Advisor run whose worker stopped while paused loads again, replays from the first section without pausing and keeps the rows already shown.
- `pob_compare_item(raw: String) -> Result<Option<PobItemImpact>, String>` uses the Equipment snapshot with the selected skill, weapon set and boss preset. Advisor's live level, passive changes, answers and focus skills do not affect comparisons. The PoB2 worker returns DPS, EHP, defence, resistance and attribute deltas, verdict and tips.
- `install_pob_runtime() -> Result<PobEngineStatus, String>` (downloads the latest PoB2 portable release ZIP from GitHub Releases or `WAYOFEXILE_POB_RELEASE_BASE` loopback override, extracts only headless runtime files into `<data>/pob-runtime/`, saves `settings.pobRuntimeDir`, and returns status)
- `upsert_friend(name: String, note: Option<String>, web_slug: Option<String>, source_url: Option<String>, guild_tag: Option<String>) -> AppSnapshot` (adds or updates a local friend entry in `progress.friends`)
- `remove_friend(id: String) -> AppSnapshot` (removes a friend entry by normalized lowercase ID)
- `refresh_friend(friend_id: String) -> Result<AppSnapshot, String>` (looks up the friend on `{server}/api/v1/public/characters/{slug}` or `?q={name}` and stores `webStats` plus `linkedCharacter`, `pobSummary`, and `gearFromWeb: true` when the server shares `gear`; clears stale web gear only when `gearFromWeb` is `true`, preserving manual PoB2/pobb.in/poe.ninja imports)
- `import_friend_source(friend_id: String, source: String) -> Result<AppSnapshot, String>` (validates and fetches/parses `source` before creating or mutating the friend entry; imports gear, passives, and optional isolated PoB2 calculation from a `wayofexile.com/characters/{slug}` link, `poe.ninja`, `pobb.in`, PoB2 share code, or PoB2 XML, setting `gearFromWeb: true` for web gear and `gearFromWeb: false` for non-web imports)
- `sync_guilds() -> Result<AppSnapshot, String>` (fetches `GET /api/v1/guilds` and public rosters `GET /api/v1/public/guilds/{slug}` for synced guilds, merging while keeping local-only guilds). Sync, create and join discard responses when uploads are disabled or the server or installation has changed.
- `create_guild(name: String, tag: Option<String>, description: Option<String>, local_only: Option<bool>) -> Result<AppSnapshot, String>` (creates a local guild when offline or `localOnly` is true, or calls `POST /api/v1/guilds` when website sync is enabled)
- `join_guild(invite_code: String) -> Result<AppSnapshot, String>` (joins a synced guild via `POST /api/v1/guilds/join` and refreshes its roster)
- `rotate_guild_invite(slug: String) -> Result<AppSnapshot, String>` (rotates a synced guild's invite code via `POST /api/v1/guilds/{slug}/invite`)
- `leave_guild(slug: String) -> Result<AppSnapshot, String>` (calls `DELETE /api/v1/guilds/{slug}/leave` for synced guilds and removes the guild from `progress.guilds`)
- `remove_guild_member(slug: String, member_id: Option<u64>, char_name: Option<String>) -> Result<AppSnapshot, String>` (calls `DELETE /api/v1/guilds/{slug}/members/{memberId}` for synced guilds or removes a local member by `charName`)
- `add_local_guild_member(slug: String, char_name: String, role: Option<String>) -> AppSnapshot` (adds or updates a member in a local-only guild)
- `fetch_guild_roster(slug: String) -> Result<AppSnapshot, String>` (fetches a public guild roster via `GET /api/v1/public/guilds/{slug}` and merges it into `progress.guilds`)
- `runtime_stats() -> RuntimeStats` (`cpuPercent` core-normalized 0..100, `memoryBytes` private working set (the Task Manager memory figure; on Windows without it, the smaller of working set and private commit), `virtualBytes` private commit, `threads`, `uptimeSecs`, `readBytes`, `writeBytes` summed across the host, the PoB2 worker and WebView2 descendant process tree)

## Tauri Events

- `wayofexile:state`: emits `AppSnapshot` whenever live tailing, settings, progress, or builds change.
- `wayofexile:overlay`: emits `OverlayConfig` whenever overlay settings or edit mode change.
- `wayofexile:item-graded`: emits `ItemGrade` when grading produces a verdict or a PoB2 unavailability note.
- `wayofexile:grade-status`: emits `{ reason: "not-item" | "non-gear" | "needs-source" | "failed", message?: string }` when clipboard or text grading produces no `ItemGrade` and clears `lastGradedItem`.
- `wayofexile:pob-calc`: emits `PobEngineStatus` whenever PoB2 calculation completes, fails, or runtime installation finishes.
- `wayofexile:snapshot-history`: emits `{ character }` when PoB2 numbers are attached to one of that character's history entries.
- `wayofexile:updater`: emits `UpdaterStatus` whenever update check/install status changes.
- `wayofexile:upload`: emits `UploadStatusView` whenever opt-in website sync status or activity changes.
- `wayofexile:hotkey-toast`: emits a short message string for the overlay toast after a global hotkey runs (`Vendor regex copied`, `XP set to 53.8%`, or a plain reason that ends in `Nothing changed.`).
- `wayofexile:overlay-cursor`: emits `{ x, y }` in overlay CSS pixels when the cursor moves while the overlay is shown, and `null` when it is hidden; sent only to the overlay window, polled every 50 ms without taking input from the game.
