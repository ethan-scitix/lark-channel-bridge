import { createLarkChannel } from '@larksuite/channel';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { AppServer } from './rpc';
import { Session, type Binding } from './session';

function log(status: string) { console.error(new Date().toISOString(), status); }
const quiet = () => {};
async function main() {
  process.umask(0o077);
  const { appId, appSecret, owner } = JSON.parse(readFileSync(0, 'utf8'));
  if (!/^cli_\w+$/.test(appId) || !appSecret || !/^ou_\w+$/.test(owner)) throw new Error();
  const home = process.env.CODEX_HOME;
  if (!home) throw new Error();
  const socket = join(resolve(home), 'app-server-control/app-server-control.sock');
  const cwd = process.cwd();
  const scope = createHash('sha256').update(JSON.stringify([appId, owner, cwd])).digest('hex');
  const file = join(home, 'lark-' + scope + '.json');
  const state: Binding = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) :
    { chat: '', thread: '', seen: [] };
  const channel = createLarkChannel({
    appId, appSecret, source: 'lark-channel-bridge', domain: 'https://open.feishu.cn',
    policy: { dmMode: 'allowlist', dmAllowlist: [owner], requireMention: true },
    logger: { info: quiet, debug: quiet, trace: quiet, warn: quiet, error: () => log('sdk error') },
    handshakeTimeoutMs: 15000, httpTimeoutMs: 15000,
    keepalive: { enabled: true, onUnrecoverable: () => process.exit(1) },
  });
  let outbound = Promise.resolve();
  const session = new Session({ cwd, owner, allowFullAccess: process.env.BRIDGE_ALLOW_FULL_ACCESS === '1' },
    state, value => {
      writeFileSync(file + '.next', JSON.stringify(value), { mode: 0o600 });
      renameSync(file + '.next', file);
    }, (chat, text) => {
      outbound = outbound.then(async () => {
        for (const part of text.match(/[\s\S]{1,3000}/gu) ?? []) {
          const receipt = await channel.send(chat, { text: part });
          if (!receipt.messageId) throw new Error('missing receipt');
        }
        log('reply delivered');
      }).catch(() => log('reply failed'));
    });
  channel.on('message', message => session.receive(message));
  await channel.connect();
  log('Feishu connected');
  let delay = 1000;
  async function dial() {
    const client = new AppServer(socket, event => session.event(event), () => {
      session.disconnect();
      log('Codex disconnected');
      setTimeout(dial, delay);
      delay = Math.min(30000, 2 * delay);
    });
    try {
      await client.initialize();
      delay = 1000;
      await session.connect(client);
      log('Codex connected');
    } catch { client.close(); }
  }
  await dial();
}
main().catch(() => { log('startup failed'); process.exit(1); });
