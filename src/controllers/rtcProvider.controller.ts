import { Response } from 'express';
import { AuthRequest } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import { RtcEnvironment, RtcProviderType, RtcServiceScope } from '../models/rtcProviderConfig.model';
import {
  RtcMutualExclusionError,
  RtcProviderConflictError,
  RtcProviderService,
} from '../services/rtcProvider.service';
import { AuditLog } from '../models/auditLog.model';

function parseEnv(raw: any): RtcEnvironment {
  return String(raw || '').toLowerCase() === 'staging' ? 'staging' : 'production';
}

function getRequestIp(req: AuthRequest): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || (req.socket as any)?.remoteAddress || '127.0.0.1';
}

export const getRtcProviderSettings = async (req: AuthRequest, res: Response) => {
  try {
    const env = parseEnv(req.query.environment);
    const config = await RtcProviderService.getOrCreateConfig(env);
    let liveAgoraPreview = config.health?.agora?.appIdPreview || '';
    try {
      const { AgoraTokenService } = await import('../services/agora/agoraToken.service');
      const resolved = await AgoraTokenService.resolveProject();
      const liveAppId = String(resolved?.project?.appId || '').trim();
      if (liveAppId.length >= 16) {
        liveAgoraPreview = `${liveAppId.slice(0, 6)}...${liveAppId.slice(-4)}`;
      }
    } catch {
      // Keep stored preview when DB/active project is unavailable
    }

    const healthPayload = {
      ...(config.health || {}),
      agora: {
        ...(config.health?.agora || {}),
        ...(liveAgoraPreview ? { appIdPreview: liveAgoraPreview, appIdConfigured: true } : {}),
      },
    };

    // Never expose Agora App Certificate or RTC signing secrets
    const sanitizedConfig = {
      _id: config._id,
      environment: config.environment,
      activeProvider: config.activeProvider,
      agoraEnabled: config.agoraEnabled,
      yaroRtcEnabled: config.yaroRtcEnabled,
      perServiceEnabled: config.perServiceEnabled,
      serviceScopes: config.serviceScopes,
      health: healthPayload,
      version: config.version,
      lastSwitchedAt: config.lastSwitchedAt,
      lastSwitchedBy: config.lastSwitchedBy,
      lastSwitchReason: config.lastSwitchReason,
      updatedAt: config.updatedAt,
      yaroRtcConfigured: Boolean(
        process.env.YARO_RTC_SIGNALING_URL ||
        process.env.MEDIASOUP_SIGNALING_URL ||
        process.env.YARO_RTC_SFU_URL ||
        process.env.MEDIASOUP_SFU_URL ||
        process.env.YARO_RTC_API_BASE_URL ||
        process.env.ASTITVA_RTC_API_BASE_URL
      ),
      servicePolicy: {
        voiceRooms: config.perServiceEnabled ? config.serviceScopes?.voiceRooms : config.activeProvider,
        liveStreaming: config.perServiceEnabled ? config.serviceScopes?.liveStreaming : config.activeProvider,
        allRoomsYaroRtc: Boolean(
          (config.perServiceEnabled && config.serviceScopes?.voiceRooms === 'YARO_RTC') ||
          (!config.perServiceEnabled && config.activeProvider === 'YARO_RTC')
        ),
        allLiveYaroRtc: Boolean(
          (config.perServiceEnabled && config.serviceScopes?.liveStreaming === 'YARO_RTC') ||
          (!config.perServiceEnabled && config.activeProvider === 'YARO_RTC')
        ),
        primaryProvider:
          (config.perServiceEnabled &&
            (config.serviceScopes?.voiceRooms === 'YARO_RTC' || config.serviceScopes?.liveStreaming === 'YARO_RTC')) ||
            config.activeProvider === 'YARO_RTC'
            ? 'YARO_RTC'
            : 'AGORA',
        backupProvider: config.agoraEnabled ? 'AGORA' : 'NONE',
      },
      circuitBreaker: RtcProviderService.getCircuitSnapshot(env),
      liveStreamingSupport: {
        AGORA: true,
        YARO_RTC: Boolean(
          process.env.YARO_RTC_LIVE_STREAMING_ENABLED === 'true' ||
            config.serviceScopes?.liveStreaming === 'YARO_RTC'
        ),
      },
    };

    return sendResponse(res, 200, true, 'RTC provider settings fetched', sanitizedConfig);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'Failed to load RTC provider settings');
  }
};

