import { AttachmentStore } from './attachments.js';
import { AccessControl } from './access.js';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { Transport } from '../daemon/transport.js';
import { DaemonAdapter } from '../daemon/adapter.js';
import { createApp } from './app.js';
import { mobileOrigins } from './pairing.js';
import { PushNotifications } from './push.js';
import { LinuxComputerControl } from './computer-control.js';

const socket = process.env.CODEX_DAEMON_SOCKET;
if (!socket || !isAbsolute(socket)) throw new Error('Set CODEX_DAEMON_SOCKET to the absolute path of the selected existing daemon socket. No daemon will be started.');
const port = Number(process.env.PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be 1024–65535');
const transport = new Transport(socket);
const adapter = new DaemonAdapter(transport);
const access = new AccessControl(resolve(process.env.POCKET_STATE_DIR ?? '.local/access'));
const origin = process.env.PUBLIC_ORIGIN;
const push = new PushNotifications(access, adapter, origin?.startsWith('https:') ? origin : 'mailto:codex-pocket@localhost');
const app = createApp(adapter, port, {
  access, origin, push, mobileOrigins: mobileOrigins(process.env.POCKET_MOBILE_ORIGINS),
  workspace: {
    defaultRoot: resolve(process.env.POCKET_WORKSPACE_ROOT ?? homedir()),
    terminalBinary: process.env.POCKET_PTY_BIN,
  },
  attachments: new AttachmentStore(resolve(process.env.POCKET_ATTACHMENTS_DIR ?? '.local/attachments')),
  computerControl: new LinuxComputerControl({ display: process.env.CONTROL_DDC_DISPLAY }),
});
let stopped = false; let timer: NodeJS.Timeout | undefined; let delay = 1000; let inFlight = false;
function schedule() {
  if (!stopped && !timer && !inFlight) timer = setTimeout(() => { timer = undefined; void connect(); }, delay);
}
async function connect() {
  inFlight = true;
  try { await transport.connect(); delay = 1000; } catch { /* Status endpoint reports unavailability; never log transcripts. */ }
  inFlight = false;
  if (transport.state !== 'connected') { schedule(); delay = Math.min(delay * 2, 30_000); }
}
transport.on('state', () => {
  if (transport.state === 'offline') schedule();
});
app.server.listen(port, '127.0.0.1', () => { console.log(`Codex Pocket: ${app.origin} (loopback backend; authenticated access)`); void connect(); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; clearTimeout(timer); void app.close(); });
