import mongoose from 'mongoose';
import { User } from '../models/user.model';
import { StoreItem } from '../models/storeItem.model';
import { createNotification } from '../controllers/notificationController';
import {
  buildAutoEquipUpdateForAsset,
  syncUserCosmeticsInActiveVoiceRooms,
  serializeGrantedAssetForNotification,
} from './assetEquipHelper';
import { Logger } from './logger';

export interface RoleRewardCosmeticSpec {
  roleKey: string;
  roleLabel: string;
  frame: {
    name: string;
    badgeText: string;
    previewColor: string;
    bgColors: [string, string];
    icon: string;
    animationUrl: string;
    frameLevel: number;
  };
  tag: {
    name: string;
    tagText: string;
    badgeText: string;
    previewColor: string;
    bgColors: [string, string];
    icon: string;
  };
}

const ROLE_SPEC_DEFINITIONS: Record<string, RoleRewardCosmeticSpec> = {
  countryManager: {
    roleKey: 'countryManager',
    roleLabel: 'Country Manager',
    frame: {
      name: 'Country Manager Sovereign Frame',
      badgeText: 'COUNTRY MGR',
      previewColor: '#10B981',
      bgColors: ['#064E3B', '#10B981'],
      icon: 'crown',
      animationUrl: 'asset://animations/vip_frame_5.svga',
      frameLevel: 5,
    },
    tag: {
      name: 'Country Manager',
      tagText: '🌐 Country Manager',
      badgeText: 'CM',
      previewColor: '#059669',
      bgColors: ['#065F46', '#10B981'],
      icon: 'globe',
    },
  },
  stateManager: {
    roleKey: 'stateManager',
    roleLabel: 'State Manager',
    frame: {
      name: 'State Manager Royal Frame',
      badgeText: 'STATE MGR',
      previewColor: '#14B8A6',
      bgColors: ['#134E4A', '#14B8A6'],
      icon: 'ribbon',
      animationUrl: 'asset://animations/vip_frame_4.svga',
      frameLevel: 4,
    },
    tag: {
      name: 'State Manager',
      tagText: '🏛️ State Manager',
      badgeText: 'SM',
      previewColor: '#0D9488',
      bgColors: ['#115E59', '#14B8A6'],
      icon: 'business',
    },
  },
  superAdmin: {
    roleKey: 'superAdmin',
    roleLabel: 'Super Admin',
    frame: {
      name: 'Super Admin Imperial Frame',
      badgeText: 'SUPER ADMIN',
      previewColor: '#8B5CF6',
      bgColors: ['#3B0764', '#8B5CF6'],
      icon: 'crown',
      animationUrl: 'asset://animations/vip_frame_5.svga',
      frameLevel: 5,
    },
    tag: {
      name: 'Super Admin',
      tagText: '👑 Super Admin',
      badgeText: 'SA',
      previewColor: '#7C3AED',
      bgColors: ['#4C1D95', '#8B5CF6'],
      icon: 'shield-checkmark',
    },
  },
  admin: {
    roleKey: 'admin',
    roleLabel: 'Admin',
    frame: {
      name: 'Admin Guardian Frame',
      badgeText: 'ADMIN',
      previewColor: '#3B82F6',
      bgColors: ['#172554', '#3B82F6'],
      icon: 'shield',
      animationUrl: 'asset://animations/vip_frame_3.svga',
      frameLevel: 3,
    },
    tag: {
      name: 'Admin',
      tagText: '🛡️ Admin',
      badgeText: 'ADM',
      previewColor: '#2563EB',
      bgColors: ['#1E3A8A', '#3B82F6'],
      icon: 'shield',
    },
  },
  operator: {
    roleKey: 'operator',
    roleLabel: 'Operator',
    frame: {
      name: 'Operator Command Frame',
      badgeText: 'OPERATOR',
      previewColor: '#F59E0B',
      bgColors: ['#451A03', '#F59E0B'],
      icon: 'flash',
      animationUrl: 'asset://animations/vip_frame_4.svga',
      frameLevel: 4,
    },
    tag: {
      name: 'Operator',
      tagText: '⚙️ Operator',
      badgeText: 'OPR',
      previewColor: '#D97706',
      bgColors: ['#78350F', '#F59E0B'],
      icon: 'settings',
    },
  },
  bdLeader: {
    roleKey: 'bdLeader',
    roleLabel: 'BD Leader',
    frame: {
      name: 'BD Leader Elite Frame',
      badgeText: 'BD LEADER',
      previewColor: '#A855F7',
      bgColors: ['#3B0764', '#A855F7'],
      icon: 'rocket',
      animationUrl: 'asset://animations/vip_frame_3.svga',
      frameLevel: 3,
    },
    tag: {
      name: 'BD Leader',
      tagText: '🚀 BD Leader',
      badgeText: 'BDL',
      previewColor: '#9333EA',
      bgColors: ['#581C87', '#A855F7'],
      icon: 'rocket',
    },
  },
  bd: {
    roleKey: 'bd',
    roleLabel: 'BD',
    frame: {
      name: 'BD Growth Frame',
      badgeText: 'BD',
      previewColor: '#0EA5E9',
      bgColors: ['#0C4A6E', '#0EA5E9'],
      icon: 'trending-up',
      animationUrl: 'asset://animations/vip_frame_2.svga',
      frameLevel: 2,
    },
    tag: {
      name: 'BD',
      tagText: '📈 BD',
      badgeText: 'BD',
      previewColor: '#0284C7',
      bgColors: ['#075985', '#0EA5E9'],
      icon: 'trending-up',
    },
  },
  agency: {
    roleKey: 'agency',
    roleLabel: 'Agency',
    frame: {
      name: 'Official Agency Frame',
      badgeText: 'AGENCY',
      previewColor: '#EC4899',
      bgColors: ['#500724', '#EC4899'],
      icon: 'business',
      animationUrl: 'asset://animations/vip_frame_4.svga',
      frameLevel: 4,
    },
    tag: {
      name: 'Agency',
      tagText: '🏢 Agency',
      badgeText: 'AGY',
      previewColor: '#DB2777',
      bgColors: ['#831843', '#EC4899'],
      icon: 'business',
    },
  },
  host: {
    roleKey: 'host',
    roleLabel: 'Official Host',
    frame: {
      name: 'Official Host Star Frame',
      badgeText: 'HOST',
      previewColor: '#F43F5E',
      bgColors: ['#4C0519', '#F43F5E'],
      icon: 'mic',
      animationUrl: 'asset://animations/vip_frame_1.svga',
      frameLevel: 1,
    },
    tag: {
      name: 'Official Host',
      tagText: '🎙️ Host',
      badgeText: 'HOST',
      previewColor: '#E11D48',
      bgColors: ['#881337', '#F43F5E'],
      icon: 'mic',
    },
  },
  coinSeller: {
    roleKey: 'coinSeller',
    roleLabel: 'Coin Seller',
    frame: {
      name: 'Official Coin Seller Frame',
      badgeText: 'SELLER',
      previewColor: '#EAB308',
      bgColors: ['#422006', '#EAB308'],
      icon: 'diamond',
      animationUrl: 'asset://animations/vip_frame_2.svga',
      frameLevel: 2,
    },
    tag: {
      name: 'Coin Seller',
      tagText: '🪙 Coin Seller',
      badgeText: 'SEL',
      previewColor: '#CA8A04',
      bgColors: ['#713F12', '#EAB308'],
      icon: 'diamond',
    },
  },
  customerSupport: {
    roleKey: 'customerSupport',
    roleLabel: 'Customer Support',
    frame: {
      name: 'Customer Support Frame',
      badgeText: 'SUPPORT',
      previewColor: '#06B6D4',
      bgColors: ['#083344', '#06B6D4'],
      icon: 'headset',
      animationUrl: 'asset://animations/vip_frame_2.svga',
      frameLevel: 2,
    },
    tag: {
      name: 'Customer Support',
      tagText: '🎧 Support',
      badgeText: 'CS',
      previewColor: '#0891B2',
      bgColors: ['#164E63', '#06B6D4'],
      icon: 'headset',
    },
  },
  teamLeader: {
    roleKey: 'teamLeader',
    roleLabel: 'Team Leader',
    frame: {
      name: 'Team Leader Crown Frame',
      badgeText: 'TEAM LEADER',
      previewColor: '#6366F1',
      bgColors: ['#1E1B4B', '#6366F1'],
      icon: 'people',
      animationUrl: 'asset://animations/vip_frame_3.svga',
      frameLevel: 3,
    },
    tag: {
      name: 'Team Leader',
      tagText: '👑 Team Leader',
      badgeText: 'TL',
      previewColor: '#4F46E5',
      bgColors: ['#312E81', '#6366F1'],
      icon: 'people',
    },
  },
};

