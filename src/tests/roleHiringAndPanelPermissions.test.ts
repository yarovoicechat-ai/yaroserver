import test from 'node:test';
import assert from 'node:assert/strict';
import { canActorHireRole, getAllowedHireRoles } from '../utils/roleHiringRules';
import { isRouteAllowed } from '../configs/rbacMatrix';
import { getRoleRank } from '../utils/roleHierarchyRank';

test('strict hiring hierarchy forbids same-post or higher-post hiring across all roles', () => {
  const allRoles = [
    'owner',
    'operator',
    'countryManager',
    'stateManager',
    'superAdmin',
    'admin',
    'bdLeader',
    'bd',
    'agency',
    'coinSeller',
    'customerSupport',
    'host',
    'user',
  ];

  // No role can ever hire its own post
  for (const role of allRoles) {
    assert.equal(
      canActorHireRole(role, role),
      false,
      `${role} must NEVER be able to hire same post (${role})`
    );
  }

  // Country Manager cannot hire Country Manager, Operator, or Owner, but can hire State Manager & below
  assert.equal(canActorHireRole('countryManager', 'countryManager'), false);
  assert.equal(canActorHireRole('country-manager', 'country-manager'), false);
  assert.equal(canActorHireRole('countryManager', 'operator'), false);
  assert.equal(canActorHireRole('countryManager', 'owner'), false);
  assert.equal(canActorHireRole('countryManager', 'stateManager'), true);
  assert.equal(canActorHireRole('countryManager', 'admin'), true);

  // Admin cannot hire Admin, Super Admin, Country Manager, State Manager, or Operator
  assert.equal(canActorHireRole('admin', 'admin'), false);
  assert.equal(canActorHireRole('admin', 'superAdmin'), false);
  assert.equal(canActorHireRole('admin', 'countryManager'), false);
  assert.equal(canActorHireRole('admin', 'bdLeader'), true);

  // Super Admin cannot hire Super Admin or Country Manager
  assert.equal(canActorHireRole('superAdmin', 'superAdmin'), false);
  assert.equal(canActorHireRole('superAdmin', 'countryManager'), false);
  assert.equal(canActorHireRole('superAdmin', 'admin'), true);

  // Customer Support / Coin Seller / Host cannot hire anyone
  assert.deepEqual(getAllowedHireRoles('customerSupport'), []);
  assert.deepEqual(getAllowedHireRoles('coinSeller'), []);
  assert.deepEqual(getAllowedHireRoles('host'), []);
});

test('Official ID Powers are Owner-only and Bans are Owner/Operator-only in RBAC', () => {
  assert.equal(isRouteAllowed('owner', '/official-id-powers'), true);
  assert.equal(isRouteAllowed('operator', '/official-id-powers'), false);
  assert.equal(isRouteAllowed('superAdmin', '/official-id-powers'), false);
  assert.equal(isRouteAllowed('countryManager', '/official-id-powers'), false);
  assert.equal(isRouteAllowed('admin', '/official-id-powers'), false);

  for (const banRoute of ['/bans/id', '/bans/device', '/bans/users', '/bans/history']) {
    assert.equal(isRouteAllowed('owner', banRoute), true);
    assert.equal(isRouteAllowed('operator', banRoute), true);
    assert.equal(isRouteAllowed('superAdmin', banRoute), false);
    assert.equal(isRouteAllowed('countryManager', banRoute), false);
    assert.equal(isRouteAllowed('stateManager', banRoute), false);
    assert.equal(isRouteAllowed('admin', banRoute), false);
  }

  // Same-post route guards
  assert.equal(isRouteAllowed('admin', '/admins/create'), false);
  assert.equal(isRouteAllowed('superAdmin', '/super-admins/create'), false);
  assert.equal(isRouteAllowed('super-admin', '/super-admins/create'), false);
  assert.equal(isRouteAllowed('countryManager', '/country-managers/create'), false);
  assert.equal(isRouteAllowed('country-manager', '/country-managers/create'), false);

  // Scoped panel options: Super Admin / Admin / Country Manager must not see Owner/Operator system tools or User Refer & Earn
  for (const restricted of ['/app-releases', '/screen-security', '/tasks', '/settings', '/logs', '/owner', '/referrals']) {
    assert.equal(isRouteAllowed('superAdmin', restricted), false, `superAdmin must not access ${restricted}`);
    assert.equal(isRouteAllowed('super-admin', restricted), false, `super-admin must not access ${restricted}`);
    assert.equal(isRouteAllowed('admin', restricted), false, `admin must not access ${restricted}`);
    assert.equal(isRouteAllowed('countryManager', restricted), false, `countryManager must not access ${restricted}`);
  }

  // Staff referral links remain accessible to hierarchy roles
  for (const role of ['countryManager', 'stateManager', 'superAdmin', 'admin', 'bdLeader', 'bd', 'agency']) {
    assert.equal(isRouteAllowed(role, '/referrals/links'), true, `${role} should access /referrals/links`);
  }

  // Country Managers & State Managers rank above Super Admin & Admin and below Operator
  assert.ok(getRoleRank('owner') > getRoleRank('operator'));
  assert.ok(getRoleRank('operator') > getRoleRank('countryManager'));
  assert.ok(getRoleRank('countryManager') > getRoleRank('stateManager'));
  assert.ok(getRoleRank('stateManager') > getRoleRank('superAdmin'));
  assert.ok(getRoleRank('superAdmin') > getRoleRank('admin'));
});
