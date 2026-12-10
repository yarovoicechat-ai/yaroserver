import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  explicitRoomPowers,
  hasAnyOfficialPowerAccess,
  isRoomAllowedForPowers,
  normalizeAllowedRoomIds,
} from '../utils/roomOfficialPowers';
import { canEnterLockedRoom } from '../utils/roomLockAccess';

test('selected room scope allows powers and immunity only inside configured room IDs', () => {
  const account = {
    isGlobalRoomManager: false,
    officialPowers: {
      roomScope: 'selected',
      allowedRoomIds: ['room_10055', '20088'],
      canKickAnyUser: true,
      canMuteAnyUser: true,
      canGhostEntry: true,
      canBypassRoomLock: true,
      canGrantAssets: true,
      assetGrantMode: 'quota',
      ghostSettings: { stealthEnabled: true, hideEntryAndFrame: true },
    },
  };

  assert.deepEqual(normalizeAllowedRoomIds(['room_10055', '20088', '10055']), ['10055', '20088']);
  assert.equal(isRoomAllowedForPowers(account, ['10055']), true);
  assert.equal(isRoomAllowedForPowers(account, ['room_20088']), true);
  assert.equal(isRoomAllowedForPowers(account, ['99999']), false);

  const allowed = explicitRoomPowers(account, ['10055']);
  assert.equal(allowed.canKickAnyUser, true);
  assert.equal(allowed.canMuteAnyUser, true);
  assert.equal(allowed.canGhostEntry, true);
  assert.equal(allowed.canBypassRoomLock, true);
  assert.equal(allowed.hasRoomImmunity, true);
  assert.equal(allowed.ghostSettings.stealthEnabled, true);
  assert.equal(allowed.ghostSettings.hideEntryAndFrame, true);

  const denied = explicitRoomPowers(account, ['99999']);
  assert.equal(denied.canKickAnyUser, false);
  assert.equal(denied.canMuteAnyUser, false);
  assert.equal(denied.canGhostEntry, false);
  assert.equal(denied.canBypassRoomLock, false);
  assert.equal(denied.hasRoomImmunity, false);

  // User-level non-room permissions still apply so Me -> Power Manage opens
  assert.equal(denied.canGrantAssets, true);
  assert.equal(hasAnyOfficialPowerAccess(account), true);
});

test('locked room bypass follows scoped room power and full power rules', () => {
  const lockedRoom = { _id: 'roomdoc1', channelName: 'room_10055', ownerId: 'owner1', isLocked: true, pinHash: 'hash' };
  const otherLockedRoom = { _id: 'roomdoc2', channelName: 'room_99999', ownerId: 'owner2', isLocked: true, pinHash: 'hash' };

  const scopedUser = {
    officialPowers: {
      roomScope: 'selected',
      allowedRoomIds: ['10055'],
      canBypassRoomLock: true,
    },
  };
  const visitor = { _id: 'u1', id: 'u1', userId: '555' };

  const inAllowed = explicitRoomPowers(scopedUser, ['10055', 'room_10055', 'roomdoc1']);
  const inOther = explicitRoomPowers(scopedUser, ['99999', 'room_99999', 'roomdoc2']);

  assert.equal(canEnterLockedRoom(lockedRoom, visitor, null, inAllowed.isGlobalRoomManager, inAllowed.canBypassRoomLock), true);
  assert.equal(canEnterLockedRoom(otherLockedRoom, visitor, null, inOther.isGlobalRoomManager, inOther.canBypassRoomLock), false);

  const fullUser = { officialPowers: { isFullPower: true } };
  const fullPowers = explicitRoomPowers(fullUser, ['99999']);
  assert.equal(fullPowers.isFullPower, true);
  assert.equal(fullPowers.assetGrantMode, 'full');
  assert.equal(fullPowers.canManageVip, true);
  assert.equal(fullPowers.canBanUser, true);
  assert.equal(fullPowers.canBanDevice, true);
  assert.equal(fullPowers.canManageAdmins, true);
  assert.equal(fullPowers.canAssignRoomAdmin, true);
  assert.equal(fullPowers.hasRoomImmunity, true);
  assert.equal(canEnterLockedRoom(otherLockedRoom, visitor, null, fullPowers.isGlobalRoomManager, fullPowers.canBypassRoomLock), true);

  const partialMod = { officialPowers: { canBanDevice: true, canManageAdmins: true, canAssignRoomAdmin: true, roomScope: 'selected' as const, allowedRoomIds: ['10055'] } };
  assert.equal(hasAnyOfficialPowerAccess(partialMod), true);
  assert.equal(explicitRoomPowers(partialMod).canBanDevice, true);
  assert.equal(explicitRoomPowers(partialMod).canManageAdmins, true);
  assert.equal(explicitRoomPowers(partialMod, ['10055']).canAssignRoomAdmin, true);
  assert.equal(explicitRoomPowers(partialMod, ['99999']).canAssignRoomAdmin, false);

  const shorthandOfficialMod = { officialPowers: { canAssignRoomAdmin: true, roomScope: 'selected' as const, allowedRoomIds: ['10000086'] } };
  assert.equal(explicitRoomPowers(shorthandOfficialMod, ['1000000086']).canAssignRoomAdmin, true);
  assert.equal(explicitRoomPowers(shorthandOfficialMod, ['room_1000000086']).canAssignRoomAdmin, true);
});
