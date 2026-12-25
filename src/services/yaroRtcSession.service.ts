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

export interface YaroRtcIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface YaroRtcCredentials {
  provider: 'YARO_RTC';
  scope: RtcServiceScope;
  roomId: string;
  channelName: string;
  uid: string;
  role: 'publisher' | 'subscriber';
  signalingUrl: string;
  sfuUrl: string;
  mediaUrl: string;
  iceServers: YaroRtcIceServer[];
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

    return { signalingUrl, sfuUrl, mediaUrl, iceServers };
  }

  static issueCredentials(params: {
    scope: RtcServiceScope;
    roomId: string;
    channelName: string;
    userId: string;
    role: 'publisher' | 'subscriber';
    ttlSeconds?: number;
  }): YaroRtcCredentials {
    const { signalingUrl, sfuUrl, mediaUrl, iceServers } = this.getEndpoints();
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
      scope: params.scope,
      roomId: String(params.roomId),
      channelName: String(params.channelName),
      uid: String(params.userId),
      role: params.role,
      signalingUrl,
      sfuUrl,
      mediaUrl,
      iceServers,
      sessionToken,
      expiresAt,
    };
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
  }) {
    const provider = await RtcProviderService.resolveProviderForSession(
      'voiceRooms',
      params.existingSessionProvider
    );

    if (provider === 'YARO_RTC') {
      return YaroRtcSessionService.issueCredentials({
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
  }) {
    const provider = await RtcProviderService.resolveProviderForSession(
      params.callType,
      params.existingSessionProvider
    );

    if (provider === 'YARO_RTC') {
      const caller = YaroRtcSessionService.issueCredentials({
        scope: params.callType,
        roomId: params.channelName,
        channelName: params.channelName,
        userId: params.callerUserId,
        role: 'publisher',
        ttlSeconds: 3600,
      });
      const callee = YaroRtcSessionService.issueCredentials({
        scope: params.callType,
        roomId: params.channelName,
        channelName: params.channelName,
        userId: params.calleeUserId,
        role: 'publisher',
        ttlSeconds: 3600,
      });
      return {
        provider: 'YARO_RTC' as const,
        scope: params.callType,
        channelName: params.channelName,
        signalingUrl: caller.signalingUrl,
        sfuUrl: caller.sfuUrl,
        mediaUrl: caller.mediaUrl,
        iceServers: caller.iceServers,
        callerSessionToken: caller.sessionToken,
        calleeSessionToken: callee.sessionToken,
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

  static async assertLiveStreamingProvider(existingSessionProvider?: RtcProviderType | null): Promise<'AGORA' | 'YARO_RTC'> {
    const provider = await RtcProviderService.resolveProviderForSession(
      'liveStreaming',
      existingSessionProvider
    );
    if (provider === 'YARO_RTC' && process.env.YARO_RTC_LIVE_STREAMING_ENABLED !== 'true') {
      throw new RtcProviderDisabledError(
        'Live Streaming is not supported on Yaro RTC in this environment.'
      );
    }
    return provider;
  }
}
