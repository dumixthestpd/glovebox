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

The default code directory is under `~/Glovebox/<Vault name>/workspace/` on the Mac. Back up code you wish to keep before removing an inactive workspace. The shell write sandbox does not restrict every file read or external MCP action. A managed Codex Cloud job has no direct device connection.

## Attribution

Based on Pocket Codex (local source snapshot 7d621e82), derived from [Pocket Codex](https://github.com/kvarnelis/pocket-codex). See [MIT license](LICENSE). The host uses [Remodex transport components](daemon/vendor/remodex/README.md) under Apache-2.0. It retains the Pocket Codex pairing protocol. Remodex end-to-end encryption is not included.

## Reviewing changes

Glovebox opens the Markdown note at the first changed line. Review removed lines (−) and proposed lines (+) directly in the editor. The comparison updates as you edit the proposed replacement. Large rewrites show the full old and new text. The same review works for selections and mobile note edits. Attachment review uses Obsidian's PDF.js loader and browser image previews. Other binary formats show metadata and a byte comparison on replacement.

Use the arrows to jump between changes. The header shows the line and change number. **Edit draft** opens the proposed text. **Request changes** opens a feedback field and hides Accept until you cancel or send feedback. Tap **Revert** beside a change to undo it in the draft. Other edits remain available for review. Only accepting the draft writes it to the Vault. Glovebox handles review on the current device and uses jsdiff for line comparison. No companion plugin is required.

## Vault workspaces on the Mac

Glovebox uses the open Obsidian Vault name. Under `~/Glovebox/<Vault name>/`, code runs in `workspace/<device key>/` and Codex transcripts live in `sessions/<device key>/`. Each key is stable for the same host root, paired client and Vault name. Distinct devices keep separate drafts. The scope key includes the real host Vault path, the paired client ID and the mobile Vault name. Use distinct names for two mobile Vaults paired with the same Mac Vault and client.

Codex runtime state lives in `~/.glovebox/<device key>/`, outside the code folder. The runtime links the daemon account’s login, configuration and skills from its CODEX_HOME or ~/.codex. A provider-specific CODEX_HOME override does not select a different account in device mode. Never sync or share this private runtime directory. Vault notes and Obsidian chat records stay on the device. Older clients use the configured host folder name. Start a new conversation after upgrading or renaming a Vault. Existing sessions stay in their original locations.


## Vault settings (dev.7)

Install the matching daemon and client. In a mobile Codex tab, tap **Mac workspace** above the composer. Use **Choose** to give this Vault a dedicated writable project inside Documents, Desktop, Downloads, Developer, or Projects. Use **Link folder** for up to eight separate reference folders, then tap **Save workspace**. **Use default** returns to the private per-device workspace. Changes apply on the next turn. Each device remembers its own selection for each Vault. All tabs and future chats in that Vault use the same folders. A running turn finishes in its original workspace. When upgrading from dev.6, choose folders once per Vault. Older chat-specific grants stay inactive.

Codex can modify the selected Mac project without the device review step. Keep synced Vault copies out of that project. The configured host Vault, its ancestors and descendants, hidden paths, and symbolic links are excluded. Linked folders are read-only for the Codex shell. They guide the model's search. The shell can still read other Mac files, and MCP tools have their own permissions. Switching folders preserves conversation history. Start a fresh chat when you want to leave old context behind. Codex loads project settings according to its own project trust rules.

### Install an MCP server

In a fresh chat, ask to install Zotero or Sequential Thinking, or choose **Mac workspace → Manage → Review**. The Mac prepares a fixed-version installation and waits for **Confirm installation**. Cancel or dismiss to leave the configuration unchanged. Confirming affects all sessions using that Mac account's shared Codex settings. Open a new chat to load the server.

The included installers use uv for local read-only Zotero and npm for Sequential Thinking. Both require the corresponding package manager on the daemon's PATH. For other servers, use Codex on the Mac. The installer accepts preset names only. To remove a registration run `codex mcp remove zotero` or `codex mcp remove sequential-thinking` on the Mac. Package files remain installed.

### Mobile chat titles

Glovebox uses the first message as a local label. Rename a conversation in chat history whenever you want. A saved title model from an older installation is ignored on mobile. The Mac daemon answers legacy title requests locally, without starting an auxiliary model.
