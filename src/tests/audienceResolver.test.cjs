const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAudienceQuery,
  normalizeRoleValue,
  normalizeTargetType,
  ALL_STAFF_ROLES,
} = require('../../dist/utils/audienceResolver');

test('normalizeRoleValue resolves aliases and exact enum names', () => {
  assert.equal(normalizeRoleValue('coin-seller'), 'coinSeller');
  assert.equal(normalizeRoleValue('seller'), 'coinSeller');
  assert.equal(normalizeRoleValue('super-admin'), 'superAdmin');
  assert.equal(normalizeRoleValue('bd-leader'), 'bdLeader');
  assert.equal(normalizeRoleValue('customer-service'), 'customerSupport');
  assert.equal(normalizeRoleValue('host'), 'host');
  assert.equal(normalizeRoleValue('user'), 'user');
  assert.equal(normalizeRoleValue('unknown_xyz'), null);
});

test('normalizeTargetType maps legacy and modern target names', () => {
  assert.equal(normalizeTargetType('all'), 'all_everyone');
  assert.equal(normalizeTargetType('all_users'), 'all_users');
  assert.equal(normalizeTargetType('hosts'), 'all_hosts');
  assert.equal(normalizeTargetType('staff'), 'all_staff');
  assert.equal(normalizeTargetType('vip'), 'vip_users');
  assert.equal(normalizeTargetType('specific_roles'), 'specific_roles');
  assert.equal(normalizeTargetType('specific_users'), 'specific_users');
});

test('buildAudienceQuery excludes banned and fake accounts by default', () => {
  const res = buildAudienceQuery({ targetType: 'all_users' });
  assert.equal(res.targetType, 'all_users');
  assert.deepEqual(res.normalizedRoles, ['user']);
  const str = JSON.stringify(res.query);
  assert.match(str, /isDeleted/);
  assert.match(str, /isBanned/);
  assert.match(str, /isFake/);
  assert.match(str, /"role":"user"/);
});

test('buildAudienceQuery handles all_staff and specific_roles safely', () => {
  const staffRes = buildAudienceQuery({ targetType: 'all_staff' });
  assert.equal(staffRes.normalizedRoles.length, ALL_STAFF_ROLES.length);
  assert.ok(staffRes.normalizedRoles.includes('admin'));
  assert.ok(staffRes.normalizedRoles.includes('agency'));
  assert.ok(staffRes.normalizedRoles.includes('coinSeller'));

  // Empty specific_roles must never accidentally match all users
  const emptyRoles = buildAudienceQuery({ targetType: 'specific_roles', roles: [] });
  assert.match(JSON.stringify(emptyRoles.query), /"_id":\{"\$in":\[\]\}/);

  // Multiple roles
  const multi = buildAudienceQuery({
    targetType: 'specific_roles',
    roles: ['agency', 'bd', 'coin-seller'],
  });
  assert.deepEqual(multi.normalizedRoles, ['agency', 'bd', 'coinSeller']);
});

test('buildAudienceQuery handles all_hosts including hostTypes users', () => {
  const hostRes = buildAudienceQuery({ targetType: 'all_hosts' });
  const str = JSON.stringify(hostRes.query);
  assert.match(str, /"role":"host"/);
  assert.match(str, /hostTypes\.0/);
});

test('buildAudienceQuery parses numeric and string specific_users safely', () => {
  const res = buildAudienceQuery({
    targetType: 'specific_users',
    userIds: ['10000001', '10000002', 'YARO99'],
  });
  const str = JSON.stringify(res.query);
  assert.match(str, /10000001/);
  assert.match(str, /10000002/);
  assert.match(str, /YARO99/);
});
