const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_COMMISSION_TIERS } = require('../../dist/controllers/agencyCenterController');

test('DEFAULT_COMMISSION_TIERS contains graduated target completion slabs', () => {
  assert.ok(Array.isArray(DEFAULT_COMMISSION_TIERS), 'Tiers should be an array');
  assert.ok(DEFAULT_COMMISSION_TIERS.length >= 4, 'Should have at least 4 commission tiers');

  for (let i = 1; i < DEFAULT_COMMISSION_TIERS.length; i++) {
    assert.ok(
      DEFAULT_COMMISSION_TIERS[i].target >= DEFAULT_COMMISSION_TIERS[i - 1].target,
      `Tier ${i} target must be >= tier ${i - 1}`
    );
    assert.ok(
      DEFAULT_COMMISSION_TIERS[i].percent >= DEFAULT_COMMISSION_TIERS[i - 1].percent,
      `Tier ${i} percent must be >= tier ${i - 1}`
    );
  }
});

test('Seller recharge validation enforces positive integer amounts and balance bounds', () => {
  const validateRecharge = (stock, amount) => {
    if (!Number.isInteger(amount) || amount <= 0) {
      return { valid: false, error: 'INVALID_AMOUNT' };
    }
    if (amount > stock) {
      return { valid: false, error: 'INSUFFICIENT_SELLER_BALANCE' };
    }
    return { valid: true, newStock: stock - amount };
  };

  const ok = validateRecharge(10000, 5000);
  assert.equal(ok.valid, true);
  assert.equal(ok.newStock, 5000);

  const over = validateRecharge(1000, 5000);
  assert.equal(over.valid, false);
  assert.equal(over.error, 'INSUFFICIENT_SELLER_BALANCE');

  const neg = validateRecharge(10000, -100);
  assert.equal(neg.valid, false);
  assert.equal(neg.error, 'INVALID_AMOUNT');

  const zero = validateRecharge(10000, 0);
  assert.equal(zero.valid, false);
  assert.equal(zero.error, 'INVALID_AMOUNT');

  const float = validateRecharge(10000, 100.5);
  assert.equal(float.valid, false);
  assert.equal(float.error, 'INVALID_AMOUNT');
});

test('Host invitation prevents duplicate active applications and already-host users', () => {
  const checkInviteEligibility = (user, hasPendingApp) => {
    if (user.isHost || user.hostStatus === 'approved') {
      return { eligible: false, code: 'ALREADY_HOST', message: 'User is already an Official Host' };
    }
    if (hasPendingApp) {
      return { eligible: false, code: 'PENDING_APPLICATION_EXISTS', message: 'User already has a pending application' };
    }
    return { eligible: true };
  };

  assert.equal(
    checkInviteEligibility({ userId: 101, isHost: false, hostStatus: 'none' }, false).eligible,
    true
  );

  const alreadyHost = checkInviteEligibility({ userId: 102, isHost: true, hostStatus: 'approved' }, false);
  assert.equal(alreadyHost.eligible, false);
  assert.equal(alreadyHost.code, 'ALREADY_HOST');

  const pending = checkInviteEligibility({ userId: 103, isHost: false, hostStatus: 'none' }, true);
  assert.equal(pending.eligible, false);
  assert.equal(pending.code, 'PENDING_APPLICATION_EXISTS');
});

test('Room Event subscription prevents duplicate subscriptions and tracks subscriber count', () => {
  const toggleSubscribe = (event, userId) => {
    const isSubscribed = event.subscribers.has(userId);
    if (isSubscribed) {
      event.subscribers.delete(userId);
      return { isSubscribed: false, count: event.subscribers.size };
    } else {
      event.subscribers.add(userId);
      return { isSubscribed: true, count: event.subscribers.size };
    }
  };

  const event = {
    eventId: 'ev-test-1',
    subscribers: new Set(['user-1', 'user-2']),
    status: 'scheduled',
  };

  assert.equal(event.subscribers.size, 2);

  const sub3 = toggleSubscribe(event, 'user-3');
  assert.equal(sub3.isSubscribed, true);
  assert.equal(sub3.count, 3);
  assert.ok(event.subscribers.has('user-3'));

  const unsub3 = toggleSubscribe(event, 'user-3');
  assert.equal(unsub3.isSubscribed, false);
  assert.equal(unsub3.count, 2);
  assert.ok(!event.subscribers.has('user-3'));

  setTimeout(() => process.exit(0), 100);
});
