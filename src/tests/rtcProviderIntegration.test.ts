import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { RtcProviderConfig } from '../models/rtcProviderConfig.model';
import { AuditLog } from '../models/auditLog.model';
import { AgoraProject } from '../models/agoraProject.model';
import { AgoraTokenService } from '../services/agora/agoraToken.service';
import { encryptAgoraSecret } from '../services/agora/agoraSecurity';
import {
  RtcProviderDisabledError,
  RtcProviderMismatchError,
  RtcProviderService,
} from '../services/rtcProvider.service';
import { RtcSessionService } from '../services/yaroRtcSession.service';
import { requireRoles } from '../middlewares/authorize.middleware';

function setupIntegrationStore() {
  const adminId = new Types.ObjectId();
  const appId = '1234567890abcdef1234567890abcdef';
  const appCert = 'fedcba0987654321fedcba0987654321';
  process.env.AGORA_APP_ID = appId;
  process.env.AGORA_APP_CERTIFICATE = appCert;
  process.env.YARO_RTC_SIGNING_SECRET = 'test_yaro_rtc_signing_secret_123456';
  process.env.YARO_RTC_SIGNALING_URL = 'wss://rtc-signal.test.local:8443';
  process.env.YARO_RTC_SFU_URL = 'https://rtc-sfu.test.local:8443';
  process.env.YARO_RTC_MEDIA_URL = 'https://rtc-media.test.local:8443';
  process.env.YARO_RTC_TURN_URL = 'turn:turn.test.local:3478';

  const projectId = new Types.ObjectId();
  let state: any = {
    _id: new Types.ObjectId(),
    environment: 'production',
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
    health: {
      agora: { status: 'HEALTHY', appIdConfigured: true, lastCheckedAt: null },
      yaroRtc: { status: 'CONFIGURED', lastCheckedAt: null },
    },
    version: 1,
  };

  (RtcProviderConfig as any).findOne = async () => ({
    ...state,
    serviceScopes: { ...state.serviceScopes },
    health: { ...state.health },
  });
  (RtcProviderConfig as any).create = async (doc: any) => {
    state = { ...state, ...doc };
    return { ...state };
  };
  (RtcProviderConfig as any).findOneAndUpdate = async (filter: any, update: any) => {
    if (filter.version !== undefined && filter.version !== state.version) {
      return null;
    }
    const set = update.$set || {};
    const next = { ...state, serviceScopes: { ...state.serviceScopes }, health: { ...state.health } };
    for (const [k, v] of Object.entries(set)) {
      if (k.startsWith('serviceScopes.')) next.serviceScopes[k.split('.')[1]] = v;
      else if (k.startsWith('health.')) next.health[k.split('.')[1]] = v;
      else next[k] = v;
    }
    if (update.$inc?.version) next.version += update.$inc.version;
    const validated = new RtcProviderConfig(next);
    await validated.validate();
    state = next;
    return { ...state };
  };
  (AuditLog as any).create = async (entry: any) => ({ _id: new Types.ObjectId(), ...entry });

  const mockProject = {
    _id: projectId,
    appId,
    appCertificateEncrypted: encryptAgoraSecret(appCert),
    isEnabled: true,
    validationStatus: 'VALID',
  };
  (AgoraProject as any).findById = () => ({
    select: async () => mockProject,
  });
  (AgoraProject as any).findOne = () => ({
    sort: () => ({
      select: () => {
        const res: any = Promise.resolve(mockProject);
        res.lean = async () => mockProject;
        return res;
      },
    }),
  });
  const { AgoraProjectService } = require('../services/agora/agoraProject.service');
  AgoraProjectService.ensureActiveConfiguration = async () => ({
    activeProjectId: projectId,
    configVersion: 1,
  });

  return { adminId: String(adminId), getState: () => state };
}

test('1. Agora active -> new Agora room and call sessions issue real Agora tokens', async () => {
  setupIntegrationStore();
  const roomCreds: any = await RtcSessionService.issueRoomCredentials({
    roomId: 'room1',
    channelName: 'voiceroom_room1',
    userId: 'u1',
    agoraUid: 1001,
    isPublisher: true,
  });
  assert.equal(roomCreds.provider, 'AGORA');
  assert.ok(roomCreds.token && roomCreds.token.length > 20);

  const callCreds: any = await RtcSessionService.issueCallCredentials({
    callType: 'voiceCalls',
    channelName: 'call_1',
    callerUserId: 'u1',
    calleeUserId: 'u2',
    callerAgoraUid: 1001,
    calleeAgoraUid: 1002,
  });
  assert.equal(callCreds.provider, 'AGORA');
  assert.ok(callCreds.callerToken && callCreds.hostToken);
});

