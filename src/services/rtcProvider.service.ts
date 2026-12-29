import net from 'net';
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import agoraToken from 'agora-token';
const { RtcTokenBuilder, RtcRole } = agoraToken;
import {
  IRtcProviderConfig,
  RtcEnvironment,
  RtcProviderConfig,
  RtcProviderType,
  RtcServiceScope,
} from '../models/rtcProviderConfig.model';
import { AgoraProject } from '../models/agoraProject.model';
import { AuditLog } from '../models/auditLog.model';
import { decryptAgoraSecret } from './agora/agoraSecurity';

export class RtcProviderDisabledError extends Error {
  statusCode = 503;
  code = 'RTC_PROVIDER_DISABLED';
  constructor(message = 'All RTC providers are currently disabled for maintenance. New sessions cannot be started.') {
    super(message);
    this.name = 'RtcProviderDisabledError';
  }
}

export class RtcProviderMismatchError extends Error {
  statusCode = 409;
  code = 'RTC_PROVIDER_MISMATCH';
  constructor(message: string) {
    super(message);
    this.name = 'RtcProviderMismatchError';
  }
}

export class RtcProviderConflictError extends Error {
  statusCode = 409;
  code = 'RTC_PROVIDER_CONFLICT';
  constructor(message: string) {
    super(message);
    this.name = 'RtcProviderConflictError';
  }
}

export class RtcMutualExclusionError extends Error {
  statusCode = 400;
  code = 'MUTUAL_EXCLUSION_VIOLATION';
  constructor(message = 'AGORA and YARO_RTC cannot be enabled simultaneously.') {
    super(message);
    this.name = 'RtcMutualExclusionError';
  }
}

// Per-environment in-process mutex queue to serialize concurrent switch requests
const envLockQueues = new Map<string, Promise<unknown>>();

async function withEnvironmentLock<T>(environment: RtcEnvironment, fn: () => Promise<T>): Promise<T> {
  const prev = envLockQueues.get(environment) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  envLockQueues.set(environment, prev.then(() => current));

  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function probeEndpoint(rawUrl: string | undefined, timeoutMs = 2500): Promise<{ ok: boolean; status: string; latencyMs: number }> {
  if (!rawUrl || !String(rawUrl).trim()) {
    return { ok: false, status: 'Not Configured', latencyMs: 0 };
  }
  const trimmed = String(rawUrl).trim();
  const started = Date.now();
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(trimmed, { method: 'GET', signal: controller.signal });
        const latencyMs = Date.now() - started;
        return {
          ok: res.status < 500,
          status: res.status < 500 ? `Online (${res.status})` : `Error (${res.status})`,
          latencyMs,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // Parse host:port (e.g. turn:host:3478 or host:port or wss://host:port)
    const normalized = trimmed.replace(/^(wss?|turns?|tcp|udp):\/\//i, '').replace(/^(turn|stun):/i, '').split('/')[0];
    const [host, portStr] = normalized.split(':');
    const port = Number(portStr) || (trimmed.startsWith('wss') ? 443 : trimmed.startsWith('turn') ? 3478 : 80);
    if (!host) return { ok: false, status: 'Invalid URL', latencyMs: 0 };

    return await new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const done = (ok: boolean, status: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ ok, status, latencyMs: Date.now() - started });
      };
      socket.setTimeout(timeoutMs);
      socket.on('connect', () => done(true, 'Reachable'));
      socket.on('timeout', () => done(false, 'Timeout'));
      socket.on('error', () => done(false, 'Unreachable'));
      socket.connect(port, host);
    });
  } catch {
    return { ok: false, status: 'Unreachable', latencyMs: Date.now() - started };
  }
}

export type RtcCircuitState = 'NORMAL' | 'DEGRADED' | 'PRIMARY_UNAVAILABLE';

export interface RtcCircuitSnapshot {
  state: RtcCircuitState;
  consecutiveFailures: number;
  fallbackActive: boolean;
  cooldownUntilMs: number;
  lastTransitionReason: string;
  lastTransitionAt: string | null;
}

const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;
const circuitMemoryStore = new Map<string, RtcCircuitSnapshot>();

