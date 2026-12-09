const isExpired = (value: any): boolean => {
  const raw = value && typeof value === 'object' ? value.expiresAt : null;
  if (!raw) return false;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) && ms <= Date.now();
};

const hasUsableCosmeticAsset = (value: any): boolean => {
  if (!value || isExpired(value)) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') {
    return Boolean(
      value.animationUrl ||
      value.imageUrl ||
      value.frameOverlayUrl ||
      value.overlayUrl ||
      value.frameImageUrl ||
      value.image ||
      value.name ||
      value.id
    );
  }
  return false;
};

export function roomUserCosmetics(source: any, identity: any, vipExperience: any = {}) {
  const activeFrameAsset = hasUsableCosmeticAsset(source?.equippedFrameAsset) ? source.equippedFrameAsset : null;
  const frameExpired = isExpired(source?.equippedFrameAsset);
  const frame =
    activeFrameAsset ||
    identity?.avatarFrame ||
    (!frameExpired ? source?.equippedFrame : null) ||
    null;
  const entry =
    (hasUsableCosmeticAsset(source?.equippedEntryAsset) ? source.equippedEntryAsset : null) ||
    vipExperience?.entryAsset ||
    null;
  const tagExpired = isExpired(source?.equippedTagAsset);
  return {
    equippedFrame: frame,
    equippedFrameAsset: frame,
    equippedEntry: entry || (!isExpired(source?.equippedEntryAsset) ? source?.equippedEntry : null) || null,
    equippedEntryAsset: entry,
    equippedTag: !tagExpired ? (source?.equippedTag || null) : null,
    equippedTagAsset: !tagExpired ? (source?.equippedTagAsset || null) : null,
  };
}
