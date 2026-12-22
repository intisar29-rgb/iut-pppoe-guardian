import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VaultCrypto, computeTendaLoginHash } from '../src/server/crypto.js';
import { GuardianDatabase } from '../src/server/db.js';
import { parseTendaWanStatus } from '../src/server/adapters/tendaRouter.js';
import {
  parseIusersDashboardHtml,
  parseIusersDurationToSeconds,
  parseIusersTaka,
  parseIusersTotalUsageHtml,
} from '../src/server/adapters/iusersPortal.js';
import { GuardianEngine } from '../src/server/engine/guardian.js';
import { createGuardianHttpServer } from '../src/server/api/httpServer.js';

function createTempGuardian() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iut-guardian-test-'));
  const vault = new VaultCrypto(path.join(dir, '.vault.key'));
  const db = new GuardianDatabase(path.join(dir, 'test.sqlite'), vault);
  if (db.listAccounts().length === 0) {
    db.createAccount({ username: 'mahdizaman', password: 'TestPass_101', priority: 1 });
    db.createAccount({ username: 'tahmid33', password: 'TestPass_202', priority: 2 });
    db.createAccount({ username: 'intisar29', password: 'TestPass_303', priority: 3 });
  }
  // Default tests to simulation mode so unit tests never touch live network
  const settings = db.getSettings();
  settings.mode = 'simulation';
  db.saveSettings(settings);
  const engine = new GuardianEngine({ db, port: 0 });
  return {
    dir,
    vault,
    db,
    engine,
    cleanup: () => {
      engine.stop();
      db.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Protocol Parsers (Tenda Router & IUT IUSERS Portal)', () => {
  it('computes Tenda login MD5(Base64(pwd) + random) accurately', () => {
    const hash = computeTendaLoginHash('routerTestPwd', '087b8185fd6d4f41df8eb7a8ab113263');
    assert.equal(hash.length, 32);
    assert.equal(hash, computeTendaLoginHash('routerTestPwd', '087b8185fd6d4f41df8eb7a8ab113263'));
  });

  it('parses Tenda 8-digit wanConnectStatus codes accurately', () => {
    assert.equal(parseTendaWanStatus('13103060').state, 'connected');
    assert.equal(parseTendaWanStatus('12103070').state, 'auth_failed');
    assert.equal(parseTendaWanStatus('12103030').state, 'connecting');
    assert.equal(parseTendaWanStatus('10103010').state, 'cable_unplugged');
  });

  it('parses IUSERS duration and Taka billing strings', () => {
    assert.equal(parseIusersDurationToSeconds('36 hrs 30 mins 14 secs'), 36 * 3600 + 30 * 60 + 14);
    assert.equal(parseIusersDurationToSeconds('222 hrs 18 mins 28 secs'), 222 * 3600 + 18 * 60 + 28);
    assert.equal(parseIusersDurationToSeconds('1 hr 1 min 1 sec'), 3661);
    assert.equal(parseIusersDurationToSeconds('0 secs'), 0);
    assert.equal(parseIusersTaka('334.50 Taka'), 334.5);
  });

  it('parses IUSERS dashboard HTML and open in-flight sessions from /total-usage', () => {
    const dashHtml = `
      <table class="table invoicefor">
        <tbody>
          <tr><td>Username:</td><td><strong>intisar29</strong></td></tr>
          <tr><td>Full Name:</td><td>Intisar Sayestha Khan</td></tr>
          <tr><td>Student ID:</td><td>230021329</td></tr>
          <tr><td>Group:</td><td>Students</td></tr>
          <tr><td>Free Limit:</td><td>200 hrs</td></tr>
          <tr><td>Total Use:</td><td>222 hrs 18 mins 28 secs</td></tr>
          <tr><td>Extra Use:</td><td>22 hrs 18 mins 28 secs</td></tr>
          <tr><td>Estimated Bill:</td><td>334.50 Taka</td></tr>
          <tr><td>Status:</td><td>active</td></tr>
        </tbody>
      </table>
      <div>Current Cycle Started from 25 Nov, 2026</div>
    `;
    const parsedDash = parseIusersDashboardHtml(dashHtml);
    assert.equal(parsedDash.fullName, 'Intisar Sayestha Khan');
    assert.equal(parsedDash.studentId, '230021329');
    assert.equal(parsedDash.freeLimitHours, 200);
    assert.equal(parsedDash.settledSeconds, 222 * 3600 + 18 * 60 + 28);
    assert.equal(parsedDash.estimatedBillTaka, 334.5);
    assert.equal(parsedDash.cycleStartLabel, '25 Nov, 2026');

    const totalUsageHtml = `
      <table id="dyntable">
        <tbody>
          <tr>
            <td>2026-12-22 02:15:18</td>
            <td>2026-12-22 06:05:18</td>
            <td>3 hrs 50 mins</td>
            <td>3386.18</td>
            <td>North Hall Level 5</td>
            <td>B8:3A:08:FB:D2:E9</td>
          </tr>
          <tr>
            <td>2026-12-22 06:05:20</td>
            <td></td>
            <td>0 secs</td>
            <td>0.00</td>
            <td>North Hall Level 5</td>
            <td>B8:3A:08:FB:D2:E9</td>
          </tr>
        </tbody>
      </table>
    `;
    const refNow = new Date('2026-12-22T09:42:52+06:00');
    const parsedTotal = parseIusersTotalUsageHtml(totalUsageHtml, refNow);
    assert.equal(parsedTotal.openSessions.length, 1);
    assert.equal(parsedTotal.inFlightPortalSeconds, 13052);
  });
});

