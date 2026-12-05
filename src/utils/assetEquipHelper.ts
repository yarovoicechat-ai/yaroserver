import mongoose from 'mongoose';
import { Room } from '../models/room.model';
import { User } from '../models/user.model';
import redis from '../configs/redisConfig';
import { normalizeStoreCategory, buildCanonicalAsset, syncStoreVipPackage } from '../controllers/storeController';
import { IdentityResolverService } from '../services/identityResolver.service';
import { VipService } from '../services/vip.service';
import { roomUserCosmetics } from './roomUserCosmetics';

export interface GrantedAssetNotificationItem {
  assetId: string;
  uniqueId: string;
  name: string;
  category: string;
  imageUrl: string;
  animationUrl: string;
  durationDays: number;
  expiresAt: Date | null;
  autoEquip: boolean;
}

/**
 * Canonical category normalization covering all store & reward categories
 */
export function resolveCanonicalCategory(rawCategory: string = ''): string {
  const norm = normalizeStoreCategory(rawCategory);
  const lower = String(rawCategory || '').trim().toLowerCase();
  if (['medal', 'medals', 'badge', 'badges'].includes(lower)) return 'Badge';
  if (['vehicle', 'vehicles', 'car', 'cars'].includes(lower)) return 'Vehicle';
  if (['profile border', 'profile borders', 'profile card', 'profile cards'].includes(lower)) return 'Profile Border';
  if (['room card', 'room cards', 'theme', 'themes', 'room theme'].includes(lower)) return 'Theme';
  if (['name effect', 'name effects', 'tag', 'tags'].includes(lower)) return 'Tag';
  return norm;
}

/**
 * Build MongoDB $set fields and VIP slugs to automatically activate any asset category
 * when admin ticks Auto-Equip / Auto-Active.
 */