test('2 & 3. Yaro RTC active -> new Yaro RTC session issued & Agora token request rejected', async () => {
  const store = setupIntegrationStore();
  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Switch to Yaro RTC',
  });

  const roomCreds: any = await RtcSessionService.issueRoomCredentials({
    roomId: 'room2',
    channelName: 'voiceroom_room2',
    userId: 'u2',
    agoraUid: 2002,
    isPublisher: true,
  });
  assert.equal(roomCreds.provider, 'YARO_RTC');
  assert.equal(roomCreds.signalingUrl, 'wss://rtc-signal.test.local:8443');
  const decoded: any = jwt.verify(roomCreds.sessionToken, process.env.YARO_RTC_SIGNING_SECRET!);
  assert.equal(decoded.provider, 'YARO_RTC');
  assert.equal(decoded.roomId, 'room2');

  await assert.rejects(
    () => AgoraTokenService.generateRoomToken('room2', 2002, true),
    RtcProviderMismatchError
  );
  await assert.rejects(
    () => AgoraTokenService.generateCallTokens('call_2', 2001, 2002),
    RtcProviderMismatchError
  );
});

test('4. Existing Agora session survives switch to YARO_RTC and NONE', async () => {
  const store = setupIntegrationStore();
  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Switch to Yaro RTC',
  });

  const existingRoom: any = await RtcSessionService.issueRoomCredentials({
    roomId: 'legacy_room',
    channelName: 'voiceroom_legacy_room',
    userId: 'u1',
    agoraUid: 1001,
    isPublisher: true,
    existingSessionProvider: 'AGORA',
  });
  assert.equal(existingRoom.provider, 'AGORA');
  assert.ok(existingRoom.token);

  await RtcProviderService.switchProvider({
    targetProvider: 'NONE',
    adminId: store.adminId,
    reason: 'Maintenance',
  });
  const stillRunning: any = await RtcSessionService.issueRoomCredentials({
    roomId: 'legacy_room',
    channelName: 'voiceroom_legacy_room',
    userId: 'u1',
    agoraUid: 1001,
    isPublisher: true,
    existingSessionProvider: 'AGORA',
  });
  assert.equal(stillRunning.provider, 'AGORA');
});

test('5. NONE -> new session rejected with RtcProviderDisabledError', async () => {
  const store = setupIntegrationStore();
  await RtcProviderService.switchProvider({
    targetProvider: 'NONE',
    adminId: store.adminId,
    reason: 'Maintenance window',
  });

  await assert.rejects(
    () =>
      RtcSessionService.issueRoomCredentials({
        roomId: 'room_none',
        channelName: 'voiceroom_room_none',
        userId: 'u3',
        agoraUid: 3003,
        isPublisher: true,
      }),
    RtcProviderDisabledError
  );
});

test('6. Concurrent switches across simulated multi-instance version conflicts converge cleanly', async () => {
  const store = setupIntegrationStore();
  const origUpdate = (RtcProviderConfig as any).findOneAndUpdate;
  let injectedConflict = true;
  (RtcProviderConfig as any).findOneAndUpdate = async (filter: any, update: any, opts: any) => {
    if (injectedConflict) {
      injectedConflict = false;
      return null; // Simulate another server instance bumping version first
    }
    return origUpdate(filter, update, opts);
  };

  const res = await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Multi-instance retry test',
  });
  assert.equal(res.newProvider, 'YARO_RTC');
  assert.equal(store.getState().activeProvider, 'YARO_RTC');
});

test('7. Per-service scope routing (voiceRooms=YARO_RTC, voiceCalls=AGORA)', async () => {
  const store = setupIntegrationStore();
  await RtcProviderService.updateServiceScope({
    scope: 'voiceRooms',
    provider: 'YARO_RTC',
    perServiceEnabled: true,
    adminId: store.adminId,
    reason: 'Route rooms to Yaro RTC',
  });

  const roomCreds: any = await RtcSessionService.issueRoomCredentials({
    roomId: 'scoped_room',
    channelName: 'voiceroom_scoped_room',
    userId: 'u1',
    agoraUid: 1001,
    isPublisher: true,
  });
  const callCreds: any = await RtcSessionService.issueCallCredentials({
    callType: 'voiceCalls',
    channelName: 'scoped_call',
    callerUserId: 'u1',
    calleeUserId: 'u2',
    callerAgoraUid: 1001,
    calleeAgoraUid: 1002,
  });
  assert.equal(roomCreds.provider, 'YARO_RTC');
  assert.equal(callCreds.provider, 'AGORA');
});

