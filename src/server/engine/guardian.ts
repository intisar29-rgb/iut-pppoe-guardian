import { EventEmitter } from 'node:events';
import {
  AccountView,
  AutomationState,
  DashboardSnapshot,
  NetworkHealth,
  OperatingMode,
  PARKED_PPPOE_USERNAME,
  PortalSession,
  RouterSnapshot,
  SystemAlert,
  TunnelState,
} from '../../shared/types.js';
import { getLanUrls } from '../config.js';
import { maskSecret } from '../crypto.js';
import { AccountRow, GuardianDatabase, PersistedRuntimeState, PersistedSettings } from '../db.js';
import {
  AdapterUnreachableError,
  PortalCredentialsError,
  PortalUsageResult,
  RouterAdapter,
  RouterAuthError,
  UsagePortalAdapter,
} from '../adapters/interfaces.js';
import { IusersPortalAdapter } from '../adapters/iusersPortal.js';
import { SimulationEnvironment } from '../adapters/simulation.js';
import { TendaRouterAdapter } from '../adapters/tendaRouter.js';
import { NotifierService } from '../services/notifier.js';
import { TunnelService } from '../services/tunnel.js';
import { CloudBeaconService } from '../services/cloudBeacon.js';
import { OperationCoordinator } from './coordinator.js';
import {
  computeAccountView,
  computeActiveProjection,
  computeSnapshotVelocityHoursPerDay,
} from './estimator.js';

interface SimCachedUsage {
  fullName: string | null;
  studentId: string | null;
  accountGroup: string | null;
  portalStatus: string | null;
  settledSeconds: number;
  inFlightSeconds: number;
  extraSeconds: number;
  estimatedBillTaka: number;
  activeSessionCount: number;
  openSessions: PortalSession[];
  historicalHoursPerDay: number | null;
  cycleStartLabel: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
}

export class GuardianEngine extends EventEmitter {
  public readonly db: GuardianDatabase;
  public readonly notifier: NotifierService;
  public readonly tunnel: TunnelService;
  public readonly cloudBeacon: CloudBeaconService;
  public readonly simulation: SimulationEnvironment;
  private readonly coordinator: OperationCoordinator;
  private readonly liveRouter: TendaRouterAdapter;
  private readonly livePortal: UsagePortalAdapter;
  private readonly port: number;

  private networkHealth: NetworkHealth = 'online';
  private simNetworkHealth: NetworkHealth = 'online';
  private lastFatalError: string | null = null;

  private liveRouterSnapshot: RouterSnapshot = GuardianEngine.emptyRouterSnapshot();
  private simRouterSnapshot: RouterSnapshot = GuardianEngine.emptyRouterSnapshot();
  private simUsageByUser = new Map<string, SimCachedUsage>();
  private simLastPortalSyncAt: string | null = null;
  private simLastRouterSyncAt: string | null = null;
  private simExpectedRouterUser: string | null = null;

  private nextScheduledCheckAtMs: number | null = null;
  private lastFullCheckAtMs = 0;
  private lastHeartbeatAtMs = 0;
  private lastOfflineProbeAtMs = 0;
  private lastBeaconHeartbeatAtMs = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(opts: {
    db: GuardianDatabase;
    port: number;
    liveRouter?: RouterAdapter;
    livePortal?: UsagePortalAdapter;
  }) {
    super();
    this.db = opts.db;
    this.port = opts.port;

    this.coordinator = new OperationCoordinator(() => {
      this.broadcastState();
    });

    this.liveRouter =
      (opts.liveRouter as TendaRouterAdapter) ||
      new TendaRouterAdapter({
        getBaseUrl: () => this.db.getSettings().routerUrl,
        getAdminPassword: () => {
          const enc = this.db.getSettings().routerPasswordEnc;
          return enc ? this.db.vault.decrypt(enc) : '';
        },
      });

    this.livePortal =
      opts.livePortal ||
      new IusersPortalAdapter({
        getBaseUrl: () => this.db.getSettings().portalUrl,
      });

    const seedAccounts = this.db.listAccounts().map((a) => ({
      username: a.username,
      password: this.db.vault.decrypt(a.passwordEnc),
      fullName: a.fullName,
      studentId: a.studentId,
      settledSeconds: a.settledSeconds,
    }));
    this.simulation = new SimulationEnvironment(seedAccounts);

    this.notifier = new NotifierService(this.db);
    this.cloudBeacon = new CloudBeaconService();
    this.tunnel = new TunnelService(
      this.port,
      () => {
        this.broadcastState();
      },
      (publicUrl) => {
        this.publishCloudBeacon(true);
        const pairUrl = this.buildRemotePairUrl(publicUrl);
        this.db.addLog({
          category: 'network',
          level: 'success',
          title: 'Off-campus HTTPS remote link ready',
          details: publicUrl,
          mode: this.db.getSettings().mode,
        });
        void this.notifier.notify({
          title: 'Off-Campus Remote Link Active',
          message: `Open Guardian from mobile data or any external network:\n${pairUrl}`,
          severity: 'info',
          tags: ['globe_with_meridians'],
          includeControls: true,
        });
      }
    );

    this.notifier.attachCommandHandlers({
      getStatusSummary: () => this.formatTextStatusSummary(),
      getRemoteDashboardLink: () => {
        this.publishCloudBeacon(true);
        const cloudUrl = this.buildRemotePairUrl();
        const directUrl = this.buildDirectTunnelPairUrl();
        return cloudUrl !== directUrl && directUrl.includes('trycloudflare.com')
          ? `Cloud Dashboard:\n${cloudUrl}\n\nDirect Tunnel:\n${directUrl}`
          : cloudUrl;
      },
      getAccountUsernames: () => this.db.listAccounts().map((a) => a.username),
      triggerSync: async () => {
        await this.manualSyncAll();
        return this.formatTextStatusSummary();
      },
      triggerSwitch: async (username) => {
        await this.manualSwitchToAccount(username, false);
        return `Switched router to "${username}".\n\n${this.formatTextStatusSummary()}`;
      },
      triggerPause: async (minutes) => {
        this.pauseAutomation(minutes, 'Paused via Telegram remote command');
        return minutes
          ? `Automation paused for ${minutes} minutes.`
          : 'Automation paused indefinitely.';
      },
      triggerResume: async () => {
        await this.resumeAutomation();
        return 'Automation resumed.';
      },
      triggerPin: async (username) => {
        this.setPinnedAccount(username);
        return username
          ? `Pinned account "${username}" on router.`
          : 'Unpinned account. Auto-rotation active.';
      },
      onStateMutated: () => this.broadcastState(),
    });
  }

  buildRemotePairUrl(overrideBase?: string): string {
    const settings = this.db.getSettings();
    const accessKey = settings.remoteAccessKeyEnc
      ? this.db.vault.decrypt(settings.remoteAccessKeyEnc)
      : '';
    if (!overrideBase && settings.cloudPagesUrl?.trim()) {
      const cleanPages = settings.cloudPagesUrl.trim().replace(/\/+$/, '');
      return `${cleanPages}/#sync=${encodeURIComponent(
        settings.cloudSyncTopic
      )}&key=${encodeURIComponent(accessKey)}`;
    }
    const base =
      overrideBase ||
      this.tunnel.getState().publicUrl ||
      getLanUrls(this.port)[0] ||
      `http://localhost:${this.port || 3456}`;
    return `${base}/?key=${encodeURIComponent(accessKey)}`;
  }

  buildDirectTunnelPairUrl(): string {
    const settings = this.db.getSettings();
    const accessKey = settings.remoteAccessKeyEnc
      ? this.db.vault.decrypt(settings.remoteAccessKeyEnc)
      : '';
    const base =
      this.tunnel.getState().publicUrl ||
      getLanUrls(this.port)[0] ||
      `http://localhost:${this.port || 3456}`;
    return `${base}/?key=${encodeURIComponent(accessKey)}`;
  }

