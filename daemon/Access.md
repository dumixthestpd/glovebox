# Glovebox full access on macOS

Install the matching mobile plugin and Mac host. Keep the current pairing. Use the matching host first. Full access is off by default.

The release ZIP includes the mobile plugin and host. The optional verifier installer is built on the Mac because it checks the exact Node executable used for the build. If you have not staged it yet, follow [Build and stage on this Mac](#build-and-stage-on-this-mac) first.

## Enroll or reset

Run this command in Terminal on the Mac, as the regular account running Glovebox.

```sh
~/.local/bin/glovebox-access passwd
```

The system asks for local administrator approval through sudo. Choose a separate, unique Glovebox password of 15–256 characters and repeat it. Never type either password in a chat. If lost, run the following command on the Mac. It requires fresh administrator approval and replaces the old verifier without the old password.

```sh
~/.local/bin/glovebox-access reset
```

Use `status` to test the local socket, `revoke` to restart the verifier and close outstanding grants, and `remove` to unload the service and remove its protected installation and verifier record. These commands preserve the mobile pairing. The user-side installer and its staging files remain available for a future enrollment.

## Session controls

Tap **Unlock** in the chat composer. Enter the separate Glovebox password or choose a previously registered passkey. The **Full mm:ss** button shows how long this chat has left. Normal follow-ups share that authorization. Sending messages leaves the deadline unchanged. **Extend** restarts the chosen interval. **Time** changes it after verification. Choose whole minutes (default 15, zero for no timer) or a future local date and time. With no timer a stalled turn may retain access indefinitely. Expired grants require fresh verification. The `@full ` prefix on the updated client opens the same prompt when locked. Older dev.10 clients retain their single-request behavior.

In **This chat** mode, tap **Full mm:ss** to lock immediately. **Stop**, disconnect, session or workspace changes and the Mac revoke command also end access. The Mac interrupts the active authorized turn. Completed changes persist and independently launched processes may continue. Each Mac folder approval requires a separate password check, gives two minutes to select one folder and persists the chosen folder grant on the Mac.

### Background turns

Choose **Unlock → One background turn** and choose the time limit before approval. Each authorization applies to one turn. The countdown starts at approval. Steer stays within the current turn. A queued follow-up needs its own authorization for Full access.

Once the Mac accepts the turn, it can keep running after a tab switch, screen lock or network loss. Keep the Mac awake and the daemon running. Use **Stop** while connected or revoke access on the Mac. An offline stop cannot reach the Mac until the device reconnects. The deadline ends Glovebox access. Files already written and independently launched processes may remain.

Return to the same running Obsidian instance to receive buffered results. The Mac keeps up to 1,000 recent events and retains completed background results for about 30 minutes. Force-quitting the app or an OS process eviction can lose the live connection. Open **Review** in the composer to queue new proposals for later. The Mac stores pending proposals per paired client and Vault until saved or discarded. They can include full file contents. Review them after reconnecting. Only new Markdown and text files with explicit destination folders support batch preview. Existing files require a matching source read in that turn and a fresh content check at review. Offline reads still need the device. If a save acknowledgment was lost, check the destination first. Review pending changes on the device and verify the destination before retrying.

### Host permissions

Full access runs with the host account's file and network permissions. It does not grant macOS administrator rights. It can expose personal files, modify user startup items and change other software running under the same account. Only use trusted builds and trusted Obsidian plugins. A malicious client could capture typed credentials. A compromised user account could replace the installer or application, so this is not isolation from arbitrary code already running as the account owner.

## Optional private passkeys

Run `python3 scripts/glovebox_passkeys.py PRIVATE_IPV4` on the Mac. Supply the Mac’s private IPv4 address as seen from the tablet. The script needs OpenSSL, creates a new private directory at `~/.glovebox/passkey` and refuses to replace an existing one. Save the printed SHA-256 root fingerprint. The script discards the signing key after issuing a one-year TLS certificate for `glovebox.home.arpa`. Keep `key.pem` on the Mac.

Restart the matching Glovebox host. Its optional TLS listener shares the host’s private bind address on TCP 18443. Keep this port private and reachable through the same network as the daemon. In userspace mesh mode the mesh can forward to a loopback listener. The endpoint serves the WebAuthn page and answers DNS-over-HTTPS for this single private name. It never forwards DNS queries.

1. In Glovebox, open **Mac workspace → Save profile**. This saves the public certificate and split-DNS settings as `Glovebox.mobileconfig` in the current Vault. Open the profile from Files. Inspect its two payloads and compare the certificate fingerprint with the Mac before trusting it. The profile is unsigned. Install it only on your own device.
2. Install the profile in iPad Settings, then follow [Apple’s certificate trust instructions](https://support.apple.com/102390). Check that Safari opens `https://glovebox.home.arpa:18443/` without warnings. If your VPN or existing DNS profile overrides split DNS, map that one name to the Mac’s private address in your own private DNS. You can keep using password authentication without installing a profile.
3. Choose **Mac workspace → Register**. Enter the password and open the private page in the browser. Confirm the passkey prompt and return to the same Obsidian window within two minutes. Use **Unlock → Use passkey** on subsequent connections. Keep the network connected. Android clients need a trusted private certificate and private name resolution on their device.
4. To disable passkeys, move the private passkey directory out of the configured path and restart the host. Remove the profile from iPad Settings and delete the passkey in your password manager. Before certificate expiration, replace the private directory and profile, verify the new fingerprint and register again. A Mac password reset invalidates old passkey registrations.

## How the verifier works

The Mac command installs a local LaunchDaemon named `local.glovebox.access` under `/Library/LaunchDaemons`. It runs as nobody from the administrator-owned `/Library/GloveboxAccess`, using about 122 MiB of disk plus one idle Node process. It starts with macOS until removed and listens only on a local Unix socket. The dedicated installer stages an additional copy of the runtime. No network ports, remote login or public services are added.

Enrollment stores an OPAQUE registration record and server setup. Login uses @serenity-kit/opaque and a one-use HMAC over the requested action. The verifier limits outstanding or failed starts to five per minute. The host checks the paired socket, Vault, runtime and session and holds a short-lived grant in memory. It watches for verifier replacement or removal. Passkeys use SimpleWebAuthn with origin, challenge and user verification checks. The Mac stores public credentials bound to the paired client and verifier enrollment. The chat still requires a trusted private connection. The browser certificate protects the private HTTPS page only.

## Build and stage on this Mac

Use the matching source tag on the Mac with a trusted standalone Node 24 executable linked only against macOS libraries. Check the executable with `otool -L "$(command -v node)"`. If it links libraries from writable locations such as Homebrew, switch to a standalone Node 24 distribution first.

From the source checkout with that Node first on PATH, run the following commands as your normal account.

```sh
npm ci
export GLOVEBOX_VERIFIER_NODE="$(command -v node)"
npm run build:daemon
install -d -m 700 ~/.local/share/Glovebox/Access
mkdir -p ~/.local/bin
install -m 700 "$GLOVEBOX_VERIFIER_NODE" ~/.local/share/Glovebox/Access/node
install -m 600 daemon/dist/verify.cjs ~/.local/share/Glovebox/Access/verify.cjs
install -m 700 daemon/dist/glovebox-access ~/.local/bin/glovebox-access
```

The command uses a fixed launchd manifest and checks the staged runtime and verifier against build-time hashes. If your Mac lacks `/opt/homebrew/bin/node`, invoke the installer as `~/.local/share/Glovebox/Access/node ~/.local/bin/glovebox-access passwd`. Keep the installer local. Install the matching daemon separately. Before changing the verifier runtime version, remove the previous protected installation and enroll again.
