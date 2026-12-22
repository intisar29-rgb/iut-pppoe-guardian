import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { generateAccessKey } from '../crypto.js';
import { GuardianEngine } from '../engine/guardian.js';
import { OperatingMode, RotationStrategy } from '../../shared/types.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

interface RateBucket {
  failures: number;
  resetAt: number;
}

export function createGuardianHttpServer(opts: {
  engine: GuardianEngine;
  staticDir?: string;
}): http.Server {
  const { engine, staticDir } = opts;
  const sseClients = new Set<http.ServerResponse>();
  const authFailures = new Map<string, RateBucket>();

  const onState = (snapshot: unknown) => {
    const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const client of Array.from(sseClients)) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  engine.on('state', onState);

  function isTrueLocalhostRequest(req: http.IncomingMessage): boolean {
    const remote = req.socket.remoteAddress || '';
    const isLoopback =
      remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) return false;

    const forwardedHeaders = [
      'cf-connecting-ip',
      'cf-ray',
      'x-forwarded-for',
      'x-forwarded-host',
      'x-real-ip',
    ];
    for (const h of forwardedHeaders) {
      if (req.headers[h]) return false;
    }

    const host = (req.headers.host || '').split(':')[0].toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  }

  function getClientIp(req: http.IncomingMessage): string {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
    return req.socket.remoteAddress || 'unknown';
  }

  function parseCookies(req: http.IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return out;
  }

  function extractProvidedAuthToken(req: http.IncomingMessage, url: URL): string {
    const authHeader = req.headers.authorization || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const headerKey = req.headers['x-guardian-key'];
    if (typeof headerKey === 'string' && headerKey) return headerKey.trim();

    const cookies = parseCookies(req);
    if (cookies.guardian_session) return cookies.guardian_session;

    const qToken = url.searchParams.get('token') || url.searchParams.get('key');
    if (qToken) return qToken.trim();
    return '';
  }

  function isRequestAuthenticated(req: http.IncomingMessage, url: URL): boolean {
    const settings = engine.db.getSettings();
    if (!settings.remoteAuthEnabled) return true;
    if (isTrueLocalhostRequest(req)) return true;

    const actualKey = settings.remoteAccessKeyEnc
      ? engine.db.vault.decrypt(settings.remoteAccessKeyEnc)
      : '';
    const provided = extractProvidedAuthToken(req, url);
    return engine.db.vault.verifyAccessKeyOrSession(provided, actualKey);
  }

  async function readJsonBody<T = Record<string, any>>(req: http.IncomingMessage): Promise<T> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > 512 * 1024) {
        throw new Error('Request payload too large');
      }
      chunks.push(b);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? (JSON.parse(raw) as T) : ({} as T);
  }

  const CORS_HEADERS: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Guardian-Key',
  };

  function sendJson(
    res: http.ServerResponse,
    status: number,
    data: unknown,
    extraHeaders: Record<string, string> = {}
  ): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    });
    res.end(JSON.stringify(data));
  }

  async function renderMinimalQrSvg(targetUrl: string): Promise<string> {
    return QRCode.toString(targetUrl, {
      type: 'svg',
      margin: 1,
      color: { dark: '#f5f5f7', light: '#111113' },
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      if (pathname === '/api/auth/status' && method === 'GET') {
        const settings = engine.db.getSettings();
        const isLocal = isTrueLocalhostRequest(req);
        const authenticated = isRequestAuthenticated(req, url);
        return sendJson(res, 200, {
          authenticated,
          isLocalhost: isLocal,
          remoteAuthEnabled: settings.remoteAuthEnabled,
        });
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const clientIp = getClientIp(req);
        const bucket = authFailures.get(clientIp);
        if (bucket && bucket.resetAt > Date.now() && bucket.failures >= 8) {
          return sendJson(res, 429, {
            error: 'Too many failed access key attempts. Try again in 5 minutes.',
          });
        }

        const body = await readJsonBody<{ accessKey?: string }>(req);
        const settings = engine.db.getSettings();
        const actualKey = settings.remoteAccessKeyEnc
          ? engine.db.vault.decrypt(settings.remoteAccessKeyEnc)
          : '';

        if (!engine.db.vault.verifyAccessKeyOrSession(body.accessKey || '', actualKey)) {
          const cur = authFailures.get(clientIp);
          const now = Date.now();
          if (!cur || cur.resetAt <= now) {
            authFailures.set(clientIp, { failures: 1, resetAt: now + 5 * 60 * 1000 });
          } else {
            cur.failures += 1;
          }
          return sendJson(res, 401, { error: 'Invalid Remote Access Key.' });
        }

        authFailures.delete(clientIp);
        const sessionToken = engine.db.vault.signSessionToken(actualKey);
        return sendJson(
          res,
          200,
          { ok: true, sessionToken },
          {
            'Set-Cookie': `guardian_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          }
        );
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        return sendJson(
          res,
          200,
          { ok: true },
          {
            'Set-Cookie': 'guardian_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
          }
        );
      }

      if (pathname.startsWith('/api/')) {
        if (!isRequestAuthenticated(req, url)) {
          return sendJson(res, 401, {
            error: 'Remote authentication required.',
            requiresAuth: true,
          });
        }

        if (pathname === '/api/events' && method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...CORS_HEADERS,
          });
          res.write(`data: ${JSON.stringify(engine.getDashboardSnapshot())}\n\n`);
          sseClients.add(res);
          const keepAlive = setInterval(() => {
            try {
              res.write(': heartbeat\n\n');
            } catch {
              clearInterval(keepAlive);
              sseClients.delete(res);
            }
          }, 20000);
          req.on('close', () => {
            clearInterval(keepAlive);
            sseClients.delete(res);
          });
          return;
        }

        if (pathname === '/api/state' && method === 'GET') {
          return sendJson(res, 200, engine.getDashboardSnapshot());
        }

        if (pathname === '/api/remote/info' && method === 'GET') {
          const settings = engine.db.getSettings();
          if (settings.autoTunnelEnabled && engine.tunnel.getState().status === 'stopped') {
            void engine.tunnel.start(true);
          }

          const accessKey = settings.remoteAccessKeyEnc
            ? engine.db.vault.decrypt(settings.remoteAccessKeyEnc)
            : '';
          const snap = engine.getDashboardSnapshot();
          const isPublicReady = Boolean(snap.tunnel.publicUrl);
          if (
            !engine.cloudBeacon.hasPublishedCurrentTunnel(snap.tunnel.publicUrl) ||
            (isPublicReady && Date.now() - engine.cloudBeacon.getLastPublishedAtMs() > 30000)
          ) {
            engine.publishCloudBeacon(true);
          }
          const pairUrl = engine.buildRemotePairUrl();
          const directTunnelUrl = engine.buildDirectTunnelPairUrl();
          const qrSvg = await renderMinimalQrSvg(pairUrl);

          const tgInfo = engine.notifier.getTelegramPairingInfo();
          const telegramQrSvg = tgInfo.deepLink
            ? await renderMinimalQrSvg(tgInfo.deepLink)
            : null;

          return sendJson(res, 200, {
            accessKey,
            pairUrl,
            directTunnelUrl,
            cloudPagesUrl: settings.cloudPagesUrl,
            cloudSyncTopic: settings.cloudSyncTopic,
            isPublicReady,
            qrSvg,
            tunnel: snap.tunnel,
            lanUrls: snap.lanUrls,
            telegram: {
              ...tgInfo,
              qrSvg: telegramQrSvg,
            },
          });
        }

        if (pathname === '/api/telegram/remove-group' && method === 'POST') {
          const body = await readJsonBody<{ groupId?: string }>(req);
          if (body.groupId) {
            engine.notifier.removeTelegramGroup(body.groupId);
          }
          return sendJson(res, 200, engine.getDashboardSnapshot());
        }

        if (pathname === '/api/telegram/setup' && method === 'POST') {
          const body = await readJsonBody<{ botToken?: string }>(req);
          if (!body.botToken?.trim()) {
            return sendJson(res, 400, { error: 'Paste your Telegram Bot Token from @BotFather.' });
          }
          const setup = await engine.notifier.setupTelegramBotToken(body.botToken);
          const qrSvg = await renderMinimalQrSvg(setup.deepLink);
          engine.db.addLog({
            category: 'network',
            level: 'info',
            title: `Configured Telegram Bot @${setup.botUsername}`,
            details: setup.paired
              ? 'Commands & push alerts active.'
              : 'Tap Start in Telegram to finish automatic Chat ID pairing.',
            mode: engine.db.getSettings().mode,
          });
          engine.broadcastState();
          return sendJson(res, 200, { ...setup, qrSvg });
        }

        if (pathname === '/api/remote/rotate-key' && method === 'POST') {
          const settings = engine.db.getSettings();
          const newKey = generateAccessKey();
          settings.remoteAccessKeyEnc = engine.db.vault.encrypt(newKey);
          engine.db.saveSettings(settings);
          engine.broadcastState();
          return sendJson(res, 200, { accessKey: newKey });
        }

        if (pathname === '/api/remote/tunnel/start' && method === 'POST') {
          const settings = engine.db.getSettings();
          settings.autoTunnelEnabled = true;
          engine.db.saveSettings(settings);
          const state = await engine.tunnel.start(true);
          engine.broadcastState();
          return sendJson(res, 200, state);
        }

        if (pathname === '/api/remote/tunnel/stop' && method === 'POST') {
          const settings = engine.db.getSettings();
          settings.autoTunnelEnabled = false;
          engine.db.saveSettings(settings);
          const state = engine.tunnel.stop();
          engine.broadcastState();
          return sendJson(res, 200, state);
        }

        if (pathname === '/api/notifications/test' && method === 'POST') {
          const result = await engine.notifier.notify({
            title: 'IUT Guardian Test Alert',
            message: `Alerts active · Cap: ${
              engine.getDashboardSnapshot().settings.stopAtHours
            }h · Active: ${engine.getDashboardSnapshot().router.pppoeUsername || 'None'}`,
            severity: 'info',
            tags: ['bell'],
          });
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/actions/sync' && method === 'POST') {
          const snap = await engine.manualSyncAll();
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/actions/switch' && method === 'POST') {
          const body = await readJsonBody<{
            accountId?: number;
            username?: string;
            pin?: boolean;
          }>(req);
          const target = body.accountId ?? body.username;
          if (target === undefined || target === '') {
            return sendJson(res, 400, { error: 'Specify accountId or username.' });
          }
          const snap = await engine.manualSwitchToAccount(target, Boolean(body.pin));
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/actions/pause' && method === 'POST') {
          const body = await readJsonBody<{ minutes?: number | null; reason?: string }>(req);
          const snap = engine.pauseAutomation(body.minutes ?? null, body.reason);
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/actions/resume' && method === 'POST') {
          const snap = await engine.resumeAutomation();
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/actions/pin' && method === 'POST') {
          const body = await readJsonBody<{ username?: string | null }>(req);
          const snap = engine.setPinnedAccount(body.username ?? null);
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/actions/clear-hold' && method === 'POST') {
          const snap = engine.clearExternalHold();
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/actions/mode' && method === 'POST') {
          const body = await readJsonBody<{ mode?: OperatingMode }>(req);
          if (body.mode !== 'live' && body.mode !== 'simulation') {
            return sendJson(res, 400, { error: 'mode must be "live" or "simulation".' });
          }
          const snap = await engine.setOperatingMode(body.mode);
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/simulation/action' && method === 'POST') {
          const body = await readJsonBody<any>(req);
          const snap = await engine.runSimulationAction(body);
          return sendJson(res, 200, snap);
        }

        if (pathname === '/api/accounts' && method === 'POST') {
          const body = await readJsonBody<{
            username?: string;
            password?: string;
            eligible?: boolean;
            priority?: number;
          }>(req);
          if (!body.username?.trim() || !body.password) {
            return sendJson(res, 400, { error: 'Username and password are required.' });
          }
          if (engine.db.getAccountByUsername(body.username.trim())) {
            return sendJson(res, 409, { error: `Account "${body.username.trim()}" already exists.` });
          }
          const created = engine.db.createAccount({
            username: body.username.trim(),
            password: body.password,
            eligible: body.eligible ?? true,
            priority: body.priority,
          });
          engine.syncSimulationRoster();
          engine.db.addLog({
            category: 'manual',
            level: 'info',
            title: `Added account "${created.username}"`,
            accountUsername: created.username,
            mode: engine.db.getSettings().mode,
          });
          engine.broadcastState();
          void engine.enqueueAutoSyncAndEvaluate(`Sync ${created.username}`);
          return sendJson(res, 201, engine.getDashboardSnapshot());
        }

        const accMatch = pathname.match(/^\/api\/accounts\/(\d+)$/);
        if (accMatch && method === 'PATCH') {
          const id = Number(accMatch[1]);
          const body = await readJsonBody<{
            username?: string;
            password?: string;
            eligible?: boolean;
            priority?: number;
          }>(req);
          const updated = engine.db.updateAccount(id, body);
          if (!updated) return sendJson(res, 404, { error: 'Account not found.' });
          engine.syncSimulationRoster();
          engine.db.addLog({
            category: 'manual',
            level: 'info',
            title: `Updated "${updated.username}"`,
            details: `Auto-rotate: ${updated.eligible ? 'On' : 'Off'} · Priority #${updated.priority}`,
            accountUsername: updated.username,
            mode: engine.db.getSettings().mode,
          });
          engine.broadcastState();
          void engine.enqueueAutoSyncAndEvaluate('Account update evaluation');
          return sendJson(res, 200, engine.getDashboardSnapshot());
        }

        if (accMatch && method === 'DELETE') {
          const id = Number(accMatch[1]);
          const existing = engine.db.getAccountById(id);
          if (!existing) return sendJson(res, 404, { error: 'Account not found.' });

          const rt = engine.db.getRuntimeState();
          if (
            rt.pinnedUsername &&
            rt.pinnedUsername.toLowerCase() === existing.username.toLowerCase()
          ) {
            rt.pinnedUsername = null;
            engine.db.saveRuntimeState(rt);
          }
          engine.db.deleteAccount(id);
          engine.syncSimulationRoster();
          engine.db.addLog({
            category: 'manual',
            level: 'warn',
            title: `Removed "${existing.username}"`,
            accountUsername: existing.username,
            mode: engine.db.getSettings().mode,
          });
          engine.broadcastState();
          return sendJson(res, 200, engine.getDashboardSnapshot());
        }

        if (pathname === '/api/settings' && method === 'PATCH') {
          const body = await readJsonBody<{
            routerUrl?: string;
            routerAdminPassword?: string;
            portalUrl?: string;
            monthlyLimitHours?: number;
            safetyBufferHours?: number;
            stopAtHours?: number;
            hardStopAtThreshold?: boolean;
            nearLimitWarningHours?: number;
            checkIntervalSeconds?: number;
            heartbeatIntervalSeconds?: number;
            rotationStrategy?: RotationStrategy;
            billingCycleResetDay?: number;
            externalChangeGraceMinutes?: number;
            autoTunnelEnabled?: boolean;
            cloudPagesUrl?: string;
            remoteAuthEnabled?: boolean;
            remoteAccessKey?: string;
            ntfyEnabled?: boolean;
            ntfyServer?: string;
            ntfyTopic?: string;
            telegramEnabled?: boolean;
            telegramBotToken?: string;
            telegramChatId?: string;
            webhookEnabled?: boolean;
            webhookUrl?: string;
          }>(req);

          const cur = engine.db.getSettings();
          if (body.routerUrl !== undefined) cur.routerUrl = body.routerUrl.trim();
          if (body.routerAdminPassword !== undefined && body.routerAdminPassword !== '') {
            cur.routerPasswordEnc = engine.db.vault.encrypt(body.routerAdminPassword);
          }
          if (body.portalUrl !== undefined) cur.portalUrl = body.portalUrl.trim();
          if (body.monthlyLimitHours !== undefined) {
            cur.monthlyLimitHours = Math.max(1, Number(body.monthlyLimitHours));
          }
          if (body.stopAtHours !== undefined) {
            const clampedStop = Math.min(cur.monthlyLimitHours, Math.max(1, Number(body.stopAtHours)));
            cur.safetyBufferHours = Math.max(0, cur.monthlyLimitHours - clampedStop);
          } else if (body.safetyBufferHours !== undefined) {
            cur.safetyBufferHours = Math.min(
              cur.monthlyLimitHours - 0.1,
              Math.max(0, Number(body.safetyBufferHours))
            );
          }
          if (body.hardStopAtThreshold !== undefined) {
            cur.hardStopAtThreshold = Boolean(body.hardStopAtThreshold);
          }
          if (body.nearLimitWarningHours !== undefined) {
            cur.nearLimitWarningHours = Math.max(1, Number(body.nearLimitWarningHours));
          }
          if (body.checkIntervalSeconds !== undefined) {
            cur.checkIntervalSeconds = Math.max(30, Math.round(Number(body.checkIntervalSeconds)));
          }
          if (body.heartbeatIntervalSeconds !== undefined) {
            cur.heartbeatIntervalSeconds = Math.max(
              15,
              Math.round(Number(body.heartbeatIntervalSeconds))
            );
          }
          if (
            body.rotationStrategy === 'most_remaining' ||
            body.rotationStrategy === 'priority_order'
          ) {
            cur.rotationStrategy = body.rotationStrategy;
          }
          if (body.billingCycleResetDay !== undefined) {
            cur.billingCycleResetDay = Math.min(
              28,
              Math.max(1, Math.round(Number(body.billingCycleResetDay)))
            );
          }
          if (body.externalChangeGraceMinutes !== undefined) {
            cur.externalChangeGraceMinutes = Math.max(
              0,
              Math.round(Number(body.externalChangeGraceMinutes))
            );
          }
          if (body.autoTunnelEnabled !== undefined) {
            cur.autoTunnelEnabled = Boolean(body.autoTunnelEnabled);
            if (cur.autoTunnelEnabled) {
              void engine.tunnel.start(true);
            } else {
              engine.tunnel.stop();
            }
          }
          if (body.cloudPagesUrl !== undefined) {
            cur.cloudPagesUrl = body.cloudPagesUrl.trim();
          }
          if (body.remoteAuthEnabled !== undefined) {
            cur.remoteAuthEnabled = Boolean(body.remoteAuthEnabled);
          }
          if (body.remoteAccessKey !== undefined && body.remoteAccessKey.trim() !== '') {
            cur.remoteAccessKeyEnc = engine.db.vault.encrypt(body.remoteAccessKey.trim());
          }
          if (body.ntfyEnabled !== undefined) cur.ntfyEnabled = Boolean(body.ntfyEnabled);
          if (body.ntfyServer !== undefined) cur.ntfyServer = body.ntfyServer.trim();
          if (body.ntfyTopic !== undefined) cur.ntfyTopic = body.ntfyTopic.trim();
          if (body.telegramEnabled !== undefined) {
            cur.telegramEnabled = Boolean(body.telegramEnabled);
          }
          if (body.telegramBotToken !== undefined && body.telegramBotToken.trim() !== '') {
            await engine.notifier.setupTelegramBotToken(body.telegramBotToken.trim());
            const fresh = engine.db.getSettings();
            cur.telegramBotTokenEnc = fresh.telegramBotTokenEnc;
            cur.telegramBotUsername = fresh.telegramBotUsername;
            cur.telegramPairCode = fresh.telegramPairCode;
          }
          if (body.telegramChatId !== undefined) cur.telegramChatId = body.telegramChatId.trim();
          if (body.webhookEnabled !== undefined) cur.webhookEnabled = Boolean(body.webhookEnabled);
          if (body.webhookUrl !== undefined) cur.webhookUrl = body.webhookUrl.trim();

          engine.db.saveSettings(cur);
          engine.notifier.refreshTelegramPolling();
          const stopAt = cur.monthlyLimitHours - cur.safetyBufferHours;
          engine.db.addLog({
            category: 'manual',
            level: 'info',
            title: 'Updated configuration',
            details: `Stop cap: ${stopAt.toFixed(1)}h / ${cur.monthlyLimitHours}h`,
            mode: cur.mode,
          });
          engine.broadcastState();
          void engine.enqueueAutoSyncAndEvaluate('Settings change evaluation');
          return sendJson(res, 200, engine.getDashboardSnapshot());
        }

        if (pathname === '/api/logs/clear' && method === 'POST') {
          engine.db.clearLogs();
          engine.broadcastState();
          return sendJson(res, 200, engine.getDashboardSnapshot());
        }

        return sendJson(res, 404, { error: 'Unknown API endpoint' });
      }

      if (staticDir && fs.existsSync(staticDir)) {
        let relPath = pathname === '/' ? '/index.html' : pathname;
        const resolved = path.resolve(staticDir, `.${relPath}`);
        if (
          resolved.startsWith(path.resolve(staticDir)) &&
          fs.existsSync(resolved) &&
          fs.statSync(resolved).isFile()
        ) {
          const ext = path.extname(resolved).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          });
          fs.createReadStream(resolved).pipe(res);
          return;
        }
        const fallback = path.join(staticDir, 'index.html');
        if (fs.existsSync(fallback)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          fs.createReadStream(fallback).pipe(res);
          return;
        }
      }

      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('IUT PPPoE Guardian Running.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  server.on('close', () => {
    engine.off('state', onState);
    for (const c of sseClients) {
      try {
        c.end();
      } catch {}
    }
    sseClients.clear();
  });

  return server;
}
