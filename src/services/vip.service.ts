import mongoose from 'mongoose';
import { VipId, IVipId } from '../models/vipId.model';
import { SvipTier, ISvipTier } from '../models/svipTier.model';
import { User } from '../models/user.model';
import { EntryEffect } from '../models/entryEffect.model';
import { LevelService } from './level.service';
import { getVipAssets } from '../utils/vipAssets';
import { membershipAssets, vipLabel, resolveVipRechargeThreshold } from '../utils/vipMembership';
import { IdentityEntitlement } from '../models/identityEntitlement.model';
import { IdentityAuditLog } from '../models/identityAuditLog.model';

export interface EffectiveVipExperience {
  isVip: boolean;
  isSvip: boolean;
  isKing: boolean;
  isKingOfKings: boolean;
  vipLevel: number;
  svipLevel: number;
  badge: string;
  badgeUrl: string;
  badgeAnimationUrl: string;
  crown: string;
  icon: string;
  
  entryTag: string;
  entryFrame: string;
  avatarFrame: string;
  entryAsset?: NonNullable<ReturnType<typeof getVipAssets>>['entry'];
  avatarFrameAsset?: NonNullable<ReturnType<typeof getVipAssets>>['frame'];
  floatingAnimation: string;
  
  micWave: {
    enabled: boolean;
    waveColors: string[];
    intensity: number;
    speed: number;
    style: string;
  };
  
  chatBubble: {
    enabled: boolean;
    bubbleName: string;
    bgGradient: string[];
    bgColor?: string;
    textColor: string;
    borderColor: string;
    borderRadius: number;
    shadowColor: string;
  };
  
  roomTheme: {
    enabled: boolean;
    themeName: string;
    bgUrl: string;
    overlayGradient: string[];
    overlayOpacity: number;
    particleType: string;
  };
  
  nameEffect: {
    enabled: boolean;
    gradient: string[];
    glowColor: string;
    isAnimated: boolean;
    prefixBadge?: string;
  };
  
  sound: string;
  particles: string;
}

