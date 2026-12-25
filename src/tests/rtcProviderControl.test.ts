import test from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { RtcProviderConfig } from '../models/rtcProviderConfig.model';
import { AuditLog } from '../models/auditLog.model';
import { AgoraProject } from '../models/agoraProject.model';
import {
  RtcMutualExclusionError,
  RtcProviderDisabledError,
  RtcProviderService,
} from '../services/rtcProvider.service';
import { switchRtcProvider } from '../controllers/rtcProvider.controller';
import { requireRoles } from '../middlewares/authorize.middleware';

// Helper to create a clean in-memory RtcProviderConfig stub backed by Mongoose model validation
function createConfigStore() {
  const adminId = new Types.ObjectId();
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
      agora: {
        status: 'HEALTHY',
        connectionStatus: 'Configured',
        appIdConfigured: true,
        appIdPreview: 'abcdef...1234',
        tokenServiceStatus: 'Operational',
        lastCheckedAt: null,
      },
      yaroRtc: {
        status: 'UNCONFIGURED',
        signalingStatus: 'Not Configured',
        sfuStatus: 'Not Configured',
        mediaStatus: 'Not Configured',
        turnStatus: 'Not Configured',
        lastCheckedAt: null,
      },
    },
    version: 1,
    lastSwitchedAt: null,
    lastSwitchedBy: null,
    lastSwitchReason: 'Initial',
  };
  const auditLogs: any[] = [];

  (RtcProviderConfig as any).findOne = async () => ({ ...state });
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
      if (k.startsWith('serviceScopes.')) {
        next.serviceScopes[k.split('.')[1]] = v;
      } else if (k.startsWith('health.')) {
        next.health[k.split('.')[1]] = v;
      } else {
        next[k] = v;
      }
    }
    if (update.$inc?.version) next.version += update.$inc.version;

    // Validate Mongoose schema mutual exclusion invariant
    const doc = new RtcProviderConfig(next);
    await doc.validate();

    state = next;
    return { ...state };
  };
  (AuditLog as any).create = async (entry: any) => {
    const saved = { _id: new Types.ObjectId(), ...entry, createdAt: new Date() };
    auditLogs.push(saved);
    return saved;
  };
  (AgoraProject as any).findOne = () => ({
    sort: () => ({
      select: () => ({
        lean: async () => ({
          _id: new Types.ObjectId(),
          appId: '1234567890abcdef1234567890abcdef',
          isEnabled: true,
        }),
      }),
    }),
  });

  process.env.AGORA_APP_ID = '1234567890abcdef1234567890abcdef';
  process.env.AGORA_APP_CERTIFICATE = 'fedcba0987654321fedcba0987654321';

  return {
    adminId: String(adminId),
    getState: () => state,
    getAuditLogs: () => auditLogs,
  };
}

test('1 & 2. Exclusive activation: Yaro RTC ON turns Agora OFF, and Agora ON turns Yaro RTC OFF', async () => {
  const store = createConfigStore();

  const res1 = await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Enable Yaro RTC',
  });
  assert.equal(res1.config.activeProvider, 'YARO_RTC');
  assert.equal(res1.config.yaroRtcEnabled, true);
  assert.equal(res1.config.agoraEnabled, false);

  const res2 = await RtcProviderService.switchProvider({
    targetProvider: 'AGORA',
    adminId: store.adminId,
    reason: 'Switch back to Agora',
  });
  assert.equal(res2.config.activeProvider, 'AGORA');
  assert.equal(res2.config.agoraEnabled, true);
  assert.equal(res2.config.yaroRtcEnabled, false);
  assert.equal(store.getAuditLogs().length, 2);
});

test('3. Both ON request is rejected with MutualExclusionError', async () => {
  const store = createConfigStore();
  await assert.rejects(
    () =>
      RtcProviderService.switchProvider({
        agoraEnabled: true,
        yaroRtcEnabled: true,
        adminId: store.adminId,
        reason: 'Invalid simultaneous activation',
      }),
    RtcMutualExclusionError
  );
  // Also verify Mongoose pre-validate rejects dual-enabled state directly
  const invalidDoc = new RtcProviderConfig({
    environment: 'production',
    activeProvider: 'AGORA',
    agoraEnabled: true,
    yaroRtcEnabled: true,
  });
  await assert.rejects(() => invalidDoc.validate(), /MUTUAL_EXCLUSION_VIOLATION/);
});