test('8. Health-check failure returns UNHEALTHY without falling back to Agora', async () => {
  const store = setupIntegrationStore();
  process.env.YARO_RTC_SIGNALING_URL = 'http://127.0.0.1:59991';
  process.env.YARO_RTC_SFU_URL = 'http://127.0.0.1:59992';
  process.env.YARO_RTC_MEDIA_URL = 'http://127.0.0.1:59993';
  process.env.YARO_RTC_TURN_URL = 'turn:127.0.0.1:59994';

  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Test unreachable Yaro RTC',
  });

  const checked = await RtcProviderService.runHealthCheck('YARO_RTC', 'production');
  assert.equal(checked.health.yaroRtc.status, 'UNHEALTHY');
  assert.equal(checked.activeProvider, 'YARO_RTC');
  assert.equal(checked.agoraEnabled, false);
});

test('9. Unauthorized management API role rejected with HTTP 403', () => {
  const guard = requireRoles('owner', 'superAdmin', 'root');
  let status = 0;
  let nextCalled = false;
  guard({ user: { id: 'u1', role: 'admin' } } as any, {
    status(c: number) { status = c; return this; },
    json() { return this; },
  } as any, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(status, 403);
});

test('10. Yaro RTC JWT verifies issuer/audience/user/room binding, revocation, replay, and wss:// in prod', () => {
  const { YaroRtcSessionService, YaroRtcNotConfiguredError } = require('../services/yaroRtcSession.service');
  process.env.YARO_RTC_SIGNING_SECRET = 'test_yaro_rtc_signing_secret_123456';
  process.env.YARO_RTC_SIGNALING_URL = 'wss://rtc-signal.test.local:8443';
  process.env.YARO_RTC_SFU_URL = 'https://rtc-sfu.test.local:8443';
  process.env.YARO_RTC_MEDIA_URL = 'https://rtc-media.test.local:8443';

  const creds = YaroRtcSessionService.issueCredentials({
    scope: 'voiceRooms',
    roomId: 'r10',
    channelName: 'voiceroom_r10',
    userId: 'u10',
    role: 'publisher',
  });

  const verified = YaroRtcSessionService.verifySessionToken(creds.sessionToken, {
    expectedUserId: 'u10',
    expectedRoomId: 'r10',
    consumeReplay: true,
  });
  assert.equal(verified.iss, 'yaro-rtc-control');
  assert.equal(verified.aud, 'yaro-rtc-media');

  // Replay rejected
  assert.throws(
    () => YaroRtcSessionService.verifySessionToken(creds.sessionToken, { consumeReplay: true }),
    /replay detected/
  );

  // Revocation rejected
  YaroRtcSessionService.revokeSessionToken(verified.jti);
  assert.throws(
    () => YaroRtcSessionService.verifySessionToken(creds.sessionToken),
    /revoked/
  );

  // Production enforces wss://
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  process.env.YARO_RTC_SIGNALING_URL = 'ws://insecure.local:8443';
  try {
    assert.throws(
      () =>
        YaroRtcSessionService.issueCredentials({
          scope: 'voiceRooms',
          roomId: 'r10',
          channelName: 'voiceroom_r10',
          userId: 'u10',
          role: 'publisher',
        }),
      YaroRtcNotConfiguredError
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.YARO_RTC_SIGNALING_URL = 'wss://rtc-signal.test.local:8443';
  }
});

test('11. getClientAgoraConfig blocks Agora client config when YARO_RTC is active', async () => {
  const store = setupIntegrationStore();
  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Block client Agora config',
  });
  const { getClientAgoraConfig } = require('../controllers/agoraManagementController');
  let status = 0;
  let body: any = null;
  await getClientAgoraConfig({} as any, {
    status(c: number) { status = c; return this; },
    json(b: any) { body = b; return this; },
  } as any, () => {});
  assert.equal(status, 409);
  assert.equal(body?.code, 'RTC_PROVIDER_MISMATCH');
});

