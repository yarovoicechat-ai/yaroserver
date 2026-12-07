import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import { AssetQuota } from '../models/assetQuota.model';
import { StoreItem } from '../models/storeItem.model';
import { VipId } from '../models/vipId.model';
import { SvipTier } from '../models/svipTier.model';
import { VipService } from '../services/vip.service';
import sendResponse from '../utils/reponse';
import { explicitRoomPowers, hasAnyOfficialPowerAccess } from '../utils/roomOfficialPowers';
import { grantAssetWithQuota } from './assetQuotaController';
import { grantVipToUser, revokeVipFromUser } from './vip.controller';
import { getIOOptional, getUserRoom } from '../sockets';
import { syncUserPresenceInActiveVoiceRooms } from '../sockets/voiceRoomSocket';
import { syncUserCosmeticsInActiveVoiceRooms } from '../utils/assetEquipHelper';

const ADMIN_ROLES = new Set(['owner', 'operator', 'superadmin', 'super-admin', 'admin']);

export const getMyPowerManageProfile = async (req: AuthRequest, res: Response) => {
  try {
    const authId = req.user?.id;
    if (!authId) return sendResponse(res, 401, false, 'Authentication required');

    const user: any = await User.findById(authId)
      .select('userId name userName image role isGlobalRoomManager officialPowers equippedVipId equippedSvipId isSvip vipLevel svipLevel')
      .lean();
    if (!user) return sendResponse(res, 404, false, 'User not found');

    const quotas = await AssetQuota.find({
      operatorId: user._id,
      'packages.remainingQuantity': { $gt: 0 },
    })
      .sort({ updatedAt: -1, assetName: 1 })
      .lean();

    const availableQuotas = quotas
      .map((q: any) => ({
        ...q,
        availablePackages: (q.packages || []).filter((p: any) => Number(p.remainingQuantity) > 0),
      }))
      .filter((q: any) => q.availablePackages.length > 0);

    const powers = explicitRoomPowers(user);
    const isAdmin = ADMIN_ROLES.has(String(user.role || '').toLowerCase());
    const hasAccess = hasAnyOfficialPowerAccess(user) || availableQuotas.length > 0;

    return sendResponse(res, 200, true, 'Power manage profile fetched', {
      hasAccess,
      user: {
        id: user._id,
        userId: user.userId,
        name: user.name,
        userName: user.userName,
        image: user.image,
        role: user.role,
      },
      powers,
      quotas: availableQuotas,
      assetPermissions: {
        canGrantAssets: Boolean(powers.canGrantAssets || availableQuotas.length > 0 || isAdmin),
        mode: powers.isFullPower || powers.assetGrantMode === 'full' || isAdmin ? 'full' : availableQuotas.length > 0 || powers.canGrantAssets ? 'quota' : 'none',
        isFullPower: Boolean(powers.isFullPower || isAdmin),
      },
      vipPermissions: {
        canManageVip: Boolean(powers.canManageVip || powers.isFullPower || isAdmin),
      },
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Failed to fetch Power Manage profile');
  }
};

export const updateMyPowerSettings = async (req: AuthRequest, res: Response) => {
  try {
    const authId = req.user?.id;
    if (!authId) return sendResponse(res, 401, false, 'Authentication required');

    const user: any = await User.findById(authId);
    if (!user) return sendResponse(res, 404, false, 'User not found');

    const currentPowers = explicitRoomPowers(user);
    if (!hasAnyOfficialPowerAccess(user)) {
      return sendResponse(res, 403, false, 'No official powers assigned to this account');
    }

    const { stealthEnabled, hideEntryAndFrame } = req.body || {};
    user.officialPowers = user.officialPowers || {};
    user.officialPowers.ghostSettings = user.officialPowers.ghostSettings || {
      stealthEnabled: false,
      hideEntryAndFrame: true,
    };

    if (typeof stealthEnabled === 'boolean') {
      if (stealthEnabled && !currentPowers.canGhostEntry && !currentPowers.isGlobalRoomManager && !currentPowers.isFullPower) {
        return sendResponse(res, 403, false, 'Ghost entry permission is not enabled for this ID');
      }
      user.officialPowers.ghostSettings.stealthEnabled = stealthEnabled;
    }

    if (typeof hideEntryAndFrame === 'boolean') {
      user.officialPowers.ghostSettings.hideEntryAndFrame = hideEntryAndFrame;
    }

    user.markModified('officialPowers');
    await user.save();

    const updatedPowers = explicitRoomPowers(user);
    void syncUserCosmeticsInActiveVoiceRooms([user.userId, String(user._id)]).catch(() => {});
    if (typeof syncUserPresenceInActiveVoiceRooms === 'function') {
      void syncUserPresenceInActiveVoiceRooms(String(user.userId), updatedPowers.ghostSettings).catch(() => {});
    }
    getIOOptional()?.to(getUserRoom(String(user.userId))).emit('official_powers:updated', {
      officialPowers: updatedPowers,
      isGlobalRoomManager: updatedPowers.isGlobalRoomManager,
    });

    return sendResponse(res, 200, true, 'Power settings updated', {
      powers: updatedPowers,
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Failed to update power settings');
  }
};

export const lookupUserForPowerManage = async (req: AuthRequest, res: Response) => {
  try {
    const authId = req.user?.id;
    const queryStr = String(req.query.query || '').trim();
    if (!authId) return sendResponse(res, 401, false, 'Authentication required');
    if (!queryStr) return sendResponse(res, 400, false, 'Enter a User ID to search');

    const actor: any = await User.findById(authId).select('role officialPowers isGlobalRoomManager').lean();
    const isAdmin = ADMIN_ROLES.has(String(actor?.role || '').toLowerCase());
    const hasQuotas = await AssetQuota.exists({ operatorId: authId, 'packages.remainingQuantity': { $gt: 0 } });
    if (!isAdmin && !hasAnyOfficialPowerAccess(actor) && !hasQuotas) {
      return sendResponse(res, 403, false, 'Access denied');
    }

    const orConds: any[] = [
      { meethiId: queryStr },
      { specialCode: queryStr },
      { userName: new RegExp(`^${queryStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
    ];
    if (/^\d+$/.test(queryStr)) {
      orConds.push({ userId: Number(queryStr) }, { userId: queryStr });
    }
    if (mongoose.Types.ObjectId.isValid(queryStr)) {
      orConds.push({ _id: queryStr });
    }

    const target: any = await User.findOne({ isDeleted: { $ne: true }, $or: orConds })
      .select('userId name userName image role equippedVipId equippedSvipId isSvip vipLevel svipLevel equippedVipExpiresAt equippedSvipExpiresAt equippedFrame equippedEntry')
      .lean();

    if (!target) return sendResponse(res, 404, false, `User "${queryStr}" not found`);

    return sendResponse(res, 200, true, 'User found', { user: target });
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Failed to lookup user');
  }
};

export const getPowerManageAssetCatalog = async (req: AuthRequest, res: Response) => {
  try {
    const authId = req.user?.id;
    if (!authId) return sendResponse(res, 401, false, 'Authentication required');

    const actor: any = await User.findById(authId).select('role officialPowers isGlobalRoomManager').lean();
    const isAdmin = ADMIN_ROLES.has(String(actor?.role || '').toLowerCase());
    const powers = explicitRoomPowers(actor);

    const quotas = await AssetQuota.find({
      operatorId: authId,
      'packages.remainingQuantity': { $gt: 0 },
    })
      .sort({ assetName: 1 })
      .lean();

    const availableQuotas = quotas
      .map((q: any) => ({
        ...q,
        availablePackages: (q.packages || []).filter((p: any) => Number(p.remainingQuantity) > 0),
      }))
      .filter((q: any) => q.availablePackages.length > 0);

    const isFull = Boolean(isAdmin || powers.isFullPower || powers.assetGrantMode === 'full');
    const canGrant = Boolean(isFull || powers.canGrantAssets || availableQuotas.length > 0);
    if (!canGrant) {
      return sendResponse(res, 403, false, 'You do not have asset gifting permission');
    }

    let fullCatalog: any[] = [];
    if (isFull) {
      fullCatalog = await StoreItem.find({ isActive: { $ne: false } })
        .select('name category uniqueId imageUrl animationUrl price priceOptions metadata')
        .sort({ category: 1, name: 1 })
        .lean();
    }

    return sendResponse(res, 200, true, 'Asset catalog fetched', {
      mode: isFull ? 'full' : 'quota',
      quotas: availableQuotas,
      fullCatalog,
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Failed to fetch asset catalog');
  }
};

export const giftAssetViaPowerManage = async (req: AuthRequest, res: Response) => {
  const { targetUserId, userQuery, assetQuery, assetId, durationDays = 7, autoEquip = true, message = '', items } = req.body || {};
  req.body = {
    userQuery: userQuery || targetUserId,
    items: Array.isArray(items) && items.length > 0
      ? items
      : [{ assetQuery: assetQuery || assetId, durationDays: Number(durationDays) || 7, autoEquip: Boolean(autoEquip) }],
    message,
  };
  return grantAssetWithQuota(req, res);
};

export const getPowerManageVipPlans = async (_req: AuthRequest, res: Response) => {
  try {
    await VipService.seedInitialCatalog();
    const [vipPackages, svipTiers] = await Promise.all([
      VipId.find({ isActive: true }).sort({ sortOrder: 1, vipLevel: 1 }).lean(),
      SvipTier.find({ isActive: true, level: { $lte: 5 } }).sort({ sortOrder: 1, level: 1 }).lean(),
    ]);
    return sendResponse(res, 200, true, 'VIP plans fetched', { vipPackages, svipTiers });
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Failed to load VIP plans');
  }
};

export const grantVipViaPowerManage = async (req: AuthRequest, res: Response) => {
  return grantVipToUser(req, res);
};

export const revokeVipViaPowerManage = async (req: AuthRequest, res: Response) => {
  return revokeVipFromUser(req, res);
};
