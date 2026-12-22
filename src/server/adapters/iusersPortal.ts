import { PortalSession } from '../../shared/types.js';
import {
  AdapterUnreachableError,
  PortalCredentialsError,
  PortalUsageResult,
  UsagePortalAdapter,
} from './interfaces.js';

/**
 * Parses IUSERS duration strings like:
 * - "36 hrs 30 mins 14 secs"
 * - "1 hr 19 mins 52 secs"
 * - "222 hrs 18 mins 28 secs"
 * - "3 hrs 50 mins"
 * - "0 secs"
 */
export function parseIusersDurationToSeconds(raw: string): number {
  if (!raw) return 0;
  const text = raw.toLowerCase().trim();
  let total = 0;

  const hrMatch = text.match(/(\d+(?:\.\d+)?)\s*hrs?\b/);
  if (hrMatch) total += Math.round( parseFloat(hrMatch[1]) * 3600 );

  const minMatch = text.match(/(\d+(?:\.\d+)?)\s*mins?\b/);
  if (minMatch) total += Math.round( parseFloat(minMatch[1]) * 60 );

  const secMatch = text.match(/(\d+(?:\.\d+)?)\s*secs?\b/);
  if (secMatch) total += Math.round( parseFloat(secMatch[1]) );

  return total;
}