test('12. YaroRtcSessionService aligned contract includes appId, token, sessionToken, apiBaseUrl without secrets', () => {
  const { YaroRtcSessionService } = require('../services/yaroRtcSession.service');
  process.env.YARO_RTC_APP_ID = 'astitva_app_public_1';
  process.env.YARO_RTC_API_BASE_URL = 'https://api.rtc.astitvainnovation.in';
  process.env.YARO_RTC_SIGNALING_URL = 'wss://ws.rtc.astitvainnovation.in';
  process.env.YARO_RTC_SIGNING_SECRET = 'super_secret_must_never_leak';

  const pub = YaroRtcSessionService.getPublicClientConfig();
  assert.equal(pub.appId, 'astitva_app_public_1');
  assert.equal(pub.signalingUrl, 'wss://ws.rtc.astitvainnovation.in');
  assert.equal((pub as any).secret, undefined);

  const creds = YaroRtcSessionService.issueCredentials({
    scope: 'voiceCalls',
    roomId: 'call_12',
    channelName: 'call_12',
    userId: 'u_12',
    role: 'publisher',
  });
  assert.equal(creds.appId, 'astitva_app_public_1');
  assert.equal(creds.token, creds.sessionToken);
  assert.equal(creds.apiBaseUrl, 'https://api.rtc.astitvainnovation.in');
});

test('13. Staged Astitva call credentials issue sessionId, callerCredentials, calleeCredentials while global AGORA stays active', async () => {
  setupIntegrationStore();
  const { RtcSessionService } = require('../services/yaroRtcSession.service');
  const prevFetch = globalThis.fetch;
  process.env.ASTITVA_RTC_STAGED_ENABLED = 'true';
  process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS = 'proj_staged_1';
  process.env.ASTITVA_RTC_API_KEY = 'ast_test_secret_key_never_expose';
  process.env.YARO_RTC_APP_ID = 'ast_app_staged';
  process.env.YARO_RTC_API_BASE_URL = 'https://api.rtc.astitvainnovation.in';

  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.endsWith('/v1/tokens/rtc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      return {
        ok: true,
        status: 201,
        json: async () => ({ token: `ast_jwt_${body.uid}`, expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
      } as any;
    }
    if (u.endsWith('/v1/turn/credentials')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ iceServers: [{ urls: ['turn:turn.rtc.astitvainnovation.in:3478'] }] }),
      } as any;
    }
    throw new Error('Unexpected fetch URL: ' + u);
  }) as any;

  try {
    const res = await RtcSessionService.issueCallCredentials({
      callType: 'voiceCalls',
      channelName: 'call_staged_1',
      callerUserId: 'user_caller',
      calleeUserId: 'user_callee',
      callerAgoraUid: 1001,
      calleeAgoraUid: 1002,
      projectId: 'proj_staged_1',
      sessionExpiresAt: Date.now() + 60000,
    });
    assert.equal(res.provider, 'YARO_RTC');
    assert.ok(res.sessionId);
    assert.equal(res.appId, 'ast_app_staged');
    assert.equal(res.apiBaseUrl, 'https://api.rtc.astitvainnovation.in');
    assert.equal(res.callerCredentials.token, 'ast_jwt_user_caller');
    assert.equal(res.calleeCredentials.token, 'ast_jwt_user_callee');
    assert.equal(JSON.stringify(res).includes('ast_test_secret_key_never_expose'), false);
  } finally {
    globalThis.fetch = prevFetch;
    delete process.env.ASTITVA_RTC_STAGED_ENABLED;
    delete process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS;
    delete process.env.ASTITVA_RTC_API_KEY;
  }
});

test('14. Staged Astitva rejects invalid project/organization scope and expired sessions', async () => {
  setupIntegrationStore();
  const {
    RtcSessionService,
    YaroRtcAuthorizationError,
    YaroRtcSessionExpiredError,
  } = require('../services/yaroRtcSession.service');
  process.env.ASTITVA_RTC_STAGED_ENABLED = 'true';
  process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS = 'proj_allowed_only';

  try {
    await assert.rejects(
      () =>
        RtcSessionService.issueCallCredentials({
          callType: 'voiceCalls',
          channelName: 'call_bad_proj',
          callerUserId: 'u1',
          calleeUserId: 'u2',
          callerAgoraUid: 1001,
          calleeAgoraUid: 1002,
          projectId: 'proj_unauthorized',
        }),
      (err: any) => err instanceof YaroRtcAuthorizationError && err.statusCode === 403
    );

    await assert.rejects(
      () =>
        RtcSessionService.issueCallCredentials({
          callType: 'voiceCalls',
          channelName: 'call_expired',
          callerUserId: 'u1',
          calleeUserId: 'u2',
          callerAgoraUid: 1001,
          calleeAgoraUid: 1002,
          projectId: 'proj_allowed_only',
          sessionExpiresAt: Date.now() - 5000,
        }),
      (err: any) => err instanceof YaroRtcSessionExpiredError && err.statusCode === 401
    );

    await assert.rejects(
      () =>
        RtcSessionService.issueCallCredentials({
          callType: 'voiceCalls',
          channelName: 'call_self',
          callerUserId: 'u1',
          calleeUserId: 'u1',
          callerAgoraUid: 1001,
          calleeAgoraUid: 1001,
          projectId: 'proj_allowed_only',
        }),
      (err: any) => err.statusCode === 400
    );
  } finally {
    delete process.env.ASTITVA_RTC_STAGED_ENABLED;
    delete process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS;
  }
});

