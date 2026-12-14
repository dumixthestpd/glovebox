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

## Device file review

**Accept** saves one edit on the device and verifies the result. **Request changes** sends feedback to the same turn without saving. **Reject** closes the proposal. These decisions apply to text, file replacements and new attachments.

- `mobile_find` lists visible Vault files. `mobile_read` returns a revision for the most recently read file. Use `mobile_replace` for a unique text passage, including CSV and Canvas text.
- For binary or long files, reading sends a temporary working copy to the paired host. `mobile_edit_file` proposes a same-extension replacement at the original device path. The host attempts to remove staged inputs when the turn ends. Agent-created outputs can persist. Keep sensitive data off untrusted hosts.
- `mobile_deliver` proposes a new file using the device attachment settings. Supply one filename at the workspace root. Host symlinks, hard links and nested paths are rejected.
- Files are limited to 8 MiB. Hidden paths, including `.obsidian`, are excluded. Image previews, optional PDF pages and byte comparisons help inspect changes. Other formats may only show metadata and a byte summary. File editing depends on tools available on the host.
- Obsidian processes closed text edits through `Vault.process`. For binary replacements Glovebox checks the original bytes before writing and verifies the result afterwards. A concurrent sync can still race with that write. Check the file before retrying an uncertain save.
- Image generation requires a supporting model or a configured service. Export a generated image into the code workspace and use the same review flow.

The host uses a persistent code directory under `~/.pocket-codex/workspaces/` per Vault and device. Back up code you wish to keep before removing an inactive workspace. The shell write sandbox does not restrict every file read or external MCP action. A managed Codex Cloud job has no direct device connection.

## Attribution

Based on Pocket Codex (local source snapshot 7d621e82), derived from [Pocket Codex](https://github.com/kvarnelis/pocket-codex). See [MIT license](LICENSE). The host uses [Remodex transport components](daemon/vendor/remodex/README.md) under Apache-2.0. It retains the Pocket Codex pairing protocol. Remodex end-to-end encryption is not included.

## Reviewing changes

The Changes panel updates as you edit the proposed replacement. Strikethrough marks removals and underline marks additions. Large rewrites show the full old and new text. The same review works for selections and mobile note edits. Attachment review uses Obsidian's PDF.js loader and browser image previews. Other binary formats show metadata and a byte comparison on replacement.

Glovebox bundles the [Agent Change Review diff routines](vendor/agent-change-review/README.md). No companion install is required on mobile. For a second review of Markdown changes arriving through sync on a desktop, optionally install [Agent Change Review](https://github.com/nkampel/agent-change-review) on that desktop. It stores plaintext note snapshots in its plugin directory. Check sync exclusions before enabling it. Reverting there changes the synced file and does not send feedback to Codex.
