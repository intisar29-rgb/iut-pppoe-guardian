import { DashboardSnapshot, TelegramGroupChat, TunnelState } from '../shared/types';

const TOKEN_STORAGE_KEY = 'guardian_session_token';
const ACCESS_KEY_STORAGE = 'guardian_raw_access_key';
const SYNC_TOPIC_STORAGE = 'guardian_cloud_sync_topic';
const API_BASE_STORAGE = 'guardian_dynamic_api_base';
const DEFAULT_PUBLIC_SYNC_TOPIC = 'iut-guard-sync-b05b5776967787bd';

export function getEffectiveSyncTopic(): string {
  const stored = localStorage.getItem(SYNC_TOPIC_STORAGE);
  if (stored) return stored;
  if (isStaticCloudHost()) return DEFAULT_PUBLIC_SYNC_TOPIC;
  return '';
}

export function getStoredToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function setStoredToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
  else localStorage.removeItem(TOKEN_STORAGE_KEY);
}

export function isStaticCloudHost(): boolean {
  const h = window.location.hostname.toLowerCase();
  return h.endsWith('.github.io') || h.endsWith('.pages.dev') || h.endsWith('.netlify.app');
}

export function getApiBase(): string {
  if (!isStaticCloudHost()) return '';
  return (localStorage.getItem(API_BASE_STORAGE) || '').replace(/\/+$/, '');
}

export function setApiBase(url: string): void {
  if (url) localStorage.setItem(API_BASE_STORAGE, url.replace(/\/+$/, ''));
  else localStorage.removeItem(API_BASE_STORAGE);
}

export function absorbUrlPairingParams(): {
  accessKey: string | null;
  syncTopic: string | null;
} {
  let foundKey: string | null = null;
  let foundSync: string | null = null;
  let foundTunnel: string | null = null;

  const qParams = new URLSearchParams(window.location.search);
  if (qParams.get('key')) foundKey = qParams.get('key');
  if (qParams.get('sync')) foundSync = qParams.get('sync');
  if (qParams.get('tunnel')) foundTunnel = qParams.get('tunnel');

  if (window.location.hash.length > 1) {
    const hParams = new URLSearchParams(window.location.hash.slice(1));
    if (hParams.get('key')) foundKey = hParams.get('key');
    if (hParams.get('sync')) foundSync = hParams.get('sync');
    if (hParams.get('tunnel')) foundTunnel = hParams.get('tunnel');
  }

  if (foundTunnel) {
    const norm = normalizeTunnelInput(foundTunnel);
    if (norm) {
      setApiBase(norm.origin);
      if (norm.extractedKey && !foundKey) foundKey = norm.extractedKey;
    }
  }

  if (foundKey) localStorage.setItem(ACCESS_KEY_STORAGE, foundKey);
  if (foundSync) localStorage.setItem(SYNC_TOPIC_STORAGE, foundSync);

  if (
    qParams.has('key') ||
    qParams.has('sync') ||
    qParams.has('tunnel') ||
    window.location.hash.includes('key=') ||
    window.location.hash.includes('tunnel=')
  ) {
    qParams.delete('key');
    qParams.delete('sync');
    qParams.delete('tunnel');
    const cleanQ = qParams.toString();
    window.history.replaceState(
      {},
      '',
      `${window.location.pathname}${cleanQ ? `?${cleanQ}` : ''}`
    );
  }

  return {
    accessKey: foundKey || localStorage.getItem(ACCESS_KEY_STORAGE),
    syncTopic: foundSync || getEffectiveSyncTopic() || null,
  };
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function normalizeTunnelInput(raw: string): {
  origin: string;
  extractedKey: string | null;
} | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    let extractedKey = parsed.searchParams.get('key');
    if (!extractedKey && parsed.hash.length > 1) {
      const hp = new URLSearchParams(parsed.hash.slice(1));
      extractedKey = hp.get('key');
    }
    return {
      origin: parsed.origin.replace(/\/+$/, ''),
      extractedKey,
    };
  } catch {
    return null;
  }
}