export function normalizeRewardRoleKey(rawRole: string = ''): string {
  const compact = String(rawRole || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (compact.includes('countrymanager')) return 'countryManager';
  if (compact.includes('statemanager')) return 'stateManager';
  if (compact.includes('superadmin')) return 'superAdmin';
  if (compact.includes('bdleader')) return 'bdLeader';
  if (compact === 'bd' || compact.includes('bdrequest') || compact.includes('bdofficer')) return 'bd';
  if (compact.includes('teamleader')) return 'teamLeader';
  if (compact.includes('customersupport') || compact.includes('customerservice') || compact === 'cs') return 'customerSupport';
  if (compact.includes('coinseller') || compact.includes('seller')) return 'coinSeller';
  if (compact.includes('operator')) return 'operator';
  if (compact.includes('agency')) return 'agency';
  if (compact.includes('host')) return 'host';
  if (compact.includes('admin')) return 'admin';
  return 'admin';
}

export function buildRoleApprovalRewardSpec(rawRole: string): RoleRewardCosmeticSpec {
  const key = normalizeRewardRoleKey(rawRole);
  return ROLE_SPEC_DEFINITIONS[key] || ROLE_SPEC_DEFINITIONS.admin;
}

export async function findRegisteredYaroUser(rawYaroId: string | number): Promise<any | null> {
  const clean = String(rawYaroId ?? '').trim();
  if (!clean) return null;

  const escaped = clean.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
  const exactRegex = new RegExp(`^${escaped}$`, 'i');
  const orConditions: any[] = [
    { meethiId: exactRegex },
    { specialCode: exactRegex },
    { employeeCode: exactRegex },
    { customDisplayId: exactRegex },
    { equippedCustomId: exactRegex },
    { userName: exactRegex },
  ];

  const numericVal = Number(clean);
  if (/^\d+$/.test(clean) && Number.isFinite(numericVal) && numericVal > 0) {
    orConditions.unshift({ userId: numericVal });
  }
  if (mongoose.Types.ObjectId.isValid(clean) && clean.length === 24) {
    orConditions.push({ _id: clean });
  }

  const candidates = await User.find({
    $or: orConditions,
    isDeleted: { $ne: true },
  })
    .select('_id userId name userName image avatar role meethiId specialCode employeeCode customDisplayId equippedCustomId isBlocked isActive storeInventory equippedFrame equippedFrameAsset equippedTag equippedTagAsset equippedEntryTag')
    .limit(5);

  if (!candidates.length) return null;

  // Prefer exact numeric userId match and app account if multiple records share an alias
  const exactNum = /^\d+$/.test(clean)
    ? candidates.find((c: any) => Number(c.userId) === numericVal && c.role === 'user') ||
      candidates.find((c: any) => Number(c.userId) === numericVal)
    : null;
  if (exactNum) return exactNum;

  return (
    candidates.find((c: any) => ['user', 'host', 'agency', 'bd', 'bdLeader'].includes(String(c.role || ''))) ||
    candidates[0]
  );
}

const isRealNonVipRoleFrame = (item: any): boolean => {
  if (!item) return false;
  const anim = String(item.animationUrl || item.metadata?.animationUrl || '').trim();
  const img = String(item.imageUrl || item.image || item.frameImageUrl || item.frameOverlayUrl || '').trim();
  const combined = `${anim} ${img}`.toLowerCase();
  if (!anim && !img) return false;
  if (combined.includes('vip_frame_') || combined.includes('vip/frame/')) return false;
  return true;
};

async function resolveOrCreateRewardStoreItem(
  kind: 'frame' | 'tag',
  spec: RoleRewardCosmeticSpec
): Promise<any | null> {
  const isFrame = kind === 'frame';
  const category = isFrame ? 'Frames' : 'Tag';
  const def = isFrame ? spec.frame : spec.tag;

  // Frames are ONLY granted if a real, dedicated non-VIP frame for this role exists in StoreItem.
  // Never auto-create or fall back to VIP frames; if no role frame exists, grant ONLY the role tag.
  if (isFrame) {
    if (mongoose.connection.readyState !== 1) {
      return null;
    }
    try {
      const escapedLabel = spec.roleLabel.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const roleNameRegex = new RegExp(`\\b${escapedLabel}\\b`, 'i');
      const candidates = await StoreItem.find({
        category: { $in: ['Frames', 'Frame'] },
        isActive: true,
        $or: [
          { 'metadata.rewardRole': spec.roleKey },
          { name: def.name },
          { name: roleNameRegex },
        ],
      }).limit(10);

      const matched = candidates.find(isRealNonVipRoleFrame) || null;
      return matched;
    } catch (err) {
      try { Logger('resolveOrCreateRewardStoreItem:frame', err); } catch {}
      return null;
    }
  }

  const fallbackAsset = {
    _id: new mongoose.Types.ObjectId(),
    name: def.name,
    category,
    price: 0,
    validity: '7 Days',
    badgeText: def.badgeText,
    previewColor: def.previewColor,
    bgColors: def.bgColors,
    icon: def.icon,
    imageUrl: '',
    animationUrl: '',
    isStaffOnly: true,
    audience: 'employee',
    metadata: {
      rewardRole: spec.roleKey,
      tagText: spec.tag.tagText,
      tag: spec.tag.badgeText,
      previewColor: spec.tag.previewColor,
      bgColors: spec.tag.bgColors,
      autoGrantedOnApproval: true,
    },
  };

  if (mongoose.connection.readyState !== 1) {
    return fallbackAsset;
  }

  try {
    let item = await StoreItem.findOne({
      category: { $in: ['Tag'] },
      isActive: true,
      $or: [
        { 'metadata.rewardRole': spec.roleKey },
        { name: def.name },
      ],
    });

    if (!item) {
      item = await StoreItem.create({
        name: def.name,
        category,
        price: 0,
        priceOptions: [{ days: 7, diamonds: 0 }],
        validity: '7 Days',
        badgeText: def.badgeText,
        previewColor: def.previewColor,
        bgColors: def.bgColors,
        icon: def.icon,
        imageUrl: '',
        animationUrl: '',
        audience: 'employee',
        isStaffOnly: true,
        desc: `Official 7-day ${spec.roleLabel} Role Tag awarded automatically on approval.`,
        isActive: true,
        sortOrder: 920,
        metadata: fallbackAsset.metadata,
      });
    }
    return item;
  } catch (err) {
    try { Logger('resolveOrCreateRewardStoreItem', err); } catch {}
    return fallbackAsset;
  }
}

export async function grantRoleApprovalRewards(
  targetUser: any,
  role: string,
  options: {
    durationDays?: number;
    approvedBy?: any;
    now?: Date;
    skipSync?: boolean;
  } = {}
): Promise<{
  granted: boolean;
  userId?: number;
  roleKey: string;
  expiresAt?: Date;
  frameName?: string;
  tagName?: string;
}> {
  const durationDays = Number(options.durationDays || 7) > 0 ? Number(options.durationDays || 7) : 7;
  const spec = buildRoleApprovalRewardSpec(role);
  if (!targetUser) {
    return { granted: false, roleKey: spec.roleKey };
  }

  const now = options.now ? new Date(options.now) : new Date();
  const expiresAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);

  const [frameAsset, tagAsset] = await Promise.all([
    resolveOrCreateRewardStoreItem('frame', spec),
    resolveOrCreateRewardStoreItem('tag', spec),
  ]);

  targetUser.storeInventory = Array.isArray(targetUser.storeInventory) ? targetUser.storeInventory : [];
  const granterId = options.approvedBy?.id || options.approvedBy?._id;
  const granterObjectId = granterId && mongoose.Types.ObjectId.isValid(String(granterId))
    ? new mongoose.Types.ObjectId(String(granterId))
    : undefined;

  const grantItems: Array<{ asset: any; kind: 'frame' | 'tag' }> = [];
  if (frameAsset) {
    grantItems.push({ asset: frameAsset, kind: 'frame' });
  }
  if (tagAsset) {
    grantItems.push({ asset: tagAsset, kind: 'tag' });
  }

  const grantedPayloads = [];
  for (const entry of grantItems) {
    const asset = entry.asset;
    const itemIdStr = String(asset._id || '');

    // Remove previous auto-granted role reward entry for same category+role/name so validity refreshes cleanly to 7 days
    targetUser.storeInventory = targetUser.storeInventory.filter((inv: any) => {
      if (!inv) return false;
      const sameItemId = itemIdStr && String(inv.itemId || '') === itemIdStr;
      const sameReward =
        String(inv.category || '').toLowerCase() === String(asset.category || '').toLowerCase() &&
        String(inv.name || '').toLowerCase() === String(asset.name || '').toLowerCase();
      return !sameItemId && !sameReward;
    });

    targetUser.storeInventory.push({
      itemId: asset._id,
      uniqueId: asset.uniqueId || undefined,
      name: asset.name,
      category: asset.category,
      imageUrl: asset.imageUrl || asset.image || '',
      animationUrl: asset.animationUrl || asset.metadata?.animationUrl || '',
      previewColor: asset.previewColor || '#8B5CF6',
      bgColors: asset.bgColors || [],
      icon: asset.icon || '',
      metadata: {
        ...(asset.metadata || {}),
        rewardRole: spec.roleKey,
        roleLabel: spec.roleLabel,
        autoGrantedOnApproval: true,
        durationDays,
      },
      durationDays,
      expiresAt,
      grantedBy: granterObjectId,
      grantedAt: now,
      isActive: true,
    });

    const equipResult = await buildAutoEquipUpdateForAsset(asset, expiresAt, true);
    for (const [field, val] of Object.entries(equipResult.setFields)) {
      targetUser[field] = val;
    }

    grantedPayloads.push(serializeGrantedAssetForNotification(asset, durationDays, expiresAt, true));
  }

  if (typeof targetUser.markModified === 'function') {
    targetUser.markModified('storeInventory');
    targetUser.markModified('equippedFrameAsset');
    targetUser.markModified('equippedTagAsset');
  }
  await targetUser.save();

  if (!options.skipSync) {
    void syncUserCosmeticsInActiveVoiceRooms([targetUser.userId, String(targetUser._id)]).catch(() => {});
  }

  if (targetUser._id && mongoose.connection.readyState === 1) {
    const rewardTitle = frameAsset
      ? `🎉 ${spec.roleLabel} Approved! ${durationDays}-Day Frame & Tag Unlocked`
      : `🎉 ${spec.roleLabel} Approved! ${durationDays}-Day Tag Unlocked`;
    const rewardBody = frameAsset
      ? `Your ${spec.roleLabel} application has been approved! You have received a ${durationDays}-day "${frameAsset.name}" and "${tagAsset.name}" tag on your Yaro profile.`
      : `Your ${spec.roleLabel} application has been approved! You have received a ${durationDays}-day "${tagAsset.name}" tag on your Yaro profile.`;
    await createNotification(
      String(targetUser._id),
      rewardTitle,
      rewardBody,
      'system',
      {
        action: 'MyItems',
        screen: 'MyItems',
        role: spec.roleKey,
        durationDays,
        expiresAt,
        grantedAssets: grantedPayloads,
      }
    ).catch(() => null);
  }

  return {
    granted: true,
    userId: targetUser.userId,
    roleKey: spec.roleKey,
    expiresAt,
    frameName: frameAsset?.name,
    tagName: tagAsset?.name,
  };
}

