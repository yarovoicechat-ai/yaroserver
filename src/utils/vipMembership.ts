import { getVipAssets } from './vipAssets';

export const vipLabel = (value: string = '') => String(value || '').replace(/SVIP/gi, 'VIP');

export const DEFAULT_VIP_RECHARGE_THRESHOLDS: Record<number, number> = {
  0: 50000,
  1: 100000,
  2: 250000,
  3: 500000,
  4: 1000000,
  5: 2000000,
};

export function resolveVipRechargeThreshold(plan: {
  level?: number;
  rechargeThreshold?: number;
  price?: number;
}): number {
  const configured = Number(plan?.rechargeThreshold || 0);
  if (configured > 0) return configured;
  const lvl = Number(plan?.level ?? 0);
  if (DEFAULT_VIP_RECHARGE_THRESHOLDS[lvl] !== undefined) {
    return DEFAULT_VIP_RECHARGE_THRESHOLDS[lvl];
  }
  return Math.max(0, Number(plan?.price || 0));
}

export function validateVipMedia(data: any): string | null {
  const isImage = (val: string) => /\.(png|jpe?g|webp|gif)(?:[?#]|$)/i.test(val);
  const isSvga = (val: string) => /\.svga(?:[?#]|$)/i.test(val);
  const isValidUrl = (val: string) => typeof val === 'string' && val.length <= 2048 && /^(https?:\/\/|\/api\/|\/uploads\/)/i.test(val);

  const checkMedia = (val: any, name: string, type: 'image' | 'svga') => {
    if (val === undefined || val === null || val === '') return null;
    if (!isValidUrl(val)) return `${name} must be a valid URL starting with http://, https://, or /uploads/`;
    if (type === 'svga' && !isSvga(val)) return `${name} must be a valid .svga animation URL`;
    if (type === 'image' && !isImage(val)) return `${name} must be a valid image (.png, .jpg, .webp, .gif) URL`;
    return null;
  };

  const fieldsToCheck: [string, 'image' | 'svga'][] = [
    ['entryAnimationUrl', 'svga'],
    ['avatarFrameUrl', 'svga'],
    ['entryPreviewUrl', 'image'],
    ['avatarFramePreviewUrl', 'image'],
  ];

  for (const [field, type] of fieldsToCheck) {
    const err = checkMedia(data[field], field, type);
    if (err) return err;
  }

  // Nested configurations check
  const nestedChecks = [
    { config: data.svipTagConfig, img: 'previewUrl', svga: 'animationUrl', label: 'Tag' },
    { config: data.profileBadgeConfig, img: 'previewUrl', svga: 'animationUrl', label: 'Badge' },
    { config: data.svipBubbleConfig, img: 'previewUrl', svga: 'animationUrl', label: 'Bubble' },
    { config: data.profileCardConfig, img: 'previewUrl', svga: 'animationUrl', label: 'Profile Card' },
    { config: data.micWaveConfig, img: 'previewUrl', svga: 'animationUrl', label: 'Mic Wave' },
    { config: data.giftBroadcastConfig, img: 'previewUrl', svga: 'animationUrl', label: 'Gift Broadcast' },
    { config: data.vipIdConfig, img: 'previewUrl', svga: 'animationUrl', label: 'VIP ID' },
  ];

  for (const item of nestedChecks) {
    if (item.config) {
      if (item.img && item.config[item.img]) {
        const err = checkMedia(item.config[item.img], `${item.label} Image`, 'image');
        if (err) return err;
      }
      if (item.svga && item.config[item.svga]) {
        const err = checkMedia(item.config[item.svga], `${item.label} SVGA`, 'svga');
        if (err) return err;
      }
    }
  }

  return null;
}

// Keep existing plan IDs, slugs and entitlements; the former SVIP tiers are VIP.
export function presentVipPlan(plan: any) {
  const level = Number(plan.level);
  const defaults = getVipAssets(level);
  const animated = (url: string) => /\.svga(?:[?#]|$)/i.test(url || '');
  const entryAnimationUrl = animated(plan.entryAnimationUrl) ? plan.entryAnimationUrl : defaults?.entry.animationUrl || '';
  const avatarFrameUrl = animated(plan.avatarFrameUrl) ? plan.avatarFrameUrl : defaults?.frame.animationUrl || '';
  const defaultBadgeAnim = defaults?.badge?.animationUrl || (level === 0 ? '/api/vip-assets/badge/vip_badge_0.svga' : '');
  const defaultBadgeImg = defaults?.badge?.imageUrl || (level === 0 ? '/api/vip-assets/badge/vip_badge_0.png' : '');
  const badgeAnimationUrl = animated(plan.profileBadgeConfig?.animationUrl)
    ? plan.profileBadgeConfig.animationUrl
    : (animated(plan.heroAnimationUrl) ? plan.heroAnimationUrl : defaultBadgeAnim);
  const badgePreviewUrl = plan.profileBadgeConfig?.previewUrl || plan.profileBadgeConfig?.iconUrl || plan.heroBadgePreviewUrl || plan.heroBadgeUrl || defaultBadgeImg;

  return {
    ...plan,
    rechargeThreshold: resolveVipRechargeThreshold(plan),
    name: vipLabel(plan.name),
    badge: vipLabel(plan.badge),
    description: vipLabel(plan.description),
    privileges: (plan.privileges || []).map((privilege: any) => ({
      ...privilege, title: vipLabel(privilege.title), description: vipLabel(privilege.description),
    })),
    entryAnimationUrl,
    entryPreviewUrl: plan.entryPreviewUrl || defaults?.entry.imageUrl || '',
    avatarFrameUrl,
    avatarFramePreviewUrl: plan.avatarFramePreviewUrl || defaults?.frame.imageUrl || '',
    profileBadgeConfig: {
      ...plan.profileBadgeConfig,
      animationUrl: badgeAnimationUrl,
      previewUrl: badgePreviewUrl,
      iconUrl: badgePreviewUrl,
      badgeName: plan.profileBadgeConfig?.badgeName || `${vipLabel(plan.name)} Crest`,
      enabled: plan.profileBadgeConfig?.enabled ?? true,
    },
    heroBadgeUrl: badgePreviewUrl,
    heroAnimationUrl: badgeAnimationUrl,
    heroBadgePreviewUrl: badgePreviewUrl,
  };
}

export function membershipAssets(plan: any) {
  const configured = presentVipPlan(plan);
  return {
    frame: plan.features?.enableAvatarFrame !== false && configured.avatarFrameUrl ? {
      id: `vip_frame_${plan.level}`, name: `VIP ${plan.level} Frame`,
      isActive: true,
      animationUrl: configured.avatarFrameUrl, imageUrl: configured.avatarFramePreviewUrl,
    } : null,
    entry: plan.features?.enableEntryEffect !== false && configured.entryAnimationUrl ? {
      id: `vip_entry_${plan.level}`, name: `VIP ${plan.level} Entry`,
      animationUrl: configured.entryAnimationUrl, imageUrl: configured.entryPreviewUrl,
      duration: 5500, isActive: true, animationType: 'FULL_SCREEN',
      metadata: { showAvatar: false, comingText: 'is coming' },
    } : null,
    badge: plan.features?.enableSpecialBadge !== false && configured.profileBadgeConfig?.animationUrl ? {
      id: `vip_badge_${plan.level}`, name: `VIP ${plan.level} Badge`,
      isActive: true,
      animationUrl: configured.profileBadgeConfig.animationUrl,
      imageUrl: configured.profileBadgeConfig.previewUrl,
    } : null,
  };
}