export class VipService {
  /**
   * Resolves effective VIP/SVIP experience for a user.
   * Priority Rule: SVIP overrides VIP only for overlapping enabled feature slots.
   * If SVIP feature is disabled, fallback to VIP feature or system default.
   */
  static async resolveVipExperience(user: any): Promise<EffectiveVipExperience> {
    if (!user) {
      return this.getDefaultExperience();
    }

    // Load equipped VIP package if exists
    let vip: IVipId | null = null;
    const vipExpired = Boolean(
      user.equippedVipExpiresAt &&
      new Date(user.equippedVipExpiresAt).getTime() <= Date.now(),
    );
    if (user.equippedVipId && !vipExpired) {
      if (mongoose.connection.readyState === 1) {
        if (mongoose.Types.ObjectId.isValid(String(user.equippedVipId))) {
          vip = await VipId.findById(user.equippedVipId).lean();
        }
        if (!vip) {
          vip = await VipId.findOne({ slug: String(user.equippedVipId) }).lean();
        }
      }
      if (!vip) {
        vip = (INITIAL_VIP_PACKAGES.find((p) => p.slug === String(user.equippedVipId) || p.name === String(user.equippedVipId)) as any) || null;
      }
    }

    // Load equipped SVIP tier if exists
    let svip: ISvipTier | null = null;
    const svipExpiresAt = user.equippedSvipExpiresAt || user.equippedVipExpiresAt;
    const svipExpired = Boolean(
      svipExpiresAt && new Date(svipExpiresAt).getTime() <= Date.now()
    );
    if (user.equippedSvipId && !svipExpired) {
      if (mongoose.connection.readyState === 1) {
        if (mongoose.Types.ObjectId.isValid(String(user.equippedSvipId))) {
          svip = await SvipTier.findById(user.equippedSvipId).lean();
        }
        if (!svip) {
          svip = await SvipTier.findOne({ slug: String(user.equippedSvipId) }).lean();
        }
      }
      if (!svip) {
        const needle = String(user.equippedSvipId).toLowerCase();
        svip = (INITIAL_SVIP_TIERS.find((t) =>
          t.slug.toLowerCase() === needle ||
          t.name.toLowerCase() === needle ||
          t.name.toLowerCase().includes(needle) ||
          (needle === 'knight' && t.slug === 'svip-1') ||
          ((needle === 'count' || needle === 'viscount') && t.slug === 'svip-2') ||
          (needle === 'duke' && t.slug === 'svip-3') ||
          (needle === 'svip-king-of-kings' && t.slug === 'svip-5')
        ) as any) || null;
      }
    }

    // Load custom equipped entry tag or entry effect if present
    const equippedTag = user.equippedEntryTag || '';
    const equippedFrame = user.frameId || user.equippedAvatarFrame || '';

    const isSvip = Boolean(svip && svip.isActive);
    const isVip = Boolean(vip && vip.isActive) || isSvip;
    const vipAssets = isSvip ? membershipAssets(svip) : null;
    const isKing = Boolean(vip?.isKing || svip?.name?.toLowerCase().includes('king'));
    const isKingOfKings = Boolean(vip?.isKingOfKings || svip?.slug === 'king-of-kings');

    // 1. Mic Wave resolution
    const micWaveEnabled = isSvip ? (svip?.features?.enableMicWave ?? true) : Boolean(vip);
    const micColors = (isSvip && svip?.features?.enableMicWave && svip?.micWaveConfig?.waveColors?.length)
      ? svip.micWaveConfig.waveColors
      : (vip?.micWave?.waveColors?.length ? vip.micWave.waveColors : ['#F59E0B', '#FBBF24']);

    // 2. Chat Bubble resolution
    const chatBubbleEnabled = isSvip ? (svip?.features?.enableChatBubble ?? true) : Boolean(vip);
    const chatBubbleGradient = (isSvip && svip?.features?.enableChatBubble && svip?.chatBubbleConfig?.bgGradient?.length)
      ? svip.chatBubbleConfig.bgGradient
      : (vip?.chatBubble?.bgGradient?.length ? vip.chatBubble.bgGradient : ['#1E1B4B', '#312E81']);
    const chatTextColor = (isSvip && svip?.chatBubbleConfig?.textColor)
      ? svip.chatBubbleConfig.textColor
      : (vip?.chatBubble?.textColor || '#FFFFFF');
    const chatBorderColor = (isSvip && svip?.chatBubbleConfig?.borderColor)
      ? svip.chatBubbleConfig.borderColor
      : (vip?.chatBubble?.borderColor || '#F59E0B');

    // 3. Room Theme resolution
    const roomThemeEnabled = isSvip ? (svip?.features?.enableRoomTheme ?? true) : Boolean(vip);
    const themeName = (isSvip && svip?.roomThemeConfig?.themeName)
      ? svip.roomThemeConfig.themeName
      : (vip?.roomTheme?.themeName || 'Default Theme');
    const themeBg = (isSvip && svip?.roomThemeConfig?.bgUrl)
      ? svip.roomThemeConfig.bgUrl
      : (vip?.roomTheme?.bgUrl || '');
    const overlayGrad = (isSvip && svip?.roomThemeConfig?.overlayGradient?.length)
      ? svip.roomThemeConfig.overlayGradient
      : (vip?.roomTheme?.overlayGradient?.length ? vip.roomTheme.overlayGradient : ['rgba(15, 23, 42, 0.85)', 'rgba(30, 27, 75, 0.9)']);

    // 4. Entry Tag resolution
    const entryTag = (isSvip && svip?.features?.enableEntryTag && svip?.entryTagText)
      ? svip.entryTagText
      : (equippedTag || vip?.entryTag || (isSvip ? '👑 SVIP HAS ENTERED' : isVip ? '👑 VIP HAS ENTERED' : ''));

    // 5. Entry Frame resolution
    const entryFrame = (isSvip && svip?.features?.enableEntryFrame && svip?.entryFrameUrl)
      ? svip.entryFrameUrl
      : (vip?.entryFrame || '');

    // 6. Avatar Frame resolution
    const avatarFrame = equippedFrame || vipAssets?.frame?.animationUrl || vip?.avatarFrame || '';

    // 7. Name Effect resolution
    const nameEffectEnabled = isSvip ? (svip?.features?.enableNameEffect ?? true) : Boolean(vip);
    const nameGradient = (isSvip && svip?.nameEffectConfig?.gradient?.length)
      ? svip.nameEffectConfig.gradient
      : (vip?.nameEffect?.gradient?.length ? vip.nameEffect.gradient : ['#FDE047', '#EAB308']);
    const nameGlow = (isSvip && svip?.nameEffectConfig?.glowColor)
      ? svip.nameEffectConfig.glowColor
      : (vip?.nameEffect?.glowColor || '#F59E0B');

    return {
      isVip,
      isSvip,
      isKing,
      isKingOfKings,
      vipLevel: isSvip ? svip!.level : vip?.vipLevel || 0,
      svipLevel: svip?.level || 0,
      badge: vipLabel(svip?.badge || vip?.badge || (isVip ? '👑 VIP' : '')),
      badgeUrl: svip?.heroBadgeUrl || vip?.badgeUrl || '',
      badgeAnimationUrl: svip?.heroAnimationUrl || vip?.badgeAnimationUrl || '',
      crown: svip?.crown || vip?.crown || (isVip ? '👑' : ''),
      icon: svip?.icon || vip?.icon || 'sparkles',
      entryTag,
      entryFrame,
      avatarFrame,
      avatarFrameAsset: vipAssets?.frame && avatarFrame === vipAssets.frame.animationUrl ? vipAssets.frame : undefined,
      entryAsset: vipAssets?.entry || undefined,
      floatingAnimation: vip?.floatingEntryAnimation || 'CENTER_AVATAR',
      micWave: {
        enabled: micWaveEnabled,
        waveColors: micColors,
        intensity: isSvip ? 1.4 : (vip?.micWave?.waveIntensity || 1.0),
        speed: vip?.micWave?.waveSpeed || 1.0,
        style: vip?.micWave?.waveStyle || 'rings',
      },
      chatBubble: {
        enabled: chatBubbleEnabled,
        bubbleName: svip?.chatBubbleConfig?.bubbleName || vip?.chatBubble?.bubbleName || 'Standard',
        bgGradient: chatBubbleGradient,
        textColor: chatTextColor,
        borderColor: chatBorderColor,
        borderRadius: vip?.chatBubble?.borderRadius || 16,
        shadowColor: isSvip ? '#C084FC' : (vip?.chatBubble?.shadowColor || '#F59E0B'),
      },
      roomTheme: {
        enabled: roomThemeEnabled,
        themeName,
        bgUrl: themeBg,
        overlayGradient: overlayGrad,
        overlayOpacity: vip?.roomTheme?.overlayOpacity || 0.85,
        particleType: isSvip ? (svip?.particles || 'purple_sparkles') : (vip?.roomTheme?.particleType || 'gold_sparkles'),
      },
      nameEffect: {
        enabled: nameEffectEnabled,
        gradient: nameGradient,
        glowColor: nameGlow,
        isAnimated: true,
        prefixBadge: svip?.crown || vip?.crown || '👑',
      },
      sound: (isSvip && svip?.features?.enableSpecialSound ? svip?.entrySound : vip?.entrySound) || '',
      particles: (isSvip && svip?.features?.enableParticles ? svip?.particles : vip?.particleEffect) || 'gold_particles',
    };
  }