export const switchRtcProvider = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = String(req.user?.id || req.user?._id || '');
    if (!adminId) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const {
      environment,
      targetProvider,
      agoraEnabled,
      yaroRtcEnabled,
      reason,
      confirmed,
    } = req.body || {};

    if (confirmed !== true) {
      return sendResponse(
        res,
        400,
        false,
        'Explicit confirmation is required before switching RTC providers.'
      );
    }

    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) {
      return sendResponse(res, 400, false, 'A switch reason is required for the audit log.');
    }

    const result = await RtcProviderService.switchProvider({
      environment: parseEnv(environment),
      targetProvider: targetProvider as RtcProviderType | undefined,
      agoraEnabled,
      yaroRtcEnabled,
      adminId,
      reason: trimmedReason,
      ipAddress: getRequestIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      device: String(req.headers['sec-ch-ua-platform'] || ''),
    });

    return sendResponse(res, 200, true, `RTC provider switched to ${result.newProvider}`, result);
  } catch (err: any) {
    if (err instanceof RtcMutualExclusionError) {
      return sendResponse(res, 400, false, err.message);
    }
    if (err instanceof RtcProviderConflictError) {
      return sendResponse(res, 409, false, err.message);
    }
    return sendResponse(res, 400, false, err?.message || 'Failed to switch RTC provider');
  }
};

export const updateRtcServiceScope = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = String(req.user?.id || req.user?._id || '');
    if (!adminId) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const { environment, scope, provider, perServiceEnabled, reason, confirmed } = req.body || {};
    if (confirmed !== true) {
      return sendResponse(res, 400, false, 'Explicit confirmation is required.');
    }

    const updated = await RtcProviderService.updateServiceScope({
      environment: parseEnv(environment),
      scope: scope as RtcServiceScope,
      provider: provider as RtcProviderType,
      perServiceEnabled,
      adminId,
      reason: String(reason || `Updated ${scope} to ${provider}`).trim(),
      ipAddress: getRequestIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      device: String(req.headers['sec-ch-ua-platform'] || ''),
    });

    return sendResponse(res, 200, true, 'RTC service scope updated', updated);
  } catch (err: any) {
    if (err instanceof RtcProviderConflictError) {
      return sendResponse(res, 409, false, err.message);
    }
    return sendResponse(res, 400, false, err?.message || 'Failed to update RTC service scope');
  }
};

export const runRtcHealthCheck = async (req: AuthRequest, res: Response) => {
  try {
    const env = parseEnv(req.body?.environment || req.query.environment);
    const targetRaw = String(req.body?.provider || req.query.provider || 'ALL').toUpperCase();
    const target = targetRaw === 'AGORA' || targetRaw === 'YARO_RTC' ? targetRaw : 'ALL';

    const updated = await RtcProviderService.runHealthCheck(target, env);

    const adminId = String(req.user?.id || req.user?._id || '');
    if (adminId) {
      await AuditLog.create({
        adminId,
        action: 'RTC_HEALTH_CHECK',
        target: `rtc_provider:${env}:${target}`,
        ipAddress: getRequestIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
        details: `Manual RTC health check executed for ${target}`,
      }).catch(() => { });
    }

    return sendResponse(res, 200, true, 'RTC health check completed', updated);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'RTC health check failed');
  }
};

export const getRtcAuditLogs = async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const logs = await AuditLog.find({
      action: { $in: ['RTC_PROVIDER_SWITCH', 'RTC_SCOPE_SWITCH', 'RTC_HEALTH_CHECK'] },
    })
      .populate('adminId', 'name userId email role')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    return sendResponse(res, 200, true, 'RTC audit logs fetched', logs);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'Failed to load RTC audit logs');
  }
};
