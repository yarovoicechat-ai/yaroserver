export const normalizeRoomPowerId = (value: unknown): string =>
  String(value ?? '').trim().replace(/^room_/i, '').toLowerCase();

const expandRoomPowerAliases = (value: unknown): string[] => {
  const base = normalizeRoomPowerId(value);
  if (!base) return [];
  const aliases = [base];
  if (/^10000\d{3}$/.test(base)) {
    aliases.push(`100000000${base.slice(5)}`.slice(-10));
  } else if (/^1000000\d{3}$/.test(base)) {
    aliases.push(`10000${base.slice(-3)}`);
  }
  return aliases;
};

export const normalizeAllowedRoomIds = (values: unknown): string[] => {
  const list = Array.isArray(values)
    ? values
    : typeof values === 'string'
      ? values.split(/[\s,;]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = String(item ?? '').trim().replace(/^room_/i, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
};

export const isRoomAllowedForPowers = (
  account: any,
  targetRoomIds?: string | string[] | null,
): boolean => {
  const assigned = account?.officialPowers || {};
  if (assigned.isFullPower === true) return true;
  const scope = assigned.roomScope === 'selected' ? 'selected' : 'all';
  if (scope !== 'selected') return true;
  if (!targetRoomIds || (Array.isArray(targetRoomIds) && targetRoomIds.length === 0)) {
    return true;
  }
  const allowed = new Set(
    normalizeAllowedRoomIds(assigned.allowedRoomIds).flatMap((id) => expandRoomPowerAliases(id)),
  );
  if (allowed.size === 0) return false;
  const candidates = (Array.isArray(targetRoomIds) ? targetRoomIds : [targetRoomIds])
    .flatMap((id) => expandRoomPowerAliases(id))
    .filter(Boolean);
  return candidates.some((cand) => allowed.has(cand));
};

export const explicitRoomPowers = (account: any, targetRoomIds?: string | string[] | null) => {
  const assigned = account?.officialPowers || {};
  const fullPower = assigned.isFullPower === true;
  const roomScope: 'all' | 'selected' = fullPower ? 'all' : (assigned.roomScope === 'selected' ? 'selected' : 'all');
  const allowedRoomIds = normalizeAllowedRoomIds(assigned.allowedRoomIds);
  const roomInScope = isRoomAllowedForPowers(account, targetRoomIds);

  const rawManager = account?.isGlobalRoomManager === true || assigned.isGlobalRoomManager === true || fullPower;
  const manager = roomInScope && rawManager;
  const canBanRoom = roomInScope && (manager || assigned.canBanRoom === true);
  const canBanUser = roomInScope && (manager || assigned.canBanUser === true);
  const canBanDevice = fullPower || assigned.canBanDevice === true;
  const canManageAdmins = fullPower || assigned.canManageAdmins === true;
  const canAssignRoomAdmin = roomInScope && (fullPower || assigned.canAssignRoomAdmin === true);
  const canGhostEntry = roomInScope && (manager || assigned.canGhostEntry === true);
  const canBypassRoomLock = roomInScope && (manager || canGhostEntry || assigned.canBypassRoomLock === true);
  const canKickAnyUser = roomInScope && (manager || assigned.canKickAnyUser === true);
  const canMuteAnyUser = roomInScope && (manager || assigned.canMuteAnyUser === true);
  const canLockAnySeat = roomInScope && (manager || assigned.canLockAnySeat === true);
  const hasRoomImmunity =
    roomInScope &&
    (manager || canBanRoom || canBanUser || canGhostEntry || canBypassRoomLock || canKickAnyUser || canMuteAnyUser || canLockAnySeat);

  const assetGrantMode: 'none' | 'quota' | 'full' = fullPower
    ? 'full'
    : assigned.assetGrantMode === 'full'
      ? 'full'
      : assigned.assetGrantMode === 'quota' || assigned.canGrantAssets === true
        ? 'quota'
        : 'none';
  const canGrantAssets = fullPower || assetGrantMode !== 'none' || assigned.canGrantAssets === true;
  const canManageVip = fullPower || assigned.canManageVip === true;

  const stealthEnabled = Boolean(assigned?.ghostSettings?.stealthEnabled);
  const hideEntryAndFrame = Boolean(assigned?.ghostSettings?.hideEntryAndFrame);

  return {
    isGlobalRoomManager: manager,
    isFullPower: fullPower,
    roomScope,
    allowedRoomIds,
    canBanRoom,
    canBanUser,
    canBanDevice,
    canManageAdmins,
    canAssignRoomAdmin,
    canGhostEntry,
    canBypassRoomLock,
    canKickAnyUser,
    canMuteAnyUser,
    canLockAnySeat,
    hasRoomImmunity,
    canGrantAssets,
    assetGrantMode,
    canManageVip,
    ghostSettings: {
      stealthEnabled,
      hideEntryAndFrame,
    },
  };
};

export const hasAnyOfficialPowerAccess = (account: any): boolean => {
  const powers = explicitRoomPowers(account);
  return Boolean(
    powers.isFullPower ||
    powers.isGlobalRoomManager ||
    powers.canBanRoom ||
    powers.canBanUser ||
    powers.canBanDevice ||
    powers.canManageAdmins ||
    powers.canAssignRoomAdmin ||
    powers.canGhostEntry ||
    powers.canBypassRoomLock ||
    powers.canKickAnyUser ||
    powers.canMuteAnyUser ||
    powers.canLockAnySeat ||
    powers.canGrantAssets ||
    powers.canManageVip
  );
};
