Remodex phodex-bridge, Apache-2.0, from https://github.com/Emanuele-web04/remodex/tree/c06dcb16a7059603a41e26a2cb4a81b6d4b5514d/phodex-bridge
The daemon uses the original relay watchdog and adapts the Node Codex transport to a process managed by Pocket Codex. Changes are labelled in codex-transport.js. Device authentication and the client protocol remain Pocket Codex. This does not install the Remodex app, relay, or its encryption protocol.
Run node --test daemon/vendor/remodex/test/*.test.js.
