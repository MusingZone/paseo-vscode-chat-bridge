# Releasing VS Code Chat Bridge

Checklist for cutting a tagged GitHub release of `MusingZone/paseo-vscode-chat-bridge`.

## Versioning rules

This project follows [Semantic Versioning](https://semver.org/):

- **Patch (`0.1.x`):** Bug fixes, UI polish, health-heuristic tuning, documentation updates, or minor AHP patch-level adjustments.
- **Minor (`0.x.0`):** New RPCs or CLI commands, new Paseo SDK feature support, or support for a new VS Code AHP minor version (for example `1.3.x`).
- **Major (`x.0.0`):** Breaking CLI flag/JSON changes or raising `paseo-plugin.json` `requirements.paseo` in a way that drops older supported Paseo setups.

## Pre-release checklist

1. Bump `"version"` in `package.json` (for example `npm version patch --no-git-tag-version`) and update `CLIENT_VERSION` in `server/lib/protocol.mjs` if protocol client version reporting changed.
2. Verify `paseo-plugin.json` `requirements.paseo` matches the minimum Paseo version required.
3. Add a dated section in `CHANGELOG.md` summarizing user-visible additions, changes, and fixes, plus the comparison link at the bottom.
4. Refresh screenshots if UI components changed, and inspect each PNG visually:
   ```bash
   npm run screenshots
   ```
5. Run the full verification suite (plus local denylist scan if `.privacy-denylist` is configured):
   ```bash
   npm test
   ```
6. When releasing after a VS Code update, run the read-only live protocol contract check against a running VS Code window:
   ```bash
   npm run contract
   ```
7. Review `git status` and `git diff` carefully to ensure no untracked/generated files or personal state are included, then stage explicitly, commit, tag, and publish:
   ```bash
   git status
   git add -p
   git commit -m "Release vX.Y.Z"
   git push origin main
   git tag vX.Y.Z
   git push origin vX.Y.Z
   gh release create vX.Y.Z --title "vX.Y.Z" --notes-from-tag
   ```
8. Verify users on Git installs see and can apply the update cleanly:
   ```bash
   paseo plugin update vscode-chat-bridge --check
   paseo plugin update vscode-chat-bridge --ref vX.Y.Z
   ```
