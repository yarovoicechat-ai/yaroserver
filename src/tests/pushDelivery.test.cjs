const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const load = (relative, dependencies) => {
  const filename = path.resolve(__dirname, relative);
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, __dirname: path.dirname(filename),
    console, process: { env: {}, cwd: () => __dirname }, Buffer,
    require: name => {
      if (name in dependencies) return dependencies[name];
      if (['path', 'fs', 'crypto'].includes(name)) return require(name);
      throw new Error('Unexpected dependency: ' + name);
    },
  }, { filename });
  return module.exports;
};

test('FCM broadcast deduplicates and splits more than 500 recipients', async () => {
  const batches = [];
  const push = load('../utils/pushNotification.ts', {
    'firebase-admin': { apps: [{}], messaging: () => ({ sendEachForMulticast: async message => {
      batches.push(message);
      return { successCount: message.tokens.length, failureCount: 0, responses: [] };
    } }) },
  });
  const tokens = Array.from({ length: 1001 }, (_, index) => 'device-' + index);
  const result = await push.sendPushNotification([...tokens, 'device-0', ''], {
    title: 'System update', body: 'Hello', data: { type: 'system', action: 'open_system_messages' },
  });
  assert.deepEqual(batches.map(batch => batch.tokens.length), [500, 500, 1]);
  assert.equal(result.successCount, 1001);
  assert.equal(batches[0].data.action, 'open_system_messages');
  assert.equal(batches[0].data.type, 'system');
});

test('room opening records follower activity and delivers room navigation data', async () => {
  const activity = [], pushes = [];
  let filter;
  const follower = { _id: 'follower', fcmToken: 'device' };
  const service = load('../services/roomOpenNotification.service.ts', {
    mongoose: { Types: { ObjectId: { isValid: value => value === 'owner' } } },
    '../models/user.model': { User: {
      findById: () => ({ select: () => ({ lean: async () => ({ _id: 'owner', name: 'Host', blockedUsers: ['blocked'] }) }) }),
      find: query => { filter = query; return { select: () => ({ lean: () => ({ cursor: () => (async function* () { yield follower; })() }) }) }; },
    } },
    '../controllers/notificationController': { createNotification: async (...args) => activity.push(args) },
    '../utils/pushNotification': { sendPushNotification: async (...args) => pushes.push(args) },
  });
  await service.notifyRoomFollowers({ ownerId: 'owner', channelName: 'room-1', title: 'Music' });
  assert.deepEqual([...new Set(filter.$or[0].following.$in.map(String))], ['owner']);
  assert.equal(filter.blockedUsers.$ne, 'owner');
  assert.equal(filter._id.$nin[0], 'blocked');
  assert.equal(activity[0][0], 'follower');
  assert.equal(activity[0][3], 'event');
  assert.equal(pushes[0][1].data.roomId, 'room-1');
  assert.equal(pushes[0][1].data.action, 'open_room');
});

test('call and room tokens use bounded duration even with enormous balances', async () => {
 const calls=[];
 const {AgoraTokenService}=load('../services/agora/agoraToken.service.ts', {
 'agora-token': {RtcRole:{PUBLISHER:1}, RtcTokenBuilder:{buildTokenWithUid:(...args)=>{calls.push(args);return require('agora-token').RtcTokenBuilder.buildTokenWithUid(...args);}}},
 mongoose:{Types:{}}, '../../models/agoraProject.model':{}, '../../models/agoraConfig.model':{}, './agoraSecurity':{}, './agoraProject.service':{}
 });
 AgoraTokenService.resolveProject=async()=>({project:{appId:'a'.repeat(32),_id:'project'},certificate:'b'.repeat(32),configVersion:1});
 for(const minutes of [10,2e238,Infinity,NaN]) {
 const result=await AgoraTokenService.generateCallTokens('test',123,456,minutes);
 assert.ok(result.callerToken.length>20);assert.ok(result.hostToken.length>20);
 }
 await AgoraTokenService.generateRoomToken('room',123);
 for(const args of calls) {assert.equal(args[5],86400);assert.equal(args[6],86400);}
});


test('chat push is high-priority data-only on Android so the app supplies reply actions', async () => {
  let sent;
  const push = load('../utils/pushNotification.ts', { 'firebase-admin': { apps: [{}], messaging: () => ({ sendEachForMulticast: async message => { sent = message; return { successCount: 1, failureCount: 0, responses: [] }; } }) } });
  await push.sendPushNotification(['fake-test-token'], { title: 'Sender', body: 'Hello', data: { type: 'message', conversationId: 'conversation', messageId: 'message' } });
  assert.equal(sent.notification, undefined);
  assert.equal(sent.android.notification, undefined);
  assert.equal(sent.android.priority, 'high');
  assert.equal(sent.data.type, 'message');
  assert.equal(sent.data.messageId, 'message');
  assert.equal(sent.apns.payload.aps.alert.body, 'Hello');
});
