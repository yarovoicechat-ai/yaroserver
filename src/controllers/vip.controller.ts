import { Request, Response } from 'express';
import { VipId } from '../models/vipId.model';
import { SvipTier } from '../models/svipTier.model';
import { User } from '../models/user.model';
import { VipService } from '../services/vip.service';
import sendResponse from '../utils/reponse';
import { explicitRoomPowers } from '../utils/roomOfficialPowers';
import { syncUserCosmeticsInActiveVoiceRooms } from '../utils/assetEquipHelper';
import { getIOOptional, getUserRoom } from '../sockets';

export const getVipCatalog = async (_req: Request, res: Response) => {
  try {
    await VipService.seedInitialCatalog();
    const packages = await VipId.find({ isActive: true }).sort({ sortOrder: 1, vipLevel: 1 }).lean();
    return sendResponse(res, 200, true, 'VIP catalog fetched successfully', { packages });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to fetch VIP catalog');
  }
};

export const getSvipCatalog = async (_req: Request, res: Response) => {
  try {
    await VipService.seedInitialCatalog();
    const tiers = await SvipTier.find({ isActive: true, level: { $lte: 5 } }).sort({ sortOrder: 1, level: 1 }).lean();
    return sendResponse(res, 200, true, 'SVIP catalog fetched successfully', { tiers });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to fetch SVIP catalog');
  }
};

export const buyVip = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    const { vipId, requestId } = req.body;

    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');
    if (!vipId) return sendResponse(res, 400, false, 'VIP ID or Slug is required');

    const result = await VipService.buyVipId(userId, vipId, requestId);
    return sendResponse(res, 200, true, result.message, result);
  } catch (error: any) {
    return sendResponse(res, 400, false, error.message || 'Failed to purchase VIP');
  }
};

export const buySvip = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    const { svipId, requestId } = req.body;

    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');
    if (!svipId) return sendResponse(res, 400, false, 'SVIP ID or Slug is required');

    const result = await VipService.buySvipTier(userId, svipId, requestId);
    return sendResponse(res, 200, true, result.message, result);
  } catch (error: any) {
    return sendResponse(res, 400, false, error.message || 'Failed to purchase SVIP');
  }
};

export const equipVip = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    const { vipSlug } = req.body;

    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');
    if (!vipSlug) return sendResponse(res, 400, false, 'VIP Slug is required');

    const result = await VipService.equipVipId(userId, vipSlug);
    return sendResponse(res, 200, true, 'VIP package equipped successfully', result);
  } catch (error: any) {
    return sendResponse(res, 400, false, error.message || 'Failed to equip VIP');
  }
};

export const unequipVip = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    await VipService.unequipVipId(userId);
    return sendResponse(res, 200, true, 'VIP package unequipped');
  } catch (error: any) {
    return sendResponse(res, 400, false, error.message || 'Failed to unequip VIP');
  }
};

export const equipSvip = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    const { svipSlug } = req.body;

    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');
    if (!svipSlug) return sendResponse(res, 400, false, 'SVIP Slug is required');

    const result = await VipService.equipSvipTier(userId, svipSlug);
    return sendResponse(res, 200, true, 'SVIP tier equipped successfully', result);
  } catch (error: any) {
    return sendResponse(res, 400, false, error.message || 'Failed to equip SVIP');
  }
};

export const unequipSvip = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    await VipService.unequipSvipTier(userId);
    return sendResponse(res, 200, true, 'SVIP tier unequipped');
  } catch (error: any) {
    return sendResponse(res, 400, false, error.message || 'Failed to unequip SVIP');
  }
};

export const getMyVipExperience = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const user = await User.findById(userId).lean();
    if (!user) return sendResponse(res, 404, false, 'User not found');

    const experience = await VipService.resolveVipExperience(user);
    return sendResponse(res, 200, true, 'VIP experience resolved', { experience, user });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to resolve VIP experience');
  }
};

// Admin Endpoints
export const createVipPackage = async (req: Request, res: Response) => {
  try {
    const data = req.body;
    if (!data.name || !data.slug || data.price === undefined) {
      return sendResponse(res, 400, false, 'Name, slug, and price are required');
    }
    const created = await VipId.create(data);
    return sendResponse(res, 201, true, 'VIP package created successfully', created);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to create VIP package');
  }
};

export const updateVipPackage = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updated = await VipId.findByIdAndUpdate(id, req.body, { new: true });
    if (!updated) return sendResponse(res, 404, false, 'VIP package not found');
    return sendResponse(res, 200, true, 'VIP package updated', updated);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to update VIP package');
  }
};

export const deleteVipPackage = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const deleted = await VipId.findByIdAndDelete(id);
    if (!deleted) return sendResponse(res, 404, false, 'VIP package not found');
    return sendResponse(res, 200, true, 'VIP package deleted', { id });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to delete VIP package');
  }
};

export const createSvipTier = async (req: Request, res: Response) => {
  try {
    const data = req.body;
    if (!data.name || !data.slug || data.level === undefined || data.price === undefined) {
      return sendResponse(res, 400, false, 'Name, slug, level, and price are required');
    }
    const created = await SvipTier.create(data);
    return sendResponse(res, 201, true, 'SVIP tier created successfully', created);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to create SVIP tier');
  }
};