test('15. Token exchange failure throws YaroRtcNotConfiguredError without secret leak or Agora fallback', async () => {
  setupIntegrationStore();
  const { RtcSessionService, YaroRtcNotConfiguredError } = require('../services/yaroRtcSession.service');
  const prevFetch = globalThis.fetch;
  process.env.ASTITVA_RTC_STAGED_ENABLED = 'true';
  process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS = 'proj_staged_fail';
  process.env.ASTITVA_RTC_API_KEY = 'ast_secret_must_not_leak';
  process.env.YARO_RTC_API_BASE_URL = 'https://api.rtc.astitvainnovation.in';

  globalThis.fetch = (async () => ({
    ok: false,
    status: 401,
    text: async () => 'Invalid API key',
  })) as any;

  try {
    await assert.rejects(
      () =>
        RtcSessionService.issueCallCredentials({
          callType: 'voiceCalls',
          channelName: 'call_fail',
          callerUserId: 'u1',
          calleeUserId: 'u2',
          callerAgoraUid: 1001,
          calleeAgoraUid: 1002,
          projectId: 'proj_staged_fail',
        }),
      (err: any) =>
        err instanceof YaroRtcNotConfiguredError &&
        err.statusCode === 503 &&
        !String(err.message).includes('ast_secret_must_not_leak')
    );
  } finally {
    globalThis.fetch = prevFetch;
    delete process.env.ASTITVA_RTC_STAGED_ENABLED;
    delete process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS;
    delete process.env.ASTITVA_RTC_API_KEY;
  }
});

test('16. Non-staged user/project preserves global AGORA fallback regression', async () => {
  setupIntegrationStore();
  const { RtcSessionService } = require('../services/yaroRtcSession.service');
  process.env.ASTITVA_RTC_STAGED_ENABLED = 'true';
  process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS = 'proj_staged_only';

  try {
    const res = await RtcSessionService.issueCallCredentials({
      callType: 'voiceCalls',
      channelName: 'call_agora_default',
      callerUserId: 'u1',
      calleeUserId: 'u2',
      callerAgoraUid: 1001,
      calleeAgoraUid: 1002,
    });
    assert.equal(res.provider, 'AGORA');
    assert.ok(res.callerToken);
    assert.ok(res.hostToken);
  } finally {
    delete process.env.ASTITVA_RTC_STAGED_ENABLED;
    delete process.env.ASTITVA_RTC_ALLOWED_PROJECT_IDS;
  }
});