export function parseIusersTaka(raw: string): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/,/g, '');
  const match = cleaned.match(/(-?\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : 0;
}

/**
 * Parses IUT local Dhaka timestamp "YYYY-MM-DD HH:mm:ss" explicitly in UTC+06:00
 */
export function parseDhakaTimestamp(raw: string): Date | null {
  const clean = raw.trim();
  if (!clean) return null;
  const match = clean.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})$/);
  if (!match) return null;
  const d = new Date(`${match[1]}T${match[2]}+06:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseIusersDashboardHtml(html: string): {
  fullName: string | null;
  studentId: string | null;
  accountGroup: string | null;
  freeLimitHours: number | null;
  settledSeconds: number;
  extraSeconds: number;
  estimatedBillTaka: number;
  portalStatus: string | null;
  cycleStartLabel: string | null;
} {
  const kv = new Map<string, string>();
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
      stripHtml(m[1])
    );
    if (cells.length >= 2) {
      const key = cells[0].replace(/:$/, '').trim().toLowerCase();
      kv.set(key, cells[1]);
    }
  }

  const cycleMatch = html.match(/Current\s+Cycle\s+Started\s+from\s+([^<]+)/i);
  const cycleStartLabel = cycleMatch ? stripHtml(cycleMatch[1]) : null;

  const freeLimitRaw = kv.get('free limit') || '';
  const freeLimitMatch = freeLimitRaw.match(/(\d+(?:\.\d+)?)/);

  return {
    fullName: kv.get('full name') || null,
    studentId: kv.get('student id') || null,
    accountGroup: kv.get('group') || null,
    freeLimitHours: freeLimitMatch ? parseFloat(freeLimitMatch[1]) : null,
    settledSeconds: parseIusersDurationToSeconds(kv.get('total use') || ''),
    extraSeconds: parseIusersDurationToSeconds(kv.get('extra use') || ''),
    estimatedBillTaka: parseIusersTaka(kv.get('estimated bill') || ''),
    portalStatus: kv.get('status') ? kv.get('status')!.toLowerCase() : null,
    cycleStartLabel,
  };
}

export function parseIusersTotalUsageHtml(
  html: string,
  now: Date = new Date()
): {
  openSessions: PortalSession[];
  inFlightPortalSeconds: number;
  historicalHoursPerDay: number | null;
} {
  const tbodyMatch = html.match(/<table[^>]*id="dyntable"[\s\S]*?<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  if (!tbodyMatch) {
    return { openSessions: [], inFlightPortalSeconds: 0, historicalHoursPerDay: null };
  }

  const openSessions: PortalSession[] = [];
  let inFlightPortalSeconds = 0;

  const nowMs = now.getTime();
  const windowHours = 72;
  const windowStartMs = nowMs - windowHours * 3600 * 1000;
  let earliestSessionMs: number | null = null;
  let recentWindowSeconds = 0;

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(tbodyMatch[1])) !== null) {
    const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
      stripHtml(m[1])
    );
    if (cells.length < 6) continue;

    const [startRaw, stopRaw, durationRaw, mbRaw, location, macAddress] = cells;
    const startDate = parseDhakaTimestamp(startRaw);
    const stopDate = stopRaw ? parseDhakaTimestamp(stopRaw) : null;
    const isOpen = !stopRaw;

    if (startDate) {
      const sMs = startDate.getTime();
      if (earliestSessionMs === null || sMs < earliestSessionMs) {
        earliestSessionMs = sMs;
      }
    }

    let durationSeconds = parseIusersDurationToSeconds(durationRaw);
    if (isOpen && startDate) {
      const liveSecs = Math.max(0, Math.floor((nowMs - startDate.getTime()) / 1000));
      // Sanity cap: single open session cannot exceed 48h on IUT concentrator (rotates at 3h50m)
      if (liveSecs <= 48 * 3600) {
        durationSeconds = liveSecs;
        inFlightPortalSeconds += liveSecs;
      }
    }

    if (isOpen) {
      openSessions.push({
        startTime: startRaw,
        stopTime: null,
        durationSeconds,
        usedMb: parseFloat(mbRaw) || 0,
        location,
        macAddress: macAddress.toUpperCase(),
        isOpen: true,
      });
    }

    // Clip session overlap into [windowStartMs, nowMs] for empirical 72h burn rate
    if (startDate) {
      const segStart = Math.max(windowStartMs, startDate.getTime());
      const segEnd = stopDate ? Math.min(nowMs, stopDate.getTime()) : nowMs;
      if (segEnd > segStart) {
        recentWindowSeconds += Math.floor((segEnd - segStart) / 1000);
      }
    }
  }

  let historicalHoursPerDay: number | null = null;
  if (earliestSessionMs !== null) {
    const effectiveSpanMs = Math.min(
      windowHours * 3600 * 1000,
      Math.max(3600 * 1000, nowMs - earliestSessionMs)
    );
    const spanDays = effectiveSpanMs / (24 * 3600 * 1000);
    historicalHoursPerDay = Number((recentWindowSeconds / 3600 / spanDays).toFixed(2));
  }

  return {
    openSessions,
    inFlightPortalSeconds,
    historicalHoursPerDay,
  };
}

export class IusersPortalAdapter implements UsagePortalAdapter {
  private getBaseUrl: () => string;
  private readonly requestTimeoutMs: number;

  constructor(opts: { getBaseUrl: () => string; requestTimeoutMs?: number }) {
    this.getBaseUrl = opts.getBaseUrl;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 8500;
  }

  private cleanBaseUrl(): string {
    return this.getBaseUrl().replace(/\/+$/, '');
  }

  private async portalFetch(
    pathOrUrl: string,
    init: RequestInit = {},
    externalSignal?: AbortSignal
  ): Promise<Response> {
    const base = this.cleanBaseUrl();
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${base}${pathOrUrl}`;
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([timeoutSignal, externalSignal])
      : timeoutSignal;

    try {
      return await fetch(url, { ...init, signal });
    } catch (err: unknown) {
      if (externalSignal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new AdapterUnreachableError(
        'portal',
        `IUSERS portal at ${base} is unreachable (${msg})`,
        err
      );
    }
  }

  async checkReachable(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.portalFetch('/login', { redirect: 'manual' }, signal);
      return res.status >= 200 && res.status < 400;
    } catch {
      return false;
    }
  }

  async fetchAccountUsage(
    username: string,
    password: string,
    now: Date = new Date(),
    signal?: AbortSignal
  ): Promise<PortalUsageResult> {
    const cookieJar = new Map<string, string>();
    const absorbCookies = (res: Response) => {
      const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const raw of list) {
        if (!raw) continue;
        const kv = raw.split(';')[0];
        const eq = kv.indexOf('=');
        if (eq > 0) {
          cookieJar.set(kv.slice(0, eq), kv.slice(eq + 1));
        }
      }
    };
    const cookieHeader = () =>
      Array.from(cookieJar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');

    const loginPageRes = await this.portalFetch('/login', { redirect: 'manual' }, signal);
    absorbCookies(loginPageRes);
    const loginHtml = await loginPageRes.text();
    const tokenMatch = loginHtml.match(/name="_token"\s+value="([^"]+)"/);
    if (!tokenMatch) {
      throw new AdapterUnreachableError(
        'portal',
        'Could not locate CSRF _token on IUSERS login page.'
      );
    }

    const postRes = await this.portalFetch(
      '/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookieHeader(),
          Referer: `${this.cleanBaseUrl()}/login`,
        },
        body: new URLSearchParams({
          _token: tokenMatch[1],
          username,
          password,
        }).toString(),
        redirect: 'manual',
      },
      signal
    );
    absorbCookies(postRes);

    const redirectLoc = postRes.headers.get('location') || '';
    if (redirectLoc.endsWith('/login') || postRes.status === 419 || postRes.status >= 400) {
      throw new PortalCredentialsError(
        `IUSERS portal rejected login credentials for "${username}".`
      );
    }

    try {
      const [dashRes, totalRes] = await Promise.all([
        this.portalFetch(
          '/dashboard',
          { headers: { Cookie: cookieHeader() }, redirect: 'manual' },
          signal
        ),
        this.portalFetch(
          '/total-usage',
          { headers: { Cookie: cookieHeader() }, redirect: 'manual' },
          signal
        ).catch(() => null),
      ]);

      if (dashRes.status >= 300) {
        throw new PortalCredentialsError(
          `IUSERS session was not authenticated for "${username}".`
        );
      }

      const dashHtml = await dashRes.text();
      const dashParsed = parseIusersDashboardHtml(dashHtml);

      let totalParsed: {
        openSessions: PortalSession[];
        inFlightPortalSeconds: number;
        historicalHoursPerDay: number | null;
      } = {
        openSessions: [],
        inFlightPortalSeconds: 0,
        historicalHoursPerDay: null,
      };

      if (totalRes && totalRes.status === 200) {
        const totalHtml = await totalRes.text();
        totalParsed = parseIusersTotalUsageHtml(totalHtml, now);
      }

      return {
        username,
        fullName: dashParsed.fullName,
        studentId: dashParsed.studentId,
        accountGroup: dashParsed.accountGroup,
        freeLimitHours: dashParsed.freeLimitHours,
        settledSeconds: dashParsed.settledSeconds,
        inFlightPortalSeconds: totalParsed.inFlightPortalSeconds,
        extraSeconds: dashParsed.extraSeconds,
        estimatedBillTaka: dashParsed.estimatedBillTaka,
        portalStatus: dashParsed.portalStatus,
        cycleStartLabel: dashParsed.cycleStartLabel,
        openSessions: totalParsed.openSessions,
        historicalHoursPerDay: totalParsed.historicalHoursPerDay,
        fetchedAt: now.toISOString(),
      };
    } finally {
      if (cookieJar.size > 0) {
        await fetch(`${this.cleanBaseUrl()}/logout`, {
          headers: { Cookie: cookieHeader() },
          redirect: 'manual',
          signal: AbortSignal.timeout(2500),
        }).catch(() => {});
      }
    }
  }
}
