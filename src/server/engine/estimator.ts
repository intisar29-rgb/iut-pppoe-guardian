import {
  AccountStatus,
  AccountView,
  ActiveProjection,
  NetworkHealth,
  PortalSession,
  RouterSnapshot,
} from '../../shared/types.js';
import { AccountRow, PersistedSettings } from '../db.js';
import { maskSecret } from '../crypto.js';

/**
 * Computes next IUT billing cycle reset timestamp (default 25th 00:00:00+06:00)
 */
export function computeNextCycleResetDate(now: Date, resetDay = 25): Date {
  const clampedDay = Math.min(28, Math.max(1, Math.round(resetDay)));
  // Shift to UTC+6 to inspect Dhaka year/month/day
  const dhakaOffsetMs = 6 * 3600 * 1000;
  const dhakaNow = new Date(now.getTime() + dhakaOffsetMs);
  let year = dhakaNow.getUTCFullYear();
  let month = dhakaNow.getUTCMonth(); // 0-indexed

  const pad = (n: number) => String(n).padStart(2, '0');
  let candidate = new Date(`${year}-${pad(month + 1)}-${pad(clampedDay)}T00:00:00+06:00`);
  if (candidate.getTime() <= now.getTime()) {
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
    candidate = new Date(`${year}-${pad(month + 1)}-${pad(clampedDay)}T00:00:00+06:00`);
  }
  return candidate;
}

/**
 * Fuses portal settled usage + portal open sessions + router live wanConnectTime
 * + elapsed drift since last sync (including when Off-Network) without double counting.
 */
