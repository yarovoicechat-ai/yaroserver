import { Router, Response } from 'express';
import { AuthRequest, verifyToken } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import { RtcSessionService } from '../services/yaroRtcSession.service';

const router = Router();
router.use(verifyToken as any);

router.post('/session/call-credentials', async (req: AuthRequest, res: Response) => {
  try {
    const callerUserId = String(req.user?.id || req.user?._id || '');
    const {
      callType,
      channelName,
      calleeUserId,
      callerAgoraUid,
      calleeAgoraUid,
      existingSessionProvider,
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
    });

    return sendResponse(res, 200, true, 'Call RTC credentials issued', data);
  } catch (err: any) {
    const status = Number(err?.statusCode) || 500;
    return sendResponse(res, status, false, err?.message || 'Failed to issue call RTC credentials');
  }
});

export default router;
