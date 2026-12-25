# Way of Exile

Desktop companion, configurable overlay, and CLI for Path of Exile 2 (`wayofexile.com`).

Way of Exile reads only the files Path of Exile 2 writes for players: `logs/Client.txt`, `BuildPlanner/*.build`, local `Path of Building (PoE2)/Builds/*.xml` files, `poe2_production_Config.ini`, native `Ctrl+C` item text on the clipboard, and one strip of screen around the XP bar per press of the Read XP bar hotkey (kept in memory, never saved or sent). It never reads game memory, never injects into the game process, never automates inputs, and never reads game bundle files at runtime.

Not affiliated with or endorsed by Grinding Gear Games.

## Components

- `crates/wayofexile-core`: event model, strict `Client.txt` parser (filtering player chat and server IPs), incremental non-locking log tailer, `.build` and PoB2 `.xml` build resolver, `Ctrl+C` item grader, append-only local session journal, and opt-in website upload configuration.
- `crates/wayofexile`: headless `wayofexile` CLI (`version`, `scan`, `status`, `parse-item`, `export-vetting`).
- `app/`: Tauri 2 Windows app (`wayofexile-app.exe`) with Signal Design UI, level-ruler Journey timeline, transparent click-through overlay window with Edit Mode, live vetting log, and `fleet-updater` self-updates on Release and Beta tracks.

## Edit the UI in a browser

Build the CLI once with `cargo build --locked -p wayofexile`. From the checkout root, run `node tools/dev/serve.mjs` and open [Journey](http://127.0.0.1:5178/) or the [overlay lab](http://127.0.0.1:5178/overlay). Both use the same temporary character and the real Rust core. Use the lab to trigger game events while editing either window.

Save CSS under `app/ui/` to update styles in place. Other UI edits reload the page. Rebuild the CLI and restart the host after Rust changes. Desktop integrations such as the updater and website sync need the Windows app.

## Run end-to-end checks

`node e2e/run.mjs` builds the selected binaries together and runs the CLI and Windows app checks concurrently. Each app window runs on its own hidden desktop with independent game files. Outside Windows only the CLI checks run.

After the first build, use `node e2e/run.mjs --no-build` for UI edits. Debug builds read `app/ui/` from disk. Omit `--no-build` after Rust changes.

| Option | What runs |
| --- | --- |
| `--only journey` | Journey, item grades, level-up cards, campaign bonuses, vetting and settings |
| `--only builds` | Imports, vendor overlay, maps, gear, passive tree, filters and character switching |
| `--only act2` | Mid-campaign level sync and trial reminders |
| `--only app` | All three Windows scenarios |
| `--only cli` | CLI and browser dev host |

Add `--shots <directory>` to save screenshots of the selected windows.

## Build and checks

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo deny --all-features check bans licenses sources
cargo machete
node tools/deps-age.mjs
node e2e/run.mjs
```

## Releases

See [docs/RELEASING.md](docs/RELEASING.md). Versions come from tags (`v0.0.1-beta`, `v0.0.1`); `0.0.0-dev` in manifests is a dev placeholder.
