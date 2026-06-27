import * as os from 'os';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export function getLocalIP(): string {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

const UUID_FILE = path.join(os.homedir(), '.mirror-uuid');

export function getOrCreateUUID(): string {
  if (fs.existsSync(UUID_FILE)) {
    return fs.readFileSync(UUID_FILE, 'utf8').trim();
  }
  const uuid = crypto.randomUUID();
  fs.writeFileSync(UUID_FILE, uuid);
  return uuid;
}