function hydrateSlimSnapshot(raw: any): DashboardSnapshot {
  if (raw.snapshot) return raw.snapshot as DashboardSnapshot;
  const cap = Number(raw.cap || 190);
  const lim = Number(raw.lim || 200);
  const capSec = cap * 3600;
  const limSec = lim * 3600;
  const updatedAt = String(raw.t || new Date().toISOString());

  const accounts = (raw.a || []).map((x: any) => {
    const eff = Number(x.ss || 0) + Number(x.ifs || 0);
    const remCap = Math.max(0, capSec - eff);
    const remLim = Math.max(0, limSec - eff);
    return {
      id: Number(x.id),
      username: String(x.u),
      passwordMasked: '••••••••',
      fullName: x.fn || null,
      studentId: x.sid || null,
      accountGroup: 'Students',
      portalStatus: 'active',
      eligible: Boolean(x.el),
      priority: Number(x.pr || 1),
      settledSeconds: Number(x.ss || 0),
      inFlightSeconds: Number(x.ifs || 0),
      effectiveUsedSeconds: eff,
      effectiveUsedHours: Number((eff / 3600).toFixed(3)),
      remainingToThresholdSeconds: remCap,
      remainingToThresholdHours: Number((remCap / 3600).toFixed(2)),
      remainingToLimitSeconds: remLim,
      remainingToLimitHours: Number((remLim / 3600).toFixed(2)),
      extraSeconds: Number(x.ex || 0),
      estimatedBillTaka: Number(x.tk || 0),
      activeSessionCount: x.act ? 1 : 0,
      openSessions: [],
      historicalHoursPerDay: 20,
      cycleStartLabel: raw.cyc || null,
      status: x.st || 'Available',
      subBadges: x.pin ? ['Pinned'] : [],
      isActiveOnRouter: Boolean(x.act),
      isPinned: Boolean(x.pin),
      lastSyncedAt: updatedAt,
      lastSyncError: null,
      cooldownUntil: null,
    };
  });

  const active = accounts.find((a: any) => a.isActiveOnRouter);
  return {
    serverTime: updatedAt,
    mode: raw.m || 'live',
    automationState: raw.st || 'Active',
    networkHealth: 'online',
    isQuotaParked: false,
    pausedIndefinitely: raw.st === 'Paused',
    pausedUntil: null,
    pauseReason: null,
    pinnedUsername: active?.isPinned ? active.username : null,
    externalHoldUntil: null,
    externalHoldUsername: null,
    currentOperation: null,
    lastPortalSyncAt: updatedAt,
    lastRouterSyncAt: updatedAt,
    nextScheduledCheckAt: null,
    router: {
      reachable: Boolean(raw.r?.ok),
      wanType: 'pppoe',
      pppoeUsername: raw.r?.user || null,
      connectState: raw.r?.cs || 'connected',
      statusCode: raw.r?.code || '0306',
      statusMessage: 'Cached via encrypted Cloud Beacon',
      wanConnectTimeSeconds: Number(raw.r?.up || 0),
      wanIp: raw.r?.ip || null,
      wanMac: null,
      routerName: raw.r?.name || 'CDINA',
      onlineDevices: raw.r?.dev ?? null,
      firmwareVersion: null,
      checkedAt: updatedAt,
    },
    accounts,
    unmanagedActiveUsername: null,
    projection: {
      activeUsername: active?.username || null,
      burnRateHoursPerHour: 1,
      historicalHoursPerDay: 20,
      switchThresholdHours: cap,
      monthlyLimitHours: lim,
      continuousSecondsToThreshold: active ? active.remainingToThresholdSeconds : null,
      continuousThresholdEta: null,
      historicalSecondsToThreshold: active ? active.remainingToThresholdSeconds : null,
      historicalThresholdEta: null,
      continuousSecondsToHardLimit: active ? active.remainingToLimitSeconds : null,
      hardLimitEta: null,
      nextCycleResetAt: updatedAt,
      secondsUntilCycleReset: 2 * 86400,
      safeThroughCycleReset: true,
    },
    alerts: [],
    settings: {
      mode: raw.m || 'live',
      routerUrl: 'http://192.168.0.1',
      hasRouterPassword: true,
      routerPasswordMasked: '••••••••',
      portalUrl: 'http://10.220.20.12',
      monthlyLimitHours: lim,
      safetyBufferHours: lim - cap,
      stopAtHours: cap,
      hardStopAtThreshold: true,
      nearLimitWarningHours: 15,
      checkIntervalSeconds: 300,
      heartbeatIntervalSeconds: 30,
      rotationStrategy: 'most_remaining',
      billingCycleResetDay: Number(raw.rst || 25),
      externalChangeGraceMinutes: 30,
      autoTunnelEnabled: true,
      cloudPagesUrl: '',
      cloudSyncTopic: '',
      remoteAuthEnabled: true,
      remoteAccessKeyMasked: '••••••••',
      ntfyEnabled: false,
      ntfyServer: 'https://ntfy.sh',
      ntfyTopic: '',
      telegramEnabled: true,
      hasTelegramBotToken: true,
      telegramBotUsername: 'wifi515bot',
      telegramChatId: '',
      telegramGroupChats: [],
      telegramPaired: true,
      webhookEnabled: false,
      webhookUrl: '',
    },
    tunnel: {
      status: 'stopped',
      publicUrl: raw.u || null,
      provider: 'cloudflared',
      startedAt: null,
      error: null,
      binaryInstalled: true,
    },
    lanUrls: [],
    simulation: null,
    logs: [],
  };
}

