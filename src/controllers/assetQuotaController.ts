import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { AssetQuota } from '../models/assetQuota.model';
import { StoreItem } from '../models/storeItem.model';
import { User } from '../models/user.model';
import { AuditLog } from '../models/auditLog.model';
import sendResponse from '../utils/reponse';
import { Logger } from '../utils/logger';
import { createNotification } from './notificationController';
import {
  buildAutoEquipUpdateForAsset,
  applyAutoEquipRoomThemeForUsers,
  syncUserCosmeticsInActiveVoiceRooms,
  serializeGrantedAssetForNotification,
} from '../utils/assetEquipHelper';

export interface SingleAllocationInput {
  assetQuery: string;
  packages: Array<{ days: number; quantity: number }>;
}

export interface SingleGrantInput {
  assetQuery: string;
  durationDays: number;
  autoEquip?: boolean;
}

/**
 * Helper to resolve StoreItem by uniqueId, _id, or name
 */
async function resolveStoreAsset(assetQuery: string): Promise<any> {
  const cleanQuery = String(assetQuery || '').trim();
  if (!cleanQuery) return null;
  const escaped = cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assetConditions: any[] = [
    { uniqueId: cleanQuery },
    { name: new RegExp(`^${escaped}$`, 'i') },
  ];
  if (mongoose.Types.ObjectId.isValid(cleanQuery)) {
    assetConditions.push({ _id: cleanQuery });
  }
  return await StoreItem.findOne({ $or: assetConditions });
}

/**
 * POST /api/admin/asset-quota/allocate
 * Owner endpoint to allocate asset inventory quota to Operators with tiered duration buckets.
 * Supports single asset allocation OR multiple assets batch allocation!
 */