  publishCloudBeacon(forceImmediate = false): void {
    if (this.port <= 0) return;
    const settings = this.db.getSettings();
    const accessKey = settings.remoteAccessKeyEnc
      ? this.db.vault.decrypt(settings.remoteAccessKeyEnc)
      : '';
    if (!settings.cloudSyncTopic || !accessKey) return;
    const tunnelState = this.tunnel.getState();
    // Avoid publishing a `u: null` beacon during initial boot while cloudflared is still starting,
    // so a restarting host never masks a live tunnel URL before onNewPublicUrl fires.
    if (!tunnelState.publicUrl && settings.autoTunnelEnabled && tunnelState.status === 'starting') {
      return;
    }
    this.lastBeaconHeartbeatAtMs = Date.now();
    this.cloudBeacon.schedulePublish({
      syncTopic: settings.cloudSyncTopic,
      accessKey,
      tunnelUrl: tunnelState.publicUrl,
      getSnapshot: () => this.getDashboardSnapshot(),
      forceImmediate,
    });
  }

  private static emptyRouterSnapshot(): RouterSnapshot {
    return {
      reachable: false,
      wanType: 'pppoe',
      pppoeUsername: null,
      connectState: 'unknown',
      statusCode: '',
      statusMessage: 'Awaiting initial router check...',
      wanConnectTimeSeconds: 0,
      wanIp: null,
      wanMac: null,
      routerName: null,
      onlineDevices: null,
      firmwareVersion: null,
      checkedAt: new Date().toISOString(),
    };
  }

  private currentNow(mode?: OperatingMode): Date {
    const m = mode ?? this.db.getSettings().mode;
    return m === 'simulation' ? this.simulation.now() : new Date();
  }

  private activeAdapters(mode: OperatingMode): {
    router: RouterAdapter;
    portal: UsagePortalAdapter;
  } {
    if (mode === 'simulation') {
      return { router: this.simulation, portal: this.simulation };
    }
    return { router: this.liveRouter, portal: this.livePortal };
  }

  private getRouterSnap(mode: OperatingMode): RouterSnapshot {
    return mode === 'simulation' ? this.simRouterSnapshot : this.liveRouterSnapshot;
  }

  private setRouterSnap(mode: OperatingMode, snap: RouterSnapshot): void {
    if (mode === 'simulation') {
      this.simRouterSnapshot = snap;
    } else {
      this.liveRouterSnapshot = snap;
    }
  }

  private getNetHealth(mode: OperatingMode): NetworkHealth {
    return mode === 'simulation' ? this.simNetworkHealth : this.networkHealth;
  }

  private setNetHealth(mode: OperatingMode, next: NetworkHealth, detail?: string): void {
    const prev = this.getNetHealth(mode);
    if (mode === 'simulation') {
      this.simNetworkHealth = next;
    } else {
      this.networkHealth = next;
    }

    if (prev !== next) {
      if (next === 'off_network') {
        this.db.addLog({
          category: 'network',
          level: 'warn',
          title: 'Off-network state detected — pausing router & portal requests',
          details:
            detail ||
            'Dorm router (192.168.0.1) is unreachable. Displaying live usage estimates from last sync and probing silently for reconnection.',
          mode,
          timestamp: this.currentNow(mode).toISOString(),
        });
      } else if (next === 'portal_unreachable') {
        this.db.addLog({
          category: 'network',
          level: 'warn',
          title: 'Router connected on LAN, but usage portal (10.220.20.12) is unreachable',
          details:
            detail ||
            'Tracking live PPPoE session duration directly from router until 10.220.20.12 responds again.',
          mode,
          timestamp: this.currentNow(mode).toISOString(),
        });
      } else if (next === 'online' && prev !== 'online') {
        this.db.addLog({
          category: 'network',
          level: 'success',
          title: 'Campus network connectivity restored — resyncing & resuming automation',
          details: 'Both dorm router (192.168.0.1) and IUSERS portal (10.220.20.12) are reachable.',
          mode,
          timestamp: this.currentNow(mode).toISOString(),
        });
      }
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.syncSimulationRoster();

    // Auto-launch off-campus HTTPS tunnel so QR code works on mobile data immediately!
    const settings = this.db.getSettings();
    if (this.port > 0 && settings.autoTunnelEnabled) {
      void this.tunnel.start(true);
    }

    void this.enqueueAutoSyncAndEvaluate('Initial startup sync');

    this.tickTimer = setInterval(() => {
      void this.onSchedulerTick();
    }, 5000);
  }

  stop(): void {
    this.started = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.cloudBeacon.stop();
    this.notifier.stop();
    this.tunnel.stop();
  }

  syncSimulationRoster(): void {
    const accounts = this.db.listAccounts().map((a) => ({
      username: a.username,
      password: this.db.vault.decrypt(a.passwordEnc),
      fullName: a.fullName,
      studentId: a.studentId,
      settledSeconds: a.settledSeconds,
    }));
    this.simulation.syncAccountsFromDb(accounts, true);
  }

  private isPaused(runtime: PersistedRuntimeState, now: Date): boolean {
    if (runtime.pausedIndefinitely) return true;
    if (runtime.pausedUntil) {
      return new Date(runtime.pausedUntil).getTime() > now.getTime();
    }
    return false;
  }

  private clearExpiredTimers(now: Date, mode: OperatingMode): boolean {
    const runtime = this.db.getRuntimeState();
    let changed = false;

    if (runtime.pausedUntil && new Date(runtime.pausedUntil).getTime() <= now.getTime()) {
      runtime.pausedUntil = null;
      runtime.pauseReason = null;
      changed = true;
      this.db.addLog({
        category: 'manual',
        level: 'info',
        title: 'Scheduled pause timer expired — automation automatically resumed',
        mode,
        timestamp: now.toISOString(),
      });
    }

    if (
      runtime.externalHoldUntil &&
      new Date(runtime.externalHoldUntil).getTime() <= now.getTime()
    ) {
      runtime.externalHoldUntil = null;
      runtime.externalHoldUsername = null;
      changed = true;
      this.db.addLog({
        category: 'conflict',
        level: 'info',
        title: 'External router change grace window ended — auto-rotation re-engaged',
        mode,
        timestamp: now.toISOString(),
      });
    }

    if (changed) {
      this.db.saveRuntimeState(runtime);
    }
    return changed;
  }

  private computeAdaptiveCheckIntervalSeconds(settings: PersistedSettings): number {
    const snap = this.getDashboardSnapshot();
    const activeAcc = snap.accounts.find((a) => a.isActiveOnRouter);
    if (activeAcc && activeAcc.remainingToThresholdHours <= 2.0) {
      return Math.min(settings.checkIntervalSeconds, 60);
    }
    return Math.max(30, settings.checkIntervalSeconds);
  }

  private async onSchedulerTick(): Promise<void> {
    if (!this.started) return;
    const settings = this.db.getSettings();
    const mode = settings.mode;
    const now = this.currentNow(mode);
    const realNowMs = Date.now();

    const timerExpired = this.clearExpiredTimers(now, mode);
    if (timerExpired) {
      this.broadcastState();
      void this.enqueueAutoSyncAndEvaluate('Post-pause evaluation');
      return;
    }

    if (this.port > 0 && this.tunnel.getState().publicUrl) {
      if (realNowMs - this.lastBeaconHeartbeatAtMs >= 180000) {
        this.publishCloudBeacon(false);
      }
    }

    if (this.coordinator.isBusy) return;

    const health = this.getNetHealth(mode);
    if (health === 'off_network') {
      if (realNowMs - this.lastOfflineProbeAtMs >= 15000) {
        this.lastOfflineProbeAtMs = realNowMs;
        void this.coordinator
          .enqueue({
            label: 'Probing router reachability',
            priority: 'auto',
            dedupeKey: 'offline-probe',
            abortable: true,
            fn: async (signal) => {
              await this.probeRecoveryAndResync(mode, signal);
            },
          })
          .catch(() => {});
      }
      return;
    }

    const effectiveCheckSec = this.computeAdaptiveCheckIntervalSeconds(settings);
    this.nextScheduledCheckAtMs = this.lastFullCheckAtMs + effectiveCheckSec * 1000;

    if (realNowMs >= this.nextScheduledCheckAtMs) {
      void this.enqueueAutoSyncAndEvaluate('Scheduled usage check');
      return;
    }

    const heartbeatMs = Math.max(15, settings.heartbeatIntervalSeconds) * 1000;
    if (realNowMs - this.lastHeartbeatAtMs >= heartbeatMs) {
      void this.coordinator
        .enqueue({
          label: 'Checking router status',
          priority: 'auto',
          dedupeKey: 'router-heartbeat',
          abortable: true,
          fn: async (signal) => {
            await this.performRouterHeartbeatAndEvaluate(mode, signal);
          },
        })
        .catch(() => {});
    }
  }

  private async probeRecoveryAndResync(mode: OperatingMode, signal: AbortSignal): Promise<void> {
    const { router } = this.activeAdapters(mode);
    try {
      const snap = await router.getStatus(signal);
      this.setRouterSnap(mode, snap);
      await this.executeFullSyncAndEvaluate(mode, 'Auto-resync after network recovery', signal);
    } catch {
      // Remain silent while off-network
    }
  }

  async enqueueAutoSyncAndEvaluate(reason = 'Scheduled usage sync'): Promise<void> {
    const mode = this.db.getSettings().mode;
    await this.coordinator
      .enqueue({
        label: 'Checking usage & router',
        priority: 'auto',
        dedupeKey: 'full-sync',
        abortable: true,
        fn: async (signal) => {
          await this.executeFullSyncAndEvaluate(mode, reason, signal);
        },
      })
      .catch(() => {});
  }

  private async performRouterHeartbeatAndEvaluate(
    mode: OperatingMode,
    signal: AbortSignal
  ): Promise<void> {
    this.lastHeartbeatAtMs = Date.now();
    const { router } = this.activeAdapters(mode);
    try {
      const routerSnap = await router.getStatus(signal);
      this.setRouterSnap(mode, routerSnap);
      if (mode === 'live') {
        const rt = this.db.getRuntimeState();
        rt.lastRouterSyncAt = routerSnap.checkedAt;
        this.db.saveRuntimeState(rt);
      } else {
        this.simLastRouterSyncAt = routerSnap.checkedAt;
      }

      this.detectExternalRouterChange(mode, routerSnap);
      await this.evaluateAndAutoSwitchIfNeeded(mode);
      this.broadcastState();
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof AdapterUnreachableError) {
        const prev = this.getRouterSnap(mode);
        this.setRouterSnap(mode, { ...prev, reachable: false, checkedAt: new Date().toISOString() });
        this.setNetHealth(mode, 'off_network', err.message);
        this.broadcastState();
      } else if (err instanceof RouterAuthError) {
        this.lastFatalError = err.message;
        this.db.addLog({
          category: 'error',
          level: 'error',
          title: 'Router authentication error',
          details: err.message,
          mode,
        });
        this.broadcastState();
      }
    }
  }

