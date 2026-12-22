import { PARKED_PPPOE_USERNAME, RouterConnectState, RouterSnapshot } from '../../shared/types.js';
import { computeTendaLoginHash } from '../crypto.js';
import {
  AdapterUnreachableError,
  RouterAdapter,
  RouterAuthError,
  SwitchVerificationResult,
} from './interfaces.js';

const TENDA_STATUS_MESSAGES: Record<string, { state: RouterConnectState; msg: string }> = {
  '0101': { state: 'cable_unplugged', msg: 'WAN Ethernet cable disconnected.' },
  '0201': { state: 'cable_unplugged', msg: 'WAN Ethernet cable disconnected.' },
  '0301': { state: 'cable_unplugged', msg: 'WAN Ethernet cable disconnected.' },
  '0102': { state: 'disconnected', msg: 'Disconnected.' },
  '0202': { state: 'disconnected', msg: 'Disconnected.' },
  '0302': { state: 'disconnected', msg: 'PPPoE disconnected.' },
  '0103': { state: 'connecting', msg: 'Connecting and detecting Internet...' },
  '0203': { state: 'connecting', msg: 'Connecting and detecting Internet...' },
  '0303': { state: 'connecting', msg: 'Verifying PPPoE username and password...' },
  '1303': { state: 'connecting', msg: 'Verifying PPPoE username and password...' },
  '0104': { state: 'connected', msg: 'Connected (accessing Internet)...' },
  '0204': { state: 'connected', msg: 'Connected (accessing Internet)...' },
  '0304': { state: 'connected', msg: 'PPPoE dial-up succeeded (accessing Internet)...' },
  '0305': { state: 'connected', msg: 'PPPoE dial-up succeeded (upstream limited).' },
  '0106': { state: 'connected', msg: 'Connected to Internet.' },
  '0206': { state: 'connected', msg: 'Connected to Internet.' },
  '0306': { state: 'connected', msg: 'Connected. PPPoE dial-up active.' },
  '1106': { state: 'connected', msg: 'Connected via WISP.' },
  '1206': { state: 'connected', msg: 'Connected via WISP.' },
  '1306': { state: 'connected', msg: 'Connected via WISP PPPoE.' },
  '0307': { state: 'auth_failed', msg: 'PPPoE authentication failed (invalid username/password or account blocked).' },
  '1307': { state: 'auth_failed', msg: 'PPPoE authentication failed.' },
  '0208': { state: 'disconnected', msg: 'No response from remote PPPoE concentrator.' },
  '0308': { state: 'disconnected', msg: 'No response from remote PPPoE concentrator.' },
};

export function parseTendaWanStatus(rawCode: string): {
  code: string;
  state: RouterConnectState;
  message: string;
} {
  if (!rawCode) {
    return { code: '', state: 'unknown', message: 'Unknown router state' };
  }
  const code = rawCode.length >= 7 ? rawCode.slice(3, 7) : rawCode;
  const known = TENDA_STATUS_MESSAGES[code];
  if (known) {
    return { code, state: known.state, message: known.msg };
  }
  const highDigit = rawCode.length >= 2 ? rawCode.slice(1, 2) : '';
  if (highDigit === '3') {
    return { code, state: 'connected', message: `Connected (${code})` };
  }
  return { code, state: 'unknown', message: `Router status code ${rawCode}` };
}

interface InternalWanState {
  snapshot: RouterSnapshot;
  wifiRelayType: string;
  wanServerName: string;
  wanServiceName: string;
}

export class TendaRouterAdapter implements RouterAdapter {
  private getBaseUrl: () => string;
  private getAdminPassword: () => string;
  private readonly requestTimeoutMs: number;

  constructor(opts: {
    getBaseUrl: () => string;
    getAdminPassword: () => string;
    requestTimeoutMs?: number;
  }) {
    this.getBaseUrl = opts.getBaseUrl;
    this.getAdminPassword = opts.getAdminPassword;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 5500;
  }