/**
 * Resolves the latest encrypted tunnel URL & cached snapshot published by the dorm daemon
 * so a permanent free GitHub Pages URL works across PC reboots AND shows offline cached stats!
 */
export async function resolveCloudBeacon(): Promise<{
  tunnelUrl: string | null;
  updatedAt: string;
  snapshot: DashboardSnapshot;
} | null> {
  const syncTopic = getEffectiveSyncTopic();
  const accessKey = localStorage.getItem(ACCESS_KEY_STORAGE);
  const storedBase = getApiBase();
  if (!syncTopic || !accessKey || !window.crypto?.subtle) return null;

  try {
    const res = await fetch(
      `https://ntfy.sh/${encodeURIComponent(syncTopic)}/json?poll=1&since=48h`,
      { cache: 'no-store' }
    );
    if (!res.ok) return null;
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/).filter(Boolean);

    const enc = new TextEncoder();
    const keyHash = await window.crypto.subtle.digest(
      'SHA-256',
      enc.encode(`guardian-cloud-v1:${accessKey}`)
    );
    const cryptoKey = await window.crypto.subtle.importKey(
      'raw',
      keyHash,
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    );

    let newestSnapshot: DashboardSnapshot | null = null;
    let newestUpdatedAt = new Date().toISOString();
    const tunnelCandidates: string[] = [];
    let decryptedCount = 0;

    // Walk newest to oldest across recent beacons so a transient `u: null` startup beacon
    // or stale link never hides an active Cloudflare tunnel!
    for (let i = lines.length - 1; i >= 0 && decryptedCount < 25; i--) {
      try {
        const outer = JSON.parse(lines[i]) as { event?: string; message?: string };
        if (outer.event !== 'message' || !outer.message) continue;
        const env = JSON.parse(outer.message) as { alg?: string; iv?: string; ct?: string };
        if (env.alg !== 'A256GCM' || !env.iv || !env.ct) continue;

        const iv = base64ToBytes(env.iv);
        const ct = base64ToBytes(env.ct);
        const decryptedBuf = await window.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv },
          cryptoKey,
          ct
        );
        const rawPayload = JSON.parse(new TextDecoder().decode(decryptedBuf)) as any;
        decryptedCount++;

        if (!newestSnapshot) {
          newestUpdatedAt = rawPayload.t ?? rawPayload.updatedAt ?? new Date().toISOString();
          newestSnapshot = hydrateSlimSnapshot(rawPayload);
        }

        const candUrl: string | null = rawPayload.u ?? rawPayload.tunnelUrl ?? null;
        if (candUrl) {
          const clean = candUrl.replace(/\/+$/, '');
          if (clean && !tunnelCandidates.includes(clean) && tunnelCandidates.length < 6) {
            tunnelCandidates.push(clean);
          }
        }
      } catch {
        // Skip unrelated or older undecryptable messages
      }
    }

    if (storedBase && !tunnelCandidates.includes(storedBase)) {
      tunnelCandidates.push(storedBase);
    }
    if (!tunnelCandidates.includes('http://localhost:3456')) {
      tunnelCandidates.push('http://localhost:3456');
    }

    let workingBase = '';
    for (const clean of tunnelCandidates) {
      try {
        const probe = await fetch(`${clean}/api/auth/status`, {
          signal: AbortSignal.timeout(3500),
        });
        if (probe.ok) {
          workingBase = clean;
          break;
        }
      } catch {}
    }

    setApiBase(workingBase);
    if (!newestSnapshot) return null;
    return {
      tunnelUrl: workingBase || null,
      updatedAt: newestUpdatedAt,
      snapshot: newestSnapshot,
    };
  } catch {
    return null;
  }
}