  private detectExternalRouterChange(mode: OperatingMode, routerSnap: RouterSnapshot): void {
    const currentRouterUser = routerSnap.pppoeUsername;
    if (!currentRouterUser) return;

    const settings = this.db.getSettings();

    if (mode === 'simulation') {
      if (
        this.simExpectedRouterUser !== null &&
        this.simExpectedRouterUser.toLowerCase() !== currentRouterUser.toLowerCase()
      ) {
        const prev = this.simExpectedRouterUser;
        this.simExpectedRouterUser = currentRouterUser;
        const rt = this.db.getRuntimeState();
        if (settings.externalChangeGraceMinutes > 0) {
          rt.externalHoldUsername = currentRouterUser;
          rt.externalHoldUntil = new Date(
            this.currentNow(mode).getTime() + settings.externalChangeGraceMinutes * 60 * 1000
          ).toISOString();
          this.db.saveRuntimeState(rt);
        }
        this.db.addLog({
          category: 'conflict',
          level: 'warn',
          title: `External router change detected: ${prev} → ${currentRouterUser}`,
          details:
            settings.externalChangeGraceMinutes > 0
              ? `Synced active account to "${currentRouterUser}" (${settings.externalChangeGraceMinutes}m grace hold).`
              : `Synced active account state to "${currentRouterUser}".`,
          accountUsername: currentRouterUser,
          mode,
          timestamp: this.currentNow(mode).toISOString(),
        });
      } else if (this.simExpectedRouterUser === null) {
        this.simExpectedRouterUser = currentRouterUser;
      }
      return;
    }

    const rt = this.db.getRuntimeState();
    if (rt.lastExpectedRouterUser === null) {
      rt.lastExpectedRouterUser = currentRouterUser;
      this.db.saveRuntimeState(rt);
      return;
    }

    if (rt.lastExpectedRouterUser.toLowerCase() !== currentRouterUser.toLowerCase()) {
      const prev = rt.lastExpectedRouterUser;
      rt.lastExpectedRouterUser = currentRouterUser;
      if (settings.externalChangeGraceMinutes > 0) {
        rt.externalHoldUsername = currentRouterUser;
        rt.externalHoldUntil = new Date(
          Date.now() + settings.externalChangeGraceMinutes * 60 * 1000
        ).toISOString();
      }
      this.db.saveRuntimeState(rt);

      this.db.addLog({
        category: 'conflict',
        level: 'warn',
        title: `External router change detected: ${prev} → ${currentRouterUser}`,
        details:
          settings.externalChangeGraceMinutes > 0
            ? `PPPoE credentials changed directly on 192.168.0.1. Synced state to "${currentRouterUser}" (${settings.externalChangeGraceMinutes}m hold).`
            : `PPPoE credentials changed directly on 192.168.0.1. Synced state to "${currentRouterUser}".`,
        accountUsername: currentRouterUser,
        mode,
      });

      void this.notifier.notify({
        title: 'External Router Change Synced',
        message: `Router PPPoE changed outside app: ${prev} -> ${currentRouterUser}.`,
        severity: 'warn',
        tags: ['arrows_counterclockwise'],
      });
    }
  }

  private async executeFullSyncAndEvaluate(
    mode: OperatingMode,
    reason: string,
    signal?: AbortSignal
  ): Promise<void> {
    const now = this.currentNow(mode);
    this.lastFullCheckAtMs = Date.now();
    this.lastHeartbeatAtMs = Date.now();
    const settings = this.db.getSettings();
    this.nextScheduledCheckAtMs =
      this.lastFullCheckAtMs + Math.max(30, settings.checkIntervalSeconds) * 1000;

    const { router, portal } = this.activeAdapters(mode);

    let routerSnap: RouterSnapshot;
    try {
      routerSnap = await router.getStatus(signal);
      this.setRouterSnap(mode, routerSnap);
      this.lastFatalError = null;
      if (mode === 'live') {
        const rt = this.db.getRuntimeState();
        rt.lastRouterSyncAt = routerSnap.checkedAt;
        this.db.saveRuntimeState(rt);
      } else {
        this.simLastRouterSyncAt = routerSnap.checkedAt;
      }
      this.detectExternalRouterChange(mode, routerSnap);
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof AdapterUnreachableError) {
        const prev = this.getRouterSnap(mode);
        this.setRouterSnap(mode, { ...prev, reachable: false, checkedAt: now.toISOString() });
        this.setNetHealth(mode, 'off_network', err.message);
        this.broadcastState();
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      this.lastFatalError = errMsg;
      this.db.addLog({
        category: 'error',
        level: 'error',
        title: 'Router status check failed',
        details: errMsg,
        mode,
        timestamp: now.toISOString(),
      });
      this.broadcastState();
      return;
    }

    const accounts = this.db.listAccounts();
    let anyPortalSuccess = false;
    let portalUnreachableMsg: string | null = null;
    const syncedSummaries: string[] = [];

    for (const acc of accounts) {
      if (signal?.aborted) return;
      const password = this.db.vault.decrypt(acc.passwordEnc);
      try {
        const usage = await portal.fetchAccountUsage(
          acc.username,
          password,
          this.currentNow(mode),
          signal
        );
        anyPortalSuccess = true;
        this.applyAccountPortalResult(mode, acc, usage);
        const effHrs = ((usage.settledSeconds + usage.inFlightPortalSeconds) / 3600).toFixed(1);
        syncedSummaries.push(`${acc.username}: ${effHrs}h`);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof AdapterUnreachableError) {
          portalUnreachableMsg = err.message;
          break;
        } else if (err instanceof PortalCredentialsError) {
          if (mode === 'live') {
            this.db.setAccountSyncError(acc.id, err.message);
          } else {
            const prev = this.simUsageByUser.get(acc.username.toLowerCase());
            if (prev) prev.lastSyncError = err.message;
          }
          this.db.addLog({
            category: 'error',
            level: 'warn',
            title: `Portal login failed for "${acc.username}"`,
            details: err.message,
            accountUsername: acc.username,
            mode,
            timestamp: now.toISOString(),
          });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          if (mode === 'live') this.db.setAccountSyncError(acc.id, msg);
        }
      }
    }