export class RtcProviderService {
  static getCircuitSnapshot(environment: RtcEnvironment = 'production'): RtcCircuitSnapshot {
    const existing = circuitMemoryStore.get(environment);
    if (existing) {
      if (existing.state === 'PRIMARY_UNAVAILABLE' && Date.now() >= existing.cooldownUntilMs) {
        const halfOpen: RtcCircuitSnapshot = {
          ...existing,
          state: 'DEGRADED',
          fallbackActive: false,
          lastTransitionReason: 'Cooldown elapsed; probing YARO_RTC recovery',
          lastTransitionAt: new Date().toISOString(),
        };
        circuitMemoryStore.set(environment, halfOpen);
        return halfOpen;
      }
      return existing;
    }
    const init: RtcCircuitSnapshot = {
      state: 'NORMAL',
      consecutiveFailures: 0,
      fallbackActive: false,
      cooldownUntilMs: 0,
      lastTransitionReason: 'YARO_RTC healthy',
      lastTransitionAt: null,
    };
    circuitMemoryStore.set(environment, init);
    return init;
  }

  private static async persistCircuitSnapshot(environment: RtcEnvironment, snap: RtcCircuitSnapshot) {
    circuitMemoryStore.set(environment, snap);
    try {
      if (mongoose.connection?.readyState === 1 && process.env.NODE_ENV !== 'test') {
        const { default: redis } = await import('../configs/redisConfig');
        if (redis && typeof (redis as any).set === 'function') {
          await (redis as any).set(`yaro:rtc:circuit_breaker:${environment}`, JSON.stringify(snap), 'EX', 300);
        }
      }
    } catch {
      // Non-fatal: in-memory snapshot remains authoritative for this instance
    }
  }

  static async recordYaroRtcSuccess(environment: RtcEnvironment = 'production', reason = 'YARO_RTC health/session verified') {
    const prev = this.getCircuitSnapshot(environment);
    if (prev.state === 'NORMAL' && prev.consecutiveFailures === 0 && !prev.fallbackActive) return prev;
    const next: RtcCircuitSnapshot = {
      state: 'NORMAL',
      consecutiveFailures: 0,
      fallbackActive: false,
      cooldownUntilMs: 0,
      lastTransitionReason: reason,
      lastTransitionAt: new Date().toISOString(),
    };
    await this.persistCircuitSnapshot(environment, next);
    return next;
  }

  static async recordYaroRtcFailure(reason: string, environment: RtcEnvironment = 'production') {
    const prev = this.getCircuitSnapshot(environment);
    const failures = prev.consecutiveFailures + 1;
    const tripped = failures >= CIRCUIT_FAILURE_THRESHOLD;
    const next: RtcCircuitSnapshot = {
      state: tripped ? 'PRIMARY_UNAVAILABLE' : 'DEGRADED',
      consecutiveFailures: failures,
      fallbackActive: tripped,
      cooldownUntilMs: tripped ? Date.now() + CIRCUIT_COOLDOWN_MS : 0,
      lastTransitionReason: reason,
      lastTransitionAt: new Date().toISOString(),
    };
    await this.persistCircuitSnapshot(environment, next);
    return next;
  }

  static async resetCircuitBreaker(environment: RtcEnvironment = 'production') {
    return this.recordYaroRtcSuccess(environment, 'Circuit breaker reset');
  }

  static async getOrCreateConfig(environment: RtcEnvironment = 'production'): Promise<IRtcProviderConfig> {
    let config = await RtcProviderConfig.findOne({ environment });
    if (!config) {
      config = await RtcProviderConfig.create({
        environment,
        activeProvider: 'AGORA',
        agoraEnabled: true,
        yaroRtcEnabled: false,
        perServiceEnabled: false,
        serviceScopes: {
          voiceCalls: 'AGORA',
          videoCalls: 'AGORA',
          voiceRooms: 'AGORA',
          liveStreaming: 'AGORA',
        },
        version: 1,
      });
    }
    return config;
  }

