import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import sendResponse from '../utils/reponse';
import { getIOOptional, getUserRoom } from '../sockets';
import { explicitRoomPowers, hasAnyOfficialPowerAccess, normalizeAllowedRoomIds } from '../utils/roomOfficialPowers';

const escapeRegex = (val: string): string => val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isOwnerActor = (req: AuthRequest): boolean =>
  String(req.user?.role || '').trim().toLowerCase() === 'owner';

const parseAppUserId = (value: unknown): number | null => {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,15}$/.test(raw)) return null;
  const userId = Number(raw);
  return Number.isSafeInteger(userId) ? userId : null;
};

export interface OfficialPowersPayload {
  canBanRoom?: boolean;
  canBanUser?: boolean;
  canBanDevice?: boolean;
  canManageAdmins?: boolean;
  canAssignRoomAdmin?: boolean;
  canGhostEntry?: boolean;
  canBypassRoomLock?: boolean;
  canKickAnyUser?: boolean;
  canMuteAnyUser?: boolean;
  canLockAnySeat?: boolean;
  isGlobalRoomManager?: boolean;
  isFullPower?: boolean;
  roomScope?: 'all' | 'selected';
  allowedRoomIds?: string[] | string;
  canGrantAssets?: boolean;
  assetGrantMode?: 'none' | 'quota' | 'full';
  canManageVip?: boolean;
}

/**
 * Lists all users with official in-app powers or global room manager access.
 */
export const listOfficialPowerUsers = async (req: AuthRequest, res: Response) => {
  try {
    if (!isOwnerActor(req)) {
      return sendResponse(res, 403, false, 'Only Platform Owner can manage Official ID Powers');
    }
    const users = await User.find({
      $or: [
        { isGlobalRoomManager: true },
        { 'officialPowers.canBanRoom': true },
        { 'officialPowers.canBanUser': true },
        { 'officialPowers.canBanDevice': true },
        { 'officialPowers.canManageAdmins': true },
        { 'officialPowers.canAssignRoomAdmin': true },
        { 'officialPowers.canGhostEntry': true },
        { 'officialPowers.canKickAnyUser': true },
        { 'officialPowers.canMuteAnyUser': true },
        { 'officialPowers.canLockAnySeat': true },
        { 'officialPowers.isGlobalRoomManager': true },
        { 'officialPowers.isFullPower': true },
        { 'officialPowers.canBypassRoomLock': true },
        { 'officialPowers.canGrantAssets': true },
        { 'officialPowers.canManageVip': true },
      ],
      isDeleted: { $ne: true },
    })
      .select('userId name userName image role officialPowers isGlobalRoomManager isBlocked status createdAt updatedAt')
      .sort({ updatedAt: -1 })
      .lean();

    const formatted = users.map((u: any) => ({
      userId: u.userId,
      name: u.name || 'User #' + u.userId,
      userName: u.userName || '',
      image: u.image || '',
      role: u.role || 'user',
      isBlocked: Boolean(u.isBlocked),
      status: u.status || 'Active',
      isGlobalRoomManager: Boolean(u.isGlobalRoomManager || u.officialPowers?.isGlobalRoomManager),
      officialPowers: explicitRoomPowers(u),
      updatedAt: u.updatedAt,
      createdAt: u.createdAt,
    }));

    return sendResponse(res, 200, true, 'Official power users retrieved successfully', formatted);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Could not fetch official power users');
  }
};

/**
 * Searches a user by numeric userId, phone, name or userName to inspect or grant powers.
 */
