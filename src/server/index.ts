import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DB_PATH, DEFAULT_PORT, KEY_PATH, getLanUrls } from './config.js';
import { VaultCrypto } from './crypto.js';
import { GuardianDatabase } from './db.js';
import { GuardianEngine } from './engine/guardian.js';
import { createGuardianHttpServer } from './api/httpServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.resolve(process.cwd(), 'dist/public');

const vault = new VaultCrypto(KEY_PATH);
const db = new GuardianDatabase(DB_PATH, vault);
const engine = new GuardianEngine({ db, port: DEFAULT_PORT });
const server = createGuardianHttpServer({
  engine,
  staticDir: staticDir || path.resolve(__dirname, 'public'),
});

server.listen(DEFAULT_PORT, '0.0.0.0', () => {
  engine.start();
  const lan = getLanUrls(DEFAULT_PORT);
  console.log(`\n========================================================`);
  console.log(`  IUT PPPoE Guardian Daemon Active`);
  console.log(`  Local Console : http://localhost:${DEFAULT_PORT}`);
  if (lan.length > 0) {
    console.log(`  Dorm LAN URL  : ${lan.join(' , ')}`);
  }
  console.log(`  Database      : ${DB_PATH}`);
  console.log(`========================================================\n`);
});

function shutdown() {
  console.log('\nShutting down IUT PPPoE Guardian cleanly...');
  engine.stop();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
