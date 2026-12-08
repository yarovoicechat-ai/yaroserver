import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import { Device } from '../models/device.model';
import { AssetQuota } from '../models/assetQuota.model';
import { StoreItem } from '../models/storeItem.model';
import { VipId } from '../models/vipId.model';
import { SvipTier } from '../models/svipTier.model';
import { VipService } from '../services/vip.service';
import sendResponse from '../utils/reponse';
import { explicitRoomPowers, hasAnyOfficialPowerAccess } from '../utils/roomOfficialPowers';
import { anonymizeSoftDeletedUser, isAppRole, isPanelRole, PANEL_ACCOUNT_ROLES } from '../utils/accountScope';
import { applyInAppRoleOption } from '../utils/appRoleService';
import { generateUniqueId } from '../utils/generator';
import { generateSecureHash } from '../utils/passwordHelper';
import { generateStrongPassword } from '../utils/applicantPassword';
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
    const hasAccess = hasAnyOfficialPowerAccess(user) || availableQuotas.length > 0 || isAdmin;
    const canManageAdmins = Boolean(powers.canManageAdmins || powers.isFullPower || isAdmin);
    const isFullOrOwner = Boolean(powers.isFullPower || ['owner', 'operator'].includes(String(user.role || '').toLowerCase()));
    const { canActorHireRole } = await import('../utils/roleHiringRules');
    const actorRoleStr = String(user.role || 'user').trim();
    const isPanelActor = actorRoleStr.toLowerCase() !== 'user';
    const baseAdminCreateRoles = [
      'admin',
      ...(isFullOrOwner ? ['superAdmin'] : []),
      'bdLeader',
      'bd',
      'agency',
      'customerSupport',
      'coinSeller',
    ];
    const allowedAdminCreateRoles = canManageAdmins
      ? baseAdminCreateRoles.filter((candidate) => !isPanelActor || canActorHireRole(actorRoleStr, candidate))
      : [];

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
      moderationPermissions: {
        canBanUser: Boolean(powers.canBanUser || powers.isFullPower || isAdmin),
        canBanDevice: Boolean(powers.canBanDevice || powers.isFullPower || isAdmin),
        canBanRoom: Boolean(powers.canBanRoom || powers.isFullPower || isAdmin),
        isFullPower: Boolean(powers.isFullPower || isAdmin),
      },
      adminPermissions: {
        canManageAdmins,
        isFullPower: Boolean(powers.isFullPower || isAdmin),
        allowedRoles: allowedAdminCreateRoles,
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
      .select('userId name userName email phoneNumber image role appRole isBanned banType banReason bannedUntil device equippedVipId equippedSvipId isSvip vipLevel svipLevel equippedVipExpiresAt equippedSvipExpiresAt equippedFrame equippedEntry')
      .lean();

    if (!target) return sendResponse(res, 404, false, `User "${queryStr}" not found`);

    const rawDeviceIds = [
      target.device?.currentDeviceId,
      target.device?.createdDeviceId,
      ...(Array.isArray(target.device?.loggedInDeviceIds) ? target.device.loggedInDeviceIds : []),
    ]
      .map((d) => String(d || '').trim())
      .filter(Boolean);
    const uniqueDeviceIds = Array.from(new Set(rawDeviceIds));
    const deviceRecords = uniqueDeviceIds.length > 0
      ? await Device.find({ deviceId: { $in: uniqueDeviceIds } })
          .select('deviceId isBanned banType banReason bannedUntil platform')
          .lean()
      : [];
    const deviceMap = new Map(deviceRecords.map((d: any) => [d.deviceId, d]));
    const resolvedDevices = uniqueDeviceIds.map((id) => {
      const rec: any = deviceMap.get(id);
      return {
        deviceId: id,
        isBanned: Boolean(rec?.isBanned),
        banType: rec?.banType || null,
        banReason: rec?.banReason || '',
        bannedUntil: rec?.bannedUntil || null,
        platform: rec?.platform || 'android',
      };
    });

    return sendResponse(res, 200, true, 'User found', {
      user: {
        ...target,
        resolvedDevices,
      },
    });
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
  const { targetUserId, userQuery, assetQuery, assetId, durationDays = 7, autoEquip = true, message = '', items, grants } = req.body || {};
  const rawList = Array.isArray(grants) && grants.length > 0
    ? grants
    : Array.isArray(items) && items.length > 0
      ? items
      : [{ assetQuery: assetQuery || assetId, durationDays: Number(durationDays) ?? 7, autoEquip: Boolean(autoEquip) }];
  req.body = {
    userQuery: userQuery || targetUserId,
    assetQuery: assetQuery || assetId,
    durationDays: Number(durationDays) ?? 7,
    autoEquip: Boolean(autoEquip),
    grants: rawList,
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

const POWER_CREATE_ROLE_MAP: Record<string, string> = {
  admin: 'admin',
  superadmin: 'superAdmin',
  'super-admin': 'superAdmin',
  bdleader: 'bdLeader',
  'bd-leader': 'bdLeader',
  bd: 'bd',
  agency: 'agency',
  customersupport: 'customerSupport',
  'customer-support': 'customerSupport',
  coinseller: 'coinSeller',
  'coin-seller': 'coinSeller',
  seller: 'coinSeller',
};

const POWER_ROLE_PREFIX: Record<string, string> = {
  superAdmin: 'SA',
  admin: 'ADM',
  bdLeader: 'BDL',
  bd: 'BD',
  agency: 'AGN',
  coinSeller: 'CS',
  customerSupport: 'SUP',
};

export const createAdminViaPowerManage = async (req: AuthRequest, res: Response) => {
  try {
    const authId = req.user?.id;
    if (!authId) return sendResponse(res, 401, false, 'Authentication required');

    const actor: any = await User.findById(authId).select('role userId name officialPowers isGlobalRoomManager hierarchyPath').lean();
    if (!actor) return sendResponse(res, 404, false, 'Actor account not found');

    const powers = explicitRoomPowers(actor);
    const isAdminActor = ADMIN_ROLES.has(String(actor.role || '').toLowerCase());
    const canManageAdmins = Boolean(powers.isFullPower || powers.canManageAdmins || isAdminActor);
    if (!canManageAdmins) {
      return sendResponse(res, 403, false, 'Admin creation power is not enabled for this ID');
    }

    const {
      targetUserId,
      userIdentifier,
      name: rawName,
      email: rawEmail,
      phoneNumber: rawPhone,
      password: rawPassword,
      targetRole: rawRole = 'admin',
    } = req.body || {};

    const cleanRoleKey = String(rawRole || 'admin').trim().toLowerCase().replace(/[\s_]/g, '');
    const normalizedRole = POWER_CREATE_ROLE_MAP[cleanRoleKey];
    if (!normalizedRole) {
      return sendResponse(res, 400, false, `Invalid role "${rawRole}". Allowed: admin, bdLeader, bd, agency, customerSupport, coinSeller, superAdmin`);
    }

    const { canActorHireRole } = await import('../utils/roleHiringRules');
    const actorRoleName = String(actor.role || 'user').trim();
    if (actorRoleName.toLowerCase() !== 'user' && !canActorHireRole(actorRoleName, normalizedRole)) {
      return sendResponse(res, 403, false, `Access Denied: A "${actorRoleName}" cannot create or hire a "${normalizedRole}" (same or higher post is prohibited).`);
    }

    const canCreateSuperAdmin = Boolean(powers.isFullPower || ['owner', 'operator'].includes(String(actor.role || '').toLowerCase()));
    if (normalizedRole === 'superAdmin' && !canCreateSuperAdmin) {
      return sendResponse(res, 403, false, 'Full Supreme Power is required to create a Super Admin');
    }

    let linkedAppUser: any = null;
    const lookupRaw = String(targetUserId || userIdentifier || '').trim();
    if (lookupRaw) {
      const orConds: any[] = [{ meethiId: lookupRaw }, { userName: lookupRaw }];
      if (/^\d+$/.test(lookupRaw)) orConds.push({ userId: Number(lookupRaw) });
      if (mongoose.Types.ObjectId.isValid(lookupRaw)) orConds.push({ _id: lookupRaw });
      linkedAppUser = await User.findOne({ $or: orConds, isDeleted: { $ne: true } });
      if (!linkedAppUser) {
        return sendResponse(res, 404, false, `Target user "${lookupRaw}" not found`);
      }
    }

    const finalName = String(rawName || linkedAppUser?.name || linkedAppUser?.userName || '').trim();
    const finalEmail = String(rawEmail || linkedAppUser?.email || '').trim().toLowerCase();
    const finalPhone = String(rawPhone || linkedAppUser?.phoneNumber || '').trim();

    if (!finalName || (!finalEmail && !finalPhone)) {
      return sendResponse(res, 400, false, 'Name and Email or Phone Number are required');
    }

    const plainPassword = typeof rawPassword === 'string' && rawPassword.trim().length >= 6
      ? rawPassword.trim()
      : generateStrongPassword();
    const hashedPassword = await generateSecureHash(plainPassword);
    const loginUrl = 'https://admin.yaroapp.in/login';

    if (linkedAppUser && isAppRole(linkedAppUser.role || 'user')) {
      linkedAppUser.yaroId = String(linkedAppUser.userId);
      await applyInAppRoleOption(linkedAppUser, normalizedRole, { enableAppAccess: true });
    }

    const byEmail = finalEmail ? await User.findOne({ email: finalEmail, role: { $in: [...PANEL_ACCOUNT_ROLES] } }) : null;
    const byPhone = finalPhone ? await User.findOne({ phoneNumber: finalPhone, role: { $in: [...PANEL_ACCOUNT_ROLES] } }) : null;

    let panelAccount: any = byEmail || byPhone;
    if (byEmail && byPhone && String(byEmail._id) !== String(byPhone._id)) {
      if (byPhone.isDeleted || byPhone.status === 'Deleted') {
        anonymizeSoftDeletedUser(byPhone);
        await byPhone.save();
        panelAccount = byEmail;
      } else if (byEmail.isDeleted || byEmail.status === 'Deleted') {
        anonymizeSoftDeletedUser(byEmail);
        await byEmail.save();
        panelAccount = byPhone;
      } else {
        return sendResponse(res, 409, false, 'Email and Phone Number belong to different active panel accounts');
      }
    }

    if (panelAccount && String(panelAccount.role).toLowerCase() === 'owner') {
      return sendResponse(res, 403, false, 'Owner account cannot be modified');
    }

    let createdUserId = panelAccount?.userId || (await generateUniqueId());
    const prefix = POWER_ROLE_PREFIX[normalizedRole] || 'EMP';
    const employeeCode = panelAccount?.employeeCode || `${prefix}${createdUserId}${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const specialCode = panelAccount?.specialCode || `${prefix}${String(createdUserId).slice(-6)}`;

    if (panelAccount) {
      panelAccount.name = finalName;
      if (finalEmail) panelAccount.email = finalEmail;
      if (finalPhone) panelAccount.phoneNumber = finalPhone;
      panelAccount.password = hashedPassword;
      panelAccount.role = normalizedRole as any;
      panelAccount.isDeleted = false;
      panelAccount.isBlocked = false;
      panelAccount.isBanned = false;
      panelAccount.isActive = true;
      panelAccount.status = 'Active';
      panelAccount.emailVerified = Boolean(finalEmail);
      panelAccount.phoneVerified = Boolean(finalPhone);
      panelAccount.employeeCode = employeeCode;
      panelAccount.specialCode = specialCode;
      panelAccount.loginUrl = loginUrl;
      if (linkedAppUser?.userId) panelAccount.yaroId = String(linkedAppUser.userId);
      await panelAccount.save();
    } else {
      panelAccount = await User.create({
        userId: createdUserId,
        name: finalName,
        email: finalEmail || undefined,
        phoneNumber: finalPhone || undefined,
        password: hashedPassword,
        role: normalizedRole,
        yaroId: linkedAppUser?.userId ? String(linkedAppUser.userId) : '',
        gender: 'other',
        emailVerified: Boolean(finalEmail),
        phoneVerified: Boolean(finalPhone),
        isActive: true,
        status: 'Active',
        employeeCode,
        specialCode,
        meethiId: `YC${createdUserId}`,
        loginUrl,
        createdBy: actor._id,
        parentId: actor._id,
        parentRole: actor.role,
        hierarchyPath: actor.hierarchyPath ? `${actor.hierarchyPath}/${actor._id}` : String(actor._id),
        sourceForm: 'POWER_MANAGE_APP',
      });
    }

    if (normalizedRole === 'agency' && panelAccount) {
      const AgencyModel = mongoose.model('Agency');
      const exists = await AgencyModel.findOne({ ownerId: panelAccount._id });
      if (!exists) {
        await AgencyModel.create({
          name: `${finalName} Agency`,
          ownerId: panelAccount._id,
          code: specialCode,
          commissionRate: 10,
          status: 'active',
        }).catch(() => {});
      }
    }

    return sendResponse(res, 200, true, `${normalizedRole} created & activated successfully`, {
      userId: panelAccount.userId,
      yaroId: linkedAppUser?.userId || panelAccount.yaroId || '',
      name: panelAccount.name,
      email: panelAccount.email,
      phoneNumber: panelAccount.phoneNumber,
      role: panelAccount.role,
      employeeCode: panelAccount.employeeCode,
      specialCode: panelAccount.specialCode,
      password: plainPassword,
      loginUrl,
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Failed to create admin/role account');
  }
};