export const searchUserForPowers = async (req: AuthRequest, res: Response) => {
  try {
    if (!isOwnerActor(req)) {
      return sendResponse(res, 403, false, 'Only Platform Owner can manage Official ID Powers');
    }
    const rawQuery = req.query.q ?? req.query.query ?? req.query.search ?? req.query.userId ?? req.query.identifier;
    const q = String(rawQuery || '').trim();
    if (!q) {
      return sendResponse(res, 400, false, 'Please provide a search term (numeric ID, name, username, or phone)');
    }

    const numericId = parseAppUserId(q);
    const cleanHandle = q.replace(/^@+/, '');
    const safeRegex = new RegExp(escapeRegex(q), 'i');
    const safeHandleRegex = new RegExp(escapeRegex(cleanHandle), 'i');
    const conditions: any[] = [];

    if (numericId !== null) {
      conditions.push({ userId: numericId });
    }
    if (/^\d+$/.test(q)) {
      conditions.push({
        $expr: {
          $regexMatch: {
            input: { $toString: { $ifNull: ['$userId', ''] } },
            regex: escapeRegex(q),
            options: 'i',
          },
        },
      });
    }
    if (mongoose.Types.ObjectId.isValid(q)) {
      conditions.push({ _id: q });
    }
    conditions.push(
      { userName: safeHandleRegex },
      { name: safeRegex },
      { phoneNumber: safeRegex },
      { email: safeRegex },
      { meethiId: safeRegex },
      { uniqueId: safeRegex },
      { customDisplayId: safeRegex },
      { displayId: safeRegex },
      { employeeCode: safeRegex },
      { specialCode: safeRegex }
    );

    const users = await User.find({
      $or: conditions,
      isDeleted: { $ne: true },
    })
      .select('userId name userName image role officialPowers isGlobalRoomManager isBlocked status diamonds coins level meethiId uniqueId customDisplayId displayId')
      .limit(25)
      .lean();

    users.sort((a: any, b: any) => {
      const aExact = numericId !== null && Number(a.userId) === numericId ? 1 : 0;
      const bExact = numericId !== null && Number(b.userId) === numericId ? 1 : 0;
      return bExact - aExact;
    });

    const formatted = users.map((u: any) => ({
      userId: u.userId,
      meethiId: u.meethiId || '',
      uniqueId: u.uniqueId || u.customDisplayId || u.displayId || '',
      name: u.name || 'User #' + u.userId,
      userName: u.userName || '',
      image: u.image || '',
      role: u.role || 'user',
      level: u.level || 1,
      diamonds: u.diamonds || 0,
      coins: u.coins || 0,
      isBlocked: Boolean(u.isBlocked),
      status: u.status || 'Active',
      isGlobalRoomManager: Boolean(u.isGlobalRoomManager || u.officialPowers?.isGlobalRoomManager),
      officialPowers: explicitRoomPowers(u),
    }));

    return sendResponse(res, 200, true, 'Users found', formatted);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Error searching user');
  }
};

/**
 * Grants, updates, or adjusts checkboxes of official powers for a specific User ID.
 */