/**
 * Connects directly to a pasted *.trycloudflare.com link AND publishes an encrypted v2 beacon
 * to ntfy.sh so every phone/laptop opening the GitHub Pages link immediately connects too.
 */
export async function connectAndSyncManualTunnel(rawInput: string): Promise<DashboardSnapshot> {
  const norm = normalizeTunnelInput(rawInput);
  if (!norm) {
    throw new Error('Paste a valid https://*.trycloudflare.com link.');
  }

  if (norm.extractedKey) {
    localStorage.setItem(ACCESS_KEY_STORAGE, norm.extractedKey);
  }
  const accessKey = localStorage.getItem(ACCESS_KEY_STORAGE) || '';
  if (!accessKey) {
    throw new Error('Missing Access Key. Include ?key=... or open your paired GitHub link first.');
  }

  const probe = await fetch(`${norm.origin}/api/auth/status`, {
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!probe || !probe.ok) {
    throw new Error('Could not reach that Cloudflare tunnel link. Check if the link is active.');
  }

  setApiBase(norm.origin);
  await api.loginWithKey(accessKey);
  const snapshot = await api.getState();

  // Also ask the host daemon to refresh its own remote info / beacon state in the background
  void api.getRemoteInfo().catch(() => {});

  // Publish encrypted beacon directly using a CORS-simple POST (no custom headers = zero preflight)
  // so all other devices opening GitHub Pages auto-discover this tunnel immediately.
  const syncTopic =
    snapshot.settings.cloudSyncTopic || getEffectiveSyncTopic() || DEFAULT_PUBLIC_SYNC_TOPIC;
  if (syncTopic) {
    localStorage.setItem(SYNC_TOPIC_STORAGE, syncTopic);
  }
  if (syncTopic && window.crypto?.subtle) {
    try {
      const slim = {
        v: 2 as const,
        u: norm.origin,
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

      const enc = new TextEncoder();
      const keyHash = await window.crypto.subtle.digest(
        'SHA-256',
        enc.encode(`guardian-cloud-v1:${accessKey}`)
      );
      const cryptoKey = await window.crypto.subtle.importKey(
        'raw',
        keyHash,
        { name: 'AES-GCM' },
        false,
        ['encrypt']
      );
      const ivBuf = new ArrayBuffer(12);
      const iv = new Uint8Array(ivBuf);
      window.crypto.getRandomValues(iv);
      const ctBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        cryptoKey,
        enc.encode(JSON.stringify(slim))
      );
      const envelope = JSON.stringify({
        alg: 'A256GCM',
        iv: bytesToBase64(iv),
        ct: bytesToBase64(new Uint8Array(ctBuf)),
        ts: slim.t,
      });

      await fetch(`https://ntfy.sh/${encodeURIComponent(syncTopic)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
        },
        body: envelope,
      });
    } catch {}
  }

  return snapshot;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const base = getApiBase();
  if (isStaticCloudHost() && !base) {
    throw new Error('Dorm tunnel endpoint not discovered yet. Scan the QR code from your dorm dashboard to pair.');
  }

  const token = getStoredToken() || localStorage.getItem(ACCESS_KEY_STORAGE) || '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${base}${path}`, {
    ...init,
    headers,
    credentials: base ? 'omit' : 'same-origin',
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`) as Error & {
      status?: number;
      requiresAuth?: boolean;
    };
    err.status = res.status;
    err.requiresAuth = Boolean(data.requiresAuth);
    throw err;
  }
  return data as T;
}

export interface RemoteInfoResponse {
  accessKey: string;
  pairUrl: string;
  directTunnelUrl: string;
  cloudPagesUrl: string;
  cloudSyncTopic: string;
  isPublicReady: boolean;
  qrSvg: string;
  tunnel: TunnelState;
  lanUrls: string[];
  telegram: {
    botUsername: string | null;
    paired: boolean;
    chatId: string;
    groupChats: TelegramGroupChat[];
    deepLink: string | null;
    groupDeepLink: string | null;
    qrSvg: string | null;
  };
}

export const api = {
  checkAuthStatus: () =>
    apiFetch<{ authenticated: boolean; isLocalhost: boolean; remoteAuthEnabled: boolean }>(
      '/api/auth/status'
    ),

  loginWithKey: async (accessKey: string) => {
    localStorage.setItem(ACCESS_KEY_STORAGE, accessKey);
    const res = await apiFetch<{ ok: boolean; sessionToken: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ accessKey }),
    });
    if (res.sessionToken) setStoredToken(res.sessionToken);
    return res;
  },

  logout: async () => {
    setStoredToken('');
    localStorage.removeItem(ACCESS_KEY_STORAGE);
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
  },

  getState: () => apiFetch<DashboardSnapshot>('/api/state'),

  syncNow: () => apiFetch<DashboardSnapshot>('/api/actions/sync', { method: 'POST' }),

  switchAccount: (accountId: number, pin = false) =>
    apiFetch<DashboardSnapshot>('/api/actions/switch', {
      method: 'POST',
      body: JSON.stringify({ accountId, pin }),
    }),

  pause: (minutes: number | null, reason?: string) =>
    apiFetch<DashboardSnapshot>('/api/actions/pause', {
      method: 'POST',
      body: JSON.stringify({ minutes, reason }),
    }),

  resume: () => apiFetch<DashboardSnapshot>('/api/actions/resume', { method: 'POST' }),

  pinAccount: (username: string | null) =>
    apiFetch<DashboardSnapshot>('/api/actions/pin', {
      method: 'POST',
      body: JSON.stringify({ username }),
    }),

  clearExternalHold: () =>
    apiFetch<DashboardSnapshot>('/api/actions/clear-hold', { method: 'POST' }),

  setMode: (mode: 'live' | 'simulation') =>
    apiFetch<DashboardSnapshot>('/api/actions/mode', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  runSimulation: (payload: Record<string, unknown>) =>
    apiFetch<DashboardSnapshot>('/api/simulation/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createAccount: (payload: {
    username: string;
    password: string;
    eligible: boolean;
    priority?: number;
  }) =>
    apiFetch<DashboardSnapshot>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAccount: (
    id: number,
    payload: {
      username?: string;
      password?: string;
      eligible?: boolean;
      priority?: number;
    }
  ) =>
    apiFetch<DashboardSnapshot>(`/api/accounts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteAccount: (id: number) =>
    apiFetch<DashboardSnapshot>(`/api/accounts/${id}`, {
      method: 'DELETE',
    }),

  updateSettings: (payload: Record<string, unknown>) =>
    apiFetch<DashboardSnapshot>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  clearLogs: () => apiFetch<DashboardSnapshot>('/api/logs/clear', { method: 'POST' }),

  getRemoteInfo: () => apiFetch<RemoteInfoResponse>('/api/remote/info'),

  setupTelegramBot: (botToken: string) =>
    apiFetch<{
      botUsername: string;
      deepLink: string;
      groupDeepLink: string;
      paired: boolean;
      qrSvg: string;
    }>('/api/telegram/setup', {
      method: 'POST',
      body: JSON.stringify({ botToken }),
    }),

  removeTelegramGroup: (groupId: string) =>
    apiFetch<DashboardSnapshot>('/api/telegram/remove-group', {
      method: 'POST',
      body: JSON.stringify({ groupId }),
    }),

  rotateAccessKey: () =>
    apiFetch<{ accessKey: string }>('/api/remote/rotate-key', { method: 'POST' }),

  startTunnel: () => apiFetch<TunnelState>('/api/remote/tunnel/start', { method: 'POST' }),

  stopTunnel: () => apiFetch<TunnelState>('/api/remote/tunnel/stop', { method: 'POST' }),

  testNotifications: () =>
    apiFetch<{ delivered: string[]; errors: string[] }>('/api/notifications/test', {
      method: 'POST',
    }),
};