export const allocateAssetQuota = async (req: AuthRequest, res: Response) => {
  try {
    const adminUser = req.user;
    if (!adminUser) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const isAdminAllocator = ['owner', 'operator', 'superadmin', 'super-admin', 'admin'].includes(String(adminUser.role || '').toLowerCase());
    if (!isAdminAllocator) {
      return sendResponse(res, 403, false, 'Access Denied: Only Admin or Owner can allocate asset quotas');
    }

    const {
      operatorId,
      assetQuery,
      packages,
      allocations, // Array of { assetQuery, packages }
      notes = '',
    } = req.body;

    if (!operatorId) {
      return sendResponse(res, 400, false, 'Operator identifier is required');
    }

    // Build list of allocations to process
    const itemsToAllocate: SingleAllocationInput[] = [];
    if (Array.isArray(allocations) && allocations.length > 0) {
      for (const item of allocations) {
        if (item.assetQuery && Array.isArray(item.packages) && item.packages.length > 0) {
          itemsToAllocate.push(item);
        }
      }
    } else if (assetQuery && Array.isArray(packages) && packages.length > 0) {
      itemsToAllocate.push({ assetQuery, packages });
    }

    if (itemsToAllocate.length === 0) {
      return sendResponse(res, 400, false, 'At least one asset with duration packages is required');
    }

    // 1. Resolve Operator
    const operatorSearch: any[] = [];
    if (mongoose.Types.ObjectId.isValid(String(operatorId))) {
      operatorSearch.push({ _id: operatorId });
    }
    if (!isNaN(Number(operatorId))) {
      operatorSearch.push({ userId: Number(operatorId) });
    }
    operatorSearch.push(
      { email: String(operatorId).trim().toLowerCase() },
      { phoneNumber: String(operatorId).trim() }
    );

    const operator = await User.findOne({
      $or: operatorSearch,
      isDeleted: { $ne: true },
    });

    if (!operator) {
      return sendResponse(res, 404, false, `User with identifier "${operatorId}" not found`);
    }

    const opAny: any = operator;
    opAny.officialPowers = opAny.officialPowers || {};
    opAny.officialPowers.canGrantAssets = true;
    if (opAny.officialPowers.assetGrantMode !== 'full') {
      opAny.officialPowers.assetGrantMode = 'quota';
    }
    await operator.save();

    const savedQuotas: any[] = [];
    const summaryList: string[] = [];

    // 2. Process each asset allocation
    for (const item of itemsToAllocate) {
      const asset = await resolveStoreAsset(item.assetQuery);
      if (!asset) {
        continue;
      }

      // Find or create quota document
      let quota = await AssetQuota.findOne({
        operatorId: operator._id,
        assetName: asset.name,
      });

      if (!quota) {
        quota = new AssetQuota({
          operatorId: operator._id,
          operatorName: operator.name || 'Operator',
          assetId: asset._id,
          uniqueId: asset.uniqueId || '',
          assetName: asset.name,
          assetCategory: asset.category,
          imageUrl: asset.imageUrl || asset.icon || '',
          animationUrl: asset.animationUrl || '',
          packages: [],
          allocatedBy: new mongoose.Types.ObjectId(adminUser.id),
          allocatedByRole: String(adminUser.role || 'admin'),
          notes,
        });
      } else {
        quota.imageUrl = asset.imageUrl || asset.icon || quota.imageUrl;
        quota.animationUrl = asset.animationUrl || quota.animationUrl;
        quota.notes = notes || quota.notes;
      }

      for (const pkg of item.packages) {
        const days = Number(pkg.days);
        const quantity = Math.max(1, parseInt(String(pkg.quantity), 10) || 1);

        const existingPkg = quota.packages.find((p) => p.days === days);
        if (existingPkg) {
          existingPkg.allocatedQuantity += quantity;
          existingPkg.remainingQuantity += quantity;
        } else {
          quota.packages.push({
            days,
            allocatedQuantity: quantity,
            remainingQuantity: quantity,
          });
        }
      }

      await quota.save();
      savedQuotas.push(quota);

      const totalItems = item.packages.reduce((sum, p) => sum + (Number(p.quantity) || 0), 0);
      summaryList.push(`${totalItems}x "${asset.name}" (${item.packages.map(p => `${p.quantity}x ${p.days}d`).join(', ')})`);
    }

    if (savedQuotas.length === 0) {
      return sendResponse(res, 404, false, 'None of the specified assets were found in the Store Catalog');
    }

    // 3. Audit Log
    await AuditLog.create({
      adminId: adminUser.id,
      action: 'ALLOCATE_ASSET_QUOTA',
      target: String(operator._id),
      details: `Owner allocated ${savedQuotas.length} asset types to Operator "${operator.name}": ${summaryList.join('; ')}`,
      newValue: {
        operatorId: operator._id,
        operatorName: operator.name,
        allocatedAssetsCount: savedQuotas.length,
        summary: summaryList,
      },
      ipAddress: req.ip || '127.0.0.1',
    }).catch(() => null);

    // 4. Notify Operator
    await createNotification(
      String(operator._id),
      `🎁 New Asset Stocks Allocated (${savedQuotas.length} Types)`,
      `Platform Owner has allocated new asset stock to your inventory: ${summaryList.join(', ')}. You can now grant these to users from your Operator Panel.`,
      'system',
      {
        action: 'AssetQuota',
        summary: summaryList,
      }
    ).catch(() => null);

    return sendResponse(
      res,
      200,
      true,
      `Successfully allocated ${savedQuotas.length} asset types to Operator ${operator.name}!`,
      savedQuotas
    );
  } catch (error: any) {
    await Logger('allocateAssetQuota', error);
    return sendResponse(res, 500, false, error.message || 'Failed to allocate asset quota');
  }
};

/**
 * GET /api/admin/asset-quota
 * Retrieve quotas. Operator sees only their own; Owner sees all.
 */
export const getAssetQuotas = async (req: AuthRequest, res: Response) => {
  try {
    const adminUser = req.user;
    if (!adminUser) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const isAdminViewer = ['owner', 'superadmin', 'super-admin', 'admin'].includes(String(adminUser.role || '').toLowerCase());
    const filter: any = {};

    if (!isAdminViewer) {
      filter.operatorId = adminUser.id;
    } else if (req.query.operatorId) {
      const qOp = String(req.query.operatorId).trim();
      if (mongoose.Types.ObjectId.isValid(qOp)) {
        filter.operatorId = qOp;
      } else if (/^\d+$/.test(qOp)) {
        const u = await User.findOne({ userId: Number(qOp) }).select('_id').lean();
        if (u) filter.operatorId = u._id;
      }
    }

    if (req.query.category && req.query.category !== 'All') {
      filter.assetCategory = req.query.category;
    }

    const quotas = await AssetQuota.find(filter)
      .populate('operatorId', 'userId name email phoneNumber role')
      .sort({ updatedAt: -1 })
      .lean();

    return sendResponse(res, 200, true, 'Asset quotas retrieved successfully', quotas);
  } catch (error: any) {
    await Logger('getAssetQuotas', error);
    return sendResponse(res, 500, false, error.message || 'Failed to fetch asset quotas');
  }
};

