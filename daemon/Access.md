# Glovebox full access on macOS

Install the matching mobile plugin and Mac host. Keep the current pairing. An existing device conversation is required. The first message in a new chat uses the default restricted profile.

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

## Authorize a request

In an existing Glovebox chat, start a message with `@full ` followed by the request. Check the action shown, then enter the Glovebox password in the dedicated modal. Cancel to abandon it. Authorization covers only that request on the current runtime and session, for at most 15 minutes. Stop the turn to withdraw access. Disconnecting or resetting the verifier stops the privileged runtime. Send follow-ups normally. Steer and attach are disabled for this turn. Do not assume that stopping rolls back changes or ends independently launched processes.

Full access runs with the host account's file and network permissions. It does not grant macOS administrator rights. It can expose personal files, modify user startup items and change other software running under the same account. Only use trusted builds and trusted Obsidian plugins. A malicious client could capture typed credentials. A compromised user account could replace the installer or application, so this is not isolation from arbitrary code already running as the account owner.

## How the verifier works

The Mac command installs a local LaunchDaemon named `local.glovebox.access` under `/Library/LaunchDaemons`. It runs as nobody from the administrator-owned `/Library/GloveboxAccess`, using about 122 MiB of disk plus one idle Node process. It starts with macOS until removed and listens only on a local Unix socket. The dedicated installer stages an additional copy of the runtime. No network ports, remote login or public services are added.

Enrollment stores an OPAQUE registration record and server setup. Login uses @serenity-kit/opaque with Argon2id and a one-use HMAC of the serialized request, including its runtime and session. The local verifier allows five outstanding or failed starts per minute. The host and existing paired transport still require a trusted private connection. This protocol authenticates the request and does not encrypt the entire chat.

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
