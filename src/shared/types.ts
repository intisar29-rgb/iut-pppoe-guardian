export type AccountStatus =
  | 'Active'
  | 'Available'
  | 'Near Limit'
  | 'Exhausted'
  | 'Disabled';

export type AutomationState =
  | 'Active'
  | 'Paused'
  | 'Checking'
  | 'Switching'
  | 'Off-Network'
  | 'Error';

export type OperatingMode = 'live' | 'simulation';

export type NetworkHealth = 'online' | 'portal_unreachable' | 'off_network';

export type RouterConnectState =
  | 'connected'
  | 'connecting'
  | 'auth_failed'
  | 'disconnected'
  | 'cable_unplugged'
  | 'unknown';

export type RotationStrategy = 'most_remaining' | 'priority_order';

export type LogCategory = 'check' | 'switch' | 'manual' | 'conflict' | 'network' | 'quota' | 'alert' | 'error';
export type LogLevel = 'info' | 'success' | 'warn' | 'error';

export const PARKED_PPPOE_USERNAME = 'stopped_at_190h';

export interface TelegramGroupChat {
  id: string;
  title: string;
}

export interface PortalSession {
  startTime: string;
  stopTime: string | null;
  durationSeconds: number;
  usedMb: number;
  location: string;
  macAddress: string;
  isOpen: boolean;
}

export interface AccountView {
  id: number;
  username: string;
  passwordMasked: string;
  fullName: string | null;
  studentId: string | null;
  accountGroup: string | null;
  portalStatus: string | null;
  eligible: boolean;
  priority: number;
  settledSeconds: number;
  inFlightSeconds: number;
  effectiveUsedSeconds: number;
  effectiveUsedHours: number;
  remainingToThresholdSeconds: number;
  remainingToThresholdHours: number;
  remainingToLimitSeconds: number;
  remainingToLimitHours: number;
  extraSeconds: number;
  estimatedBillTaka: number;
  activeSessionCount: number;
  openSessions: PortalSession[];
  historicalHoursPerDay: number | null;
  cycleStartLabel: string | null;
  status: AccountStatus;
  subBadges: string[];
  isActiveOnRouter: boolean;
  isPinned: boolean;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  cooldownUntil: string | null;
}

export interface RouterSnapshot {
  reachable: boolean;
  wanType: string;
  pppoeUsername: string | null;
  connectState: RouterConnectState;
  statusCode: string;
  statusMessage: string;
  wanConnectTimeSeconds: number;
  wanIp: string | null;
  wanMac: string | null;
  routerName: string | null;
  onlineDevices: number | null;
  firmwareVersion: string | null;
  checkedAt: string;
}

export interface ActiveProjection {
  activeUsername: string | null;
  burnRateHoursPerHour: number;
  historicalHoursPerDay: number;
  switchThresholdHours: number;
  monthlyLimitHours: number;
  continuousSecondsToThreshold: number | null;
  continuousThresholdEta: string | null;
  historicalSecondsToThreshold: number | null;
  historicalThresholdEta: string | null;
  continuousSecondsToHardLimit: number | null;
  hardLimitEta: string | null;
  nextCycleResetAt: string;
  secondsUntilCycleReset: number;
  safeThroughCycleReset: boolean;
}

export interface ActivityLogEntry {
  id: number;
  timestamp: string;
  category: LogCategory;
  level: LogLevel;
  title: string;
  details: string | null;
  accountUsername: string | null;
  mode: OperatingMode;
}

export interface AppSettings {
  mode: OperatingMode;
  routerUrl: string;
  hasRouterPassword: boolean;
  routerPasswordMasked: string;
  portalUrl: string;
  monthlyLimitHours: number;
  safetyBufferHours: number;
  stopAtHours: number;
  hardStopAtThreshold: boolean;
  nearLimitWarningHours: number;
  checkIntervalSeconds: number;
  heartbeatIntervalSeconds: number;
  rotationStrategy: RotationStrategy;
  billingCycleResetDay: number;
  externalChangeGraceMinutes: number;
  autoTunnelEnabled: boolean;
  cloudPagesUrl: string;
  cloudSyncTopic: string;
  remoteAuthEnabled: boolean;
  remoteAccessKeyMasked: string;
  ntfyEnabled: boolean;
  ntfyServer: string;
  ntfyTopic: string;
  telegramEnabled: boolean;
  hasTelegramBotToken: boolean;
  telegramBotUsername: string | null;
  telegramChatId: string;
  telegramGroupChats: TelegramGroupChat[];
  telegramPaired: boolean;
  webhookEnabled: boolean;
  webhookUrl: string;
}

export interface TunnelState {
  status: 'stopped' | 'starting' | 'running' | 'error';
  publicUrl: string | null;
  provider: 'cloudflared' | null;
  startedAt: string | null;
  error: string | null;
  binaryInstalled: boolean;
}

export interface SimulationControlsState {
  networkReachable: boolean;
  portalReachable: boolean;
  failAccountUsernames: string[];
  routerConnected: boolean;
  virtualClockOffsetSeconds: number;
  cycleLabel: string;
}

export interface SystemAlert {
  id: string;
  severity: 'info' | 'warn' | 'critical';
  title: string;
  message: string;
}

export interface DashboardSnapshot {
  serverTime: string;
  mode: OperatingMode;
  automationState: AutomationState;
  networkHealth: NetworkHealth;
  isQuotaParked: boolean;
  pausedIndefinitely: boolean;
  pausedUntil: string | null;
  pauseReason: string | null;
  pinnedUsername: string | null;
  externalHoldUntil: string | null;
  externalHoldUsername: string | null;
  currentOperation: string | null;
  lastPortalSyncAt: string | null;
  lastRouterSyncAt: string | null;
  nextScheduledCheckAt: string | null;
  router: RouterSnapshot;
  accounts: AccountView[];
  unmanagedActiveUsername: string | null;
  projection: ActiveProjection;
  alerts: SystemAlert[];
  settings: AppSettings;
  tunnel: TunnelState;
  lanUrls: string[];
  simulation: SimulationControlsState | null;
  logs: ActivityLogEntry[];
}