/**
 * GET /api/admin/asset-quota/available
 * Operator endpoint to get only available stock with remainingQuantity > 0
 */
export const getOperatorAvailableStock = async (req: AuthRequest, res: Response) => {
  try {
    const adminUser = req.user;
    if (!adminUser) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const isAdminViewer = ['owner', 'superadmin', 'super-admin', 'admin'].includes(String(adminUser.role || '').toLowerCase());
    const filter: any = {};

    if (!isAdminViewer || !req.query.all) {
      filter.operatorId = adminUser.id;
      filter['packages.remainingQuantity'] = { $gt: 0 };
    }

    const quotas = await AssetQuota.find(filter).sort({ assetName: 1 }).lean();

    const available = quotas
      .map((q) => ({
        ...q,
        availablePackages: isAdminViewer && req.query.all
          ? q.packages
          : q.packages.filter((p) => p.remainingQuantity > 0),
      }))
      .filter((q) => (isAdminViewer && req.query.all) || q.availablePackages.length > 0);

    return sendResponse(res, 200, true, 'Available stock retrieved', available);
  } catch (error: any) {
    await Logger('getOperatorAvailableStock', error);
    return sendResponse(res, 500, false, error.message || 'Failed to fetch available stock');
  }
};

/**
 * POST /api/admin/asset-quota/grant
 * Operator grants asset to User from allocated quota (decrements stock).
 * Owner can also call this for unlimited grants.
 * Supports SINGLE grant OR MULTI-GIFT grant in a single request!
 */
