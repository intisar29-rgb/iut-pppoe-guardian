import {
  PARKED_PPPOE_USERNAME,
  PortalSession,
  RouterConnectState,
  RouterSnapshot,
  SimulationControlsState,
} from '../../shared/types.js';
import {
  AdapterUnreachableError,
  PortalCredentialsError,
  PortalUsageResult,
  RouterAdapter,
  SwitchVerificationResult,
  UsagePortalAdapter,
} from './interfaces.js';

interface SimAccountData {
  username: string;
  password: string;
  fullName: string;
  studentId: string;
  settledSeconds: number;
  historicalHoursPerDay: number;
  portalStatus: string;
}

const DEFAULT_PROFILES: Record<string, { fullName: string; studentId: string; settledHours: number }> = {
  mahdizaman: { fullName: 'Mahdi Zaman Sammya', studentId: '230021102', settledHours: 188.5 },
  tahmid33: { fullName: 'Tahmid Ibne Ahsan', studentId: '230021233', settledHours: 68.25 },
  intisar29: { fullName: 'Intisar Sayestha Khan', studentId: '230021329', settledHours: 176.0 },
};

export class SimulationEnvironment implements RouterAdapter, UsagePortalAdapter {
  private networkReachable = true;
  private portalReachable = true;
  private routerConnected = true;
  private activeUsername = 'mahdizaman';
  private activePassword = '';
  private sessionStartedAtMs = Date.now() - 45 * 60 * 1000; // 45m active session
  private virtualClockOffsetSeconds = 0;
  private cycleLabel = '25 Nov, 2026';
  private failAccountUsernames = new Set<string>();
  private accounts = new Map<string, SimAccountData>();

  constructor(
    seedAccounts: Array<{
      username: string;
      password: string;
      fullName?: string | null;
      studentId?: string | null;
      settledSeconds?: number;
    }>
  ) {
    this.syncAccountsFromDb(seedAccounts, true);
  }

  now(): Date {
    return new Date(Date.now() + this.virtualClockOffsetSeconds * 1000);
  }

  syncAccountsFromDb(
    dbAccounts: Array<{
      username: string;
      password: string;
      fullName?: string | null;
      studentId?: string | null;
      settledSeconds?: number;
    }>,
    useDemoDefaultsIfZero = false
  ): void {
    const validNames = new Set<string>();
    for (const acc of dbAccounts) {
      const key = acc.username.toLowerCase();
      validNames.add(key);
      const existing = this.accounts.get(key);
      const preset = DEFAULT_PROFILES[key];
      if (!existing) {
        const defaultSecs =
          acc.settledSeconds && acc.settledSeconds > 0
            ? acc.settledSeconds
            : useDemoDefaultsIfZero && preset
            ? Math.round(preset.settledHours * 3600)
            : acc.settledSeconds ?? 0;
        this.accounts.set(key, {
          username: acc.username,
          password: acc.password,
          fullName: acc.fullName || preset?.fullName || `${acc.username} (Simulated)`,
          studentId: acc.studentId || preset?.studentId || '230021999',
          settledSeconds: defaultSecs,
          historicalHoursPerDay: 19.5,
          portalStatus: 'active',
        });
      } else {
        existing.username = acc.username;
        existing.password = acc.password;
      }
    }

    for (const key of Array.from(this.accounts.keys())) {
      if (!validNames.has(key)) {
        this.accounts.delete(key);
      }
    }

    if (
      dbAccounts.length > 0 &&
      this.activeUsername.toLowerCase() !== PARKED_PPPOE_USERNAME.toLowerCase() &&
      !this.accounts.has(this.activeUsername.toLowerCase())
    ) {
      this.activeUsername = dbAccounts[0].username;
      this.activePassword = dbAccounts[0].password;
    } else if (this.accounts.has(this.activeUsername.toLowerCase())) {
      this.activePassword = this.accounts.get(this.activeUsername.toLowerCase())!.password;
    }
  }

  private getCurrentSessionSeconds(): number {
    if (!this.routerConnected || !this.activeUsername) return 0;
    const nowMs = this.now().getTime();
    return Math.max(0, Math.floor((nowMs - this.sessionStartedAtMs) / 1000));
  }

  /**
   * Flushes any completed 3h50m IUT PPPoE rotation chunks into settledSeconds,
   * accurately mirroring the real IUSERS concentrator behavior!
   */
  private rollCompletedChunks(): void {
    if (!this.routerConnected || !this.activeUsername) return;
    const acc = this.accounts.get(this.activeUsername.toLowerCase());
    if (!acc) return;
    const chunkSeconds = 230 * 60; // 3 hrs 50 mins
    let elapsed = this.getCurrentSessionSeconds();
    while (elapsed >= chunkSeconds) {
      acc.settledSeconds += chunkSeconds;
      this.sessionStartedAtMs += chunkSeconds * 1000;
      elapsed = this.getCurrentSessionSeconds();
    }
  }