export const setOfficialPowers = async (req: AuthRequest, res: Response) => {
  try {
    if (!isOwnerActor(req)) {
      return sendResponse(res, 403, false, 'Only Platform Owner can manage Official ID Powers');
    }
    const userId = parseAppUserId(req.body?.userId);
    if (userId === null) {
      return sendResponse(res, 400, false, 'Please enter a valid numeric app user ID');
    }

    const powers: OfficialPowersPayload = req.body?.powers || {};
    const target = await User.findOne({ userId, isDeleted: { $ne: true } });
    if (!target) {
      return sendResponse(res, 404, false, 'App user not found with ID ' + userId);
    }

    const fullPower = Boolean(powers.isFullPower);
    const updatedPowers: any = {
      canBanRoom: fullPower || Boolean(powers.canBanRoom),
      canBanUser: fullPower || Boolean(powers.canBanUser),
      canBanDevice: fullPower || Boolean(powers.canBanDevice),
      canManageAdmins: fullPower || Boolean(powers.canManageAdmins),
      canAssignRoomAdmin: fullPower || Boolean(powers.canAssignRoomAdmin),
      canGhostEntry: fullPower || Boolean(powers.canGhostEntry),
      canBypassRoomLock: fullPower || Boolean(powers.canBypassRoomLock || powers.canGhostEntry),
      canKickAnyUser: fullPower || Boolean(powers.canKickAnyUser),
      canMuteAnyUser: fullPower || Boolean(powers.canMuteAnyUser),
      canLockAnySeat: fullPower || Boolean(powers.canLockAnySeat),
      isGlobalRoomManager: fullPower || Boolean(powers.isGlobalRoomManager),
      isFullPower: fullPower,
      roomScope: fullPower ? 'all' : (powers.roomScope === 'selected' ? 'selected' : 'all'),
      allowedRoomIds: fullPower ? [] : normalizeAllowedRoomIds(powers.allowedRoomIds),
      canGrantAssets: fullPower || Boolean(powers.canGrantAssets) || powers.assetGrantMode === 'full' || powers.assetGrantMode === 'quota',
      assetGrantMode: fullPower ? 'full' : (powers.assetGrantMode === 'full' ? 'full' : (powers.assetGrantMode === 'quota' || powers.canGrantAssets) ? 'quota' : 'none'),
      canManageVip: fullPower || Boolean(powers.canManageVip),
      ghostSettings: {
        stealthEnabled: Boolean((target as any)?.officialPowers?.ghostSettings?.stealthEnabled),
        hideEntryAndFrame: (target as any)?.officialPowers?.ghostSettings?.hideEntryAndFrame !== false,
      },
    };

    const effectiveIsGlobalManager = Boolean(updatedPowers.isGlobalRoomManager || updatedPowers.canBanRoom || updatedPowers.isFullPower);

    target.officialPowers = updatedPowers;
    target.isGlobalRoomManager = effectiveIsGlobalManager;
    if (typeof (target as any).markModified === 'function') (target as any).markModified('officialPowers');
    await target.save();

    // Emit real-time notification to user's mobile app socket room
    const io = getIOOptional();
    if (io) {
      io.to(getUserRoom(String(target.userId))).emit('voice_room:official_powers_updated', {
        userId: target.userId,
        officialPowers: explicitRoomPowers(target),
        isGlobalRoomManager: effectiveIsGlobalManager,
      });
      io.to(getUserRoom(String(target.userId))).emit('official_powers:updated', {
        userId: target.userId,
        officialPowers: explicitRoomPowers(target),
        isGlobalRoomManager: effectiveIsGlobalManager,
      });
      io.to(getUserRoom(String(target.userId))).emit('voice_room:manager_role_updated', {
        isGlobalRoomManager: effectiveIsGlobalManager,
      });
    }

    return sendResponse(res, 200, true, 'Official ID powers updated successfully', {
      userId: target.userId,
      name: target.name,
      userName: target.userName,
      image: target.image,
      role: target.role,
      officialPowers: updatedPowers,
      isGlobalRoomManager: effectiveIsGlobalManager,
      hasAnyActivePower: hasAnyOfficialPowerAccess(target),
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Could not update official ID powers');
  }
};

/**
 * Revokes all official in-app powers from a User ID.
 */
export const revokeAllOfficialPowers = async (req: AuthRequest, res: Response) => {
  try {
    if (!isOwnerActor(req)) {
      return sendResponse(res, 403, false, 'Only Platform Owner can manage Official ID Powers');
    }
    const userId = parseAppUserId(req.params.userId);
    if (userId === null) {
      return sendResponse(res, 400, false, 'Invalid app user ID');
    }

    const target = await User.findOneAndUpdate(
      { userId, isDeleted: { $ne: true } },
      {
        $set: {
          isGlobalRoomManager: false,
          officialPowers: {
            canBanRoom: false,
            canBanUser: false,
            canBanDevice: false,
            canManageAdmins: false,
            canAssignRoomAdmin: false,
            canGhostEntry: false,
            canBypassRoomLock: false,
            canKickAnyUser: false,
            canMuteAnyUser: false,
            canLockAnySeat: false,
            isGlobalRoomManager: false,
            isFullPower: false,
            roomScope: 'all',
            allowedRoomIds: [],
            canGrantAssets: false,
            assetGrantMode: 'none',
            canManageVip: false,
            ghostSettings: {
              stealthEnabled: false,
              hideEntryAndFrame: true,
            },
          },
        },
      },
      { new: true }
    ).select('userId name userName image role officialPowers isGlobalRoomManager');

    if (!target) {
      return sendResponse(res, 404, false, 'App user not found');
    }

    // Emit real-time revoking event to user's mobile app
    const io = getIOOptional();
    if (io) {
      io.to(getUserRoom(String(target.userId))).emit('voice_room:official_powers_updated', {
        userId: target.userId,
        officialPowers: target.officialPowers,
        isGlobalRoomManager: false,
      });
      io.to(getUserRoom(String(target.userId))).emit('voice_room:manager_role_updated', {
        isGlobalRoomManager: false,
      });
    }

    return sendResponse(res, 200, true, 'All official powers revoked from ID ' + userId, target);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || 'Could not revoke official powers');
  }
};