export const grantAssetWithQuota = async (req: AuthRequest, res: Response) => {
  try {
    const currentUser = req.user;
    if (!currentUser) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const actorDoc: any = await User.findById(currentUser.id).select('role officialPowers isGlobalRoomManager name userId').lean();
    const roleLower = String(actorDoc?.role || currentUser.role || '').toLowerCase();
    const isAdminUser = ['owner', 'superadmin', 'super-admin', 'admin'].includes(roleLower);
    const hasFullAssetPower = Boolean(actorDoc?.officialPowers?.isFullPower || actorDoc?.officialPowers?.assetGrantMode === 'full');
    const isQuotaHolder = !isAdminUser && !hasFullAssetPower && (
      roleLower === 'operator' ||
      Boolean(actorDoc?.officialPowers?.canGrantAssets) ||
      actorDoc?.officialPowers?.assetGrantMode === 'quota'
    );

    if (!isAdminUser && !hasFullAssetPower && !isQuotaHolder) {
      const hasAnyQuota = await AssetQuota.exists({ operatorId: currentUser.id, 'packages.remainingQuantity': { $gt: 0 } });
      if (!hasAnyQuota) {
        return sendResponse(res, 403, false, 'Access Denied: You do not have permission or asset quota to grant assets');
      }
    }
    const requiresQuotaCheck = !isAdminUser && !hasFullAssetPower;

    const {
      userQuery,
      assetQuery,
      durationDays,
      grants, // Optional array of { assetQuery, durationDays, autoEquip }
      items,  // Alias supported from Power Manage mobile client
      message = '',
      autoEquip = true,
    } = req.body;

    if (!userQuery) {
      return sendResponse(res, 400, false, 'Target User identifier (User ID / Phone / Email) is required');
    }

    // Build grants list to process
    const itemsToGrant: SingleGrantInput[] = [];
    const batchGrants = Array.isArray(grants) && grants.length > 0 ? grants : items;
    if (Array.isArray(batchGrants) && batchGrants.length > 0) {
      for (const g of batchGrants) {
        const gQuery = g?.assetQuery || g?.assetId;
        if (gQuery) {
          itemsToGrant.push({
            assetQuery: String(gQuery),
            durationDays: g?.durationDays !== undefined ? (parseInt(String(g.durationDays), 10) || 0) : 7,
            autoEquip: g?.autoEquip !== undefined ? Boolean(g.autoEquip) : Boolean(autoEquip),
          });
        }
      }
    } else if (assetQuery && durationDays !== undefined) {
      itemsToGrant.push({
        assetQuery,
        durationDays: parseInt(String(durationDays), 10) || 0,
        autoEquip,
      });
    }

    if (itemsToGrant.length === 0) {
      return sendResponse(res, 400, false, 'At least one asset to grant with valid duration is required');
    }

    // 1. Resolve Target User
    const userConditions: any[] = [];
    if (!isNaN(Number(userQuery))) {
      userConditions.push({ userId: Number(userQuery) });
    }
    userConditions.push(
      { meethiId: String(userQuery).trim() },
      { phoneNumber: String(userQuery).trim() },
      { email: String(userQuery).trim().toLowerCase() }
    );
    if (mongoose.Types.ObjectId.isValid(String(userQuery))) {
      userConditions.push({ _id: userQuery });
    }

    const targetUser: any = await User.findOne({ $or: userConditions });
    if (!targetUser) {
      return sendResponse(res, 404, false, `Target user "${userQuery}" not found`);
    }

    targetUser.storeInventory = Array.isArray(targetUser.storeInventory) ? targetUser.storeInventory : [];

    const successfulGrants: any[] = [];
    const grantNames: string[] = [];
    const grantedAssetsPayload: any[] = [];
    const autoEquipThemesToSync: Array<{ themeId: string; payload: Record<string, any> }> = [];

    // 2. Process each grant
    for (const grantItem of itemsToGrant) {
      const asset = await resolveStoreAsset(grantItem.assetQuery);
      if (!asset) {
        continue;
      }

      const days = grantItem.durationDays;
      let matchedPackage: any = null;

      // Check quota for non-full-power quota holders
      if (requiresQuotaCheck) {
        const matchedQuota = await AssetQuota.findOne({
          operatorId: currentUser.id,
          $or: [
            { assetName: asset.name },
            { assetId: asset._id },
            { uniqueId: asset.uniqueId },
          ],
        });

        if (!matchedQuota) {
          return sendResponse(
            res,
            403,
            false,
            `You do not have any allocated stock for "${asset.name}". Please request quota from the Owner.`
          );
        }

        matchedPackage = matchedQuota.packages.find((p: any) => p.days === days);
        if (!matchedPackage || matchedPackage.remainingQuantity <= 0) {
          const availableOptions = matchedQuota.packages
            .filter((p: any) => p.remainingQuantity > 0)
            .map((p: any) => `${p.days}d (${p.remainingQuantity} left)`)
            .join(', ');

          return sendResponse(
            res,
            400,
            false,
            `Out of stock: 0 remaining for "${asset.name}" with ${days} days validity. Available: ${availableOptions || 'None'}`
          );
        }

        matchedPackage.remainingQuantity -= 1;
        await matchedQuota.save();
      }

      // Add to user storeInventory
      const purchasedAt = new Date();
      const expiresAt = days > 0 ? new Date(purchasedAt.getTime() + days * 86400000) : null;

      const inventoryEntry: any = {
        itemId: asset._id,
        name: asset.name,
        category: asset.category,
        durationDays: days,
        purchasedAt,
        expiresAt,
        imageUrl: asset.imageUrl || asset.icon || '',
        animationUrl: asset.animationUrl || '',
        metadata: asset.metadata || {},
        source: 'admin_grant',
        grantKey: `quota-grant:${Date.now()}:${currentUser.id || 'operator'}`,
        uniqueId: asset.uniqueId || '',
        message: message || '',
        grantedBy: new mongoose.Types.ObjectId(currentUser.id),
      };

      targetUser.storeInventory.push(inventoryEntry);

      // Canonical Auto-Equip across ALL categories when ticked
      const equipResult = await buildAutoEquipUpdateForAsset(asset, expiresAt, Boolean(grantItem.autoEquip));
      if (equipResult.vipSlugToAdd) {
        targetUser.ownedVipIds = Array.isArray(targetUser.ownedVipIds) ? targetUser.ownedVipIds : [];
        if (!targetUser.ownedVipIds.includes(equipResult.vipSlugToAdd)) {
          targetUser.ownedVipIds.push(equipResult.vipSlugToAdd);
        }
      }
      for (const [field, val] of Object.entries(equipResult.setFields)) {
        targetUser[field] = val;
      }
      if (equipResult.isRoomTheme && equipResult.roomThemeAssetPayload) {
        autoEquipThemesToSync.push({
          themeId: String(asset._id),
          payload: equipResult.roomThemeAssetPayload,
        });
      }

      grantedAssetsPayload.push(
        serializeGrantedAssetForNotification(asset, days, expiresAt, Boolean(grantItem.autoEquip))
      );

      successfulGrants.push({
        assetId: String(asset._id),
        assetName: asset.name,
        category: asset.category,
        durationDays: days,
        expiresAt,
        autoEquip: Boolean(grantItem.autoEquip),
        remainingStock: matchedPackage ? matchedPackage.remainingQuantity : 'Unlimited (Owner)',
      });
      grantNames.push(`${asset.name} [${asset.category}] (${days > 0 ? `${days}d` : 'Permanent'})`);
    }

    if (successfulGrants.length === 0) {
      return sendResponse(res, 404, false, 'None of the specified assets could be granted');
    }

    await targetUser.save();

    for (const themeSync of autoEquipThemesToSync) {
      await applyAutoEquipRoomThemeForUsers([targetUser._id], themeSync.themeId, themeSync.payload);
    }
    if (successfulGrants.some((g) => g.autoEquip)) {
      void syncUserCosmeticsInActiveVoiceRooms([targetUser.userId, String(targetUser._id)]).catch(() => {});
    }

    // 3. Notify Recipient User with full category + preview metadata
    const primaryGranted = grantedAssetsPayload[0];
    const notifMessage = message?.trim()
      ? message.trim()
      : `🎁 You have received ${grantNames.join(', ')} granted by ${isAdminUser ? 'Admin' : 'Official Manager'}. Tap View to check in My Items!`;

    await createNotification(
      String(targetUser._id),
      successfulGrants.length === 1
        ? `🎁 New ${primaryGranted.category} Received: ${primaryGranted.name}`
        : `🎁 ${successfulGrants.length} New Rewards Granted!`,
      notifMessage,
      'system',
      {
        action: 'MyItems',
        screen: 'MyItems',
        assetId: primaryGranted?.assetId || '',
        category: primaryGranted?.category || '',
        uniqueId: primaryGranted?.uniqueId || '',
        assetName: primaryGranted?.name || '',
        assetImage: primaryGranted?.imageUrl || '',
        animationUrl: primaryGranted?.animationUrl || '',
        durationDays: primaryGranted?.durationDays ?? 0,
        autoEquip: Boolean(primaryGranted?.autoEquip),
        grantsCount: successfulGrants.length,
        items: grantNames,
        grantedAssets: grantedAssetsPayload,
      }
    ).catch(() => null);

    // 4. Audit Log
    await AuditLog.create({
      adminId: currentUser.id,
      action: 'GRANT_ASSET_FROM_QUOTA',
      target: String(targetUser._id),
      details: `${currentUser.role.toUpperCase()} "${currentUser.name || currentUser.id}" granted ${successfulGrants.length} items to user "${targetUser.name}" (${targetUser.userId}): ${grantNames.join('; ')}`,
      newValue: {
        granterId: currentUser.id,
        granterRole: currentUser.role,
        targetUserId: targetUser._id,
        targetUserNumericId: targetUser.userId,
        targetUserName: targetUser.name,
        grants: successfulGrants,
      },
      ipAddress: req.ip || '127.0.0.1',
    }).catch(() => null);

    return sendResponse(
      res,
      200,
      true,
      `Successfully granted ${successfulGrants.length} assets to ${targetUser.name}!`,
      {
        user: {
          _id: targetUser._id,
          userId: targetUser.userId,
          name: targetUser.name,
        },
        grants: successfulGrants,
      }
    );
  } catch (error: any) {
    await Logger('grantAssetWithQuota', error);
    return sendResponse(res, 500, false, error.message || 'Failed to grant asset');
  }
};

/**
 * DELETE /api/admin/asset-quota/:id
 * Owner endpoint to delete or adjust an existing quota
 */
export const deleteAssetQuota = async (req: AuthRequest, res: Response) => {
  try {
    const adminUser = req.user;
    if (!adminUser) {
      return sendResponse(res, 401, false, 'Authentication required');
    }

    const isAdminDeleter = ['owner', 'superadmin', 'super-admin', 'admin'].includes(String(adminUser.role || '').toLowerCase());
    if (!isAdminDeleter) {
      return sendResponse(res, 403, false, 'Access Denied: Only Admin or Owner can remove quotas');
    }

    const { id } = req.params;
    await AssetQuota.findByIdAndDelete(id);

    return sendResponse(res, 200, true, 'Asset quota removed successfully');
  } catch (error: any) {
    await Logger('deleteAssetQuota', error);
    return sendResponse(res, 500, false, error.message || 'Failed to remove quota');
  }
};
