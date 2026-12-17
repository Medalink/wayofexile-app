# Releasing Way of Exile

`scripts/release.ps1` (PowerShell 7) builds the Windows installer, signs it, and publishes it as a GitHub release on
`Medalink/wayofexile-app`. It has two lanes: a beta you can test, and a release that is the same commit promoted.

## Automatic betas

The beta channel follows the newest commit that passed both the Windows edge build and end-to-end checks.
The signing runner calls `scripts/release.ps1 -Lane beta -Automatic -AppSha <40-hex>` for that commit.
It verifies the published installer before updating the feed. If a retry finds the same commit or a newer
one already published, it verifies that release and resumes the feed update without allocating another version.
Stable releases still require manual promotion.

## Cut a beta manually

```
pwsh scripts/release.ps1 -Lane beta
```

- Takes the current `main` of `Medalink/wayofexile-app`. Ship what you want in the beta first.
- `-AppSha <40-hex>` builds that commit instead of `main`. The script refuses a commit that is not an ancestor of
  `main` before it builds.
- Names it `<next>-beta`. `<next>` is the highest `x.y.z` over every version tag (releases, betas, drafts, bare tags)
  plus one patch: after `v0.0.1` the next beta is `0.0.2-beta`. With no tags the first is `0.0.1-beta`.
  `-Version 0.1.0` sets `<next>` by hand; the script stops if that version already has a beta.
- Publishes a prerelease tagged `v<version>` on the commit. It never becomes the "latest" release.
- `-DryRun` builds and signs into `<Root>\<version>` and publishes nothing.

## Test it

1. Download `WayOfExile_<version>_x64-setup.exe` from the release page and run it. It installs for your user only and
   needs no administrator rights.
2. Open the app. Settings shows the version (`dev` for a build nobody released).

## Cut a release

```
pwsh scripts/release.ps1 -Lane release -From v0.0.1-beta
```

If you omit `-From`, the script selects the latest published beta. Its version must exceed the latest stable version.
It resolves the beta tag to a commit on GitHub, rebuilds that commit with the stable version, and signs the new
installer. It publishes `v<x>` as the latest release. If that release already exists, the script stops.

## Release notes

GitHub shows what changed and how to install or update Way of Exile. The app reads the changes as plain text
from the `notes` field in `latest.json`. You can edit the GitHub description without affecting tag resolution.
Those edits leave `latest.json` unchanged.

By default, a beta lists changes since the last published build. A stable release lists changes since the last
stable release. The script selects up to 60 non-merge commits that touch the app, core, or CLI. For up to five
changes, it includes short summaries from the first paragraph of each commit message when available.

For a manual beta or stable release, pass `-NotesFile <path>` to replace the generated changes with a nonempty
Markdown file. Describe what players can do or what you fixed. The script adds a **What changed** heading unless
the file starts with a heading. It adds install and update instructions for you. `-Automatic` rejects `-NotesFile`.

Use `-DryRun` to review `notes.md` and `latest.json` in `<Root>\<version>` before you publish.

```powershell
pwsh scripts/release.ps1 -Lane release -From v0.0.1-beta -NotesFile changes.md -DryRun
```

## Versions

Versions come from tags only. No committed file holds one:

- `Cargo.toml` (`workspace.package`) and `Cargo.lock` keep the placeholder `0.0.0-dev`. The script stamps the version
  into both in the exported source, so `wayofexile-core`, `wayofexile` and `wayofexile-app` carry it too.
- The version is also passed to `cargo tauri build --config` as `{"version": "<version>"}`. A build that keeps
  `0.0.0-dev` shows `dev` as its version and never offers updates.
- The build runs from a `git archive` export of the commit, never from a working copy, with `cargo tauri build --ci
  --bundles nsis -- --locked`.

## Settings on the release PC

This repository is public, so no path, key or host is committed. Each setting comes from its parameter, then its
environment variable, then `release.local.json` in the repository root (ignored by git):

For a clean checkout, pass `-SettingsFile <path>` to read the release PC's existing settings file.

| Parameter | Environment variable | `release.local.json` key | Meaning |
| --- | --- | --- | --- |
| `-Root` | `WAYOFEXILE_RELEASE_ROOT` | `scratch` | Working copies and output (`<Root>\<version>`). Required. |
| `-SignCommand` | `WAYOFEXILE_SIGN_COMMAND` | `signCommand` | A `sign-command.json` file. Required. |
| `-UpdaterKey` | `WAYOFEXILE_UPDATER_KEY` | `updaterKey` | The private updater key. Required. |
| `-TargetDir` | `WAYOFEXILE_TARGET_DIR` | `targetDir` | Cargo target folder. Default `<Root>\target-release`. |
| `-ToolCache` | none | `toolCache` | Folder `%LOCALAPPDATA%\tauri` must be a junction to; unset skips the check. `-AllowToolCacheOnC` skips it too. |

