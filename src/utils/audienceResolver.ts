import mongoose from 'mongoose';
import { UserRole } from '../constants/user';

export type AudienceTargetType =
  | 'all_everyone'
  | 'all_users'
  | 'all_hosts'
  | 'all_staff'
  | 'vip_users'
  | 'online_users'
  | 'specific_roles'
  | 'specific_users';

export interface AudienceFilters {
  excludeBanned?: boolean;
  excludeFake?: boolean;
  onlineOnly?: boolean;
}

export interface AudienceSelection {
  targetType?: AudienceTargetType | string;
  roles?: string[];
  userIds?: Array<string | number>;
  filters?: AudienceFilters;
}

export const ALL_STAFF_ROLES: UserRole[] = [
  UserRole.OWNER,
  UserRole.OPERATOR,
  UserRole.COUNTRY_MANAGER,
  UserRole.STATE_MANAGER,
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.BD_LEADER,
  UserRole.BD,
  UserRole.AGENCY,
  UserRole.COIN_SELLER,
  UserRole.CUSTOMER_SUPPORT,
];

export const ALL_PLATFORM_ROLES: Array<{ value: UserRole; label: string; group: 'user' | 'host' | 'staff' }> = [
  { value: UserRole.USER, label: 'App Users', group: 'user' },
  { value: UserRole.HOST, label: 'Hosts', group: 'host' },
  { value: UserRole.AGENCY, label: 'Agencies', group: 'staff' },
  { value: UserRole.BD, label: 'BD', group: 'staff' },
  { value: UserRole.BD_LEADER, label: 'BD Leaders', group: 'staff' },
  { value: UserRole.COIN_SELLER, label: 'Coin Sellers', group: 'staff' },
  { value: UserRole.CUSTOMER_SUPPORT, label: 'Customer Support', group: 'staff' },
  { value: UserRole.ADMIN, label: 'Admins', group: 'staff' },
  { value: UserRole.SUPER_ADMIN, label: 'Super Admins', group: 'staff' },
  { value: UserRole.STATE_MANAGER, label: 'State Managers', group: 'staff' },
  { value: UserRole.COUNTRY_MANAGER, label: 'Country Managers', group: 'staff' },
  { value: UserRole.OPERATOR, label: 'Operators', group: 'staff' },
  { value: UserRole.OWNER, label: 'Owner', group: 'staff' },
];

const ROLE_ALIAS_MAP: Record<string, UserRole> = {
  owner: UserRole.OWNER,
  operator: UserRole.OPERATOR,
  countrymanager: UserRole.COUNTRY_MANAGER,
  'country-manager': UserRole.COUNTRY_MANAGER,
  country_manager: UserRole.COUNTRY_MANAGER,
  statemanager: UserRole.STATE_MANAGER,
  'state-manager': UserRole.STATE_MANAGER,
  state_manager: UserRole.STATE_MANAGER,
  superadmin: UserRole.SUPER_ADMIN,
  'super-admin': UserRole.SUPER_ADMIN,
  super_admin: UserRole.SUPER_ADMIN,
  admin: UserRole.ADMIN,
  bdleader: UserRole.BD_LEADER,
  'bd-leader': UserRole.BD_LEADER,
  bd_leader: UserRole.BD_LEADER,
  bd: UserRole.BD,
  agency: UserRole.AGENCY,
  agencies: UserRole.AGENCY,
  coinseller: UserRole.COIN_SELLER,
  'coin-seller': UserRole.COIN_SELLER,
  coin_seller: UserRole.COIN_SELLER,
  seller: UserRole.COIN_SELLER,
  sellers: UserRole.COIN_SELLER,
  customersupport: UserRole.CUSTOMER_SUPPORT,
  'customer-support': UserRole.CUSTOMER_SUPPORT,
  'customer-service': UserRole.CUSTOMER_SUPPORT,
  customer_support: UserRole.CUSTOMER_SUPPORT,
  cs: UserRole.CUSTOMER_SUPPORT,
  host: UserRole.HOST,
  hosts: UserRole.HOST,
  user: UserRole.USER,
  users: UserRole.USER,
};

export function normalizeRoleValue(raw: string): UserRole | null {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return null;
  if (ROLE_ALIAS_MAP[key]) return ROLE_ALIAS_MAP[key];
  const compact = key.replace(/[-_\s]/g, '');
  if (ROLE_ALIAS_MAP[compact]) return ROLE_ALIAS_MAP[compact];
  const exact = Object.values(UserRole).find((r) => r.toLowerCase() === key);
  return exact || null;
}

export function normalizeTargetType(raw?: string): AudienceTargetType {
  const key = String(raw || 'all_everyone').trim().toLowerCase().replace(/[-\s]/g, '_');
  if (['all', 'all_everyone', 'everyone'].includes(key)) return 'all_everyone';
  if (['all_users', 'users', 'regular_users'].includes(key)) return 'all_users';
  if (['all_hosts', 'hosts', 'host', 'approved_hosts'].includes(key)) return 'all_hosts';
  if (['all_staff', 'staff', 'direct_staff', 'senior_management', 'employees', 'team'].includes(key)) return 'all_staff';
  if (['vip', 'vip_users', 'svip'].includes(key)) return 'vip_users';
  if (['online', 'online_users'].includes(key)) return 'online_users';
  if (['specific_users', 'custom_users', 'user_ids'].includes(key)) return 'specific_users';
  if (['specific_roles', 'roles', 'custom_roles'].includes(key)) return 'specific_roles';
  return 'all_everyone';
}