  static getDefaultExperience(): EffectiveVipExperience {
    return {
      isVip: false,
      isSvip: false,
      isKing: false,
      isKingOfKings: false,
      vipLevel: 0,
      svipLevel: 0,
      badge: '',
      badgeUrl: '',
      badgeAnimationUrl: '',
      crown: '',
      icon: '',
      entryTag: '',
      entryFrame: '',
      avatarFrame: '',
      floatingAnimation: 'BANNER',
      micWave: {
        enabled: false,
        waveColors: ['#94A3B8'],
        intensity: 0.5,
        speed: 1.0,
        style: 'rings',
      },
      chatBubble: {
        enabled: false,
        bubbleName: 'Default',
        bgGradient: ['#1E293B', '#0F172A'],
        textColor: '#FFFFFF',
        borderColor: 'rgba(255,255,255,0.1)',
        borderRadius: 14,
        shadowColor: 'transparent',
      },
      roomTheme: {
        enabled: false,
        themeName: 'Standard Room',
        bgUrl: '',
        overlayGradient: ['rgba(15, 23, 42, 0.95)', 'rgba(15, 23, 42, 0.95)'],
        overlayOpacity: 0.95,
        particleType: 'none',
      },
      nameEffect: {
        enabled: false,
        gradient: ['#FFFFFF', '#E2E8F0'],
        glowColor: 'transparent',
        isAnimated: false,
        prefixBadge: '',
      },
      sound: '',
      particles: '',
    };
  }

  /**
   * Seed legacy VIP packages. SVIP plans are created explicitly in plan management.
   */
  static async seedInitialCatalog(): Promise<void> {
    const vipCount = await VipId.countDocuments();
    if (vipCount === 0) {
      await VipId.insertMany(INITIAL_VIP_PACKAGES);
      console.log(`👑 [VIP] Seeded ${INITIAL_VIP_PACKAGES.length} VIP ID packages.`);
    }

  }

  /**
   * Atomic Diamond Purchase for VIP ID
   */
  static async buyVipId(userId: string | mongoose.Types.ObjectId, vipIdOrSlug: string, requestId?: string) {
    let vip = await VipId.findById(vipIdOrSlug);
    if (!vip) {
      vip = await VipId.findOne({ slug: vipIdOrSlug });
    }
    if (!vip || !vip.isActive) {
      throw new Error('VIP package not found or currently inactive');
    }

    const price = Math.max(0, vip.price);
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    if ((user.diamonds || 0) < price) {
      throw new Error(`Insufficient diamonds. Required: ${price.toLocaleString()} 💎, Available: ${(user.diamonds || 0).toLocaleString()} 💎`);
    }

    // Atomic deduction
    const updatedUser = await User.findOneAndUpdate(
      { _id: user._id, diamonds: { $gte: price } },
      {
        $inc: { diamonds: -price },
        $addToSet: { ownedVipIds: vip.slug },
      },
      { new: true }
    );

    if (!updatedUser) {
      throw new Error('Diamond deduction failed due to concurrent update. Please retry.');
    }

    // Award Wealth EXP
    LevelService.addWealthExp(userId, price, 'vip_purchase', vip.slug).catch(err =>
      console.warn('Failed to award wealth EXP for VIP purchase:', err?.message)
    );

    return {
      success: true,
      vip,
      remainingDiamonds: updatedUser.diamonds,
      message: `Successfully purchased ${vip.displayName}! 🎉`,
    };
  }

  /**
   * Atomic Diamond Purchase for SVIP Tier
   */
  static async buySvipTier(userId: string | mongoose.Types.ObjectId, svipIdOrSlug: string, requestId?: string) {
    let svip = await SvipTier.findById(svipIdOrSlug);
    if (!svip) {
      svip = await SvipTier.findOne({ slug: svipIdOrSlug });
    }
    if (!svip || !svip.isActive) {
      throw new Error('SVIP tier not found or currently inactive');
    }

    const price = Math.max(0, svip.price);
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    if ((user.diamonds || 0) < price) {
      throw new Error(`Insufficient diamonds. Required: ${price.toLocaleString()} 💎, Available: ${(user.diamonds || 0).toLocaleString()} 💎`);
    }

    // Atomic deduction
    const updatedUser = await User.findOneAndUpdate(
      { _id: user._id, diamonds: { $gte: price } },
      {
        $inc: { diamonds: -price },
        $addToSet: { ownedSvipIds: svip.slug },
      },
      { new: true }
    );

    if (!updatedUser) {
      throw new Error('Diamond deduction failed due to concurrent update. Please retry.');
    }

    // Award Wealth EXP
    LevelService.addWealthExp(userId, price, 'svip_purchase', svip.slug).catch(err =>
      console.warn('Failed to award wealth EXP for SVIP purchase:', err?.message)
    );

    return {
      success: true,
      svip,
      remainingDiamonds: updatedUser.diamonds,
      message: `Successfully subscribed to ${svip.name}! 👑`,
    };
  }

  /**
   * Equip VIP package
   */
  static async equipVipId(userId: string | mongoose.Types.ObjectId, vipSlug: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const owns = (user.ownedVipIds || []).includes(vipSlug);
    if (!owns) {
      throw new Error('You do not own this VIP package');
    }

    user.equippedVipId = vipSlug;
    await user.save();
    return { success: true, equippedVipId: vipSlug };
  }

  static async unequipVipId(userId: string | mongoose.Types.ObjectId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');
    user.equippedVipId = null;
    await user.save();
    return { success: true };
  }

  /**
   * Equip SVIP tier
   */
  static async equipSvipTier(userId: string | mongoose.Types.ObjectId, svipSlug: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const owns = (user.ownedSvipIds || []).includes(svipSlug);
    if (!owns) {
      throw new Error('You do not own this SVIP tier');
    }

    user.equippedSvipId = svipSlug;
    await user.save();
    return { success: true, equippedSvipId: svipSlug };
  }

  static async unequipSvipTier(userId: string | mongoose.Types.ObjectId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');
    user.equippedSvipId = null;
    await user.save();
    return { success: true };
  }

  /**
   * Loads active VIP tiers ordered ascending by level, falling back to seeded defaults if empty.
   */
  static async getOrderedVipTiers() {
    let tiers = await SvipTier.find({
      status: 'active',
      isActive: true,
      level: { $lte: 5 },
    })
      .sort({ level: 1, sortOrder: 1 })
      .lean();

    if (!tiers.length) {
      try {
        const { DEFAULT_SVIP_TIER_PLANS } = await import('../controllers/svipPlan.controller');
        tiers = [...DEFAULT_SVIP_TIER_PLANS].sort((a, b) => Number(a.level) - Number(b.level)) as any[];
      } catch {
        tiers = [...INITIAL_SVIP_TIERS].sort((a, b) => Number(a.level) - Number(b.level)) as any[];
      }
    }
    return tiers;
  }