test('17. Staged Voice Room routes test host and test room participants to YARO_RTC consistently while global AGORA stays active', async () => {
  setupIntegrationStore();
  const { RtcSessionService } = require('../services/yaroRtcSession.service');
  const prevFetch = globalThis.fetch;
  process.env.ASTITVA_RTC_STAGED_ENABLED = 'true';
  process.env.ASTITVA_RTC_TEST_USER_IDS = 'host_test_1,participant_2';
  process.env.ASTITVA_RTC_TEST_ROOM_IDS = '100000026';
  process.env.ASTITVA_RTC_API_KEY = 'ast_room_key_secret';
  process.env.YARO_RTC_APP_ID = 'dd81e23cfc781e40a88a51e4e7c04644';
  process.env.YARO_RTC_API_BASE_URL = 'https://api.rtc.astitvainnovation.in';

  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.endsWith('/v1/tokens/rtc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      return {
        ok: true,
        status: 201,
        json: async () => ({ token: `ast_room_${body.uid}_${body.role}`, expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
      } as any;
    }
    if (u.endsWith('/v1/turn/credentials')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ iceServers: [{ urls: ['turn:turn.rtc.astitvainnovation.in:3478?transport=udp'] }] }),
      } as any;
    }
    throw new Error('Unexpected fetch: ' + u);
  }) as any;

  try {
    // 1. Host opens test room -> resolves to YARO_RTC publisher
    const hostCreds = await RtcSessionService.issueRoomCredentials({
      roomId: '100000026',
      channelName: 'voiceroom_100000026',
      userId: 'host_test_1',
      agoraUid: 1001,
      isPublisher: true,
      roomOwnerId: 'host_test_1',
    });
    assert.equal(hostCreds.provider, 'YARO_RTC');
    assert.equal(hostCreds.token, 'ast_room_host_test_1_publisher');

    // 2. Participant joins same room (with persisted existingSessionProvider='YARO_RTC') -> inherits YARO_RTC subscriber
    const participantCreds = await RtcSessionService.issueRoomCredentials({
      roomId: '100000026',
      channelName: 'voiceroom_100000026',
      userId: 'participant_2',
      agoraUid: 1002,
      isPublisher: false,
      existingSessionProvider: hostCreds.provider,
      roomOwnerId: 'host_test_1',
    });
    assert.equal(participantCreds.provider, 'YARO_RTC');
    assert.equal(participantCreds.token, 'ast_room_participant_2_subscriber');

    // 3. Non-test user even in test room -> stays on AGORA
    const customerInTestRoom = await RtcSessionService.issueRoomCredentials({
      roomId: '100000026',
      channelName: 'voiceroom_100000026',
      userId: 'customer_9',
      agoraUid: 1009,
      isPublisher: false,
      existingSessionProvider: hostCreds.provider,
      roomOwnerId: 'host_test_1',
    });
    assert.equal(customerInTestRoom.provider, 'AGORA');

    // 4. Non-test user in non-test room -> falls back to AGORA
    const regularRoomCreds = await RtcSessionService.issueRoomCredentials({
      roomId: '999999999',
      channelName: 'voiceroom_999999999',
      userId: 'regular_user_9',
      agoraUid: 1009,
      isPublisher: true,
      roomOwnerId: 'regular_user_9',
    });
    assert.equal(regularRoomCreds.provider, 'AGORA');
    assert.ok(regularRoomCreds.token);

    // 4. Live Streaming remains strictly on AGORA
    const liveProvider = await RtcSessionService.assertLiveStreamingProvider(null);
    assert.equal(liveProvider, 'AGORA');
  } finally {
    globalThis.fetch = prevFetch;
    delete process.env.ASTITVA_RTC_STAGED_ENABLED;
    delete process.env.ASTITVA_RTC_TEST_USER_IDS;
    delete process.env.ASTITVA_RTC_TEST_ROOM_IDS;
    delete process.env.ASTITVA_RTC_API_KEY;
  }
});

