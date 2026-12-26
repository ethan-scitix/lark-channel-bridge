# Shared Codex sessions over SSH

Run the bridge next to an existing Codex App Server on Linux. Desktop connects over SSH and the bridge connects over the same Unix socket. Both clients must use the same remote account, CODEX_HOME, and absolute project directory. Tested with codex-cli 0.180.0. This mode has a separate entry point and does not use the local CLI adapter, management console or job queue.

## Setup

1. Install the pinned dependencies with pnpm install --frozen-lockfile and build with pnpm build. Use Node 22 for building. Use this fork's bin/lark-channel-bridge.mjs for the commands below.
2. Keep HOME, CODEX_HOME, TMPDIR, caches and the project on persistent storage. Use a private directory, umask 077 and a single writer host. Start codex app-server --listen unix:// under a service manager. Configure its model provider independently. Never expose its socket to the network.
3. In Feishu, enable the bot, WebSocket events and im.message.receive_v1. Grant direct message read and bot message send access. Identify the owner's open_id for this exact app. Other WebSocket consumers of the same app can compete for events.
4. Run the bridge from the project directory. Provide one JSON object on stdin, with string fields appId, appSecret and owner. Close stdin after writing. Use a secret manager that writes directly to the pipe. Replace the example paths and secret reader below.

~~~sh
umask 077
export CODEX_HOME=/shared/private/codex
cd /shared/private/project
secret-reader read-json feishu-bridge | node /shared/bridge/bin/lark-channel-bridge.mjs shared
~~~

Keep the bot secret out of the App Server environment. Exclude provider keys from tool environments, disable shell snapshots where appropriate, and disable core dumps. An unrestricted shell running as the same user can still inspect other processes. Use a dedicated identity and restricted mounts for sensitive work. Make the service manager reacquire credentials at startup. Restarting the bridge preserves the server. Restarting the server can terminate running turns.

## Direct messages

Only the configured owner's private text messages are accepted. One binding per app, owner and project is persisted atomically in CODEX_HOME with the last 512 message IDs. Run one instance per bot. No group chat, media, card or meeting features are enabled in this mode.

| Message | Behavior |
| --- | --- |
| /sessions | List the latest 20 sessions in this exact directory, including Desktop sessions. |
| /attach THREAD_ID | Subscribe to an existing session without changing its policy. |
| /status | Show the live turn ID, progress and pending prompts. |
| /last | Recover the latest agent message after a delivery outage. |
| Plain text | Steer an active turn using its expected ID or start a new turn on the idle thread. |
| /stop | Request interruption of the observed turn. Check external work separately. |
| /detach | Unsubscribe without stopping work. |
| /new | Create a session with server defaults. |
| /approve CODE or /deny CODE | Decide a pending command or file approval once. Review incomplete details in Desktop. |
| /answer CODE TEXT | Answer a prompt, one line per question. Use Desktop for sensitive input. |

Keep BRIDGE_ALLOW_FULL_ACCESS unset by default. Setting it to 1 enables an additional explicit /new-full command. This creates a session with danger-full-access and approvalPolicy never. Only use it in an isolated environment for trusted tasks. A directory filter limits session discovery and does not restrict shell access.

After reconnect the bridge resumes the saved thread. A timeout can leave delivery uncertain. Check /status and /last before resending any action. The bridge never automatically retries a failed steer as a fresh turn. Request codes expire when resolved or disconnected. Desktop handles unsupported prompts. The bridge has no durable outbound queue.

## Acceptance

Start a multi-step task in the remote Desktop project. Disconnect Desktop, select the thread in Feishu, and compare the turn ID before and after sending an update. Reconnect Desktop, check the same turn, and send another update there. Confirm the final response in both clients. Run pnpm exec vitest run tests/unit/shared.test.ts for the offline policy and routing tests.
