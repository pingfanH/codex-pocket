import QRCode from 'qrcode';

export function mobileOrigin(value: string) {
  const url = new URL(value.trim());
  if (!['https:', 'http:'].includes(url.protocol) || url.pathname !== '/' ||
      url.search || url.hash || url.username || url.password) {
    throw new Error('Use a Pocket HTTP or HTTPS origin, without a path or credentials');
  }
  if (url.protocol === 'http:') {
    const parts = url.hostname.split('.');
    const [a, b] = parts.map(Number);
    if (parts.length !== 4 || !(a === 10 || a === 127 || a === 192 && b === 168 ||
        a === 172 && b >= 16 && b <= 31 || a === 100 && b >= 64 && b <= 127)) {
      throw new Error('Pocket HTTP pairing requires a private IPv4 address');
    }
  }
  return url.origin;
}

export function mobileOrigins(config: string | undefined) {
  return [...new Set((config ?? '').split(',').filter(value => value.trim()).map(mobileOrigin))];
}

export function pairingLink(address: string, code: string) {
  return 'lunel://pocket-connect?' + new URLSearchParams({ address, code });
}

export function pairingImage(link: string) {
  return QRCode.toDataURL(link, { width: 300, margin: 4 });
}

export function terminalPairingImage(link: string) {
  return QRCode.toString(link, { type: 'terminal', small: true });
}