  getControlsState(): SimulationControlsState {
    return {
      networkReachable: this.networkReachable,
      portalReachable: this.portalReachable,
      failAccountUsernames: Array.from(this.failAccountUsernames),
      routerConnected: this.routerConnected,
      virtualClockOffsetSeconds: this.virtualClockOffsetSeconds,
      cycleLabel: this.cycleLabel,
    };
  }

  // --- Interactive Simulation Controls ---

  fastForwardSeconds(seconds: number): void {
    this.virtualClockOffsetSeconds += Math.max(0, Math.round(seconds));
    this.rollCompletedChunks();
  }

  setAccountTotalHours(username: string, hours: number): void {
    const acc = this.accounts.get(username.toLowerCase());
    if (!acc) return;
    const totalSecs = Math.max(0, Math.round(hours * 3600));
    if (
      this.routerConnected &&
      this.activeUsername.toLowerCase() === username.toLowerCase()
    ) {
      // Reset active session start to 5 mins ago and put remainder in settledSeconds
      const inFlight = Math.min(totalSecs, 300);
      acc.settledSeconds = totalSecs - inFlight;
      this.sessionStartedAtMs = this.now().getTime() - inFlight * 1000;
    } else {
      acc.settledSeconds = totalSecs;
    }
  }

  setNetworkReachable(reachable: boolean): void {
    this.networkReachable = reachable;
  }

  setPortalReachable(reachable: boolean): void {
    this.portalReachable = reachable;
  }

  toggleFailAccount(username: string, shouldFail?: boolean): void {
    const key = username.toLowerCase();
    const next = shouldFail !== undefined ? shouldFail : !this.failAccountUsernames.has(key);
    if (next) {
      this.failAccountUsernames.add(key);
    } else {
      this.failAccountUsernames.delete(key);
    }
  }

  /**
   * Simulates a roommate logging into http://192.168.0.1 directly outside the app
   * and switching PPPoE credentials!
   */
  simulateExternalRouterChange(newUsername: string): void {
    this.rollCompletedChunks();
    // Flush previous open session into settledSeconds on disconnect
    const prev = this.accounts.get(this.activeUsername.toLowerCase());
    if (prev && this.routerConnected) {
      prev.settledSeconds += this.getCurrentSessionSeconds();
    }
    this.activeUsername = newUsername.trim();
    const target = this.accounts.get(this.activeUsername.toLowerCase());
    this.activePassword = target ? target.password : 'external-pass';
    this.routerConnected = !this.failAccountUsernames.has(this.activeUsername.toLowerCase());
    this.sessionStartedAtMs = this.now().getTime();
  }

  /**
   * Simulates the 25th-of-month IUT billing cycle reset!
   */
  simulateMonthlyQuotaReset(newCycleLabel?: string): void {
    const nowDate = this.now();
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    this.cycleLabel =
      newCycleLabel ||
      `25 ${months[nowDate.getMonth()]}, ${nowDate.getFullYear()} (Sim Reset #${Math.floor(
        Math.random() * 90 + 10
      )})`;
    for (const acc of this.accounts.values()) {
      acc.settledSeconds = 0;
    }
    this.sessionStartedAtMs = this.now().getTime();
    this.failAccountUsernames.clear();
  }

  resetDemoScenario(
    dbAccounts: Array<{
      username: string;
      password: string;
      fullName?: string | null;
      studentId?: string | null;
    }>
  ): void {
    this.networkReachable = true;
    this.portalReachable = true;
    this.routerConnected = true;
    this.virtualClockOffsetSeconds = 0;
    this.failAccountUsernames.clear();
    this.cycleLabel = '25 Nov, 2026';
    this.accounts.clear();
    this.syncAccountsFromDb(dbAccounts, true);
    this.activeUsername = dbAccounts[0]?.username || 'mahdizaman';
    this.sessionStartedAtMs = this.now().getTime() - 30 * 60 * 1000;
  }

  // --- RouterAdapter Implementation ---

  async getStatus(): Promise<RouterSnapshot> {
    if (!this.networkReachable) {
      throw new AdapterUnreachableError(
        'router',
        'Simulated Off-Network state: 192.168.0.1 is unreachable.'
      );
    }
    this.rollCompletedChunks();
    const isFailing = this.failAccountUsernames.has(this.activeUsername.toLowerCase());
    const connectState: RouterConnectState = isFailing
      ? 'auth_failed'
      : this.routerConnected
      ? 'connected'
      : 'disconnected';

    return {
      reachable: true,
      wanType: 'pppoe',
      pppoeUsername: this.activeUsername,
      connectState,
      statusCode: connectState === 'connected' ? '0306' : connectState === 'auth_failed' ? '0307' : '0302',
      statusMessage:
        connectState === 'connected'
          ? 'Connected. PPPoE dial-up active (Simulated Tenda CDINA).'
          : connectState === 'auth_failed'
          ? `Simulated PPPoE authentication failure for "${this.activeUsername}".`
          : 'Simulated PPPoE disconnected.',
      wanConnectTimeSeconds: connectState === 'connected' ? this.getCurrentSessionSeconds() : 0,
      wanIp: connectState === 'connected' ? '192.168.60.55' : null,
      wanMac: 'B8:3A:08:FB:D2:E9',
      routerName: 'CDINA (Simulation)',
      onlineDevices: 12,
      firmwareVersion: 'V03.03.16.11_sim',
      checkedAt: this.now().toISOString(),
    };
  }