    if (portalUnreachableMsg && !anyPortalSuccess) {
      this.setNetHealth(mode, 'portal_unreachable', portalUnreachableMsg);
    } else {
      this.setNetHealth(mode, 'online');
      const syncIso = this.currentNow(mode).toISOString();
      if (mode === 'live') {
        const rt = this.db.getRuntimeState();
        rt.lastPortalSyncAt = syncIso;
        this.db.saveRuntimeState(rt);
      } else {
        this.simLastPortalSyncAt = syncIso;
      }

      if (syncedSummaries.length > 0) {
        this.db.addLog({
          category: 'check',
          level: 'info',
          title: `${reason} (Active: ${routerSnap.pppoeUsername || 'none'})`,
          details: syncedSummaries.join(' · '),
          accountUsername: routerSnap.pppoeUsername,
          mode,
          timestamp: syncIso,
        });
      }
    }

    const effectiveSec = this.computeAdaptiveCheckIntervalSeconds(settings);
    this.nextScheduledCheckAtMs = Date.now() + effectiveSec * 1000;

    await this.evaluateAlerts(mode);
    await this.evaluateAndAutoSwitchIfNeeded(mode);
    this.publishCloudBeacon(false);
    this.broadcastState();
  }

  private applyAccountPortalResult(
    mode: OperatingMode,
    acc: AccountRow,
    usage: PortalUsageResult
  ): void {
    const prevCycle =
      mode === 'live'
        ? acc.cycleStartLabel
        : this.simUsageByUser.get(acc.username.toLowerCase())?.cycleStartLabel ?? null;
    const prevSettled =
      mode === 'live'
        ? acc.settledSeconds
        : this.simUsageByUser.get(acc.username.toLowerCase())?.settledSeconds ?? 0;

    const cycleLabelChanged =
      Boolean(prevCycle && usage.cycleStartLabel && prevCycle !== usage.cycleStartLabel);
    const largeUsageDrop =
      prevSettled >= 5 * 3600 &&
      usage.settledSeconds < 2 * 3600 &&
      usage.settledSeconds < prevSettled * 0.25;

    if (cycleLabelChanged || largeUsageDrop) {
      const rt = this.db.getRuntimeState();
      const resetKey = `${mode}:${usage.cycleStartLabel || usage.fetchedAt.slice(0, 10)}`;
      if (rt.lastObservedCycleLabel !== resetKey) {
        rt.lastObservedCycleLabel = resetKey;
        rt.allLowAlertKey = null;
        this.db.saveRuntimeState(rt);
        if (mode === 'live') {
          this.db.resetCycleLatches();
        }
        this.db.addLog({
          category: 'quota',
          level: 'success',
          title: `Monthly billing cycle quota reset (${usage.cycleStartLabel || 'New Cycle'})`,
          details: `${acc.username} reset from ${(prevSettled / 3600).toFixed(1)}h to ${(
            usage.settledSeconds / 3600
          ).toFixed(1)}h.`,
          accountUsername: acc.username,
          mode,
          timestamp: usage.fetchedAt,
        });
        void this.notifier.notify({
          title: 'IUT Monthly Quota Reset',
          message: `New IUSERS cycle started (${
            usage.cycleStartLabel || '25th reset'
          }). Accounts are fresh with 190.0h safe allowance each.`,
          severity: 'info',
          tags: ['sparkles'],
        });
      }
    }

    if (mode === 'live') {
      this.db.updateAccountUsage(acc.id, {
        fullName: usage.fullName,
        studentId: usage.studentId,
        accountGroup: usage.accountGroup,
        portalStatus: usage.portalStatus,
        settledSeconds: usage.settledSeconds,
        inFlightSeconds: usage.inFlightPortalSeconds,
        extraSeconds: usage.extraSeconds,
        estimatedBillTaka: usage.estimatedBillTaka,
        activeSessionCount: usage.openSessions.length,
        openSessions: usage.openSessions,
        historicalHoursPerDay: usage.historicalHoursPerDay,
        cycleStartLabel: usage.cycleStartLabel,
        syncedAt: usage.fetchedAt,
      });
    } else {
      this.simUsageByUser.set(acc.username.toLowerCase(), {
        fullName: usage.fullName,
        studentId: usage.studentId,
        accountGroup: usage.accountGroup,
        portalStatus: usage.portalStatus,
        settledSeconds: usage.settledSeconds,
        inFlightSeconds: usage.inFlightPortalSeconds,
        extraSeconds: usage.extraSeconds,
        estimatedBillTaka: usage.estimatedBillTaka,
        activeSessionCount: usage.openSessions.length,
        openSessions: usage.openSessions,
        historicalHoursPerDay: usage.historicalHoursPerDay,
        cycleStartLabel: usage.cycleStartLabel,
        lastSyncedAt: usage.fetchedAt,
        lastSyncError: null,
      });
    }

    this.db.recordUsageSnapshot(
      acc.username,
      mode,
      usage.settledSeconds + usage.inFlightPortalSeconds,
      usage.settledSeconds,
      usage.inFlightPortalSeconds,
      usage.fetchedAt
    );
  }

  private async evaluateAlerts(mode: OperatingMode): Promise<void> {
    const snap = this.getDashboardSnapshot();
    const cycleKey = `${mode}:${snap.accounts[0]?.cycleStartLabel || 'default'}`;

    for (const view of snap.accounts) {
      const row = this.db.getAccountById(view.id);
      if (!row) continue;

      if (
        (view.status === 'Near Limit' || view.subBadges.includes('Near Limit')) &&
        row.nearLimitAlertCycle !== cycleKey
      ) {
        if (mode === 'live') {
          this.db.setAccountAlertLatch(row.id, 'near_limit_alert_cycle', cycleKey);
        }
        void this.notifier.notify({
          title: `Approaching ${snap.settings.stopAtHours}h Cap: ${view.username}`,
          message: `${view.username} is at ${view.effectiveUsedHours.toFixed(
            1
          )}h (${view.remainingToThresholdHours.toFixed(1)}h left before ${
            snap.settings.stopAtHours
          }h stop).`,
          severity: 'warn',
          tags: ['hourglass_flowing_sand'],
        });
      }
    }

    const eligiblePool = snap.accounts.filter((a) => a.eligible);
    const totalRemainingPoolHours = eligiblePool.reduce(
      (sum, a) => sum + a.remainingToThresholdHours,
      0
    );

    const rt = this.db.getRuntimeState();
    const lowPoolKey = `${cycleKey}:low-pool`;
    if (eligiblePool.length > 0 && totalRemainingPoolHours < 15 && rt.allLowAlertKey !== lowPoolKey) {
      rt.allLowAlertKey = lowPoolKey;
      this.db.saveRuntimeState(rt);
      this.db.addLog({
        category: 'alert',
        level: 'warn',
        title: `All accounts running low (${totalRemainingPoolHours.toFixed(
          1
        )}h combined left under ${snap.settings.stopAtHours}h cap)`,
        details: 'Add another student account or conserve hours until the 25th reset.',
        mode,
        timestamp: this.currentNow(mode).toISOString(),
      });
      void this.notifier.notify({
        title: 'All IUT Wi-Fi Accounts Running Low',
        message: `Only ${totalRemainingPoolHours.toFixed(
          1
        )} hours remain combined across eligible accounts under the ${
          snap.settings.stopAtHours
        }h cap.`,
        severity: 'critical',
        tags: ['rotating_light'],
      });
    }
  }

  private async evaluateAndAutoSwitchIfNeeded(mode: OperatingMode): Promise<void> {
    const settings = this.db.getSettings();
    const runtime = this.db.getRuntimeState();
    const now = this.currentNow(mode);

    if (this.getNetHealth(mode) === 'off_network') return;
    if (this.isPaused(runtime, now)) return;

    const routerSnap = this.getRouterSnap(mode);
    if (!routerSnap.reachable) return;

    const views = this.buildAccountViews(mode, settings, runtime, routerSnap, now);
    const activeView = views.find((v) => v.isActiveOnRouter) || null;
    const stopAtHours = Math.max(0, settings.monthlyLimitHours - settings.safetyBufferHours);
    const switchThresholdSeconds = Math.round(stopAtHours * 3600);
    const isParked =
      routerSnap.pppoeUsername?.toLowerCase() === PARKED_PPPOE_USERNAME.toLowerCase();

    // If router was parked because all accounts reached 190h, auto-reconnect as soon as a <190h account exists!
    if (isParked) {
      const freshCandidates = this.selectOrderedCandidates(views, new Set(), settings);
      if (freshCandidates.length > 0) {
        await this.performAutoSwitchWithFailover(
          mode,
          PARKED_PPPOE_USERNAME,
          `Fresh account available below ${stopAtHours}h cap — resuming dial-up`
        );
      }
      return;
    }

    if (
      activeView &&
      runtime.pinnedUsername &&
      runtime.pinnedUsername.toLowerCase() === activeView.username.toLowerCase()
    ) {
      return;
    }

    if (
      activeView &&
      runtime.externalHoldUntil &&
      runtime.externalHoldUsername?.toLowerCase() === activeView.username.toLowerCase() &&
      new Date(runtime.externalHoldUntil).getTime() > now.getTime()
    ) {
      return;
    }

    let switchReason: string | null = null;
    if (activeView) {
      if (activeView.effectiveUsedSeconds >= switchThresholdSeconds) {
        switchReason = `"${activeView.username}" reached ${stopAtHours.toFixed(
          1
        )}h stop limit (${activeView.effectiveUsedHours.toFixed(2)}h used)`;
      } else if (routerSnap.connectState === 'auth_failed') {
        switchReason = `Router PPPoE authentication failed (0307) on "${activeView.username}"`;
      } else if (!activeView.eligible) {
        switchReason = `Active account "${activeView.username}" toggled ineligible for auto-rotation`;
      }
    } else if (routerSnap.connectState === 'auth_failed') {
      switchReason = `Router PPPoE authentication failed on "${
        routerSnap.pppoeUsername || 'unknown'
      }"`;
    }

    if (!switchReason) return;

    await this.performAutoSwitchWithFailover(
      mode,
      activeView?.username || routerSnap.pppoeUsername,
      switchReason
    );
  }

  private selectOrderedCandidates(
    views: AccountView[],
    excludeUsernames: Set<string>,
    settings: PersistedSettings
  ): AccountView[] {
    const switchThresholdSeconds = Math.max(
      0,
      Math.round((settings.monthlyLimitHours - settings.safetyBufferHours) * 3600)
    );

    const eligible = views.filter((v) => {
      if (!v.eligible) return false;
      if (excludeUsernames.has(v.username.toLowerCase())) return false;
      if (v.cooldownUntil !== null) return false;
      if (v.portalStatus && v.portalStatus.toLowerCase() !== 'active') return false;
      if (v.effectiveUsedSeconds >= switchThresholdSeconds) return false;
      return true;
    });

    eligible.sort((a, b) => {
      if (settings.rotationStrategy === 'priority_order') {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return b.remainingToThresholdSeconds - a.remainingToThresholdSeconds;
      }
      if (b.remainingToThresholdSeconds !== a.remainingToThresholdSeconds) {
        return b.remainingToThresholdSeconds - a.remainingToThresholdSeconds;
      }
      return a.priority - b.priority;
    });

    return eligible;
  }

  private async performAutoSwitchWithFailover(
    mode: OperatingMode,
    fromUsername: string | null,
    reason: string
  ): Promise<void> {
    const settings = this.db.getSettings();
    const runtime = this.db.getRuntimeState();
    const now = this.currentNow(mode);
    const routerSnap = this.getRouterSnap(mode);
    const stopAtHours = Math.max(0, settings.monthlyLimitHours - settings.safetyBufferHours);

    const triedUsernames = new Set<string>();
    if (fromUsername) triedUsernames.add(fromUsername.toLowerCase());

    const views = this.buildAccountViews(mode, settings, runtime, routerSnap, now);
    let candidates = this.selectOrderedCandidates(views, triedUsernames, settings);

    const { router, portal } = this.activeAdapters(mode);

    if (candidates.length === 0) {
      await this.handleAllAccountsStopped(mode, router, fromUsername, stopAtHours, reason, now);
      return;
    }

    const switchThresholdSeconds = Math.round(stopAtHours * 3600);

    while (candidates.length > 0) {
      const candidate = candidates[0];
      triedUsernames.add(candidate.username.toLowerCase());
      const row = this.db.getAccountById(candidate.id);
      if (!row) {
        candidates.shift();
        continue;
      }
      const password = this.db.vault.decrypt(row.passwordEnc);

      this.db.addLog({
        category: 'switch',
        level: 'info',
        title: `Switching router: ${fromUsername || 'none'} → ${candidate.username}`,
        details: `${reason}. "${candidate.username}" has ${candidate.remainingToThresholdHours.toFixed(
          1
        )}h left before ${stopAtHours}h cap.`,
        accountUsername: candidate.username,
        mode,
        timestamp: this.currentNow(mode).toISOString(),
      });

      this.recordExpectedRouterUser(mode, candidate.username);

      try {
        const result = await router.switchPppoeAccount(candidate.username, password);
        this.setRouterSnap(mode, result.snapshot);

        if (!result.success) {
          this.applyFailureCooldown(mode, row.id);
          this.db.addLog({
            category: 'switch',
            level: 'warn',
            title: `Switch to "${candidate.username}" failed — trying next account`,
            details: result.failureReason || 'Router failed to connect PPPoE.',
            accountUsername: candidate.username,
            mode,
            timestamp: this.currentNow(mode).toISOString(),
          });
        } else {
          let unexpectedlyExhausted = false;
          try {
            const freshUsage = await portal.fetchAccountUsage(
              candidate.username,
              password,
              this.currentNow(mode)
            );
            this.applyAccountPortalResult(mode, row, freshUsage);
            const freshTotal = freshUsage.settledSeconds + freshUsage.inFlightPortalSeconds;
            if (freshTotal >= switchThresholdSeconds) {
              unexpectedlyExhausted = true;
              this.db.addLog({
                category: 'switch',
                level: 'warn',
                title: `"${candidate.username}" already at ${(freshTotal / 3600).toFixed(
                  1
                )}h >= ${stopAtHours}h cap — failing over`,
                details: 'Fresh portal check exceeded stop threshold.',
                accountUsername: candidate.username,
                mode,
                timestamp: this.currentNow(mode).toISOString(),
              });
            }
          } catch {}

          if (!unexpectedlyExhausted) {
            this.db.addLog({
              category: 'switch',
              level: 'success',
              title: `Switched to "${candidate.username}"`,
              details: `Connected (${result.snapshot.wanIp || 'PPPoE active'}) · ${candidate.remainingToThresholdHours.toFixed(
                1
              )}h left under ${stopAtHours}h cap.`,
              accountUsername: candidate.username,
              mode,
              timestamp: this.currentNow(mode).toISOString(),
            });
            void this.notifier.notify({
              title: `Switched Wi-Fi to ${candidate.username}`,
              message: `${reason}.\nActive: ${candidate.username} (${candidate.remainingToThresholdHours.toFixed(
                1
              )}h remaining before ${stopAtHours}h stop).`,
              severity: 'info',
              tags: ['white_check_mark'],
            });
            return;
          }
        }
      } catch (err) {
        if (err instanceof AdapterUnreachableError) {
          this.setNetHealth(mode, 'off_network', err.message);
          return;
        }
        this.applyFailureCooldown(mode, row.id);
        this.db.addLog({
          category: 'switch',
          level: 'error',
          title: `Error switching to "${candidate.username}"`,
          details: err instanceof Error ? err.message : String(err),
          accountUsername: candidate.username,
          mode,
          timestamp: this.currentNow(mode).toISOString(),
        });
      }

      const refreshedViews = this.buildAccountViews(
        mode,
        settings,
        this.db.getRuntimeState(),
        this.getRouterSnap(mode),
        this.currentNow(mode)
      );
      candidates = this.selectOrderedCandidates(refreshedViews, triedUsernames, settings);
    }

    await this.handleAllAccountsStopped(
      mode,
      router,
      fromUsername,
      stopAtHours,
      `${reason} (all backup candidates failed or reached ${stopAtHours}h)`,
      this.currentNow(mode)
    );
  }

  private async handleAllAccountsStopped(
    mode: OperatingMode,
    router: RouterAdapter,
    fromUsername: string | null,
    stopAtHours: number,
    reason: string,
    now: Date
  ): Promise<void> {
    const settings = this.db.getSettings();
    const runtime = this.db.getRuntimeState();

    // Deliver push alert BEFORE parking PPPoE while internet is still connected!
    const exhaustKey = `${mode}:stopped:${fromUsername || 'none'}:${now.toISOString().slice(0, 13)}`;
    if (runtime.allLowAlertKey !== exhaustKey) {
      runtime.allLowAlertKey = exhaustKey;
      this.db.saveRuntimeState(runtime);

      await this.notifier.notify({
        title: `All Accounts Reached ${stopAtHours}h Stop Cap`,
        message: settings.hardStopAtThreshold
          ? `${reason}. Stopping PPPoE dial-up now so zero student accounts exceed ${stopAtHours}h.`
          : `${reason}. Zero eligible accounts remain under ${stopAtHours}h!`,
        severity: 'critical',
        tags: ['octagonal_sign'],
      });
    }

    if (
      settings.hardStopAtThreshold &&
      fromUsername?.toLowerCase() !== PARKED_PPPOE_USERNAME.toLowerCase()
    ) {
      try {
        this.recordExpectedRouterUser(mode, PARKED_PPPOE_USERNAME);
        const parkedSnap = await router.parkPppoeConnection(PARKED_PPPOE_USERNAME);
        this.setRouterSnap(mode, parkedSnap);
        this.db.addLog({
          category: 'switch',
          level: 'warn',
          title: `Hard-stopped PPPoE at ${stopAtHours}h cap — all accounts protected`,
          details: `${reason}. Router PPPoE parked as "${PARKED_PPPOE_USERNAME}" so no student exceeds ${stopAtHours}h. Add a fresh account or Pin an account manually to override.`,
          accountUsername: fromUsername,
          mode,
          timestamp: now.toISOString(),
        });
      } catch (err) {
        this.db.addLog({
          category: 'error',
          level: 'error',
          title: `Failed to park PPPoE after all accounts hit ${stopAtHours}h`,
          details: err instanceof Error ? err.message : String(err),
          mode,
          timestamp: now.toISOString(),
        });
      }
    } else {
      this.db.addLog({
        category: 'alert',
        level: 'error',
        title: `All eligible accounts reached ${stopAtHours}h cap`,
        details: reason,
        accountUsername: fromUsername,
        mode,
        timestamp: now.toISOString(),
      });
    }
  }

  private applyFailureCooldown(mode: OperatingMode, accountId: number): void {
    if (mode !== 'live') return;
    const until = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    this.db.setAccountCooldown(accountId, until);
  }

  private recordExpectedRouterUser(mode: OperatingMode, username: string): void {
    if (mode === 'simulation') {
      this.simExpectedRouterUser = username;
    } else {
      const rt = this.db.getRuntimeState();
      rt.lastExpectedRouterUser = username;
      rt.externalHoldUntil = null;
      rt.externalHoldUsername = null;
      this.db.saveRuntimeState(rt);
    }
  }

  // --- Manual User Controls ---

  async manualSyncAll(): Promise<DashboardSnapshot> {
    const mode = this.db.getSettings().mode;
    await this.coordinator.enqueue({
      label: 'Syncing usage & router',
      priority: 'manual',
      abortable: false,
      fn: async () => {
        await this.executeFullSyncAndEvaluate(mode, 'Manual sync');
      },
    });
    return this.getDashboardSnapshot();
  }

  async manualSwitchToAccount(
    usernameOrId: string | number,
    pinAccount = false
  ): Promise<DashboardSnapshot> {
    const row =
      typeof usernameOrId === 'number'
        ? this.db.getAccountById(usernameOrId)
        : this.db.getAccountByUsername(usernameOrId);
    if (!row) {
      throw new Error(`Account "${usernameOrId}" not found.`);
    }

    const mode = this.db.getSettings().mode;
    const password = this.db.vault.decrypt(row.passwordEnc);

    await this.coordinator.enqueue({
      label: `Switching to ${row.username}`,
      priority: 'manual',
      abortable: false,
      fn: async () => {
        const { router, portal } = this.activeAdapters(mode);
        const prevUser = this.getRouterSnap(mode).pppoeUsername;

        this.recordExpectedRouterUser(mode, row.username);
        if (mode === 'live') {
          this.db.setAccountCooldown(row.id, null);
        }

        const res = await router.switchPppoeAccount(row.username, password);
        this.setRouterSnap(mode, res.snapshot);

        if (!res.success) {
          this.db.addLog({
            category: 'manual',
            level: 'error',
            title: `Manual switch to "${row.username}" failed`,
            details: res.failureReason || 'Router could not connect PPPoE.',
            accountUsername: row.username,
            mode,
            timestamp: this.currentNow(mode).toISOString(),
          });
          this.broadcastState();
          throw new Error(res.failureReason || `Failed to connect PPPoE as "${row.username}".`);
        }

        const rt = this.db.getRuntimeState();
        rt.externalHoldUntil = null;
        rt.externalHoldUsername = null;
        if (pinAccount) {
          rt.pinnedUsername = row.username;
        }
        if (mode === 'live') {
          rt.lastRouterSyncAt = res.snapshot.checkedAt;
        } else {
          this.simLastRouterSyncAt = res.snapshot.checkedAt;
        }
        this.db.saveRuntimeState(rt);

        await portal
          .fetchAccountUsage(row.username, password, this.currentNow(mode))
          .then((u) => this.applyAccountPortalResult(mode, row, u))
          .catch(() => {});

        this.db.addLog({
          category: 'manual',
          level: 'success',
          title: `Manual switch: ${prevUser || 'none'} → ${row.username}${
            pinAccount ? ' (Pinned)' : ''
          }`,
          details: res.snapshot.statusMessage,
          accountUsername: row.username,
          mode,
          timestamp: this.currentNow(mode).toISOString(),
        });

        this.broadcastState();
      },
    });

    return this.getDashboardSnapshot();
  }

  pauseAutomation(durationMinutes: number | null, reason?: string): DashboardSnapshot {
    const mode = this.db.getSettings().mode;
    const now = this.currentNow(mode);
    const rt = this.db.getRuntimeState();

    if (durationMinutes && durationMinutes > 0) {
      rt.pausedIndefinitely = false;
      rt.pausedUntil = new Date(now.getTime() + durationMinutes * 60 * 1000).toISOString();
      rt.pauseReason = reason || `Paused for ${durationMinutes}m`;
    } else {
      rt.pausedIndefinitely = true;
      rt.pausedUntil = null;
      rt.pauseReason = reason || 'Paused manually';
    }
    this.db.saveRuntimeState(rt);

    this.db.addLog({
      category: 'manual',
      level: 'info',
      title:
        durationMinutes && durationMinutes > 0
          ? `Paused automation for ${durationMinutes}m`
          : 'Paused automation indefinitely',
      details: rt.pauseReason,
      mode,
      timestamp: now.toISOString(),
    });

    this.broadcastState();
    return this.getDashboardSnapshot();
  }

  async resumeAutomation(): Promise<DashboardSnapshot> {
    const mode = this.db.getSettings().mode;
    const now = this.currentNow(mode);
    const rt = this.db.getRuntimeState();
    rt.pausedIndefinitely = false;
    rt.pausedUntil = null;
    rt.pauseReason = null;
    rt.externalHoldUntil = null;
    rt.externalHoldUsername = null;
    this.db.saveRuntimeState(rt);

    this.db.addLog({
      category: 'manual',
      level: 'success',
      title: 'Automation resumed',
      mode,
      timestamp: now.toISOString(),
    });

    this.broadcastState();
    await this.enqueueAutoSyncAndEvaluate('Resume evaluation');
    return this.getDashboardSnapshot();
  }

  setPinnedAccount(username: string | null): DashboardSnapshot {
    const mode = this.db.getSettings().mode;
    const now = this.currentNow(mode);
    const rt = this.db.getRuntimeState();

    if (username) {
      const acc = this.db.getAccountByUsername(username);
      if (!acc) throw new Error(`Account "${username}" does not exist.`);
      rt.pinnedUsername = acc.username;
      rt.externalHoldUntil = null;
      rt.externalHoldUsername = null;
      this.db.saveRuntimeState(rt);
      this.db.addLog({
        category: 'manual',
        level: 'info',
        title: `Pinned "${acc.username}"`,
        details: 'Auto-rotation locked to this account until unpinned.',
        accountUsername: acc.username,
        mode,
        timestamp: now.toISOString(),
      });
    } else {
      const prev = rt.pinnedUsername;
      rt.pinnedUsername = null;
      this.db.saveRuntimeState(rt);
      this.db.addLog({
        category: 'manual',
        level: 'info',
        title: prev ? `Unpinned "${prev}"` : 'Cleared account pin',
        accountUsername: prev,
        mode,
        timestamp: now.toISOString(),
      });
      void this.enqueueAutoSyncAndEvaluate('Post-unpin evaluation');
    }

    this.broadcastState();
    return this.getDashboardSnapshot();
  }

  clearExternalHold(): DashboardSnapshot {
    const rt = this.db.getRuntimeState();
    rt.externalHoldUntil = null;
    rt.externalHoldUsername = null;
    this.db.saveRuntimeState(rt);
    this.broadcastState();
    void this.enqueueAutoSyncAndEvaluate('Cleared external change hold');
    return this.getDashboardSnapshot();
  }

  async setOperatingMode(mode: OperatingMode): Promise<DashboardSnapshot> {
    const settings = this.db.getSettings();
    if (settings.mode === mode) return this.getDashboardSnapshot();
    settings.mode = mode;
    this.db.saveSettings(settings);
    this.lastFatalError = null;

    if (mode === 'simulation') {
      this.syncSimulationRoster();
    }

    this.db.addLog({
      category: 'manual',
      level: 'info',
      title: mode === 'simulation' ? 'Entered Simulation Mode' : 'Entered Live Network Mode',
      mode,
    });

    this.broadcastState();
    await this.manualSyncAll().catch(() => {});
    return this.getDashboardSnapshot();
  }

  async runSimulationAction(action: {
    type:
      | 'fast_forward'
      | 'set_hours'
      | 'external_change'
      | 'toggle_network'
      | 'toggle_portal'
      | 'toggle_fail_account'
      | 'quota_reset'
      | 'reset_demo';
    seconds?: number;
    username?: string;
    hours?: number;
    reachable?: boolean;
  }): Promise<DashboardSnapshot> {
    const settings = this.db.getSettings();
    if (settings.mode !== 'simulation') {
      settings.mode = 'simulation';
      this.db.saveSettings(settings);
    }
    this.syncSimulationRoster();

    switch (action.type) {
      case 'fast_forward':
        this.simulation.fastForwardSeconds(action.seconds ?? 3600);
        break;
      case 'set_hours':
        if (action.username && action.hours !== undefined) {
          this.simulation.setAccountTotalHours(action.username, action.hours);
        }
        break;
      case 'external_change':
        if (action.username) {
          this.simulation.simulateExternalRouterChange(action.username);
        }
        break;
      case 'toggle_network':
        this.simulation.setNetworkReachable(
          action.reachable ?? !this.simulation.getControlsState().networkReachable
        );
        break;
      case 'toggle_portal':
        this.simulation.setPortalReachable(
          action.reachable ?? !this.simulation.getControlsState().portalReachable
        );
        break;
      case 'toggle_fail_account':
        if (action.username) {
          this.simulation.toggleFailAccount(action.username);
        }
        break;
      case 'quota_reset':
        this.simulation.simulateMonthlyQuotaReset();
        break;
      case 'reset_demo': {
        const roster = this.db.listAccounts().map((a) => ({
          username: a.username,
          password: this.db.vault.decrypt(a.passwordEnc),
          fullName: a.fullName,
          studentId: a.studentId,
        }));
        this.simulation.resetDemoScenario(roster);
        this.simUsageByUser.clear();
        this.simExpectedRouterUser = null;
        this.simNetworkHealth = 'online';
        const rt = this.db.getRuntimeState();
        rt.externalHoldUntil = null;
        rt.externalHoldUsername = null;
        rt.pausedIndefinitely = false;
        rt.pausedUntil = null;
        rt.pinnedUsername = null;
        this.db.saveRuntimeState(rt);
        break;
      }
    }

    await this.coordinator.enqueue({
      label: 'Simulating',
      priority: 'manual',
      abortable: false,
      fn: async () => {
        await this.executeFullSyncAndEvaluate('simulation', `Simulation (${action.type})`);
      },
    });

    return this.getDashboardSnapshot();
  }

  private buildAccountViews(
    mode: OperatingMode,
    settings: PersistedSettings,
    runtime: PersistedRuntimeState,
    router: RouterSnapshot,
    now: Date
  ): AccountView[] {
    const rows = this.db.listAccounts();
    const health = this.getNetHealth(mode);

    return rows.map((row) => {
      let effectiveRow: AccountRow = row;
      if (mode === 'simulation') {
        const simData = this.simUsageByUser.get(row.username.toLowerCase());
        if (simData) {
          effectiveRow = {
            ...row,
            fullName: simData.fullName ?? row.fullName,
            studentId: simData.studentId ?? row.studentId,
            accountGroup: simData.accountGroup ?? row.accountGroup,
            portalStatus: simData.portalStatus ?? 'active',
            settledSeconds: simData.settledSeconds,
            inFlightSeconds: simData.inFlightSeconds,
            extraSeconds: simData.extraSeconds,
            estimatedBillTaka: simData.estimatedBillTaka,
            activeSessionCount: simData.activeSessionCount,
            openSessionsJson: JSON.stringify(simData.openSessions),
            historicalHoursPerDay: simData.historicalHoursPerDay,
            cycleStartLabel: simData.cycleStartLabel,
            lastSyncedAt: simData.lastSyncedAt,
            lastSyncError: simData.lastSyncError,
            cooldownUntil: null,
          };
        }
      }

      const snapshots = this.db.getRecentSnapshots(row.username, mode, 40);
      const velocity = computeSnapshotVelocityHoursPerDay(snapshots);
      const decryptedPassword = this.db.vault.decrypt(row.passwordEnc);

      return computeAccountView({
        row: effectiveRow,
        decryptedPassword,
        settings,
        router,
        networkHealth: health,
        pinnedUsername: runtime.pinnedUsername,
        snapshotVelocityHoursPerDay: velocity,
        now,
      });
    });
  }

  private computeAutomationState(
    mode: OperatingMode,
    runtime: PersistedRuntimeState,
    now: Date
  ): AutomationState {
    const op = this.coordinator.currentOperation;
    if (op) {
      if (op.toLowerCase().includes('switch')) return 'Switching';
      return 'Checking';
    }
    if (this.getNetHealth(mode) === 'off_network') return 'Off-Network';
    if (this.isPaused(runtime, now)) return 'Paused';
    if (this.lastFatalError) return 'Error';
    return 'Active';
  }

  private buildAlerts(
    mode: OperatingMode,
    accounts: AccountView[],
    router: RouterSnapshot,
    runtime: PersistedRuntimeState,
    settings: PersistedSettings,
    now: Date
  ): SystemAlert[] {
    const alerts: SystemAlert[] = [];
    const health = this.getNetHealth(mode);
    const stopAtHours = Math.max(0, settings.monthlyLimitHours - settings.safetyBufferHours);
    const isParked =
      router.pppoeUsername?.toLowerCase() === PARKED_PPPOE_USERNAME.toLowerCase();

    if (isParked) {
      alerts.push({
        id: 'quota-parked',
        severity: 'critical',
        title: `PPPoE Stopped at ${stopAtHours}h Cap`,
        message: `Every eligible account reached ${stopAtHours}h. Dial-up is parked so zero accounts incur extra charges.`,
      });
    }

    if (health === 'off_network') {
      alerts.push({
        id: 'off-network',
        severity: 'warn',
        title: 'Host Off-Network',
        message:
          'Router (192.168.0.1) unreachable. Polling paused; projecting hours from last sync until reconnected.',
      });
    } else if (health === 'portal_unreachable' && !isParked) {
      alerts.push({
        id: 'portal-down',
        severity: 'warn',
        title: 'IUSERS Portal Unreachable',
        message: 'Tracking live PPPoE session uptime directly from router until 10.220.20.12 responds.',
      });
    }

    if (this.lastFatalError) {
      alerts.push({
        id: 'router-error',
        severity: 'critical',
        title: 'Router Error',
        message: this.lastFatalError,
      });
    }

    const unmanaged =
      router.pppoeUsername &&
      !isParked &&
      !accounts.some(
        (a) => a.username.toLowerCase() === router.pppoeUsername!.toLowerCase()
      )
        ? router.pppoeUsername
        : null;

    if (unmanaged) {
      alerts.push({
        id: 'unmanaged-user',
        severity: 'warn',
        title: `Unmanaged Account "${unmanaged}" Active`,
        message: `Add "${unmanaged}" in Accounts to enforce the ${stopAtHours}h stop cap.`,
      });
    }

    if (
      runtime.externalHoldUntil &&
      new Date(runtime.externalHoldUntil).getTime() > now.getTime()
    ) {
      alerts.push({
        id: 'external-hold',
        severity: 'info',
        title: `Manual Router Edit Hold (${runtime.externalHoldUsername})`,
        message: `Respecting change made on 192.168.0.1 until ${new Date(
          runtime.externalHoldUntil
        ).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`,
      });
    }

    const activeAcc = accounts.find((a) => a.isActiveOnRouter);
    if (activeAcc && activeAcc.isPinned && activeAcc.effectiveUsedHours >= stopAtHours) {
      alerts.push({
        id: 'pinned-over-threshold',
        severity: 'critical',
        title: `Pinned Account "${activeAcc.username}" Past ${stopAtHours}h Cap`,
        message: `At ${activeAcc.effectiveUsedHours.toFixed(1)}h — auto-stop blocked while Pinned.`,
      });
    }

    const eligibleAccounts = accounts.filter((a) => a.eligible);
    const totalPoolHours = eligibleAccounts.reduce(
      (s, a) => s + a.remainingToThresholdHours,
      0
    );

    if (!isParked && eligibleAccounts.length > 0 && totalPoolHours <= 0) {
      alerts.push({
        id: 'all-exhausted',
        severity: 'critical',
        title: `All Eligible Accounts Reached ${stopAtHours}h`,
        message: 'Zero hours remain under the configured stop cap.',
      });
    }

    return alerts;
  }

  getDashboardSnapshot(): DashboardSnapshot {
    const settings = this.db.getSettings();
    const runtime = this.db.getRuntimeState();
    const mode = settings.mode;
    const now = this.currentNow(mode);
    const router = this.getRouterSnap(mode);
    const health = this.getNetHealth(mode);

    const accounts = this.buildAccountViews(mode, settings, runtime, router, now);
    const projection = computeActiveProjection({
      accounts,
      router,
      networkHealth: health,
      settings,
      now,
    });
    const alerts = this.buildAlerts(mode, accounts, router, runtime, settings, now);

    const routerPwd = settings.routerPasswordEnc
      ? this.db.vault.decrypt(settings.routerPasswordEnc)
      : '';
    const remoteKey = settings.remoteAccessKeyEnc
      ? this.db.vault.decrypt(settings.remoteAccessKeyEnc)
      : '';

    const isQuotaParked =
      router.pppoeUsername?.toLowerCase() === PARKED_PPPOE_USERNAME.toLowerCase();

    const unmanagedActiveUsername =
      router.pppoeUsername &&
      !isQuotaParked &&
      !accounts.some(
        (a) => a.username.toLowerCase() === router.pppoeUsername!.toLowerCase()
      )
        ? router.pppoeUsername
        : null;

    const tunnelState: TunnelState = this.tunnel.getState();
    const stopAtHours = Math.max(0, settings.monthlyLimitHours - settings.safetyBufferHours);

    return {
      serverTime: now.toISOString(),
      mode,
      automationState: this.computeAutomationState(mode, runtime, now),
      networkHealth: health,
      isQuotaParked,
      pausedIndefinitely: runtime.pausedIndefinitely,
      pausedUntil:
        runtime.pausedUntil && new Date(runtime.pausedUntil).getTime() > now.getTime()
          ? runtime.pausedUntil
          : null,
      pauseReason: runtime.pauseReason,
      pinnedUsername: runtime.pinnedUsername,
      externalHoldUntil:
        runtime.externalHoldUntil &&
        new Date(runtime.externalHoldUntil).getTime() > now.getTime()
          ? runtime.externalHoldUntil
          : null,
      externalHoldUsername: runtime.externalHoldUsername,
      currentOperation: this.coordinator.currentOperation,
      lastPortalSyncAt: mode === 'simulation' ? this.simLastPortalSyncAt : runtime.lastPortalSyncAt,
      lastRouterSyncAt: mode === 'simulation' ? this.simLastRouterSyncAt : runtime.lastRouterSyncAt,
      nextScheduledCheckAt: this.nextScheduledCheckAtMs
        ? new Date(this.nextScheduledCheckAtMs).toISOString()
        : null,
      router,
      accounts,
      unmanagedActiveUsername,
      projection,
      alerts,
      settings: {
        mode: settings.mode,
        routerUrl: settings.routerUrl,
        hasRouterPassword: Boolean(routerPwd),
        routerPasswordMasked: maskSecret(routerPwd),
        portalUrl: settings.portalUrl,
        monthlyLimitHours: settings.monthlyLimitHours,
        safetyBufferHours: settings.safetyBufferHours,
        stopAtHours,
        hardStopAtThreshold: settings.hardStopAtThreshold,
        nearLimitWarningHours: settings.nearLimitWarningHours,
        checkIntervalSeconds: settings.checkIntervalSeconds,
        heartbeatIntervalSeconds: settings.heartbeatIntervalSeconds,
        rotationStrategy: settings.rotationStrategy,
        billingCycleResetDay: settings.billingCycleResetDay,
        externalChangeGraceMinutes: settings.externalChangeGraceMinutes,
        autoTunnelEnabled: settings.autoTunnelEnabled,
        cloudPagesUrl: settings.cloudPagesUrl,
        cloudSyncTopic: settings.cloudSyncTopic,
        remoteAuthEnabled: settings.remoteAuthEnabled,
        remoteAccessKeyMasked: maskSecret(remoteKey),
        ntfyEnabled: settings.ntfyEnabled,
        ntfyServer: settings.ntfyServer,
        ntfyTopic: settings.ntfyTopic,
        telegramEnabled: settings.telegramEnabled,
        hasTelegramBotToken: Boolean(settings.telegramBotTokenEnc),
        telegramBotUsername: settings.telegramBotUsername,
        telegramChatId: settings.telegramChatId,
        telegramGroupChats: settings.telegramGroupChats || [],
        telegramPaired: Boolean(
          settings.telegramEnabled &&
            settings.telegramBotTokenEnc &&
            (settings.telegramChatId || (settings.telegramGroupChats || []).length > 0)
        ),
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
      },
      tunnel: tunnelState,
      lanUrls: getLanUrls(this.port),
      simulation: mode === 'simulation' ? this.simulation.getControlsState() : null,
      logs: this.db.listLogs(120),
    };
  }

  broadcastState(): void {
    this.emit('state', this.getDashboardSnapshot());
  }

  formatTextStatusSummary(): string {
    const snap = this.getDashboardSnapshot();
    const active = snap.accounts.find((a) => a.isActiveOnRouter);
    const lines = [
      `IUT GUARDIAN (${snap.mode.toUpperCase()}) · ${snap.settings.stopAtHours}h Cap`,
      `State: ${snap.automationState} · Network: ${snap.networkHealth}`,
      `Router: ${snap.router.pppoeUsername || 'None'} (${snap.router.connectState})`,
    ];
    if (active) {
      lines.push(
        `Active: ${active.effectiveUsedHours.toFixed(1)}h / ${snap.settings.stopAtHours}h (${active.remainingToThresholdHours.toFixed(
          1
        )}h left)`
      );
    }
    lines.push('');
    for (const acc of snap.accounts) {
      lines.push(
        `• ${acc.username} [${acc.status}]: ${acc.effectiveUsedHours.toFixed(1)}h / ${
          snap.settings.stopAtHours
        }h (${acc.remainingToThresholdHours.toFixed(1)}h left)`
      );
    }
    return lines.join('\n');
  }
}