test('4. Both OFF disables RTC and rejects new sessions with RtcProviderDisabledError', async () => {
  const store = createConfigStore();
  const res = await RtcProviderService.switchProvider({
    targetProvider: 'NONE',
    adminId: store.adminId,
    reason: 'Maintenance window',
  });
  assert.equal(res.config.activeProvider, 'NONE');
  assert.equal(res.config.agoraEnabled, false);
  assert.equal(res.config.yaroRtcEnabled, false);

  await assert.rejects(
    () => RtcProviderService.resolveProviderForSession('voiceRooms', null),
    RtcProviderDisabledError
  );
});

test('5. Unauthorized admin role is rejected with HTTP 403', async () => {
  const middleware = requireRoles('owner', 'superAdmin', 'root');
  let statusCode = 0;
  let body: any = null;
  let nextCalled = false;

  const req: any = { user: { id: 'u1', role: 'operator' } };
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      body = payload;
      return this;
    },
  };

  middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
  assert.equal(body?.success, false);
});

test('6. Concurrent provider-switch requests serialize cleanly and maintain mutual exclusion', async () => {
  const store = createConfigStore();
  const [r1, r2, r3] = await Promise.all([
    RtcProviderService.switchProvider({ targetProvider: 'YARO_RTC', adminId: store.adminId, reason: 'Req 1' }),
    RtcProviderService.switchProvider({ targetProvider: 'AGORA', adminId: store.adminId, reason: 'Req 2' }),
    RtcProviderService.switchProvider({ targetProvider: 'YARO_RTC', adminId: store.adminId, reason: 'Req 3' }),
  ]);

  assert.ok(r1.config.version < r2.config.version && r2.config.version < r3.config.version);
  const finalState = store.getState();
  assert.equal(finalState.activeProvider, 'YARO_RTC');
  assert.notEqual(finalState.agoraEnabled, finalState.yaroRtcEnabled);
});

test('7. Active sessions remain on their original provider after global switch', async () => {
  const store = createConfigStore();
  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'New sessions to Yaro RTC',
  });

  // Existing session started on AGORA continues on AGORA
  const existing = await RtcProviderService.resolveProviderForSession('voiceCalls', 'AGORA');
  assert.equal(existing, 'AGORA');

  // New session gets YARO_RTC
  const fresh = await RtcProviderService.resolveProviderForSession('voiceCalls', null);
  assert.equal(fresh, 'YARO_RTC');
});

test('8. Persisted state survives restart (getOrCreateConfig reads stored provider)', async () => {
  const store = createConfigStore();
  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Persist before restart',
  });

  const reloaded = await RtcProviderService.getOrCreateConfig('production');
  assert.equal(reloaded.activeProvider, 'YARO_RTC');
  assert.equal(reloaded.yaroRtcEnabled, true);
  assert.equal(reloaded.agoraEnabled, false);
});

test('9. Health-check failure does not silently activate another provider', async () => {
  const store = createConfigStore();
  delete process.env.YARO_RTC_SIGNALING_URL;
  delete process.env.YARO_RTC_SFU_URL;
  delete process.env.YARO_RTC_MEDIA_URL;
  delete process.env.YARO_RTC_TURN_URL;

  await RtcProviderService.switchProvider({
    targetProvider: 'YARO_RTC',
    adminId: store.adminId,
    reason: 'Test health check isolation',
  });

  const checked = await RtcProviderService.runHealthCheck('YARO_RTC', 'production');
  assert.equal(checked.health.yaroRtc.status, 'UNCONFIGURED');
  // Active provider MUST remain YARO_RTC and never silently flip to AGORA
  assert.equal(checked.activeProvider, 'YARO_RTC');
  assert.equal(checked.yaroRtcEnabled, true);
  assert.equal(checked.agoraEnabled, false);
});

test('Controller rejects unconfirmed or reason-less switch requests', async () => {
  createConfigStore();
  let statusCode = 0;
  const req: any = { user: { id: new Types.ObjectId().toString(), role: 'owner' }, body: { targetProvider: 'YARO_RTC', confirmed: false }, headers: {} };
  const res: any = { status(c: number) { statusCode = c; return this; }, json() { return this; } };
  await switchRtcProvider(req, res);
  assert.equal(statusCode, 400);
});
