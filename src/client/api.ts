import { DashboardSnapshot, TelegramGroupChat, TunnelState } from '../shared/types';

const TOKEN_STORAGE_KEY = 'guardian_session_token';
const ACCESS_KEY_STORAGE = 'guardian_raw_access_key';
const SYNC_TOPIC_STORAGE = 'guardian_cloud_sync_topic';
const API_BASE_STORAGE = 'guardian_dynamic_api_base';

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

  const qParams = new URLSearchParams(window.location.search);
  if (qParams.get('key')) foundKey = qParams.get('key');
  if (qParams.get('sync')) foundSync = qParams.get('sync');

  if (window.location.hash.length > 1) {
    const hParams = new URLSearchParams(window.location.hash.slice(1));
    if (hParams.get('key')) foundKey = hParams.get('key');
    if (hParams.get('sync')) foundSync = hParams.get('sync');
  }

  if (foundKey) localStorage.setItem(ACCESS_KEY_STORAGE, foundKey);
  if (foundSync) localStorage.setItem(SYNC_TOPIC_STORAGE, foundSync);

  if (qParams.has('key') || qParams.has('sync') || window.location.hash.includes('key=')) {
    qParams.delete('key');
    qParams.delete('sync');
    const cleanQ = qParams.toString();
    window.history.replaceState(
      {},
      '',
      `${window.location.pathname}${cleanQ ? `?${cleanQ}` : ''}`
    );
  }

  return {
    accessKey: foundKey || localStorage.getItem(ACCESS_KEY_STORAGE),
    syncTopic: foundSync || localStorage.getItem(SYNC_TOPIC_STORAGE),
  };
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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
  const syncTopic = localStorage.getItem(SYNC_TOPIC_STORAGE);
  const accessKey = localStorage.getItem(ACCESS_KEY_STORAGE);
  if (!syncTopic || !accessKey || !window.crypto?.subtle) return null;

  try {
    const res = await fetch(
      `https://ntfy.sh/${encodeURIComponent(syncTopic)}/json?poll=1&since=48h`,
      { cache: 'no-store' }
    );
    if (!res.ok) return null;
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) return null;

    // Walk newest to oldest to find the latest valid encrypted beacon envelope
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

    for (let i = lines.length - 1; i >= 0; i--) {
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
        const payload = JSON.parse(new TextDecoder().decode(decryptedBuf)) as {
          tunnelUrl: string | null;
          updatedAt: string;
          snapshot: DashboardSnapshot;
        };

        // Probe reachable live API endpoint (Cloudflare HTTPS tunnel first, then localhost fallback)
        const candidates = [payload.tunnelUrl, 'http://localhost:3456'].filter(
          (u): u is string => Boolean(u)
        );
        let workingBase = '';
        for (const cand of candidates) {
          try {
            const clean = cand.replace(/\/+$/, '');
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
        return payload;
      } catch {
        // Try older message if any
      }
    }
    return null;
  } catch {
    return null;
  }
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