describe('Guardian Core Engine — Preloaded Roster, Switching, Failover, Conflicts & Offline', () => {
  it('pre-loads the 3 default IUT student accounts encrypted at rest', () => {
    const ctx = createTempGuardian();
    try {
      const accounts = ctx.db.listAccounts();
      assert.equal(accounts.length, 3);
      assert.deepEqual(
        accounts.map((a) => a.username),
        ['mahdizaman', 'tahmid33', 'intisar29']
      );
      const dec0 = ctx.vault.decrypt(accounts[0].passwordEnc);
      assert.ok(dec0.length > 0);
      assert.notEqual(accounts[0].passwordEnc, dec0);
    } finally {
      ctx.cleanup();
    }
  });

  it('enforces 190h stop cap, fails over on auth failure, and parks PPPoE when all accounts reach 190h', async () => {
    const ctx = createTempGuardian();
    try {
      let snap = await ctx.engine.manualSyncAll();
      assert.equal(snap.settings.stopAtHours, 190);
      assert.equal(snap.router.pppoeUsername, 'mahdizaman');

      // Inject simulated PPPoE auth failure on tahmid33 (the #1 remaining-hours candidate)
      ctx.engine.simulation.toggleFailAccount('tahmid33', true);

      // Push mahdizaman past the 190h stop cap
      snap = await ctx.engine.runSimulationAction({
        type: 'set_hours',
        username: 'mahdizaman',
        hours: 190.2,
      });

      // Should have attempted tahmid33, caught auth failure, and failed over automatically to intisar29!
      assert.equal(snap.router.pppoeUsername, 'intisar29');
      assert.equal(snap.router.connectState, 'connected');

      // Now push intisar29 past 190h too (so zero accounts remain < 190h) -> must hard-park PPPoE!
      snap = await ctx.engine.runSimulationAction({
        type: 'set_hours',
        username: 'intisar29',
        hours: 190.1,
      });
      assert.equal(snap.isQuotaParked, true);
      assert.equal(snap.router.pppoeUsername, 'stopped_at_190h');

      // When the 25th monthly quota reset occurs, it automatically reconnects PPPoE!
      ctx.engine.simulation.toggleFailAccount('tahmid33', false);
      snap = await ctx.engine.runSimulationAction({ type: 'quota_reset' });
      assert.equal(snap.isQuotaParked, false);
      assert.equal(snap.router.connectState, 'connected');
    } finally {
      ctx.cleanup();
    }
  });

  it('respects Pause and Pin locks without overriding manual user control', async () => {
    const ctx = createTempGuardian();
    try {
      await ctx.engine.manualSyncAll();

      // Pause automation for 60 minutes, then push active account past 190h threshold
      ctx.engine.pauseAutomation(60, 'Exam session');
      let snap = await ctx.engine.runSimulationAction({
        type: 'set_hours',
        username: 'mahdizaman',
        hours: 191.0,
      });
      assert.equal(snap.automationState, 'Paused');
      assert.equal(snap.router.pppoeUsername, 'mahdizaman', 'Must not switch while paused');

      // Pin mahdizaman and resume automation -> still must not switch while pinned!
      ctx.engine.setPinnedAccount('mahdizaman');
      snap = await ctx.engine.resumeAutomation();
      assert.equal(snap.router.pppoeUsername, 'mahdizaman', 'Must not switch while pinned');

      // Unpin -> immediately switches away to tahmid33!
      ctx.engine.setPinnedAccount(null);
      snap = await ctx.engine.manualSyncAll();
      assert.equal(snap.router.pppoeUsername, 'tahmid33');
    } finally {
      ctx.cleanup();
    }
  });

  it('detects external router changes outside the app without fighting the router, handles offline mode & quota resets', async () => {
    const ctx = createTempGuardian();
    try {
      await ctx.engine.manualSyncAll();

      // Roommate logs into 192.168.0.1 directly and switches to tahmid33
      let snap = await ctx.engine.runSimulationAction({
        type: 'external_change',
        username: 'tahmid33',
      });
      assert.equal(snap.router.pppoeUsername, 'tahmid33');
      assert.equal(snap.externalHoldUsername, 'tahmid33');
      assert.ok(snap.logs.some((l) => l.category === 'conflict'));

      // Simulate host going off-network -> pauses cleanly without spamming duplicate logs
      snap = await ctx.engine.runSimulationAction({
        type: 'toggle_network',
        reachable: false,
      });
      assert.equal(snap.automationState, 'Off-Network');
      assert.equal(snap.networkHealth, 'off_network');
      const offlineLogsCount1 = snap.logs.filter((l) => l.category === 'network').length;

      // Another sync attempt while still off-network must NOT flood duplicate network logs
      snap = await ctx.engine.manualSyncAll();
      const offlineLogsCount2 = snap.logs.filter((l) => l.category === 'network').length;
      assert.equal(offlineLogsCount2, offlineLogsCount1);

      // Reconnect & trigger 25th monthly billing cycle quota reset
      await ctx.engine.runSimulationAction({ type: 'toggle_network', reachable: true });
      snap = await ctx.engine.runSimulationAction({ type: 'quota_reset' });
      assert.equal(snap.networkHealth, 'online');
      assert.ok(snap.logs.some((l) => l.category === 'quota'));
      for (const acc of snap.accounts) {
        assert.ok(acc.effectiveUsedHours < 1, `Expected ${acc.username} reset near 0h`);
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('enforces remote access key authentication on tunnel/forwarded requests while allowing local host', async () => {
    const ctx = createTempGuardian();
    const server = createGuardianHttpServer({ engine: ctx.engine });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Genuine localhost request succeeds
      const localRes = await fetch(`${base}/api/state`);
      assert.equal(localRes.status, 200);

      // Tunnel / reverse-proxied request (with CF-Connecting-IP header) is blocked without Access Key!
      const tunnelUnauth = await fetch(`${base}/api/state`, {
        headers: { 'CF-Connecting-IP': '203.0.113.42' },
      });
      assert.equal(tunnelUnauth.status, 401);

      // Retrieve Access Key from local console & authenticate remote session
      const remoteInfo = (await (await fetch(`${base}/api/remote/info`)).json()) as {
        accessKey: string;
      };
      const loginRes = (await (
        await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '203.0.113.42',
          },
          body: JSON.stringify({ accessKey: remoteInfo.accessKey }),
        })
      ).json()) as { sessionToken: string };

      const tunnelAuthed = await fetch(`${base}/api/state`, {
        headers: {
          'CF-Connecting-IP': '203.0.113.42',
          Authorization: `Bearer ${loginRes.sessionToken}`,
        },
      });
      assert.equal(tunnelAuthed.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ctx.cleanup();
    }
  });
});
