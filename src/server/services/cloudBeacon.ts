import crypto from 'node:crypto';
import { DashboardSnapshot } from '../../shared/types.js';

export interface CloudBeaconPayload {
  v: 1;
  tunnelUrl: string | null;
  updatedAt: string;
  snapshot: DashboardSnapshot;
}

/**
 * Encrypts { tunnelUrl, snapshot } with AES-256-GCM using SHA-256(remoteAccessKey)
 * and publishes to a zero-cost ntfy.sh relay channel so a permanent static
 * GitHub Pages dashboard (https://<user>.github.io/iut-pppoe-guardian/) can:
 *  1) Automatically discover the current live *.trycloudflare.com URL even after PC reboots!
 *  2) Decrypt & display the latest cached usage stats even when the dorm PC is turned off!
 */
export class CloudBeaconService {
  private lastPublishedAtMs = 0;
  private lastPublishedTunnelUrl: string | null = null;
  private pendingTimer: NodeJS.Timeout | null = null;

  encryptBeaconPayload(payload: CloudBeaconPayload, accessKey: string): string {
    const key = crypto.createHash('sha256').update(`guardian-cloud-v1:${accessKey}`, 'utf8').digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    // WebCrypto AES-GCM expects ciphertext || 16-byte authTag concatenated
    const combined = Buffer.concat([encrypted, tag]);
    return JSON.stringify({
      alg: 'A256GCM',
      iv: iv.toString('base64'),
      ct: combined.toString('base64'),
      ts: payload.updatedAt,
    });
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
    const minIntervalMs = 4 * 60 * 1000; // Throttle routine sync beacons to 1 per 4 mins
    const elapsed = Date.now() - this.lastPublishedAtMs;

    if (!forceImmediate && !tunnelChanged && elapsed < minIntervalMs) {
      return;
    }

    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }

    const delay = forceImmediate || tunnelChanged ? 400 : 2000;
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
      // Keep beacon snapshot compact (<28 KB) by trimming logs to the latest 25 entries
      const compactSnapshot: DashboardSnapshot = {
        ...snapshot,
        logs: snapshot.logs.slice(0, 25),
      };
      const envelope = this.encryptBeaconPayload(
        {
          v: 1,
          tunnelUrl,
          updatedAt: new Date().toISOString(),
          snapshot: compactSnapshot,
        },
        accessKey
      );

      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(syncTopic)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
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
