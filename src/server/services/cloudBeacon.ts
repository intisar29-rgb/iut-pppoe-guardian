import crypto from 'node:crypto';
import { AccountStatus, AutomationState, DashboardSnapshot, OperatingMode, RouterConnectState } from '../../shared/types.js';

/**
 * Ultra-compact <1.2KB beacon schema so AES-256-GCM ciphertext is ALWAYS <1.8KB,
 * strictly below ntfy.sh's 4,096-byte inline message limit (even with 15+ accounts!).
 */
export interface SlimCloudBeacon {
  v: 2;
  u: string | null; // live tunnelUrl
  t: string; // ISO updatedAt
  m: OperatingMode;
  st: AutomationState;
  cap: number; // stopAtHours (190)
  lim: number; // monthlyLimitHours (200)
  rst: number; // billingCycleResetDay (25)
  cyc: string | null; // cycleStartLabel
  r: {
    ok: boolean;
    user: string | null;
    cs: RouterConnectState;
    code: string;
    up: number;
    ip: string | null;
    name: string | null;
    dev: number | null;
  };
  a: Array<{
    id: number;
    u: string;
    fn: string | null;
    sid: string | null;
    el: boolean;
    pr: number;
    ss: number;
    ifs: number;
    ex: number;
    tk: number;
    st: AccountStatus;
    act: boolean;
    pin: boolean;
  }>;
}

export class CloudBeaconService {
  private lastPublishedAtMs = 0;
  private lastPublishedTunnelUrl: string | null = null;
  private pendingTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;

  getLastPublishedAtMs(): number {
    return this.lastPublishedAtMs;
  }

  encryptSlimBeacon(payload: SlimCloudBeacon, accessKey: string): string {
    const key = crypto
      .createHash('sha256')
      .update(`guardian-cloud-v1:${accessKey}`, 'utf8')
      .digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([encrypted, tag]);
    return JSON.stringify({
      alg: 'A256GCM',
      iv: iv.toString('base64'),
      ct: combined.toString('base64'),
      ts: payload.t,
    });
  }

  hasPublishedCurrentTunnel(tunnelUrl: string | null): boolean {
    if (!tunnelUrl) return this.lastPublishedAtMs > 0;
    return this.lastPublishedTunnelUrl === tunnelUrl;
  }

  schedulePublish(opts: {
    syncTopic: string;
    accessKey: string;
    tunnelUrl: string | null;
    getSnapshot: () => DashboardSnapshot;
    forceImmediate?: boolean;
  }): void {
    const { syncTopic, accessKey, tunnelUrl, getSnapshot, forceImmediate } = opts;
    if (!syncTopic || !accessKey) return;

    const tunnelChanged = Boolean(tunnelUrl && tunnelUrl !== this.lastPublishedTunnelUrl);
    const minIntervalMs = 4 * 60 * 1000;
    const elapsed = Date.now() - this.lastPublishedAtMs;

    if (!forceImmediate && !tunnelChanged && elapsed < minIntervalMs) {
      return;
    }

    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const attemptPublish = async (attempt: number) => {
      const ok = await this.publishNow(syncTopic, accessKey, tunnelUrl, getSnapshot());
      if (!ok && attempt < 3) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void attemptPublish(attempt + 1);
        }, 15000);
      }
    };

    const delay = forceImmediate || tunnelChanged ? 150 : 1200;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      void attemptPublish(1);
    }, delay);
  }

  async publishNow(
    syncTopic: string,
    accessKey: string,
    tunnelUrl: string | null,
    snapshot: DashboardSnapshot
  ): Promise<boolean> {
    if (!syncTopic || !accessKey) return false;
    try {
      const slim: SlimCloudBeacon = {
        v: 2,
        u: tunnelUrl,
        t: new Date().toISOString(),
        m: snapshot.mode,
        st: snapshot.automationState,
        cap: snapshot.settings.stopAtHours,
        lim: snapshot.settings.monthlyLimitHours,
        rst: snapshot.settings.billingCycleResetDay,
        cyc: snapshot.accounts[0]?.cycleStartLabel || null,
        r: {
          ok: snapshot.router.reachable,
          user: snapshot.router.pppoeUsername,
          cs: snapshot.router.connectState,
          code: snapshot.router.statusCode,
          up: snapshot.router.wanConnectTimeSeconds,
          ip: snapshot.router.wanIp,
          name: snapshot.router.routerName,
          dev: snapshot.router.onlineDevices,
        },
        a: snapshot.accounts.slice(0, 12).map((acc) => ({
          id: acc.id,
          u: acc.username,
          fn: acc.fullName,
          sid: acc.studentId,
          el: acc.eligible,
          pr: acc.priority,
          ss: acc.settledSeconds,
          ifs: acc.inFlightSeconds,
          ex: acc.extraSeconds,
          tk: acc.estimatedBillTaka,
          st: acc.status,
          act: acc.isActiveOnRouter,
          pin: acc.isPinned,
        })),
      };

      const envelope = this.encryptSlimBeacon(slim, accessKey);

      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(syncTopic)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Priority: '1',
        },
        body: envelope,
        signal: AbortSignal.timeout(7000),
      });

      if (res.ok) {
        this.lastPublishedAtMs = Date.now();
        if (tunnelUrl) {
          this.lastPublishedTunnelUrl = tunnelUrl;
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  stop(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