  static async getUserVipRechargeProgress(userIdentifier: string | number | mongoose.Types.ObjectId | unknown) {
    const clean = String(userIdentifier || '').trim();
    const orConds: any[] = [];
    if (mongoose.Types.ObjectId.isValid(clean)) orConds.push({ _id: clean });
    if (/^\d+$/.test(clean)) orConds.push({ userId: Number(clean) });
    if (!orConds.length) throw new Error('Invalid user identifier');

    const user: any = await User.findOne({ $or: orConds, isDeleted: { $ne: true } })
      .select('userId name vipRechargeCoins isSvip svipLevel equippedSvipId equippedSvipExpiresAt equippedVipExpiresAt')
      .lean();
    if (!user) throw new Error('User not found');

    const tiers = await this.getOrderedVipTiers();
    const expiry = user.equippedSvipExpiresAt || user.equippedVipExpiresAt;
    const isVipActive = Boolean(
      user.isSvip &&
      user.equippedSvipId &&
      (!expiry || new Date(expiry).getTime() > Date.now())
    );
    const currentLevel = isVipActive ? Number(user.svipLevel ?? 0) : -1;
    const totalRechargedCoins = Number(user.vipRechargeCoins || 0);

    const progress = evaluateVipRechargeProgress({
      totalRechargedCoins,
      currentActive: isVipActive,
      currentLevel,
      tiers,
    });

    return {
      vipRechargeCoins: totalRechargedCoins,
      currentLevel,
      currentSlug: isVipActive ? user.equippedSvipId : null,
      isVipActive,
      expiresAt: expiry || null,
      ...progress,
      tiers: tiers.map((t: any) => ({
        level: Number(t.level),
        slug: t.slug,
        name: vipLabel(t.name),
        rechargeThreshold: resolveVipRechargeThreshold(t),
        durationDays: Number(t.durationDays || 30),
        unlocked: totalRechargedCoins >= resolveVipRechargeThreshold(t),
      })),
    };
  }

