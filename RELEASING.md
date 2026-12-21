# Releasing VS Code Chat Bridge

Checklist for cutting a tagged GitHub release of `MusingZone/paseo-vscode-chat-bridge`.

## Versioning rules

This project follows [Semantic Versioning](https://semver.org/):

- **Patch (`0.1.x`):** Bug fixes, UI polish, health-heuristic tuning, documentation updates, or minor AHP patch-level adjustments.
- **Minor (`0.x.0`):** New RPCs or CLI commands, new Paseo SDK feature support, or support for a new VS Code AHP minor version (for example `1.3.x`).
- **Major (`x.0.0`):** Breaking CLI flag/JSON changes or raising `paseo-plugin.json` `requirements.paseo` in a way that drops older supported Paseo setups.

## Pre-release checklist

1. Bump `"version"` in `package.json` (for example `npm version patch --no-git-tag-version`) and update `CLIENT_VERSION` in `server/lib/protocol.mjs` if protocol client version reporting changed.
2. Verify `paseo-plugin.json` (`requirements.paseo`, English demo `media` paths) and `OVERVIEW.md` / `OVERVIEW.zh-CN.md` (plain factual sentence case, no em dashes, no install commands or badges).
3. Add a dated section in `CHANGELOG.md` summarizing user-visible additions, changes, and fixes, plus the comparison link at the bottom.
4. Refresh both English and Chinese screenshots if UI components or localized docs changed. The generator fails if an English render still contains CJK text. Inspect every PNG visually:
   ```bash
   npm run screenshots                 # renders both locales
   # npm run screenshots -- --locale=en # English-only localization audit
   npm run screenshots -- --audit-layout # fails on input/button/control overflow
   ```
5. Run the full verification suite and verify tarball contents (zero leaked files, all declared English `media` PNGs plus both architecture SVGs included):
   ```bash
   npm test
   npm pack --dry-run --ignore-scripts
   ```
6. When releasing after a VS Code update, run the read-only live protocol contract check against a running VS Code window:
   ```bash
   npm run contract
   ```
7. Review `git status` and `git diff` carefully to ensure no untracked/generated files or personal state are included, then stage explicitly, commit, tag, and publish (using the maintainer's personal GitHub account; cut a prerelease only when explicitly requested):
   ```bash
   git status
   git add -p
   git commit -m "Release vX.Y.Z"
   git push origin main
   git tag vX.Y.Z
   git push origin vX.Y.Z
   gh release create vX.Y.Z --title "vX.Y.Z" --notes-file release-notes.md
   ```
   > **Windows PowerShell note:** Never pass Markdown containing backticks via double-quoted `--notes "..."` in PowerShell, because PowerShell interprets `` `b ``, `` `f ``, `` `n ``, `` `r ``, `` `t ``, `` `v ``, and `` `0 `` as control-character escapes and corrupts the published GitHub release body. Always use `--notes-file <utf8-path>` (or `--notes-from-tag` with an annotated tag) and inspect the published release body afterward with `gh release view vX.Y.Z --json body`.
8. Verify users on Git installs see and can apply the update cleanly:
   ```bash
   paseo plugin update vscode-chat-bridge --check
   paseo plugin update vscode-chat-bridge --ref vX.Y.Z
   ```

## Public distribution channels

### 1. Direct GitHub install (active)
Users can install straight from GitHub without a build step:
```bash
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge --ref vX.Y.Z
```

### 2. Official Paseo Plugin Registry (`plugins.paseo.sh` / `github.com/getpaseo/plugins`)
When ready for wider community discovery, submit the plugin via a submission issue on [`getpaseo/plugins`](https://github.com/getpaseo/plugins/issues/new) (see [Paseo Plugin Publishing docs](https://paseo.sh/docs/plugins/publishing)). Verified requirements:
- Public GitHub repository URL or public npm package URL (`repository` field present in `package.json`).
- Valid `paseo-plugin.json` with relative PNG interface screenshots in `media` (the first image is the directory thumbnail) and clean `OVERVIEW.md` (plus optional `OVERVIEW.zh-CN.md`).
- Zero runtime `dependencies` in `package.json` (this plugin has only `devDependencies`, so no `npm-shrinkwrap.json` is needed).
- Note that the registry pins an immutable commit SHA (or npm version), so `paseo-plugin.json`, `OVERVIEW.md`, all `images/*.en.png`, the Chinese `images/*.png`, and both architecture SVGs must be committed and pushed before submission or version-update requests.

### 3. Optional npm publishing (`paseo-vscode-chat-bridge`)
If publishing to npm for `npm:paseo-vscode-chat-bridge` installs or `npx`/global `vsc` CLI usage, verify `npm pack --dry-run --ignore-scripts` includes `paseo-plugin.json`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `images/*.png`, `images/*.svg`, `index.*`, `client/`, `server/`, `shared/`, and `cli/vsc.mjs` before running `npm publish`.