test('18. Pilot routing overrides stale room.rtcProvider=AGORA when staged pilot ignores persisted provider', async () => {
  setupIntegrationStore();
  const { RtcSessionService } = require('../services/yaroRtcSession.service');
  const prevFetch = globalThis.fetch;
  process.env.ASTITVA_RTC_STAGED_ENABLED = 'true';
  process.env.ASTITVA_RTC_TEST_USER_IDS = '6b09bbbc7d4d0a0c2d821326,6b0b35fe7d4d0a0c2d8cfba9';
  process.env.ASTITVA_RTC_TEST_ROOM_IDS = '1002';
  process.env.ASTITVA_RTC_API_KEY = 'ast_pilot_key';
  process.env.YARO_RTC_APP_ID = 'dd81e23cfc781e40a88a51e4e7c04644';
  process.env.YARO_RTC_API_BASE_URL = 'https://api.rtc.astitvainnovation.in';

  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.endsWith('/v1/tokens/rtc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      return {
        ok: true,
        status: 201,
        json: async () => ({ token: `ast_${body.uid}_${body.role}`, expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
      } as any;
    }
    if (u.endsWith('/v1/turn/credentials')) {
      return { ok: true, status: 200, json: async () => ({ iceServers: [] }) } as any;
    }
    throw new Error('Unexpected fetch: ' + u);
  }) as any;

  try {
    // voiceClubController passes existingSessionProvider=null when ASTITVA_RTC_STAGED_ENABLED==='true'
    const isStagedPilot = process.env.ASTITVA_RTC_STAGED_ENABLED === 'true';
    const stalePersistedProvider = 'AGORA';
    const hostRes = await RtcSessionService.issueRoomCredentials({
      roomId: '1002',
      channelName: 'voiceroom_1002',
      userId: '6b09bbbc7d4d0a0c2d821326',
      agoraUid: 1002,
      isPublisher: true,
      existingSessionProvider: isStagedPilot ? null : stalePersistedProvider,
      roomOwnerId: '6b09bbbc7d4d0a0c2d821326',
    });
    assert.equal(hostRes.provider, 'YARO_RTC');

    const partRes = await RtcSessionService.issueRoomCredentials({
      roomId: '1002',
      channelName: 'voiceroom_1002',
      userId: '6b0b35fe7d4d0a0c2d8cfba9',
      agoraUid: 1000000427,
      isPublisher: false,
      existingSessionProvider: isStagedPilot ? null : stalePersistedProvider,
      roomOwnerId: '6b09bbbc7d4d0a0c2d821326',
    });
    assert.equal(partRes.provider, 'YARO_RTC');

    // Pilot users in another room still get AGORA
    const otherRoom = await RtcSessionService.issueRoomCredentials({
      roomId: '100000026',
      channelName: 'voiceroom_100000026',
      userId: '6b09bbbc7d4d0a0c2d821326',
      agoraUid: 1002,
      isPublisher: true,
      existingSessionProvider: null,
      roomOwnerId: '6b09bbbc7d4d0a0c2d821326',
    });
    assert.equal(otherRoom.provider, 'AGORA');
  } finally {
    globalThis.fetch = prevFetch;
    delete process.env.ASTITVA_RTC_STAGED_ENABLED;
    delete process.env.ASTITVA_RTC_TEST_USER_IDS;
    delete process.env.ASTITVA_RTC_TEST_ROOM_IDS;
    delete process.env.ASTITVA_RTC_API_KEY;
  }
});

test('19. All Voice Rooms and non-pilot users resolve to YARO_RTC when voiceRooms=YARO_RTC without pilot env vars', async () => {
  await RtcProviderService.resetCircuitBreaker('production');
  (RtcProviderConfig as any).findOne = async () => ({
    environment: 'production',
    activeProvider: 'AGORA',
    agoraEnabled: true,
    yaroRtcEnabled: false,
    perServiceEnabled: true,
    serviceScopes: { voiceCalls: 'AGORA', videoCalls: 'AGORA', voiceRooms: 'YARO_RTC', liveStreaming: 'AGORA' },
    version: 1,
  });

  const prevFetch = globalThis.fetch;
  process.env.ASTITVA_RTC_API_KEY = 'ast_test_all_rooms_key';
  globalThis.fetch = (async (url: any) => {
    if (String(url).includes('/v1/tokens/rtc')) {
      return { ok: true, status: 201, json: async () => ({ token: 'ast-all-rooms-jwt', expiresAt: new Date(Date.now() + 3600_000).toISOString() }) } as any;
    }
    return { ok: true, status: 201, json: async () => ({ iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] }) } as any;
  }) as any;

  try {
    for (const [roomId, userId] of [
      ['100000023', 'non_pilot_user_1'],
      ['100000099', 'non_pilot_host_2'],
      ['100000999', 'new_room_participant_3'],
    ]) {
      const creds = await RtcSessionService.issueRoomCredentials({
        roomId,
        channelName: `voiceroom_${roomId}`,
        userId,
        agoraUid: 555123,
        isPublisher: true,
        existingSessionProvider: null,
      });
      assert.equal(creds.provider, 'YARO_RTC');
    }

    // Existing active AGORA session completes on AGORA
    const activeAgora = await RtcSessionService.issueRoomCredentials({
      roomId: '100000055',
      channelName: 'voiceroom_100000055',
      userId: 'legacy_host_1',
      agoraUid: 777111,
      isPublisher: true,
      existingSessionProvider: 'AGORA',
    });
    assert.equal(activeAgora.provider, 'AGORA');
  } finally {
    globalThis.fetch = prevFetch;
    delete process.env.ASTITVA_RTC_API_KEY;
  }
});

