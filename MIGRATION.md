# Moving to Glovebox

The new ID is `glovebox`. Back up your Vault and disable Pocket Codex before activating Glovebox. Keep the old folder for rollback. Do not enable both plugins in one Vault.

Install the files under `.obsidian/plugins/glovebox/`. On first launch with empty plugin data, Glovebox checks `.obsidian/plugins/pocket-codex/data.json` and copies only the remote daemon URL. Existing Glovebox settings take priority. If the Pocket Codex file does not exist, the inherited Claudian Praetor migration remains available.

Glovebox continues using shared Vault settings and conversation history under `.claudian/`. Pairing state stays on the host and device. Confirm the host address before connecting. Pair again if required. Update the matching host daemon to enable attachment delivery. Start a fresh mobile Codex conversation after updating.

To roll back, disable Glovebox, restore the previous host binary if needed, and enable the previous plugin. Copies of notes and attachments already accepted remain in the Vault.