  /**
   * Credits user's VIP coin-recharge progress and automatically unlocks/upgrades VIP tier
   * when rechargeThreshold milestones are reached.
   */
  static async recordCoinRechargeAndSyncVip(
    userIdentifier: string | number | mongoose.Types.ObjectId | unknown,
    rechargedCoins: number,
    source: string = 'coin_recharge',
  ) {
    const coinsToAdd = Math.floor(Number(rechargedCoins || 0));
    if (!userIdentifier || !Number.isFinite(coinsToAdd) || coinsToAdd <= 0) {
      return null;
    }

    const clean = String(userIdentifier).trim();
    const orConds: any[] = [];
    if (mongoose.Types.ObjectId.isValid(clean)) orConds.push({ _id: clean });
    if (/^\d+$/.test(clean)) orConds.push({ userId: Number(clean) });
    if (!orConds.length) return null;

    const updatedUser: any = await User.findOneAndUpdate(
      { $or: orConds, isDeleted: { $ne: true } },
      {
        $inc: { vipRechargeCoins: coinsToAdd },
        $set: { vipRechargeUpdatedAt: new Date() },
      },
      { new: true }
    );
    if (!updatedUser) return null;

    const tiers = await this.getOrderedVipTiers();
    if (!tiers.length) return { vipRechargeCoins: Number(updatedUser.vipRechargeCoins || 0), unlocked: false, upgraded: false };

    const nowMs = Date.now();
    const currentExpiry = updatedUser.equippedSvipExpiresAt || updatedUser.equippedVipExpiresAt;
    const isVipActive = Boolean(
      updatedUser.isSvip &&
      updatedUser.equippedSvipId &&
      (!currentExpiry || new Date(currentExpiry).getTime() > nowMs)
    );
    const currentLevel = isVipActive ? Number(updatedUser.svipLevel ?? 0) : -1;
    const totalRechargedCoins = Number(updatedUser.vipRechargeCoins || 0);

    const evaluation = evaluateVipRechargeProgress({
      totalRechargedCoins,
      currentActive: isVipActive,
      currentLevel,
      tiers,
    });

    if (!evaluation.qualifiedTier) {
      return {
        vipRechargeCoins: totalRechargedCoins,
        unlocked: false,
        upgraded: false,
        currentLevel,
        nextTier: evaluation.nextTier,
        coinsRemaining: evaluation.coinsRemaining,
      };
    }

    const matchedTier: any = evaluation.qualifiedTier;
    const unlocked = !isVipActive;
    const upgraded = isVipActive && Number(matchedTier.level) > currentLevel;

    // Only modify user's active tier when unlocking, upgrading, or renewing the same tier.
    if (unlocked || upgraded || Number(matchedTier.level) === currentLevel) {
      const durationMs = Math.max(1, Number(matchedTier.durationDays || 30)) * 24 * 60 * 60 * 1000;
      const baseTime = currentExpiry && new Date(currentExpiry).getTime() > nowMs && Number(matchedTier.level) === currentLevel
        ? new Date(currentExpiry).getTime()
        : nowMs;
      const expiresAt = new Date(baseTime + durationMs);

      const ownedSlugsToAdd = evaluation.qualifiedTiers.map((t: any) => t.slug).filter(Boolean);
      await User.findByIdAndUpdate(updatedUser._id, {
        $addToSet: { ownedSvipIds: { $each: ownedSlugsToAdd.length ? ownedSlugsToAdd : [matchedTier.slug] } },
        $set: {
          equippedSvipId: matchedTier.slug,
          equippedVipExpiresAt: expiresAt,
          equippedSvipExpiresAt: expiresAt,
          isSvip: true,
          svipLevel: Number(matchedTier.level),
        },
      });

      const permanentNumericId = Number(updatedUser.userId);
      if (unlocked || upgraded) {
        await IdentityEntitlement.updateMany(
          { userId: permanentNumericId, type: 'svip_tier', status: 'active' },
          { $set: { status: 'expired' } }
        ).catch(() => {});

        await IdentityEntitlement.create({
          userId: permanentNumericId,
          userObjectId: updatedUser._id,
          type: 'svip_tier',
          config: {
            planCode: matchedTier.planCode || `SVIP_${matchedTier.level}`,
            slug: matchedTier.slug,
            level: matchedTier.level,
            tierName: vipLabel(matchedTier.name),
            badge: vipLabel(matchedTier.badge),
            heroBadgeUrl: matchedTier.heroBadgeUrl,
            svipTagConfig: matchedTier.svipTagConfig,
            svipBubbleConfig: matchedTier.svipBubbleConfig,
            profileBadgeConfig: matchedTier.profileBadgeConfig,
            privileges: matchedTier.privileges,
          },
          status: 'active',
          startsAt: new Date(nowMs),
          expiresAt,
          grantedBy: { adminName: `Coin Recharge (${source})`, role: 'system' },
          grantSource: 'purchase',
          grantReason: `${upgraded ? 'Upgraded' : 'Unlocked'} ${vipLabel(matchedTier.name)} via ${coinsToAdd.toLocaleString()} Coin recharge (Total: ${totalRechargedCoins.toLocaleString()})`,
        }).catch((err: any) => console.warn('[VIP] Entitlement create notice:', err?.message));

        await IdentityAuditLog.create({
          action: 'grant_entitlement',
          targetUserId: permanentNumericId,
          targetUserObjectId: updatedUser._id,
          targetUserName: updatedUser.name || updatedUser.userName,
          entitlementType: 'svip_tier',
          details: {
            source,
            planSlug: matchedTier.slug,
            level: matchedTier.level,
            rechargedCoins: coinsToAdd,
            totalRechargedCoins,
            expiresAt,
          },
          performedBy: {
            adminId: updatedUser._id,
            adminName: updatedUser.name || 'User',
            role: 'system',
          },
        }).catch(() => {});
      }

      try {
        const [{ syncUserCosmeticsInActiveVoiceRooms }, { getIOOptional, getUserRoom }] = await Promise.all([
          import('../utils/assetEquipHelper'),
          import('../sockets'),
        ]);
        void syncUserCosmeticsInActiveVoiceRooms([updatedUser.userId, String(updatedUser._id)]).catch(() => {});
        const io = getIOOptional?.();
        if (io) {
          const payload = {
            equippedSvipId: matchedTier.slug,
            isSvip: true,
            svipLevel: Number(matchedTier.level),
            vipRechargeCoins: totalRechargedCoins,
            expiresAt,
            unlocked,
            upgraded,
            tierName: vipLabel(matchedTier.name),
          };
          io.to(getUserRoom(String(updatedUser._id))).emit('vip:updated', payload);
          if (updatedUser.userId) io.to(getUserRoom(String(updatedUser.userId))).emit('vip:updated', payload);
        }
      } catch {
        // Non-blocking socket sync
      }

      return {
        vipRechargeCoins: totalRechargedCoins,
        unlocked,
        upgraded,
        tierLevel: Number(matchedTier.level),
        tierSlug: matchedTier.slug,
        tierName: vipLabel(matchedTier.name),
        expiresAt,
        nextTier: evaluation.nextTier,
        coinsRemaining: evaluation.coinsRemaining,
      };
    }

    return {
      vipRechargeCoins: totalRechargedCoins,
      unlocked: false,
      upgraded: false,
      currentLevel,
      nextTier: evaluation.nextTier,
      coinsRemaining: evaluation.coinsRemaining,
    };
  }
}

export function evaluateVipRechargeProgress({
  totalRechargedCoins,
  currentActive = false,
  currentLevel = -1,
  tiers = [],
}: {
  totalRechargedCoins: number;
  currentActive?: boolean;
  currentLevel?: number;
  tiers: any[];
}) {
  const sorted = [...(tiers || [])].sort((a, b) => Number(a.level) - Number(b.level));
  const total = Math.max(0, Number(totalRechargedCoins || 0));
  const qualifiedTiers = sorted.filter((t) => {
    const threshold = resolveVipRechargeThreshold(t);
    return threshold > 0 && total >= threshold;
  });
  const qualifiedTier = qualifiedTiers.length ? qualifiedTiers[qualifiedTiers.length - 1] : null;
  const highestLevel = qualifiedTier ? Number(qualifiedTier.level) : (currentActive ? currentLevel : -1);
  const nextTierDoc = sorted.find((t) => Number(t.level) > highestLevel) || null;
  const nextThreshold = nextTierDoc ? resolveVipRechargeThreshold(nextTierDoc) : 0;
  const coinsRemaining = nextTierDoc ? Math.max(0, nextThreshold - total) : 0;

  return {
    qualifiedTier,
    qualifiedTiers,
    nextTier: nextTierDoc
      ? {
          level: Number(nextTierDoc.level),
          slug: nextTierDoc.slug,
          name: vipLabel(nextTierDoc.name),
          rechargeThreshold: nextThreshold,
        }
      : null,
    coinsRemaining,
  };
}

