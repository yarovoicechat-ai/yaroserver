import mongoose from 'mongoose';
import { Room } from '../models/room.model';
import redis from '../configs/redisConfig';
import { normalizeStoreCategory, buildCanonicalAsset, syncStoreVipPackage } from '../controllers/storeController';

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
