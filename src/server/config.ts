import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface SeedAccount {
  username: string;
  password: string;
  priority: number;
}

// Lightweight zero-dependency .env loader so credentials stay out of git history
function loadLocalDotEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {}
}

loadLocalDotEnv();

export const DEFAULT_PORT = Number(process.env.PORT || 3456);
export const DATA_DIR = process.env.GUARDIAN_DATA_DIR || path.resolve(process.cwd(), 'data');
export const DB_PATH = path.join(DATA_DIR, 'guardian.sqlite');
export const KEY_PATH = path.join(DATA_DIR, '.vault.key');
export const BIN_DIR = path.join(DATA_DIR, 'bin');

export const DEFAULT_ROUTER_URL = process.env.ROUTER_URL || 'http://192.168.0.1';
export const DEFAULT_ROUTER_ADMIN_PWD = process.env.ROUTER_ADMIN_PWD || '';
export const DEFAULT_PORTAL_URL = process.env.PORTAL_URL || 'http://10.220.20.12';

function parseSeedAccounts(): SeedAccount[] {
  const raw = process.env.SEED_ACCOUNTS || '';
  if (!raw.trim()) return [];
  return raw
    .split(',')
    .map((item, idx) => {
      const sep = item.indexOf(':');
      if (sep <= 0) return null;
      return {
        username: item.slice(0, sep).trim(),
        password: item.slice(sep + 1).trim(),
        priority: idx + 1,
      };
    })
    .filter((x): x is SeedAccount => x !== null && x.username.length > 0);
}

export const PRELOADED_ACCOUNTS: SeedAccount[] = parseSeedAccounts();

export function getLanUrls(port: number): string[] {
  const ips: string[] = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  const rank = (ip: string) =>
    ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  ips.sort((a, b) => rank(a) - rank(b));
  return ips.map((ip) => `http://${ip}:${port}`);
}
