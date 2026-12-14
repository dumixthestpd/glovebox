# Glovebox

An Obsidian plugin for working with a Codex agent from a phone or tablet. The agent runs code on its host. You review edits and receive attachments in the Vault open on your device.

## Development build

The repository and plugin ID are `glovebox`. Development versions use a SemVer prerelease suffix, starting with `0.1.0-dev.1`. The default branch is `main`.

Build with Node 24 and npm.

```sh
npm ci
npm run build
npm run build:daemon
```

1. Back up the existing Vault. Disable Pocket Codex in this Vault before enabling Glovebox. Both use the inherited `.claudian` settings and conversation storage. Keep the original plugin directory intact.
2. Copy `manifest.json`, `main.js` and `styles.css` to `.obsidian/plugins/glovebox/`. Use the matching `daemon/dist/pocket-codexd.cjs` on the host. The desktop supervisor expects that file in the plugin folder.
3. Use a trusted private connection and an authenticated host. Configure the daemon URL under Glovebox settings. Keep network access private. See [daemon setup](daemon/README.md).
4. Enable Codex and start a fresh mobile conversation. Earlier conversations can lack the new tools. The current device must stay connected for edits and transfers.

## Files and images

Ask the agent to export a chart as `chart.png` in its working directory and offer it to your Vault. Glovebox shows a preview and destination. Choose **Save attachment** or **Reject**. After saving, the agent receives the Vault-relative path and can propose a separate Markdown embed for review.

- `mobile_deliver` transfers a single PNG, JPEG, WebP or PDF up to 8 MiB. Use a simple ASCII filename at the workspace root. Host links, hidden files and paths outside that directory are rejected.
- Image generation requires a model and host with that capability or a configured image MCP server. Glovebox does not include an image generation service. Copy generated files into the isolated working directory before offering them.
- Obsidian selects the destination using your attachment settings. The device checks for collisions, creates the file and reads back the bytes. If saving is uncertain, check the destination before retrying. WebDAV sync and conflict handling run independently.

The host uses a persistent code directory under `~/.pocket-codex/workspaces/` per Vault and device. Back up code you wish to keep before removing an inactive workspace. The shell write sandbox does not restrict every file read or external MCP action. A managed Codex Cloud job has no direct device connection.

## Attribution

Based on Pocket Codex (local source snapshot 7d621e82), derived from [Pocket Codex](https://github.com/kvarnelis/pocket-codex). See [MIT license](LICENSE). The host uses [Remodex transport components](daemon/vendor/remodex/README.md) under Apache-2.0. It retains the Pocket Codex pairing protocol. Remodex end-to-end encryption is not included.