  private cleanBaseUrl(): string {
    return this.getBaseUrl().replace(/\/+$/, '');
  }

  private async routerFetch(
    pathAndQuery: string,
    init: RequestInit = {},
    externalSignal?: AbortSignal
  ): Promise<Response> {
    const base = this.cleanBaseUrl();
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([timeoutSignal, externalSignal])
      : timeoutSignal;

    try {
      return await fetch(`${base}${pathAndQuery}`, {
        ...init,
        signal,
      });
    } catch (err: unknown) {
      if (externalSignal?.aborted) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new AdapterUnreachableError(
        'router',
        `Router at ${base} is unreachable (${msg})`,
        err
      );
    }
  }

  private async login(signal?: AbortSignal): Promise<string> {
    const stokRes = await this.routerFetch('/goform/getstok', { redirect: 'manual' }, signal);
    const stokText = await stokRes.text();
    let randomToken = '';
    try {
      const parsed = JSON.parse(stokText) as { random?: string };
      randomToken = parsed.random || '';
    } catch {
      throw new AdapterUnreachableError(
        'router',
        'Unexpected response from router /goform/getstok'
      );
    }

    const adminPassword = this.getAdminPassword();
    const md5Hash = computeTendaLoginHash(adminPassword, randomToken);

    const authRes = await this.routerFetch(
      '/login/Auth',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ password: md5Hash }).toString(),
        redirect: 'manual',
      },
      signal
    );

    const location = authRes.headers.get('location') || '';
    if (location.includes('login.html?1')) {
      throw new RouterAuthError('Router admin password was rejected by 192.168.0.1.');
    }
    if (location.includes('login.html?2') || location.includes('login.html?3')) {
      throw new RouterAuthError(
        'Router reached its 4 concurrent administrator session limit. Wait ~2 minutes for stale browser sessions to expire.'
      );
    }
    if (/login\.html\?1[0-4]/.test(location)) {
      throw new RouterAuthError(
        'Router login failed or temporarily rate-limited due to incorrect password attempts.'
      );
    }

    const setCookies = authRes.headers.getSetCookie ? authRes.headers.getSetCookie() : [];
    const cookieHeader = setCookies
      .filter(Boolean)
      .map((c) => c.split(';')[0])
      .join('; ');

    if (!cookieHeader && adminPassword !== '') {
      // Check if router has no password configured
      const probe = await this.routerFetch('/index.html', { redirect: 'manual' }, signal);
      if (probe.status >= 300) {
        throw new RouterAuthError('Router did not issue an authenticated session cookie.');
      }
    }

    return cookieHeader;
  }

  private async logout(cookieHeader: string): Promise<void> {
    if (!cookieHeader) return;
    try {
      await fetch(`${this.cleanBaseUrl()}/goform/loginOut`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookieHeader,
        },
        body: 'action=loginout',
        redirect: 'manual',
        signal: AbortSignal.timeout(2500),
      });
    } catch {
      // Ignore logout cleanup errors if router briefly resets connection
    }
  }

  private async readInternalState(
    cookieHeader: string,
    signal?: AbortSignal
  ): Promise<InternalWanState> {
    const r1 = Math.random();
    const r2 = Math.random();
    const [statusRes, wanRes] = await Promise.all([
      this.routerFetch(
        `/goform/getStatus?random=${r1}&modules=${encodeURIComponent(
          'internetStatus,deviceStatistics,systemInfo,wanAdvCfg,wifiRelay,wifiBasicCfg,sysTime'
        )}`,
        { headers: cookieHeader ? { Cookie: cookieHeader } : {} },
        signal
      ),
      this.routerFetch(
        `/goform/getWAN?random=${r2}&modules=${encodeURIComponent(
          'wanBasicCfg,wifiRelay,wanAdvCfg,lanCfg,internetStatus'
        )}`,
        { headers: cookieHeader ? { Cookie: cookieHeader } : {} },
        signal
      ),
    ]);

    const statusText = await statusRes.text();
    const wanText = await wanRes.text();

    if (statusText.includes('<!DOCTYPE') || wanText.includes('<!DOCTYPE')) {
      throw new RouterAuthError('Router session expired mid-read.');
    }

    const statusData = JSON.parse(statusText) as Record<string, Record<string, unknown>>;
    const wanData = JSON.parse(wanText) as Record<string, Record<string, unknown>>;

    const wanBasic = wanData.wanBasicCfg || {};
    const sysInfo = statusData.systemInfo || {};
    const devStats = statusData.deviceStastics || statusData.deviceStatistics || {};
    const inetStatus = statusData.internetStatus || wanData.internetStatus || {};
    const wifiRelay = wanData.wifiRelay || statusData.wifiRelay || {};

    const rawConnectCode = String(inetStatus.wanConnectStatus || '');
    const parsedStatus = parseTendaWanStatus(rawConnectCode);

    const wanType = String(wanBasic.wanType || sysInfo.wanType || 'unknown');
    const pppoeUsername =
      wanBasic.wanPPPoEUser !== undefined && String(wanBasic.wanPPPoEUser).trim() !== ''
        ? String(wanBasic.wanPPPoEUser).trim()
        : null;

    return {
      snapshot: {
        reachable: true,
        wanType,
        pppoeUsername,
        connectState: parsedStatus.state,
        statusCode: parsedStatus.code || rawConnectCode,
        statusMessage: parsedStatus.message,
        wanConnectTimeSeconds: Number(sysInfo.wanConnectTime || 0),
        wanIp: sysInfo.statusWanIP ? String(sysInfo.statusWanIP) : null,
        wanMac: sysInfo.statusWanMAC ? String(sysInfo.statusWanMAC) : null,
        routerName: devStats.routerName ? String(devStats.routerName) : null,
        onlineDevices:
          devStats.statusOnlineNumber !== undefined
            ? Number(devStats.statusOnlineNumber)
            : null,
        firmwareVersion: sysInfo.softVersion ? String(sysInfo.softVersion) : null,
        checkedAt: new Date().toISOString(),
      },
      wifiRelayType: String(wifiRelay.wifiRelayType || 'disabled'),
      wanServerName: String(wanBasic.wanServerName || ''),
      wanServiceName: String(wanBasic.wanServiceName || ''),
    };
  }

  async getStatus(signal?: AbortSignal): Promise<RouterSnapshot> {
    const cookie = await this.login(signal);
    try {
      const state = await this.readInternalState(cookie, signal);
      return state.snapshot;
    } finally {
      await this.logout(cookie);
    }
  }

  async switchPppoeAccount(
    username: string,
    password: string,
    options?: { verificationTimeoutMs?: number }
  ): Promise<SwitchVerificationResult> {
    const verificationTimeoutMs = options?.verificationTimeoutMs ?? 28000;
    const cookie = await this.login();
    let wifiRelayType = 'disabled';
    let wanServerName = '';
    let wanServiceName = '';

    try {
      const current = await this.readInternalState(cookie);
      wifiRelayType = current.wifiRelayType || 'disabled';
      wanServerName = current.wanServerName || '';
      wanServiceName = current.wanServiceName || '';

      // Exact Tenda PageLogic payload order for network.js -> goform/setWAN
      const payloadEntries: Array<[string, string]> = [
        ['module1', 'wifiRelay'],
        ['wifiRelayType', wifiRelayType],
        ['module2', 'wanBasicCfg'],
        ['wanType', 'pppoe'],
        ['wanPPPoEUser', username],
        ['wanPPPoEPwd', password],
        ['wanServerName', wanServerName],
        ['wanServiceName', wanServiceName],
      ];
      const bodyStr = payloadEntries
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('&');

      const setRes = await this.routerFetch('/goform/setWAN', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Cookie: cookie,
        },
        body: bodyStr,
      });

      const setTxt = await setRes.text();
      if (setTxt.includes('<!DOCTYPE')) {
        throw new RouterAuthError('Router session expired during goform/setWAN.');
      }

      let errCode = '0';
      if (setTxt.trim()) {
        try {
          const parsed = JSON.parse(setTxt) as { errCode?: string | number };
          errCode = String(parsed.errCode ?? '0');
        } catch {
          // Some firmware revisions return empty string on success
        }
      }

      if (errCode !== '0') {
        return {
          success: false,
          snapshot: current.snapshot,
          failureReason: `Router rejected WAN update with errCode=${errCode}`,
        };
      }
    } finally {
      await this.logout(cookie);
    }

    // Poll router until PPPoE dial-up comes online or definitively fails
    const deadline = Date.now() + verificationTimeoutMs;
    let lastSnap: RouterSnapshot | null = null;
    let sawConnectingOrApplied = false;

    await sleep(2200);

    while (Date.now() < deadline) {
      try {
        const snap = await this.getStatus();
        lastSnap = snap;
        const userMatched =
          snap.pppoeUsername?.toLowerCase() === username.trim().toLowerCase();

        if (userMatched) {
          sawConnectingOrApplied = true;
          if (snap.connectState === 'connected') {
            return { success: true, snapshot: snap };
          }
          if (snap.connectState === 'auth_failed') {
            return {
              success: false,
              snapshot: snap,
              failureReason: `PPPoE authentication rejected for "${username}" (${snap.statusMessage})`,
            };
          }
          if (snap.connectState === 'cable_unplugged') {
            return {
              success: false,
              snapshot: snap,
              failureReason: 'Router WAN Ethernet cable is disconnected.',
            };
          }
        }
      } catch {
        // Ignore brief LAN hiccup while router restarts PPPoE interface
      }
      await sleep(2300);
    }

    return {
      success: false,
      snapshot:
        lastSnap || {
          reachable: false,
          wanType: 'pppoe',
          pppoeUsername: username,
          connectState: 'unknown',
          statusCode: '',
          statusMessage: 'Timed out waiting for PPPoE verification',
          wanConnectTimeSeconds: 0,
          wanIp: null,
          wanMac: null,
          routerName: null,
          onlineDevices: null,
          firmwareVersion: null,
          checkedAt: new Date().toISOString(),
        },
      failureReason: sawConnectingOrApplied
        ? `Credentials applied for "${username}", but PPPoE did not reach Connected state within ${Math.round(
            verificationTimeoutMs / 1000
          )}s (${lastSnap?.statusMessage || 'timeout'}).`
        : `Timed out verifying router credentials update for "${username}".`,
    };
  }

  /**
   * Stops active PPPoE billing when ALL eligible accounts have reached the 190h stop cap,
   * parking the router WAN username so zero accounts exceed 190h while keeping dorm LAN Wi-Fi live.
   */
  async parkPppoeConnection(parkUsername = PARKED_PPPOE_USERNAME): Promise<RouterSnapshot> {
    const cookie = await this.login();
    try {
      const current = await this.readInternalState(cookie);
      const payloadEntries: Array<[string, string]> = [
        ['module1', 'wifiRelay'],
        ['wifiRelayType', current.wifiRelayType || 'disabled'],
        ['module2', 'wanBasicCfg'],
        ['wanType', 'pppoe'],
        ['wanPPPoEUser', parkUsername],
        ['wanPPPoEPwd', 'quota_stopped_190h'],
        ['wanServerName', current.wanServerName || ''],
        ['wanServiceName', current.wanServiceName || ''],
      ];
      const bodyStr = payloadEntries
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('&');

      await this.routerFetch('/goform/setWAN', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Cookie: cookie,
        },
        body: bodyStr,
      });
    } finally {
      await this.logout(cookie);
    }

    await sleep(1200);
    return this.getStatus();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
