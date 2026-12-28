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

## Optional full access on macOS

[Enroll the Mac verifier](daemon/Access.md), then tap **Unlock** in the mobile composer. Leave **This chat** selected for interactive work. Authenticate once for the active chat. Ordinary messages share one window. Choose minutes (default 15, zero for no timer) or a local end time. **Extend** restarts the interval. **Time** changes the limit after verification. Tap **Full mm:ss** to return to the restricted workspace. Stopping a turn, disconnecting or switching chats also ends the grant. The optional private passkey page uses the system browser. Keep credentials out of chat.

For a longer task, select **One background turn** before authenticating. The same time controls apply. The Mac can finish that turn while the device is disconnected or another tab is open. Access ends when the turn finishes, you stop it, the deadline passes or the Mac revokes it. The next message runs with workspace permissions. See [Background turns and reconnect limits](daemon/Access.md#background-turns).

## Chat tabs and split view

On mobile, the default is a main editor tab. In **Settings → Glovebox → General → Open Glovebox in**, choose **Main editor tab**, **Beside editor (split)**, or either sidebar. A split keeps both the document and the chat interactive. Layout preferences are saved locally for this Vault. A previously configured left sidebar or split is preserved until you choose another placement.

The commands **Open chat in a tab**, **Open chat beside the editor** and **Open chat in the right sidebar** also save the choice. They move the current chat with its draft. Use the tab’s close control to close the view. The + inside Glovebox starts another conversation. On versions that cannot move live views, save the draft and reopen Glovebox.

Glovebox retries a lost Mac connection three times after 0.8, 1.6 and 3.2 seconds. Connection attempts share the same retry budget. After a lasting outage, check history and reviews before trying again. Reconnecting resumes the existing turn without resending the original request. A rejected pairing requires fixing the pairing first.

## Choosing what to include

Select **More → Ask before adding** in the current chat to have Codex check the scope before drafting. For example, when space is tight on a reference sheet, it can ask whether to keep a diagram, replace it with a one-line rule or leave it out. Choose an option or give a custom answer. This preference guides the agent from the next turn. It grants no additional access. Use **Vault · Write** for a separate review before changes are saved.

Glovebox uses Codex's native question control. If the paired device reconnects to the same active turn, the Mac reopens an unanswered question for the remainder of its five-minute window. Skipping a question, cancelling the turn or reaching the deadline leaves the choice unanswered. For a task where the selection is already clear, leave the option off.

## Device file review

An SVG review opens on the proposed drawing. For an existing file, switch between **Current**, **Proposed** and **Source changes**. Edits in Source changes update the proposed preview when you return to it. The save button always saves the proposal. New SVG files have an expandable **Source** section. Glovebox renders each drawing as an isolated image and keeps its markup out of the app's document.

**Accept** saves one edit on the device and verifies the result. Accept, confirmed Discard and submitted feedback advance to the next pending item in the original list, wrapping once. **Keep for later** exits. New arrivals wait for your next pass. Drag the comparison handle to resize it or double-click to fit. With the handle focused, use the arrow keys to resize or Enter to fit. **Request changes** sends feedback to the same turn without saving. **Reject** closes the proposal. These decisions apply to text, file replacements and new attachments.

- `mobile_find` lists visible Vault files and folders. `mobile_read` returns a revision for the most recently read file. Use `mobile_replace` for a unique text passage, including CSV and Canvas text.
- For binary or long files, reading sends a temporary working copy to the paired host. `mobile_edit_file` proposes a same-extension replacement at the original device path. The host attempts to remove staged inputs when the turn ends. Agent-created outputs can persist. Keep sensitive data off untrusted hosts.
- `mobile_mkdir` requests approval to create one Vault folder under an existing parent. Older chats with only a filename argument on `mobile_deliver` can request a folder with a trailing slash, then deliver a workspace file by its Vault-relative destination. The Mac reads only the basename from the workspace root. In Write mode each step requires separate approval.
- `mobile_deliver` proposes a new file using the device attachment settings. Supply one filename at the workspace root. An optional `folder` targets an existing visible Vault folder. Host symlinks, hard links and nested paths are rejected.
- `mobile_move` proposes moving or renaming one visible file. The destination must be free, keep the extension and have an existing parent folder. Obsidian applies your link update preferences.
- `mobile_trash` proposes moving one file into the Vault's `.trash` folder. For duplicates, provide `keep` with the other path. The device checks both copies before review and again on confirmation. Check incoming links before accepting. Sync may propagate removals. Concurrent changes can still occur during an operation.
- Both actions require a fresh `mobile_read` of the source, its path and revision, and a verified device copy. Full applies valid changes automatically. Save and close non-Markdown editors first. Update both the host and plugin and start a new chat to obtain new tools. Existing Codex threads retain their original tool names. The folder delivery compatibility path also works in older chats with `mobile_deliver`.
- Edits and deliveries have an 8 MiB limit. For reading, ask for pages by their one-based PDF position, for example \`mobile_read(path="Course/Lecture.pdf#page=30,34-35")\`. Up to 16 pages are copied locally into a temporary PDF preserving the page content. The device also returns up to 4 preview images and extracts up to 4,000 characters per page for the agent. The device loads the original PDF into memory (64 MiB local limit). For other large files use the full path for automatic streaming or a zero-based inclusive byte range such as \`Data.bin#bytes=0-1048575\`. Read-only transfers use 1 MiB chunks, up to 256 MiB per request on devices with native range reads, otherwise the original must fit the 64 MiB local limit. Reopen the file after an interrupted transfer. Temporary files are removed at turn end. Hidden paths, including `.obsidian`, are excluded. Image previews, optional PDF pages and byte comparisons help inspect changes. Other formats may only show metadata and a byte summary. File editing depends on tools available on the host.
- Obsidian processes closed text edits through `Vault.process`. For binary replacements Glovebox checks the original bytes before writing and verifies the result afterwards. A concurrent sync can still race with that write. Check the file before retrying an uncertain save.
- Image generation requires a supporting model or a configured service. Export a generated image into the code workspace and use the same review flow.

The default code directory is under `~/Glovebox/<Vault name>/workspace/` on the Mac. Back up code you wish to keep before removing an inactive workspace. The shell write sandbox does not restrict every file read or external MCP action. A managed Codex Cloud job has no direct device connection.

## Attribution

Based on Pocket Codex (local source snapshot 7d621e82), derived from [Pocket Codex](https://github.com/kvarnelis/pocket-codex). See [MIT license](LICENSE). The host uses [Remodex transport components](daemon/vendor/remodex/README.md) under Apache-2.0. It retains the Pocket Codex pairing protocol. Remodex end-to-end encryption is not included.

## Reviewing changes

Glovebox opens the Markdown note at the first changed line. Review removed lines (−) and proposed lines (+) directly in the editor. The comparison updates as you edit the proposed replacement. Large rewrites show the full old and new text. The same review works for selections and mobile note edits. Attachment review uses Obsidian's PDF.js loader and browser image previews. Other binary formats show metadata and a byte comparison on replacement.

Use the arrows to jump between changes. The header shows the line and change number. **Edit draft** opens the proposed text. **Request changes** opens a feedback field and hides Accept until you cancel or send feedback. Tap **Revert** beside a change to undo it in the draft. Other edits remain available for review. In Write mode, accepting the draft writes it to the Vault. Glovebox handles review on the current device and uses jsdiff for line comparison. No companion plugin is required.

## Vault workspaces on the Mac

Choose **Vault · Write** in the mobile composer to set access for this chat. The default **Write** requires review for edits, new files, folders, moves and trash. **Read** allows searches and reads only. **Full** saves valid changes immediately, including moves and recoverable trash. Switching to another conversation in the same tab or reloading the plugin resets the mode to Write. Other tabs keep independent settings. You can reduce permissions during a turn. Wait for the turn to finish before increasing them. Full does not grant Mac access or MCP installation rights. Full also applies edits queued during that grant when Obsidian reconnects and is visible. Lowering access offline cancels pending automatic writes. Granting Full again leaves those drafts under **Awaiting approval**. **Conflict** means the device could not safely apply the change. A previous uncertain save always needs inspection. Older manual drafts stay manual.

Open **Review → Open edit** to return to an active inline proposal. The diff scrolls between the heading and action buttons. **Later** sends the proposal to the Mac queue. Use **Review** to see live edits and queued proposals together or defer future Write proposals. The Mac stores pending proposals per paired client and Vault until saved or discarded. They can include full file contents. Review them after reconnecting. Only new Markdown and text files with explicit destination folders support batch preview. Existing files require a matching source read in that turn and a fresh content check at review. Offline reads still need the device. If a save acknowledgment was lost, check the destination first.

Development build 0.1.0-dev.35 supports the dev.33 Mac daemon for resumable review downloads and a Codex build with named permission profiles. Tested with Codex CLI 0.177.3. Use the dev.35 daemon to send text patches from staged files. Earlier queued text files can be reviewed with the plugin alone. See [Migration and rollback](MIGRATION.md).

The first conversation in a new Vault creates an empty `~/Glovebox/<name>/workspace/`. All tabs in that Vault share one selection. A separate device using the same name starts with a separate project unless the Mac owner links it. The project UUID and device bindings live in `~/.glovebox/projects/<uuid>/project.json`. The adjacent `codex/` is a private CODEX_HOME with its own config, sessions, archives and databases. It links the host login. The Mac desktop settings and skills are no longer linked. Keep the private state off Vault sync.

Device notes come from the open Obsidian Vault. The mobile plugin keeps its conversation metadata in the existing `.claudian` directory. Preserve that directory during a Vault move. Project selection is local to each device. The host supports Codex device editing only. Keep the daemon on a trusted private network. Pairing checks client ID and source address. A Vault name is a routing label, not a separate authentication factor.

## Project permissions

By default, shell commands use the Codex `glovebox` profile with workspace writes, minimal runtime reads, no network and no extra temporary roots. MCP servers use their own permissions. Never grant access to folders containing private data, synced Vaults or unrelated projects. Selecting a write grant allows changes on the Mac without the device review step.

To approve a folder on mobile, open **Mac workspace → Choose** or **Link folder → Approve a new folder**. Enter the Glovebox password, navigate to a project subfolder and check its path and access level before confirming. Each approval is saved on the Mac immediately. **Save workspace** selects it for all chats in this Vault. Removing a link from a selection leaves its grant intact.

For command-line approval or revocation, run the following on the Mac with the daemon stopped. Set DAEMON to pocket-codexd.cjs, CONFIG to the daemon JSON path, HOST to its configured host folder, and ID to the project UUID from list.

```sh
python3 scripts/glovebox-projects.py list --config "$CONFIG"
node "$DAEMON" --project-folder "$ID" read "$HOME/Documents/ResearchPapers" "$HOST"
node "$DAEMON" --project-folder "$ID" write "$HOME/Documents/Projects/Slides" "$HOST"
node "$DAEMON" --project-folder "$ID" revoke "$HOME/Documents/ResearchPapers" "$HOST"
```

Use real subfolders of Documents, Desktop, Downloads, Developer or Projects. Hidden paths, symlinks, the host root and Documents/Obsidian are excluded. Restart the daemon to apply changes to running clients. On mobile tap **Mac workspace**, then **Choose** or **Link folder**, then **Save workspace**. Only explicitly granted folders appear. Up to eight references can be selected. If a grant was revoked, remove the link or choose **Use default**. Start a fresh chat to leave old conversation context behind.

## Mobile dictation

Tap **Voice** and allow microphone access. **Stop** transcribes, **Cancel** stops processing and keeps the recording. There is no elapsed-time cutoff. Keep the chat visible. Hiding the app or starting authorization stops capture. Device memory and available storage limit long recordings. **Audio** lets you choose a file up to 16 MiB if microphone access fails.

Glovebox saves the recording on this device and sends small audio packets to the paired Mac as you speak. A slow connection leaves the remaining bytes on the device. **Stop** finishes the upload and **Transcribing** starts after the Mac verifies the complete recording. **Cancel** keeps the local clip. The Mac expires an unfinished copy after five minutes of inactivity. Keep the private connection encrypted.

With FFmpeg available on the Mac, the original MP4, WebM or Ogg recording travels in packets of at most 48 KiB before transport encoding. The Mac converts it to mono 16 kHz audio for local Qwen. The decoder accepts only the verified recording. It has no network input. Without FFmpeg the device can send raw audio in small packets, which takes longer. The gateway looks for FFmpeg in /opt/homebrew/bin, /usr/local/bin and /usr/bin.

Qwen handles a recording of up to 20 minutes in one language decoding pass. It may divide longer audio internally. The gateway accepts up to 128 MiB of buffered uploads across devices and up to 128 MiB of decoded audio per recording. Available memory and the processing deadline can limit long jobs.

**More → Latest recording** keeps one recording per Vault on this device. Opening the composer prunes older recordings. Starting a new recording replaces the previous one when the new audio is stored. You can play, retry, reinsert or delete it. Device storage is outside synced notes.

**Play** works offline. **Retry** resumes an interrupted upload or retrieves the result if the reply was lost. The Mac keeps the latest incomplete upload or completed transcript per paired client in memory for five minutes, releasing audio after successful recognition. After expiry or a Mac restart, Retry uploads the saved audio again. A partially transcribed clip from an older plugin starts over as one recording. **Insert again** restores completed text. Both actions insert into the draft without sending a message.

Update both plugin and gateway for whole-recording dictation. Clients from dev.35 still divide recordings into separate transcription requests even on a newer Mac gateway.

On Apple Silicon, reuse a local Qwen3-ASR model and a Python environment with `mlx-audio` installed. The tested combination is Qwen3-ASR 1.7B 4-bit and `mlx-audio==0.6.10`. Set `GLOVEBOX_VOICE_PYTHON` to the absolute path of that Python executable and `GLOVEBOX_QWEN_MODEL` to the absolute path of its local model folder containing config.json and the weights. Set both in the daemon's environment and restart it. Without a configured model, text chat still works. Dictation does not download weights or use a cloud fallback.

## Vault reviews

**More → Vault reviews** groups versions of the same passage and source snapshot under **Earlier drafts**. Use **Review inline** to compare a changed note. An unchanged, uniquely matched passage can be approved against the current note. **Proposed edit** means the note or target passage still matches. **Conflict** means the passage changed or cannot be located reliably. **Needs checking** means the device has not verified the source. To resolve a conflict, highlight the intended passage in the note and tap **Use selection**. Compare **Version 1** (current text) with **Version 2** (agent draft). Keep version 1 to dismiss the proposal, use version 2 to replace the selection, or choose **Merge** to edit a copy of the draft and **Save merge**. To ask for a revision instead, choose **Request changes**, enter your instructions and tap **Submit feedback**. You can submit more feedback while the agent is busy. The Mac queues each comment for its original chat. Sending feedback moves the draft out of the pending count immediately. Under **Awaiting revision**, use **Return to pending** to bring it back if needed. If the draft disappears while you are typing, the agent gets your feedback and checks the current note before proposing another change.

Use **Accept** on a Markdown row to save one proposed edit without opening the comparison. **Accept all** processes the current eligible edits, new files, file replacements and folders in order, rechecking the source and access for every save. New arrivals, earlier versions, conflicts, revisions in progress, moves and deletions stay outside the batch. Close the list to stop before the next save. A completed write stays recorded while the device retries its Mac acknowledgement. Large queued reviews transfer in verified blocks and retry interrupted reads while the request is active.

For a new file, check **Save to** and tap **Accept** directly in the list to save without rendering a preview. **Review** still opens a preview. Direct acceptance requires write access. For an unconfirmed save with an explicit folder, Accept checks the exact destination. It creates a missing file, clears a byte-identical copy from the queue, or leaves a different file untouched and keeps the review pending.

Ask the agent to list, inspect, revise, archive or restore drafts with `mobile_review`. Read mode permits inspection only. Direct revision replaces the proposed text on its original base. The agent has no approval action. Archive history expires oldest first when the queue needs space (256 entries or 128 MiB per paired Vault).

### Install an MCP server

In **Mac workspace → MCP servers → Manage**, choose **Review** and read the destination and scope before selecting **Confirm installation**. The agent can request these presets by name and waits for the same review. Cancel leaves the configuration unchanged. After confirming, start a fresh chat to load the server.

| Preset | Use | Where it runs |
| --- | --- | --- |
| Zotero | Read local library metadata, annotations and PDF pages | Mac, installed with uv |
| [OpenAlex](https://github.com/cyanheads/openalex-mcp-server) | Find papers, authors and citation networks | openalex.caseyjhand.com |
| [PubChem](https://github.com/cyanheads/pubchem-mcp-server) | Look up compounds, structures, properties and references | pubchem.caseyjhand.com |
| [Calculator](https://github.com/cyanheads/calculator-mcp-server) | Evaluate expressions, convert units, simplify and differentiate | calculator.caseyjhand.com |
| Sequential Thinking | Break down multi-step reasoning | Mac, installed with npm |

The three hosted presets use third-party services. They receive the arguments of each call, including search text or formulas. Keep confidential material out of requests. Review is per project and per server, with no separate prompt for every query. Registration uses Codex's native HTTP support and an explicit tool list. It requires no package or API key. Availability depends on the host.

Local installers require the corresponding package manager on the daemon's PATH and install packages on the Mac. Server registration is project-specific. To remove a registration, set `CODEX_HOME` to the project's private Codex directory and run `codex mcp remove openalex` with the corresponding server ID. Local package files remain installed.

For a custom server, unlock **Full** and ask for native Codex registration. Glovebox instructs the agent to show the endpoint or pinned package, permissions and target project, wait for confirmation in chat, then use `codex mcp add` and verify with `codex mcp get`. This confirmation relies on the agent following instructions. Full access allows shell commands outside the project. For a host-enforced installation prompt, stay in workspace mode and use a preset. A registered server may still need sign-in before its tools work.

### Mobile chat titles

Glovebox uses the first message as a local label. Rename a conversation in chat history whenever you want. A saved title model from an older installation is ignored on mobile. The Mac daemon answers legacy title requests locally, without starting an auxiliary model.
