import { canEnterLockedRoom, roomPinGrantKey } from '../utils/roomLockAccess';
import { claimRoomOpenEvent } from '../utils/roomOpenEvent';
import { notifyRoomFollowers } from '../services/roomOpenNotification.service';
import { explicitRoomPowers, hasAnyOfficialPowerAccess } from '../utils/roomOfficialPowers';
import { chargeRoomBullet } from '../services/roomBullet.service';
import { HostingObserver, recordObservedHostingMinute, attendanceEconomy } from '../economy/attendance';
import { IdentityResolverService } from '../services/identityResolver.service';
import { VipService } from '../services/vip.service';
import { roomUserCosmetics } from '../utils/roomUserCosmetics';
import mongoose, { Types } from "mongoose";
import { Server } from "socket.io";
import { AuthenticatedSocket } from "../middlewares/auth.socket";
import redis from "../configs/redisConfig";
import { GiftService } from "../gift/gift.service";
import { EntryEffectService } from "../services/entryEffect.service";
import { Room } from "../models/room.model";
import { User } from "../models/user.model";
import { Family } from "../models/family.model";
import { StoreItem } from "../models/storeItem.model";
import { RoomTaskService } from "../services/roomTask.service";
import { withDistributedLock } from "../utils/distributedLock";
import { allocateRoomSeat, resizeRoomSeats, validateRoomSeatCount } from "../utils/roomSeatRules";
import { isRoomOwner } from "../utils/roomVoiceAuthorization";
import { getNextRoomId } from "../utils/roomIdGenerator";

const resolveUserFamilySummary = async (userMongoId: any) => {
  try {
    if (!userMongoId || !mongoose.Types.ObjectId.isValid(String(userMongoId))) return null;
    const oid = new mongoose.Types.ObjectId(String(userMongoId));
    const fam: any = await Family.findOne({
      $or: [{ leader: oid }, { coLeaders: oid }, { members: oid }],
      isActive: { $ne: false },
      approvalStatus: { $in: ["approved", null] },
    })
      .select("_id name badgeText badgeColor level avatar")
      .lean();
    if (!fam) return null;
    const tag = String(fam.badgeText || fam.name || "").trim();
    return {
      _id: String(fam._id),
      id: String(fam._id),
      name: String(fam.name || ""),
      badgeText: tag,
      badgeColor: fam.badgeColor || "#8B5CF6",
      level: Number(fam.level || 1),
      avatar: fam.avatar || "",
    };
  } catch {
    return null;
  }
};

export interface VoiceRoomSeat {
  seatIndex: number;
  isHost: boolean;
  user: {
    userId: string;
    name: string;
    avatar: string;
    gender?: string;
    level?: number;
    equippedFrame?: any;
    equippedFrameAsset?: any;
    charm?: number;
  } | null;
  isMuted: boolean;
  isLocked: boolean;
  charm?: number;
}

export interface VoiceRoomState {
  roomId: string;
  uniqueId?: string;
  displayRoomId?: string;
  badgeUrl?: string;
  uniqueIdBadge?: any;
  title: string;
  hostUser: any;
  seatCount: number;
  seats: VoiceRoomSeat[];
  onlineUsers: Record<string, { userId: string; name: string; avatar: string; socketId: string; membershipId?: string }>;
  themeId?: string | null;
  themeAsset?: any;
  seatSkinId?: string | null;
  seatSkinAsset?: any;
  showSeatCharm?: boolean;
  coverImage?: string;
  about?: string;
  isLocked?: boolean;
  mode?: string;
  seatApplyMode?: 'free' | 'request';
  pendingSeatRequests?: Record<string, { userId: string; seatIndex: number; name: string; avatar: string; requestedAt: number; user?: any }>;
  hasPin?: boolean;
  pendingLiveRequests?: Record<string, any>;
  admins?: string[];
  bannedChatUsers?: string[];
  bannedChatBy?: Record<string, 'official' | 'owner' | 'admin'>;
  mutedUsers?: string[];
  mutedBy?: Record<string, 'official' | 'owner' | 'admin'>;
  stealthSockets?: Record<string, string>;
  updatedAt: number;
}

// Allow a short reconnect window for temporary socket drops before releasing a seat.
// Key: `${roomId}:${userId}`
const disconnectGraceTimers = new Map<string, NodeJS.Timeout>();
const GRACE_PERIOD_MS = 90 * 1000;

const buildInitialSeats = (count: number, hostUser: any = null): VoiceRoomSeat[] => {
  const seats: VoiceRoomSeat[] = [];
  seats.push({
    seatIndex: 0,
    isHost: true,
    user: hostUser || null,
    isMuted: false,
    isLocked: false,
  });

  for (let i = 1; i < count + 2; i++) {
    seats.push({
      seatIndex: i,
      isHost: false,
      user: null,
      isMuted: true,
      isLocked: false,
    });
  }
  return seats;
};

// Normalize shorthand IDs (e.g. 10000004 -> 1000000004)
const normalizeRoomId = (id: string): string => {
  const clean = String(id || '').trim();
  if (/^10000\d{3}$/.test(clean)) {
    const lastDigits = clean.slice(5);
    return `100000000${lastDigits}`.slice(-10);
  }
  return clean;
};

const getRoomKey = (roomId: string) => `voice_room:${normalizeRoomId(roomId)}`;
const getVoiceRoomChannels = (roomId: string, rawRoomId: string) => Array.from(new Set([
  `voice_room_channel:${normalizeRoomId(roomId)}`,
  ...(rawRoomId && rawRoomId !== normalizeRoomId(roomId) ? [`voice_room_channel:${rawRoomId}`] : []),
]));

const resolveSocketRoomId = (socket: AuthenticatedSocket, rawRoomId: string): string => {
  const normalizedRaw = normalizeRoomId(rawRoomId);
  const boundRoomId = String((socket as any).voiceRoomId || '').trim();
  const boundRawRoomId = String((socket as any).voiceRawRoomId || '').trim();
  if (boundRoomId && (!rawRoomId || rawRoomId === boundRawRoomId || normalizedRaw === boundRoomId || normalizedRaw === normalizeRoomId(boundRawRoomId))) {
    return boundRoomId;
  }
  return normalizedRaw;
};

const getSocketUserIds = (socket: AuthenticatedSocket): string[] => {
  const socketUser: any = socket.user || {};
  return [socketUser.userId, socketUser.id, socketUser._id]
    .filter(Boolean)
    .map((value) => String(value));
};

export const getUserOfficialPowers = async (
  userId: string,
  targetRoomIds?: string | string[] | null,
) => {
  const identifier = String(userId || '').trim();
  const alternatives: any[] = [];
  if (/^\d+$/.test(identifier) && Number.isSafeInteger(Number(identifier))) {
    alternatives.push({ userId: Number(identifier) });
  }
  if (Types.ObjectId.isValid(identifier)) alternatives.push({ _id: identifier });
  if (!alternatives.length) return null;
  const dbUser: any = await User.findOne({ $or: alternatives, isDeleted: false })
    .select('officialPowers isGlobalRoomManager role name userName')
    .lean();
  return explicitRoomPowers(dbUser, targetRoomIds);
};

const isProtectedRoomUserId = async (
  userId: string,
  targetRoomIds?: string | string[] | null,
): Promise<boolean> => {
  const powers = await getUserOfficialPowers(userId, targetRoomIds);
  return Boolean(powers?.hasRoomImmunity || powers?.isGlobalRoomManager || powers?.isFullPower);
};

const isGlobalRoomManagerId = async (
  userId: string,
  targetRoomIds?: string | string[] | null,
): Promise<boolean> => {
  const powers = await getUserOfficialPowers(userId, targetRoomIds);
  return Boolean(powers?.isGlobalRoomManager || powers?.isFullPower);
};

const isGlobalRoomManagerSocket = async (
  socket: AuthenticatedSocket,
  targetRoomIds?: string | string[] | null,
): Promise<boolean> => {
  const userId = String((socket.user as any)?.userId || (socket.user as any)?._id || (socket.user as any)?.id || '').trim();
  return isGlobalRoomManagerId(userId, targetRoomIds);
};

const getRoomDocumentForScope = async (roomId: string, rawRoomId: string): Promise<any | null> => {
  try {
    const cleanRaw = String(rawRoomId || '').trim();
    const norm = normalizeRoomId(roomId);
    const orConds: any[] = [
      { channelName: norm },
      { channelName: cleanRaw },
      { roomId: norm },
      { roomId: cleanRaw },
      { customDisplayId: norm },
      { customDisplayId: cleanRaw },
      { uniqueId: norm },
      { uniqueId: cleanRaw },
      { legacyId: norm },
      { legacyId: cleanRaw },
    ];
    if (Types.ObjectId.isValid(cleanRaw)) orConds.push({ _id: cleanRaw });
    if (Types.ObjectId.isValid(norm)) orConds.push({ _id: norm });
    return await Room.findOne({ $or: orConds })
      .select('_id ownerId channelName roomId customDisplayId uniqueId legacyId')
      .lean();
  } catch {
    return null;
  }
};

const collectRoomScopeTargets = (
  state: VoiceRoomState | null | undefined,
  roomId: string,
  rawRoomId: string,
  roomDoc?: any,
): string[] => Array.from(new Set([
  roomId,
  rawRoomId,
  normalizeRoomId(rawRoomId),
  String(state?.hostUser?.userId || ''),
  String(state?.seats?.[0]?.user?.userId || ''),
  String(roomDoc?._id || ''),
  String(roomDoc?.roomId || ''),
  String(roomDoc?.channelName || ''),
  String(roomDoc?.customDisplayId || ''),
  String(roomDoc?.uniqueId || ''),
  String(roomDoc?.legacyId || ''),
  String(roomDoc?.ownerId || ''),
].map((v) => String(v || '').trim()).filter(Boolean)));

const getActorOfficialCapabilities = async (
  socket: AuthenticatedSocket,
  state: VoiceRoomState,
  roomId: string,
  rawRoomId: string,
  roomDoc?: any,
) => {
  const doc = roomDoc !== undefined ? roomDoc : await getRoomDocumentForScope(roomId, rawRoomId);
  const roomTargets = collectRoomScopeTargets(state, roomId, rawRoomId, doc);
  const socketUser: any = socket.user || {};
  const actorId = String(socketUser.userId || socketUser._id || socketUser.id || '').trim();
  const powers = actorId ? await getUserOfficialPowers(actorId, roomTargets) : null;
  const globalPowers = actorId ? await getUserOfficialPowers(actorId) : null;
  const hasAnyOfficialPower = Boolean(
    globalPowers?.isFullPower ||
    globalPowers?.isGlobalRoomManager ||
    globalPowers?.canAssignRoomAdmin ||
    globalPowers?.canManageAdmins ||
    globalPowers?.canMuteAnyUser ||
    globalPowers?.canKickAnyUser ||
    globalPowers?.canBanUser ||
    globalPowers?.canBanRoom ||
    globalPowers?.canLockAnySeat ||
    globalPowers?.canGhostEntry ||
    globalPowers?.canBypassRoomLock
  );
  const isOfficialManager = Boolean(powers?.isFullPower || powers?.isGlobalRoomManager);
  const canMute = Boolean(isOfficialManager || powers?.canMuteAnyUser);
  const canChatBan = Boolean(isOfficialManager || powers?.canBanUser || powers?.canMuteAnyUser);
  const canKick = Boolean(isOfficialManager || powers?.canKickAnyUser);
  const canLockSeat = Boolean(isOfficialManager || powers?.canLockAnySeat);
  const canAssignAdmin = Boolean(isOfficialManager || powers?.canAssignRoomAdmin);
  const canCoHost = Boolean(
    isOfficialManager ||
    canLockSeat ||
    canAssignAdmin ||
    canKick ||
    canMute ||
    canChatBan ||
    powers?.canBanRoom ||
    hasAnyOfficialPower
  );
  return {
    doc,
    roomTargets,
    powers,
    isOfficialManager,
    canMute,
    canChatBan,
    canKick,
    canLockSeat,
    canAssignAdmin,
    canCoHost,
    hasFullPower: Boolean(powers?.isFullPower),
  };
};

const isRoomOwnerTarget = (
  state: VoiceRoomState,
  roomId: string,
  targetUserId: string,
  roomDoc?: any,
): boolean => {
  const normTarget = normalizeRoomId(targetUserId);
  const ownerCandidates = [
    state?.seats?.[0]?.user?.userId,
    state?.hostUser?.userId,
    roomDoc?.ownerId,
    roomId,
  ].filter(Boolean).map((v) => String(v));
  return ownerCandidates.some((c) => c === targetUserId || normalizeRoomId(c) === normTarget);
};

const hasMatchingUserId = (list: unknown, targetUserId: string): boolean => {
  if (!Array.isArray(list)) return false;
  const normTarget = normalizeRoomId(targetUserId);
  return list.some((entry) => {
    const clean = String(entry || '').trim();
    return clean === targetUserId || (normTarget && normalizeRoomId(clean) === normTarget);
  });
};

const removeMatchingUserId = (list: unknown, targetUserId: string): string[] => {
  if (!Array.isArray(list)) return [];
  const normTarget = normalizeRoomId(targetUserId);
  return list.map(String).filter((entry) => entry !== targetUserId && normalizeRoomId(entry) !== normTarget);
};

const hasAnyMatchingUserId = (list: unknown, candidates: string[]): boolean => {
  if (!Array.isArray(list) || !candidates.length) return false;
  return candidates.some((cid) => cid && hasMatchingUserId(list, cid));
};

const removeAnyMatchingUserId = (list: unknown, candidates: string[]): string[] => {
  if (!Array.isArray(list) || !candidates.length) return Array.isArray(list) ? list.map(String) : [];
  let next = list.map(String);
  for (const cid of candidates) {
    if (cid) next = removeMatchingUserId(next, cid);
  }
  return next;
};

const resolveUserIdAliases = async (state: VoiceRoomState, requestedId: string): Promise<string[]> => {
  const clean = String(requestedId || '').trim();
  const ids = new Set<string>();
  if (clean) ids.add(clean);
  const members: any[] = [
    ...Object.values(state.onlineUsers || {}),
    ...state.seats.map((seat) => seat.user).filter(Boolean),
  ];
  for (const member of members) {
    const memberIds = [member?.userId, member?.id, member?._id].filter(Boolean).map((v) => String(v).trim());
    if (memberIds.some((mid) => mid === clean || (clean && normalizeRoomId(mid) === normalizeRoomId(clean)))) {
      memberIds.forEach((mid) => ids.add(mid));
    }
  }
  try {
    const lookup: any[] = [];
    for (const candidate of Array.from(ids)) {
      if (Types.ObjectId.isValid(candidate)) lookup.push({ _id: candidate });
      const num = Number(candidate);
      if (Number.isSafeInteger(num) && num > 0) lookup.push({ userId: num });
    }
    if (lookup.length) {
      const dbUser: any = await User.findOne({ $or: lookup }).select('_id userId').lean();
      if (dbUser?._id) ids.add(String(dbUser._id));
      if (dbUser?.userId !== undefined && dbUser?.userId !== null) ids.add(String(dbUser.userId));
    }
  } catch (_) {}
  return Array.from(ids).filter(Boolean);
};

const getMutedByRoleForAliases = (
  mutedBy: Record<string, 'official' | 'owner' | 'admin'> | undefined,
  aliases: string[],
): 'official' | 'owner' | 'admin' | null => {
  if (!mutedBy || typeof mutedBy !== 'object') return null;
  let found: 'official' | 'owner' | 'admin' | null = null;
  const rank: Record<string, number> = { admin: 1, owner: 2, official: 3 };
  for (const alias of aliases) {
    const keys = [alias, normalizeRoomId(alias)].filter(Boolean);
    for (const k of keys) {
      const role = mutedBy[k];
      if (role && (!found || (rank[role] || 0) > (rank[found] || 0))) {
        found = role;
      }
    }
  }
  return found;
};

const deleteMutedByAliases = (
  mutedBy: Record<string, 'official' | 'owner' | 'admin'> | undefined,
  aliases: string[],
): void => {
  if (!mutedBy || typeof mutedBy !== 'object') return;
  for (const alias of aliases) {
    delete mutedBy[alias];
    const norm = normalizeRoomId(alias);
    if (norm) delete mutedBy[norm];
  }
};

export const persistRoomModerationToDb = async (roomId: string, state: VoiceRoomState): Promise<void> => {
  const canonicalId = normalizeRoomId(roomId);
  try {
    await Room.updateOne(
      {
        $or: [
          { channelName: canonicalId },
          { channelName: String(roomId) },
          { customDisplayId: canonicalId },
          { uniqueId: canonicalId },
        ],
      },
      {
        $set: {
          admins: Array.isArray(state.admins) ? state.admins.map(String) : [],
          mutedUsers: Array.isArray(state.mutedUsers) ? state.mutedUsers.map(String) : [],
          mutedBy: state.mutedBy && typeof state.mutedBy === 'object' ? state.mutedBy : {},
        },
      },
    );
  } catch (err) {
    console.warn(`[VoiceRoom] Persist moderation warning for ${canonicalId}:`, err);
  }
};

const isRoomOwnerSocket = async (
  socket: AuthenticatedSocket,
  roomId: string,
  rawRoomId: string,
): Promise<boolean> => {
  const allowedChannels = getVoiceRoomChannels(roomId, rawRoomId);
  if (!allowedChannels.some((channel) => socket.rooms.has(channel))) return false;
  const socketUser: any = socket.user || {};

  const ownerRoom: any = await Room.findOne({
    $or: [
      { channelName: normalizeRoomId(roomId) },
      { channelName: String(rawRoomId) },
    ],
  }).select("ownerId channelName").lean();

  const authUserDbId = String(socketUser.id || socketUser._id || "").trim();
  const authUserNumId = String(socketUser.userId || "").trim();
  return Boolean(
    (ownerRoom?.ownerId && (
      String(ownerRoom.ownerId) === authUserDbId ||
      (authUserNumId && String(ownerRoom.ownerId) === authUserNumId)
    )) ||
    (ownerRoom?.channelName && (
      normalizeRoomId(String(ownerRoom.channelName)) === normalizeRoomId(authUserNumId) ||
      String(ownerRoom.channelName) === authUserNumId
    )) ||
    (authUserNumId && (
      normalizeRoomId(roomId) === normalizeRoomId(authUserNumId) ||
      normalizeRoomId(rawRoomId) === normalizeRoomId(authUserNumId)
    ))
  );
};

const canModerateRoom = async (
  socket: AuthenticatedSocket,
  state: VoiceRoomState,
  roomId: string,
  rawRoomId: string,
  capability?: keyof ReturnType<typeof explicitRoomPowers>,
): Promise<boolean> => {
  const socketUser: any = socket.user || {};
  const doc = await getRoomDocumentForScope(roomId, rawRoomId);
  const roomTargets = collectRoomScopeTargets(state, roomId, rawRoomId, doc);
  if (await isGlobalRoomManagerSocket(socket, roomTargets)) return true;
  const userPowers = await getUserOfficialPowers(String(socketUser.userId || socketUser._id || socketUser.id || ''), roomTargets);
  if (userPowers?.isFullPower) return true;
  if (capability && typeof userPowers?.[capability] === 'boolean' && userPowers[capability]) {
    return true;
  }
  if (await isRoomOwnerSocket(socket, roomId, rawRoomId)) return true;
  const actorIds = getSocketUserIds(socket);
  return (state.admins || []).some((adminId) => actorIds.includes(String(adminId)));
};

const resolveRoomUserId = (state: VoiceRoomState, requestedId: string): string => {
  const cleanRequestedId = String(requestedId || "").trim();
  if (!cleanRequestedId) return "";
  const members: any[] = [
    ...Object.values(state.onlineUsers || {}),
    ...state.seats.map((seat) => seat.user).filter(Boolean),
  ];
  const match = members.find((member) =>
    [member?.userId, member?.id, member?._id].some((candidate) => {
      if (!candidate) return false;
      const cleanCandidate = String(candidate).trim();
      return cleanCandidate === cleanRequestedId || normalizeRoomId(cleanCandidate) === normalizeRoomId(cleanRequestedId);
    }),
  );
  return String(match?.userId || cleanRequestedId);
};

const normalizeItemCategory = (value: string = "") => {
  const category = value.toLowerCase().trim();
  if (["theme", "themes"].includes(category)) return "Theme";
  if (["seat skin", "seat skins"].includes(category)) return "Seat Skin";
  return value;
};