export const updateSvipTier = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updated = await SvipTier.findByIdAndUpdate(id, req.body, { new: true });
    if (!updated) return sendResponse(res, 404, false, 'SVIP tier not found');
    return sendResponse(res, 200, true, 'SVIP tier updated', updated);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to update SVIP tier');
  }
};

export const deleteSvipTier = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const deleted = await SvipTier.findByIdAndDelete(id);
    if (!deleted) return sendResponse(res, 404, false, 'SVIP tier not found');
    return sendResponse(res, 200, true, 'SVIP tier deleted', { id });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to delete SVIP tier');
  }
};

export const getAllAdminVip = async (_req: Request, res: Response) => {
  try {
    await VipService.seedInitialCatalog();
    const packages = await VipId.find().sort({ sortOrder: 1, vipLevel: 1 }).lean();
    return sendResponse(res, 200, true, 'All VIP packages fetched', { packages });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to fetch VIP packages');
  }
};

export const getAllAdminSvip = async (_req: Request, res: Response) => {
  try {
    await VipService.seedInitialCatalog();
    const tiers = await SvipTier.find({ level: { $lte: 5 } }).sort({ sortOrder: 1, level: 1 }).lean();
    return sendResponse(res, 200, true, 'All SVIP tiers fetched', { tiers });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to fetch SVIP tiers');
  }
};

export const toggleVipStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const item = await VipId.findById(id);
    if (!item) return sendResponse(res, 404, false, 'VIP package not found');
    item.isActive = !item.isActive;
    await item.save();
    return sendResponse(res, 200, true, `VIP package ${item.isActive ? 'activated' : 'deactivated'}`, item);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to toggle VIP status');
  }
};

export const toggleSvipStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const item = await SvipTier.findById(id);
    if (!item) return sendResponse(res, 404, false, 'SVIP tier not found');
    item.isActive = !item.isActive;
    await item.save();
    return sendResponse(res, 200, true, `SVIP tier ${item.isActive ? 'activated' : 'deactivated'}`, item);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to toggle SVIP status');
  }
};

const resolveTargetVipUser = async (rawIdentifier: unknown) => {
  const clean = String(rawIdentifier ?? '').trim();
  if (!clean) return null;
  const orConds: any[] = [{ username: clean }, { userName: clean }, { specialCode: clean }];
  if (/^\d+$/.test(clean)) orConds.push({ userId: Number(clean) }, { userId: clean });
  if (/^[0-9a-fA-F]{24}$/.test(clean)) orConds.push({ _id: clean });
  return User.findOne({ isDeleted: { $ne: true }, $or: orConds });
};

const canActorManageVip = async (req: any): Promise<boolean> => {
  const actorId = req.user?.id || req.user?._id;
  if (!actorId) return false;
  const actor = await User.findById(actorId).select('role officialPowers isGlobalRoomManager').lean();
  if (!actor) return false;
  const role = String(actor.role || '').toLowerCase();
  if (['owner', 'operator', 'superadmin', 'super-admin', 'admin'].includes(role)) return true;
  return explicitRoomPowers(actor).canManageVip === true;
};