export function computeAccountView(opts: {
  row: AccountRow;
  decryptedPassword: string;
  settings: PersistedSettings;
  router: RouterSnapshot;
  networkHealth: NetworkHealth;
  pinnedUsername: string | null;
  snapshotVelocityHoursPerDay: number | null;
  now: Date;
}): AccountView {
  const { row, decryptedPassword, settings, router, networkHealth, pinnedUsername, now } = opts;
  const nowMs = now.getTime();

  const isActiveOnRouter =
    router.pppoeUsername !== null &&
    router.pppoeUsername.toLowerCase() === row.username.toLowerCase();

  const isPinned =
    pinnedUsername !== null &&
    pinnedUsername.toLowerCase() === row.username.toLowerCase();

  let openSessions: PortalSession[] = [];
  try {
    openSessions = JSON.parse(row.openSessionsJson) as PortalSession[];
  } catch {
    openSessions = [];
  }

  const lastSyncMs = row.lastSyncedAt ? new Date(row.lastSyncedAt).getTime() : null;
  const routerCheckMs = router.checkedAt ? new Date(router.checkedAt).getTime() : null;

  // Drift elapsed since portal sync if account has active session(s)
  const driftSincePortalSync =
    lastSyncMs !== null ? Math.max(0, Math.floor((nowMs - lastSyncMs) / 1000)) : 0;

  let liveInFlightSeconds = row.inFlightSeconds;

  if (isActiveOnRouter && (router.connectState === 'connected' || networkHealth === 'off_network')) {
    // Project router session uptime up to `now`
    const driftSinceRouterCheck =
      routerCheckMs !== null ? Math.max(0, Math.floor((nowMs - routerCheckMs) / 1000)) : 0;
    const projectedRouterUptime = router.wanConnectTimeSeconds + driftSinceRouterCheck;

    // Identify non-router concurrent campus sessions (e.g., Library Wi-Fi on different MAC)
    const routerMac = (router.wanMac || '').toUpperCase();
    let concurrentCampusSeconds = 0;
    let matchedRouterSessionInPortal = false;

    for (const sess of openSessions) {
      if (routerMac && sess.macAddress.toUpperCase() === routerMac) {
        matchedRouterSessionInPortal = true;
      } else {
        concurrentCampusSeconds += sess.durationSeconds + driftSincePortalSync;
      }
    }

    if (matchedRouterSessionInPortal) {
      const portalProjected =
        row.inFlightSeconds + Math.max(1, openSessions.length) * driftSincePortalSync;
      liveInFlightSeconds = Math.max(portalProjected, projectedRouterUptime + concurrentCampusSeconds);
    } else if (lastSyncMs !== null && routerCheckMs !== null && routerCheckMs >= lastSyncMs) {
      // Router switched or reconnected after last portal sync
      liveInFlightSeconds = Math.max(
        row.inFlightSeconds + Math.max(1, openSessions.length) * driftSincePortalSync,
        projectedRouterUptime + concurrentCampusSeconds
      );
    } else {
      liveInFlightSeconds = Math.max(row.inFlightSeconds, projectedRouterUptime);
    }
  } else if (openSessions.length > 0 && lastSyncMs !== null) {
    // Account isn't on the dorm router, but student has an open campus Wi-Fi session
    liveInFlightSeconds = row.inFlightSeconds + openSessions.length * driftSincePortalSync;
  }

  const effectiveUsedSeconds = row.settledSeconds + liveInFlightSeconds;
  const effectiveUsedHours = Number((effectiveUsedSeconds / 3600).toFixed(3));

  const limitSeconds = Math.max(1, Math.round(settings.monthlyLimitHours * 3600));
  const switchThresholdHours = Math.max(0, settings.monthlyLimitHours - settings.safetyBufferHours);
  const switchThresholdSeconds = Math.round(switchThresholdHours * 3600);
  const warningThresholdSeconds = Math.max(
    0,
    Math.round((switchThresholdHours - settings.nearLimitWarningHours) * 3600)
  );

  const remainingToThresholdSeconds = Math.max(0, switchThresholdSeconds - effectiveUsedSeconds);
  const remainingToLimitSeconds = Math.max(0, limitSeconds - effectiveUsedSeconds);

  const portalInactive =
    row.portalStatus !== null &&
    row.portalStatus !== '' &&
    row.portalStatus.toLowerCase() !== 'active';

  const cooldownActive =
    row.cooldownUntil !== null && new Date(row.cooldownUntil).getTime() > nowMs;

  const subBadges: string[] = [];
  if (isPinned) subBadges.push('Pinned');
  if (cooldownActive) subBadges.push('Retry Cooldown');
  if (row.lastSyncError) subBadges.push('Sync Warning');

  let status: AccountStatus;
  if (isActiveOnRouter) {
    status = 'Active';
    if (!row.eligible) subBadges.push('Auto-Rotate Off');
    if (effectiveUsedSeconds >= limitSeconds) {
      subBadges.push('Over Limit');
    } else if (effectiveUsedSeconds >= switchThresholdSeconds) {
      subBadges.push('At Threshold');
    } else if (effectiveUsedSeconds >= warningThresholdSeconds) {
      subBadges.push('Near Limit');
    }
  } else if (!row.eligible || portalInactive) {
    status = 'Disabled';
    if (portalInactive) subBadges.push(`Portal: ${row.portalStatus}`);
  } else if (effectiveUsedSeconds >= switchThresholdSeconds) {
    status = 'Exhausted';
    if (effectiveUsedSeconds < limitSeconds) {
      subBadges.push('In Safety Buffer');
    } else {
      subBadges.push('200h Reached');
    }
  } else if (effectiveUsedSeconds >= warningThresholdSeconds) {
    status = 'Near Limit';
  } else {
    status = 'Available';
  }

  const activeSessionCount = isActiveOnRouter && router.connectState === 'connected'
    ? Math.max(1, openSessions.length)
    : openSessions.length;

  const liveExtraSeconds = Math.max(row.extraSeconds, Math.max(0, effectiveUsedSeconds - limitSeconds));
  const liveBillTaka =
    liveExtraSeconds > row.extraSeconds
      ? Number(((liveExtraSeconds / 3600) * 15).toFixed(2))
      : row.estimatedBillTaka;

  const blendedHistorical =
    opts.snapshotVelocityHoursPerDay ?? row.historicalHoursPerDay ?? null;

  return {
    id: row.id,
    username: row.username,
    passwordMasked: maskSecret(decryptedPassword),
    fullName: row.fullName,
    studentId: row.studentId,
    accountGroup: row.accountGroup,
    portalStatus: row.portalStatus,
    eligible: row.eligible,
    priority: row.priority,
    settledSeconds: row.settledSeconds,
    inFlightSeconds: liveInFlightSeconds,
    effectiveUsedSeconds,
    effectiveUsedHours,
    remainingToThresholdSeconds,
    remainingToThresholdHours: Number((remainingToThresholdSeconds / 3600).toFixed(2)),
    remainingToLimitSeconds,
    remainingToLimitHours: Number((remainingToLimitSeconds / 3600).toFixed(2)),
    extraSeconds: liveExtraSeconds,
    estimatedBillTaka: liveBillTaka,
    activeSessionCount,
    openSessions,
    historicalHoursPerDay: blendedHistorical,
    cycleStartLabel: row.cycleStartLabel,
    status,
    subBadges,
    isActiveOnRouter,
    isPinned,
    lastSyncedAt: row.lastSyncedAt,
    lastSyncError: row.lastSyncError,
    cooldownUntil: cooldownActive ? row.cooldownUntil : null,
  };
}