export const INITIAL_VIP_PACKAGES = [
  {
    name: 'VIP Bronze',
    slug: 'vip-bronze',
    displayName: 'Bronze VIP Crown',
    vipLevel: 1,
    rarity: 'rare' as const,
    price: 5000,
    currency: 'DIAMONDS' as const,
    badge: '👑 VIP 1',
    crown: '🥉',
    icon: 'sparkles',
    entryTag: '⚡ BRONZE VIP ARRIVED',
    entryFrame: '',
    avatarFrame: 'Rose frame',
    floatingEntryAnimation: 'BANNER',
    micWave: {
      waveColor: '#CD7F32',
      waveColors: ['#CD7F32', '#B45309', '#D97706'],
      waveIntensity: 1.0,
      waveSpeed: 1.0,
      waveStyle: 'rings',
    },
    chatBubble: {
      bubbleName: 'Bronze Glass',
      bgGradient: ['#3A1F04', '#78350F'],
      textColor: '#FFFFFF',
      borderColor: '#CD7F32',
      borderRadius: 14,
      shadowColor: '#CD7F32',
    },
    roomTheme: {
      themeName: 'Warm Bronze Chamber',
      bgUrl: '',
      overlayGradient: ['rgba(58, 31, 4, 0.85)', 'rgba(15, 23, 42, 0.9)'],
      overlayOpacity: 0.85,
      particleType: 'stars',
    },
    nameEffect: {
      gradient: ['#F59E0B', '#CD7F32'],
      glowColor: '#CD7F32',
      isAnimated: true,
      prefixBadge: '🥉',
    },
    isVip: true,
    isSvip: false,
    isKing: false,
    isKingOfKings: false,
    isActive: true,
    sortOrder: 1,
  },
  {
    name: 'VIP Silver Knight',
    slug: 'vip-silver-knight',
    displayName: 'Silver Knight Package',
    vipLevel: 2,
    rarity: 'epic' as const,
    price: 15000,
    currency: 'DIAMONDS' as const,
    badge: '👑 VIP 2',
    crown: '🥈',
    icon: 'shield-checkmark',
    entryTag: '⚡ SILVER KNIGHT ARRIVED',
    entryFrame: '',
    avatarFrame: 'Silver glowing frame',
    floatingEntryAnimation: 'CENTER_AVATAR',
    micWave: {
      waveColor: '#94A3B8',
      waveColors: ['#94A3B8', '#E2E8F0', '#64748B'],
      waveIntensity: 1.1,
      waveSpeed: 1.1,
      waveStyle: 'rings',
    },
    chatBubble: {
      bubbleName: 'Silver Knight Bubble',
      bgGradient: ['#1E293B', '#334155'],
      textColor: '#FFFFFF',
      borderColor: '#94A3B8',
      borderRadius: 16,
      shadowColor: '#94A3B8',
    },
    roomTheme: {
      themeName: 'Knight Arena',
      bgUrl: '',
      overlayGradient: ['rgba(30, 41, 59, 0.85)', 'rgba(15, 23, 42, 0.9)'],
      overlayOpacity: 0.85,
      particleType: 'stars',
    },
    nameEffect: {
      gradient: ['#FFFFFF', '#CBD5E1', '#94A3B8'],
      glowColor: '#94A3B8',
      isAnimated: true,
      prefixBadge: '🥈',
    },
    isVip: true,
    isSvip: false,
    isKing: false,
    isKingOfKings: false,
    isActive: true,
    sortOrder: 2,
  },
  {
    name: 'VIP Gold Emperor',
    slug: 'vip-gold-emperor',
    displayName: 'Gold Emperor VIP',
    vipLevel: 3,
    rarity: 'legendary' as const,
    price: 50000,
    currency: 'DIAMONDS' as const,
    badge: '👑 VIP GOLD',
    crown: '👑',
    icon: 'crown',
    entryTag: '👑 GOLD EMPEROR IS HERE',
    entryFrame: '',
    avatarFrame: 'Gold Angel Wings',
    floatingEntryAnimation: 'VIP_ENTRANCE',
    micWave: {
      waveColor: '#F59E0B',
      waveColors: ['#F59E0B', '#FBBF24', '#D97706'],
      waveIntensity: 1.3,
      waveSpeed: 1.2,
      waveStyle: 'rings',
    },
    chatBubble: {
      bubbleName: 'Gold Emperor Bubble',
      bgGradient: ['#451A03', '#78350F'],
      textColor: '#FFFFFF',
      borderColor: '#F59E0B',
      borderRadius: 18,
      shadowColor: '#F59E0B',
    },
    roomTheme: {
      themeName: 'Imperial Gold Hall',
      bgUrl: '',
      overlayGradient: ['rgba(69, 26, 3, 0.85)', 'rgba(15, 23, 42, 0.9)'],
      overlayOpacity: 0.85,
      particleType: 'gold_sparkles',
    },
    nameEffect: {
      gradient: ['#FDE047', '#EAB308', '#CA8A04'],
      glowColor: '#F59E0B',
      isAnimated: true,
      prefixBadge: '👑',
    },
    isVip: true,
    isSvip: false,
    isKing: true,
    isKingOfKings: false,
    isActive: true,
    sortOrder: 3,
  },
  {
    name: 'King of Kings (88888)',
    slug: 'king-of-kings',
    displayName: '👑 KING OF KINGS SUPREME',
    vipLevel: 10,
    rarity: 'mythic' as const,
    price: 250000,
    currency: 'DIAMONDS' as const,
    badge: '👑 KING OF KINGS',
    crown: '👑👑',
    icon: 'crown-gold',
    entryTag: '👑 KING OF KINGS HAS ARRIVED',
    entryFrame: 'https://api.yaroapp.in/uploads/frames/king_frame.png',
    avatarFrame: 'Gold Angel Wings',
    floatingEntryAnimation: 'VIP_ENTRANCE',
    micWave: {
      waveColor: '#EAB308',
      waveColors: ['#FDE047', '#EAB308', '#CA8A04', '#A855F7'],
      waveIntensity: 1.6,
      waveSpeed: 1.3,
      waveStyle: 'fire',
    },
    chatBubble: {
      bubbleName: 'Supreme Luxury Gold Bubble',
      bgGradient: ['#3B0764', '#7C3AED', '#EAB308'],
      textColor: '#FFFFFF',
      borderColor: '#FDE047',
      borderRadius: 20,
      shadowColor: '#FDE047',
    },
    roomTheme: {
      themeName: "King's Golden Palace",
      bgUrl: '',
      overlayGradient: ['rgba(59, 7, 100, 0.85)', 'rgba(15, 23, 42, 0.9)'],
      overlayOpacity: 0.85,
      particleType: 'gold_sparkles',
    },
    nameEffect: {
      gradient: ['#FDE047', '#EC4899', '#A855F7'],
      glowColor: '#FDE047',
      isAnimated: true,
      prefixBadge: '👑',
    },
    entrySound: 'king_fanfare.mp3',
    particleEffect: 'gold_particles',
    isVip: true,
    isSvip: true,
    isKing: true,
    isKingOfKings: true,
    isActive: true,
    sortOrder: 4,
  },
];

