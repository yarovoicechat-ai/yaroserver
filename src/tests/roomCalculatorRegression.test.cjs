const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
function fixture() {
  let now = 1800000000000;
  const room = { channelName: 'canonical', ownerId: { _id: 'host', userId: 123 }, admins: ['moderator'] };
  const cache = new Map(), timers = new Set(), events = [];
  const redis = { get: async key => cache.get(key), setex: async (key, ttl, value) => cache.set(key, value) };
  const model = { findOne: () => ({ populate() { return this; }, lean: async () => room }) };
  const filename = path.resolve(__dirname, '../services/roomCalculator.service.ts');
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText;
  const module = { exports: {} };
  class Clock extends Date { static now() { return now; } }
  vm.runInNewContext(code, { module, exports: module.exports, Date: Clock, console,
    setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.add(timer); return timer; }, clearTimeout: timer => timers.delete(timer),
    require: name => {
      if (name === 'mongoose') return { Types: { ObjectId: { isValid: value => /^[a-f0-9]{24}$/i.test(value) } } };
      if (name === '../models/room.model') return { Room: model };
      if (name === '../configs/redisConfig') return redis;
      throw Error('Unexpected dependency ' + name);
    },
  }, { filename });
  return { service: module.exports.RoomCalculatorService, timers, events, clock: value => { now = value; },
    io: { to: channel => ({ emit: (event, state) => events.push({ channel, event, state }) }) } };
}
test('owner and root can start; viewers cannot start; duration is an integer within 1..60', async () => {
  const f = fixture();
  await assert.rejects(f.service.startCalculator('alias', { id: 'viewer' }, 'Test', 10), /Only the room host/);
  const state = await f.service.startCalculator('alias', { id: 'host', name: 'Host' }, '  Test  ', 16.9, f.io);
  assert.equal(state.durationMins, 16); assert.equal(state.theme, 'Test'); assert.equal(state.canonicalRoomId, 'canonical');
  const root = await f.service.startCalculator('alias', { id: 'root-id', role: 'superAdmin' }, 'Root', 200, f.io);
  assert.equal(root.durationMins, 60); assert.equal(f.timers.size, 1);
});
test('ordinary viewer cannot End a running activity, moderator can', async () => {
  const f = fixture(); await f.service.startCalculator('alias', { id: 'host' }, 'Test', 10, f.io);
  await assert.rejects(f.service.endCalculator('canonical', { id: 'viewer' }, f.io), /Only the room host/);
  assert.equal((await f.service.getCalculator('canonical')).status, 'active');
  const ended = await f.service.endCalculator('canonical', { id: 'moderator' }, f.io);
  assert.equal(ended.status, 'ended'); assert.equal(f.timers.size, 0);
});
test('gift allocation preserves exact totals and de-duplicates receiver IDs', async () => {
  const f = fixture(); await f.service.startCalculator('alias', { id: 'host' }, 'Test', 10, f.io);
  await f.service.recordGift('canonical', { userId: 'sender', name: 'Sender' }, [{ userId: 'a', name: 'A' }, { userId: 'a', name: 'A' }, { userId: 'b', name: 'B' }], 3, f.io);
  const state = await f.service.getCalculator('canonical');
  assert.equal(state.totalScore, 3); assert.equal(state.totalPeople, 3); assert.equal(state.topSupporter.score, 3);
  assert.equal(state.charmingMap.a.score + state.charmingMap.b.score, 3);
  assert.equal(state.topCharming.userId, 'a');
});
test('invalid or zero-value gifts never create points or phantom people', async () => {
  const f = fixture(); await f.service.startCalculator('alias', { id: 'host' }, 'Test', 10, f.io);
  for (const value of [0, -1, NaN, Infinity, 1.5]) await f.service.recordGift('canonical', { userId: 'sender' }, [{ userId: 'a' }], value, f.io);
  await f.service.recordGift('canonical', {}, [{ userId: 'a' }], 5, f.io);
  await f.service.recordGift('canonical', { userId: 'sender' }, [], 5, f.io);
  const state = await f.service.getCalculator('canonical'); assert.equal(state.totalScore, 0); assert.equal(state.totalPeople, 0);
});
test('gifts after countdown expiry end the session without increasing its score', async () => {
  const f = fixture(); const state = await f.service.startCalculator('alias', { id: 'host' }, 'Test', 1, f.io);
  f.clock(state.endsAt + 1);
  await f.service.recordGift('canonical', { userId: 'sender' }, [{ userId: 'a' }], 100, f.io);
  const ended = await f.service.getCalculator('canonical'); assert.equal(ended.status, 'ended'); assert.equal(ended.totalScore, 0);
});
test('start announcement is emitted once per room channel and results remain available after ending', async () => {
  const f = fixture(); await f.service.startCalculator('canonical', { id: 'host', name: 'Host' }, 'Test', 10, f.io);
  assert.equal(f.events.filter(event => event.event === 'voice_room:chat_message').length, 1);
  await f.service.endCalculator('canonical', { id: 'host' }, f.io);
  assert.equal((await f.service.getCalculator('canonical')).status, 'ended');
  assert.equal(f.events.filter(event => event.event === 'room:calculator:ended').length, 1);
});
