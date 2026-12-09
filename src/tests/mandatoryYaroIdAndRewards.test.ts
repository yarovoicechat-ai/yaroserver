import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import mongoose from 'mongoose';
import redis from '../configs/redisConfig';
import { isYaroIdMandatoryRole } from '../utils/appRoleService';
import { buildRoleApprovalRewardSpec, grantRoleApprovalRewards, isCosmeticExpired } from '../utils/roleApprovalRewards';
import { roomUserCosmetics } from '../utils/roomUserCosmetics';
import { INITIAL_EMOJIS } from '../data/initialEmojis';

test('Yaro ID is mandatory across all recruitment and request roles', () => {
  const roles = [
    'country-manager',
    'countryManager',
    'state-manager',
    'stateManager',
    'super-admin',
    'superAdmin',
    'admin',
    'operator',
    'bd-leader',
    'bdLeader',
    'bd',
    'agency',
    'host',
    'seller',
    'coinSeller',
    'customer-service',
    'customerSupport',
    'teamLeader',
  ];

  for (const role of roles) {
    assert.equal(isYaroIdMandatoryRole(role), true, `Expected Yaro ID mandatory for ${role}`);
  }
  assert.equal(isYaroIdMandatoryRole(''), false);
});

test('Role approval reward specs map distinct role-matched Frames and Tags', () => {
  const roles = [
    'countryManager',
    'stateManager',
    'superAdmin',
    'admin',
    'operator',
    'bdLeader',
    'bd',
    'agency',
    'host',
    'coinSeller',
    'customerSupport',
  ];

  const seenFrames = new Set<string>();
  const seenTags = new Set<string>();

  for (const role of roles) {
    const spec = buildRoleApprovalRewardSpec(role);
    assert.ok(spec.frame.name.length > 0);
    assert.ok(spec.tag.name.length > 0);
    assert.ok(spec.tag.tagText.length > 0);
    seenFrames.add(spec.frame.name);
    seenTags.add(spec.tag.name);
  }

  assert.equal(seenFrames.size, roles.length);
  assert.equal(seenTags.size, roles.length);
});

test('grantRoleApprovalRewards grants and auto-equips 7-day Frame and Role Tag on applicant Yaro account', async () => {
  const now = new Date('2026-12-09T10:00:00.000Z');
  let savedCount = 0;
  const fakeUser: any = {
    _id: new mongoose.Types.ObjectId(),
    userId: 100555,
    name: 'Test Applicant',
    storeInventory: [],
    async save() {
      savedCount += 1;
      return this;
    },
  };

  const result = await grantRoleApprovalRewards(fakeUser, 'countryManager', {
    durationDays: 7,
    now,
    skipSync: true,
  });

  assert.equal(result.granted, true);
  assert.equal(result.roleKey, 'countryManager');
  assert.equal(savedCount, 1);

  const expectedExpiryMs = now.getTime() + 7 * 24 * 60 * 60 * 1000;
  assert.equal(result.expiresAt?.getTime(), expectedExpiryMs);
  assert.equal(fakeUser.storeInventory.length, 2);

  const frameEntry = fakeUser.storeInventory.find((i: any) => i.category === 'Frames');
  const tagEntry = fakeUser.storeInventory.find((i: any) => i.category === 'Tag');
  assert.ok(frameEntry);
  assert.ok(tagEntry);
  assert.equal(frameEntry.durationDays, 7);
  assert.equal(tagEntry.durationDays, 7);
  assert.equal(new Date(frameEntry.expiresAt).getTime(), expectedExpiryMs);
  assert.equal(new Date(tagEntry.expiresAt).getTime(), expectedExpiryMs);

  assert.equal(fakeUser.equippedFrame, 'Country Manager Sovereign Frame');
  assert.equal(fakeUser.equippedFrameAsset.name, 'Country Manager Sovereign Frame');
  assert.equal(new Date(fakeUser.equippedFrameAsset.expiresAt).getTime(), expectedExpiryMs);

  assert.equal(fakeUser.equippedTag, 'Country Manager');
  assert.equal(fakeUser.equippedTagAsset.name, 'Country Manager');
  assert.equal(fakeUser.equippedEntryTag, '🌐 Country Manager');
  assert.equal(new Date(fakeUser.equippedTagAsset.expiresAt).getTime(), expectedExpiryMs);
});

test('roomUserCosmetics clears expired 7-day role Frame and Tag while keeping active ones', () => {
  const future = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  const past = new Date(Date.now() - 60 * 1000);

  const activeCosmetics = roomUserCosmetics(
    {
      equippedFrame: 'Admin Guardian Frame',
      equippedFrameAsset: { name: 'Admin Guardian Frame', animationUrl: 'asset://animations/vip_frame_3.svga', expiresAt: future },
      equippedTag: 'Admin',
      equippedTagAsset: { name: 'Admin', expiresAt: future },
    },
    {}
  );
  assert.equal(activeCosmetics.equippedFrame, activeCosmetics.equippedFrameAsset);
  assert.equal(activeCosmetics.equippedTag, 'Admin');
  assert.ok(activeCosmetics.equippedTagAsset);

  const expiredCosmetics = roomUserCosmetics(
    {
      equippedFrame: 'Admin Guardian Frame',
      equippedFrameAsset: { name: 'Admin Guardian Frame', animationUrl: 'asset://animations/vip_frame_3.svga', expiresAt: past },
      equippedTag: 'Admin',
      equippedTagAsset: { name: 'Admin', expiresAt: past },
    },
    {}
  );
  assert.equal(expiredCosmetics.equippedFrame, null);
  assert.equal(expiredCosmetics.equippedFrameAsset, null);
  assert.equal(expiredCosmetics.equippedTag, null);
  assert.equal(expiredCosmetics.equippedTagAsset, null);

  assert.equal(isCosmeticExpired(past), true);
  assert.equal(isCosmeticExpired(future), false);
});

test('INITIAL_EMOJIS includes Unique animated GIF emojis for ludo_dice and hand_dice', () => {
  const ludo = INITIAL_EMOJIS.find((e) => e.code === 'ludo_dice');
  const hand = INITIAL_EMOJIS.find((e) => e.code === 'hand_dice');
  assert.ok(ludo);
  assert.ok(hand);
  assert.equal(ludo.category, 'Unique');
  assert.equal(hand.category, 'Unique');
  assert.equal(ludo.gifUrl, '/api/emoji-assets/anim_emoji_ludo_dice.gif');
  assert.equal(hand.gifUrl, '/api/emoji-assets/anim_emoji_hand_dice.gif');
});

after(() => {
  redis.disconnect(false);
});
