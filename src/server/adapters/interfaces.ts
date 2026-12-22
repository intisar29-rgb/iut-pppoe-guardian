import { PortalSession, RouterSnapshot } from '../../shared/types.js';

export class AdapterUnreachableError extends Error {
  public readonly target: 'router' | 'portal';
  constructor(target: 'router' | 'portal', message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'AdapterUnreachableError';
    this.target = target;
  }
}

export class RouterAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RouterAuthError';
  }
}

export class PortalCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PortalCredentialsError';
  }
}

export interface PortalUsageResult {
  username: string;
  fullName: string | null;
  studentId: string | null;
  accountGroup: string | null;
  freeLimitHours: number | null;
  settledSeconds: number;
  inFlightPortalSeconds: number;
  extraSeconds: number;
  estimatedBillTaka: number;
  portalStatus: string | null;
  cycleStartLabel: string | null;
  openSessions: PortalSession[];
  historicalHoursPerDay: number | null;
  fetchedAt: string;
}

export interface SwitchVerificationResult {
  success: boolean;
  snapshot: RouterSnapshot;
  failureReason?: string;
}

export interface RouterAdapter {
  getStatus(signal?: AbortSignal): Promise<RouterSnapshot>;
  switchPppoeAccount(
    username: string,
    password: string,
    options?: { verificationTimeoutMs?: number }
  ): Promise<SwitchVerificationResult>;
  parkPppoeConnection(parkUsername?: string): Promise<RouterSnapshot>;
}

export interface UsagePortalAdapter {
  checkReachable(signal?: AbortSignal): Promise<boolean>;
  fetchAccountUsage(
    username: string,
    password: string,
    now?: Date,
    signal?: AbortSignal
  ): Promise<PortalUsageResult>;
}
