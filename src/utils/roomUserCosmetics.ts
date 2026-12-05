const hasUsableCosmeticAsset = (value: any): boolean => {
  if (!value) return false;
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
  const frame =
    (hasUsableCosmeticAsset(source?.equippedFrameAsset) ? source.equippedFrameAsset : null) ||
    identity?.avatarFrame ||
    source?.equippedFrame ||
    null;
  const entry =
    (hasUsableCosmeticAsset(source?.equippedEntryAsset) ? source.equippedEntryAsset : null) ||
    vipExperience?.entryAsset ||
    null;
  return {
    equippedFrame: frame,
    equippedFrameAsset: frame,
    equippedEntry: entry || source?.equippedEntry || null,
    equippedEntryAsset: entry,
  };
}