export const grantVipToUser = async (req: Request, res: Response) => {
  try {
    if (!(await canActorManageVip(req))) {
      return sendResponse(res, 403, false, 'You do not have permission to grant VIP/SVIP');
    }
    const { userIdentifier, planType, planId, durationDays = 30 } = req.body;
    if (!userIdentifier || !planId) {
      return sendResponse(res, 400, false, 'User identifier and planId are required');
    }

    const targetUser = await resolveTargetVipUser(userIdentifier);
    if (!targetUser) {
      return sendResponse(res, 404, false, 'User not found with the provided ID or username');
    }

    const days = Math.max(1, Number(durationDays) || 30);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + days);

    if (planType === 'svip') {
      const svip = await SvipTier.findOne({
        $or: [
          ...(String(planId).match(/^[0-9a-fA-F]{24}$/) ? [{ _id: planId }] : []),
          { slug: planId }
        ]
      });
      if (!svip) return sendResponse(res, 404, false, 'SVIP tier not found');

      const userAny = targetUser as any;
      userAny.equippedSvipId = svip.slug;
      userAny.isSvip = true;
      userAny.svipLevel = Number((svip as any).level || 1);
      if (!Array.isArray(userAny.ownedSvipIds)) userAny.ownedSvipIds = [];
      if (!userAny.ownedSvipIds.includes(svip.slug)) {
        userAny.ownedSvipIds.push(svip.slug);
      }
      userAny.equippedSvipExpiresAt = expiresAt;
      userAny.equippedVipExpiresAt = expiresAt;
      await targetUser.save();
      void syncUserCosmeticsInActiveVoiceRooms([targetUser.userId, String(targetUser._id)]).catch(() => {});
      getIOOptional()?.to(getUserRoom(String(targetUser.userId))).emit('vip:updated', {
        equippedSvipId: userAny.equippedSvipId,
        isSvip: true,
        svipLevel: userAny.svipLevel,
        equippedVipId: userAny.equippedVipId || null,
        expiresAt,
      });

      return sendResponse(res, 200, true, `Granted ${svip.name} (SVIP) to ${targetUser.name || targetUser.userId} for ${days} days!`, {
        user: { id: targetUser._id, userId: targetUser.userId, name: targetUser.name, equippedVipId: userAny.equippedVipId || null, equippedSvipId: userAny.equippedSvipId },
        tier: svip.name,
        expiresAt,
      });
    } else {
      const vip = await VipId.findOne({
        $or: [
          ...(String(planId).match(/^[0-9a-fA-F]{24}$/) ? [{ _id: planId }] : []),
          { slug: planId }
        ]
      });
      if (!vip) return sendResponse(res, 404, false, 'VIP package not found');

      const userAny = targetUser as any;
      userAny.equippedVipId = vip.slug;
      userAny.vipLevel = Number((vip as any).vipLevel || 1);
      if (!Array.isArray(userAny.ownedVipIds)) userAny.ownedVipIds = [];
      if (!userAny.ownedVipIds.includes(vip.slug)) {
        userAny.ownedVipIds.push(vip.slug);
      }
      userAny.equippedVipExpiresAt = expiresAt;
      await targetUser.save();
      void syncUserCosmeticsInActiveVoiceRooms([targetUser.userId, String(targetUser._id)]).catch(() => {});
      getIOOptional()?.to(getUserRoom(String(targetUser.userId))).emit('vip:updated', {
        equippedVipId: userAny.equippedVipId,
        vipLevel: userAny.vipLevel,
        equippedSvipId: userAny.equippedSvipId || null,
        expiresAt,
      });

      return sendResponse(res, 200, true, `Granted ${vip.name} (VIP) to ${targetUser.name || targetUser.userId} for ${days} days!`, {
        user: { id: targetUser._id, userId: targetUser.userId, name: targetUser.name, equippedVipId: userAny.equippedVipId, equippedSvipId: userAny.equippedSvipId || null },
        plan: vip.name,
        expiresAt,
      });
    }
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to grant VIP');
  }
};

export const revokeVipFromUser = async (req: Request, res: Response) => {
  try {
    if (!(await canActorManageVip(req))) {
      return sendResponse(res, 403, false, 'You do not have permission to remove VIP/SVIP');
    }
    const { userIdentifier, planType = 'all' } = req.body;
    if (!userIdentifier) {
      return sendResponse(res, 400, false, 'User identifier is required');
    }
    const targetUser = await resolveTargetVipUser(userIdentifier);
    if (!targetUser) {
      return sendResponse(res, 404, false, 'User not found with the provided ID or username');
    }

    const userAny = targetUser as any;
    const mode = String(planType || 'all').toLowerCase();
    const removeVip = mode === 'vip' || mode === 'all';
    const removeSvip = mode === 'svip' || mode === 'all';

    if (removeVip) {
      userAny.equippedVipId = null;
      userAny.ownedVipIds = [];
      userAny.vipLevel = 0;
      if (!removeSvip && !userAny.equippedSvipId) {
        userAny.equippedVipExpiresAt = null;
      }
      if (Array.isArray(userAny.storeInventory)) {
        userAny.storeInventory = userAny.storeInventory.filter(
          (entry: any) => String(entry?.category || '').toUpperCase() !== 'VIP'
        );
      }
    }
    if (removeSvip) {
      userAny.equippedSvipId = null;
      userAny.ownedSvipIds = [];
      userAny.isSvip = false;
      userAny.svipLevel = 0;
      userAny.equippedSvipExpiresAt = null;
      if (removeVip) {
        userAny.equippedVipExpiresAt = null;
      }
      if (Array.isArray(userAny.storeInventory)) {
        userAny.storeInventory = userAny.storeInventory.filter(
          (entry: any) => String(entry?.category || '').toUpperCase() !== 'SVIP'
        );
      }
    }

    await targetUser.save();
    void syncUserCosmeticsInActiveVoiceRooms([targetUser.userId, String(targetUser._id)]).catch(() => {});
    getIOOptional()?.to(getUserRoom(String(targetUser.userId))).emit('vip:updated', {
      equippedVipId: userAny.equippedVipId || null,
      equippedSvipId: userAny.equippedSvipId || null,
      isSvip: Boolean(userAny.isSvip),
      vipLevel: userAny.vipLevel || 0,
      svipLevel: userAny.svipLevel || 0,
    });

    const removedLabel = removeVip && removeSvip ? 'VIP & SVIP' : removeSvip ? 'SVIP' : 'VIP';
    return sendResponse(res, 200, true, `Removed ${removedLabel} from ${targetUser.name || targetUser.userId}`, {
      user: {
        id: targetUser._id,
        userId: targetUser.userId,
        name: targetUser.name,
        equippedVipId: userAny.equippedVipId || null,
        equippedSvipId: userAny.equippedSvipId || null,
        isSvip: Boolean(userAny.isSvip),
      },
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Failed to remove VIP/SVIP');
  }
};

