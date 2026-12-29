import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { RtcProviderType, RtcServiceScope } from '../models/rtcProviderConfig.model';
import { RtcProviderDisabledError, RtcProviderService } from './rtcProvider.service';
import { AgoraTokenService } from './agora/agoraToken.service';

export class YaroRtcNotConfiguredError extends Error {
  statusCode = 503;
  code = 'YARO_RTC_NOT_CONFIGURED';
  constructor(message = 'Yaro RTC signaling/SFU server is not configured.') {
    super(message);
    this.name = 'YaroRtcNotConfiguredError';
  }
}

export class YaroRtcAuthorizationError extends Error {
  statusCode = 403;
  code = 'YARO_RTC_FORBIDDEN';
  constructor(message = 'Not authorized for Astitva RTC project/organization scope.') {
    super(message);
    this.name = 'YaroRtcAuthorizationError';
  }
}

export class YaroRtcSessionExpiredError extends Error {
  statusCode = 401;
  code = 'YARO_RTC_SESSION_EXPIRED';
  constructor(message = 'RTC session has expired.') {
    super(message);
    this.name = 'YaroRtcSessionExpiredError';
  }
}

export interface YaroRtcIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface YaroRtcCredentials {
  provider: 'YARO_RTC';
  sessionId?: string;
  appId: string;
  apiBaseUrl?: string;
  scope: RtcServiceScope;
  roomId: string;
  channelName: string;
  uid: string;
  role: 'publisher' | 'subscriber';
  signalingUrl: string;
  sfuUrl: string;
  mediaUrl: string;
  iceServers: YaroRtcIceServer[];
  token: string;
  sessionToken: string;
  expiresAt: string;
}

export class YaroRtcSessionService {
  private static getSigningSecret(): string {
    const secret =
      process.env.YARO_RTC_SIGNING_SECRET ||
      process.env.MEDIASOUP_SIGNING_SECRET ||
      process.env.JWT_SECRET ||
      '';
    if (!secret) {
      throw new YaroRtcNotConfiguredError('Yaro RTC signing secret is missing.');
    }
    return secret;
  }

  private static getEndpoints() {
    const signalingUrl = String(
      process.env.YARO_RTC_SIGNALING_URL || process.env.MEDIASOUP_SIGNALING_URL || ''
    ).trim();
    const sfuUrl = String(
      process.env.YARO_RTC_SFU_URL || process.env.MEDIASOUP_SFU_URL || ''
    ).trim();
    const mediaUrl = String(
      process.env.YARO_RTC_MEDIA_URL || process.env.MEDIASOUP_MEDIA_URL || ''
    ).trim();
    const apiBaseUrl = String(
      process.env.YARO_RTC_API_BASE_URL || process.env.ASTITVA_RTC_API_BASE_URL || sfuUrl || ''
    ).trim();
    const appId = String(
      process.env.YARO_RTC_APP_ID || process.env.ASTITVA_RTC_APP_ID || 'yaro_astitva_rtc'
    ).trim();
    const turnUrl = String(
      process.env.YARO_RTC_TURN_URL || process.env.TURN_SERVER_URL || ''
    ).trim();

    if (!signalingUrl) {
      throw new YaroRtcNotConfiguredError(
        'Yaro RTC is active, but YARO_RTC_SIGNALING_URL is not configured.'
      );
    }

    const isProd = process.env.NODE_ENV === 'production';
    if (isProd) {
      if (!signalingUrl.startsWith('wss://')) {
        throw new YaroRtcNotConfiguredError('Production Yaro RTC signalingUrl must use wss://');
      }
      if (sfuUrl && !sfuUrl.startsWith('https://')) {
        throw new YaroRtcNotConfiguredError('Production Yaro RTC sfuUrl must use https://');
      }
      if (mediaUrl && !mediaUrl.startsWith('https://')) {
        throw new YaroRtcNotConfiguredError('Production Yaro RTC mediaUrl must use https://');
      }
    }

    const iceServers: YaroRtcIceServer[] = [
      { urls: ['stun:stun.l.google.com:19302'] },
    ];
    if (turnUrl) {
      iceServers.push({
        urls: [turnUrl],
        ...(process.env.YARO_RTC_TURN_USERNAME ? { username: process.env.YARO_RTC_TURN_USERNAME } : {}),
        ...(process.env.YARO_RTC_TURN_CREDENTIAL ? { credential: process.env.YARO_RTC_TURN_CREDENTIAL } : {}),
      });
    }

    return { appId, signalingUrl, sfuUrl, mediaUrl, apiBaseUrl, iceServers };
  }