export async function grantRoleApprovalRewardsForRequest(params: {
  requestObj?: any;
  newUser?: any;
  targetRole: string;
  approvedBy?: any;
  durationDays?: number;
}) {
  const { requestObj, newUser, targetRole, approvedBy, durationDays = 7 } = params;
  const data = requestObj?.data || {};
  const rawYaroId =
    data.yaroId ||
    data.userId ||
    (data.meethiChatId && !String(data.meethiChatId).startsWith('APP-') ? data.meethiChatId : '') ||
    (data.mithiChatId && !String(data.mithiChatId).startsWith('APP-') ? data.mithiChatId : '') ||
    requestObj?.generatedUserId ||
    newUser?.yaroId ||
    newUser?.userId;

  let rewardTarget = rawYaroId ? await findRegisteredYaroUser(rawYaroId) : null;
  if (!rewardTarget && newUser) {
    rewardTarget = newUser;
  }

  if (!rewardTarget) {
    return { granted: false, roleKey: normalizeRewardRoleKey(targetRole) };
  }

  return grantRoleApprovalRewards(rewardTarget, targetRole, {
    durationDays,
    approvedBy,
  });
}

export function isCosmeticExpired(assetOrDate: any, nowMs: number = Date.now()): boolean {
  if (!assetOrDate) return false;
  const rawExpiry =
    assetOrDate instanceof Date || typeof assetOrDate === 'string' || typeof assetOrDate === 'number'
      ? assetOrDate
      : assetOrDate?.expiresAt;
  if (!rawExpiry) return false;
  const expiryMs = new Date(rawExpiry).getTime();
  return Number.isFinite(expiryMs) && expiryMs <= nowMs;
}

export async function sweepExpiredRoleCosmetics(now: Date = new Date()): Promise<number> {
  if (mongoose.connection.readyState !== 1) return 0;

  let cleaned = 0;
  try {
    const expiredFrameRes = await User.updateMany(
      { 'equippedFrameAsset.expiresAt': { $lte: now } },
      { $set: { equippedFrame: null, equippedFrameAsset: null } }
    );
    cleaned += Number(expiredFrameRes.modifiedCount || 0);

    const expiredTagRes = await User.updateMany(
      { 'equippedTagAsset.expiresAt': { $lte: now } },
      { $set: { equippedTag: null, equippedTagAsset: null, equippedEntryTag: '' } }
    );
    cleaned += Number(expiredTagRes.modifiedCount || 0);
  } catch (err) {
    try { Logger('sweepExpiredRoleCosmetics', err); } catch {}
  }
  return cleaned;
}
