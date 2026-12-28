import { Router, Response } from 'express';
import { AuthRequest, verifyToken } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import { RtcProviderService } from '../services/rtcProvider.service';
import { RtcSessionService, YaroRtcSessionService } from '../services/yaroRtcSession.service';
import { AgoraTokenService } from '../services/agora/agoraToken.service';

const router = Router();
router.use(verifyToken as any);

router.get('/client-config', async (req: AuthRequest, res: Response) => {
  try {
    const authUserId = String(req.user?.id || req.user?._id || '').trim();
    if (!authUserId) {
      return sendResponse(res, 401, false, 'Authentication required');
    }
    const orgId = req.query?.orgId ? String(req.query.orgId) : undefined;
    const projectId = req.query?.projectId ? String(req.query.projectId) : undefined;
    const provider = await YaroRtcSessionService.resolveStagedProvider({
      scope: 'voiceCalls',
      existingSessionProvider: null,
      userId: authUserId,
      orgId,
      projectId,
    });
    if (provider === 'YARO_RTC') {
      const pub = YaroRtcSessionService.getPublicClientConfig();
      return sendResponse(res, 200, true, 'RTC client config fetched', {
        provider: 'astitva',
        rawProvider: 'YARO_RTC',
        appId: pub.appId,
        signalingUrl: pub.signalingUrl || null,
        apiBaseUrl: pub.apiBaseUrl || null,
      });
    }

    const { project, configVersion } = await AgoraTokenService.resolveProject();
    return sendResponse(res, 200, true, 'RTC client config fetched', {
      provider: 'agora',
      rawProvider: 'AGORA',
      appId: project.appId,
      signalingUrl: null,
      apiBaseUrl: null,
      configVersion,
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    return sendResponse(res, status, false, err?.message || 'Failed to load RTC client config');
  }
});

router.post('/tokens', async (req: AuthRequest, res: Response) => {
  try {
    const authUserId = String(req.user?.id || req.user?._id || '').trim();
    if (!authUserId) {
      return sendResponse(res, 401, false, 'Authentication required');
    }
    const {
      channelName,
      uid,
      role = 'publisher',
      scope = 'voiceCalls',
      existingSessionProvider = null,
      orgId,
      projectId,
    } = req.body || {};

    if (!channelName) {
      return sendResponse(res, 400, false, 'channelName is required');
    }
    if (uid !== undefined && uid !== null && String(uid).trim() !== '' && String(uid) !== authUserId) {
      return sendResponse(res, 403, false, 'User identity mismatch');
    }

    const normalizedScope =
      scope === 'videoCalls' || scope === 'voiceRooms' || scope === 'liveStreaming'
        ? scope
        : 'voiceCalls';
    const numericUid = Number(uid) || Math.abs(parseInt(authUserId.slice(-8), 16)) || 1001;
    const resolvedProvider = await YaroRtcSessionService.resolveStagedProvider({
      scope: normalizedScope,
      existingSessionProvider,
      userId: authUserId,
      orgId: orgId ? String(orgId) : undefined,
      projectId: projectId ? String(projectId) : undefined,
    });

    if (resolvedProvider === 'YARO_RTC') {
      const creds = await YaroRtcSessionService.issueCredentialsAsync({
        scope: normalizedScope,
        roomId: String(channelName),
        channelName: String(channelName),
        userId: authUserId,
        role: role === 'subscriber' ? 'subscriber' : 'publisher',
      });
      return sendResponse(res, 200, true, 'Astitva RTC token issued', {
        ...creds,
        provider: 'astitva',
        rawProvider: 'YARO_RTC',
      });
    }

    const roomData = await AgoraTokenService.generateRoomToken(
      String(channelName),
      numericUid,
      role !== 'subscriber',
      undefined,
      'AGORA'
    );
    return sendResponse(res, 200, true, 'Agora RTC token issued', {
      ...roomData,
      uid: String(roomData.agoraUid),
      provider: 'agora',
      rawProvider: 'AGORA',
    });
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    return sendResponse(res, status, false, err?.message || 'Failed to issue RTC token');
  }
});

router.post('/session/call-credentials', async (req: AuthRequest, res: Response) => {
  try {
    const callerUserId = String(req.user?.id || req.user?._id || '').trim();
    if (!callerUserId) {
      return sendResponse(res, 401, false, 'Authentication required');
    }
    const {
      callType,
      channelName,
      calleeUserId,
      callerAgoraUid,
      calleeAgoraUid,
      existingSessionProvider,
      orgId,
      projectId,
      sessionExpiresAt,
    } = req.body || {};

    if (!channelName || !calleeUserId) {
      return sendResponse(res, 400, false, 'channelName and calleeUserId are required');
    }

    const scope = callType === 'videoCalls' ? 'videoCalls' : 'voiceCalls';
    const data = await RtcSessionService.issueCallCredentials({
      callType: scope,
      channelName: String(channelName),
      callerUserId,
      calleeUserId: String(calleeUserId),
      callerAgoraUid: Number(callerAgoraUid) || 1001,
      calleeAgoraUid: Number(calleeAgoraUid) || 1002,
      existingSessionProvider: existingSessionProvider || null,
      orgId: orgId ? String(orgId) : undefined,
      projectId: projectId ? String(projectId) : undefined,
      sessionExpiresAt,
    });

    return sendResponse(res, 200, true, 'Call RTC credentials issued', data);
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    return sendResponse(res, status, false, err?.message || 'Failed to issue call RTC credentials');
  }
});

export default router;