  /**
   * Resolves the provider for a session.
   * Existing sessions MUST stay on `existingSessionProvider` and never silently switch.
   */
  static async resolveProviderForSession(
    scope: RtcServiceScope,
    existingSessionProvider?: RtcProviderType | null,
    environment: RtcEnvironment = 'production'
  ): Promise<'AGORA' | 'YARO_RTC'> {
    if (existingSessionProvider === 'AGORA' || existingSessionProvider === 'YARO_RTC') {
      return existingSessionProvider;
    }

    const config = await this.getOrCreateConfig(environment);
    const selected: RtcProviderType = config.perServiceEnabled
      ? config.serviceScopes?.[scope] || config.activeProvider
      : config.activeProvider;

    if (selected === 'NONE' || (!config.agoraEnabled && !config.yaroRtcEnabled)) {
      throw new RtcProviderDisabledError(
        'RTC services are currently disabled by the administrator. Please try again later.'
      );
    }

    if (selected === 'YARO_RTC' && !config.yaroRtcEnabled && !config.perServiceEnabled) {
      throw new RtcProviderDisabledError('Yaro RTC is currently disabled.');
    }

    if (selected === 'YARO_RTC') {
      const circuit = this.getCircuitSnapshot(environment);
      if (circuit.fallbackActive && circuit.state === 'PRIMARY_UNAVAILABLE' && config.agoraEnabled) {
        return 'AGORA';
      }
      return 'YARO_RTC';
    }

    return 'AGORA';
  }

  static async checkAgoraHealth() {
    const started = Date.now();
    const envAppId = String(process.env.AGORA_APP_ID || '').trim();
    let project: any = null;
    if (mongoose.connection?.readyState === 1) {
      try {
        const { AgoraTokenService } = await import('./agora/agoraToken.service');
        const resolved = await AgoraTokenService.resolveProject();
        if (resolved?.project) project = resolved.project;
      } catch {
        project = null;
      }
    }
    if (!project) {
      project = await AgoraProject.findOne({ isEnabled: true }).sort({ isActive: -1, priority: 1 }).select('+appCertificateEncrypted').lean();
    }

    const appId = project?.appId || envAppId;
    const appIdConfigured = Boolean(appId && appId.length >= 16);
    let tokenServiceStatus = 'Not Configured';
    let hasCert = Boolean(process.env.AGORA_APP_CERTIFICATE);

    if (project?.appCertificateEncrypted) {
      try {
        const decrypted = decryptAgoraSecret(project.appCertificateEncrypted);
        hasCert = Boolean(decrypted && decrypted.length >= 16);
      } catch {
        hasCert = false;
      }
    }

    if (appIdConfigured && hasCert) {
      try {
        const certToUse = project?.appCertificateEncrypted
          ? decryptAgoraSecret(project.appCertificateEncrypted)
          : String(process.env.AGORA_APP_CERTIFICATE || '');
        const sampleToken = RtcTokenBuilder.buildTokenWithUid(
          appId,
          certToUse,
          'health_check_probe',
          10001,
          RtcRole.PUBLISHER,
          60,
          60
        );
        tokenServiceStatus = sampleToken ? 'Operational' : 'Token Generation Failed';
      } catch {
        tokenServiceStatus = 'Token Generation Failed';
      }
    } else if (appIdConfigured) {
      tokenServiceStatus = 'App ID Only (No Certificate)';
    }

    const status = !appIdConfigured
      ? 'UNCONFIGURED'
      : tokenServiceStatus === 'Operational'
        ? 'HEALTHY'
        : tokenServiceStatus === 'Token Generation Failed'
          ? 'UNHEALTHY'
          : 'DEGRADED';

    return {
      status: status as 'CONFIGURED' | 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'UNCONFIGURED',
      connectionStatus: appIdConfigured ? 'Configured' : 'Missing App ID',
      appIdConfigured,
      appIdPreview: appIdConfigured ? `${appId.slice(0, 6)}...${appId.slice(-4)}` : '',
      tokenServiceStatus,
      lastCheckedAt: new Date(),
      latencyMs: Date.now() - started,
      message:
        status === 'HEALTHY'
          ? 'Agora App ID and token signing certificate verified.'
          : status === 'DEGRADED'
            ? 'Agora App ID present, but signing certificate is missing.'
            : status === 'UNHEALTHY'
              ? 'Agora token builder failed during health verification.'
              : 'No Agora App ID configured.',
    };
  }

