import { canEnterLockedRoom, roomPinGrantKey, roomPinVersion } from '../utils/roomLockAccess';
import { resizeRoomSeats, validateRoomSeatCount } from '../utils/roomSeatRules';
import { getNextRoomId } from '../utils/roomIdGenerator';
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import jwt from 'jsonwebtoken';
import { config } from '../configs/envConfig';
import agoraToken from 'agora-token';
const { RtcTokenBuilder, RtcRole } = agoraToken;
import { getAgoraCredentials } from './settingsController';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { getVoiceRoomState, withRoomSeatLock, getUserOfficialPowers } from '../sockets/voiceRoomSocket';
import { hasRoomVoicePublisherAccess } from '../utils/roomVoiceAuthorization';

export const getVoiceClubConfig = async (req: Request, res: Response) => {
  try {
    return res.status(200).json({
      success: true,
      data: {
        appName: 'Yaro',
        package: 'yaro.vc.app',
        deepLinkScheme: 'voiceclub://',
        version: '2.0.0',
        features: {
          voiceCallsEnabled: true,
          videoCallsEnabled: true,
          giftExchangeEnabled: true,
          vipLoungesEnabled: true,
          instantMatchingEnabled: true,
        },
        bannerNotice: 'Welcome to Yaro! Connect with vibrant hosts instantly.',
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const joinVoiceQueue = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?._id || req.body.userId;
    const { preferredLanguage, callType } = req.body;

    if (!userId) {
      return res.status(400).json({ success: false, message: 'User ID is required' });
    }

    return res.status(200).json({
      success: true,
      message: 'Successfully queued for Yaro audio lounge match',
      data: {
        queueTicketId: `VCQ-${Date.now()}-${userId.toString().slice(-4)}`,
        status: 'WAITING',
        estimatedWaitSeconds: 15,
        preferredLanguage: preferredLanguage || 'English',
        callType: callType || 'voice',
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getVipRewards = async (req: Request, res: Response) => {
  try {
    return res.status(200).json({
      success: true,
      data: {
        tiers: [
          { name: 'Bronze Club', minCoinsSpent: 1000, callDiscountPercent: 5, badgeUrl: '/uploads/badges/bronze.png' },
          { name: 'Silver Club', minCoinsSpent: 5000, callDiscountPercent: 10, badgeUrl: '/uploads/badges/silver.png' },
          { name: 'Gold Club', minCoinsSpent: 20000, callDiscountPercent: 15, badgeUrl: '/uploads/badges/gold.png' },
          { name: 'Diamond VIP Club', minCoinsSpent: 100000, callDiscountPercent: 25, badgeUrl: '/uploads/badges/diamond.png' },
        ],
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

import mongoose from 'mongoose';
import { Room } from '../models/room.model';
import { User } from '../models/user.model';
import redis from '../configs/redisConfig';
import bcrypt from 'bcryptjs';
import { getIOOptional } from '../sockets';

// Single-flight + L1 memory mirror to prevent cache stampedes under high concurrency
const roomsBaseInFlight = new Map<string, Promise<any[]>>();
const roomsBaseMemCache = new Map<string, { data: any[]; expiresAt: number }>();
const ROOMS_BASE_MEM_TTL_MS = 5000;
const ROOMS_BASE_REDIS_TTL_SEC = 15;

const normalizeRoomId = (id: string): string => {
  const clean = String(id || '').trim();
  if (/^10000\d{3}$/.test(clean)) {
    const lastDigits = clean.slice(5);
    return `100000000${lastDigits}`.slice(-10);
  }
  return clean;
};

const extractActiveRoomLockExpiry = (userDoc: any, nowMs = Date.now()): Date | null => {
  if (!userDoc) return null;
  let maxExpMs = userDoc.roomLockExpiresAt ? new Date(userDoc.roomLockExpiresAt).getTime() : 0;
  if (Array.isArray(userDoc.storeInventory)) {
    userDoc.storeInventory.forEach((inv: any) => {
      const cat = String(inv?.category || '').trim().toLowerCase();
      if (cat === 'room lock' || cat === 'room_lock') {
        const expMs = inv?.expiresAt ? new Date(inv.expiresAt).getTime() : 0;
        if (expMs > maxExpMs) maxExpMs = expMs;
      }
    });
  }
  return maxExpMs > nowMs ? new Date(maxExpMs) : null;
};

const getUserActiveRoomLock = async (authUserId: string, powers?: any): Promise<{ allowed: boolean; expiresAt: Date | null; isManager: boolean }> => {
  if (powers?.isGlobalRoomManager) {
    return { allowed: true, expiresAt: null, isManager: true };
  }
  if (!authUserId) return { allowed: false, expiresAt: null, isManager: false };
  const userLookup: any[] = [];
  if (mongoose.Types.ObjectId.isValid(authUserId)) userLookup.push({ _id: authUserId });
  if (!isNaN(Number(authUserId))) userLookup.push({ userId: Number(authUserId) });
  if (userLookup.length === 0) return { allowed: false, expiresAt: null, isManager: false };

  const userDoc: any = await User.findOne({ $or: userLookup })
    .select('roomLockExpiresAt storeInventory')
    .lean();
  const expiresAt = extractActiveRoomLockExpiry(userDoc);
  return { allowed: Boolean(expiresAt), expiresAt, isManager: false };
};

export const unlockExpiredRoom = async (roomDocOrLean: any): Promise<void> => {
  if (!roomDocOrLean?._id) return;
  try {
    await Room.updateOne(
      { _id: roomDocOrLean._id },
      { $set: { isLocked: false, mode: 'Public', lockExpiresAt: null }, $unset: { pinHash: 1 } }
    );
    const canonicalChannel = normalizeRoomId(String(roomDocOrLean.channelName || ''));
    if (canonicalChannel) {
      const roomKey = `voice_room:${canonicalChannel}`;
      const rawState = await redis.get(roomKey);
      if (rawState) {
        const state = JSON.parse(rawState);
        state.isLocked = false;
        state.hasPin = false;
        state.mode = 'Public';
        await redis.set(roomKey, JSON.stringify(state), 'EX', 86400);
      }
      const io = getIOOptional();
      if (io) {
        const payload = {
          roomId: canonicalChannel,
          isLocked: false,
          hasPin: false,
          mode: 'Public',
          expired: true,
        };
        io.to(`voice_room_channel:${canonicalChannel}`).emit('voice_room:details_updated', payload);
        io.to(`room:${canonicalChannel}`).emit('voice_room:details_updated', payload);
        io.emit('voiceRoomUpdated', { roomId: canonicalChannel, isLocked: false });
      }
    }
  } catch (err) {
    console.warn('[unlockExpiredRoom] Warning:', (err as any)?.message);
  }
};

export const sweepExpiredRoomLocks = async (): Promise<number> => {
  try {
    const now = new Date();
    const lockedRooms: any[] = await Room.find({ isLocked: true })
      .populate('ownerId', 'roomLockExpiresAt storeInventory isGlobalRoomManager role officialPowers')
      .select('_id channelName ownerId isLocked lockExpiresAt')
      .lean();

    let unlockedCount = 0;
    for (const room of lockedRooms) {
      const lockExpMs = room?.lockExpiresAt ? new Date(room.lockExpiresAt).getTime() : 0;
      const owner = room?.ownerId as any;
      const ownerActiveExp = extractActiveRoomLockExpiry(owner, now.getTime());
      const ownerIsManager = Boolean(
        owner?.isGlobalRoomManager ||
        owner?.officialPowers?.isGlobalRoomManager ||
        ['owner', 'admin', 'superAdmin', 'operator'].includes(String(owner?.role || ''))
      );

      const isExplicitlyExpired = lockExpMs > 0 && lockExpMs <= now.getTime();
      const isLegacyWithoutPrivilege = lockExpMs === 0 && !ownerActiveExp && !ownerIsManager;

      if (isExplicitlyExpired || isLegacyWithoutPrivilege) {
        await unlockExpiredRoom(room);
        unlockedCount += 1;
      }
    }

    await User.updateMany(
      { roomLockExpiresAt: { $lte: now } },
      { $set: { roomLockExpiresAt: null } }
    );
    return unlockedCount;
  } catch (err) {
    console.warn('[sweepExpiredRoomLocks] Warning:', (err as any)?.message);
    return 0;
  }
};

const resolveRequesterObjectId = (req: Request): string => {
  const authUser = (req as any).user;
  const directId = String(authUser?.id || authUser?._id || '').trim();
  if (directId && Types.ObjectId.isValid(directId)) return directId;

  const rawAuth = String(req.header('Authorization') || '');
  const token = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : String((req.query as any)?.token || '').trim();
  if (!token) return '';
  try {
    const decoded: any = jwt.verify(token, config.JWT_ACCESS_SECRET);
    const decodedId = String(decoded?.id || decoded?._id || '').trim();
    return Types.ObjectId.isValid(decodedId) ? decodedId : '';
  } catch {
    return '';
  }
};

const getMutualBlockedOwnerIds = async (requesterId: string): Promise<Set<string>> => {
  const excluded = new Set<string>();
  if (!requesterId || !Types.ObjectId.isValid(requesterId)) return excluded;
  try {
    const [requesterDoc, blockedByDocs] = await Promise.all([
      User.findById(requesterId).select('blockedUsers').lean(),
      User.find({ blockedUsers: requesterId }).select('_id').lean(),
    ]);
    for (const id of (requesterDoc as any)?.blockedUsers || []) {
      if (id) excluded.add(String(id));
    }
    for (const doc of blockedByDocs || []) {
      if ((doc as any)?._id) excluded.add(String((doc as any)._id));
    }
  } catch (err) {
    console.warn('[voiceClubController] getMutualBlockedOwnerIds warning:', err);
  }
  return excluded;
};

export const getAllActiveVoiceRooms = async (req: Request, res: Response) => {
  try {
    const requesterId = resolveRequesterObjectId(req);
    const mutualBlockedOwnerIds = await getMutualBlockedOwnerIds(requesterId);
    const { category, search, country, limit = 50 } = req.query;
    const filter: any = { isActive: { $ne: false } };
    if (category && category !== 'All' && category !== 'Popular') {
      filter.category = category;
    }
    if (typeof country === 'string' && country.trim()) {
      const trimmedCountry = country.trim();
      const escapedCountry = trimmedCountry.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const countryRegex = new RegExp(`^${escapedCountry}$`, 'i');
      const isIndia = /^india$/i.test(trimmedCountry) || /^in$/i.test(trimmedCountry);

      const userConditions: any[] = [
        { 'country.name': countryRegex },
        { 'country.code': countryRegex },
        { 'country': countryRegex },
      ];

      // Default fallback: if filtering for India, also match users with no country set
      if (isIndia) {
        userConditions.push(
          { 'country.name': { $in: ['', null] } },
          { 'country': { $in: ['', null] } },
          { country: { $exists: false } }
        );
      }

      const owners = await User.find({ $or: userConditions }).select('_id').lean();
      filter.ownerId = { $in: owners.map(owner => owner._id) };
    }
    if (search) {
      const searchStr = String(search).trim();
      const escaped = searchStr.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');

      const userOr: any[] = [
        { name: regex },
        { userName: regex },
        { meethiId: regex },
        { uniqueId: regex },
        { customDisplayId: regex },
        { displayId: regex },
        {
          $expr: {
            $regexMatch: {
              input: { $toString: "$userId" },
              regex: escaped,
              options: "i",
            },
          },
        },
      ];
      if (!isNaN(Number(searchStr))) {
        userOr.push({ userId: Number(searchStr) });
      }
      const matchingUsers = await User.find({ $or: userOr }).select('_id').lean();
      const matchingUserIds = matchingUsers.map(u => u._id);

      filter.$or = [
        { title: regex },
        { channelName: regex },
        { category: regex },
        { about: regex },
        ...(matchingUserIds.length ? [{ ownerId: { $in: matchingUserIds } }] : []),
      ];
    }
    const roomsCacheKey = !search
      ? `cache:voice_rooms_base:${String(category || 'all')}:${String(country || 'all').toLowerCase()}:${Math.max(Number(limit) * 2, 100)}`
      : null;
    let rooms: any[] = [];
    if (roomsCacheKey) {
      const memHit = roomsBaseMemCache.get(roomsCacheKey);
      if (memHit && memHit.expiresAt > Date.now()) {
        rooms = memHit.data;
      } else {
        try {
          const cachedRooms = await redis.get(roomsCacheKey);
          if (cachedRooms) {
            const parsed = JSON.parse(cachedRooms);
            if (Array.isArray(parsed)) {
              rooms = parsed;
              roomsBaseMemCache.set(roomsCacheKey, { data: rooms, expiresAt: Date.now() + ROOMS_BASE_MEM_TTL_MS });
            }
          }
        } catch (_) {}
      }
    }
    if (!rooms.length) {
      const fetchRooms = () =>
        Room.find(filter)
          .populate('ownerId', 'userId name image avatar gender meethiId country uniqueId customDisplayId displayId storeInventory equippedCustomId roomLockExpiresAt')
          .sort({ updatedAt: -1 })
          .limit(Math.max(Number(limit) * 2, 100))
          .lean();

      if (roomsCacheKey) {
        let inflight = roomsBaseInFlight.get(roomsCacheKey);
        if (!inflight) {
          inflight = fetchRooms()
            .then((result) => {
              if (result.length > 0) {
                roomsBaseMemCache.set(roomsCacheKey, { data: result, expiresAt: Date.now() + ROOMS_BASE_MEM_TTL_MS });
                redis.setex(roomsCacheKey, ROOMS_BASE_REDIS_TTL_SEC, JSON.stringify(result)).catch(() => {});
              }
              return result;
            })
            .finally(() => {
              roomsBaseInFlight.delete(roomsCacheKey);
            });
          roomsBaseInFlight.set(roomsCacheKey, inflight);
        }
        rooms = await inflight;
      } else {
        rooms = await fetchRooms();
      }
    }

    // Query Redis for live room states
    const roomKeys = rooms.map((r: any) => `voice_room:${normalizeRoomId(r.channelName)}`);
    let redisStates: (string | null)[] = [];
    try {
      if (roomKeys.length > 0) {
        redisStates = await redis.mget(roomKeys);
      }
    } catch (e) {
      console.warn('[getAllActiveVoiceRooms] Redis mget warning:', e);
    }

    const roomStateById = new Map<string, string | null>();
    rooms.forEach((orig: any, idx: number) => {
      roomStateById.set(String(orig._id), redisStates[idx] ?? null);
    });

    const formattedRooms: any[] = [];
    const seenOwnerIds = new Set<string>();

    // Sort rooms so that official 9-digit rooms take precedence over duplicate user-id rooms
    const sortedRooms = [...rooms].sort((a: any, b: any) => {
      const aOwner = (a.ownerId as any) || {};
      const bOwner = (b.ownerId as any) || {};
      const aIsUserRoom = String(a.channelName) === String(aOwner.userId);
      const bIsUserRoom = String(b.channelName) === String(bOwner.userId);
      if (aIsUserRoom && !bIsUserRoom) return 1;
      if (!aIsUserRoom && bIsUserRoom) return -1;
      return 0;
    });

    sortedRooms.forEach((r: any) => {
      const ownerObjId = String(r?.ownerId?._id || r?.ownerId || '').trim();
      if (ownerObjId && mutualBlockedOwnerIds.has(ownerObjId)) {
        return;
      }
      let onlineCount = 0;
      const participantAvatars: string[] = [];
      const seenAvatarUrls = new Set<string>();
      const pushAvatar = (rawUrl: any) => {
        const url = String(rawUrl || '').trim();
        if (!url || seenAvatarUrls.has(url)) return;
        seenAvatarUrls.add(url);
        participantAvatars.push(url);
      };
      const rawState = roomStateById.get(String(r._id)) ?? null;
      if (rawState) {
        try {
          const parsed = JSON.parse(rawState);
          if (parsed?.onlineUsers && typeof parsed.onlineUsers === 'object') {
            const onlineEntries = Object.values(parsed.onlineUsers) as any[];
            onlineCount = onlineEntries.length;
            if (onlineCount > 0) {
              const onlineIdSet = new Set(
                onlineEntries
                  .flatMap((u: any) => [u?.userId, u?.id, u?._id])
                  .filter(Boolean)
                  .map((v: any) => String(v))
              );
              if (Array.isArray(parsed?.seats)) {
                parsed.seats.forEach((seat: any) => {
                  const seatUid = String(seat?.user?.userId || seat?.user?.id || seat?.user?._id || '');
                  if (seat?.user && seatUid && onlineIdSet.has(seatUid)) {
                    pushAvatar(seat.user.avatar || seat.user.image || seat.user.profilePic);
                  }
                });
              }
              onlineEntries.forEach((u: any) => {
                if (participantAvatars.length < 8) {
                  pushAvatar(u?.avatar || u?.image || u?.profilePic);
                }
              });
            }
          }
        } catch (_) {}
      }

      const isPinned = Boolean(r.isPinned);
      const pinnedOrder = Number(r.pinnedOrder || 0);
      const isOfficialPinned = Boolean((r as any).isOfficialPinned);

      // Rule: "and agar us room me koe nhi to room dikhe hi nhi... chahe un room me koe ho ya na ho lekin room pin me rahe"
      // If 0 users and NOT pinned (or official-pinned), hide the room completely!
      if (onlineCount === 0 && !isPinned && !isOfficialPinned) {
        return;
      }

      const owner = (r.ownerId as any) || {};
      const ownerKey = String(owner._id || owner.userId || '');
      if (ownerKey) {
        if (seenOwnerIds.has(ownerKey)) return; // Strictly one room per owner!
        // Prevent showing room created with userId if owner has canonical room
        if (String(r.channelName) === String(owner.userId)) {
          const hasCanonical = rooms.some(
            (other: any) =>
              String((other.ownerId as any)?._id || (other.ownerId as any)?.userId) === ownerKey &&
              String(other.channelName) !== String(owner.userId)
          );
          if (hasCanonical) return;
        }
        seenOwnerIds.add(ownerKey);
      }
      const hostId = String(owner.userId || owner.meethiId || owner._id || r.channelName);
      const canonicalRoomId = String(r.channelName);
      const displayRoomId = String((r as any).customDisplayId || (r as any).uniqueId || canonicalRoomId).trim();

      let badgeUrl = String((r as any).badgeUrl || (r as any).badgeIconUrl || '').trim();
      if (/frame/i.test(badgeUrl)) badgeUrl = '';
      let uniqueIdBadge = (r as any).uniqueIdBadge || null;
      if (uniqueIdBadge?.badgeIconUrl && /frame/i.test(uniqueIdBadge.badgeIconUrl)) {
        uniqueIdBadge = null;
      }
      if (!badgeUrl && owner) {
        const inventoryList = Array.isArray(owner.storeInventory) ? owner.storeInventory : [];
        const targetId = String(owner.customDisplayId || owner.equippedCustomId || owner.uniqueId || owner.displayId || '').trim();
        const uniqueInv = inventoryList.find((it: any) => {
          const cat = String(it.category || it.type || '').toLowerCase().trim();
          if (/frame|theme|bubble|tassel|wave|skin|entry|vehicle/i.test(cat)) return false;
          const isBadgeCategory = ['unique id', 'unique_id', 'custom id', 'custom_id', 'badge', 'id'].includes(cat);
          const itemDisplayId = String(it.metadata?.uniqueDisplayId || it.metadata?.displayId || it.uniqueId || '').trim();
          const matchesId = Boolean(targetId && itemDisplayId && targetId === itemDisplayId);
          return isBadgeCategory || matchesId;
        });
        const candidateBadgeUrl = String(uniqueInv?.metadata?.badgeIconUrl || uniqueInv?.metadata?.badgeUrl || (['unique id', 'unique_id', 'badge', 'custom id'].includes(String(uniqueInv?.category || '').toLowerCase()) ? (uniqueInv?.animationUrl || uniqueInv?.imageUrl) : '') || '').trim();
        if (candidateBadgeUrl && !/frame/i.test(candidateBadgeUrl)) {
          badgeUrl = candidateBadgeUrl;
          uniqueIdBadge = {
            badgeName: uniqueInv?.metadata?.badgeName || 'VIP ID',
            badgeIconUrl: badgeUrl,
            animationType: 'svga',
          };
        }
      }

      const lockExpired = Boolean(
        (r as any).isLocked &&
        (r as any).lockExpiresAt &&
        new Date((r as any).lockExpiresAt).getTime() <= Date.now()
      );
      if (lockExpired) {
        void unlockExpiredRoom(r);
      }

      formattedRooms.push({
        id: canonicalRoomId, // Canonical room channel ID
        roomId: canonicalRoomId,
        channelName: canonicalRoomId,
        customDisplayId: (r as any).customDisplayId || null,
        uniqueId: (r as any).uniqueId || displayRoomId,
        displayRoomId,
        legacyId: (r as any).legacyId || null,
        isCustomId: Boolean((r as any).isCustomId),
        badgeUrl: badgeUrl,
        uniqueIdBadge: uniqueIdBadge,
        title: r.title,
        about: r.about || '',
        hostName: owner.name || 'Host',
        hostId,
        country: owner.country?.name || (typeof owner.country === 'string' ? owner.country : '') || (r as any).country || 'India',
        flag: owner.country?.flag || (r as any).flag || '🇮🇳',
        ownerId: owner._id,
        coverImage: r.coverImage || owner.image || owner.avatar || '',
        hostAvatar: owner.image || owner.avatar || '',
        participantAvatars: participantAvatars.slice(0, 8),
        onlineCount: String(onlineCount),
        category: r.category || 'Chat 💬',
        roomType: resolveRoomType((r as any).roomType, r.category),
        mode: lockExpired ? 'Public' : (r.mode || 'Public'),
        isLocked: Boolean(!lockExpired && (r as any).isLocked && (r as any).pinHash),
        hasPin: Boolean(!lockExpired && (r as any).pinHash),
        lockExpiresAt: lockExpired ? null : ((r as any).lockExpiresAt || null),
        seatCount: r.seatCount || 8,
        isActive: r.isActive,
        isPinned,
        pinnedOrder,
        pinnedAt: r.pinnedAt,
        isOfficialPinned,
        officialPinnedAt: (r as any).officialPinnedAt || null,
        createdAt: (r as any).createdAt || r.pinnedAt || null,
        updatedAt: (r as any).updatedAt || r.pinnedAt || null,
      });
    });

    // Sort: Pinned rooms first by pinnedOrder ASC (1, 2, 3...), then by onlineCount DESC, then updatedAt
    formattedRooms.sort((a, b) => {
      if (a.isPinned && !b.isPinned) return -1;
      if (!a.isPinned && b.isPinned) return 1;
      if (a.isPinned && b.isPinned) {
        if (a.pinnedOrder !== b.pinnedOrder) {
          return a.pinnedOrder - b.pinnedOrder;
        }
        return new Date(b.pinnedAt || 0).getTime() - new Date(a.pinnedAt || 0).getTime();
      }
      return Number(b.onlineCount) - Number(a.onlineCount);
    });

    const finalRooms = formattedRooms.slice(0, Number(limit));

    return res.status(200).json({
      success: true,
      data: {
        rooms: finalRooms,
        total: finalRooms.length,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getMyVoiceRoom = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const room = await Room.findOne({ ownerId: user.id || user._id, isArchived: { $ne: true } })
      .sort({ isCustomId: -1, updatedAt: -1 })
      .select('+pinHash')
      .populate('ownerId', 'userId name image avatar gender meethiId country equippedFrame equippedFrameAsset uniqueId customDisplayId displayId storeInventory equippedCustomId')
      .lean();

    if (!room) {
      return res.status(200).json({
        success: true,
        data: { exists: false, room: null },
      });
    }

    const owner = (room.ownerId as any) || {};
    const hostId = String(owner.userId || owner.meethiId || owner._id || room.channelName);
    const canonicalRoomId = String(room.channelName);
    const displayRoomId = String((room as any).customDisplayId || (room as any).uniqueId || canonicalRoomId).trim();

    let badgeUrl = String((room as any).badgeUrl || (room as any).badgeIconUrl || '').trim();
    if (/frame/i.test(badgeUrl)) badgeUrl = '';
    let uniqueIdBadge = (room as any).uniqueIdBadge || null;
    if (uniqueIdBadge?.badgeIconUrl && /frame/i.test(uniqueIdBadge.badgeIconUrl)) {
      uniqueIdBadge = null;
    }
    if (!badgeUrl && owner) {
      const inventoryList = Array.isArray(owner.storeInventory) ? owner.storeInventory : (Array.isArray(user.storeInventory) ? user.storeInventory : []);
      const targetId = String(owner.customDisplayId || user.customDisplayId || owner.equippedCustomId || user.equippedCustomId || owner.uniqueId || user.uniqueId || '').trim();
      const uniqueInv = inventoryList.find((it: any) => {
        const cat = String(it.category || it.type || '').toLowerCase().trim();
        if (/frame|theme|bubble|tassel|wave|skin|entry|vehicle/i.test(cat)) return false;
        const isBadgeCategory = ['unique id', 'unique_id', 'custom id', 'custom_id', 'badge', 'id'].includes(cat);
        const itemDisplayId = String(it.metadata?.uniqueDisplayId || it.metadata?.displayId || it.uniqueId || '').trim();
        const matchesId = Boolean(targetId && itemDisplayId && targetId === itemDisplayId);
        return isBadgeCategory || matchesId;
      });
      const candidateBadgeUrl = String(uniqueInv?.metadata?.badgeIconUrl || uniqueInv?.metadata?.badgeUrl || (['unique id', 'unique_id', 'badge', 'custom id'].includes(String(uniqueInv?.category || '').toLowerCase()) ? (uniqueInv?.animationUrl || uniqueInv?.imageUrl) : '') || '').trim();
      if (candidateBadgeUrl && !/frame/i.test(candidateBadgeUrl)) {
        badgeUrl = candidateBadgeUrl;
        uniqueIdBadge = {
          badgeName: uniqueInv?.metadata?.badgeName || 'VIP ID',
          badgeIconUrl: badgeUrl,
          animationType: 'svga',
        };
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        exists: true,
        room: {
          id: canonicalRoomId,
          roomId: canonicalRoomId,
          channelName: canonicalRoomId,
          customDisplayId: (room as any).customDisplayId || null,
          uniqueId: (room as any).uniqueId || displayRoomId,
          displayRoomId,
          legacyId: (room as any).legacyId || null,
          isCustomId: Boolean((room as any).isCustomId),
          badgeUrl: badgeUrl,
          uniqueIdBadge: uniqueIdBadge,
          title: room.title,
          about: (room as any).about || '',
          hostName: owner.name || user.name || 'You',
          hostId,
          country: owner.country?.name || '',
          flag: owner.country?.flag || '',
          ownerId: owner._id || user.id,
          coverImage: (room as any).coverImage || owner.image || user.image || '',
          hostEquippedFrame: owner.equippedFrameAsset || owner.equippedFrame || null,
          hostEquippedFrameAsset: owner.equippedFrameAsset || null,
          onlineCount: '0',
          category: room.category || 'Chat 💬',
          roomType: resolveRoomType((room as any).roomType, room.category),
          mode: (room as any).mode || 'Public',
          isLocked: Boolean((room as any).isLocked && (room as any).pinHash),
          hasPin: Boolean((room as any).pinHash),
          seatCount: (room as any).seatCount || 8,
          showSeatCharm: Boolean((room as any).showSeatCharm),
          isSelfHost: true,
        },
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const resolveRoomType = (rawType?: any, rawCategory?: any): 'chat' | 'music' | 'dating' | 'gaming' | 'chill' | 'pk' | 'video' => {
  const t = String(rawType || '').trim().toLowerCase();
  const c = String(rawCategory || '').trim().toLowerCase();
  if (t === 'video' || /video/.test(c)) return 'video';
  if (t === 'pk' || /\bpk\b/.test(c)) return 'pk';
  if (t === 'music' || /music/.test(c)) return 'music';
  if (t === 'dating' || /dating/.test(c)) return 'dating';
  if (t === 'gaming' || /gaming/.test(c)) return 'gaming';
  if (t === 'chill' || /chill/.test(c)) return 'chill';
  return 'chat';
};

export const createOrUpdateMyVoiceRoom = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const targetRoomId = String(req.body?.roomId || req.body?.channelName || req.body?.id || '').trim();
    const isGlobalManager = (await getUserOfficialPowers(String(user.id || user._id)))?.isGlobalRoomManager === true;

    const roomChannelId = String(user.userId || user.meethiId || user.id || user._id);
    const { title, about, coverImage, category, roomType: reqRoomType, seatCount, mode, pin, themeId, themeAsset, seatSkinId, seatSkinAsset } = req.body || {};
    const roomPin = String(pin || '').trim();
    if (roomPin && !/^\d{4}$/.test(roomPin)) {
      return res.status(400).json({ success: false, message: 'Room PIN must contain exactly 4 digits.' });
    }

    const requestedRoomType = resolveRoomType(reqRoomType, category);
    if (requestedRoomType === 'video') {
      const authId = String(user.id || user._id || '').trim();
      const dbUser: any = mongoose.Types.ObjectId.isValid(authId)
        ? await User.findById(authId).select('role hasVideoAccess canWatchTogether isGlobalRoomManager officialPowers').lean()
        : null;
      const roleStr = String(dbUser?.role || user.role || '').toLowerCase();
      const canOpenVideoRoom = Boolean(
        ['owner', 'admin', 'superadmin', 'super_admin', 'operator', 'official'].includes(roleStr) ||
        dbUser?.isGlobalRoomManager ||
        dbUser?.officialPowers?.isFullPower ||
        dbUser?.officialPowers?.hasVideoAccess ||
        dbUser?.officialPowers?.canWatchTogether ||
        dbUser?.hasVideoAccess ||
        dbUser?.canWatchTogether
      );
      if (!canOpenVideoRoom) {
        return res.status(403).json({
          success: false,
          code: 'VIDEO_ROOM_LOCKED',
          message: 'Video room type is locked. Admin Panel se Video Room permission grant hone par hi Video type room open hoga.',
        });
      }
    }

    let room: any = null;
    if (isGlobalManager && targetRoomId) {
      room = await Room.findOne({
        $or: [
          { channelName: targetRoomId },
          { channelName: normalizeRoomId(targetRoomId) },
          { legacyId: targetRoomId },
          { legacyId: normalizeRoomId(targetRoomId) },
          ...(mongoose.Types.ObjectId.isValid(targetRoomId) ? [{ _id: targetRoomId }] : []),
        ],
      }).select('+pinHash');
    }

    if (!room) {
      room = await Room.findOne({ ownerId: user.id || user._id, isArchived: { $ne: true } })
        .sort({ isCustomId: -1, updatedAt: -1 })
        .select('+pinHash');
    }

    const hasValidPin = Boolean(roomPin || room?.pinHash);
    const isLocked = typeof req.body?.isLocked === 'boolean'
      ? (req.body.isLocked && hasValidPin)
      : (Boolean(room?.isLocked && room?.pinHash) && /private\s*\(pin\)/i.test(String(mode || room?.mode || '')));

    if (req.body?.isLocked === true && !hasValidPin) {
      return res.status(400).json({ success: false, message: 'Set a 4-digit PIN before enabling room privacy.' });
    }

    let grantedLockExpiresAt: Date | null = (room as any)?.lockExpiresAt || null;
    if (isLocked) {
      const authId = String(user.id || user._id || '').trim();
      const powers = await getUserOfficialPowers(authId);
      const lockPriv = await getUserActiveRoomLock(authId, powers);
      if (!lockPriv.allowed) {
        return res.status(403).json({
          success: false,
          code: 'ROOM_LOCK_REQUIRED',
          message: 'Active Room Lock pass from Store (7, 15, or 30 Days) is required to lock your room.',
        });
      }
      grantedLockExpiresAt = lockPriv.expiresAt;
    }

    if (seatCount !== undefined) validateRoomSeatCount(seatCount);
    return await withRoomSeatLock(room?.channelName || roomChannelId, async () => {
    let resizedState: any = null;
    if (room && seatCount !== undefined) {
      const currentRaw = await redis.get(`voice_room:${normalizeRoomId(room.channelName)}`);
      if (currentRaw) resizedState = resizeRoomSeats(JSON.parse(currentRaw), seatCount);
    }
    const finalCategory = category || room?.category || (requestedRoomType === 'video' ? 'Video 🎬' : requestedRoomType === 'pk' ? 'PK ⚔️' : 'Chat 💬');
    const finalRoomType = resolveRoomType(reqRoomType || (room as any)?.roomType, finalCategory);
    if (!room) {
      const generatedRoomId = await getNextRoomId();
      room = await Room.create({
        title: title || (user.name ? `${user.name}'s Party Club 🎶` : 'My Voice Party 🎵'),
        channelName: generatedRoomId,
        ownerId: user.id || user._id,
        category: finalCategory,
        roomType: finalRoomType,
        seatCount: seatCount || 8,
        coverImage: coverImage || user.image || '',
        about: typeof about === 'string' ? about : '',
        mode: isLocked ? 'Private (PIN)' : (mode || 'Public'),
        isLocked,
        lockExpiresAt: isLocked ? grantedLockExpiresAt : null,
        ...(isLocked && roomPin ? { pinHash: await bcrypt.hash(roomPin, 10) } : {}),
        isActive: true,
      });
    } else {
      room.isActive = true;
      if (title) room.title = title;
      if (typeof about === 'string') (room as any).about = about;
      if (coverImage) (room as any).coverImage = coverImage;
      if (category) room.category = category;
      (room as any).roomType = finalRoomType;
      if (seatCount) (room as any).seatCount = seatCount;
      (room as any).isLocked = isLocked;
      (room as any).lockExpiresAt = isLocked ? grantedLockExpiresAt : null;
      (room as any).mode = isLocked ? 'Private (PIN)' : (mode && !/private\s*\(pin\)/i.test(String(mode)) ? mode : 'Public');
      if (isLocked && roomPin) (room as any).pinHash = await bcrypt.hash(roomPin, 10);
      if (!isLocked) (room as any).pinHash = undefined;
      await room.save();
    }

    // Sync to Redis state for active room
    try {
      const roomKey = `voice_room:${normalizeRoomId(room.channelName)}`;
      const rawState = await redis.get(roomKey);
      if (rawState) {
        const state = resizedState || JSON.parse(rawState);
        if (title) state.title = title;
        if (coverImage) state.coverImage = coverImage;
        if (about) state.about = about;
        if (seatCount) state.seatCount = seatCount;
        if (themeId) state.themeId = themeId;
        if (themeAsset) state.themeAsset = themeAsset;
        if (seatSkinId) state.seatSkinId = seatSkinId;
        if (seatSkinAsset) state.seatSkinAsset = seatSkinAsset;
        state.category = room.category || finalCategory;
        state.roomType = (room as any).roomType || finalRoomType;
        state.isLocked = isLocked;
        state.hasPin = Boolean(isLocked && room.pinHash);
        state.mode = isLocked ? 'Private (PIN)' : (mode || 'Public');
        await redis.set(roomKey, JSON.stringify(state), 'EX', 86400);

        const io = getIOOptional();
        if (io) {
          const payload = {
            roomId: room.channelName,
            title: state.title,
            coverImage: state.coverImage,
            about: state.about,
            seatCount: state.seatCount,
            seats: state.seats,
            isLocked: state.isLocked,
            hasPin: state.hasPin,
            mode: state.mode,
            themeId: state.themeId,
            themeAsset: state.themeAsset,
            seatSkinId: state.seatSkinId,
            seatSkinAsset: state.seatSkinAsset,
          };
          io.to(`voice_room_channel:${normalizeRoomId(room.channelName)}`).emit('voice_room:details_updated', payload);
          io.to(`voice_room_channel:${room.channelName}`).emit('voice_room:details_updated', payload);
          io.to(`room:${room.channelName}`).emit('voice_room:details_updated', payload);
        }
      }
    } catch (redisErr) {
      console.warn('[createOrUpdateMyVoiceRoom] Redis sync warning:', redisErr);
    }

    const hostId = String(user.userId || user.meethiId || user.id || user._id);
    const customRoomDisplayId = String((room as any).customDisplayId || (room as any).uniqueId || room.channelName).trim();
    const formatted = {
      id: room.channelName,
      roomId: room.channelName,
      channelName: room.channelName,
      customDisplayId: (room as any).customDisplayId || null,
      uniqueId: (room as any).uniqueId || customRoomDisplayId,
      displayRoomId: customRoomDisplayId,
      isCustomId: Boolean((room as any).isCustomId),
      title: room.title,
      about: (room as any).about || '',
      hostName: user.name || 'You',
      hostId,
      ownerId: user.id || user._id,
      coverImage: (room as any).coverImage || user.image || '',
      hostEquippedFrame: user.equippedFrameAsset || user.equippedFrame || null,
      hostEquippedFrameAsset: user.equippedFrameAsset || null,
      onlineCount: '0',
      category: room.category || 'Chat 💬',
      roomType: resolveRoomType((room as any).roomType, room.category),
      mode: (room as any).mode || 'Public',
      isLocked: Boolean((room as any).isLocked && (room as any).pinHash),
      hasPin: Boolean((room as any).pinHash),
      seatCount: (room as any).seatCount || 8,
      showSeatCharm: Boolean((room as any).showSeatCharm),
      isSelfHost: true,
    };

    return res.status(200).json({
      success: true,
      message: 'Room ready',
      data: { room: formatted },
    });
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const closeVoiceRoom = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ success: false, message: 'Unauthorized' });

    await Room.findOneAndUpdate(
      { ownerId: user.id || user._id },
      { $set: { isActive: false } }
    );

    return res.status(200).json({
      success: true,
      message: 'Room closed',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getVoiceRoomToken = async (req: AuthRequest, res: Response) => {
  try {
    const roomId = String(req.params.id || '').trim();
    const userId = String(req.user?.id || '').trim();
    const numericUserId = String(req.user?.userId || '').trim();
    if (!roomId || !userId) {
      return res.status(401).json({ success: false, message: 'Authenticated room access is required.' });
    }

    const canonicalRoomId = normalizeRoomId(roomId);
    const roomLookup: any[] = [
      { channelName: roomId },
      { channelName: canonicalRoomId },
      { customDisplayId: roomId },
      { customDisplayId: canonicalRoomId },
      { uniqueId: roomId },
      { uniqueId: canonicalRoomId },
      { legacyId: roomId },
      { legacyId: canonicalRoomId },
    ];
    if (Types.ObjectId.isValid(roomId)) roomLookup.push({ _id: roomId });
    let roomDocument: any = await Room.findOne({ $or: roomLookup }).select('ownerId channelName isLocked +pinHash').lean();
    if (!roomDocument) {
      const ownerUser: any = await User.findOne({
        $or: [
          ...(Number(canonicalRoomId) > 0 ? [{ userId: Number(canonicalRoomId) }] : []),
          ...(Types.ObjectId.isValid(canonicalRoomId) ? [{ _id: canonicalRoomId }] : []),
        ],
      }).select('_id userId name').lean();

      if (ownerUser) {
        // First check if this owner ALREADY has a room:
        const existingOwnerRoom: any = await Room.findOne({ ownerId: ownerUser._id, isActive: true })
          .select('ownerId channelName isLocked +pinHash')
          .lean();
        if (existingOwnerRoom) {
          roomDocument = existingOwnerRoom;
        } else {
          const generatedRoomId = await getNextRoomId();
          roomDocument = await Room.create({
            title: `${ownerUser.name || 'Voice'}'s Party Club`,
            channelName: generatedRoomId,
            ownerId: ownerUser._id,
            category: 'Chat 💬',
            seatCount: 8,
            isActive: true,
          });
        }
      }
    }
    if (!roomDocument) {
      return res.status(404).json({ success: false, message: 'Room not found.' });
    }
    const roomOwnerIdStr = String(roomDocument.ownerId || '').trim();
    if (roomOwnerIdStr && roomOwnerIdStr !== userId) {
      const mutualBlocked = await getMutualBlockedOwnerIds(userId);
      if (mutualBlocked.has(roomOwnerIdStr)) {
        return res.status(403).json({
          success: false,
          code: 'USER_BLOCKED',
          message: 'You cannot access this room because of a block between you and the room owner.',
        });
      }
    }
    const resolvedChannelId = roomDocument?.channelName
      ? normalizeRoomId(String(roomDocument.channelName))
      : canonicalRoomId;
    const roomTargetCandidates = [
      roomId,
      resolvedChannelId,
      String(roomDocument._id || ''),
      String(roomDocument.channelName || ''),
      String(roomDocument.ownerId || ''),
    ].filter(Boolean);
    const officialPowers = await getUserOfficialPowers(userId, roomTargetCandidates);
    if (roomDocument.isLocked && roomDocument.lockExpiresAt && new Date(roomDocument.lockExpiresAt).getTime() <= Date.now()) {
      await unlockExpiredRoom(roomDocument);
      roomDocument.isLocked = false;
      roomDocument.pinHash = undefined;
      roomDocument.lockExpiresAt = null;
    }
    const isRoomLockedWithPin = Boolean(roomDocument.isLocked && roomDocument.pinHash);
    const grant = isRoomLockedWithPin ? await redis.get(roomPinGrantKey(roomDocument, userId)) : null;
    const canBypassLock = Boolean(
      officialPowers?.isGlobalRoomManager ||
      officialPowers?.isFullPower ||
      officialPowers?.canGhostEntry ||
      officialPowers?.canBypassRoomLock,
    );
    if (!canEnterLockedRoom(roomDocument, req.user, grant, officialPowers?.isGlobalRoomManager === true, canBypassLock)) return res.status(403).json({ success: false, code: 'ROOM_PIN_REQUIRED', message: 'Enter the room PIN before joining.' });
    const roomState = await getVoiceRoomState(resolvedChannelId);
    const isPublisher = hasRoomVoicePublisherAccess({
      userId,
      numericUserId,
      roomOwnerId: String(roomDocument.ownerId || ''),
      roomChannelName: normalizeRoomId(roomDocument.channelName || ''),
      requestedRoomId: resolvedChannelId,
      seats: roomState.seats,
    });

    // A stable Agora UID is required so refreshed tokens stay bound to this member.
    let agoraUid = Number(numericUserId);
    if (!Number.isSafeInteger(agoraUid) || agoraUid <= 0 || agoraUid > 4294967295) {
      agoraUid = Math.abs(parseInt(userId.slice(-8), 16)) || (Math.floor(Math.random() * 10000000) + 1000);
    }

    const { RtcSessionService } = await import('../services/yaroRtcSession.service');
    const sessionProviderKey = `yaro:room:rtc_provider:${resolvedChannelId}`;
    const redisSessionProvider = await redis.get(sessionProviderKey).catch(() => null);
    const hasActiveSeatedOccupants = Boolean(
      Array.isArray(roomState?.seats) && roomState.seats.some((s: any) => Boolean(s?.user))
    );
    let existingProvider: 'AGORA' | 'YARO_RTC' | null = null;
    if (redisSessionProvider === 'AGORA' || redisSessionProvider === 'YARO_RTC') {
      existingProvider = redisSessionProvider;
    } else if (hasActiveSeatedOccupants && (roomDocument as any).rtcProvider === 'AGORA') {
      existingProvider = 'AGORA';
    }

    const rtcCredentials = await RtcSessionService.issueRoomCredentials({
      roomId: resolvedChannelId,
      channelName: `voiceroom_${resolvedChannelId}`,
      userId,
      agoraUid,
      isPublisher,
      existingSessionProvider: existingProvider,
      roomOwnerId: String(roomDocument.ownerId || ''),
    });

    await redis.set(sessionProviderKey, rtcCredentials.provider, 'EX', 3600).catch(() => {});

    import('../services/rtcUsageAnalytics.service')
      .then(({ RtcUsageAnalyticsService }) =>
        RtcUsageAnalyticsService.recordJoin({
          sessionType: 'voiceRoom',
          sessionId: `vr_${resolvedChannelId}`,
          roomId: resolvedChannelId,
          roomName: String((roomDocument as any).title || resolvedChannelId),
          hostUserId: String(roomDocument.ownerId || ''),
          userId,
          role: isPublisher ? 'host' : 'participant',
          provider: rtcCredentials.provider,
        })
      )
      .catch(() => {});

    return res.status(200).json({
      success: true,
      data: {
        ...rtcCredentials,
        isPublisher,
      },
    });
  } catch (error: any) {
    const statusCode = Number(error?.statusCode) || 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || undefined,
      message: error.message,
    });
  }
};

/**
 * Retrieve real room administrators for RoomAdminListModal
 */
export const getRoomAdmins = async (req: Request, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    if (!rawRoomId) return res.status(400).json({ success: false, message: 'Room ID is required' });
    const roomId = normalizeRoomId(rawRoomId);

    const state = await getVoiceRoomState(roomId);
    const adminIds = Array.isArray(state?.admins) ? state.admins.map(String) : [];

    if (!adminIds.length) {
      return res.status(200).json({ success: true, data: [] });
    }

    const objectIds = adminIds.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(id));
    const numericIds = adminIds.map(Number).filter((num) => Number.isSafeInteger(num) && num > 0);

    const queryConditions: any[] = [];
    if (objectIds.length) queryConditions.push({ _id: { $in: objectIds } });
    if (numericIds.length) queryConditions.push({ userId: { $in: numericIds } });

    const adminUsers = queryConditions.length
      ? await User.find({ $or: queryConditions }).select('userId name image avatar level wealthLevel charmLevel equippedFrameAsset equippedFrame').lean()
      : [];

    const formatted = adminUsers.map((u: any) => ({
      id: String(u._id),
      userId: String(u.userId || u._id),
      name: u.name || 'Admin',
      avatar: u.image || u.avatar || 'https://api.yaroapp.in/uploads/avatars/male_default.webp',
      level: u.level || 1,
      wealthLevel: u.wealthLevel || u.level || 1,
      charmLevel: u.charmLevel || 0,
      equippedFrame: u.equippedFrameAsset || u.equippedFrame || null,
    }));

    return res.status(200).json({ success: true, data: formatted });
  } catch (error: any) {
    console.error('[getRoomAdmins] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Remove an administrator from a room
 */
export const removeRoomAdmin = async (req: AuthRequest, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    const targetUserId = String(req.body?.targetUserId || '').trim();
    if (!rawRoomId || !targetUserId) {
      return res.status(400).json({ success: false, message: 'Room ID and targetUserId are required' });
    }
    const roomId = normalizeRoomId(rawRoomId);

    const authId = String(req.user?.id || (req.user as any)?._id || '').trim();
    const authNumId = String(req.user?.userId || '').trim();
    const roomLookup: any[] = [
      { channelName: rawRoomId },
      { channelName: roomId },
      { channelName: `room_${roomId}` },
      { channelName: `room_${rawRoomId}` },
      { roomId: rawRoomId },
      { roomId: roomId },
      { customDisplayId: rawRoomId },
      { customDisplayId: roomId },
      { uniqueId: rawRoomId },
      { uniqueId: roomId },
      { legacyId: rawRoomId },
      { legacyId: roomId },
    ];
    if (mongoose.Types.ObjectId.isValid(rawRoomId)) roomLookup.push({ _id: rawRoomId });
    if (mongoose.Types.ObjectId.isValid(roomId)) roomLookup.push({ _id: roomId });

    const roomDoc: any = await Room.findOne({ $or: roomLookup })
      .select('ownerId channelName roomId customDisplayId uniqueId legacyId')
      .lean();
    const state = await getVoiceRoomState(roomId);
    const roomOwnerIdStr = String(
      roomDoc?.ownerId || state?.hostUser?.userId || state?.seats?.[0]?.user?.userId || ''
    ).trim();
    const isOwner = Boolean(
      (authId && roomOwnerIdStr === authId) ||
      (authNumId && roomOwnerIdStr === authNumId) ||
      (authNumId && normalizeRoomId(roomId) === normalizeRoomId(authNumId)) ||
      (roomDoc?.channelName && authNumId && normalizeRoomId(String(roomDoc.channelName)) === normalizeRoomId(authNumId))
    );
    const roomTargets = [
      roomId,
      rawRoomId,
      normalizeRoomId(rawRoomId),
      roomOwnerIdStr,
      String(roomDoc?._id || ''),
      String(roomDoc?.roomId || ''),
      String(roomDoc?.channelName || ''),
      String(roomDoc?.customDisplayId || ''),
      String(roomDoc?.uniqueId || ''),
      String(roomDoc?.legacyId || ''),
    ].filter(Boolean);
    const powers = (authId || authNumId) ? await getUserOfficialPowers(authNumId || authId, roomTargets) : null;
    const canAssignAdmins = isOwner || Boolean(powers?.isGlobalRoomManager || powers?.isFullPower || powers?.canAssignRoomAdmin);
    if (!canAssignAdmins) {
      return res.status(403).json({
        success: false,
        message: 'Only the room owner or authorized officials can remove room admins',
      });
    }

    const targetAliases = new Set<string>([targetUserId, normalizeRoomId(targetUserId)].filter(Boolean));
    try {
      const targetLookup: any[] = [];
      if (mongoose.Types.ObjectId.isValid(targetUserId)) targetLookup.push({ _id: targetUserId });
      const numTarget = Number(targetUserId);
      if (Number.isSafeInteger(numTarget) && numTarget > 0) targetLookup.push({ userId: numTarget });
      if (targetLookup.length) {
        const targetDoc: any = await User.findOne({ $or: targetLookup }).select('_id userId').lean();
        if (targetDoc?._id) targetAliases.add(String(targetDoc._id));
        if (targetDoc?.userId !== undefined && targetDoc?.userId !== null) {
          targetAliases.add(String(targetDoc.userId));
          targetAliases.add(normalizeRoomId(String(targetDoc.userId)));
        }
      }
    } catch (_) {}

    state.admins = (state.admins || []).map(String).filter((admId) => {
      const clean = String(admId).trim();
      return !targetAliases.has(clean) && !targetAliases.has(normalizeRoomId(clean));
    });

    const { saveVoiceRoomState, persistRoomModerationToDb } = await import('../sockets/voiceRoomSocket');
    await saveVoiceRoomState(state);
    void persistRoomModerationToDb(roomId, state);

    const io = getIOOptional();
    if (io) {
      const modPayload = {
        roomId,
        admins: state.admins,
        bannedChatUsers: state.bannedChatUsers || [],
        mutedUsers: state.mutedUsers || [],
        mutedBy: state.mutedBy || {},
      };
      io.to(`voice_room_channel:${roomId}`).emit('voice_room:admin_updated', {
        roomId,
        admins: state.admins,
      });
      io.to(`voice_room_channel:${roomId}`).emit('voice_room:moderation_state', modPayload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit('voice_room:admin_updated', {
          roomId,
          admins: state.admins,
        });
        io.to(`voice_room_channel:${rawRoomId}`).emit('voice_room:moderation_state', modPayload);
      }
    }

    return res.status(200).json({ success: true, message: 'Admin removed successfully', data: { admins: state.admins } });
  } catch (error: any) {
    console.error('[removeRoomAdmin] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Set Room Lock PIN or toggle lock
 */
export const setRoomLockPin = async (req: AuthRequest, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    const { isLocked, pin } = req.body;
    if (!rawRoomId) return res.status(400).json({ success: false, message: 'Room ID is required' });
    const roomId = normalizeRoomId(rawRoomId);

    const roomLookup: any[] = [
      { channelName: rawRoomId },
      { channelName: roomId },
      { channelName: `room_${roomId}` },
      { channelName: `room_${rawRoomId}` },
      { roomId: rawRoomId },
      { roomId: roomId },
      { uniqueId: rawRoomId },
      { uniqueId: roomId },
    ];
    if (mongoose.Types.ObjectId.isValid(rawRoomId)) roomLookup.push({ _id: rawRoomId });
    if (mongoose.Types.ObjectId.isValid(roomId)) roomLookup.push({ _id: roomId });

    const room = await Room.findOne({ $or: roomLookup }).select('+pinHash');
    if (!room) return res.status(404).json({ success: false, message: 'Room not found' });

    if (typeof isLocked !== 'boolean') return res.status(400).json({ success: false, message: 'isLocked must be a boolean' });

    const authId = String(req.user?.id || (req.user as any)?._id || '').trim();
    const authNumId = String(req.user?.userId || '').trim();
    const roomOwnerIdStr = String((room.ownerId as any)?._id || (room.ownerId as any)?.id || room.ownerId || '').trim();
    const powers = await getUserOfficialPowers(authId);

    const isOwner = (authId && roomOwnerIdStr === authId) ||
      (authNumId && roomOwnerIdStr === authNumId) ||
      (room.channelName && authNumId && String(room.channelName) === authNumId) ||
      ((room as any).roomId && authNumId && String((room as any).roomId) === authNumId);

    if (!isOwner && !powers?.isGlobalRoomManager) return res.status(403).json({ success: false, message: 'Only the room owner or an official room manager can lock/unlock this room.' });
    if (isLocked) {
      const lockPriv = await getUserActiveRoomLock(authId, powers);
      if (!lockPriv.allowed) {
        return res.status(403).json({
          success: false,
          code: 'ROOM_LOCK_REQUIRED',
          message: 'Active Room Lock pass from Store (7, 15, or 30 Days) is required to lock this room.',
        });
      }
      if (!/^\d{4}$/.test(String(pin || ''))) {
        return res.status(400).json({ success: false, message: 'Please set a 4-digit PIN password' });
      }
      room.pinHash = await bcrypt.hash(String(pin), 10);
      room.isLocked = true;
      room.mode = 'Private (PIN)';
      (room as any).lockExpiresAt = lockPriv.expiresAt;
    } else {
      room.isLocked = false;
      room.pinHash = undefined;
      room.mode = 'Public';
      (room as any).lockExpiresAt = null;
    }

    await room.save();

    const canonicalChannel = normalizeRoomId(room.channelName || roomId);
    const state = await getVoiceRoomState(canonicalChannel);
    state.isLocked = Boolean(isLocked);
    state.mode = room.mode;
    state.hasPin = Boolean(isLocked);

    const { saveVoiceRoomState } = await import('../sockets/voiceRoomSocket');
    await saveVoiceRoomState(state);

    // Existing occupants and room owner keep their voice session when the owner enables privacy.
    if (isLocked) {
      const grantUsers = [
        authId,
        authNumId,
        ...Object.values(state.onlineUsers || {}).map((m: any) => String(m.id || m._id || m.userId || ''))
      ].filter(Boolean);

      const pinVer = roomPinVersion(room);
      await Promise.all(grantUsers.map(async (uId) => {
        await redis.set(roomPinGrantKey(room, uId), pinVer, 'EX', 43200);
        if (room.channelName) await redis.set(`room_pin_grant:${String(room.channelName)}:${uId}`, pinVer, 'EX', 43200);
      }));
    }
    const io = getIOOptional();
    if (io) {
      const payload = {
        roomId: canonicalChannel,
        isLocked: state.isLocked,
        mode: state.mode,
        hasPin: state.hasPin,
      };
      io.to(`voice_room_channel:${canonicalChannel}`).emit('voice_room:details_updated', payload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit('voice_room:details_updated', payload);
      }
    }

    return res.status(200).json({ success: true, message: isLocked ? 'Room locked successfully' : 'Room unlocked', data: { isLocked: room.isLocked } });
  } catch (error: any) {
    console.error('[setRoomLockPin] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Verify Room Lock PIN when a user joins
 */
export const verifyRoomLockPin = async (req: AuthRequest, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    const pin = String(req.body?.pin || '').trim();
    if (!rawRoomId || !pin) {
      return res.status(400).json({ success: false, message: 'Room ID and PIN are required' });
    }
    const roomId = normalizeRoomId(rawRoomId);

    const roomLookup: any[] = [
      { channelName: rawRoomId },
      { channelName: roomId },
      { channelName: `room_${roomId}` },
      { channelName: `room_${rawRoomId}` },
      { roomId: rawRoomId },
      { roomId: roomId },
      { uniqueId: rawRoomId },
      { uniqueId: roomId },
    ];
    if (mongoose.Types.ObjectId.isValid(rawRoomId)) roomLookup.push({ _id: rawRoomId });
    if (mongoose.Types.ObjectId.isValid(roomId)) roomLookup.push({ _id: roomId });

    const room = await Room.findOne({ $or: roomLookup }).select('+pinHash');
    if (!room) return res.status(404).json({ success: false, message: 'Room not found' });

    if (!room.isLocked) {
      // Room has no password set
      return res.status(200).json({ success: true, valid: true });
    }
    if ((room as any).lockExpiresAt && new Date((room as any).lockExpiresAt).getTime() <= Date.now()) {
      await unlockExpiredRoom(room);
      return res.status(200).json({ success: true, valid: true, message: 'Room lock expired; room is now public' });
    }

    if (!/^\d{4}$/.test(pin) || !room.pinHash) return res.status(400).json({ success: false, valid: false, message: 'Invalid room PIN' });
    const isValid = await bcrypt.compare(pin, room.pinHash);
    if (!isValid) {
      return res.status(400).json({ success: false, valid: false, message: 'Incorrect password. Please try again.' });
    }

    const authId = String(req.user?.id || (req.user as any)?._id || '').trim();
    const authNumId = String(req.user?.userId || '').trim();
    const pinVer = roomPinVersion(room);

    if (authId) {
      await redis.set(roomPinGrantKey(room, authId), pinVer, 'EX', 43200);
      if (room.channelName) await redis.set(`room_pin_grant:${String(room.channelName)}:${authId}`, pinVer, 'EX', 43200);
    }
    if (authNumId) {
      await redis.set(roomPinGrantKey(room, authNumId), pinVer, 'EX', 43200);
      if (room.channelName) await redis.set(`room_pin_grant:${String(room.channelName)}:${authNumId}`, pinVer, 'EX', 43200);
    }

    return res.status(200).json({ success: true, valid: true, message: 'Password verified' });
  } catch (error: any) {
    console.error('[verifyRoomLockPin] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getRoomCalculator = async (req: AuthRequest, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    const { RoomCalculatorService } = await import('../services/roomCalculator.service');
    const state = await RoomCalculatorService.getCalculator(rawRoomId);
    return res.status(200).json({ success: true, data: state });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const startRoomCalculator = async (req: AuthRequest, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    const { theme, durationMins } = req.body;
    const { RoomCalculatorService } = await import('../services/roomCalculator.service');
    const { getIO } = await import('../sockets/index');
    const io = getIO();
    const state = await RoomCalculatorService.startCalculator(
      rawRoomId,
      req.user,
      theme,
      Number(durationMins) || 10,
      io
    );
    return res.status(200).json({ success: true, data: state });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

export const endRoomCalculator = async (req: AuthRequest, res: Response) => {
  try {
    const rawRoomId = String(req.params.id || '').trim();
    const { RoomCalculatorService } = await import('../services/roomCalculator.service');
    const { getIO } = await import('../sockets/index');
    const io = getIO();
    const state = await RoomCalculatorService.endCalculator(rawRoomId, req.user, io);
    return res.status(200).json({ success: true, data: state });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message });
  }
};