  async switchPppoeAccount(
    username: string,
    password: string
  ): Promise<SwitchVerificationResult> {
    if (!this.networkReachable) {
      throw new AdapterUnreachableError(
        'router',
        'Simulated Off-Network state: cannot reach 192.168.0.1 to switch credentials.'
      );
    }

    this.rollCompletedChunks();
    // Close out previous account's in-flight session into settledSeconds on PPPoE disconnect
    const prev = this.accounts.get(this.activeUsername.toLowerCase());
    if (prev && this.routerConnected) {
      prev.settledSeconds += this.getCurrentSessionSeconds();
    }

    this.activeUsername = username;
    this.activePassword = password;

    const target = this.accounts.get(username.toLowerCase());
    const shouldFail =
      this.failAccountUsernames.has(username.toLowerCase()) ||
      (target !== undefined && target.password !== password);

    if (shouldFail) {
      this.routerConnected = false;
      const snap = await this.getStatus();
      return {
        success: false,
        snapshot: snap,
        failureReason: `Simulated PPPoE dial-up failed for "${username}" (0307 authentication rejected).`,
      };
    }

    this.routerConnected = true;
    this.sessionStartedAtMs = this.now().getTime();
    const snap = await this.getStatus();
    return {
      success: true,
      snapshot: snap,
    };
  }

  async parkPppoeConnection(parkUsername = PARKED_PPPOE_USERNAME): Promise<RouterSnapshot> {
    if (!this.networkReachable) {
      throw new AdapterUnreachableError(
        'router',
        'Simulated Off-Network state: cannot reach 192.168.0.1.'
      );
    }
    this.rollCompletedChunks();
    const prev = this.accounts.get(this.activeUsername.toLowerCase());
    if (prev && this.routerConnected) {
      prev.settledSeconds += this.getCurrentSessionSeconds();
    }
    this.activeUsername = parkUsername;
    this.activePassword = '';
    this.routerConnected = false;
    return this.getStatus();
  }

  // --- UsagePortalAdapter Implementation ---

  async checkReachable(): Promise<boolean> {
    return this.networkReachable && this.portalReachable;
  }

  async fetchAccountUsage(username: string, password: string): Promise<PortalUsageResult> {
    if (!this.networkReachable || !this.portalReachable) {
      throw new AdapterUnreachableError(
        'portal',
        'Simulated portal unreachable: 10.220.20.12 cannot be contacted.'
      );
    }

    this.rollCompletedChunks();
    const acc = this.accounts.get(username.toLowerCase());
    if (!acc || acc.password !== password) {
      throw new PortalCredentialsError(
        `Simulated IUSERS portal rejected credentials for "${username}".`
      );
    }

    const isActive =
      this.routerConnected &&
      this.activeUsername.toLowerCase() === username.toLowerCase() &&
      !this.failAccountUsernames.has(username.toLowerCase());

    const inFlightSecs = isActive ? this.getCurrentSessionSeconds() : 0;
    const openSessions: PortalSession[] = isActive
      ? [
          {
            startTime: new Date(this.sessionStartedAtMs)
              .toISOString()
              .replace('T', ' ')
              .slice(0, 19),
            stopTime: null,
            durationSeconds: inFlightSecs,
            usedMb: Number(((inFlightSecs / 60) * 14.2).toFixed(2)),
            location: 'North Hall Level 5 (Sim)',
            macAddress: 'B8:3A:08:FB:D2:E9',
            isOpen: true,
          },
        ]
      : [];

    const extraSeconds = Math.max(0, acc.settledSeconds - 200 * 3600);
    const estimatedBillTaka = Number(((extraSeconds / 3600) * 15).toFixed(2));

    return {
      username: acc.username,
      fullName: acc.fullName,
      studentId: acc.studentId,
      accountGroup: 'Students',
      freeLimitHours: 200,
      settledSeconds: acc.settledSeconds,
      inFlightPortalSeconds: inFlightSecs,
      extraSeconds,
      estimatedBillTaka,
      portalStatus: acc.portalStatus,
      cycleStartLabel: this.cycleLabel,
      openSessions,
      historicalHoursPerDay: acc.historicalHoursPerDay,
      fetchedAt: this.now().toISOString(),
    };
  }
}
