# Project migration and recovery

These instructions cover Glovebox dev.7 to dev.8. Older Pocket Codex notes follow below.

## Before upgrading

Finish active turns and stop the daemon. Keep the old executable, launch configuration, and a private backup of both ~/Glovebox and ~/.glovebox. Preserve the device Vault including its .claudian metadata. Keep the Mac host folder and existing pairing until the conversion completes. Do not run untrusted commands from the backup.

In the extracted release directory set CONFIG to the absolute path of the current daemon.json. The first command is a dry run.

```sh
python3 scripts/glovebox-projects.py migrate --config "$CONFIG"
python3 scripts/glovebox-projects.py migrate --config "$CONFIG" --apply
python3 scripts/glovebox-projects.py list --config "$CONFIG"
```

Conversion requires a matching paired client for every previous workspace. It stages the files, checks the SQLite databases, updates stored rollout and default working paths and swaps directories. Original folders remain in the printed private rollback directory. Do not merge the originals into the new directories. Old custom workspace selections require new Mac grants. Old global tools must be approved per project. Restart with the new daemon and confirm an old conversation resumes and a new chat opens. Update main.js, styles.css and manifest.json together in each Vault. Keep data.json.

## Rollback

Stop the daemon. Move both new roots aside together to retain any new work. Restore the two original roots from the printed directory, then the old executable, host path and launch settings. Use the old client. Retain both copies until you verify history and file counts. The move never erases a previous project on purpose. After a power failure inspect the rollback directory and its new subdirectory before retrying.

## Changing Vault names and devices

List the project IDs and paired device numbers with the daemon stopped. To add a new name or a paired device to an existing project, bind it before sending a message from that Vault. Unbind the old name if retiring it. This changes access to project history and work files. Use the device number from list. These commands preview changes unless you add --apply.

```sh
python3 scripts/glovebox-projects.py bind --project "$ID" --config "$CONFIG" --device 0 --vault "New name"
python3 scripts/glovebox-projects.py unbind --project "$ID" --config "$CONFIG" --device 0 --vault "Old name"
```

If a separate empty project already owns the new name, unbind it first. Unbinding leaves its files in place. The original Mac folder keeps its name. A bound device also needs its own Obsidian chat metadata to display existing chats. Concurrent cross-device editing of one chat is not supported.

## Moving to another Mac

Use a stopped, consistent backup. Copy the visible project folder and the matching hidden project directory together, retaining the UUID. Exclude auth.json, private credentials, locks and temporary data. Never follow symlinks to copy credentials. Review local config.toml for host paths and credentials. Pair devices and sign in on the destination afresh. Do not copy the daemon pairing file to the new host.

On any new host run the command below for each project, first in preview and then with --apply. Restore to the same workspace subfolder name. The command rebases supported state databases and clears device and external folder grants. Rebind each Vault explicitly and grant only reviewed paths. Use a compatible Codex version, keep the original backup, and verify a known thread before deleting any copy. Relocation does not rewrite historical chat text or convert incompatible database schemas.

```sh
python3 scripts/glovebox-projects.py relocate --project "$ID" --old-home /Users/previous
```

# Moving to Glovebox

The new ID is `glovebox`. Back up your Vault and disable Pocket Codex before activating Glovebox. Keep the old folder for rollback. Do not enable both plugins in one Vault.

Install the files under `.obsidian/plugins/glovebox/`. On first launch with empty plugin data, Glovebox checks `.obsidian/plugins/pocket-codex/data.json` and copies only the remote daemon URL. Existing Glovebox settings take priority. If the Pocket Codex file does not exist, the inherited Claudian Praetor migration remains available.

Glovebox continues using shared Vault settings and conversation history under `.claudian/`. Pairing state stays on the host and device. Confirm the host address before connecting. Pair again if required. Update the matching host daemon to enable attachment delivery. Start a fresh mobile Codex conversation after updating.

To roll back, disable Glovebox, restore the previous host binary if needed, and enable the previous plugin. Copies of notes and attachments already accepted remain in the Vault.

## Vault-scoped sessions in dev.3

Start a new chat in each Vault after updating the Mac and mobile plugin. Previous Codex sessions remain in their original store. Use the previous daemon to resume them. A fresh dev.3 session store cannot resume those threads. To avoid mixing Vaults, Glovebox never imports global Codex history automatically. Earlier device workspaces under `~/.pocket-codex/workspaces/` remain untouched. Copy only the outputs you need into the corresponding new workspace. Rename Vaults before starting new work if they share the same name and pairing.