test('20. Live Streaming remains AGORA and getClientAgoraConfig stays HTTP 200 when voiceRooms=YARO_RTC', async () => {
  await RtcProviderService.resetCircuitBreaker('production');
  (RtcProviderConfig as any).findOne = async () => ({
    environment: 'production',
    activeProvider: 'AGORA',
    agoraEnabled: true,
    yaroRtcEnabled: false,
    perServiceEnabled: true,
    serviceScopes: { voiceCalls: 'AGORA', videoCalls: 'AGORA', voiceRooms: 'YARO_RTC', liveStreaming: 'AGORA' },
    version: 1,
  });

  const liveProvider = await RtcSessionService.assertLiveStreamingProvider(null);
  assert.equal(liveProvider, 'AGORA');

  const { getClientAgoraConfig } = await import('../controllers/agoraManagementController');
  const { AgoraTokenService } = await import('../services/agora/agoraToken.service');
  const prevResolve = AgoraTokenService.resolveProject;
  AgoraTokenService.resolveProject = async () => ({
    project: { _id: 'proj_1', appId: '8806cba8ba6c4afa8e3baa41d4388b28', environment: 'production' } as any,
    certificate: 'cert_test',
    configVersion: 1,
  });

  let statusCode = 0;
  let body: any = null;
  try {
    await getClientAgoraConfig({} as any, {
      status: (c: number) => {
        statusCode = c;
        return { json: (b: any) => { body = b; return b; } };
      },
    } as any, (() => {}) as any);
    assert.equal(statusCode, 200);
    assert.equal(body?.data?.appId, '8806cba8ba6c4afa8e3baa41d4388b28');
  } finally {
    AgoraTokenService.resolveProject = prevResolve;
  }
});

test('21. Circuit breaker falls back to AGORA after 3 failures and recovers to YARO_RTC', async () => {
  await RtcProviderService.resetCircuitBreaker('production');
  (RtcProviderConfig as any).findOne = async () => ({
    environment: 'production',
    activeProvider: 'AGORA',
    agoraEnabled: true,
    yaroRtcEnabled: false,
    perServiceEnabled: true,
    serviceScopes: { voiceCalls: 'AGORA', videoCalls: 'AGORA', voiceRooms: 'YARO_RTC', liveStreaming: 'AGORA' },
    version: 1,
  });

  await RtcProviderService.recordYaroRtcFailure('probe 1 failed', 'production');
  await RtcProviderService.recordYaroRtcFailure('probe 2 failed', 'production');
  assert.equal(await RtcProviderService.resolveProviderForSession('voiceRooms', null, 'production'), 'YARO_RTC');

  await RtcProviderService.recordYaroRtcFailure('probe 3 failed', 'production');
  assert.equal(await RtcProviderService.resolveProviderForSession('voiceRooms', null, 'production'), 'AGORA');

  await RtcProviderService.recordYaroRtcSuccess('production', 'Recovered');
  assert.equal(await RtcProviderService.resolveProviderForSession('voiceRooms', null, 'production'), 'YARO_RTC');
});

test('22. Global Live Streaming resolves to YARO_RTC for any user and falls back to AGORA on circuit-breaker trip', async () => {
  await RtcProviderService.resetCircuitBreaker('production');
  (RtcProviderConfig as any).findOne = async () => ({
    environment: 'production',
    activeProvider: 'AGORA',
    agoraEnabled: true,
    yaroRtcEnabled: false,
    perServiceEnabled: true,
    serviceScopes: { voiceCalls: 'AGORA', videoCalls: 'AGORA', voiceRooms: 'YARO_RTC', liveStreaming: 'YARO_RTC' },
    version: 1,
  });

  // Any non-pilot user gets YARO_RTC for new Live Streams
  assert.equal(await RtcSessionService.assertLiveStreamingProvider(null, 'any_user_999'), 'YARO_RTC');
  // Existing active AGORA stream stays on AGORA
  assert.equal(await RtcSessionService.assertLiveStreamingProvider('AGORA', 'any_user_999'), 'AGORA');

  // 3 failures trip circuit breaker -> automatic emergency Agora fallback for new streams
  await RtcProviderService.recordYaroRtcFailure('live sfu 1', 'production');
  await RtcProviderService.recordYaroRtcFailure('live sfu 2', 'production');
  await RtcProviderService.recordYaroRtcFailure('live sfu 3', 'production');
  assert.equal(await RtcSessionService.assertLiveStreamingProvider(null, 'any_user_999'), 'AGORA');

  // Recovery restores YARO_RTC
  await RtcProviderService.recordYaroRtcSuccess('production', 'Live SFU recovered');
  assert.equal(await RtcSessionService.assertLiveStreamingProvider(null, 'any_user_999'), 'YARO_RTC');
});