export function computeSnapshotVelocityHoursPerDay(
  snapshots: Array<{ effectiveSeconds: number; recordedAt: string }>
): number | null {
  if (snapshots.length < 2) return null;
  const newest = snapshots[0];
  // Find an older snapshot at least 15 minutes earlier without a quota reset drop
  for (let i = snapshots.length - 1; i >= 1; i--) {
    const older = snapshots[i];
    const dtSeconds =
      (new Date(newest.recordedAt).getTime() - new Date(older.recordedAt).getTime()) / 1000;
    const dUsage = newest.effectiveSeconds - older.effectiveSeconds;
    if (dtSeconds >= 900 && dUsage >= 0) {
      const hrsPerDay = (dUsage / 3600) / (dtSeconds / 86400);
      return Number(Math.min(48, Math.max(0.2, hrsPerDay)).toFixed(2));
    }
  }
  return null;
}

export function computeActiveProjection(opts: {
  accounts: AccountView[];
  router: RouterSnapshot;
  networkHealth: NetworkHealth;
  settings: PersistedSettings;
  now: Date;
}): ActiveProjection {
  const { accounts, router, networkHealth, settings, now } = opts;
  const switchThresholdHours = Math.max(0, settings.monthlyLimitHours - settings.safetyBufferHours);
  const nextReset = computeNextCycleResetDate(now, settings.billingCycleResetDay);
  const secondsUntilCycleReset = Math.max(
    0,
    Math.floor((nextReset.getTime() - now.getTime()) / 1000)
  );

  const activeAcc = accounts.find((a) => a.isActiveOnRouter) || null;
  if (!activeAcc) {
    return {
      activeUsername: router.pppoeUsername,
      burnRateHoursPerHour: router.connectState === 'connected' ? 1 : 0,
      historicalHoursPerDay: 20,
      switchThresholdHours,
      monthlyLimitHours: settings.monthlyLimitHours,
      continuousSecondsToThreshold: null,
      continuousThresholdEta: null,
      historicalSecondsToThreshold: null,
      historicalThresholdEta: null,
      continuousSecondsToHardLimit: null,
      hardLimitEta: null,
      nextCycleResetAt: nextReset.toISOString(),
      secondsUntilCycleReset,
      safeThroughCycleReset: false,
    };
  }

  const isConnectedOrAssumed =
    router.connectState === 'connected' || networkHealth === 'off_network';
  const burnRate = isConnectedOrAssumed
    ? Math.max(1, activeAcc.activeSessionCount)
    : Math.max(1, activeAcc.activeSessionCount || 1);

  const historicalHoursPerDay = Math.min(
    48,
    Math.max(1, activeAcc.historicalHoursPerDay ?? 21.5)
  );

  const continuousSecondsToThreshold = Math.round(
    activeAcc.remainingToThresholdSeconds / burnRate
  );
  const continuousThresholdEta = new Date(
    now.getTime() + continuousSecondsToThreshold * 1000
  ).toISOString();

  const historicalRatePerHour = historicalHoursPerDay / 24;
  const historicalSecondsToThreshold = Math.round(
    activeAcc.remainingToThresholdSeconds / historicalRatePerHour
  );
  const historicalThresholdEta = new Date(
    now.getTime() + historicalSecondsToThreshold * 1000
  ).toISOString();

  const continuousSecondsToHardLimit = Math.round(
    activeAcc.remainingToLimitSeconds / burnRate
  );
  const hardLimitEta = new Date(
    now.getTime() + continuousSecondsToHardLimit * 1000
  ).toISOString();

  const safeThroughCycleReset = continuousSecondsToThreshold > secondsUntilCycleReset;

  return {
    activeUsername: activeAcc.username,
    burnRateHoursPerHour: router.connectState === 'connected' || networkHealth === 'off_network' ? burnRate : 0,
    historicalHoursPerDay,
    switchThresholdHours,
    monthlyLimitHours: settings.monthlyLimitHours,
    continuousSecondsToThreshold,
    continuousThresholdEta,
    historicalSecondsToThreshold,
    historicalThresholdEta,
    continuousSecondsToHardLimit,
    hardLimitEta,
    nextCycleResetAt: nextReset.toISOString(),
    secondsUntilCycleReset,
    safeThroughCycleReset,
  };
}