const canonicalRoomAsset = (item: any, expiresAt?: Date | null) => {
  const metadata = item?.metadata || {};
  const rawImg = String(item?.imageUrl || item?.image || "");
  const rawAnim = String(item?.animationUrl || metadata.animationUrl || "");
  const inferredAnim = rawAnim || (/\.(svga|gif|webp|mp4|webm)(?:[?#]|$)/i.test(rawImg) ? rawImg : "");
  return {
    id: String(item?._id || item?.id || ""),
    itemId: String(item?._id || item?.id || ""),
    name: item?.name || "",
    category: item?.category || "",
    imageUrl: rawImg,
    coverImage: rawImg || metadata.coverImage || "",
    animationUrl: inferredAnim,
    previewColor: item?.previewColor || metadata.previewColor || "",
    bgColors: item?.bgColors || metadata.bgColors || [],
    icon: item?.icon || metadata.icon || "",
    borderColor: metadata.borderColor || "",
    bgColor: metadata.bgColor || "",
    seatSkinType: metadata.seatSkinType || "",
    metadata,
    expiresAt: expiresAt || null,
  };
};

const hydrateRoomThemeAssetIfNeeded = async (
  themeId: string | null | undefined,
  themeAsset: any
): Promise<{ themeAsset: any; hydrated: boolean }> => {
  if (themeAsset && typeof themeAsset === "object" && String(themeAsset.animationUrl || "").trim()) {
    return { themeAsset, hydrated: false };
  }
  const candidateId = String(themeId || themeAsset?.itemId || themeAsset?.id || themeAsset?._id || "").trim();
  const candidateName = String(themeAsset?.name || "").trim();
  const isValidObjId = /^[0-9a-fA-F]{24}$/.test(candidateId);
  if (!isValidObjId && !candidateName) {
    return { themeAsset: themeAsset || null, hydrated: false };
  }
  try {
    const query: any = isValidObjId
      ? { _id: candidateId }
      : { name: candidateName, category: { $regex: /^themes?$/i } };
    const storeItem: any = await StoreItem.findOne(query).lean();
    if (!storeItem) return { themeAsset: themeAsset || null, hydrated: false };
    const canonical = canonicalRoomAsset(storeItem, themeAsset?.expiresAt || null);
    if (canonical.animationUrl || (!themeAsset && (canonical.imageUrl || canonical.coverImage))) {
      return { themeAsset: canonical, hydrated: true };
    }
  } catch (_) {}
  return { themeAsset: themeAsset || null, hydrated: false };
};

const getCanonicalRoomUser = async (socketUser: any, fallback: any = {}) => {
  const targetId = socketUser?._id || socketUser?.id;
  const targetUserId = socketUser?.userId || fallback?.userId;
  const numUserId = Number(targetUserId);
  const query =
    targetId && Types.ObjectId.isValid(String(targetId)) && String(targetId).length === 24
      ? { _id: targetId }
      : !isNaN(numUserId) && numUserId > 0
        ? { userId: numUserId }
        : null;

  const dbUser: any = query
    ? await User.findOne(query)
        .select(
          "userId name image avatar gender level wealthLevel wealthExp charmLevel charmExp country age role isSvip svipLevel equippedTag equippedTagAsset equippedCustomId customDisplayId uniqueId storeInventory equippedVehicle equippedVehicleAsset equippedFrame equippedFrameAsset frameId equippedAvatarFrame equippedEntry equippedEntryAsset equippedEntryEffect equippedEntryTag equippedEntrance equippedEntranceAsset equippedTassel equippedTasselAsset equippedBadge equippedBadges equippedChatBubble equippedChatBubbleAsset equippedVipId equippedSvipId equippedVipExpiresAt equippedSvipExpiresAt isGlobalRoomManager officialPowers",
        )
        .lean()
    : null;
  const source: any = dbUser || socketUser || {};
  const [identity, vipExperience, familySummary] = await Promise.all([
    IdentityResolverService.resolveEffectiveIdentity(source),
    VipService.resolveVipExperience(source),
    resolveUserFamilySummary(source?._id || source?.id),
  ]);
  const id = String(source?._id || source?.id || "");
  const avatar =
    source?.image ||
    source?.avatar ||
    fallback?.image ||
    fallback?.avatar ||
    "https://api.yaroapp.in/uploads/avatars/female_default.webp";
  return {
    id,
    _id: id,
    // Identity comes from the authenticated socket or its matching database
    // record. Client room payloads may only enrich display fields.
    userId: String(source?.userId || socketUser?.userId || "guest"),
    numericUserId: Number(source?.userId || fallback?.userId || 0),
    name: String(source?.name || fallback?.name || "Guest"),
    nameEffect: identity?.nameEffect || null,
    avatar: String(avatar),
    image: String(avatar),
    gender: source?.gender || fallback?.gender || "male",
    level: source?.level || 1,
    wealthLevel: source?.wealthLevel || source?.level || 1,
    displayId: identity?.displayId || String(source?.userId || ""),
    effectiveIdentity: identity,
    isOfficial: Boolean(identity?.isOfficial),
    officialDisplayId: identity?.isOfficial ? identity.displayId : null,
    officialBadge: identity?.officialBadge || null,
    uniqueIdBadge: identity?.uniqueIdBadge || null,
    customDisplayId: identity?.customDisplayId || source?.equippedCustomId || source?.customDisplayId || source?.uniqueId || null,
    uniqueId: identity?.customDisplayId || source?.equippedCustomId || source?.uniqueId || source?.customDisplayId || null,
    storeInventory: source?.storeInventory || [],
    ...roomUserCosmetics(source, identity, vipExperience),
    equippedEntryEffect: source?.equippedEntryEffect || null,
    equippedEntryTag: source?.equippedEntryTag || null,
    equippedEntrance: source?.equippedEntranceAsset || source?.equippedEntrance || null,
    equippedEntranceAsset: source?.equippedEntranceAsset || null,
    equippedVehicle: source?.equippedVehicleAsset || source?.equippedVehicle || null,
    equippedVehicleAsset: source?.equippedVehicleAsset || null,
    equippedTassel: source?.equippedTasselAsset || source?.equippedTassel || null,
    equippedTasselAsset: source?.equippedTasselAsset || null,
    equippedBadge: source?.equippedBadge || null,
    equippedBadges: source?.equippedBadges || [],
    equippedChatBubble: source?.equippedChatBubble || null,
    equippedChatBubbleAsset: source?.equippedChatBubbleAsset || null,
    equippedVipId: source?.equippedVipId || null,
    equippedSvipId: source?.equippedSvipId || null,
    isSvip: Boolean(source?.isSvip || source?.equippedSvipId || vipExperience?.isSvip || fallback?.isSvip),
    svipLevel: source?.svipLevel || fallback?.svipLevel || (source?.isSvip ? 1 : null),
    equippedTag: source?.equippedTag || fallback?.equippedTag || null,
    equippedTagAsset: source?.equippedTagAsset || fallback?.equippedTagAsset || null,
    role: source?.role || fallback?.role || null,
    isGlobalRoomManager: Boolean(source?.isGlobalRoomManager || source?.officialPowers?.isGlobalRoomManager),
    officialPowers: source?.officialPowers || null,
    family: familySummary,
    familyTag: familySummary?.badgeText || null,
    clubName: familySummary?.badgeText || familySummary?.name || null,
  };
};

export const getVoiceRoomState = async (roomId: string, defaultSeatsCount = 8, hostUser: any = null): Promise<VoiceRoomState> => {
  const canonicalId = normalizeRoomId(roomId);
  try {
    const raw = await redis.get(getRoomKey(canonicalId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.seats)) {
        const needsStateUpgrade =
          !parsed.onlineUsers ||
          !Array.isArray(parsed.admins) ||
          !Array.isArray(parsed.bannedChatUsers) ||
          !Array.isArray(parsed.mutedUsers) ||
          !parsed.mutedBy ||
          typeof parsed.mutedBy !== 'object';
        const needsRoomMetadata =
          parsed.coverImage === undefined ||
          parsed.about === undefined ||
          parsed.isLocked === undefined ||
          parsed.mode === undefined ||
          parsed.hasPin === undefined;

        parsed.onlineUsers = parsed.onlineUsers || {};
        parsed.admins = Array.isArray(parsed.admins) ? parsed.admins.map(String) : [];
        parsed.bannedChatUsers = Array.isArray(parsed.bannedChatUsers) ? parsed.bannedChatUsers.map(String) : [];
        parsed.mutedUsers = Array.isArray(parsed.mutedUsers) ? parsed.mutedUsers.map(String) : [];
        parsed.mutedBy = parsed.mutedBy && typeof parsed.mutedBy === 'object' ? parsed.mutedBy : {};

        try {
          Object.assign(parsed, resizeRoomSeats(parsed, parsed.seatCount || defaultSeatsCount));
        } catch (_) {
          // Old clients sometimes exposed more seats than their saved count.
          // Preserve all of those occupants while migrating the cached state.
          Object.assign(parsed, resizeRoomSeats(parsed, 17));
        }
        if (needsRoomMetadata || !parsed.displayRoomId) {
          try {
            const mRoom: any = await Room.findOne({
              $or: [
                { channelName: canonicalId },
                { channelName: String(roomId) },
                { customDisplayId: canonicalId },
                { customDisplayId: String(roomId) },
                { uniqueId: canonicalId },
                { uniqueId: String(roomId) },
              ],
            })
              .select("coverImage about title isLocked mode +pinHash ownerId uniqueId customDisplayId isCustomId badgeUrl badgeIconUrl uniqueIdBadge admins mutedUsers mutedBy")
              .populate("ownerId", "userId uniqueId customDisplayId displayId storeInventory equippedCustomId")
              .lean();
            if (needsStateUpgrade && mRoom) {
              if (!parsed.admins.length && Array.isArray(mRoom.admins) && mRoom.admins.length) {
                parsed.admins = mRoom.admins.map(String);
              }
              if (!parsed.mutedUsers.length && Array.isArray(mRoom.mutedUsers) && mRoom.mutedUsers.length) {
                parsed.mutedUsers = mRoom.mutedUsers.map(String);
              }
              if (!Object.keys(parsed.mutedBy).length && mRoom.mutedBy && typeof mRoom.mutedBy === 'object') {
                parsed.mutedBy = mRoom.mutedBy;
              }
            }
            if (parsed.coverImage === undefined) parsed.coverImage = mRoom?.coverImage || "";
            if (parsed.about === undefined) parsed.about = mRoom?.about || "";
            if (!parsed.title && mRoom?.title) parsed.title = mRoom.title;
            const roomCustomDisplay = String(mRoom?.customDisplayId || mRoom?.uniqueId || "").trim();
            const ownerDoc = mRoom?.ownerId as any;
            const resolvedUnique = roomCustomDisplay || String(ownerDoc?.uniqueId || ownerDoc?.customDisplayId || ownerDoc?.displayId || "").trim();
            if (roomCustomDisplay) {
              parsed.uniqueId = roomCustomDisplay;
              parsed.displayRoomId = roomCustomDisplay;
            } else {
              if (!parsed.uniqueId && resolvedUnique) parsed.uniqueId = resolvedUnique;
              if (!parsed.displayRoomId) parsed.displayRoomId = resolvedUnique || canonicalId;
            }

            let resolvedBadgeUrl = String(mRoom?.badgeUrl || mRoom?.badgeIconUrl || "").trim();
            if (/frame/i.test(resolvedBadgeUrl)) resolvedBadgeUrl = "";
            let resolvedUniqueBadge = mRoom?.uniqueIdBadge || null;
            if (resolvedUniqueBadge?.badgeIconUrl && /frame/i.test(resolvedUniqueBadge.badgeIconUrl)) {
              resolvedUniqueBadge = null;
            }
            if (!resolvedBadgeUrl && ownerDoc) {
              const inv = Array.isArray(ownerDoc.storeInventory) ? ownerDoc.storeInventory : [];
              const targetId = String(ownerDoc.customDisplayId || ownerDoc.equippedCustomId || resolvedUnique || "").trim();
              const uInv = inv.find((it: any) => {
                const cat = String(it.category || it.type || "").toLowerCase().trim();
                if (/frame|theme|bubble|tassel|wave|skin|entry|vehicle/i.test(cat)) return false;
                const isBadgeCategory = ['unique id', 'unique_id', 'custom id', 'custom_id', 'badge', 'id'].includes(cat);
                const itemDisplayId = String(it.metadata?.uniqueDisplayId || it.metadata?.displayId || it.uniqueId || "").trim();
                const matchesId = Boolean(targetId && itemDisplayId && targetId === itemDisplayId);
                return isBadgeCategory || matchesId;
              });
              const candidateBadgeUrl = String(uInv?.metadata?.badgeIconUrl || uInv?.metadata?.badgeUrl || (['unique id', 'unique_id', 'badge', 'custom id'].includes(String(uInv?.category || '').toLowerCase()) ? (uInv?.animationUrl || uInv?.imageUrl) : "") || "").trim();
              if (candidateBadgeUrl && !/frame/i.test(candidateBadgeUrl)) {
                resolvedBadgeUrl = candidateBadgeUrl;
                resolvedUniqueBadge = {
                  badgeName: uInv?.metadata?.badgeName || "VIP ID",
                  badgeIconUrl: resolvedBadgeUrl,
                  animationType: "svga",
                };
              }
            }
            if (!parsed.badgeUrl && resolvedBadgeUrl) parsed.badgeUrl = resolvedBadgeUrl;
            if (!parsed.uniqueIdBadge && resolvedUniqueBadge) parsed.uniqueIdBadge = resolvedUniqueBadge;

            if (mRoom) {
              if (parsed.isLocked === undefined) {
                parsed.isLocked = Boolean(mRoom.isLocked && mRoom.pinHash);
              }
              if (parsed.mode === undefined) parsed.mode = (parsed.isLocked ? 'Private (PIN)' : (mRoom.mode || 'Public'));
              if (parsed.hasPin === undefined) parsed.hasPin = Boolean(mRoom.pinHash);
            }
          } catch (_) {}
        }
        parsed.coverImage = parsed.coverImage || "";
        parsed.about = parsed.about || "";
        const themeHydration = await hydrateRoomThemeAssetIfNeeded(parsed.themeId, parsed.themeAsset);
        if (themeHydration.hydrated) {
          parsed.themeAsset = themeHydration.themeAsset;
          Room.updateOne(
            { $or: [{ channelName: canonicalId }, { channelName: String(roomId) }] },
            { $set: { themeAsset: parsed.themeAsset } }
          ).catch(() => {});
        }
        if (needsStateUpgrade || needsRoomMetadata || !parsed.displayRoomId || themeHydration.hydrated) {
          try {
            await redis.set(getRoomKey(canonicalId), JSON.stringify(parsed), "EX", 86400);
          } catch (_) {}
        }
        return parsed;
      }
    }
  } catch (err) {
    console.warn(`[VoiceRoom] Redis get error for ${canonicalId}:`, err);
  }

  let persistedRoom: any = null;
  try {
    persistedRoom = await Room.findOne({
      $or: [
        { channelName: canonicalId },
        { channelName: String(roomId) },
        { customDisplayId: canonicalId },
        { customDisplayId: String(roomId) },
        { uniqueId: canonicalId },
        { uniqueId: String(roomId) },
      ],
    })
      .select("seatCount title channelName uniqueId customDisplayId isCustomId coverImage about themeId themeAsset seatSkinId seatSkinAsset showSeatCharm isLocked mode +pinHash ownerId admins mutedUsers mutedBy")
      .populate("ownerId", "userId uniqueId customDisplayId displayId")
      .lean();
  } catch (err) {
    console.warn(`[VoiceRoom] Mongo room read warning for ${canonicalId}:`, err);
  }

  const ownerDoc = persistedRoom?.ownerId as any;
  const roomCustomDisplay = String(persistedRoom?.customDisplayId || persistedRoom?.uniqueId || "").trim();
  const initialUniqueId = roomCustomDisplay || String(
    ownerDoc?.uniqueId ||
    ownerDoc?.customDisplayId ||
    ownerDoc?.displayId ||
    hostUser?.uniqueId ||
    hostUser?.customDisplayId ||
    hostUser?.displayId ||
    ""
  ).trim();

  const initialThemeHydration = await hydrateRoomThemeAssetIfNeeded(
    persistedRoom?.themeId,
    persistedRoom?.themeAsset
  );
  if (initialThemeHydration.hydrated && persistedRoom?._id) {
    Room.updateOne(
      { _id: persistedRoom._id },
      { $set: { themeAsset: initialThemeHydration.themeAsset } }
    ).catch(() => {});
  }

  const initial: VoiceRoomState = {
    roomId: canonicalId,
    uniqueId: initialUniqueId,
    displayRoomId: initialUniqueId || canonicalId,
    title: persistedRoom?.title || `Voice Room #${canonicalId}`,
    hostUser: hostUser || null,
    seatCount: persistedRoom?.seatCount || defaultSeatsCount,
    seats: buildInitialSeats(persistedRoom?.seatCount || defaultSeatsCount, hostUser),
    onlineUsers: {},
    themeId: persistedRoom?.themeId || null,
    themeAsset: initialThemeHydration.themeAsset || persistedRoom?.themeAsset || null,
    seatSkinId: persistedRoom?.seatSkinId || null,
    seatSkinAsset: persistedRoom?.seatSkinAsset || null,
    showSeatCharm: persistedRoom?.showSeatCharm || false,
    coverImage: persistedRoom?.coverImage || '',
    about: persistedRoom?.about || '',
    isLocked: Boolean(persistedRoom?.isLocked && persistedRoom?.pinHash),
    mode: (persistedRoom?.isLocked && persistedRoom?.pinHash) ? 'Private (PIN)' : (persistedRoom?.mode || 'Public'),
    hasPin: Boolean(persistedRoom?.pinHash),
    pendingLiveRequests: {},
    admins: Array.isArray(persistedRoom?.admins) ? persistedRoom.admins.map(String) : [],
    bannedChatUsers: [],
    mutedUsers: Array.isArray(persistedRoom?.mutedUsers) ? persistedRoom.mutedUsers.map(String) : [],
    mutedBy: persistedRoom?.mutedBy && typeof persistedRoom.mutedBy === 'object' ? persistedRoom.mutedBy : {},
    updatedAt: Date.now(),
  };

  try {
    await redis.set(getRoomKey(canonicalId), JSON.stringify(initial), "EX", 86400);
  } catch (err) {
    console.warn(`[VoiceRoom] Redis set error for ${canonicalId}:`, err);
  }

  return initial;
};

export const saveVoiceRoomState = async (state: VoiceRoomState): Promise<void> => {
  state.updatedAt = Date.now();
  const canonicalId = normalizeRoomId(state.roomId);
  try {
    await redis.set(getRoomKey(canonicalId), JSON.stringify(state), "EX", 86400);
  } catch (err) {
    console.warn(`[VoiceRoom] Redis save error for ${canonicalId}:`, err);
  }
};

export const withRoomSeatLock = async <T>(roomId: string, task: () => Promise<T>, waitMs = 3000): Promise<T> => {
  const lockKey = `voice_room:seat_lock:${normalizeRoomId(roomId)}`;
  try {
    return await withDistributedLock(redis, lockKey, task, { ttlMs: 5000, waitMs, retryDelayMs: 25 });
  } catch (err: any) {
    if (err?.name === 'LockUnavailableError' || String(err?.message || '').includes('Could not acquire lock')) {
      console.warn(`[VoiceRoom] Lock busy for ${lockKey}, executing task with optimistic fallback:`, err?.message);
      return await task();
    }
    throw err;
  }
};

export const updateRoomSeatCharmAfterGift = async (
  roomId: string,
  receivers: any[],
  giftDiamonds: number,
  sender?: any
): Promise<void> => {
  if (!roomId || !Array.isArray(receivers) || receivers.length === 0) return;
  const canonicalId = normalizeRoomId(roomId);
  try {
    // Record gift for active room calculator if running
    try {
      const { RoomCalculatorService } = await import('../services/roomCalculator.service');
      const { getIO } = await import('./index');
      const io = getIO();
      await RoomCalculatorService.recordGift(canonicalId, sender, receivers, giftDiamonds, io);
    } catch (calcErr: any) {
      console.warn(`[VoiceRoom] RoomCalculator recordGift warning:`, calcErr?.message);
    }

    await withRoomSeatLock(canonicalId, async () => {
      const state = await getVoiceRoomState(canonicalId);
      if (!state || !Array.isArray(state.seats)) return;

      const perReceiverPoints = Math.max(1, Math.round(giftDiamonds / receivers.length));
      let stateChanged = false;

      for (const rec of receivers) {
        const recKeys = [
          String(rec.id || ''),
          String(rec._id || ''),
          String(rec.userId || ''),
        ].filter(Boolean);

        for (const seat of state.seats) {
          if (!seat.user) continue;
          const uKeys = [
            String(seat.user.userId || ''),
            String((seat.user as any).id || ''),
            String((seat.user as any)._id || ''),
          ].filter(Boolean);

          if (recKeys.some((k) => uKeys.includes(k))) {
            seat.charm = (seat.charm || 0) + perReceiverPoints;
            stateChanged = true;
          }
        }
      }

      if (stateChanged) {
        await saveVoiceRoomState(state);
        const { getIO } = await import('./index');
        const io = getIO();
        if (io) {
          const payload = {
            roomId: canonicalId,
            seats: state.seats,
            showSeatCharm: Boolean(state.showSeatCharm),
          };
          io.to(`voice_room_channel:${canonicalId}`).emit('voice_room:seat_charm_updated', payload);
          io.to(`voice_room_channel:${canonicalId}`).emit('voice_room:seats_updated', payload);
          if (canonicalId !== roomId) {
            io.to(`voice_room_channel:${roomId}`).emit('voice_room:seat_charm_updated', payload);
            io.to(`voice_room_channel:${roomId}`).emit('voice_room:seats_updated', payload);
          }
        }
      }
    });
  } catch (err: any) {
    console.warn(`[VoiceRoom] updateRoomSeatCharmAfterGift warning for ${canonicalId}:`, err?.message);
  }
};

export const registerVoiceRoomHandlers = (io: Server, socket: AuthenticatedSocket) => {
  const user = socket.user;

  // Eligibility evidence uses live server seat/presence, never client-submitted durations.
  if (user?.role === 'host') {
    const observer = new HostingObserver();
    let observing = false;
    const timer = setInterval(async () => {
      if (observing) return;
      observing = true;
      try {
        const pinned = await attendanceEconomy(String(user.id));
        const roomId = String((socket as any).voiceRoomId || '');
        if (!pinned || !socket.connected || !roomId) { observer.observe(Date.now(), '', '', false); return; }
        const state = await getVoiceRoomState(roomId);
        const host = await User.findById(user.id).select('role isBlocked isDeleted').lean();
        const ids = [String(user.id), String(user.userId)];
        const seat = state.seats.find(s => ids.includes(String(s.user?.userId || '')));
        const presence = Object.entries(state.onlineUsers || {}).find(([id, p]: [string, any]) => ids.includes(id) && p.socketId === socket.id);
        const hasAudience = Object.keys(state.onlineUsers || {}).some(id => !ids.includes(id));
        const valid = !!(host?.role === 'host' && !host.isBlocked && !host.isDeleted && seat && !seat.isMuted && presence && hasAudience);
        const minute = observer.observe(Date.now(), roomId, pinned.version, valid);
        if (minute !== null) await recordObservedHostingMinute(String(user.id), roomId, minute, pinned.version);
      } catch (error) {
        observer.observe(Date.now(), '', '', false);
        console.warn('[Economy] Hosting observation failed; minute not counted');
      } finally { observing = false; }
    }, 15000);
    timer.unref();
    socket.once('disconnect', () => clearInterval(timer));
  }

  // 1. Join Room
  socket.on("voice_room:join", async (data: { roomId: string; user?: any; isHost?: boolean; customSeats?: number; roomTitle?: string; stealth?: boolean; silent?: boolean; resync?: boolean; supportsSpeechActivity?: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || "").trim();
      if (!rawRoomId) return;
      const normalizedRawRoomId = normalizeRoomId(rawRoomId);
      const [roomDocument, userData] = await Promise.all([
        Room.findOne({
          $or: [
            { channelName: normalizedRawRoomId },
            { channelName: rawRoomId },
            { customDisplayId: normalizedRawRoomId },
            { customDisplayId: rawRoomId },
            { uniqueId: normalizedRawRoomId },
            { uniqueId: rawRoomId },
            { legacyId: normalizedRawRoomId },
            { legacyId: rawRoomId },
            ...(Types.ObjectId.isValid(rawRoomId) ? [{ _id: rawRoomId }] : []),
            ...(Types.ObjectId.isValid(normalizedRawRoomId) ? [{ _id: normalizedRawRoomId }] : []),
          ],
        })
          .select("ownerId channelName customDisplayId uniqueId legacyId isLocked isBanned banReason +pinHash")
          .lean(),
        getCanonicalRoomUser(user, data?.user),
      ]);
      const roomId = roomDocument?.channelName
        ? normalizeRoomId(String(roomDocument.channelName))
        : normalizedRawRoomId;
      await withRoomSeatLock(roomId, async () => {

      const authUserDbId = String((user as any)?.id || (user as any)?._id || "").trim();
      const authUserNumId = String(user?.userId || "").trim();
      const joinScopeCandidates = [
        roomId,
        rawRoomId,
        normalizedRawRoomId,
        String(roomDocument?._id || ""),
        String((roomDocument as any)?.roomId || ""),
        String(roomDocument?.channelName || ""),
        String((roomDocument as any)?.customDisplayId || ""),
        String((roomDocument as any)?.uniqueId || ""),
        String((roomDocument as any)?.legacyId || ""),
        String(roomDocument?.ownerId || ""),
      ].filter(Boolean);
      const joinScopedPowers = await getUserOfficialPowers(
        authUserNumId || authUserDbId,
        joinScopeCandidates,
      );
      const isGlobalManager = Boolean(
        joinScopedPowers?.isGlobalRoomManager ||
        joinScopedPowers?.isFullPower,
      );
      const canBypassRoomLock = Boolean(
        isGlobalManager ||
        joinScopedPowers?.isFullPower ||
        joinScopedPowers?.canGhostEntry ||
        joinScopedPowers?.canBypassRoomLock,
      );

      const authorizedHost = isRoomOwner({
        userId: authUserDbId,
        numericUserId: authUserNumId,
        roomOwnerId: roomDocument?.ownerId ? String(roomDocument.ownerId) : null,
        roomChannelName: roomDocument?.channelName,
        requestedRoomId: roomId,
      });
      const pinGrant = roomDocument?.isLocked ? (
        await redis.get(roomPinGrantKey(roomDocument, authUserDbId)) ||
        (authUserNumId ? await redis.get(roomPinGrantKey(roomDocument, authUserNumId)) : null) ||
        (roomDocument.channelName ? await redis.get(`room_pin_grant:${String(roomDocument.channelName)}:${authUserDbId}`) : null) ||
        (roomDocument.channelName && authUserNumId ? await redis.get(`room_pin_grant:${String(roomDocument.channelName)}:${authUserNumId}`) : null)
      ) : null;
      if (roomDocument && !authorizedHost && !canBypassRoomLock && !canEnterLockedRoom(roomDocument, { id: authUserDbId, _id: authUserDbId, userId: authUserNumId }, pinGrant, isGlobalManager, canBypassRoomLock)) {
        socket.emit('voice_room:error', { roomId, message: 'Enter the room PIN before joining.', code: 'ROOM_PIN_REQUIRED' });
        return;
      }
      // 24-hour ban check
      try {
        const isBanned24h = await redis.get(`voice_room_ban24h:${roomId}:${userData.userId}`);
        if (isBanned24h && !isGlobalManager && !joinScopedPowers?.hasRoomImmunity) {
          socket.emit("voice_room:error", {
            message: "Aap is room se 24 ghante ke liye banned hain. (You are banned from this room for 24 hours)",
            code: "BANNED_24H"
          });
          socket.emit("voice_room:force_leave", {
            reason: "Banned from room for 24 hours"
          });
          return;
        }
      } catch (banErr) {
        console.warn("[VoiceRoom] Ban check error:", banErr);
      }

      // Check if room is officially banned
      if ((roomDocument as any)?.isBanned && !isGlobalManager) {
        socket.emit("voice_room:error", {
          message: `Yeh room officially BAN kar diya gaya hai. (${(roomDocument as any).banReason || 'Banned by platform administration'})`,
          code: "ROOM_BANNED"
        });
        socket.emit("voice_room:force_leave", {
          reason: (roomDocument as any).banReason || "This voice room is officially banned.",
          code: "ROOM_BANNED"
        });
        return;
      }

      const previousOldRoomId = (socket as any).voiceRoomId;
      const socketRoomChannel = `voice_room_channel:${roomId}`;
      const joinChannels: Promise<any>[] = [
        Promise.resolve(socket.join(socketRoomChannel)),
        Promise.resolve(socket.join(`room:${roomId}`)),
      ];
      if (rawRoomId !== roomId) {
        joinChannels.push(
          Promise.resolve(socket.join(`voice_room_channel:${rawRoomId}`)),
          Promise.resolve(socket.join(`room:${rawRoomId}`)),
        );
      }
      if (roomDocument?.channelName) {
        const docChannel = normalizeRoomId(String(roomDocument.channelName));
        if (docChannel !== roomId && docChannel !== rawRoomId) {
          joinChannels.push(
            Promise.resolve(socket.join(`voice_room_channel:${docChannel}`)),
            Promise.resolve(socket.join(`room:${docChannel}`)),
          );
        }
      }
      if (roomDocument?._id) {
        const docId = String(roomDocument._id);
        if (docId !== roomId && docId !== rawRoomId) {
          joinChannels.push(
            Promise.resolve(socket.join(`voice_room_channel:${docId}`)),
            Promise.resolve(socket.join(`room:${docId}`)),
          );
        }
      }
      await Promise.all(joinChannels);

      (socket as any).voiceRoomId = roomId;
      (socket as any).voiceRawRoomId = rawRoomId;
      (socket as any).voiceUser = userData;

      // Clean up any previous room / stale seat non-blocking so initial seats render immediately
      if (previousOldRoomId && previousOldRoomId !== roomId) {
        socket.leave(`voice_room_channel:${previousOldRoomId}`);
        socket.leave(`room:${previousOldRoomId}`);
        if ((socket as any).voiceRawRoomId && (socket as any).voiceRawRoomId !== roomId) {
          socket.leave(`voice_room_channel:${(socket as any).voiceRawRoomId}`);
          socket.leave(`room:${(socket as any).voiceRawRoomId}`);
        }
      }

      const isOfficialAccount = Boolean(
        (user as any)?.isOfficial ||
        isGlobalManager ||
        joinScopedPowers?.isFullPower
      );
      const shouldAutoSeatHost = Boolean(authorizedHost && !isOfficialAccount);
      const state = await getVoiceRoomState(roomId, data.customSeats || 8, shouldAutoSeatHost ? userData : null);
      if (!state.onlineUsers) state.onlineUsers = {};
      const stateScopeTargets = [
        ...joinScopeCandidates,
        String(state?.hostUser?.userId || ""),
        String(state?.seats?.[0]?.user?.userId || ""),
      ].filter(Boolean);
      const scopedPowers = await getUserOfficialPowers(
        String(userData.userId || authUserNumId || authUserDbId),
        stateScopeTargets,
      );
      const hasGhostPower = Boolean(
        scopedPowers?.isGlobalRoomManager ||
        scopedPowers?.isFullPower ||
        scopedPowers?.canGhostEntry,
      );
      const stealthPref = data?.stealth !== undefined
        ? Boolean(data.stealth)
        : Boolean(scopedPowers?.ghostSettings?.stealthEnabled);
      const isStealth = Boolean(hasGhostPower && stealthPref && !authorizedHost);
      const shouldHideEntryFrame = Boolean(
        isStealth ||
        (hasAnyOfficialPowerAccess({ officialPowers: scopedPowers, isGlobalRoomManager: scopedPowers?.isGlobalRoomManager }) &&
          scopedPowers?.ghostSettings?.hideEntryAndFrame === true),
      );
      if (shouldHideEntryFrame) {
        Object.assign(userData, {
          equippedFrame: null,
          equippedFrameAsset: null,
          frameId: null,
          equippedAvatarFrame: null,
          equippedEntry: null,
          equippedEntryAsset: null,
          equippedEntryEffect: null,
          equippedEntryTag: null,
          equippedEntrance: null,
          equippedEntranceAsset: null,
          equippedVehicle: null,
          equippedVehicleAsset: null,
          equippedTassel: null,
          equippedTasselAsset: null,
          equippedVipId: null,
          equippedSvipId: null,
          isSvip: false,
          svipLevel: null,
          officialBadge: null,
          uniqueIdBadge: null,
        });
      }
      (userData as any).officialPowers = scopedPowers;
      (userData as any).isGlobalRoomManager = Boolean(scopedPowers?.isGlobalRoomManager);

      const timerKey = `${roomId}:${userData.userId}`;
      const reconnectingDuringGrace = disconnectGraceTimers.has(timerKey);
      const previousPresence = state.onlineUsers[userData.userId];
      const localRoomSockets = io.sockets?.adapter?.rooms?.get?.(socketRoomChannel);
      const wasOnline = Boolean(
        !isStealth &&
        previousPresence &&
        (previousPresence.socketId === socket.id ||
          Boolean(previousPresence.socketId && localRoomSockets?.has?.(String(previousPresence.socketId))) ||
          reconnectingDuringGrace),
      );
      const membershipId = wasOnline
        ? String((previousPresence as any)?.membershipId || `${previousPresence?.socketId || socket.id}:${Date.now()}`)
        : `${socket.id}:${Date.now()}`;
      if (!state.stealthSockets) state.stealthSockets = {};
      if (isStealth) {
        if (state.onlineUsers[userData.userId]) {
          delete state.onlineUsers[userData.userId];
        }
        state.stealthSockets[userData.userId] = socket.id;
      } else {
        // Rebind the reconnecting user's presence before stale presence cleanup.
        // This keeps their occupied seat when they return during the grace window.
        delete state.stealthSockets[userData.userId];
        state.onlineUsers[userData.userId] = { ...userData, socketId: socket.id, membershipId };
      }
      if (reconnectingDuringGrace) {
        clearTimeout(disconnectGraceTimers.get(timerKey)!);
        disconnectGraceTimers.delete(timerKey);
        console.log(`[VoiceRoom] Reconnected user ${userData.userId} in room ${roomId}. Grace timer cleared.`);
      }

      // Prune stale ghost users/seats whose sockets disconnected across restarts/network drops
      // (while preserving users currently inside a valid reconnect grace window, stealth users, and skipping if fetchSockets fails).
      const prunedSeats: Array<{ seatIndex: number; userId: string }> = [];
      try {
        let fetchSucceeded = true;
        const channelList = Array.from(new Set([
          ...getVoiceRoomChannels(roomId, rawRoomId),
          ...(roomDocument?._id ? [`voice_room_channel:${String(roomDocument._id)}`] : []),
        ]));
        const connectedSockets = await io.in(channelList).fetchSockets().catch((fetchErr) => {
          fetchSucceeded = false;
          console.warn("[VoiceRoom] fetchSockets skipped stale pruning:", fetchErr?.message || fetchErr);
          return [];
        });
        if (fetchSucceeded) {
          const liveSocketIds = new Set<string>(connectedSockets.map((s: any) => String(s.id)));
          liveSocketIds.add(String(socket.id));

          Object.entries(state.onlineUsers).forEach(([uid, pres]: [string, any]) => {
            if (String(uid) === String(userData.userId)) return;
            const uidTimerKey = `${roomId}:${uid}`;
            if (disconnectGraceTimers.has(uidTimerKey)) return;
            if (!pres?.socketId || !liveSocketIds.has(String(pres.socketId))) {
              delete state.onlineUsers[uid];
            }
          });
          Object.entries(state.stealthSockets || {}).forEach(([uid, sid]) => {
            if (String(uid) === String(userData.userId)) return;
            const uidTimerKey = `${roomId}:${uid}`;
            if (disconnectGraceTimers.has(uidTimerKey)) return;
            if (!sid || !liveSocketIds.has(String(sid))) {
              delete state.stealthSockets![uid];
            }
          });

          const activeOnlineIds = new Set<string>();
          Object.entries(state.onlineUsers || {}).forEach(([uid, pres]: [string, any]) => {
            [uid, pres?.userId, pres?._id, pres?.id].filter(Boolean).forEach((candidate) => {
              activeOnlineIds.add(String(candidate));
            });
          });
          Object.entries(state.stealthSockets || {}).forEach(([uid, sid]) => {
            if (sid && liveSocketIds.has(String(sid))) {
              activeOnlineIds.add(String(uid));
            }
          });

          if (Array.isArray(state.seats)) {
            const nextSeats = [];
            for (const seat of state.seats) {
              if (!seat?.user) {
                nextSeats.push(seat);
                continue;
              }
              const seatCandidateIds = [
                seat.user.userId,
                (seat.user as any)._id,
                (seat.user as any).id,
              ].filter(Boolean).map(String);
              const seatUid = seatCandidateIds[0] || '';
              if (!seatUid || seatCandidateIds.includes(String(userData.userId))) {
                nextSeats.push(seat);
                continue;
              }
              let hasActivePresence = seatCandidateIds.some((id) =>
                activeOnlineIds.has(id) || disconnectGraceTimers.has(`${roomId}:${id}`)
              );
              if (!hasActivePresence) {
                for (const candidateId of seatCandidateIds) {
                  const activeUserSockets = await io.in(`user:${candidateId}`).allSockets().catch(() => new Set<string>());
                  if (activeUserSockets.size > 0) {
                    hasActivePresence = true;
                    break;
                  }
                }
              }
              if (hasActivePresence) {
                nextSeats.push(seat);
                continue;
              }
              prunedSeats.push({ seatIndex: seat.seatIndex, userId: seatUid });
              nextSeats.push({ ...seat, user: null, isMuted: true });
            }
            state.seats = nextSeats;
          }
          if (!state.seats[0]?.user) state.hostUser = null;
        }
      } catch (presenceErr) {
        console.warn("[VoiceRoom] Presence reconciliation warning:", presenceErr);
      }

      if (data.roomTitle) state.title = data.roomTitle;
      let ownerSeatUpdated = false;
      let refreshedMemberSeatIndex: number | null = null;
      if (shouldAutoSeatHost) {
        state.hostUser = userData;
        // BUG #1: Ensure Room Owner automatically occupies mic seat 0 (preserving any active mute lock)
        const ownerForceMuted = hasMatchingUserId(state.mutedUsers, String(userData.userId));
        state.seats[0] = {
          ...state.seats[0],
          seatIndex: 0,
          isHost: true,
          user: userData,
          isMuted: Boolean(ownerForceMuted || state.seats[0]?.isMuted && state.seats[0]?.user && String(state.seats[0]?.user?.userId) === String(userData.userId)),
          isLocked: false,
        };
        // Vacate owner from any other seat in this room to prevent duplicates
        for (let i = 1; i < state.seats.length; i++) {
          if (state.seats[i].user && String(state.seats[i].user?.userId) === String(userData.userId)) {
            state.seats[i] = {
              ...state.seats[i],
              user: null,
              isMuted: true,
            };
          }
        }
        ownerSeatUpdated = true;
      }
      if (!shouldAutoSeatHost) {
        const myIds = new Set([userData.userId, userData._id, userData.id].filter(Boolean).map(String));
        const occupiedSeat = state.seats.find(seat =>
          [seat.user?.userId, (seat.user as any)?._id, (seat.user as any)?.id].filter(Boolean).some(id => myIds.has(String(id)))
        );
        if (occupiedSeat) {
          occupiedSeat.user = userData;
          refreshedMemberSeatIndex = occupiedSeat.seatIndex;
        }
      }

      if (!state.onlineUsers) state.onlineUsers = {};
      if (!Array.isArray(state.admins)) state.admins = [];
      if (!Array.isArray(state.bannedChatUsers)) state.bannedChatUsers = [];
      if (!Array.isArray(state.mutedUsers)) state.mutedUsers = [];
      const isQuietResync = Boolean(data?.silent || data?.resync);
      let shouldBroadcastJoin = !wasOnline && !isQuietResync;
      if (userData.userId && shouldBroadcastJoin) {
        try {
          const firstJoinForUser = await redis.set(
            `voice_room_join_event:${roomId}:${userData.userId}`,
            String(Date.now()),
            "EX",
            60,
            "NX",
          );
          if (firstJoinForUser !== "OK") {
            shouldBroadcastJoin = false;
          }
        } catch (joinLockErr) {
          console.warn("[VoiceRoom] Join deduplication warning:", joinLockErr);
        }
      }

      if (isStealth) {
        shouldBroadcastJoin = false;
        (socket as any).isStealth = true;
        if (!state.stealthSockets) state.stealthSockets = {};
        state.stealthSockets[userData.userId] = socket.id;
        if (state.onlineUsers && state.onlineUsers[userData.userId]) {
          delete state.onlineUsers[userData.userId];
        }
      } else {
        (socket as any).isStealth = false;
        if (state.stealthSockets) delete state.stealthSockets[userData.userId];
        state.onlineUsers[userData.userId] = {
          ...userData,
          socketId: socket.id,
          membershipId,
        };
      }
      (socket as any).voiceUser = userData;

      // Owner / Official mute lock persists across reconnects until explicitly unmuted.
      // Check all user ID forms (numeric userId + Mongo _id).
      const joinUserIds = [
        String(userData.userId || ''),
        String((userData as any)?._id || ''),
        String((userData as any)?.id || ''),
        String(authUserDbId || ''),
      ].filter(Boolean);
      const isForceMutedUser = hasAnyMatchingUserId(state.mutedUsers, joinUserIds);
      if (isForceMutedUser) {
        state.seats = state.seats.map((seat) => {
          const seatIds = [seat.user?.userId, (seat.user as any)?._id, (seat.user as any)?.id].filter(Boolean).map(String);
          return seatIds.some((sid) => joinUserIds.includes(sid))
            ? { ...seat, isMuted: true }
            : seat;
        });
      }

      const mutedByOfficial = getMutedByRoleForAliases(state.mutedBy, joinUserIds) === 'official';
      const bannedChatByOfficial = state.bannedChatBy?.[String(userData.userId)] === 'official';
      if (scopedPowers?.hasRoomImmunity || isGlobalManager) {
        if (!bannedChatByOfficial) {
          state.bannedChatUsers = removeMatchingUserId(state.bannedChatUsers, String(userData.userId));
        }
        if (!mutedByOfficial && !isForceMutedUser) {
          state.seats = state.seats.map((seat) =>
            String(seat.user?.userId || '') === String(userData.userId)
              ? { ...seat, isMuted: false, isLocked: false }
              : seat,
          );
        }
      }

      await saveVoiceRoomState(state);

      // Send initial state to the joiner IMMEDIATELY before non-critical background hydration
      socket.emit("voice_room:state", {
        success: true,
        roomId: state.roomId,
        title: state.title,
        seats: state.seats,
        seatCount: state.seatCount,
        onlineCount: Object.keys(state.onlineUsers).length,
        onlineUsers: Object.values(state.onlineUsers),
        hostUser: state.hostUser,
        coverImage: state.coverImage || '',
        about: state.about || '',
        themeId: state.themeId || null,
        themeAsset: state.themeAsset || null,
        seatSkinId: state.seatSkinId || null,
        seatSkinAsset: state.seatSkinAsset || null,
        showSeatCharm: Boolean(state.showSeatCharm),
        mode: state.mode || 'Public',
        hasPin: Boolean(state.hasPin),
        isHost: authorizedHost,
        isOwner: authorizedHost,
        isGlobalRoomManager: isGlobalManager,
        isStealth: isStealth,
        isLocked: Boolean(state.isLocked || roomDocument?.isLocked),
        admins: state.admins,
        bannedChatUsers: state.bannedChatUsers,
        mutedUsers: state.mutedUsers,
        mutedBy: state.mutedBy || {},
        scopedOfficialPowers: joinScopedPowers || null,
      });

      if (ownerSeatUpdated || refreshedMemberSeatIndex !== null || prunedSeats.length > 0) {
        const updatePayload = {
          roomId,
          seatIndex: refreshedMemberSeatIndex ?? (prunedSeats[0]?.seatIndex ?? 0),
          user: (ownerSeatUpdated || refreshedMemberSeatIndex !== null) ? userData : null,
          seats: state.seats,
        };
        io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:seat_updated", updatePayload);
        prunedSeats.forEach(({ seatIndex, userId: prunedUid }) => {
          io.to(`user:${prunedUid}`).emit("voice_room:moved_to_audience", { roomId, targetUserId: prunedUid, seatIndex });
          io.to(`user:${prunedUid}`).emit("voice_room:force_mute", { roomId, targetUserId: prunedUid, isMuted: true });
        });
      }

      // Broadcast user join to all sockets in the channel
      if (shouldBroadcastJoin && !isStealth) {
        io.to(socketRoomChannel).emit("voice_room:user_joined", {
          roomId,
          eventId: `join:${roomId}:${userData.userId}:${membershipId}`,
          user: userData,
          onlineCount: Object.keys(state.onlineUsers).length,
          announcementSent: true,
        });
      }

      // Non-blocking background tasks: previous-room seat cleanup, follower notifications, visitor logging, and cosmetic refresh
      void (async () => {
        try {
          if (previousOldRoomId && previousOldRoomId !== roomId) {
            await withRoomSeatLock(previousOldRoomId, async () => {
              const oldState = await getVoiceRoomState(previousOldRoomId);
              if (oldState && Array.isArray(oldState.seats)) {
                let vacated = false;
                oldState.seats = oldState.seats.map((s) => {
                  if (s.user && String(s.user.userId) === String(userData.userId)) {
                    vacated = true;
                    return { ...s, user: null, isMuted: true };
                  }
                  return s;
                });
                if (oldState.onlineUsers && oldState.onlineUsers[userData.userId]) {
                  delete oldState.onlineUsers[userData.userId];
                }
                if (vacated) {
                  await saveVoiceRoomState(oldState);
                  io.to(`voice_room_channel:${previousOldRoomId}`).emit('voice_room:seat_updated', {
                    roomId: previousOldRoomId,
                    seats: oldState.seats,
                    targetUserId: userData.userId,
                    action: 'vacated',
                  });
                  io.to(`voice_room_channel:${previousOldRoomId}`).emit('voice_room:user_left', {
                    roomId: previousOldRoomId,
                    userId: userData.userId,
                    user: userData,
                    onlineCount: Object.keys(oldState.onlineUsers || {}).length,
                  });
                }
              }
            });
          }

          const seatedRoomKey = `user_seated_room:${userData.userId}`;
          const previousSeatedRoom = await redis.get(seatedRoomKey);
          const currentRoomAliases = new Set([
            roomId,
            rawRoomId,
            normalizedRawRoomId,
            previousOldRoomId ? String(previousOldRoomId) : '',
            String(roomDocument?._id || ''),
            String(roomDocument?.channelName || ''),
            String((roomDocument as any)?.customDisplayId || ''),
            String((roomDocument as any)?.uniqueId || ''),
            String((roomDocument as any)?.legacyId || ''),
          ].filter(Boolean));
          if (previousSeatedRoom && !currentRoomAliases.has(previousSeatedRoom)) {
            await withRoomSeatLock(previousSeatedRoom, async () => {
              const staleState = await getVoiceRoomState(previousSeatedRoom);
              if (staleState && Array.isArray(staleState.seats)) {
                let didVacate = false;
                staleState.seats = staleState.seats.map((s) => {
                  if (s.user && String(s.user.userId) === String(userData.userId)) {
                    didVacate = true;
                    return { ...s, user: null, isMuted: true };
                  }
                  return s;
                });
                if (staleState.onlineUsers && staleState.onlineUsers[userData.userId]) {
                  delete staleState.onlineUsers[userData.userId];
                }
                if (didVacate) {
                  await saveVoiceRoomState(staleState);
                  io.to(`voice_room_channel:${previousSeatedRoom}`).emit('voice_room:seat_updated', {
                    roomId: previousSeatedRoom,
                    seats: staleState.seats,
                    targetUserId: userData.userId,
                    action: 'vacated',
                  });
                  io.to(`voice_room_channel:${previousSeatedRoom}`).emit('voice_room:user_left', {
                    roomId: previousSeatedRoom,
                    userId: userData.userId,
                    user: userData,
                    onlineCount: Object.keys(staleState.onlineUsers || {}).length,
                  });
                }
              }
            });
            await redis.del(seatedRoomKey);
          }

          const openEventId = await claimRoomOpenEvent(redis, { roomId, membershipId, isOwner: authorizedHost && !isStealth, wasOnline });
          if (openEventId) {
            void notifyRoomFollowers({
              ownerId: roomDocument?.ownerId || authUserDbId,
              channelName: roomDocument?.channelName || roomId,
              title: state.title || data.roomTitle || '',
              openEventId,
            }).catch(error => console.warn('[Room] Follower notification failed:', error?.message));
          }

          if (shouldBroadcastJoin && !isStealth && userData.userId) {
            RoomTaskService.recordVisitor(roomId, String(userData.userId)).catch((err) => {
              console.warn("[VoiceRoom] Record visitor warning:", err);
            });
          }

          // Hydrate seated users' cosmetics in background if any occupant exists and push only if updated
          const otherSeatedUsers: any[] = state.seats
            .map((s) => s.user as any)
            .filter((u): u is any => Boolean(u && String(u.userId || '') && String(u.userId) !== String(userData.userId)));
          if (otherSeatedUsers.length > 0) {
            const seatNumericIds = otherSeatedUsers
              .map((u: any) => Number(u.userId))
              .filter((n) => !isNaN(n) && n > 0);
            const seatObjectIds = otherSeatedUsers
              .map((u: any) => String(u?._id || u?.id || ''))
              .filter((id) => Types.ObjectId.isValid(id));
            const seatQuery: any[] = [];
            if (seatNumericIds.length) seatQuery.push({ userId: { $in: seatNumericIds } });
            if (seatObjectIds.length) seatQuery.push({ _id: { $in: seatObjectIds } });
            if (seatQuery.length) {
              const dbSeatUsers: any[] = await User.find({ $or: seatQuery })
                .select(
                  "userId name image avatar gender level wealthLevel role isSvip svipLevel equippedTag equippedTagAsset equippedCustomId customDisplayId uniqueId storeInventory equippedVehicle equippedVehicleAsset equippedFrame equippedFrameAsset frameId equippedAvatarFrame equippedEntry equippedEntryAsset equippedEntryEffect equippedEntryTag equippedEntrance equippedEntranceAsset equippedTassel equippedTasselAsset equippedBadge equippedBadges equippedChatBubble equippedChatBubbleAsset equippedVipId equippedSvipId equippedVipExpiresAt equippedSvipExpiresAt"
                )
                .lean();
              const freshById = new Map<string, any>();
              await Promise.all(
                dbSeatUsers.map(async (du) => {
                  const [idRes, vipExp, famSummary] = await Promise.all([
                    IdentityResolverService.resolveEffectiveIdentity(du),
                    VipService.resolveVipExperience(du),
                    resolveUserFamilySummary(du._id),
                  ]);
                  const fresh = {
                    name: du.name || undefined,
                    avatar: du.image || du.avatar || undefined,
                    image: du.image || du.avatar || undefined,
                    effectiveIdentity: idRes,
                    nameEffect: idRes?.nameEffect || null,
                    ...roomUserCosmetics(du, idRes, vipExp),
                    equippedTag: du.equippedTag || null,
                    equippedTagAsset: du.equippedTagAsset || null,
                    equippedChatBubble: du.equippedChatBubble || null,
                    equippedChatBubbleAsset: du.equippedChatBubbleAsset || null,
                    equippedVipId: du.equippedVipId || null,
                    equippedSvipId: du.equippedSvipId || null,
                    isSvip: Boolean(du.isSvip || du.equippedSvipId || vipExp?.isSvip),
                    svipLevel: du.svipLevel || (du.isSvip ? 1 : null),
                    family: famSummary,
                    familyTag: famSummary?.badgeText || null,
                    clubName: famSummary?.badgeText || famSummary?.name || null,
                  };
                  if (du.userId) freshById.set(String(du.userId), fresh);
                  if (du._id) freshById.set(String(du._id), fresh);
                })
              );
              await withRoomSeatLock(roomId, async () => {
                const latestState = await getVoiceRoomState(roomId);
                if (!latestState || !Array.isArray(latestState.seats)) return;
                let anyChanged = false;
                latestState.seats = latestState.seats.map((seat) => {
                  const sUser = seat.user as any;
                  if (!sUser || String(sUser.userId || '') === String(userData.userId)) return seat;
                  const patch = freshById.get(String(sUser.userId || '')) || freshById.get(String(sUser._id || sUser.id || ''));
                  if (!patch) return seat;
                  if (
                    sUser.equippedFrame === patch.equippedFrame &&
                    sUser.avatar === patch.avatar &&
                    sUser.name === patch.name &&
                    sUser.familyTag === patch.familyTag
                  ) {
                    return seat;
                  }
                  anyChanged = true;
                  return { ...seat, user: { ...sUser, ...patch } };
                });
                if (anyChanged) {
                  if (latestState.seats[0]?.user) latestState.hostUser = latestState.seats[0].user;
                  await saveVoiceRoomState(latestState);
                  socket.emit("voice_room:seats_updated", { roomId, seats: latestState.seats });
                }
              });
            }
          }
        } catch (bgErr: any) {
          console.warn("[VoiceRoom] Background join reconciliation warning:", bgErr?.message || bgErr);
        }
      })();

      // Broadcast Entry Effect to the voice room and directly to joiner only when joining anew
      if (shouldBroadcastJoin && !isStealth && !isQuietResync) {
        EntryEffectService.broadcastEntry(roomId, userData, rawRoomId, io).then((entryPayload) => {
          if (entryPayload && socket.connected) {
            socket.emit("entry:effect", entryPayload);
          }
        }).catch((err: any) => {
          console.warn("[VoiceRoom] Entry effect broadcast warning:", err?.message);
        });
      }
      console.log(`[VoiceRoom] User ${userData.name} (${userData.userId}) joined room ${roomId}`);
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Join error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to join room" });
    }
  });

  // 1.5 Invite User to Seat
  socket.on("voice_room:invite_seat", async (data: { roomId: string; targetUserId: string | number; seatIndex?: number }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const targetUserId = String(data?.targetUserId || '').trim();
      const seatIndex = typeof data?.seatIndex === 'number' ? data.seatIndex : 1;
      if (!rawRoomId || !targetUserId) return;
      const roomId = normalizeRoomId(rawRoomId);

      const state = await getVoiceRoomState(roomId);
      const senderId = String((socket as any).voiceUser?.userId || user?.userId || '');
      if (normalizeRoomId(String((socket as any).voiceRoomId || '')) !== roomId ||
          (!state.onlineUsers?.[senderId] && !state.stealthSockets?.[senderId])) {
        socket.emit('voice_room:error', { message: 'Join this room before inviting a user' });
        return;
      }
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const isAuthorizedInvite = Boolean(
        actorCaps.canCoHost ||
        actorCaps.canLockSeat ||
        (await isRoomOwnerSocket(socket, roomId, rawRoomId)) ||
        (state.admins || []).some((id) => getSocketUserIds(socket).includes(String(id)))
      );
      if (!isAuthorizedInvite) {
        socket.emit('voice_room:error', { message: 'Only moderators or official managers can invite users to seats' });
        return;
      }
      const target = Object.values(state.onlineUsers || {}).find((person: any) =>
        [person.userId, person.id, person._id].some(id => String(id || '') === targetUserId));
      if (!target || !Number.isInteger(seatIndex) || seatIndex < 1 ||
          !state.seats[seatIndex] || state.seats[seatIndex].user || (state.seats[seatIndex].isLocked && !actorCaps.canCoHost)) {
        socket.emit('voice_room:error', { message: 'User or seat is no longer available' });
        return;
      }
      if (state.seats[seatIndex].isLocked && actorCaps.canCoHost) {
        state.seats[seatIndex].isLocked = false;
        await saveVoiceRoomState(state);
      }

      const senderName = user?.name || (socket as any).voiceUser?.name || 'Room Host';
      const senderAvatar = (user as any)?.image || (user as any)?.avatar || (socket as any).voiceUser?.image || (socket as any).voiceUser?.avatar || '';

      const invitePayload = {
        roomId,
        seatIndex,
        hostName: senderName,
        hostAvatar: senderAvatar,
        hostUserId: user?.userId || (socket as any).voiceUser?.userId,
      };

      // Presence is bound to the authenticated room socket, independent of ID aliases.
      io.to(target.socketId).emit("voice_room:seat_invitation", invitePayload);
      io.to(`voice_room_channel:${roomId}`).emit("voice_room:seat_invitation_sent", {
        targetUserId,
        seatIndex,
        hostName: senderName,
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Invite seat error:", err);
    }
  });

  // 2. Take Seat
  socket.on("voice_room:take_seat", async (data: { roomId: string; seatIndex: number; user?: any }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const seatIndex = Number(data?.seatIndex);
      if (!rawRoomId || isNaN(seatIndex) || seatIndex < 0) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);

      const userData =
        (socket as any).voiceUser ||
        (await getCanonicalRoomUser(user));

      const socketRoomChannel = `voice_room_channel:${roomId}`;
      const rawSocketRoomChannel = `voice_room_channel:${rawRoomId}`;
      if (!socket.rooms.has(socketRoomChannel) && !socket.rooms.has(rawSocketRoomChannel)) {
        socket.emit("voice_room:error", { message: "Join this room before taking a seat", code: "ROOM_NOT_JOINED" });
        return;
      }

      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);

      if (seatIndex >= state.seats.length) {
        socket.emit("voice_room:error", { message: "Invalid seat number" });
        return;
      }
      if (seatIndex === 0 && normalizeRoomId(String(user?.userId || '')) !== roomId && !(actorCaps.canCoHost && !state.seats[0]?.user)) {
        socket.emit("voice_room:error", { message: "Only the room host can use the host seat" });
        return;
      }
      if (state.seats[seatIndex]?.isLocked && actorCaps.canCoHost && (seatIndex === 1 || actorCaps.canLockSeat)) {
        state.seats[seatIndex].isLocked = false;
      }

      // Server-side enforcement of Seat Apply Mode (#12): in 'request' mode, non-moderators cannot sit directly.
      const isRoomModerator = Boolean(
        normalizeRoomId(String(user?.userId || '')) === roomId ||
        actorCaps.canLockSeat ||
        actorCaps.canCoHost ||
        (Array.isArray(state.admins) && state.admins.map(String).includes(String(user?.userId || '')))
      );
      if (state.seatApplyMode === 'request' && !isRoomModerator) {
        socket.emit("voice_room:error", {
          message: "Approval required. Please send a seat request to the room owner or admin.",
          code: "SEAT_APPROVAL_REQUIRED",
        });
        return;
      }

      const isSelfForceMuted = hasMatchingUserId(state.mutedUsers, String(userData?.userId || ''));
      const allocation = allocateRoomSeat(state, seatIndex, userData, seatIndex !== 0 || isSelfForceMuted);
      state.seats = allocation.state.seats;

      await saveVoiceRoomState(state);
      if (userData?.userId) {
        await redis.set(`user_seated_room:${userData.userId}`, roomId, "EX", 86400);
      }

      const updatePayload = {
        roomId,
        seatIndex,
        user: userData,
        seats: state.seats,
      };

      io.to(socketRoomChannel).emit("voice_room:seat_updated", updatePayload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", updatePayload);
      }

      console.log(`[VoiceRoom] ${userData.name} took seat #${seatIndex + 1} in room ${roomId}`);
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Take seat error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Could not update this seat" });
    }
  });

  // 2A. Set Seat Apply Mode ('free' | 'request') — Owner/Admin/Global Manager ONLY
  socket.on("voice_room:set_seat_apply_mode", async (data: { roomId: string; seatApplyMode: 'free' | 'request' }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const nextMode = data?.seatApplyMode === 'request' ? 'request' : 'free';
      if (!rawRoomId) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);
      const actorId = String((socket as any).voiceUser?.userId || user?.userId || "");

      await withRoomSeatLock(roomId, async () => {
        const state = await getVoiceRoomState(roomId);
        const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
        const isAllowed = Boolean(
          normalizeRoomId(actorId) === roomId ||
          actorCaps.canLockSeat ||
          (Array.isArray(state.admins) && state.admins.map(String).includes(actorId))
        );
        if (!isAllowed) {
          socket.emit("voice_room:error", { message: "Only the room owner or admin can change seat apply mode." });
          return;
        }
        state.seatApplyMode = nextMode;
        if (nextMode === 'free') {
          state.pendingSeatRequests = {};
        }
        await saveVoiceRoomState(state);
        try {
          await Room.updateOne(
            { $or: [{ uniqueId: roomId }, { customDisplayId: roomId }, { ownerId: roomId }] },
            { $set: { seatApplyMode: nextMode } }
          );
        } catch (_) {}

        const payload = { roomId, seatApplyMode: nextMode, pendingSeatRequests: state.pendingSeatRequests || {} };
        io.to(`voice_room_channel:${roomId}`).emit("voice_room:seat_apply_mode_updated", payload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_apply_mode_updated", payload);
        }
      });
    } catch (err: any) {
      socket.emit("voice_room:error", { message: err?.message || "Failed to update seat apply mode" });
    }
  });

  // 2B. Request Seat (Request Mode)
  socket.on("voice_room:request_seat", async (data: { roomId: string; seatIndex: number }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const seatIndex = Number(data?.seatIndex);
      if (!rawRoomId || isNaN(seatIndex) || seatIndex < 0) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);
      const userData = (socket as any).voiceUser || (await getCanonicalRoomUser(user));
      const reqUserId = String(userData?.userId || user?.userId || "");
      if (!reqUserId) return;

      await withRoomSeatLock(roomId, async () => {
        const state = await getVoiceRoomState(roomId);
        const seat = state.seats[seatIndex];
        if (!seat || seat.isLocked || seat.user) {
          socket.emit("voice_room:error", { message: "This seat is not available for request." });
          return;
        }
        const requests = { ...(state.pendingSeatRequests || {}) };
        const now = Date.now();
        // Expire stale requests older than 5 minutes
        Object.keys(requests).forEach((k) => {
          if (now - Number(requests[k]?.requestedAt || 0) > 5 * 60 * 1000) delete requests[k];
        });
        requests[reqUserId] = {
          userId: reqUserId,
          seatIndex,
          name: userData?.name || "User",
          avatar: userData?.avatar || userData?.image || "",
          requestedAt: now,
          user: userData,
        };
        state.pendingSeatRequests = requests;
        await saveVoiceRoomState(state);

        const payload = { roomId, pendingSeatRequests: Object.values(requests) };
        io.to(`voice_room_channel:${roomId}`).emit("voice_room:seat_requests_updated", payload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_requests_updated", payload);
        }
      });
    } catch (err: any) {
      socket.emit("voice_room:error", { message: err?.message || "Failed to send seat request" });
    }
  });

  // 2C. Respond to Seat Request (Approve / Reject) — Owner/Admin/Global Manager ONLY
  socket.on("voice_room:respond_seat_request", async (data: { roomId: string; targetUserId: string; action: 'approve' | 'reject' }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const targetUserId = String(data?.targetUserId || "").trim();
      const action = data?.action === 'approve' ? 'approve' : 'reject';
      if (!rawRoomId || !targetUserId) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);
      const actorId = String((socket as any).voiceUser?.userId || user?.userId || "");

      await withRoomSeatLock(roomId, async () => {
        const state = await getVoiceRoomState(roomId);
        const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
        const isAllowed = Boolean(
          normalizeRoomId(actorId) === roomId ||
          actorCaps.canLockSeat ||
          (Array.isArray(state.admins) && state.admins.map(String).includes(actorId))
        );
        if (!isAllowed) {
          socket.emit("voice_room:error", { message: "Only the room owner or admin can approve or reject seat requests." });
          return;
        }
        const requests = { ...(state.pendingSeatRequests || {}) };
        const reqEntry = requests[targetUserId];
        delete requests[targetUserId];
        state.pendingSeatRequests = requests;

        if (action === 'approve' && reqEntry) {
          const targetSeatIndex = Number(reqEntry.seatIndex);
          const reqUser = reqEntry.user || { userId: reqEntry.userId, name: reqEntry.name, avatar: reqEntry.avatar };
          const isForceMuted = hasMatchingUserId(state.mutedUsers, String(reqUser.userId || targetUserId));
          try {
            const allocation = allocateRoomSeat(state, targetSeatIndex, reqUser, targetSeatIndex !== 0 || isForceMuted);
            state.seats = allocation.state.seats;
            await saveVoiceRoomState(state);
            const seatPayload = { roomId, seatIndex: targetSeatIndex, user: reqUser, seats: state.seats };
            io.to(`voice_room_channel:${roomId}`).emit("voice_room:seat_updated", seatPayload);
            if (rawRoomId !== roomId) io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", seatPayload);
          } catch (allocErr: any) {
            await saveVoiceRoomState(state);
            socket.emit("voice_room:error", { message: allocErr?.message || "Requested seat is no longer available." });
          }
        } else {
          await saveVoiceRoomState(state);
        }

        const listPayload = { roomId, pendingSeatRequests: Object.values(requests) };
        io.to(`voice_room_channel:${roomId}`).emit("voice_room:seat_requests_updated", listPayload);
        if (rawRoomId !== roomId) io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_requests_updated", listPayload);
      });
    } catch (err: any) {
      socket.emit("voice_room:error", { message: err?.message || "Failed to process seat request" });
    }
  });

  // 3. Leave Seat
  socket.on("voice_room:leave_seat", async (data: { roomId: string; seatIndex?: number; user?: any }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);

      const targetUserId = String((socket as any).voiceUser?.userId || user?.userId || "");
      const socketRoomChannel = `voice_room_channel:${roomId}`;
      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);

      let vacatedIndex = -1;
      let userName = "A user";

      state.seats = state.seats.map((s) => {
        if (
          targetUserId && s.user && String(s.user.userId) === targetUserId
        ) {
          vacatedIndex = s.seatIndex;
          if (s.user?.name) userName = s.user.name;
          return { ...s, user: null, isMuted: true };
        }
        return s;
      });

      if (vacatedIndex >= 0) {
        await saveVoiceRoomState(state);
        if (targetUserId) {
          await redis.del(`user_seated_room:${targetUserId}`);
        }

        const leaveSeatPayload = {
          roomId,
          seatIndex: vacatedIndex,
          user: null,
          seats: state.seats,
        };

        io.to(socketRoomChannel).emit("voice_room:seat_updated", leaveSeatPayload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", leaveSeatPayload);
        }
        io.to(socketRoomChannel).emit("voice_room:force_mute", { roomId, targetUserId, isMuted: true });
      }
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Leave seat error:", err);
    }
  });

  // 4. Mute / Unmute Seat
  socket.on("voice_room:mute_seat", async (data: { roomId: string; seatIndex: number; isMuted: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const seatIndex = Number(data?.seatIndex);
      if (!rawRoomId || isNaN(seatIndex)) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);

      const socketRoomChannel = `voice_room_channel:${roomId}`;
      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);
      const targetSeat = state.seats[seatIndex];
      const actorIds = getSocketUserIds(socket);
      const isOwnSeat = Boolean(targetSeat?.user && actorIds.some((id) =>
        id === String(targetSeat.user?.userId) ||
        id === String((targetSeat.user as any)?._id) ||
        id === String((targetSeat.user as any)?.id)
      ));
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
      const isActorAdmin = (state.admins || []).some((id) => actorIds.includes(String(id)));
      const isActorOfficial = Boolean(actorCaps.canMute);
      const isModerator = Boolean(isActorOfficial || isActorOwner || isActorAdmin);
      if (!targetSeat || (!isOwnSeat && !isModerator)) {
        socket.emit("voice_room:error", { message: "You cannot change this seat's microphone state" });
        return;
      }

      const targetUserId = String(targetSeat.user?.userId || "");
      const targetUserAliases = targetUserId
        ? Array.from(new Set([
            targetUserId,
            String((targetSeat.user as any)?._id || ''),
            String((targetSeat.user as any)?.id || ''),
          ].filter(Boolean)))
        : [];
      const isTargetProtected = targetUserId
        ? await isProtectedRoomUserId(targetUserId, actorCaps.roomTargets)
        : false;
      const isTargetRoomOwner = targetUserId
        ? isRoomOwnerTarget(state, roomId, targetUserId, actorCaps.doc)
        : seatIndex === 0;
      if (!isOwnSeat && !isActorOfficial && isTargetProtected && Boolean(data.isMuted)) {
        socket.emit("voice_room:error", { message: "Global room managers cannot be muted by other room users" });
        return;
      }
      if (!isOwnSeat && !isActorOfficial && isTargetRoomOwner) {
        socket.emit("voice_room:error", { message: "Only official power holders can moderate the room owner" });
        return;
      }

      const requestedMute = Boolean(data.isMuted);
      const isCurrentlyForceMuted = Boolean(targetUserAliases.length && hasAnyMatchingUserId(state.mutedUsers, targetUserAliases));
      const mutedByRole = getMutedByRoleForAliases(state.mutedBy, targetUserAliases) || 'owner';
      if (!requestedMute && isCurrentlyForceMuted) {
        if (mutedByRole === 'official' && !isActorOfficial) {
          socket.emit("voice_room:error", { message: "You were muted by an official moderator and cannot unmute yourself" });
          return;
        }
        if (mutedByRole === 'owner' && !isActorOfficial && !isActorOwner) {
          socket.emit("voice_room:error", { message: "You were muted by the room owner. Wait until the owner unmutes you." });
          return;
        }
        if (mutedByRole === 'admin' && isOwnSeat && !isActorOfficial && !isActorOwner) {
          socket.emit("voice_room:error", { message: "You were muted by the room host/admin" });
          return;
        }
      }

      let nextMuted: boolean;
      let moderationChanged = false;
      if (isModerator && (!isOwnSeat || requestedMute || actorCaps.canMute || isActorOwner)) {
        nextMuted = requestedMute;
        if (!nextMuted) {
          if (isCurrentlyForceMuted) {
            state.mutedUsers = removeAnyMatchingUserId(state.mutedUsers, targetUserAliases);
            deleteMutedByAliases(state.mutedBy, targetUserAliases);
            moderationChanged = true;
          }
        } else if (targetUserId && !isOwnSeat) {
          if (!state.mutedUsers) state.mutedUsers = [];
          if (!hasAnyMatchingUserId(state.mutedUsers, targetUserAliases)) {
            state.mutedUsers.push(targetUserId);
          }
          if (!state.mutedBy) state.mutedBy = {};
          state.mutedBy[targetUserId] = isActorOfficial ? 'official' : (isActorOwner ? 'owner' : 'admin');
          moderationChanged = true;
        }
      } else {
        if (isCurrentlyForceMuted && !requestedMute) {
          socket.emit("voice_room:error", { message: "You were muted by the room owner/admin" });
          return;
        }
        nextMuted = requestedMute;
      }

      state.seats[seatIndex].isMuted = nextMuted;
      if (!state.mutedBy) state.mutedBy = {};
      await saveVoiceRoomState(state);
      if (moderationChanged) {
        void persistRoomModerationToDb(roomId, state);
      }

      const mutePayload = {
        roomId,
        seatIndex,
        isMuted: nextMuted,
        seats: state.seats,
        mutedUsers: state.mutedUsers || [],
        mutedBy: state.mutedBy || {},
      };

      io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:seat_muted", mutePayload);
      if (moderationChanged || !isOwnSeat || !nextMuted) {
        io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:moderation_state", {
          roomId,
          admins: state.admins || [],
          bannedChatUsers: state.bannedChatUsers || [],
          mutedUsers: state.mutedUsers || [],
          mutedBy: state.mutedBy || {},
        });
        if (!isOwnSeat && targetUserId) {
          io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:force_mute", { roomId, targetUserId, isMuted: nextMuted });
        }
      }
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_muted", mutePayload);
      }
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Mute seat error:", err);
    }
  });

  // 5. Lock / Unlock Seat (Owner / Admin Only)
  socket.on("voice_room:lock_seat", async (data: { roomId: string; seatIndex: number; isLocked: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const seatIndex = Number(data?.seatIndex);
      if (!rawRoomId || isNaN(seatIndex) || seatIndex === 0) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);

      const state = await getVoiceRoomState(roomId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
      const isActorAdmin = (state.admins || []).some((id) => getSocketUserIds(socket).includes(String(id)));
      const canLockTargetSeat = Boolean(
        actorCaps.canLockSeat ||
        (seatIndex === 1 && actorCaps.canCoHost) ||
        isActorOwner ||
        isActorAdmin
      );
      if (!canLockTargetSeat) {
        socket.emit("voice_room:error", {
          message: "Only the room owner is authorized to lock/unlock seats",
          code: "UNAUTHORIZED_LOCK",
        });
        return;
      }

      const socketRoomChannel = `voice_room_channel:${roomId}`;

      if (state.seats[seatIndex]) {
        const isLocked = Boolean(data.isLocked);
        const seatedUserId = String(state.seats[seatIndex].user?.userId || '');
        if (isLocked && seatedUserId && !actorCaps.canLockSeat && !(seatIndex === 1 && actorCaps.canCoHost) && (await isProtectedRoomUserId(seatedUserId, actorCaps.roomTargets))) {
          socket.emit("voice_room:error", { message: "Protected official power holders cannot be removed or locked out of a seat" });
          return;
        }
        const removedUserId = isLocked ? String(state.seats[seatIndex].user?.userId || "") : "";
        state.seats[seatIndex].isLocked = isLocked;
        if (isLocked) {
          state.seats[seatIndex].user = null;
          state.seats[seatIndex].isMuted = true;
        }
        await saveVoiceRoomState(state);

        const lockPayload = {
          roomId,
          seatIndex,
          isLocked,
          seats: state.seats,
        };

        io.to(socketRoomChannel).emit("voice_room:seat_locked", lockPayload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_locked", lockPayload);
        }
        if (removedUserId) {
          io.to(socketRoomChannel).emit("voice_room:moved_to_audience", {
            roomId,
            targetUserId: removedUserId,
            seatIndex,
          });
          io.to(socketRoomChannel).emit("voice_room:force_mute", { roomId, targetUserId: removedUserId, isMuted: true });
        }
      }
    } catch (err: any) {
      console.error("[VoiceRoom] Lock seat error:", err);
    }
  });

  // 5.1 Lock / Unlock All Guest Seats (Owner / Admin Only)
  socket.on("voice_room:lock_all_seats", async (data: { roomId: string; isLocked: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);

      const authUserDbId = String((user as any)?.id || (user as any)?._id || "").trim();
      const authUserNumId = String(user?.userId || "").trim();
      const state = await getVoiceRoomState(roomId);
      if (!(await canModerateRoom(socket, state, roomId, rawRoomId, 'canLockAnySeat'))) {
        socket.emit("voice_room:error", {
          message: "Only the room owner is authorized to lock/unlock all seats",
          code: "UNAUTHORIZED_LOCK",
        });
        return;
      }

      const isLocked = Boolean(data.isLocked);
      const socketRoomChannel = `voice_room_channel:${roomId}`;
      const occupiedGuestSeats = state.seats.filter((seat) => seat.seatIndex !== 0 && seat.user?.userId);
      const protectedManagerIds = new Set(
        (await Promise.all(occupiedGuestSeats.map(async (seat) =>
          (await isProtectedRoomUserId(String(seat.user!.userId), [roomId, rawRoomId])) ? String(seat.user!.userId) : ''
        ))).filter(Boolean),
      );
      const removedUsers = isLocked
        ? occupiedGuestSeats
            .filter((seat) => !protectedManagerIds.has(String(seat.user!.userId)))
            .map((seat) => ({ userId: String(seat.user!.userId), seatIndex: seat.seatIndex }))
        : [];

      state.seats = state.seats.map((s) => {
        if (s.seatIndex === 0) return s; // Seat 0 is host seat
        if (s.user?.userId && protectedManagerIds.has(String(s.user.userId))) return { ...s, isLocked: false };
        return {
          ...s,
          isLocked,
          user: isLocked ? null : s.user,
          isMuted: isLocked ? true : s.isMuted,
        };
      });

      await saveVoiceRoomState(state);

      const allLockPayload = {
        roomId,
        isLocked,
        seats: state.seats,
      };

      io.to(socketRoomChannel).emit("voice_room:all_seats_locked", allLockPayload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:all_seats_locked", allLockPayload);
      }
      removedUsers.forEach(({ userId, seatIndex }) => {
        io.to(socketRoomChannel).emit("voice_room:moved_to_audience", { roomId, targetUserId: userId, seatIndex });
        io.to(socketRoomChannel).emit("voice_room:force_mute", { roomId, targetUserId: userId, isMuted: true });
      });
      console.log(`[VoiceRoom] Room ${roomId} all seats locked=${isLocked} by ${authUserNumId || authUserDbId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Lock all seats error:", err);
    }
  });

  // 5.2 Co-Host / Live Seat Apply (Requester -> Server -> Owner)
  socket.on("voice_room:apply_live_seat", async (data: { roomId: string; seatIndex?: number; user?: any }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);
      const requestedSeatIndex = data?.seatIndex !== undefined ? Number(data.seatIndex) : 1;
      if (!Number.isInteger(requestedSeatIndex) || requestedSeatIndex < 1) {
        socket.emit("voice_room:error", { message: "Invalid seat number" });
        return;
      }
      const joinedChannels = [`voice_room_channel:${roomId}`, `voice_room_channel:${rawRoomId}`];
      if (!joinedChannels.some((channel) => socket.rooms.has(channel))) {
        socket.emit("voice_room:error", { message: "Join this room before applying for a seat", code: "ROOM_NOT_JOINED" });
        return;
      }

      const userData = (socket as any).voiceUser || (await getCanonicalRoomUser(user));

      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);
      if (requestedSeatIndex >= state.seats.length) {
        socket.emit("voice_room:error", { message: "Invalid seat number" });
        return;
      }

      const targetSeat = state.seats[requestedSeatIndex];
      if (targetSeat.isLocked) {
        socket.emit("voice_room:error", { message: "This seat is locked by host" });
        return;
      }
      if (targetSeat.user && String(targetSeat.user.userId) !== String(userData.userId)) {
        socket.emit("voice_room:error", { message: "Seat is already occupied" });
        return;
      }

      const activeRequest = Object.values(state.pendingLiveRequests || {}).find((candidate: any) =>
        String(candidate?.requester?.userId || "") === String(userData.userId),
      ) as any;
      if (activeRequest) {
        if (Number(activeRequest.seatIndex) === requestedSeatIndex) {
          socket.emit("voice_room:live_request_submitted", {
            success: true,
            requestId: activeRequest.requestId,
            message: "Your application is already waiting for the room host.",
          });
        } else {
          socket.emit("voice_room:error", { message: "You already have a pending seat request" });
        }
        return;
      }
      if (state.seats.some((seat) => String(seat.user?.userId || "") === String(userData.userId))) {
        socket.emit("voice_room:error", { message: "Leave your current seat before applying for another one" });
        return;
      }

      const requestId = `req_${roomId}_${userData.userId}_${Date.now()}`;
      const requestPayload = {
        requestId,
        roomId,
        seatIndex: requestedSeatIndex,
        requester: userData,
        createdAt: Date.now(),
      };

      if (!state.pendingLiveRequests) state.pendingLiveRequests = {};
      state.pendingLiveRequests[requestId] = requestPayload;
      await saveVoiceRoomState(state);

      const socketRoomChannel = `voice_room_channel:${roomId}`;
      io.to(socketRoomChannel).emit("voice_room:live_seat_request", requestPayload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:live_seat_request", requestPayload);
      }

      socket.emit("voice_room:live_request_submitted", {
        success: true,
        requestId,
        message: "Application sent to Host! Waiting for approval.",
      });

      console.log(`[VoiceRoom] ${userData.name} applied for live seat #${requestedSeatIndex + 1} in room ${roomId}`);
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Apply live seat error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Could not apply for this seat" });
    }
  });

  // 5.3 Owner Decision on Live Request (Accept / Reject)
  socket.on("voice_room:respond_live_request", async (data: { roomId: string; requestId: string; approved: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId || !data?.requestId) return;
      const roomId = normalizeRoomId(rawRoomId);

      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);
      const reqActorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const canDecideSeatRequest = Boolean(
        reqActorCaps.canCoHost ||
        (await canModerateRoom(socket, state, roomId, rawRoomId))
      );
      if (!canDecideSeatRequest) {
        socket.emit("voice_room:error", {
          message: "Only the room owner or an authorized room moderator can decide seat requests",
          code: "UNAUTHORIZED_DECISION",
        });
        return;
      }
      const pendingRequests = state.pendingLiveRequests || {};
      const request = pendingRequests[data.requestId];
      const requesterData = request?.requester;
      const seatIndex = Number(request?.seatIndex);
      const requesterId = String(requesterData?.userId || "");
      if (!request || !requesterId || !Number.isInteger(seatIndex) || seatIndex < 1 || seatIndex >= state.seats.length) {
        socket.emit("voice_room:error", { message: "This seat request is no longer available", code: "STALE_REQUEST" });
        return;
      }
      if (!state.onlineUsers?.[requesterId]) {
        delete pendingRequests[data.requestId];
        state.pendingLiveRequests = pendingRequests;
        await saveVoiceRoomState(state);
        socket.emit("voice_room:error", { message: "The requester has left the room", code: "STALE_REQUEST" });
        return;
      }
      const socketRoomChannel = `voice_room_channel:${roomId}`;

      if (data.approved) {
        try {
          const allocation = allocateRoomSeat(state, seatIndex, requesterData, false);
          state.seats = allocation.state.seats;
        } catch (error: any) {
          socket.emit("voice_room:error", { message: error?.message || "Seat could not be assigned" });
          return;
        }

        if (state.pendingLiveRequests) {
          delete state.pendingLiveRequests[data.requestId];
        }
        await saveVoiceRoomState(state);

        const updatePayload = {
          roomId,
          seatIndex,
          user: requesterData,
          seats: state.seats,
        };

        io.to(socketRoomChannel).emit("voice_room:seat_updated", updatePayload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", updatePayload);
        }

        io.to(socketRoomChannel).emit("voice_room:live_request_approved", {
          requestId: data.requestId,
          roomId,
          seatIndex,
          targetUserId: requesterId,
        });

        console.log(`[VoiceRoom] Owner approved ${requesterData.name} for seat #${seatIndex + 1} in room ${roomId}`);
      } else {
        if (state.pendingLiveRequests) {
          delete state.pendingLiveRequests[data.requestId];
        }
        await saveVoiceRoomState(state);

        io.to(socketRoomChannel).emit("voice_room:live_request_rejected", {
          requestId: data.requestId,
          roomId,
          targetUserId: requesterId,
          message: "Your application was declined by the room host.",
        });

        console.log(`[VoiceRoom] Owner rejected live request for ${requesterData.name} in room ${roomId}`);
      }
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Respond live request error:", err);
    }
  });

  // Assign or remove Co-Host (Seat 1) by Room Owner or Official Power ID across all rooms
  socket.on("voice_room:assign_cohost", async (data: { roomId: string; targetUserId?: string; seatIndex?: number }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = resolveSocketRoomId(socket, rawRoomId);
      const seatIndex = Number.isInteger(Number(data?.seatIndex)) && Number(data?.seatIndex) >= 1 ? Number(data?.seatIndex) : 1;
      const requestedTargetId = String(data?.targetUserId || (user as any)?.userId || (user as any)?._id || (user as any)?.id || "").trim();
      if (!requestedTargetId) return;

      await withRoomSeatLock(roomId, async () => {
        const state = await getVoiceRoomState(roomId);
        const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
        const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
        if (!actorCaps.canCoHost && !isActorOwner) {
          socket.emit("voice_room:error", { message: "Only the room owner or an official ID can manage co-host seats" });
          return;
        }
        if (seatIndex >= state.seats.length) {
          socket.emit("voice_room:error", { message: "Invalid co-host seat index" });
          return;
        }

        const targetUserId = resolveRoomUserId(state, requestedTargetId);
        const currentCoHostSeat = state.seats[seatIndex];
        const currentCoHostId = String(currentCoHostSeat?.user?.userId || "");
        const socketRoomChannel = `voice_room_channel:${roomId}`;

        // Toggle off if the same user is already occupying Co-Host seat
        if (currentCoHostId && (currentCoHostId === targetUserId || normalizeRoomId(currentCoHostId) === normalizeRoomId(targetUserId))) {
          state.seats[seatIndex] = {
            ...currentCoHostSeat,
            user: null,
            isMuted: true,
          };
          await saveVoiceRoomState(state);
          const payload = { roomId, seatIndex, user: null, seats: state.seats };
          io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:seat_updated", payload);
          io.to(socketRoomChannel).emit("voice_room:moved_to_audience", { roomId, targetUserId: currentCoHostId, seatIndex });
          io.to(socketRoomChannel).emit("voice_room:force_mute", { roomId, targetUserId: currentCoHostId, isMuted: true });
          return;
        }

        const onlineMember = Object.values(state.onlineUsers || {}).find((person: any) =>
          [person?.userId, person?.id, person?._id].some((id) => String(id || "") === targetUserId || normalizeRoomId(String(id || "")) === normalizeRoomId(targetUserId))
        );
        const seatedMember = state.seats.find((seat) =>
          seat?.user && [seat.user.userId, (seat.user as any).id, (seat.user as any)._id].some((id) =>
            String(id || "") === targetUserId || normalizeRoomId(String(id || "")) === normalizeRoomId(targetUserId)
          )
        )?.user;
        const targetUserData = onlineMember || seatedMember || (await getCanonicalRoomUser({ userId: targetUserId, id: requestedTargetId }));
        if (!targetUserData?.userId || targetUserData.userId === "guest") {
          socket.emit("voice_room:error", { message: "Target user not found in room" });
          return;
        }

        if (state.seats[seatIndex].isLocked) {
          state.seats[seatIndex].isLocked = false;
        }
        const displacedUserId = currentCoHostSeat?.user?.userId ? String(currentCoHostSeat.user.userId) : "";
        const isForceMuted = hasMatchingUserId(state.mutedUsers, String(targetUserData.userId));
        const allocation = allocateRoomSeat(state, seatIndex, targetUserData, Boolean(isForceMuted));
        state.seats = allocation.state.seats;
        await saveVoiceRoomState(state);

        const updatePayload = {
          roomId,
          seatIndex,
          user: targetUserData,
          seats: state.seats,
        };
        io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:seat_updated", updatePayload);
        if (displacedUserId && displacedUserId !== String(targetUserData.userId)) {
          io.to(socketRoomChannel).emit("voice_room:moved_to_audience", { roomId, targetUserId: displacedUserId, seatIndex });
          io.to(socketRoomChannel).emit("voice_room:force_mute", { roomId, targetUserId: displacedUserId, isMuted: true });
        }
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Assign co-host error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Could not assign co-host seat" });
    }
  });

  // Room-level owner/admin controls are persisted in the room's Redis state.
  socket.on("voice_room:toggle_admin", async (data: { roomId: string; targetUserId: string }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const requestedTargetUserId = String(data?.targetUserId || "").trim();
      if (!rawRoomId || !requestedTargetUserId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const state = await getVoiceRoomState(roomId);
      const targetUserId = resolveRoomUserId(state, requestedTargetUserId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const canAssignAdmins =
        (await isRoomOwnerSocket(socket, roomId, rawRoomId)) ||
        actorCaps.isOfficialManager ||
        actorCaps.canAssignAdmin ||
        actorCaps.hasFullPower;
      if (!canAssignAdmins) {
        socket.emit("voice_room:error", { message: "Only the room owner or authorized officials can assign room admins" });
        return;
      }
      if (!actorCaps.isOfficialManager && (await isProtectedRoomUserId(targetUserId, actorCaps.roomTargets))) {
        socket.emit("voice_room:error", { message: "Global room manager access cannot be changed from a room" });
        return;
      }
      if (!actorCaps.isOfficialManager && !actorCaps.canAssignAdmin && isRoomOwnerTarget(state, roomId, targetUserId, actorCaps.doc)) {
        socket.emit("voice_room:error", { message: "The room owner cannot be changed as an admin" });
        return;
      }

      const targetAliases = await resolveUserIdAliases(state, requestedTargetUserId);
      const isCurrentlyAdmin = hasAnyMatchingUserId(state.admins, targetAliases);
      if (isCurrentlyAdmin) {
        state.admins = removeAnyMatchingUserId(state.admins, targetAliases);
      } else {
        const nextAdmins = removeAnyMatchingUserId(state.admins, targetAliases);
        nextAdmins.push(targetUserId);
        state.admins = nextAdmins;
      }
      await saveVoiceRoomState(state);
      void persistRoomModerationToDb(roomId, state);
      const modPayload = {
        roomId,
        admins: state.admins,
        bannedChatUsers: state.bannedChatUsers || [],
        mutedUsers: state.mutedUsers || [],
        mutedBy: state.mutedBy || {},
      };
      io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:admin_updated", {
        roomId,
        admins: state.admins,
      });
      io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:moderation_state", modPayload);
    } catch (err: any) {
      console.error("[VoiceRoom] Admin assignment error:", err);
      socket.emit("voice_room:error", { message: "Could not update room admin" });
    }
  });

  socket.on("voice_room:toggle_chat_ban", async (data: { roomId: string; targetUserId: string }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const requestedTargetUserId = String(data?.targetUserId || "").trim();
      if (!rawRoomId || !requestedTargetUserId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const state = await getVoiceRoomState(roomId);
      const targetUserId = resolveRoomUserId(state, requestedTargetUserId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const actorIds = getSocketUserIds(socket);
      const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
      const isActorAdmin = (state.admins || []).some((id) => actorIds.includes(String(id)));
      const isActorOfficial = Boolean(actorCaps.canChatBan);
      if (!isActorOfficial && !isActorOwner && !isActorAdmin) {
        socket.emit("voice_room:error", { message: "Only room admins can manage chat access" });
        return;
      }
      if (!isActorOfficial && isRoomOwnerTarget(state, roomId, targetUserId, actorCaps.doc)) {
        socket.emit("voice_room:error", { message: "Only official power holders can ban the room owner from chat" });
        return;
      }
      if (!isActorOfficial && (await isProtectedRoomUserId(targetUserId, actorCaps.roomTargets))) {
        socket.emit("voice_room:error", { message: "Protected official power holders cannot be banned from chat" });
        return;
      }

      const banned = new Set((state.bannedChatUsers || []).map(String));
      if (!state.bannedChatBy) state.bannedChatBy = {};
      if (hasMatchingUserId(state.bannedChatUsers, targetUserId)) {
        const lockedBy = state.bannedChatBy[targetUserId] || state.bannedChatBy[normalizeRoomId(targetUserId)] || 'owner';
        if (lockedBy === 'official' && !isActorOfficial) {
          socket.emit("voice_room:error", { message: "Only an official power holder can unban this user's chat" });
          return;
        }
        state.bannedChatUsers = removeMatchingUserId(state.bannedChatUsers, targetUserId);
        delete state.bannedChatBy[targetUserId];
        delete state.bannedChatBy[normalizeRoomId(targetUserId)];
      } else {
        banned.add(targetUserId);
        state.bannedChatUsers = Array.from(banned);
        state.bannedChatBy[targetUserId] = isActorOfficial ? 'official' : (isActorOwner ? 'owner' : 'admin');
      }
      await saveVoiceRoomState(state);
      const modPayload = {
        roomId,
        admins: state.admins || [],
        bannedChatUsers: state.bannedChatUsers,
        mutedUsers: state.mutedUsers || [],
      };
      io.to(`voice_room_channel:${roomId}`).emit("voice_room:moderation_state", modPayload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:moderation_state", modPayload);
      }
    } catch (err: any) {
      console.error("[VoiceRoom] Chat moderation error:", err);
      socket.emit("voice_room:error", { message: "Could not update chat access" });
    }
  });

  socket.on("voice_room:toggle_user_mute", async (data: { roomId: string; targetUserId: string }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const requestedTargetUserId = String(data?.targetUserId || "").trim();
      if (!rawRoomId || !requestedTargetUserId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const state = await getVoiceRoomState(roomId);
      const targetUserId = resolveRoomUserId(state, requestedTargetUserId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const actorIds = getSocketUserIds(socket);
      const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
      const isActorAdmin = (state.admins || []).some((id) => actorIds.includes(String(id)));
      const isActorOfficial = Boolean(actorCaps.canMute);
      if (!isActorOfficial && !isActorOwner && !isActorAdmin) {
        socket.emit("voice_room:error", { message: "Only room admins can mute a user's microphone" });
        return;
      }
      if (!isActorOfficial && isRoomOwnerTarget(state, roomId, targetUserId, actorCaps.doc)) {
        socket.emit("voice_room:error", { message: "Only official power holders can mute the room owner" });
        return;
      }
      if (!isActorOfficial && (await isProtectedRoomUserId(targetUserId, actorCaps.roomTargets))) {
        socket.emit("voice_room:error", { message: "Protected official power holders cannot be muted" });
        return;
      }

      const targetAliases = await resolveUserIdAliases(state, requestedTargetUserId);
      const isCurrentlyMuted = hasAnyMatchingUserId(state.mutedUsers, targetAliases);
      const isMuted = (data as any)?.isMuted !== undefined
        ? Boolean((data as any).isMuted)
        : !isCurrentlyMuted;

      if (!isMuted && isCurrentlyMuted) {
        const lockedBy = getMutedByRoleForAliases(state.mutedBy, targetAliases) || 'owner';
        if (lockedBy === 'official' && !isActorOfficial) {
          socket.emit("voice_room:error", { message: "Only an official moderator can unmute this user" });
          return;
        }
        if (lockedBy === 'owner' && !isActorOfficial && !isActorOwner) {
          socket.emit("voice_room:error", { message: "Only the room owner can unmute this user" });
          return;
        }
      }

      if (!state.mutedBy) state.mutedBy = {};
      if (isMuted) {
        const nextList = removeAnyMatchingUserId(state.mutedUsers, targetAliases);
        nextList.push(targetUserId);
        state.mutedUsers = nextList;
        state.mutedBy[targetUserId] = isActorOfficial ? 'official' : (isActorOwner ? 'owner' : 'admin');
      } else {
        state.mutedUsers = removeAnyMatchingUserId(state.mutedUsers, targetAliases);
        deleteMutedByAliases(state.mutedBy, targetAliases);
      }
      const targetSeat = state.seats.find((seat) => {
        const seatIds = [seat.user?.userId, (seat.user as any)?._id, (seat.user as any)?.id].filter(Boolean).map(String);
        return seatIds.some((sid) => targetAliases.includes(sid) || normalizeRoomId(sid) === normalizeRoomId(targetUserId));
      });
      if (targetSeat) targetSeat.isMuted = isMuted;
      await saveVoiceRoomState(state);
      void persistRoomModerationToDb(roomId, state);

      io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:moderation_state", {
        roomId,
        admins: state.admins || [],
        bannedChatUsers: state.bannedChatUsers || [],
        mutedUsers: state.mutedUsers,
        mutedBy: state.mutedBy || {},
      });
      if (targetSeat) {
        io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:seat_muted", {
          roomId,
          seatIndex: targetSeat.seatIndex,
          isMuted,
          seats: state.seats,
          mutedUsers: state.mutedUsers,
          mutedBy: state.mutedBy || {},
        });
      }
      io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:force_mute", { roomId, targetUserId, isMuted });
    } catch (err: any) {
      console.error("[VoiceRoom] User microphone moderation error:", err);
      socket.emit("voice_room:error", { message: "Could not update the user's microphone" });
    }
  });

  // 6. Send Chat Message
  socket.on("voice_room:send_chat", async (data: { roomId: string; message: any }, ack?: (result: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId || !data?.message) { ack?.({ success: false, message: "Invalid message" }); return; }
      const roomId = normalizeRoomId(rawRoomId);

      if (!socket.rooms.has(`voice_room_channel:${roomId}`) && !socket.rooms.has(`voice_room_channel:${rawRoomId}`)) {
        ack?.({ success: false, message: 'Join the room before sending messages' });
        return;
      }
      const senderId = String((socket as any).voiceUser?.userId || user?.userId || "");
      const state = await getVoiceRoomState(roomId);
      const senderChatBanOfficial = state.bannedChatBy?.[senderId] === 'official' || state.bannedChatBy?.[normalizeRoomId(senderId)] === 'official';
      const senderChatBanned = hasMatchingUserId(state.bannedChatUsers, senderId);
      if (senderChatBanned && (senderChatBanOfficial || !(await isProtectedRoomUserId(senderId, [roomId, rawRoomId])))) {
        socket.emit("voice_room:error", {
          message: "You are currently muted from chat in this room.",
          code: "ROOM_CHAT_BANNED",
        });
        ack?.({ success: false, message: "You are currently muted from chat in this room." });
        return;
      }

      const socketRoomChannel = `voice_room_channel:${roomId}`;
      const identity = await IdentityResolverService.resolveEffectiveIdentity(user?.id || user?.userId);
      const dbSender = senderId ? await User.findOne({ userId: senderId }).lean() : null;
      const senderFamily =
        (await resolveUserFamilySummary(dbSender?._id || user?.id)) ||
        (socket as any).voiceUser?.family ||
        null;
      const hostId = String(state.hostUser?.userId || state.hostUser?._id || state.hostUser?.id || "");
      const isOwner = Boolean(hostId && hostId === senderId);
      const isStaffUser = Boolean(
        dbSender?.role === 'admin' ||
        dbSender?.role === 'superAdmin' ||
        (dbSender as any)?.isStaff ||
        (dbSender as any)?.isGlobalRoomManager
      );
      const isSvipUser = Boolean(identity?.isSvip);
      const isVipUser = Boolean(identity?.isVip);

      const isBullet = data.message.isBullet === true;
      const text = String(data.message.text || data.message.content || '').trim();
      if (!text || text.length > 500) throw new Error('Message must contain 1 to 500 characters');
      const charge = isBullet
        ? await chargeRoomBullet(String(user?.id || ''), roomId, String(data.message.id || ''), text)
        : null;
      const msg = {
        ...data.message,
        text,
        isBullet,
        nameEffect: identity?.nameEffect || null,
        id: data.message.id || ("msg-" + Date.now() + "-" + Math.random().toString(36).substr(2, 4)),
        senderId,
        role: isOwner ? 'owner' : 'user',
        isAdmin: (state.admins || []).map(String).includes(senderId),
        bubbleConfig: null,
        chatBubbleAsset: null,
        bubble: null,
        wealthLevel: (dbSender as any)?.wealthLevel || dbSender?.level || data.message?.wealthLevel || data.message?.level || 1,
        charmLevel: (dbSender as any)?.charmLevel ?? data.message?.charmLevel ?? 0,
        level: (dbSender as any)?.wealthLevel || dbSender?.level || data.message?.level || 1,
        isOwner,
        userRole: isOwner ? 'owner' : (isStaffUser ? 'staff' : 'user'),
        isStaff: isStaffUser,
        isSvip: isSvipUser,
        isVip: isVipUser,
        svipLevel: isSvipUser ? identity?.svipLevel || 1 : null,
        vipLevel: isVipUser ? identity?.vipLevel || 1 : null,
        equippedTag: dbSender?.equippedTag || null,
        equippedTagAsset: dbSender?.equippedTagAsset || null,
        equippedBadge: dbSender?.equippedBadge || null,
        equippedBadgeAsset: dbSender?.equippedBadgeAsset || null,
        equippedBadges: Array.isArray(dbSender?.equippedBadges) ? dbSender.equippedBadges : [],
        chatBubble: (dbSender as any)?.equippedChatBubbleAsset || (dbSender as any)?.equippedChatBubble || null,
        chatBubbleId: (dbSender as any)?.equippedChatBubble || null,
        family: senderFamily,
        familyTag: senderFamily?.badgeText || data.message?.familyTag || null,
        clubName: senderFamily?.badgeText || senderFamily?.name || data.message?.clubName || null,
        timestamp: Date.now(),
      };

      if (charge?.duplicate) {
        socket.emit('voice_room:chat_message', msg);
        ack?.({ success: true, diamonds: charge.diamonds, chargedDiamonds: 0, messageId: msg.id });
        return;
      }
      io.to(socketRoomChannel).emit("voice_room:chat_message", msg);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:chat_message", msg);
      }
      ack?.({ success: true, diamonds: charge?.diamonds, chargedDiamonds: isBullet ? 1 : 0, messageId: msg.id });
    } catch (err: any) {
      const message = err?.message === 'INSUFFICIENT_DIAMONDS' ? 'Bullet message requires 1 diamond. Please recharge.' : (err?.message || 'Could not send message');
      ack?.({ success: false, message });
      if (!ack) socket.emit('voice_room:error', { message });
      console.error("[VoiceRoom] Chat message error:", err);
    }
  });

  socket.on("voice_room:clear_chat", async (data: { roomId: string }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const allowedChannels = [`voice_room_channel:${roomId}`, `voice_room_channel:${rawRoomId}`];
      if (!allowedChannels.some((channel) => socket.rooms.has(channel))) {
        socket.emit("voice_room:error", { message: "Join this room before clearing its chat", code: "ROOM_NOT_JOINED" });
        return;
      }
      const state = await getVoiceRoomState(roomId);
      if (!(await canModerateRoom(socket, state, roomId, rawRoomId))) {
        socket.emit("voice_room:error", { message: "Only the room owner or an authorized moderator can clear chat" });
        return;
      }

      const payload = { roomId, clearedBy: String((socket as any).voiceUser?.userId || user?.userId || user?.id || "") };
      io.to(`voice_room_channel:${roomId}`).emit("voice_room:chat_cleared", payload);
      if (rawRoomId !== roomId) io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:chat_cleared", payload);
    } catch (err: any) {
      console.error("[VoiceRoom] Clear chat error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Could not clear room chat" });
    }
  });

  // 7. Subscribe to Gifts in Voice Room
  socket.on("voice_room:subscribe_gifts", () => {
    // Main room join performs authorization and subscribes to gift channels.
  });
  // 8. Send Reaction
  socket.on("voice_room:reaction", async (data: {
    roomId: string;
    emoji: string;
    gifUrl?: string;
    name?: string;
    emojiData?: any;
    user?: string;
    userId?: string | number;
    seatIndex?: number | null;
  }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId || !data?.emoji) return;
      const roomId = normalizeRoomId(rawRoomId);

      const socketRoomChannel = `voice_room_channel:${roomId}`;
      const emojiCode = String(data.emojiData?.code || data.emoji || '').trim().toLowerCase();
      let diceValue: number | undefined;
      let handResult: 'rock' | 'paper' | 'scissors' | undefined;

      if (emojiCode === 'ludo_dice') {
        const candidate = Number(data.emojiData?.diceValue ?? (data as any).diceValue);
        diceValue = Number.isInteger(candidate) && candidate >= 1 && candidate <= 6
          ? candidate
          : Math.floor(Math.random() * 6) + 1;
      } else if (emojiCode === 'hand_dice') {
        const candidate = String(data.emojiData?.handResult ?? (data as any).handResult ?? '').trim().toLowerCase();
        handResult = ['rock', 'paper', 'scissors'].includes(candidate)
          ? (candidate as 'rock' | 'paper' | 'scissors')
          : (['rock', 'paper', 'scissors'][Math.floor(Math.random() * 3)] as 'rock' | 'paper' | 'scissors');
      }

      const mergedEmojiData =
        data.emojiData || diceValue !== undefined || handResult !== undefined
          ? {
              ...(data.emojiData || {}),
              ...(diceValue !== undefined ? { diceValue } : {}),
              ...(handResult !== undefined ? { handResult } : {}),
            }
          : null;

      const payload = {
        id: "react-" + Date.now() + Math.random(),
        roomId,
        timestamp: Date.now(),
        emoji: data.emoji,
        gifUrl: data.gifUrl || data.emojiData?.gifUrl || null,
        name: data.name || data.emojiData?.name || null,
        diceValue,
        handResult,
        emojiData: mergedEmojiData,
        user: data.user || user?.name,
        userId: data.userId || (user as any)?._id || (user as any)?.userId,
        seatIndex: typeof data.seatIndex === 'number' ? data.seatIndex : null,
      };

      io.to(socketRoomChannel).emit("voice_room:reaction_received", payload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:reaction_received", payload);
      }
    } catch (err: any) {
      console.error("[VoiceRoom] Reaction error:", err);
    }
  });

  // 9. Leave Room (Clean seat release for Owner, Admin, or User)
  const handleUserLeave = async (isExplicitLeave: boolean = true, incomingData?: { roomId?: string; user?: any }) => {
    const rawRoomId = String(incomingData?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
    const leavingUser = incomingData?.user || (socket as any).voiceUser || user;
    if (!rawRoomId) return;
    const roomId = resolveSocketRoomId(socket, rawRoomId);

    const targetUserId = String(leavingUser?.userId || leavingUser?._id || leavingUser?.id || (socket as any).voiceUser?.userId || user?.userId || "");
    const targetName = String(leavingUser?.name || (socket as any).voiceUser?.name || user?.name || "User");

    try {
      if (isExplicitLeave && targetUserId) {
        await redis.del(`voice_room_join_event:${roomId}:${targetUserId}`);
      }
      const socketRoomChannel = `voice_room_channel:${roomId}`;
      socket.leave(socketRoomChannel);
      socket.leave(`room:${roomId}`);
      if (rawRoomId !== roomId) {
        socket.leave(`voice_room_channel:${rawRoomId}`);
        socket.leave(`room:${rawRoomId}`);
      }

      delete (socket as any).voiceRoomId;
      delete (socket as any).voiceRawRoomId;
      delete (socket as any).voiceUser;

      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);
      const currentPresence = state.onlineUsers?.[targetUserId];
      if (currentPresence?.socketId && String(currentPresence.socketId) !== String(socket.id)) {
        // An older socket for this account must not remove a newer room
        // membership or its seat when it disconnects.
        return;
      }
      if (state.stealthSockets && targetUserId && state.stealthSockets[targetUserId]) {
        delete state.stealthSockets[targetUserId];
      }
      if (!currentPresence && !state.seats.some((seat) =>
        String(seat.user?.userId || "") === targetUserId,
      )) {
        return;
      }

      // Remove from online users
      if (state.onlineUsers) {
        if (targetUserId && state.onlineUsers[targetUserId]) {
          delete state.onlineUsers[targetUserId];
        }
        // Also cleanup by socket ID
        Object.keys(state.onlineUsers).forEach((uid) => {
          if (state.onlineUsers[uid]?.socketId === socket.id || (targetUserId && String(uid) === targetUserId)) {
            delete state.onlineUsers[uid];
          }
        });
      }
      const pendingRequests = state.pendingLiveRequests;
      if (isExplicitLeave && pendingRequests) {
        Object.entries(pendingRequests).forEach(([requestId, request]: [string, any]) => {
          if (String(request?.requester?.userId || "") === targetUserId) {
            delete pendingRequests[requestId];
          }
        });
      }

      const isMatchingSeatUser = (seatUser: any): boolean => {
        if (!seatUser) return false;
        if (targetUserId) {
          if (seatUser.userId && String(seatUser.userId) === targetUserId) return true;
          if (seatUser._id && String(seatUser._id) === targetUserId) return true;
          if (seatUser.id && String(seatUser.id) === targetUserId) return true;
          if (normalizeRoomId(String(seatUser.userId)) === normalizeRoomId(targetUserId)) return true;
        }
        if (!targetUserId && targetName && targetName !== "User" && targetName !== "Guest") {
          if (seatUser.name && String(seatUser.name).trim().toLowerCase() === targetName.trim().toLowerCase()) return true;
        }
        return false;
      };

      const userSeat = state.seats.find((s) => isMatchingSeatUser(s.user));
      const isRoomOwnerLeaving = Boolean(
        state.hostUser && [state.hostUser.userId, state.hostUser.id, state.hostUser._id]
          .filter(Boolean).map(String).some(id => id === targetUserId || normalizeRoomId(id) === normalizeRoomId(targetUserId))
      );
      if (isExplicitLeave && isRoomOwnerLeaving) {
        const { closeWatchSessionForRoom } = await import('../services/roomWatch.service');
        await closeWatchSessionForRoom(roomId).catch((err: any) => console.warn('[RoomWatch] Close on owner exit failed:', err?.message));
      }

      if (!isExplicitLeave && userSeat) {
        // BUG #2 & BUG #4: App background / screen lock / momentary network drop grace period
        // Keep the user in their seat! Do NOT drop mic/seat immediately!
        console.log(`[VoiceRoom] User ${targetName} (${targetUserId}) disconnected unexpectedly while on seat #${userSeat.seatIndex + 1}. Starting 90s grace timer...`);
        const timerKey = `${roomId}:${targetUserId}`;
        if (disconnectGraceTimers.has(timerKey)) {
          clearTimeout(disconnectGraceTimers.get(timerKey)!);
        }
        const timer = setTimeout(async () => {
          console.log(`[VoiceRoom] Grace period expired for ${targetName} (${targetUserId}) in room ${roomId}. Checking current presence.`);
          try {
            await withRoomSeatLock(roomId, async () => {
            const currentState = await getVoiceRoomState(roomId);
            if (disconnectGraceTimers.get(timerKey) !== timer) {
              // A fast reconnect followed by another brief disconnect started
              // a newer grace period, or the user reconnected while this timer
              // callback was loading state.
              return;
            }
            const currentPresence = currentState.onlineUsers?.[targetUserId];
            if (currentPresence?.socketId) {
              const connectedSockets = await io.in(socketRoomChannel).fetchSockets();
              if (connectedSockets.some((roomSocket) => roomSocket.id === String(currentPresence.socketId))) {
                // A reconnect can race the timer callback after it has fired.
                // Keep the seat when that user is already back in the room.
                disconnectGraceTimers.delete(timerKey);
                return;
              }
            }
            if (disconnectGraceTimers.get(timerKey) !== timer) return;
            console.log(`[VoiceRoom] Grace period confirmed for ${targetName} (${targetUserId}) in room ${roomId}. Vacating seat.`);
            const vacated: number[] = [];
            currentState.seats = currentState.seats.map((s) => {
              if (isMatchingSeatUser(s.user)) {
                vacated.push(s.seatIndex);
                return { ...s, user: null, isMuted: true };
              }
              return s;
            });
            if (targetUserId && currentState.onlineUsers?.[targetUserId]) {
              delete currentState.onlineUsers[targetUserId];
            }
            if (targetUserId && currentState.stealthSockets?.[targetUserId]) {
              delete currentState.stealthSockets[targetUserId];
            }
            if (vacated.includes(0)) currentState.hostUser = null;
            await saveVoiceRoomState(currentState);
            if (vacated.length > 0 && targetUserId) {
              await redis.del(`user_seated_room:${targetUserId}`).catch(() => {});
            }
            if (disconnectGraceTimers.get(timerKey) === timer) {
              disconnectGraceTimers.delete(timerKey);
            }
            if (vacated.length > 0) {
              vacated.forEach((freedIdx) => {
                const seatPayload = {
                  roomId,
                  seatIndex: freedIdx,
                  user: null,
                  seats: currentState.seats,
                };
                io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:seat_updated", seatPayload);
              });
              if (targetUserId) {
                io.to(`user:${targetUserId}`).emit("voice_room:moved_to_audience", {
                  roomId,
                  targetUserId,
                  seatIndex: vacated[0],
                });
                io.to(`user:${targetUserId}`).emit("voice_room:force_mute", {
                  roomId,
                  targetUserId,
                  isMuted: true,
                });
              }
            }
            const uPayload = {
              roomId,
              eventId: `leave:${roomId}:${targetUserId}:${Date.now()}`,
              user: { userId: targetUserId, name: targetName },
              onlineCount: Object.keys(currentState.onlineUsers || {}).length,
              freedSeatIndices: vacated,
              seats: currentState.seats,
            };
            io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:user_left", uPayload);
            });
          } catch (err) {
            if (disconnectGraceTimers.get(timerKey) === timer) {
              disconnectGraceTimers.delete(timerKey);
            }
            console.error("[VoiceRoom] Grace timer expiration error:", err);
          }
        }, GRACE_PERIOD_MS);
        disconnectGraceTimers.set(timerKey, timer);
        return;
      }

      // Explicit leave (or unseated user) -> clear grace timer and vacate immediately
      const timerKey = `${roomId}:${targetUserId}`;
      if (disconnectGraceTimers.has(timerKey)) {
        clearTimeout(disconnectGraceTimers.get(timerKey)!);
        disconnectGraceTimers.delete(timerKey);
      }

      const isOwnerLeaving = Boolean(
        (targetUserId && normalizeRoomId(targetUserId) === roomId) ||
        (state.hostUser && isMatchingSeatUser(state.hostUser))
      );

      const vacatedIndices: number[] = [];
      state.seats = state.seats.map((s) => {
        if (isMatchingSeatUser(s.user) || (s.seatIndex === 0 && isOwnerLeaving)) {
          vacatedIndices.push(s.seatIndex);
          return { ...s, user: null, isMuted: true };
        }
        return s;
      });

      if (isOwnerLeaving) {
        state.hostUser = null;
      }

      // Preserve forced room mute locks (mutedUsers / mutedBy) across leave & rejoin.
      // A muted user stays muted until explicitly unmuted by an authorized moderator.

      await saveVoiceRoomState(state);
      if (vacatedIndices.length > 0 && targetUserId) {
        await redis.del(`user_seated_room:${targetUserId}`);
      }

      // Broadcast vacated seats to everyone in the room
      vacatedIndices.forEach((freedIdx) => {
        const seatPayload = {
          roomId,
          seatIndex: freedIdx,
          user: null,
          seats: state.seats,
        };
        io.to(socketRoomChannel).emit("voice_room:seat_updated", seatPayload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", seatPayload);
        }
      });

      const userLeftPayload = {
        roomId,
        eventId: `leave:${roomId}:${targetUserId}:${Date.now()}`,
        user: { userId: targetUserId, name: targetName },
        onlineCount: Object.keys(state.onlineUsers || {}).length,
        announcementSent: isExplicitLeave,
        freedSeatIndex: vacatedIndices.length > 0 ? vacatedIndices[0] : -1,
        freedSeatIndices: vacatedIndices,
        seats: state.seats,
      };

      io.to(getVoiceRoomChannels(roomId, rawRoomId)).emit("voice_room:user_left", userLeftPayload);
      if (isExplicitLeave && targetUserId) {
        redis.del(`voice_room_join_event:${roomId}:${targetUserId}`).catch(() => {});
      }
      if (roomId && targetUserId) {
        import('../services/rtcUsageAnalytics.service')
          .then(({ RtcUsageAnalyticsService }) =>
            RtcUsageAnalyticsService.recordLeave({ sessionId: `vr_${roomId}`, userId: String(targetUserId) })
          )
          .catch(() => {});
      }


      console.log(`[VoiceRoom] ${targetName} (${targetUserId}) left room ${roomId} - seats vacated: ${vacatedIndices.join(",")}`);
      });
    } catch (err: any) {
      console.error("[VoiceRoom] Leave cleanup error:", err);
    }
  };
  socket.on("voice_room:leave", (data?: any) => {
    return handleUserLeave(true, data);
  });
  socket.on("disconnect", () => handleUserLeave(false));

  // 9.1 Moderation: Remove User from Seat to Audience (User stays in room & can re-join later)
  socket.on("voice_room:kick_from_seat", async (data: { roomId: string; targetUserId: string; targetName?: string }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const requestedTargetUserId = String(data?.targetUserId || "").trim();
      if (!rawRoomId || !requestedTargetUserId) return;
      const roomId = normalizeRoomId(rawRoomId);

      const state = await getVoiceRoomState(roomId);
      const targetUserId = resolveRoomUserId(state, requestedTargetUserId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const actorIds = getSocketUserIds(socket);
      const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
      const isActorAdmin = (state.admins || []).some((id) => actorIds.includes(String(id)));
      const isActorOfficial = Boolean(actorCaps.canKick);
      if (!isActorOfficial && !isActorOwner && !isActorAdmin) {
        socket.emit("voice_room:error", { message: "Only room admins can remove users from seats" });
        return;
      }
      if (!state.seats.some((seat) => String(seat.user?.userId || "") === targetUserId)) {
        socket.emit("voice_room:error", { message: "That user is not currently seated in this room" });
        return;
      }
      if (!isActorOfficial && (await isProtectedRoomUserId(targetUserId, actorCaps.roomTargets))) {
        socket.emit("voice_room:error", { message: "Protected official power holders cannot be removed from seats" });
        return;
      }
      if (!isActorOfficial && isRoomOwnerTarget(state, roomId, targetUserId, actorCaps.doc)) {
        socket.emit("voice_room:error", { message: "Only official power holders can remove the room owner from the seat" });
        return;
      }
      let vacatedIdx = -1;
      state.seats = state.seats.map((s) => {
        if (s.user && (
          String(s.user.userId) === targetUserId ||
          String((s.user as any)._id) === targetUserId ||
          String((s.user as any).id) === targetUserId
        )) {
          vacatedIdx = s.seatIndex;
          return { ...s, user: null, isMuted: true };
        }
        return s;
      });

      if (vacatedIdx >= 0) {
        await saveVoiceRoomState(state);
        const socketRoomChannel = `voice_room_channel:${roomId}`;
        const seatPayload = {
          roomId,
          seatIndex: vacatedIdx,
          user: null,
          seats: state.seats,
        };
        io.to(socketRoomChannel).emit("voice_room:seat_updated", seatPayload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", seatPayload);
        }

        io.to(socketRoomChannel).emit("voice_room:moved_to_audience", {
          roomId,
          targetUserId,
          seatIndex: vacatedIdx,
        });
        io.to(socketRoomChannel).emit("voice_room:force_mute", { roomId, targetUserId, isMuted: true });

        io.to(socketRoomChannel).emit("voice_room:chat_message", {
          id: "sys-" + Date.now(),
          type: "system",
          text: `ÃƒÂ°Ã…Â¸Ã¢â‚¬â„¢Ã‚Âº ${data?.targetName || "User"} was moved to audience by Host/Admin.`,
          timestamp: Date.now(),
        });
      }
    } catch (err: any) {
      console.error("[VoiceRoom] Remove from seat error:", err);
    }
  });

  // 9.2 Moderation: Kick User from Room with 24 Hours Ban
  socket.on("voice_room:kick_user", async (data: { roomId: string; targetUserId: string; targetName?: string; ban24h?: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const requestedTargetUserId = String(data?.targetUserId || "").trim();
      if (!rawRoomId || !requestedTargetUserId) return;
      const roomId = normalizeRoomId(rawRoomId);

      const state = await getVoiceRoomState(roomId);
      const targetUserId = resolveRoomUserId(state, requestedTargetUserId);
      const actorCaps = await getActorOfficialCapabilities(socket, state, roomId, rawRoomId);
      const actorIds = getSocketUserIds(socket);
      const isActorOwner = await isRoomOwnerSocket(socket, roomId, rawRoomId);
      const isActorAdmin = (state.admins || []).some((id) => actorIds.includes(String(id)));
      const isActorOfficial = Boolean(actorCaps.canKick);
      if (!isActorOfficial && !isActorOwner && !isActorAdmin) {
        socket.emit("voice_room:error", { message: "Only room admins can kick users" });
        return;
      }
      if (!state.onlineUsers?.[targetUserId] && !state.seats.some((seat) => String(seat.user?.userId || "") === targetUserId)) {
        socket.emit("voice_room:error", { message: "That user is not currently in this room" });
        return;
      }
      if (!isActorOfficial && (await isProtectedRoomUserId(targetUserId, actorCaps.roomTargets))) {
        socket.emit("voice_room:error", { message: "Protected official power holders cannot be kicked from rooms" });
        return;
      }
      if (!isActorOfficial && isRoomOwnerTarget(state, roomId, targetUserId, actorCaps.doc)) {
        socket.emit("voice_room:error", { message: "Only official power holders can kick the room owner" });
        return;
      }

      // Save 24 Hours Ban in Redis (86400 seconds)
      await redis.set(`voice_room_ban24h:${roomId}:${targetUserId}`, Date.now() + 24 * 3600 * 1000, "EX", 86400);

      let vacatedIdx = -1;
      state.seats = state.seats.map((s) => {
        if (s.user && (
          String(s.user.userId) === targetUserId ||
          String((s.user as any)._id) === targetUserId ||
          String((s.user as any).id) === targetUserId
        )) {
          vacatedIdx = s.seatIndex;
          return { ...s, user: null, isMuted: true };
        }
        return s;
      });

      if (state.onlineUsers && state.onlineUsers[targetUserId]) {
        delete state.onlineUsers[targetUserId];
      }

      await saveVoiceRoomState(state);
      const socketRoomChannel = `voice_room_channel:${roomId}`;

      if (vacatedIdx >= 0) {
        const seatPayload = {
          roomId,
          seatIndex: vacatedIdx,
          user: null,
          seats: state.seats,
        };
        io.to(socketRoomChannel).emit("voice_room:seat_updated", seatPayload);
        if (rawRoomId !== roomId) {
          io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:seat_updated", seatPayload);
        }
      }

      // Notify room and target user that they are kicked with 24h ban
      io.to(socketRoomChannel).emit("voice_room:user_kicked", {
        roomId,
        targetUserId,
        targetName: data?.targetName || "User",
        ban24h: true,
        onlineCount: Object.keys(state.onlineUsers || {}).length,
        seats: state.seats,
      });
      io.to(socketRoomChannel).emit("voice_room:user_left", {
        roomId,
        user: { userId: targetUserId, name: data?.targetName || "User" },
        onlineCount: Object.keys(state.onlineUsers || {}).length,
        freedSeatIndex: vacatedIdx,
        seats: state.seats,
      });

      io.to(socketRoomChannel).emit("voice_room:chat_message", {
        id: "sys-" + Date.now(),
        type: "system",
        text: `ÃƒÂ°Ã…Â¸Ã…Â¡Ã‚Â« ${data?.targetName || "User"} was kicked out of the room by Admin (24 Hours Ban).`,
        timestamp: Date.now(),
      });

      console.log(`[VoiceRoom] User ${data?.targetName} (${targetUserId}) kicked from room ${roomId} with 24h ban`);
    } catch (err: any) {
      console.error("[VoiceRoom] Kick user 24h ban error:", err);
    }
  });

  // 10. Real-time Gift Send Handler
  socket.on("gift:send", async (data: any, callback?: (res: any) => void) => {
    try {
      const senderId = user?.id || (socket as any).userId;
      if (!senderId) {
        const errPayload = { requestId: data?.requestId, error: "Authentication required", code: "UNAUTHORIZED" };
        socket.emit("gift:failed", errPayload);
        if (typeof callback === "function") callback({ success: false, ...errPayload });
        return;
      }

      const result = await GiftService.sendGift(String(senderId), {
        ...data,
        roomId: data?.roomId || (socket as any).voiceRoomId,
      });

      socket.emit("gift:sent", result);
      if (typeof callback === "function") callback({ success: true, data: result });
    } catch (err: any) {
      const errPayload = {
        requestId: data?.requestId,
        error: err.message || "Failed to send gift",
        code: err.code || "GIFT_SEND_FAILED",
        availableDiamonds: err.availableDiamonds,
        requiredDiamonds: err.requiredDiamonds,
      };
      socket.emit("gift:failed", errPayload);
      if (typeof callback === "function") callback({ success: false, ...errPayload });
    }
  });

  // 11. Update Room Theme (Owner Only)
  socket.on("voice_room:update_theme", async (data: { roomId: string; themeId?: string; themeAsset?: any }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const authUserId = String((user as any)?.id || "").trim();
      const isGlobalManager = await isGlobalRoomManagerSocket(socket);
      const roomDocument: any = await Room.findOne({
        $or: [{ channelName: roomId }, { channelName: rawRoomId }],
      });
      const isOwner = Boolean(
        roomDocument &&
          (isGlobalManager || String(roomDocument.ownerId) === authUserId ||
            (user as any)?.role === "superAdmin" ||
            (user as any)?.role === "admin"),
      );

      if (!isOwner) {
        socket.emit("voice_room:error", {
          message: "Only the room owner is authorized to change the room theme",
          code: "NOT_ROOM_OWNER",
        });
        return;
      }
      const requestedThemeId = String(data.themeId || "").trim();
      const state = await getVoiceRoomState(roomId);
      const socketRoomChannel = `voice_room_channel:${roomId}`;

      if (!requestedThemeId || ["default", "none"].includes(requestedThemeId.toLowerCase())) {
        state.themeId = null;
        state.themeAsset = null;
        await saveVoiceRoomState(state);
        roomDocument.themeId = null;
        roomDocument.themeAsset = null;
        await roomDocument.save();
        io.to(socketRoomChannel).emit("voice_room:theme_updated", {
          themeId: null,
          themeAsset: null,
          updatedBy: authUserId,
        });
        return;
      }

      const isPreset = [
        "default",
        "cyber_neon",
        "royal_gold",
        "sakura_blossom",
        "galaxy_cosmos",
        "sunset_glow",
      ].includes(requestedThemeId.toLowerCase());

      if (isPreset) {
        state.themeId = requestedThemeId;
        state.themeAsset = (data as any)?.themeAsset || { id: requestedThemeId };
        await saveVoiceRoomState(state);
        roomDocument.themeId = state.themeId;
        roomDocument.themeAsset = state.themeAsset;
        await roomDocument.save();

        const payload = {
          themeId: state.themeId,
          themeAsset: state.themeAsset,
          updatedBy: authUserId,
        };
        io.to(socketRoomChannel).emit("voice_room:theme_updated", payload);
        console.log(`[VoiceRoom] Room ${roomId} preset theme updated to ${state.themeId} by owner ${authUserId}`);
        return;
      }

      const isValidMongoId = /^[0-9a-fA-F]{24}$/.test(requestedThemeId);
      const account: any = await User.findById(authUserId).select("storeInventory").lean();
      const now = Date.now();
      const owned = (account?.storeInventory || []).find(
        (entry: any) =>
          String(entry.itemId) === requestedThemeId &&
          (!entry.expiresAt || new Date(entry.expiresAt).getTime() > now),
      );
      const item: any = await StoreItem.findOne({
        $or: [
          ...(isValidMongoId ? [{ _id: requestedThemeId }] : []),
          { name: requestedThemeId },
        ],
      }).lean();

      if (!item || normalizeItemCategory(item.category) !== "Theme") {
        if ((data as any)?.themeAsset) {
          state.themeId = requestedThemeId;
          state.themeAsset = canonicalRoomAsset((data as any).themeAsset);
          await saveVoiceRoomState(state);
          roomDocument.themeId = state.themeId;
          roomDocument.themeAsset = state.themeAsset;
          await roomDocument.save();
          io.to(socketRoomChannel).emit("voice_room:theme_updated", {
            themeId: state.themeId,
            themeAsset: state.themeAsset,
            updatedBy: authUserId,
          });
          return;
        }

        socket.emit("voice_room:error", {
          message: "Selected theme is unavailable",
          code: "THEME_UNAVAILABLE",
        });
        return;
      }

      const themeLocation = String(item.metadata?.themeLocation || "STORE")
        .trim()
        .toUpperCase()
        .replace(/[ -]+/g, "_");
      const isFreeRoomToolTheme =
        Boolean(item.isActive) &&
        (item.metadata?.isFree === true || Number(item.price || 0) === 0) &&
        ["ROOM_TOOL", "BOTH"].includes(themeLocation);
      if (!owned && !isFreeRoomToolTheme && !isGlobalManager) {
        socket.emit("voice_room:error", {
          message: "Selected theme is neither free in Room Tools nor present in your active inventory",
          code: "THEME_NOT_OWNED",
        });
        return;
      }

      state.themeId = String(item._id);
      state.themeAsset = canonicalRoomAsset(item, owned?.expiresAt || null);
      await saveVoiceRoomState(state);
      roomDocument.themeId = state.themeId;
      roomDocument.themeAsset = state.themeAsset;
      await roomDocument.save();

      const payload = {
        themeId: state.themeId,
        themeAsset: state.themeAsset,
        updatedBy: authUserId,
      };

      io.to(socketRoomChannel).emit("voice_room:theme_updated", payload);
      console.log(`[VoiceRoom] Room ${roomId} theme updated to ${state.themeId} by owner ${authUserId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Update theme error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to update theme" });
    }
  });

  // 12. Update Seat Skin (Owner Only)
  socket.on("voice_room:update_seat_skin", async (data: { roomId: string; seatSkinId?: string; seatSkinAsset?: any }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const authUserId = String((user as any)?.id || "").trim();
      const isGlobalManager = await isGlobalRoomManagerSocket(socket);
      const roomDocument: any = await Room.findOne({
        $or: [{ channelName: roomId }, { channelName: rawRoomId }],
      });
      const isOwner = Boolean(
        roomDocument &&
          (isGlobalManager || String(roomDocument.ownerId) === authUserId ||
            (user as any)?.role === "superAdmin" ||
            (user as any)?.role === "admin"),
      );

      if (!isOwner) {
        socket.emit("voice_room:error", {
          message: "Only the room owner is authorized to change the seat skin",
          code: "NOT_ROOM_OWNER",
        });
        return;
      }
      const requestedSeatSkinId = String(data.seatSkinId || "").trim();
      const state = await getVoiceRoomState(roomId);
      const socketRoomChannel = `voice_room_channel:${roomId}`;

      if (!requestedSeatSkinId || ["default", "none"].includes(requestedSeatSkinId.toLowerCase())) {
        state.seatSkinId = null;
        state.seatSkinAsset = null;
        await saveVoiceRoomState(state);
        roomDocument.seatSkinId = null;
        roomDocument.seatSkinAsset = null;
        await roomDocument.save();
        io.to(socketRoomChannel).emit("voice_room:seat_skin_updated", {
          seatSkinId: null,
          seatSkinAsset: null,
          updatedBy: authUserId,
        });
        console.log(`[VoiceRoom] Room ${roomId} seat skin reset to default by owner ${authUserId}`);
        return;
      }

      const account: any = await User.findById(authUserId).select("storeInventory").lean();
      const now = Date.now();
      const owned = (account?.storeInventory || []).find(
        (entry: any) =>
          String(entry.itemId) === requestedSeatSkinId &&
          (!entry.expiresAt || new Date(entry.expiresAt).getTime() > now),
      );

      const isValidMongoId = /^[0-9a-fA-F]{24}$/.test(requestedSeatSkinId);
      const item: any = await StoreItem.findOne({
        $or: [
          ...(isValidMongoId ? [{ _id: requestedSeatSkinId }] : []),
          { name: requestedSeatSkinId },
          { "metadata.seatSkinType": requestedSeatSkinId },
        ],
        isActive: true,
      }).lean();

      const isPreset = [
        "preset_default",
        "default",
        "golden_throne",
        "cyber_pod",
        "lotus_throne",
        "phoenix_fire",
        "mermaid_pearl",
      ].includes(requestedSeatSkinId.toLowerCase());

      const isFreeRoomToolSeatSkin =
        item &&
        (item.metadata?.isFree === true ||
          Number(item.price || 0) === 0 ||
          ["ROOM_TOOL", "BOTH"].includes(
            String(
              item.metadata?.seatSkinLocation ||
              item.metadata?.themeLocation ||
              item.metadata?.location ||
              ""
            ).toUpperCase()
          ));

      if (!owned && !isPreset && !isFreeRoomToolSeatSkin && !isGlobalManager) {
        socket.emit("voice_room:error", {
          message: "Selected seat skin is not in your active inventory",
          code: "SEAT_SKIN_NOT_OWNED",
        });
        return;
      }

      state.seatSkinId = item ? String(item._id) : requestedSeatSkinId;
      state.seatSkinAsset = item
        ? canonicalRoomAsset(item, owned?.expiresAt || null)
        : data.seatSkinAsset || { id: requestedSeatSkinId, name: requestedSeatSkinId };

      await saveVoiceRoomState(state);
      roomDocument.seatSkinId = state.seatSkinId;
      roomDocument.seatSkinAsset = state.seatSkinAsset;
      await roomDocument.save();

      const payload = {
        seatSkinId: state.seatSkinId,
        seatSkinAsset: state.seatSkinAsset,
        updatedBy: authUserId,
      };

      io.to(socketRoomChannel).emit("voice_room:seat_skin_updated", payload);
      console.log(`[VoiceRoom] Room ${roomId} seat skin updated to ${state.seatSkinId} by owner ${authUserId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Update seat skin error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to update seat skin" });
    }
  });

  // 16. Update / Toggle Seat Charm (Flower ÃƒÂ°Ã…Â¸Ã…â€™Ã‚Â¸) Visibility from Room Tools
  socket.on("voice_room:update_seat_charm", async (data: { roomId: string; showSeatCharm: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;

      const canonicalId = normalizeRoomId(rawRoomId);
      const authUserId = (socket as any).userId || (socket as any).user?.id || (socket as any).user?._id;
      const socketRoomChannel = `room_${canonicalId}`;

      const state = await getVoiceRoomState(canonicalId);
      state.showSeatCharm = Boolean(data.showSeatCharm);
      await saveVoiceRoomState(state);

      try {
        await Room.updateOne(
          { $or: [{ channelName: canonicalId }, { channelName: rawRoomId }] },
          { showSeatCharm: state.showSeatCharm }
        );
      } catch (dbErr) {
        console.warn(`[VoiceRoom] Room ${rawRoomId} showSeatCharm Mongo update warning:`, dbErr);
      }

      const payload = {
        showSeatCharm: state.showSeatCharm,
        updatedBy: authUserId,
      };

      io.to(socketRoomChannel).emit("voice_room:seat_charm_updated", payload);
      console.log(`[VoiceRoom] Room ${rawRoomId} seat charm toggled to ${state.showSeatCharm} by ${authUserId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Update seat charm error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to update seat charm" });
    }
  });

  // Room Calculator (Charm Activity) Sockets
  socket.on("room:calculator:start", async (data: { roomId: string; theme: string; durationMins: number }, ack?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const { RoomCalculatorService } = await import('../services/roomCalculator.service');
      const state = await RoomCalculatorService.startCalculator(
        rawRoomId,
        user,
        data.theme,
        Number(data.durationMins) || 10,
        io
      );
      if (typeof ack === 'function') ack({ success: true, data: state });
    } catch (err: any) {
      if (typeof ack === 'function') ack({ success: false, message: err?.message || 'Failed to start calculator' });
      else socket.emit("voice_room:error", { message: err?.message });
    }
  });

  socket.on("room:calculator:end", async (data: { roomId: string }, ack?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const { RoomCalculatorService } = await import('../services/roomCalculator.service');
      const state = await RoomCalculatorService.endCalculator(rawRoomId, user, io);
      if (typeof ack === 'function') ack({ success: true, data: state });
    } catch (err: any) {
      if (typeof ack === 'function') ack({ success: false, message: err?.message || 'Failed to end calculator' });
      else socket.emit("voice_room:error", { message: err?.message });
    }
  });

  socket.on("room:calculator:get", async (data: { roomId: string }, ack?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const { RoomCalculatorService } = await import('../services/roomCalculator.service');
      const state = await RoomCalculatorService.getCalculator(rawRoomId);
      if (typeof ack === 'function') ack({ success: true, data: state });
    } catch (err: any) {
      if (typeof ack === 'function') ack({ success: false, message: err?.message || 'Failed to get calculator' });
    }
  });

  socket.on('voice_room:update_seat_count', async (data: { roomId: string; seatCount: number }, ack?: (result: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || '').trim();
      const roomId = normalizeRoomId(rawRoomId);
      const count = validateRoomSeatCount(data?.seatCount);
      if (!roomId || (!socket.rooms.has(`voice_room_channel:${roomId}`) && !socket.rooms.has(`voice_room_channel:${rawRoomId}`))) throw new Error('Join the room first');
      await withRoomSeatLock(roomId, async () => {
        const state = await getVoiceRoomState(roomId);
        if (!await canModerateRoom(socket, state, roomId, rawRoomId)) throw new Error('Only the room owner or an authorized moderator can change the layout');
        const next = resizeRoomSeats(state, count);
        await Room.updateOne({ channelName: { $in: [roomId, rawRoomId] } }, { $set: { seatCount: count } });
        await saveVoiceRoomState(next);
        const payload = { roomId, seatCount: count, seats: next.seats };
        io.to(`voice_room_channel:${roomId}`).to(`voice_room_channel:${rawRoomId}`).emit('voice_room:seat_updated', payload);
        ack?.({ success: true, ...payload });
      });
    } catch (error: any) {
      if (ack) ack({ success: false, message: error.message });
      else socket.emit('voice_room:error', { message: error.message });
    }
  });

  // 17. Update Room Details (DP / Title / About) (Owner Only)
  socket.on("voice_room:update_details", async (data: { roomId: string; coverImage?: string; title?: string; about?: string; seatCount?: number; isLocked?: boolean; mode?: string; hasPin?: boolean }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = normalizeRoomId(rawRoomId);

      let roomDocument: any = await Room.findOne({
        $or: [{ channelName: roomId }, { channelName: rawRoomId }],
      });

      const authUserDbId = String((user as any)?.id || (user as any)?._id || "").trim();
      const authUserNumId = String(user?.userId || "").trim();
      const isGlobalManager = await isGlobalRoomManagerSocket(socket);

      const isOwner = Boolean(
        isGlobalManager ||
        (roomDocument?.ownerId && (
          String(roomDocument.ownerId) === authUserDbId ||
          (authUserNumId && String(roomDocument.ownerId) === authUserNumId)
        )) ||
        (roomDocument?.channelName && (
          normalizeRoomId(String(roomDocument.channelName)) === normalizeRoomId(authUserNumId) ||
          String(roomDocument.channelName) === authUserNumId
        )) ||
        (authUserNumId && (
          normalizeRoomId(roomId) === normalizeRoomId(authUserNumId) ||
          normalizeRoomId(rawRoomId) === normalizeRoomId(authUserNumId)
        ))
      );

      if (!isOwner) {
        socket.emit("voice_room:error", {
          message: "Only the room owner is authorized to update room details",
          code: "NOT_ROOM_OWNER",
        });
        return;
      }

      if (!roomDocument) {
        try {
          const ownerId = (user as any)?.id || (user as any)?._id;
          const existingOwnerRoom = await Room.findOne({ ownerId, isActive: true });
          if (existingOwnerRoom) {
            roomDocument = existingOwnerRoom;
          } else {
            const generatedRoomId = await getNextRoomId();
            roomDocument = await Room.create({
              title: data.title || `Voice Room #${generatedRoomId}`,
              channelName: generatedRoomId,
              ownerId,
              coverImage: data.coverImage || "",
              about: data.about || "",
              seatCount: data.seatCount || 8,
              isActive: true,
            });
          }
        } catch (createErr) {
          console.warn("[VoiceRoom] Auto-create roomDocument warning:", createErr);
        }
      }

      await withRoomSeatLock(roomId, async () => {
      const state = await getVoiceRoomState(roomId);
      if (data.coverImage) {
        state.coverImage = data.coverImage;
        if (roomDocument) roomDocument.coverImage = data.coverImage;
      }
      if (data.title) {
        state.title = data.title;
        if (roomDocument) roomDocument.title = data.title;
      }
      if (typeof data.about === "string") {
        state.about = data.about;
        if (roomDocument) (roomDocument as any).about = data.about;
      }
      if (data.seatCount) {
        Object.assign(state, resizeRoomSeats(state, data.seatCount));
        if (roomDocument) (roomDocument as any).seatCount = data.seatCount;
      }
      if (data.isLocked === true && !roomDocument?.isLocked) {
        socket.emit('voice_room:error', { message: 'Set a room PIN through room settings before locking.' });
        return;
      }
      if (data.isLocked === false && roomDocument?.isLocked) {
        socket.emit('voice_room:error', { message: 'Use the room unlock control to remove the PIN.' });
        return;
      }
      state.isLocked = Boolean(roomDocument?.isLocked);
      state.mode = state.isLocked ? 'Private (PIN)' : 'Public';
      state.hasPin = state.isLocked;
      if (roomDocument) roomDocument.mode = state.mode;

      await saveVoiceRoomState(state);
      if (roomDocument) await roomDocument.save();

      const socketRoomChannel = `voice_room_channel:${roomId}`;
      const payload = {
        roomId,
        coverImage: state.coverImage,
        title: state.title,
        about: state.about,
        seatCount: state.seatCount,
        seats: state.seats,
        isLocked: Boolean(state.isLocked),
        mode: state.mode || (state.isLocked ? "Private (PIN)" : "Public"),
        hasPin: Boolean(state.hasPin),
        updatedBy: authUserDbId,
      };

      io.to(socketRoomChannel).emit("voice_room:details_updated", payload);
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:details_updated", payload);
      }

      });
      console.log(`[VoiceRoom] Room ${roomId} details updated (coverImage=${Boolean(data.coverImage)}) by owner ${authUserDbId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Update room details error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to update room details" });
    }
  });

  // 17b. Ban / Terminate Room (Global Room Manager & SuperAdmin exclusive)
  socket.on("voice_room:ban_room", async (data: { roomId: string; reason?: string }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = normalizeRoomId(rawRoomId);

      const roleStr = String((user as any)?.role || '');
      const isGlobalManager = await isGlobalRoomManagerSocket(socket);
      const userPowers = await getUserOfficialPowers(String((user as any)?.userId || (user as any)?._id || (user as any)?.id || ''));
      const specialIdVal = String(
        (data as any)?.specialId ||
        (user as any)?.specialCode ||
        (user as any)?.specialId ||
        (user as any)?.employeeCode ||
        ''
      ).trim();
      const hasSpecialId = Boolean(specialIdVal || (user as any)?.isSpecialId);
      const canBanRoom = Boolean(isGlobalManager || userPowers?.canBanRoom);

      if (!canBanRoom) {
        socket.emit("voice_room:error", {
          message: "Aapke paas room ban karne ka official power nahi hai. (Unauthorized to ban room)",
          code: "UNAUTHORIZED_ROOM_BAN",
        });
        return;
      }

      const banReason = data?.reason || "This voice room has been officially terminated & banned by platform administration.";
      const bannerIdentity = (user as any)?.name || String((user as any)?.userId || 'Official Moderator');
      const bannerRole = roleStr || (hasSpecialId ? 'Special ID Moderator' : 'Admin');
      const bannerSpecialId = specialIdVal || String((user as any)?.userId || 'Special ID');

      // 1. Mark Room as banned & inactive in MongoDB
      await Room.updateMany(
        {
          $or: [
            { channelName: roomId },
            { channelName: rawRoomId },
            ...(mongoose.Types.ObjectId.isValid(rawRoomId) ? [{ _id: rawRoomId }] : [])
          ]
        },
        {
          $set: {
            isActive: false,
            isLocked: true,
            isPinned: false,
            isBanned: true,
            bannedAt: new Date(),
            bannedBy: bannerIdentity,
            bannedByRole: bannerRole,
            bannedBySpecialId: bannerSpecialId,
            banReason: banReason,
          }
        }
      );

      // 2. Set 7-day ban flag in Redis
      await redis.set(`voice_room_ban7d:${roomId}`, '1', 'EX', 7 * 86400);

      // 3. Force-leave all sockets in this room channel
      const socketRoomChannel = `voice_room_channel:${roomId}`;
      io.to(socketRoomChannel).emit("voice_room:force_leave", {
        reason: banReason,
        code: "ROOM_TERMINATED_BY_ADMIN",
      });
      if (rawRoomId !== roomId) {
        io.to(`voice_room_channel:${rawRoomId}`).emit("voice_room:force_leave", {
          reason: banReason,
          code: "ROOM_TERMINATED_BY_ADMIN",
        });
      }
      io.to(`room:${roomId}`).emit("roomClosed", { channelName: roomId, reason: banReason });

      // 4. Remove active Redis room state
      await redis.del(`voice_room:${roomId}`);
      if (rawRoomId !== roomId) await redis.del(`voice_room:${rawRoomId}`);

      socket.emit("voice_room:room_banned", {
        success: true,
        roomId,
        message: `Room #${roomId} successfully banned & terminated.`,
      });
      console.log(`[VoiceRoom] Room ${roomId} terminated and banned by ${user?.name || (user as any)?.userId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Ban room error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to ban room" });
    }
  });

  // 17c. Ban / Block User Globally (Official Power canBanUser, Global Room Manager, or Admin)
  socket.on("voice_room:ban_user", async (data: { roomId?: string; targetUserId: string | number; reason?: string }) => {
    try {
      const targetIdentifier = String(data?.targetUserId || '').trim();
      if (!targetIdentifier) return;

      const roleStr = String((user as any)?.role || '');
      const isGlobalManager = await isGlobalRoomManagerSocket(socket);
      const userPowers = await getUserOfficialPowers(String((user as any)?.userId || (user as any)?._id || (user as any)?.id || ''));
      const canBanUser = Boolean(isGlobalManager || userPowers?.canBanUser);

      if (!canBanUser) {
        socket.emit("voice_room:error", {
          message: "Aapke paas user ban karne ka official power nahi hai. (Unauthorized to ban user)",
          code: "UNAUTHORIZED_USER_BAN",
        });
        return;
      }

      // Find target user
      const targetQuery: any[] = [];
      if (/^\d+$/.test(targetIdentifier) && Number.isSafeInteger(Number(targetIdentifier))) {
        targetQuery.push({ userId: Number(targetIdentifier) });
      }
      if (Types.ObjectId.isValid(targetIdentifier)) {
        targetQuery.push({ _id: targetIdentifier });
      }

      const targetDoc = await User.findOne({ $or: targetQuery, isDeleted: false });
      if (!targetDoc) {
        socket.emit("voice_room:error", { message: "Target user not found" });
        return;
      }

      if (['owner', 'superAdmin'].includes(String(targetDoc.role || ''))) {
        socket.emit("voice_room:error", { message: "Cannot ban platform owners or administrators." });
        return;
      }

      const banReason = data?.reason || "Globally banned by Official Room Manager.";

      // 1. Mark as blocked in User model
      targetDoc.isBlocked = true;
      targetDoc.status = 'Blocked';
      await targetDoc.save();

      // 2. Set 30-day block key in Redis
      await redis.set(`user_blocked:${targetDoc._id}`, '1', 'EX', 30 * 86400);
      await redis.set(`user_blocked:${targetDoc.userId}`, '1', 'EX', 30 * 86400);

      // 3. Eject target user from current room channel if roomId provided
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (rawRoomId) {
        const roomId = normalizeRoomId(rawRoomId);
        const socketRoomChannel = `voice_room_channel:${roomId}`;

        // Notify room
        io.to(socketRoomChannel).emit("voice_room:user_banned_broadcast", {
          targetUserId: targetDoc.userId,
          targetName: targetDoc.name,
          reason: banReason,
          bannedBy: (user as any)?.name || (user as any)?.userId,
        });

        // Remove from room state if seated or in audience
        const state = await getVoiceRoomState(roomId);
        if (state) {
          state.seats = (state.seats || []).map((seat: any) => {
            const sUid = String(seat?.user?.userId || '');
            if (sUid === String(targetDoc.userId) || sUid === String(targetDoc._id)) {
              return { ...seat, user: null, isMuted: false };
            }
            return seat;
          });
          if (state.onlineUsers) {
            Object.keys(state.onlineUsers).forEach((key) => {
              const u = state.onlineUsers[key];
              if (String(u?.userId) === String(targetDoc.userId) || String(u?.userId) === String(targetDoc._id)) {
                delete state.onlineUsers[key];
              }
            });
          }
          await saveVoiceRoomState(state);
          io.to(socketRoomChannel).emit("voice_room:state", state);
        }
      }

      // 4. Force disconnect target user across all sockets
      io.emit("auth:force_logout", {
        userId: targetDoc.userId,
        reason: banReason,
      });

      socket.emit("voice_room:user_banned", {
        success: true,
        targetUserId: targetDoc.userId,
        message: `User ${targetDoc.name} (#${targetDoc.userId}) has been officially banned and blocked.`,
      });
      console.log(`[VoiceRoom] User ${targetDoc.userId} globally banned by ${user?.name || (user as any)?.userId}`);
    } catch (err: any) {
      console.error("[VoiceRoom] Ban user error:", err);
      socket.emit("voice_room:error", { message: err?.message || "Failed to ban user" });
    }
  });

  // 18. Mic Heartbeat for On-Mic Tasks
  socket.on("voice_room:mic_heartbeat", async (data: { roomId: string; minutes?: number }) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const roomId = normalizeRoomId(rawRoomId);
      const authUserId = String((user as any)?.id || (user as any)?._id || (socket as any).userId || "").trim();
      if (!authUserId) return;

      const mins = Math.max(1, Math.min(60, Number(data?.minutes) || 1));
      await RoomTaskService.recordMicDuration(roomId, authUserId, mins);
    } catch (err) {
      console.warn("[VoiceRoom] Mic heartbeat error:", err);
    }
  });

  // 19. Task Claim Socket Handler
  socket.on("voice_room:task_claim", async (data: { roomId: string; taskId: string }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const taskId = String(data?.taskId || "").trim();
      const authUserId = String((user as any)?.id || (user as any)?._id || (socket as any).userId || "").trim();

      if (!rawRoomId || !taskId || !authUserId) {
        if (typeof callback === "function") callback({ success: false, message: "Missing required parameters" });
        return;
      }

      const roomId = normalizeRoomId(rawRoomId);
      const result = await RoomTaskService.claimTaskReward(roomId, authUserId, taskId);

      socket.emit("voice_room:task_claimed", {
        roomId,
        ...result,
      });

      if (typeof callback === "function") callback({ success: true, data: result });
    } catch (err: any) {
      console.error("[VoiceRoom] Task claim error:", err);
      if (typeof callback === "function") callback({ success: false, message: err?.message || "Failed to claim task reward" });
      socket.emit("voice_room:error", { message: err?.message || "Failed to claim task reward" });
    }
  });

  // Room PK: Audience Vote
  socket.on("room_pk:vote", async (data: { roomId: string; side: number }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      const side = Number(data?.side);
      if (!rawRoomId || (side !== 0 && side !== 1)) {
        if (typeof callback === "function") callback({ success: false, message: "Invalid parameters" });
        return;
      }
      const { votePK } = await import("../services/roomPk.service");
      const result = await votePK(rawRoomId, side, user);
      if (typeof callback === "function") callback({ success: true, data: result });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message || "Failed to vote" });
      socket.emit("voice_room:error", { message: err?.message || "Failed to vote" });
    }
  });

  // Room PK: Cancel by Host
  socket.on("room_pk:cancel", async (data: { roomId: string; matchId?: string }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { currentPK, respondPK } = await import("../services/roomPk.service");
      const current = await currentPK(rawRoomId);
      if (current?.id) {
        await respondPK(current.id, rawRoomId, 'cancel', user);
        if (typeof callback === "function") callback({ success: true });
      }
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // ===================== YOUTUBE WATCH TOGETHER =====================
  // Join / Request Sync
  socket.on("roomWatch:requestSync", async (data: { roomId: string }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { getWatchSession } = await import("../services/roomWatch.service");
      const session = await getWatchSession(rawRoomId);
      socket.emit("roomWatch:syncState", session);
      if (typeof callback === "function") callback({ success: true, session });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Select Video (Host / Admin)
  socket.on("roomWatch:selectVideo", async (data: { roomId: string; videoData: any }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { selectVideo } = await import("../services/roomWatch.service");
      const session = await selectVideo(rawRoomId, data.videoData, user);
      if (typeof callback === "function") callback({ success: true, session });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Play Video (Host / Admin)
  socket.on("roomWatch:play", async (data: { roomId: string; currentTime?: number }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { updatePlayback } = await import("../services/roomWatch.service");
      const res = await updatePlayback(rawRoomId, { action: "play", currentTime: data.currentTime }, user);
      if (typeof callback === "function") callback({ success: true, data: res });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Pause Video (Host / Admin)
  socket.on("roomWatch:pause", async (data: { roomId: string; currentTime?: number }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { updatePlayback } = await import("../services/roomWatch.service");
      const res = await updatePlayback(rawRoomId, { action: "pause", currentTime: data.currentTime }, user);
      if (typeof callback === "function") callback({ success: true, data: res });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Seek Video (Host / Admin)
  socket.on("roomWatch:seek", async (data: { roomId: string; currentTime: number }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { updatePlayback } = await import("../services/roomWatch.service");
      const res = await updatePlayback(rawRoomId, { action: "seek", currentTime: data.currentTime }, user);
      if (typeof callback === "function") callback({ success: true, data: res });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Close Watch Session (Host / Admin)
  socket.on("roomWatch:close", async (data: { roomId: string }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { closeWatchSession } = await import("../services/roomWatch.service");
      const res = await closeWatchSession(rawRoomId, user);
      if (typeof callback === "function") callback({ success: true, data: res });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Add to Queue
  socket.on("roomWatch:addToQueue", async (data: { roomId: string; videoData: any }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { addToQueue } = await import("../services/roomWatch.service");
      const queue = await addToQueue(rawRoomId, data.videoData, user);
      if (typeof callback === "function") callback({ success: true, queue });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });

  // Remove from Queue (Host / Admin)
  socket.on("roomWatch:removeFromQueue", async (data: { roomId: string; videoId: string }, callback?: (res: any) => void) => {
    try {
      const rawRoomId = String(data?.roomId || (socket as any).voiceRawRoomId || (socket as any).voiceRoomId || "").trim();
      if (!rawRoomId) return;
      const { removeFromQueue } = await import("../services/roomWatch.service");
      const queue = await removeFromQueue(rawRoomId, data.videoId, user);
      if (typeof callback === "function") callback({ success: true, queue });
    } catch (err: any) {
      if (typeof callback === "function") callback({ success: false, message: err?.message });
    }
  });
};

export const syncUserPresenceInActiveVoiceRooms = async (
  targetUserId: string,
  ghostSettings?: { stealthEnabled?: boolean; hideEntryAndFrame?: boolean },
): Promise<void> => {
  const cleanId = String(targetUserId || '').trim();
  if (!cleanId) return;
  try {
    const { getIOOptional } = await import('./index');
    const ioInstance = getIOOptional();
    const keys = await redis.keys('voice_room_state:*');
    for (const key of keys) {
      const raw = await redis.get(key);
      if (!raw) continue;
      const state: VoiceRoomState = JSON.parse(raw);
      const roomId = normalizeRoomId(state.roomId);
      const roomChannel = `voice_room_channel:${roomId}`;
      let changed = false;

      if (ghostSettings?.stealthEnabled && state.onlineUsers && state.onlineUsers[cleanId]) {
        delete state.onlineUsers[cleanId];
        changed = true;
      }

      if (Array.isArray(state.seats)) {
        state.seats = state.seats.map((seat) => {
          if (seat?.user && String(seat.user.userId) === cleanId && ghostSettings?.hideEntryAndFrame) {
            changed = true;
            return {
              ...seat,
              user: {
                ...seat.user,
                equippedFrame: null,
                equippedFrameAsset: null,
                frameId: null,
                equippedAvatarFrame: null,
                equippedEntry: null,
                equippedEntryAsset: null,
                equippedEntryEffect: null,
                equippedVipId: null,
                equippedSvipId: null,
                isSvip: false,
                svipLevel: null,
              },
            };
          }
          return seat;
        });
      }

      if (changed) {
        await saveVoiceRoomState(state);
        ioInstance?.to(roomChannel).emit('voice_room:presence_sync', {
          roomId,
          onlineCount: Object.keys(state.onlineUsers || {}).length,
          onlineUsers: Object.values(state.onlineUsers || {}),
          seats: state.seats,
        });
      }
    }
  } catch (err: any) {
    console.warn('[syncUserPresenceInActiveVoiceRooms] Warning:', err?.message);
  }
};
