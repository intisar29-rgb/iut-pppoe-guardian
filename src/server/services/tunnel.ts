import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { TunnelState } from '../../shared/types.js';
import { BIN_DIR } from '../config.js';

/**
 * Outbound Cloudflare Quick Tunnel controller using HTTP/2 transport (campus-firewall safe).
 * Auto-starts on daemon boot and auto-heals after PPPoE account switches so scanning the QR
 * code works seamlessly from mobile data / off-campus networks out of the box.
 */
export class TunnelService {
  private proc: ChildProcess | null = null;
  private keepAliveDesired = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private state: TunnelState = {
    status: 'stopped',
    publicUrl: null,
    provider: null,
    startedAt: null,
    error: null,
    binaryInstalled: false,
  };
  private readonly localPort: number;
  private readonly onChange?: (state: TunnelState) => void;
  private readonly onNewPublicUrl?: (url: string) => void;

  constructor(
    localPort: number,
    onChange?: (state: TunnelState) => void,
    onNewPublicUrl?: (url: string) => void
  ) {
    this.localPort = localPort;
    this.onChange = onChange;
    this.onNewPublicUrl = onNewPublicUrl;
    this.state.binaryInstalled = this.resolveBinaryPath() !== null;
  }

  getState(): TunnelState {
    this.state.binaryInstalled = this.resolveBinaryPath() !== null;
    return { ...this.state };
  }

  private localBinaryPath(): string {
    const ext = process.platform === 'win32' ? '.exe' : '';
    return path.join(BIN_DIR, `cloudflared${ext}`);
  }

  private resolveBinaryPath(): string | null {
    const localBin = this.localBinaryPath();
    if (fs.existsSync(localBin)) return localBin;

    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const check = spawnSync(cmd, ['cloudflared'], { encoding: 'utf8' });
    if (check.status === 0 && check.stdout.trim()) {
      return check.stdout.trim().split(/\r?\n/)[0];
    }
    return null;
  }

  async downloadCloudflaredIfMissing(): Promise<string> {
    const existing = this.resolveBinaryPath();
    if (existing) return existing;

    fs.mkdirSync(BIN_DIR, { recursive: true });
    const dest = this.localBinaryPath();

    let assetName = '';
    if (process.platform === 'win32') {
      assetName = 'cloudflared-windows-amd64.exe';
    } else if (process.platform === 'linux') {
      assetName =
        process.arch === 'arm64'
          ? 'cloudflared-linux-arm64'
          : process.arch === 'arm'
          ? 'cloudflared-linux-arm'
          : 'cloudflared-linux-amd64';
    } else if (process.platform === 'darwin') {
      throw new Error('On macOS, install cloudflared via `brew install cloudflared`.');
    } else {
      throw new Error(`Unsupported OS "${process.platform}" for automatic binary download.`);
    }

    const downloadUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/${assetName}`;
    const res = await fetch(downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download cloudflared binary (HTTP ${res.status}).`);
    }

    const tmpDest = `${dest}.tmp`;
    await pipeline(res.body as unknown as NodeJS.ReadableStream, fs.createWriteStream(tmpDest));
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpDest, 0o755);
    }
    fs.renameSync(tmpDest, dest);
    this.state.binaryInstalled = true;
    this.emit();
    return dest;
  }

  async start(autoDownload = true): Promise<TunnelState> {
    if (this.localPort <= 0) {
      return this.getState();
    }
    this.keepAliveDesired = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.proc && (this.state.status === 'running' || this.state.status === 'starting')) {
      return this.getState();
    }

    this.update({
      status: 'starting',
      publicUrl: null,
      provider: 'cloudflared',
      startedAt: null,
      error: null,
    });

    let binPath = this.resolveBinaryPath();
    if (!binPath) {
      if (!autoDownload) {
        this.update({
          status: 'error',
          error: 'cloudflared binary is not installed yet.',
        });
        return this.getState();
      }
      try {
        binPath = await this.downloadCloudflaredIfMissing();
      } catch (err) {
        this.update({
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
        this.scheduleReconnect();
        return this.getState();
      }
    }

    return new Promise<TunnelState>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve(this.getState());
        }
      };

      // Use --protocol http2 so university/dorm firewalls that block UDP QUIC 7844 always succeed
      const child = spawn(
        binPath!,
        [
          'tunnel',
          '--no-autoupdate',
          '--protocol',
          'http2',
          '--url',
          `http://127.0.0.1:${this.localPort}`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = child;

      const handleOutput = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !this.state.publicUrl) {
          const url = match[0];
          this.update({
            status: 'running',
            publicUrl: url,
            startedAt: new Date().toISOString(),
            error: null,
          });
          this.onNewPublicUrl?.(url);
          finish();
        }
      };

      child.stdout?.on('data', handleOutput);
      child.stderr?.on('data', handleOutput);

      child.on('error', (err) => {
        this.proc = null;
        this.update({
          status: 'error',
          publicUrl: null,
          error: `Tunnel error: ${err.message}`,
        });
        this.scheduleReconnect();
        finish();
      });

      child.on('exit', (code) => {
        this.proc = null;
        if (this.keepAliveDesired) {
          this.update({
            status: 'starting',
            publicUrl: null,
            error: code === 0 ? null : `Tunnel reconnecting (exit ${code})...`,
          });
          this.scheduleReconnect();
        } else if (this.state.status !== 'stopped') {
          this.update({
            status: 'stopped',
            publicUrl: null,
            error: null,
          });
        }
        finish();
      });

      setTimeout(() => {
        if (!settled && this.state.status === 'starting') {
          finish();
        }
      }, 16000);
    });
  }

  private scheduleReconnect(): void {
    if (!this.keepAliveDesired || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.keepAliveDesired) {
        void this.start(true);
      }
    }, 5000);
  }

  stop(): TunnelState {
    this.keepAliveDesired = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.update({
      status: 'stopped',
      publicUrl: null,
      provider: null,
      startedAt: null,
      error: null,
    });
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
    }
    return this.getState();
  }

  private update(patch: Partial<TunnelState>): void {
    this.state = {
      ...this.state,
      ...patch,
      binaryInstalled: this.resolveBinaryPath() !== null,
    };
    this.emit();
  }

  private emit(): void {
    this.onChange?.(this.getState());
  }
}
