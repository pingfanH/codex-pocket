import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AccessControl } from './access.js';
import { mobileOrigin, mobileOrigins, pairingLink, terminalPairingImage } from './pairing.js';

const { values } = parseArgs({
  options: {
    revoke: { type: 'boolean' },
    address: { type: 'string' },
    qr: { type: 'boolean' },
  },
});
const addresses = mobileOrigins(process.env.POCKET_MOBILE_ORIGINS);
const address = values.address ? mobileOrigin(values.address) : addresses[0];
const directory = resolve(process.env.POCKET_STATE_DIR ?? '.local/access');
const code = new AccessControl(directory).pairingCode(values.revoke);
console.log(code);
if (address && (values.qr || process.stdout.isTTY)) {
  console.error('Lunel Connect · ' + address);
  console.error(await terminalPairingImage(pairingLink(address, code)));
  console.error('Pairing code: ' + code + ' (one use, expires in 10 minutes)');
} else if (process.stdout.isTTY || values.qr) {
  console.error('For the Lunel Connect QR code, pass --address with the Android HTTP or HTTPS origin.');
}