  static getPublicClientConfig() {
    const signalingUrl = String(
      process.env.YARO_RTC_SIGNALING_URL || process.env.MEDIASOUP_SIGNALING_URL || ''
    ).trim();
    const sfuUrl = String(
      process.env.YARO_RTC_SFU_URL || process.env.MEDIASOUP_SFU_URL || ''
    ).trim();
    const apiBaseUrl = String(
      process.env.YARO_RTC_API_BASE_URL || process.env.ASTITVA_RTC_API_BASE_URL || sfuUrl || ''
    ).trim();
    const appId = String(
      process.env.YARO_RTC_APP_ID || process.env.ASTITVA_RTC_APP_ID || 'yaro_astitva_rtc'
    ).trim();
    return { appId, signalingUrl, apiBaseUrl };
  }

  static issueCredentials(params: {
    scope: RtcServiceScope;
    roomId: string;
    channelName: string;
    userId: string;
    role: 'publisher' | 'subscriber';
    ttlSeconds?: number;
  }): YaroRtcCredentials {
    const { appId, signalingUrl, sfuUrl, mediaUrl, apiBaseUrl, iceServers } = this.getEndpoints();
    const secret = this.getSigningSecret();
    const ttl = Math.max(60, Math.min(86400, params.ttlSeconds || 3600));
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

    const sessionToken = jwt.sign(
      {
        sub: String(params.userId),
        roomId: String(params.roomId),
        channelName: String(params.channelName),
        scope: params.scope,
        role: params.role,
        provider: 'YARO_RTC',
        jti: crypto.randomUUID(),
      },
      secret,
      {
        expiresIn: ttl,
        issuer: 'yaro-rtc-control',
        audience: 'yaro-rtc-media',
      }
    );

    return {
      provider: 'YARO_RTC',
      appId,
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      scope: params.scope,
      roomId: String(params.roomId),
      channelName: String(params.channelName),
      uid: String(params.userId),
      role: params.role,
      signalingUrl,
      sfuUrl,
      mediaUrl,
      iceServers,
      token: sessionToken,
      sessionToken,
      expiresAt,
    };
  }

  /**
   * Exchanges server-side Astitva RTC credentials against Astitva RTC Control Plane
   * (`POST /v1/tokens/rtc` + `POST /v1/turn/credentials`) when `ASTITVA_RTC_ACCESS_TOKEN`
   * or `ASTITVA_RTC_API_KEY` is configured; otherwise falls back to local signed JWTs.
   */
  static async issueCredentialsAsync(params: {
    scope: RtcServiceScope;
    roomId: string;
    channelName: string;
    userId: string;
    role: 'publisher' | 'subscriber';
    ttlSeconds?: number;
  }): Promise<YaroRtcCredentials> {
    const authToken = String(
      process.env.ASTITVA_RTC_ACCESS_TOKEN || process.env.ASTITVA_RTC_API_KEY || ''
    ).trim();
    const { appId, signalingUrl, sfuUrl, mediaUrl, apiBaseUrl, iceServers } = this.getEndpoints();

    if (!authToken || !apiBaseUrl) {
      return this.issueCredentials(params);
    }

    const ttlSeconds = Math.max(60, Math.min(86400, params.ttlSeconds || 3600));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(authToken.startsWith('ast_') ? { 'x-api-key': authToken } : { Authorization: `Bearer ${authToken}` }),
    };