export const INITIAL_SVIP_TIERS = [
  {
    name: 'VIP+',
    slug: 'vip-plus',
    level: 0,
    description: 'VIP+ Lynx: Blue Aura, faster level progression, and basic nobility entry.',
    badge: '👑 VIP+',
    icon: 'diamond',
    crown: '👑',
    price: 49000,
    currency: 'DIAMONDS' as const,
    durationDays: 30,
    features: {
      enableEntryEffect: true,
      enableEntryTag: true,
      enableEntryFrame: false,
      enableAvatarFrame: false,
      enableMicWave: true,
      enableChatBubble: true,
      enableRoomTheme: false,
      enableNameEffect: true,
      enableSpecialBadge: true,
      enableSpecialSound: false,
      enableParticles: false,
      enableAntiKick: false,
    },
    entryTagText: '👑 VIP+ HAS ENTERED',
    micWaveConfig: {
      waveColors: ['#3B82F6', '#1D4ED8'],
      intensity: 1.1,
    },
    chatBubbleConfig: {
      bubbleName: 'VIP+ Frost Sapphire Bubble',
      bgGradient: ['#1E3A8A', '#1E40AF'],
      textColor: '#FFFFFF',
      borderColor: '#60A5FA',
    },
    roomThemeConfig: {
      themeName: 'Sapphire Realm',
      bgUrl: '',
      overlayGradient: ['rgba(30, 58, 138, 0.85)', 'rgba(15, 23, 42, 0.9)'],
    },
    nameEffectConfig: {
      gradient: ['#93C5FD', '#3B82F6'],
      glowColor: '#3B82F6',
    },
    isActive: true,
    sortOrder: 0,
  },
  {
    name: 'SVIP 1 Knight',
    slug: 'svip-1',
    level: 1,
    description: 'Knight of the Realm: Blue Aura, custom mic wave, profile crest, and unlocked Avatar Frame.',
    badge: '🛡️ SVIP 1 KNIGHT',
    icon: 'shield',
    crown: '🛡️',
    price: 99000,
    currency: 'DIAMONDS' as const,
    durationDays: 30,
    features: {
      enableEntryEffect: true,
      enableEntryTag: true,
      enableEntryFrame: true,
      enableAvatarFrame: true,
      enableMicWave: true,
      enableChatBubble: true,
      enableRoomTheme: true,
      enableNameEffect: true,
      enableSpecialBadge: true,
      enableSpecialSound: false,
      enableParticles: true,
      enableAntiKick: true,
    },
    entryTagText: '🛡️ SVIP 1 KNIGHT HAS ENTERED',
    avatarFrameUrl: '/svip/frames/svip1_frame.png',
    micWaveConfig: {
      waveColors: ['#2563EB', '#3B82F6', '#60A5FA'],
      intensity: 1.2,
    },
    chatBubbleConfig: {
      bubbleName: 'Knight Amber Glass Bubble',
      bgGradient: ['#3A1F04', '#78350F'],
      textColor: '#FFFFFF',
      borderColor: '#F59E0B',
    },
    roomThemeConfig: {
      themeName: 'Sapphire Court',
      bgUrl: '',
      overlayGradient: ['rgba(30, 58, 138, 0.85)', 'rgba(15, 23, 42, 0.9)'],
    },
    nameEffectConfig: {
      gradient: ['#93C5FD', '#3B82F6', '#1D4ED8'],
      glowColor: '#3B82F6',
    },
    isActive: true,
    sortOrder: 1,
  },
  {
    name: 'SVIP 2 Count',
    slug: 'svip-2',
    level: 2,
    description: 'Count of Velvet: Purple royal radiance, custom chat bubble, frame, and visitor stealth.',
    badge: '👑 SVIP 2 COUNT',
    icon: 'diamond',
    crown: '👑',
    price: 180000,
    currency: 'DIAMONDS' as const,
    durationDays: 30,
    features: {
      enableEntryEffect: true,
      enableEntryTag: true,
      enableEntryFrame: true,
      enableAvatarFrame: true,
      enableMicWave: true,
      enableChatBubble: true,
      enableRoomTheme: true,
      enableNameEffect: true,
      enableSpecialBadge: true,
      enableSpecialSound: true,
      enableParticles: true,
      enableAntiKick: true,
    },
    entryTagText: '👑 SVIP 2 COUNT ARRIVED WITH ROYAL HONOR',
    avatarFrameUrl: '/svip/frames/svip2_frame.png',
    micWaveConfig: {
      waveColors: ['#A855F7', '#7C3AED', '#C084FC'],
      intensity: 1.3,
    },
    chatBubbleConfig: {
      bubbleName: 'Count Imperial Amethyst Bubble',
      bgGradient: ['#3B0764', '#581C87'],
      textColor: '#FFFFFF',
      borderColor: '#C084FC',
    },
    roomThemeConfig: {
      themeName: 'Imperial Velvet Hall',
      bgUrl: '',
      overlayGradient: ['rgba(59, 7, 100, 0.85)', 'rgba(15, 23, 42, 0.9)'],
    },
    nameEffectConfig: {
      gradient: ['#F0ABFC', '#C084FC', '#7C3AED'],
      glowColor: '#C084FC',
    },
    isActive: true,
    sortOrder: 2,
  },
  {
    name: 'SVIP 3 Duke',
    slug: 'svip-3',
    level: 3,
    description: 'Duke of Gold: White Wolf Sovereign Tag, Personal Room Card, and anti-kick immunity.',
    badge: '👑 SVIP 3 DUKE',
    icon: 'crown-gold',
    crown: '👑👑',
    price: 350000,
    currency: 'DIAMONDS' as const,
    durationDays: 30,
    features: {
      enableEntryEffect: true,
      enableEntryTag: true,
      enableEntryFrame: true,
      enableAvatarFrame: true,
      enableMicWave: true,
      enableChatBubble: true,
      enableRoomTheme: true,
      enableNameEffect: true,
      enableSpecialBadge: true,
      enableSpecialSound: true,
      enableParticles: true,
      enableAntiKick: true,
      enableInvisibleVisit: true,
    },
    entryTagText: '🐺 SVIP 3 WOLF SOVEREIGN HAS ENTERED',
    heroBadgeUrl: '/svip/svip3_tag.png',
    entryAnimationUrl: '/svip/svip3_tag.png',
    avatarFrameUrl: '/svip/frames/svip3_frame.png',
    micWaveConfig: {
      waveColors: ['#06B6D4', '#0284C7', '#38BDF8'],
      intensity: 1.4,
    },
    chatBubbleConfig: {
      bubbleName: 'Duke Cyan Crystal Bubble',
      bgGradient: ['#082F49', '#0369A1'],
      textColor: '#FFFFFF',
      borderColor: '#38BDF8',
    },
    roomThemeConfig: {
      themeName: 'Duke Personal Wolf Sanctuary',
      bgUrl: '',
      overlayGradient: ['rgba(8, 47, 73, 0.85)', 'rgba(15, 23, 42, 0.9)'],
    },
    nameEffectConfig: {
      gradient: ['#7DD3FC', '#06B6D4', '#0284C7'],
      glowColor: '#06B6D4',
    },
    isActive: true,
    sortOrder: 3,
  },
  {
    name: 'SVIP 4 Monarch',
    slug: 'svip-4',
    level: 4,
    description: 'Tiger Monarch: Roaring White Tiger Gold Badge, VIP 4 Chat Bubble, and Luxury Mic Theme.',
    badge: '🐯 SVIP 4 TIGER MONARCH',
    icon: 'crown-gold',
    crown: '👑👑👑',
    price: 700000,
    currency: 'DIAMONDS' as const,
    durationDays: 30,
    features: {
      enableEntryEffect: true,
      enableEntryTag: true,
      enableEntryFrame: true,
      enableAvatarFrame: true,
      enableMicWave: true,
      enableChatBubble: true,
      enableRoomTheme: true,
      enableNameEffect: true,
      enableSpecialBadge: true,
      enableSpecialSound: true,
      enableParticles: true,
      enableAntiKick: true,
      enableInvisibleVisit: true,
    },
    entryTagText: '🐯 SVIP 4 TIGER MONARCH HAS ENTERED',
    heroBadgeUrl: '/svip/svip4_badge.png',
    entryAnimationUrl: '/svip/svip4_badge.png',
    avatarFrameUrl: '/svip/frames/svip4_frame.png',
    micWaveConfig: {
      waveColors: ['#EF4444', '#F59E0B', '#DC2626'],
      intensity: 1.6,
    },
    chatBubbleConfig: {
      bubbleName: 'VIP 4 Imperial Gold Bubble',
      previewUrl: '/svip/chat_bubble_vip4.png',
      bgGradient: ['#450A0A', '#7F1D1D'],
      textColor: '#FFFFFF',
      borderColor: '#F59E0B',
    },
    roomThemeConfig: {
      themeName: 'Tiger Monarch Golden Palace',
      bgUrl: '',
      overlayGradient: ['rgba(127, 29, 29, 0.85)', 'rgba(15, 23, 42, 0.9)'],
    },
    nameEffectConfig: {
      gradient: ['#FCA5A5', '#EF4444', '#F59E0B'],
      glowColor: '#EF4444',
    },
    entrySound: 'fanfare_tiger.mp3',
    particles: 'fire_sparkles',
    isActive: true,
    sortOrder: 4,
  },
  {
    name: 'SVIP 5 Sovereign Supreme',
    slug: 'svip-5',
    level: 5,
    description: 'Supreme Sovereign: Permanent Achievement Badge showcase, Sovereign Theme, and Ultimate Immunity.',
    badge: '👑👑👑 SVIP 5 SOVEREIGN',
    icon: 'crown-gold',
    crown: '👑👑👑👑',
    price: 1500000,
    currency: 'DIAMONDS' as const,
    durationDays: 30,
    features: {
      enableEntryEffect: true,
      enableEntryTag: true,
      enableEntryFrame: true,
      enableAvatarFrame: true,
      enableMicWave: true,
      enableChatBubble: true,
      enableRoomTheme: true,
      enableNameEffect: true,
      enableSpecialBadge: true,
      enableSpecialSound: true,
      enableParticles: true,
      enableAntiKick: true,
      enableInvisibleVisit: true,
    },
    entryTagText: '🦁👑 SVIP 5 SOVEREIGN SUPREME HAS ENTERED',
    heroBadgeUrl: '/svip/svip5_badge.png',
    entryAnimationUrl: '/svip/svip5_badge.png',
    badgeUrl: '/svip/svip5_badge.png',
    avatarFrameUrl: '/svip/frames/svip5_frame.png',
    micWaveConfig: {
      waveColors: ['#FDE047', '#EAB308', '#CA8A04', '#A855F7'],
      intensity: 1.8,
    },
    chatBubbleConfig: {
      bubbleName: 'Sovereign Celestial Gold Bubble',
      bgGradient: ['#4C1D95', '#7C3AED', '#EAB308'],
      textColor: '#FFFFFF',
      borderColor: '#FDE047',
    },
    roomThemeConfig: {
      themeName: 'Sovereign Celestial Palace',
      bgUrl: '',
      overlayGradient: ['rgba(76, 29, 149, 0.85)', 'rgba(15, 23, 42, 0.9)'],
    },
    nameEffectConfig: {
      gradient: ['#FDE047', '#F472B6', '#C084FC'],
      glowColor: '#FDE047',
    },
    entrySound: 'fanfare_king.mp3',
    particles: 'gold_particles',
    isActive: true,
    sortOrder: 5,
  },
];

