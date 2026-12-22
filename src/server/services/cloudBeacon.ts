import crypto from 'node:crypto';
import { DashboardSnapshot } from '../../shared/types.js';

export interface CloudBeaconPayload {
  v: 1;
  tunnelUrl: string | null;
  updatedAt: string;
  snapshot: DashboardSnapshot;
}

/**
 * Encrypts { tunnelUrl, compactSnapshot } with AES-256-GCM using SHA-256(remoteAccessKey)
 * and publishes as <3.5KB text/plain to ntfy.sh (staying strictly below ntfy's 4,096-byte
 * inline message limit so it never turns into an attachment or JSON command payload).
 */
export class CloudBeaconService {
  private lastPublishedAtMs = 0;
  private lastPublishedTunnelUrl: string | null = null;
  private pendingTimer: NodeJS.Timeout | null = null;

  encryptBeaconPayload(payload: CloudBeaconPayload, accessKey: string): string {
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
      ts: payload.updatedAt,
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

    const delay = forceImmediate || tunnelChanged ? 150 : 1500;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      void this.publishNow(syncTopic, accessKey, tunnelUrl, getSnapshot());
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
      // Keep encrypted envelope strictly < 3,800 bytes so ntfy.sh stores it inline in `message`
      let logCount = 4;
      let envelope = '';
      while (logCount >= 0) {
        const compactSnapshot: DashboardSnapshot = {
          ...snapshot,
          accounts: snapshot.accounts.map((a) => ({
            ...a,
            openSessions: a.openSessions.slice(0, 1),
          })),
          logs: snapshot.logs.slice(0, logCount),
        };
        envelope = this.encryptBeaconPayload(
          {
            v: 1,
            tunnelUrl,
            updatedAt: new Date().toISOString(),
            snapshot: compactSnapshot,
          },
          accessKey
        );
        if (Buffer.byteLength(envelope, 'utf8') <= 3700 || logCount === 0) {
          break;
        }
        logCount -= 2;
      }

      // If roster is huge (>8 accounts) and still >3700 bytes, publish ultra-lean discovery + top fields
      if (Buffer.byteLength(envelope, 'utf8') > 3900) {
        const ultraCompact: DashboardSnapshot = {
          ...snapshot,
          accounts: snapshot.accounts.map((a) => ({ ...a, openSessions: [] })),
          alerts: snapshot.alerts.slice(0, 1),
          logs: [],
        };
        envelope = this.encryptBeaconPayload(
          {
            v: 1,
            tunnelUrl,
            updatedAt: new Date().toISOString(),
            snapshot: ultraCompact,
          },
          accessKey
        );
      }

      // CRITICAL: text/plain ensures ntfy.sh stores raw `envelope` inside `event.message`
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
  }
}
