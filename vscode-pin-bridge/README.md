# Paseo VS Code Chat Session Sync

This companion extension runs inside the dedicated VS Code Agents window. It
accepts machine-local requests from `vscode-chat-bridge` and invokes VS Code's
native pin and unpin commands. Its delete command remains available for older
bridge clients.

The bridge does not expose a port, send data over the network, or modify VS Code
state databases. requests live under `%LOCALAPPDATA%\vscode-chat-bridge\vscode-pin-sync`
and expire automatically.

## Install

Package and install the extension once:

```powershell
cd vscode-pin-bridge
npx --yes @vscode/vsce package --out $env:TEMP\vscode-chat-pin-sync.vsix
code --install-extension $env:TEMP\vscode-chat-pin-sync.vsix --force
```

Open the VS Code **Agents** window, go to **Customizations → Extensions**, and
enable **Paseo VS Code Chat Session Sync**. Reopen the Agents window after
installing or updating the extension.

Without the extension (or while the Agents window is closed), Paseo continues
to support local Star state and imports native VS Code pin changes, but cannot
mutate the native Agents pin. Current bridge clients delete directly through
AHP 1.2 after phone confirmation, without this extension. Older clients may
still request VS Code's desktop confirmation through the companion.