export async function buildAutoEquipUpdateForAsset(
  asset: any,
  expiresAt: Date | null,
  autoEquip: boolean
): Promise<{
  setFields: Record<string, any>;
  vipSlugToAdd: string | null;
  isRoomTheme: boolean;
  roomThemeAssetPayload: Record<string, any> | null;
}> {
  const setFields: Record<string, any> = {};
  let vipSlugToAdd: string | null = null;
  let isRoomTheme = false;
  let roomThemeAssetPayload: Record<string, any> | null = null;

  const rawCategory = String(asset?.category || '');
  const cat = resolveCanonicalCategory(rawCategory);
  const imgUrl = asset?.imageUrl || asset?.image || asset?.icon || '';
  const animUrl =
    asset?.animationUrl ||
    asset?.metadata?.animationUrl ||
    (/\.(svga|gif|webp|mp4|webm)(?:[?#]|$)/i.test(String(imgUrl)) ? imgUrl : '');

  // VIP / King of Kings always syncs VIP package metadata
  if (rawCategory === 'VIP' || rawCategory === 'King of Kings' || rawCategory === 'SVIP') {
    const vipPackage = await syncStoreVipPackage(asset);
    if (vipPackage) {
      vipSlugToAdd = vipPackage.slug;
      if (autoEquip) {
        setFields.equippedVipId = vipPackage.slug;
        setFields.equippedVipExpiresAt = expiresAt;
      }
    }
  }

  if (!autoEquip) {
    return { setFields, vipSlugToAdd, isRoomTheme, roomThemeAssetPayload };
  }

  if (cat === 'Frames') {
    setFields.equippedFrame = asset.name;
    setFields.equippedFrameAsset = {
      id: String(asset._id || ''),
      itemId: String(asset._id || ''),
      name: asset.name,
      imageUrl: imgUrl,
      animationUrl: animUrl,
      previewColor: asset.previewColor || '#8B5CF6',
      expiresAt,
    };
  } else if (cat === 'Entrance') {
    setFields.equippedEntrance = asset.name;
    setFields.equippedEntranceAsset = buildCanonicalAsset(asset, expiresAt);
  } else if (cat === 'Entry') {
    setFields.equippedEntry = asset.name;
    setFields.equippedEntryAsset = {
      id: String(asset._id || ''),
      itemId: String(asset._id || ''),
      name: asset.name,
      imageUrl: imgUrl,
      animationUrl: animUrl,
      metadata: asset.metadata || {},
      expiresAt,
    };
  } else if (cat === 'Chat Bubble') {
    setFields.equippedChatBubble = asset.name;
    setFields.equippedChatBubbleAsset = {
      id: String(asset._id || ''),
      itemId: String(asset._id || ''),
      name: asset.name,
      textColor: asset.metadata?.textColor || '#FEF3C7',
      borderColor: asset.metadata?.borderColor || asset.previewColor || '#F59E0B',
      bgColors: asset.bgColors || ['#78350F', '#B45309', '#D97706'],
      previewColor: asset.previewColor || '#F59E0B',
      imageUrl: imgUrl,
      animationUrl: animUrl,
      expiresAt,
    };
  } else if (cat === 'Badge') {
    const canonical = buildCanonicalAsset(asset, expiresAt);
    setFields.equippedBadge = asset.name;
    setFields.equippedBadgeAsset = canonical;
    setFields.equippedBadges = [canonical];
  } else if (cat === 'Tag') {
    setFields.equippedTag = asset.name;
    setFields.equippedTagAsset = buildCanonicalAsset(asset, expiresAt);
    setFields.equippedEntryTag = asset.metadata?.tagText || asset.badgeText || asset.name;
  } else if (cat === 'Mic Wave') {
    setFields.equippedMicWave = asset.name;
  } else if (cat === 'Tassel') {
    setFields.equippedTassel = asset.name;
    setFields.equippedTasselAsset = {
      id: String(asset._id || ''),
      itemId: String(asset._id || ''),
      name: asset.name,
      imageUrl: imgUrl,
      animationUrl: animUrl,
      expiresAt,
    };
  } else if (cat === 'Vehicle') {
    setFields.equippedVehicle = asset.name;
    setFields.equippedVehicleAsset = buildCanonicalAsset(asset, expiresAt);
  } else if (cat === 'Profile Border') {
    setFields.equippedProfileBorder = asset.name;
    setFields.equippedProfileBorderAsset = buildCanonicalAsset(asset, expiresAt);
  } else if (cat === 'Theme') {
    setFields.equippedRoomTheme = asset._id ? String(asset._id) : asset.name;
    isRoomTheme = true;
    roomThemeAssetPayload = {
      id: String(asset._id || ''),
      itemId: String(asset._id || ''),
      name: asset.name,
      category: asset.category || 'Theme',
      imageUrl: imgUrl,
      coverImage: imgUrl || asset.metadata?.coverImage || '',
      animationUrl: animUrl,
      previewColor: asset.previewColor || asset.metadata?.previewColor || '#8B5CF6',
      bgColors: asset.bgColors || asset.metadata?.bgColors || [],
      metadata: asset.metadata || {},
      expiresAt,
    };
  }

  return { setFields, vipSlugToAdd, isRoomTheme, roomThemeAssetPayload };
}

/**
 * If a Room Theme was granted with autoEquip = true (or equipped from My Items),
 * also activate it on the recipient's owned Voice Rooms in BOTH MongoDB and live Redis cache
 * so it immediately appears full-screen when they enter their room!
 */
export async function applyAutoEquipRoomThemeForUsers(
  userObjectIds: Array<mongoose.Types.ObjectId | string>,
  themeId: string,
  roomThemeAssetPayload: Record<string, any> | null
): Promise<void> {
  if (!userObjectIds.length) return;
  try {
    await Room.updateMany(
      { ownerId: { $in: userObjectIds } },
      { $set: { themeId, themeAsset: roomThemeAssetPayload } }
    );
    const affectedRooms = await Room.find({ ownerId: { $in: userObjectIds } })
      .select('channelName')
      .lean();
    for (const r of affectedRooms) {
      const ch = String((r as any)?.channelName || '').trim().replace(/^room_/, '');
      if (!ch) continue;
      const key = `voice_room:${ch}`;
      try {
        const raw = await redis.get(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          parsed.themeId = themeId;
          parsed.themeAsset = roomThemeAssetPayload;
          parsed.updatedAt = Date.now();
          await redis.set(key, JSON.stringify(parsed), 'EX', 86400);
        }
      } catch (_) {}
    }
  } catch (err: any) {
    console.warn('Auto-equip room theme sync notice:', err?.message || err);
  }
}

/**
 * Sync updated frame / entry / chat bubble / tag cosmetics into any active
 * voice room Redis state where the affected user(s) are seated or hosting,
 * and broadcast seat updates to connected room clients.
 */
export async function syncUserCosmeticsInActiveVoiceRooms(
  userIdentifiers: Array<mongoose.Types.ObjectId | string | number>
): Promise<void> {
  const cleanIds = [...new Set(userIdentifiers.map((id) => String(id || '').trim()).filter(Boolean))];
  if (!cleanIds.length) return;
  try {
    const objectIds = cleanIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const numericIds = cleanIds
      .map((id) => Number(id))
      .filter((num) => !isNaN(num) && num > 0);
    const orQuery: any[] = [];
    if (objectIds.length) orQuery.push({ _id: { $in: objectIds } });
    if (numericIds.length) orQuery.push({ userId: { $in: numericIds } });
    if (!orQuery.length) return;

    const users: any[] = await User.find({ $or: orQuery })
      .select(
        'userId name image avatar gender role isSvip svipLevel equippedTag equippedTagAsset equippedCustomId customDisplayId uniqueId equippedFrame equippedFrameAsset frameId equippedAvatarFrame equippedEntry equippedEntryAsset equippedEntryEffect equippedEntryTag equippedEntrance equippedEntranceAsset equippedTassel equippedTasselAsset equippedBadge equippedBadges equippedChatBubble equippedChatBubbleAsset equippedVipId equippedSvipId equippedVipExpiresAt equippedSvipExpiresAt'
      )
      .lean();
    if (!users.length) return;

    const candidateRooms = new Set<string>();
    const [ownedRooms, seatedRoomValues] = await Promise.all([
      Room.find({ ownerId: { $in: users.map((u) => u._id) } })
        .select('channelName')
        .lean(),
      Promise.all(
        users.flatMap((u) =>
          [u.userId, String(u._id)]
            .filter(Boolean)
            .map((key) => redis.get(`user_seated_room:${key}`).catch(() => null))
        )
      ),
    ]);

    for (const r of ownedRooms) {
      const ch = String((r as any)?.channelName || '').trim().replace(/^room_/, '');
      if (ch) candidateRooms.add(ch);
    }
    for (const roomVal of seatedRoomValues) {
      const ch = String(roomVal || '').trim().replace(/^room_/, '');
      if (ch) candidateRooms.add(ch);
    }
    if (!candidateRooms.size) return;

    const canonicalById = new Map<string, any>();
    await Promise.all(
      users.map(async (u) => {
        const [identity, vipExperience] = await Promise.all([
          IdentityResolverService.resolveEffectiveIdentity(u),
          VipService.resolveVipExperience(u),
        ]);
        const cosmetics = {
          ...roomUserCosmetics(u, identity, vipExperience),
          effectiveIdentity: identity,
          nameEffect: identity?.nameEffect || null,
          equippedTag: u.equippedTag || null,
          equippedTagAsset: u.equippedTagAsset || null,
          equippedChatBubble: u.equippedChatBubble || null,
          equippedChatBubbleAsset: u.equippedChatBubbleAsset || null,
          equippedVipId: u.equippedVipId || null,
          equippedSvipId: u.equippedSvipId || null,
          isSvip: Boolean(u.isSvip || u.equippedSvipId || vipExperience?.isSvip),
          svipLevel: u.svipLevel || (u.isSvip ? 1 : null),
        };
        if (u._id) canonicalById.set(String(u._id), cosmetics);
        if (u.userId) canonicalById.set(String(u.userId), cosmetics);
      })
    );

    let io: any = null;
    try {
      const socketsMod = await import('../sockets');
      io = socketsMod.getIO?.();
    } catch (_) {}

    for (const ch of candidateRooms) {
      try {
        const key = `voice_room:${ch}`;
        const raw = await redis.get(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.seats)) continue;

        let changed = false;
        const updatedSeatIndices: number[] = [];

        parsed.seats = parsed.seats.map((seat: any) => {
          if (!seat?.user) return seat;
          const patch =
            canonicalById.get(String(seat.user.userId || '')) ||
            canonicalById.get(String(seat.user._id || '')) ||
            canonicalById.get(String(seat.user.id || ''));
          if (!patch) return seat;
          changed = true;
          updatedSeatIndices.push(seat.seatIndex);
          return { ...seat, user: { ...seat.user, ...patch } };
        });

        if (parsed.hostUser) {
          const patch =
            canonicalById.get(String(parsed.hostUser.userId || '')) ||
            canonicalById.get(String(parsed.hostUser._id || '')) ||
            canonicalById.get(String(parsed.hostUser.id || ''));
          if (patch) {
            parsed.hostUser = { ...parsed.hostUser, ...patch };
            changed = true;
          }
        }

        if (parsed.onlineUsers && typeof parsed.onlineUsers === 'object') {
          Object.keys(parsed.onlineUsers).forEach((uid) => {
            const p = parsed.onlineUsers[uid];
            const patch =
              canonicalById.get(String(uid)) ||
              canonicalById.get(String(p?.userId || '')) ||
              canonicalById.get(String(p?._id || ''));
            if (patch) {
              parsed.onlineUsers[uid] = { ...p, ...patch };
              changed = true;
            }
          });
        }

        if (changed) {
          parsed.updatedAt = Date.now();
          await redis.set(key, JSON.stringify(parsed), 'EX', 86400);
          if (io) {
            io.to(`voice_room_channel:${ch}`).emit('voice_room:seat_updated', {
              roomId: ch,
              seatIndex: updatedSeatIndices[0] ?? 0,
              seats: parsed.seats,
            });
          }
        }
      } catch (_) {}
    }
  } catch (err: any) {
    console.warn('Sync user cosmetics in active voice rooms notice:', err?.message || err);
  }
}

export function serializeGrantedAssetForNotification(
  asset: any,
  durationDays: number,
  expiresAt: Date | null,
  autoEquip: boolean
): GrantedAssetNotificationItem {
  const imgUrl = asset?.imageUrl || asset?.image || asset?.icon || '';
  const animUrl =
    asset?.animationUrl ||
    asset?.metadata?.animationUrl ||
    (/\.(svga|gif|webp|mp4|webm)(?:[?#]|$)/i.test(String(imgUrl)) ? imgUrl : '');
  return {
    assetId: String(asset?._id || ''),
    uniqueId: String(asset?.uniqueId || ''),
    name: String(asset?.name || 'Reward'),
    category: String(asset?.category || 'Item'),
    imageUrl: String(imgUrl || ''),
    animationUrl: String(animUrl || ''),
    durationDays: Number(durationDays || 0),
    expiresAt: expiresAt || null,
    autoEquip: Boolean(autoEquip),
  };
}
