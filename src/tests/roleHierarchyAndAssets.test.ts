import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  assignStrictHigherParent,
  getRoleRank,
  normalizeCanonicalRole,
} from '../utils/roleHierarchyRank';
import { giftAssetViaPowerManage } from '../controllers/powerManageController';
import { User } from '../models/user.model';
import { StoreItem } from '../models/storeItem.model';
import { AssetQuota } from '../models/assetQuota.model';

test('normalizeCanonicalRole and getRoleRank enforce strict hierarchy order', () => {
  assert.equal(normalizeCanonicalRole('Host Request'), 'host');
  assert.equal(normalizeCanonicalRole('bd-leader'), 'bdLeader');
  assert.equal(normalizeCanonicalRole('super-admin'), 'superAdmin');

  assert.ok(getRoleRank('owner') > getRoleRank('operator'));
  assert.ok(getRoleRank('operator') > getRoleRank('superAdmin'));
  assert.ok(getRoleRank('superAdmin') > getRoleRank('admin'));
  assert.ok(getRoleRank('admin') > getRoleRank('countryManager'));
  assert.ok(getRoleRank('countryManager') > getRoleRank('stateManager'));
  assert.ok(getRoleRank('stateManager') > getRoleRank('bdLeader'));
  assert.ok(getRoleRank('bdLeader') > getRoleRank('bd'));
  assert.ok(getRoleRank('bd') > getRoleRank('agency'));
  assert.ok(getRoleRank('agency') > getRoleRank('host'));
  assert.ok(getRoleRank('host') > getRoleRank('user'));
});

test('assignStrictHigherParent blocks transfer under same/lower role and allows strictly higher role', async () => {
  const hostId = new mongoose.Types.ObjectId();
  const anotherHostId = new mongoose.Types.ObjectId();
  const bdId = new mongoose.Types.ObjectId();

  const targetHost: any = {
    _id: hostId,
    name: 'Host One',
    role: 'host',
    hierarchyPath: [],
    save: async () => targetHost,
  };
  const sameRoleParent: any = {
    _id: anotherHostId,
    name: 'Host Two',
    role: 'host',
    hierarchyPath: [],
  };

  await assert.rejects(
    () => assignStrictHigherParent(targetHost, sameRoleParent),
    /not above/i
  );

  const bdParent: any = {
    _id: bdId,
    userId: 9001,
    name: 'BD Leader',
    role: 'bdLeader',
    referralCode: 'BDL9001',
    hierarchyPath: [],
  };

  const result = await assignStrictHigherParent(targetHost, bdParent);
  assert.equal(result.newParentRole, 'bdLeader');
  assert.equal(String(targetHost.parentId), String(bdId));
  assert.equal(String(targetHost.bdLeaderId), String(bdId));
});

test('giftAssetViaPowerManage maps PowerManage payload and grants asset cleanly', async () => {
  const origUserFindById = User.findById;
  const origUserFindOne = User.findOne;
  const origStoreFindOne = StoreItem.findOne;
  const origQuotaExists = AssetQuota.exists;

  const actorId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const assetId = new mongoose.Types.ObjectId();

  let savedRecipient = false;
  const recipientDoc: any = {
    _id: recipientId,
    userId: 1000000443,
    name: 'Recipient User',
    role: 'user',
    storeInventory: [],
    save: async () => {
      savedRecipient = true;
      return recipientDoc;
    },
  };

  try {
    (User as any).findById = () => ({
      select: () => ({
        lean: async () => ({
          _id: actorId,
          role: 'user',
          userId: 1000000086,
          name: 'Official Mgr',
          officialPowers: { isFullPower: true },
        }),
      }),
    });
    (AssetQuota as any).exists = async () => false;
    (User as any).findOne = async () => recipientDoc;
    (StoreItem as any).findOne = async () => ({
      _id: assetId,
      name: 'Royal Crown Frame',
      category: 'Frames',
      imageUrl: 'https://cdn.example/frame.png',
      uniqueId: 'FRAME_01',
    });

    const req: any = {
      user: { id: String(actorId), role: 'user', name: 'Official Mgr' },
      body: {
        userQuery: '1000000443',
        assetQuery: String(assetId),
        durationDays: 7,
        autoEquip: false,
      },
      ip: '127.0.0.1',
    };

    let statusCode = 0;
    let payload: any = null;
    const res: any = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(body: any) {
        payload = body;
        return res;
      },
    };

    await giftAssetViaPowerManage(req, res);
    assert.equal(statusCode, 200);
    assert.equal(payload?.success, true);
    assert.equal(savedRecipient, true);
    assert.equal(recipientDoc.storeInventory.length, 1);
    assert.equal(recipientDoc.storeInventory[0].name, 'Royal Crown Frame');
  } finally {
    (User as any).findById = origUserFindById;
    (User as any).findOne = origUserFindOne;
    (StoreItem as any).findOne = origStoreFindOne;
    (AssetQuota as any).exists = origQuotaExists;
  }
});