Example `release.local.json` (the paths are yours):

```json
{
  "scratch": "D:\\release\\wayofexile",
  "targetDir": "D:\\caches\\wayofexile\\target-release",
  "updaterKey": "D:\\secrets\\wayofexile-updater.key",
  "signCommand": "D:\\secrets\\sign-command.json",
  "toolCache": "D:\\caches\\tauri"
}
```

The script also needs `gh` (logged in), `cargo` with `cargo tauri`, `git`, and `TEMP` and `TMP` off `C:`.

## Signing

The installer is signed with Azure Artifact Signing.

- The sign command file is `{"cmd": "<signtool.exe>", "args": [..., "%1"]}` with exactly one `%1`, the Artifact
  Signing dlib and metadata file as `/dlib` and `/dmdf` arguments, and the timestamp server
  `http://timestamp.acs.microsoft.com`. The script refuses a file without that timestamp (Azure signing certificates
  last three days, so an untimestamped signature expires) and passes it to Tauri as `bundle.windows.signCommand`.
- Authentication is the cached `az login` of the account that owns the signing profile. Before the build the script
  asks `az account get-access-token --resource https://codesigning.azure.net`; when `az` cannot get a token it stops.
  Run `az login` and rerun.
- Before upload, `Get-AuthenticodeSignature` must report `Valid` with a timestamp for the installer. After
  publishing, the script downloads the installer from GitHub, checks the tag commit, the SHA-256 sums, the signature
  and `latest.json` again, and turns the release back into a draft if anything differs.

## Assets

| Asset | What it is |
| --- | --- |
| `WayOfExile_<version>_x64-setup.exe` | The signed NSIS installer (per user). MSI is not built: it rejects text prerelease ids such as `-beta`. |
| `SHA256SUMS.txt` | SHA-256 of the installer. |
| `latest.json` | The update manifest: `version`, `notes`, `pub_date`, and `platforms.windows-x86_64` with the installer's updater `signature` and `url`. The app reads it. |

A release is created as a draft, filled with its assets, checked, and only then published, so a failed upload leaves
a draft and no half release.

## Updates inside the app

### Feeds

Each track reads one `latest.json`:

| Track | Feed |
| --- | --- |
| Release | `https://github.com/Medalink/wayofexile-app/releases/latest/download/latest.json`, the asset of the latest release. It is a 404 until the first release exists; the app reads that as "nothing published". |
| Beta | `https://github.com/Medalink/wayofexile-app/releases/download/beta-channel/latest.json`, the asset of the fixed `beta-channel` prerelease. |

`release.ps1` attaches `latest.json` to every release it publishes. After publishing it also puts the manifest in the
`beta-channel` release (creating it the first time), unless that release already names a newer version. So the Beta
feed names the newest of the betas and the releases, and a release outranks the betas before it. Nobody edits
`beta-channel` by hand.

If the script fails after publishing, at the `beta-channel` step, the release itself is complete. Finish the feed by
hand with `gh release upload beta-channel <Root>\<version>\latest.json --clobber -R Medalink/wayofexile-app`
(`gh release create beta-channel` with the same file when the release does not exist yet; see `Update-BetaFeed`).

### The updater key

The installer is signed with a minisign key made by `cargo tauri signer generate`. The public key is in
`app/tauri.conf.json` (`plugins.updater.pubkey`); the app refuses anything the key did not sign.

- The private key lives outside every repository, with no password, at the path given by `-UpdaterKey`,
  `WAYOFEXILE_UPDATER_KEY` or `updaterKey`. It never goes in a repository, a log or a chat.
- Back it up. A build signed with another key is rejected by every installed copy, so losing the key means every user
  installs the next version by hand.
- `release.ps1` signs after the Authenticode signature, because the updater signature covers the installer's exact
  bytes. It checks the key against the public key in the exported `app/tauri.conf.json` before the long build, and
  stops when they differ.
- The first build with the updater in it cannot be reached by an update: install it by hand. After that, installs
  update themselves.

### Trying the updater

`release.ps1 -DryRun -TestConfig <json> -TestUrlBase <url>` builds a test copy with its own name and identifier (so it
never touches a real install), signs it the real way and writes a `latest.json` that points at `<url>`. Serve the
output folder and install the copy with `/D=<folder>`. The test config must also set
`plugins.updater.dangerousInsecureTransportProtocol` for a plain-http server. Neither flag works without `-DryRun`.