    const tokenRes = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/v1/tokens/rtc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        appId,
        channelName: String(params.channelName),
        uid: String(params.userId),
        role: params.role,
        ttlSeconds,
      }),
    });
    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => '');
      throw new YaroRtcNotConfiguredError(
        `Astitva RTC token exchange failed (${tokenRes.status}): ${errBody || 'unknown error'}`
      );
    }
    const tokenJson: any = await tokenRes.json();
    const issuedToken = String(tokenJson?.token || tokenJson?.data?.token || '').trim();
    if (!issuedToken) {
      throw new YaroRtcNotConfiguredError('Astitva RTC /v1/tokens/rtc returned an empty token.');
    }

    let resolvedIceServers = iceServers;
    try {
      const turnRes = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/v1/turn/credentials`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ appId, uid: String(params.userId), ttlSeconds: 600 }),
      });
      if (turnRes.ok) {
        const turnJson: any = await turnRes.json();
        const servers = turnJson?.iceServers || turnJson?.data?.iceServers;
        if (Array.isArray(servers) && servers.length > 0) {
          resolvedIceServers = servers;
        }
      }
    } catch {
      // Non-fatal: fallback to configured static STUN/TURN iceServers
    }

    const rawExp = tokenJson?.expiresAt || tokenJson?.data?.expiresAt;
    const expiresAt =
      typeof rawExp === 'number'
        ? new Date(rawExp * 1000).toISOString()
        : typeof rawExp === 'string' && rawExp
          ? rawExp
          : new Date(Date.now() + ttlSeconds * 1000).toISOString();

    return {
      provider: 'YARO_RTC',
      sessionId: crypto.randomUUID(),
      appId,
      apiBaseUrl,
      scope: params.scope,
      roomId: String(params.roomId),
      channelName: String(params.channelName),
      uid: String(params.userId),
      role: params.role,
      signalingUrl,
      sfuUrl,
      mediaUrl,
      iceServers: resolvedIceServers,
      token: issuedToken,
      sessionToken: issuedToken,
      expiresAt,
    };
  }

  static async resolveStagedProvider(params: {
    scope: RtcServiceScope;
    existingSessionProvider?: RtcProviderType | null;
    userId?: string;
    peerUserId?: string;
    roomId?: string;
    roomOwnerId?: string;
    orgId?: string;
    projectId?: string;
  }): Promise<RtcProviderType> {
    const baseProvider = await RtcProviderService.resolveProviderForSession(
      params.scope,
      params.existingSessionProvider
    );
    const parseAllowlist = (raw?: string) =>
      String(raw || '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);

    const allowedOrgs = parseAllowlist(process.env.ASTITVA_RTC_ALLOWED_ORG_IDS);
    const allowedProjects = parseAllowlist(process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS);
    const allowedUsers = parseAllowlist(process.env.ASTITVA_RTC_TEST_USER_IDS);
    const allowedRooms = parseAllowlist(process.env.ASTITVA_RTC_TEST_ROOM_IDS);

    if (params.existingSessionProvider) {
      if (
        params.existingSessionProvider === 'YARO_RTC' &&
        process.env.ASTITVA_RTC_STAGED_ENABLED === 'true' &&
        allowedUsers.length > 0 &&
        params.userId &&
        !allowedUsers.includes(String(params.userId))
      ) {
        return 'AGORA';
      }
      return baseProvider;
    }

    if (params.orgId && allowedOrgs.length > 0 && !allowedOrgs.includes(String(params.orgId))) {
      throw new YaroRtcAuthorizationError('Organization is not authorized for Astitva RTC');
    }
    if (params.projectId && allowedProjects.length > 0 && !allowedProjects.includes(String(params.projectId))) {
      throw new YaroRtcAuthorizationError('Project is not authorized for Astitva RTC');
    }

    if (baseProvider === 'AGORA' && process.env.ASTITVA_RTC_STAGED_ENABLED === 'true') {
      const orgMatched = Boolean(params.orgId && allowedOrgs.includes(String(params.orgId)));
      const projectMatched = Boolean(params.projectId && allowedProjects.includes(String(params.projectId)));
      const roomMatched = Boolean(params.roomId && allowedRooms.includes(String(params.roomId)));
      const userMatched = Boolean(
        params.userId &&
          allowedUsers.includes(String(params.userId)) &&
          (!params.peerUserId || allowedUsers.includes(String(params.peerUserId)))
      );

      // When both room and user allowlists are configured, require BOTH to match so
      // neither ordinary customers in the test room nor test users in customer rooms hit Astitva.
      if (allowedRooms.length > 0 && allowedUsers.length > 0) {
        if (roomMatched && userMatched) return 'YARO_RTC';
      } else if (orgMatched || projectMatched || roomMatched || userMatched) {
        return 'YARO_RTC';
      }
    }

    return baseProvider;
  }

  private static revokedJtis = new Set<string>();
  private static consumedReplayJtis = new Set<string>();

  static revokeSessionToken(jti: string) {
    if (jti) this.revokedJtis.add(String(jti));
  }

  static verifySessionToken(
    token: string,
    opts?: { expectedUserId?: string; expectedRoomId?: string; consumeReplay?: boolean }
  ) {
    const secret = this.getSigningSecret();
    const decoded = jwt.verify(token, secret, {
      issuer: 'yaro-rtc-control',
      audience: 'yaro-rtc-media',
      clockTolerance: 5,
    }) as Record<string, any>;

    if (decoded.provider !== 'YARO_RTC') {
      throw new Error('Invalid RTC token provider binding');
    }
    if (!decoded.jti || this.revokedJtis.has(String(decoded.jti))) {
      throw new Error('RTC session token has been revoked');
    }
    if (opts?.consumeReplay) {
      if (this.consumedReplayJtis.has(String(decoded.jti))) {
        throw new Error('RTC session token replay detected');
      }
      this.consumedReplayJtis.add(String(decoded.jti));
    }
    if (opts?.expectedUserId && String(decoded.sub) !== String(opts.expectedUserId)) {
      throw new Error('RTC session token userId mismatch');
    }
    if (opts?.expectedRoomId && String(decoded.roomId) !== String(opts.expectedRoomId)) {
      throw new Error('RTC session token roomId mismatch');
    }
    return decoded;
  }
}

export class RtcSessionService {
  static async issueRoomCredentials(params: {
    roomId: string;
    channelName: string;
    userId: string;
    agoraUid: number;
    isPublisher: boolean;
    existingSessionProvider?: RtcProviderType | null;
    preferredAgoraProjectId?: string;
    roomOwnerId?: string;
  }) {
    const provider = await YaroRtcSessionService.resolveStagedProvider({
      scope: 'voiceRooms',
      existingSessionProvider: params.existingSessionProvider,
      userId: params.userId,
      roomId: params.roomId,
      roomOwnerId: params.roomOwnerId,
    });

    if (provider === 'YARO_RTC') {
      return YaroRtcSessionService.issueCredentialsAsync({
        scope: 'voiceRooms',
        roomId: params.roomId,
        channelName: params.channelName,
        userId: params.userId,
        role: params.isPublisher ? 'publisher' : 'subscriber',
        ttlSeconds: 86400,
      });
    }

    const agoraData = await AgoraTokenService.generateRoomToken(
      params.roomId,
      params.agoraUid,
      params.isPublisher,
      params.preferredAgoraProjectId,
      'AGORA'
    );
    return {
      provider: 'AGORA' as const,
      ...agoraData,
    };
  }

  static async issueCallCredentials(params: {
    callType: 'voiceCalls' | 'videoCalls';
    channelName: string;
    callerUserId: string;
    calleeUserId: string;
    callerAgoraUid: number;
    calleeAgoraUid: number;
    existingSessionProvider?: RtcProviderType | null;
    preferredAgoraProjectId?: string;
    orgId?: string;
    projectId?: string;
    sessionExpiresAt?: string | number;
  }) {
    if (!params.callerUserId || !params.calleeUserId) {
      throw new YaroRtcAuthorizationError('Caller and callee identities are required');
    }
    if (String(params.callerUserId) === String(params.calleeUserId)) {
      const err: any = new Error('Caller and callee must be different users');
      err.statusCode = 400;
      throw err;
    }
    if (params.sessionExpiresAt !== undefined && params.sessionExpiresAt !== null) {
      const expMs =
        typeof params.sessionExpiresAt === 'number'
          ? params.sessionExpiresAt
          : Date.parse(String(params.sessionExpiresAt));
      if (!Number.isFinite(expMs) || Date.now() > expMs) {
        throw new YaroRtcSessionExpiredError('Call session has expired');
      }
    }

    const provider = await YaroRtcSessionService.resolveStagedProvider({
      scope: params.callType,
      existingSessionProvider: params.existingSessionProvider,
      userId: params.callerUserId,
      peerUserId: params.calleeUserId,
      orgId: params.orgId,
      projectId: params.projectId,
    });

    if (provider === 'YARO_RTC') {
      const sessionId = crypto.randomUUID();
      const [caller, callee] = await Promise.all([
        YaroRtcSessionService.issueCredentialsAsync({
          scope: params.callType,
          roomId: params.channelName,
          channelName: params.channelName,
          userId: params.callerUserId,
          role: 'publisher',
          ttlSeconds: 3600,
        }),
        YaroRtcSessionService.issueCredentialsAsync({
          scope: params.callType,
          roomId: params.channelName,
          channelName: params.channelName,
          userId: params.calleeUserId,
          role: 'publisher',
          ttlSeconds: 3600,
        }),
      ]);
      return {
        provider: 'YARO_RTC' as const,
        sessionId,
        appId: caller.appId,
        apiBaseUrl: caller.apiBaseUrl,
        scope: params.callType,
        channelName: params.channelName,
        signalingUrl: caller.signalingUrl,
        sfuUrl: caller.sfuUrl,
        mediaUrl: caller.mediaUrl,
        iceServers: caller.iceServers,
        callerSessionToken: caller.sessionToken,
        calleeSessionToken: callee.sessionToken,
        callerCredentials: { ...caller, sessionId },
        calleeCredentials: { ...callee, sessionId },
      };
    }

    const agoraTokens = await AgoraTokenService.generateCallTokens(
      params.channelName,
      params.callerAgoraUid,
      params.calleeAgoraUid,
      10,
      params.preferredAgoraProjectId,
      'AGORA'
    );
    return {
      provider: 'AGORA' as const,
      scope: params.callType,
      ...agoraTokens,
    };
  }

  static async assertLiveStreamingProvider(
    existingSessionProvider?: RtcProviderType | null,
    hostUserId?: string | null,
  ): Promise<'AGORA' | 'YARO_RTC'> {
    const stagedIds = String(process.env.ASTITVA_RTC_LIVE_STAGED_HOST_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!existingSessionProvider && hostUserId && stagedIds.includes(String(hostUserId).trim())) {
      return 'YARO_RTC';
    }
    const provider = await RtcProviderService.resolveProviderForSession(
      'liveStreaming',
      existingSessionProvider
    );
    if (
      provider === 'YARO_RTC' &&
      process.env.YARO_RTC_LIVE_STREAMING_ENABLED !== 'true' &&
      stagedIds.length === 0
    ) {
      throw new RtcProviderDisabledError(
        'Live Streaming is not supported on Yaro RTC in this environment.'
      );
    }
    return provider;
  }
}