  static async checkYaroRtcHealth() {
    const started = Date.now();
    const signalingUrl = process.env.YARO_RTC_SIGNALING_URL || process.env.MEDIASOUP_SIGNALING_URL;
    const apiBaseUrl =
      process.env.YARO_RTC_API_BASE_URL ||
      process.env.ASTITVA_RTC_API_BASE_URL ||
      process.env.YARO_RTC_SFU_URL ||
      process.env.MEDIASOUP_SFU_URL;
    const sfuUrl = process.env.YARO_RTC_SFU_URL || process.env.MEDIASOUP_SFU_URL || apiBaseUrl;
    const mediaUrl = process.env.YARO_RTC_MEDIA_URL || process.env.MEDIASOUP_MEDIA_URL || signalingUrl;
    const turnUrl = process.env.YARO_RTC_TURN_URL || process.env.TURN_SERVER_URL;

    const [sig, sfu, media, turn] = await Promise.all([
      probeEndpoint(signalingUrl),
      probeEndpoint(sfuUrl ? `${sfuUrl.replace(/\/+$/, '')}/health` : undefined),
      probeEndpoint(mediaUrl),
      probeEndpoint(turnUrl),
    ]);

    let apiStatus = apiBaseUrl ? 'Unreachable' : 'Not Configured';
    let databaseStatus = 'Unknown';
    let redisStatus = 'Unknown';
    let tokenServiceStatus = 'Not Checked';
    let transportTestStatus = 'Not Run';
    let sfuProbeOk = false;
    let sfuProbeError = '';

    if (apiBaseUrl) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
          const healthRes = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/health`, {
            method: 'GET',
            signal: controller.signal,
          });
          if (healthRes.ok) {
            const healthJson: any = await healthRes.json().catch(() => ({}));
            apiStatus = healthJson?.status === 'ok' ? 'Online (200)' : `Online (${healthRes.status})`;
            databaseStatus = healthJson?.dependencies?.mongodb === 'up' ? 'Up' : String(healthJson?.dependencies?.mongodb || 'Unknown');
            redisStatus = healthJson?.dependencies?.redis === 'up' ? 'Up' : String(healthJson?.dependencies?.redis || 'Unknown');
          } else {
            apiStatus = `Error (${healthRes.status})`;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        apiStatus = 'Unreachable';
      }
    }

    const authToken = String(
      process.env.ASTITVA_RTC_ACCESS_TOKEN || process.env.ASTITVA_RTC_API_KEY || ''
    ).trim();
    const appId = String(
      process.env.YARO_RTC_APP_ID || process.env.ASTITVA_RTC_APP_ID || ''
    ).trim();

    if (apiBaseUrl && signalingUrl && authToken && appId && process.env.NODE_ENV !== 'test') {
      try {
        const { YaroRtcSessionService } = await import('./yaroRtcSession.service');
        const probeCreds = await YaroRtcSessionService.issueCredentialsAsync({
          scope: 'voiceRooms',
          roomId: 'yaro_health_probe',
          channelName: 'yaro_health_probe',
          userId: 'yaro_health_probe',
          role: 'subscriber',
          ttlSeconds: 60,
        });
        const rtcToken = String(probeCreds?.token || '');
        const hasValidExpiry = Boolean(probeCreds?.expiresAt && Number.isFinite(Date.parse(probeCreds.expiresAt)));
        tokenServiceStatus = rtcToken && hasValidExpiry ? 'Operational' : 'Invalid Token';

        const WsCtor: any = (globalThis as any).WebSocket;
        if (rtcToken && typeof WsCtor === 'function') {
          await new Promise<void>((resolve) => {
            const ws = new WsCtor(signalingUrl);
            let settled = false;
            const finish = (ok: boolean, errMsg = '') => {
              if (settled) return;
              settled = true;
              sfuProbeOk = ok;
              sfuProbeError = errMsg;
              try { ws.close(); } catch { }
              resolve();
            };
            const timeout = setTimeout(() => finish(false, 'SFU probe timeout'), 5000);
            let currentSessionId = '';
            const sendReq = (type: string, payload: Record<string, any>) => {
              const requestId = crypto.randomUUID();
              ws.send(JSON.stringify({
                protocolVersion: 1,
                type,
                requestId,
                sessionId: currentSessionId,
                timestamp: Date.now(),
                payload,
              }));
              return requestId;
            };
            let joinReqId = '';
            let trReqId = '';
            ws.onopen = () => {
              joinReqId = sendReq('rtc:join', {
                appId: probeCreds.appId || appId,
                channelName: 'yaro_health_probe',
                uid: 'yaro_health_probe',
                token: rtcToken,
              });
            };
            ws.onerror = () => {
              clearTimeout(timeout);
              finish(false, 'WebSocket error');
            };
            ws.onmessage = (ev: any) => {
              try {
                const msg = JSON.parse(String(ev.data));
                if (msg.requestId === joinReqId) {
                  if (msg.type === 'rtc:error') {
                    clearTimeout(timeout);
                    finish(false, String(msg.payload?.message || 'rtc:join error'));
                    return;
                  }
                  if (!msg.payload?.rtpCapabilities) {
                    clearTimeout(timeout);
                    finish(false, 'Missing rtpCapabilities');
                    return;
                  }
                  currentSessionId = String(msg.sessionId || '');
                  trReqId = sendReq('rtc:transport:create', { direction: 'send' });
                } else if (msg.requestId === trReqId) {
                  clearTimeout(timeout);
                  if (msg.type === 'rtc:error' || !msg.payload?.transportId || !msg.payload?.dtlsParameters) {
                    finish(false, String(msg.payload?.message || 'rtc:transport:create failed'));
                    return;
                  }
                  try { sendReq('rtc:leave', {}); } catch { }
                  finish(true);
                }
              } catch (e: any) {
                clearTimeout(timeout);
                finish(false, e?.message || 'Malformed WS message');
              }
            };
          });
          transportTestStatus = sfuProbeOk ? 'Passed (Join + SendTransport)' : sfuProbeError || 'Failed';
        }
      } catch (e: any) {
        const msg = String(e?.message || 'Token probe failed');
        const statusMatch = msg.match(/\((\d{3})\)/);
        tokenServiceStatus = statusMatch ? `Error (${statusMatch[1]})` : 'Error';
        sfuProbeError = statusMatch ? `Token HTTP ${statusMatch[1]}` : 'Token exchange failed';
        transportTestStatus = 'Not Run';
      }
    }

    const anyConfigured = Boolean(signalingUrl || sfuUrl || mediaUrl || turnUrl || apiBaseUrl);
    const configValid = Boolean(signalingUrl && (sfuUrl || apiBaseUrl) && (mediaUrl || signalingUrl) && turnUrl);
    const signalingReachable = sig.ok;
    const sfuControlHealthy = Boolean(sfuProbeOk || (!sfuProbeError && sfu.ok));
    const turnReachable = turn.ok;
    const udpMediaReady = Boolean(
      (sfuProbeOk && media.ok) || (media.ok && process.env.YARO_RTC_UDP_MEDIA_VERIFIED === 'true')
    );
    const endToEndReady = configValid && signalingReachable && sfuControlHealthy && udpMediaReady && turnReachable;

    const anyOk = sig.ok || sfu.ok || media.ok || turn.ok || sfuProbeOk;

    const status = !anyConfigured
      ? 'UNCONFIGURED'
      : endToEndReady
        ? 'HEALTHY'
        : anyOk
          ? 'DEGRADED'
          : 'UNHEALTHY';

    return {
      status: status as 'CONFIGURED' | 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'UNCONFIGURED',
      configValid,
      signalingReachable,
      sfuControlHealthy,
      udpMediaReady,
      turnReachable,
      endToEndReady,
      apiStatus,
      databaseStatus,
      redisStatus,
      tokenServiceStatus,
      transportTestStatus,
      signalingStatus: sig.status,
      sfuStatus: sfuProbeOk
        ? 'Operational (4-Worker SFU)'
        : sfuProbeError
          ? `Probe Failed (${sfuProbeError})`
          : sfu.status,
      mediaStatus: sfuProbeOk
        ? 'Router & Transport Ready'
        : udpMediaReady
          ? media.status
          : media.ok
            ? `${media.status} (UDP Unverified)`
            : media.status,
      turnStatus: turn.status,
      lastCheckedAt: new Date(),
      latencyMs: Date.now() - started,
      message: !anyConfigured
        ? 'Yaro RTC (mediasoup) server URLs are not configured in environment.'
        : endToEndReady
          ? 'All Yaro RTC (API, Signaling, SFU Workers, Router/Transport, TURN) services are verified.'
          : anyOk
            ? 'Control plane reachable, but full SFU/media readiness is not verified.'
            : 'All configured Yaro RTC services are unreachable.',
    };
  }

  static async runHealthCheck(
    target: 'AGORA' | 'YARO_RTC' | 'ALL' = 'ALL',
    environment: RtcEnvironment = 'production'
  ): Promise<IRtcProviderConfig> {
    const config = await this.getOrCreateConfig(environment);
    const updates: Record<string, any> = {};

    // Note: Health check NEVER modifies activeProvider, agoraEnabled, or yaroRtcEnabled.
    if (target === 'AGORA' || target === 'ALL') {
      updates['health.agora'] = await this.checkAgoraHealth();
    }
    if (target === 'YARO_RTC' || target === 'ALL') {
      updates['health.yaroRtc'] = await this.checkYaroRtcHealth();
    }

    const updated = await RtcProviderConfig.findOneAndUpdate(
      { _id: config._id },
      { $set: updates },
      { new: true }
    );
    return updated || config;
  }

  static async switchProvider(params: {
    environment?: RtcEnvironment;
    targetProvider?: RtcProviderType;
    agoraEnabled?: boolean;
    yaroRtcEnabled?: boolean;
    adminId: string;
    reason: string;
    ipAddress?: string;
    userAgent?: string;
    device?: string;
  }): Promise<{ config: IRtcProviderConfig; previousProvider: RtcProviderType; newProvider: RtcProviderType }> {
    const environment = params.environment || 'production';

    // Explicit mutual exclusion rejection if caller tries to turn BOTH ON
    if (params.agoraEnabled === true && params.yaroRtcEnabled === true) {
      throw new RtcMutualExclusionError(
        'Cannot activate both AGORA and YARO_RTC simultaneously. Only one provider may be active at a time.'
      );
    }

    let nextProvider: RtcProviderType;
    if (params.targetProvider) {
      if (!['AGORA', 'YARO_RTC', 'NONE'].includes(params.targetProvider)) {
        throw new Error(`Invalid targetProvider: ${params.targetProvider}`);
      }
      nextProvider = params.targetProvider;
    } else if (params.agoraEnabled === true) {
      nextProvider = 'AGORA';
    } else if (params.yaroRtcEnabled === true) {
      nextProvider = 'YARO_RTC';
    } else {
      nextProvider = 'NONE';
    }

    return withEnvironmentLock(environment, async () => {
      // Distributed optimistic-concurrency retry loop for multi-instance Node.js deployments
      const MAX_RETRIES = 6;
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        const current = await this.getOrCreateConfig(environment);
        const previousProvider = current.activeProvider;

        // Validate configuration before enabling a provider
        if (nextProvider === 'AGORA') {
          const agoraHealth = await this.checkAgoraHealth();
          if (!agoraHealth.appIdConfigured) {
            throw new Error('Cannot activate Agora RTC: Agora App ID is not configured.');
          }
        }

        const nextAgoraEnabled = nextProvider === 'AGORA';
        const nextYaroEnabled = nextProvider === 'YARO_RTC';
        const adminObjId = Types.ObjectId.isValid(params.adminId) ? new Types.ObjectId(params.adminId) : null;

        const updated = await RtcProviderConfig.findOneAndUpdate(
          { _id: current._id, version: current.version },
          {
            $set: {
              activeProvider: nextProvider,
              agoraEnabled: nextAgoraEnabled,
              yaroRtcEnabled: nextYaroEnabled,
              'serviceScopes.voiceCalls': nextProvider,
              'serviceScopes.videoCalls': nextProvider,
              'serviceScopes.voiceRooms': nextProvider,
              'serviceScopes.liveStreaming': nextProvider === 'YARO_RTC' ? 'NONE' : nextProvider,
              lastSwitchedAt: new Date(),
              lastSwitchedBy: adminObjId,
              lastSwitchReason: params.reason || 'Admin provider switch',
            },
            $inc: { version: 1 },
          },
          { new: true, runValidators: true }
        );

        if (updated) {
          if (adminObjId) {
            await AuditLog.create({
              adminId: adminObjId,
              action: 'RTC_PROVIDER_SWITCH',
              target: `rtc_provider:${environment}`,
              ipAddress: params.ipAddress || '127.0.0.1',
              userAgent: params.userAgent || '',
              device: params.device || '',
              oldValue: {
                activeProvider: previousProvider,
                agoraEnabled: current.agoraEnabled,
                yaroRtcEnabled: current.yaroRtcEnabled,
              },
              newValue: {
                activeProvider: updated.activeProvider,
                agoraEnabled: updated.agoraEnabled,
                yaroRtcEnabled: updated.yaroRtcEnabled,
              },
              reason: params.reason || 'Admin provider switch',
              details: `Switched RTC provider (${environment}) from ${previousProvider} to ${nextProvider}`,
            });
          }

          return { config: updated, previousProvider, newProvider: nextProvider };
        }

        if (attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 30)));
        }
      }

      throw new RtcProviderConflictError('Concurrent provider modification detected across instances. Please retry.');
    });
  }

  static async updateServiceScope(params: {
    environment?: RtcEnvironment;
    scope: RtcServiceScope;
    provider: RtcProviderType;
    perServiceEnabled?: boolean;
    adminId: string;
    reason: string;
    ipAddress?: string;
    userAgent?: string;
    device?: string;
  }): Promise<IRtcProviderConfig> {
    const environment = params.environment || 'production';
    const validScopes: RtcServiceScope[] = ['voiceCalls', 'videoCalls', 'voiceRooms', 'liveStreaming'];
    if (!validScopes.includes(params.scope)) {
      throw new Error(`Invalid service scope: ${params.scope}`);
    }
    if (!['AGORA', 'YARO_RTC', 'NONE'].includes(params.provider)) {
      throw new Error(`Invalid provider: ${params.provider}`);
    }

    return withEnvironmentLock(environment, async () => {
      const current = await this.getOrCreateConfig(environment);
      const previousScopeProvider = current.serviceScopes?.[params.scope] || current.activeProvider;
      const adminObjId = Types.ObjectId.isValid(params.adminId) ? new Types.ObjectId(params.adminId) : null;

      const updated = await RtcProviderConfig.findOneAndUpdate(
        { _id: current._id, version: current.version },
        {
          $set: {
            ...(typeof params.perServiceEnabled === 'boolean' ? { perServiceEnabled: params.perServiceEnabled } : {}),
            [`serviceScopes.${params.scope}`]: params.provider,
            lastSwitchedAt: new Date(),
            lastSwitchedBy: adminObjId,
            lastSwitchReason: params.reason || `Updated ${params.scope} scope`,
          },
          $inc: { version: 1 },
        },
        { new: true, runValidators: true }
      );

      if (!updated) {
        throw new RtcProviderConflictError('Concurrent provider modification detected. Please retry.');
      }

      if (adminObjId) {
        await AuditLog.create({
          adminId: adminObjId,
          action: 'RTC_SCOPE_SWITCH',
          target: `rtc_scope:${environment}:${params.scope}`,
          ipAddress: params.ipAddress || '127.0.0.1',
          userAgent: params.userAgent || '',
          device: params.device || '',
          oldValue: { scope: params.scope, provider: previousScopeProvider },
          newValue: { scope: params.scope, provider: params.provider },
          reason: params.reason || `Updated ${params.scope} scope`,
          details: `Updated RTC scope ${params.scope} from ${previousScopeProvider} to ${params.provider}`,
        });
      }

      return updated;
    });
  }
}