export interface ResolvedAudienceQuery {
  query: Record<string, any>;
  targetType: AudienceTargetType;
  normalizedRoles: UserRole[];
  label: string;
}

export function buildAudienceQuery(selection: AudienceSelection = {}): ResolvedAudienceQuery {
  const targetType = normalizeTargetType(selection.targetType);
  const filters = selection.filters || {};
  const excludeBanned = filters.excludeBanned !== false;
  const excludeFake = filters.excludeFake !== false;
  const onlineOnly = Boolean(filters.onlineOnly);

  const andClauses: Record<string, any>[] = [
    { isDeleted: { $ne: true } },
    { status: { $ne: 'Deleted' } },
  ];

  if (excludeBanned) {
    andClauses.push({
      isBanned: { $ne: true },
      isBlocked: { $ne: true },
      status: { $nin: ['Blocked', 'Deleted'] },
    });
  }

  if (excludeFake) {
    andClauses.push({
      isFake: { $ne: true },
      isMockUser: { $ne: true },
      isTestAccount: { $ne: true },
      accountType: { $nin: ['fake', 'test'] },
    });
  }

  if (onlineOnly || targetType === 'online_users') {
    andClauses.push({ isOnline: true });
  }

  let normalizedRoles: UserRole[] = [];
  let label = 'Everyone (All Accounts)';

  switch (targetType) {
    case 'all_everyone':
      label = 'Everyone (All Users, Hosts & Staff)';
      break;

    case 'all_users':
      andClauses.push({ role: UserRole.USER });
      normalizedRoles = [UserRole.USER];
      label = 'All App Users';
      break;

    case 'all_hosts':
      andClauses.push({
        $or: [
          { role: UserRole.HOST },
          { 'hostTypes.0': { $exists: true } },
        ],
      });
      normalizedRoles = [UserRole.HOST];
      label = 'All Hosts';
      break;

    case 'all_staff':
      andClauses.push({ role: { $in: ALL_STAFF_ROLES } });
      normalizedRoles = [...ALL_STAFF_ROLES];
      label = 'All Staff & Management';
      break;

    case 'vip_users':
      andClauses.push({
        $or: [
          { isSvip: true },
          { svipLevel: { $gt: 0 } },
          { equippedVipId: { $nin: [null, ''] } },
          { equippedSvipId: { $nin: [null, ''] } },
          { 'ownedVipIds.0': { $exists: true } },
          { 'ownedSvipIds.0': { $exists: true } },
        ],
      });
      label = 'All VIP / SVIP / King Users';
      break;

    case 'online_users':
      label = 'Currently Online Users';
      break;

    case 'specific_roles': {
      const rawRoles = Array.isArray(selection.roles) ? selection.roles : [];
      normalizedRoles = Array.from(
        new Set(rawRoles.map(normalizeRoleValue).filter((r): r is UserRole => Boolean(r)))
      );
      if (normalizedRoles.length === 0) {
        // Return an impossible match so accidental empty role selection never spams everyone
        andClauses.push({ _id: { $in: [] } });
        label = 'No Roles Selected';
      } else {
        const includesHost = normalizedRoles.includes(UserRole.HOST);
        if (includesHost) {
          andClauses.push({
            $or: [
              { role: { $in: normalizedRoles } },
              { 'hostTypes.0': { $exists: true } },
            ],
          });
        } else {
          andClauses.push({ role: { $in: normalizedRoles } });
        }
        const roleLabels = normalizedRoles.map(
          (r) => ALL_PLATFORM_ROLES.find((item) => item.value === r)?.label || r
        );
        label = `Roles: ${roleLabels.join(', ')}`;
      }
      break;
    }

    case 'specific_users': {
      const rawIds = Array.isArray(selection.userIds) ? selection.userIds : [];
      const numericIds: number[] = [];
      const objectIds: mongoose.Types.ObjectId[] = [];
      const stringIds: string[] = [];

      for (const id of rawIds) {
        const s = String(id || '').trim();
        if (!s) continue;
        if (/^\d+$/.test(s)) {
          numericIds.push(Number(s));
        } else if (mongoose.Types.ObjectId.isValid(s)) {
          objectIds.push(new mongoose.Types.ObjectId(s));
        } else {
          stringIds.push(s);
        }
      }

      const idOr: Record<string, any>[] = [];
      if (numericIds.length) idOr.push({ userId: { $in: numericIds } });
      if (objectIds.length) idOr.push({ _id: { $in: objectIds } });
      if (stringIds.length) {
        idOr.push({ meethiId: { $in: stringIds } });
        idOr.push({ specialCode: { $in: stringIds } });
        idOr.push({ customDisplayId: { $in: stringIds } });
      }

      if (idOr.length === 0) {
        andClauses.push({ _id: { $in: [] } });
        label = 'No Specific User IDs Provided';
      } else {
        andClauses.push({ $or: idOr });
        label = `Specific Users (${rawIds.filter(Boolean).length} IDs)`;
      }
      break;
    }
  }

  return {
    query: { $and: andClauses },
    targetType,
    normalizedRoles,
    label,
  };
}
