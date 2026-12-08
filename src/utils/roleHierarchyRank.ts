import crypto from 'crypto';
import mongoose from 'mongoose';
import { User } from '../models/user.model';
import { Agency } from '../models/agency.model';
import { applyInAppRoleOption } from './appRoleService';

export const ROLE_RANK_ORDER: Record<string, number> = {
  owner: 100,
  operator: 90,
  countryManager: 86,
  stateManager: 83,
  superAdmin: 80,
  admin: 70,
  bdLeader: 40,
  bd: 30,
  teamLeader: 25,
  agency: 20,
  coinSeller: 18,
  customerSupport: 16,
  host: 10,
  user: 1,
};

const ROLE_DB_QUERY_VARIANTS: Record<string, string[]> = {
  owner: ['owner', 'Owner'],
  operator: ['operator', 'Operator'],
  countryManager: ['countryManager', 'country-manager', 'country_manager', 'countrymanager', 'Country Manager'],
  stateManager: ['stateManager', 'state-manager', 'state_manager', 'statemanager', 'State Manager'],
  superAdmin: ['superAdmin', 'super-admin', 'super_admin', 'superadmin', 'Super Admin'],
  admin: ['admin', 'Admin'],
  bdLeader: ['bdLeader', 'bd-leader', 'bd_leader', 'bdleader', 'BD Leader'],
  bd: ['bd', 'BD'],
  teamLeader: ['teamLeader', 'team-leader', 'team_leader', 'teamleader', 'Team Leader'],
  agency: ['agency', 'Agency'],
  coinSeller: ['coinSeller', 'coin-seller', 'coin_seller', 'coinseller', 'seller', 'Coin Seller'],
  customerSupport: ['customerSupport', 'customer-support', 'customer_support', 'customersupport', 'customerService', 'customer-service', 'support', 'cs', 'Customer Support'],
  host: ['host', 'Host'],
  user: ['user', 'User'],
};

export const ROLE_LABELS_MAP: Record<string, string> = {
  owner: 'Owner',
  operator: 'Operator',
  superAdmin: 'Super Admin',
  admin: 'Admin',
  countryManager: 'Country Manager',
  stateManager: 'State Manager',
  bdLeader: 'BD Leader',
  bd: 'BD',
  teamLeader: 'Team Leader',
  agency: 'Agency',
  coinSeller: 'Coin Seller',
  customerSupport: 'Customer Support',
  host: 'Host',
  user: 'User',
};

const ROLE_ALIASES: Record<string, string> = {
  owner: 'owner',
  operator: 'operator',
  superadmin: 'superAdmin',
  admin: 'admin',
  countrymanager: 'countryManager',
  statemanager: 'stateManager',
  bdleader: 'bdLeader',
  bd: 'bd',
  teamleader: 'teamLeader',
  agency: 'agency',
  coinseller: 'coinSeller',
  seller: 'coinSeller',
  customersupport: 'customerSupport',
  customerservice: 'customerSupport',
  support: 'customerSupport',
  host: 'host',
  user: 'user',
};

const ROLE_CODE_PREFIX: Record<string, string> = {
  operator: 'OPR',
  superAdmin: 'SA',
  admin: 'ADM',
  countryManager: 'CM',
  stateManager: 'SM',
  bdLeader: 'BDL',
  bd: 'BD',
  teamLeader: 'TL',
  agency: 'AGN',
  coinSeller: 'CS',
  customerSupport: 'SUP',
  host: 'HST',
};

export const REQUEST_TYPE_BY_ROLE: Record<string, string> = {
  operator: 'Operator Request',
  superAdmin: 'Super Admin Request',
  admin: 'Admin Request',
  countryManager: 'Country Manager Request',
  stateManager: 'State Manager Request',
  bdLeader: 'BD Leader Request',
  bd: 'BD Request',
  teamLeader: 'Team Leader Request',
  agency: 'Agency Request',
  coinSeller: 'Seller Request',
  customerSupport: 'Customer Service Request',
  host: 'Host Request',
};

export function normalizeCanonicalRole(rawRole?: string | null): string {
  const cleaned = String(rawRole || '')
    .trim()
    .replace(/\s*request$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return ROLE_ALIASES[cleaned] || 'user';
}

export function getRoleRank(rawRole?: string | null): number {
  const canonical = normalizeCanonicalRole(rawRole);
  return ROLE_RANK_ORDER[canonical] ?? 1;
}

export async function applyNormalizedRoleFlags(userDoc: any, targetRoleInput: string): Promise<{
  previousRole: string;
  newRole: string;
  direction: 'promoted' | 'downgraded' | 'unchanged';
}> {
  const previousRole = normalizeCanonicalRole(userDoc.role);
  const newRole = normalizeCanonicalRole(targetRoleInput);
  if (newRole === 'owner') {
    throw new Error('Cannot assign Owner role');
  }

  const prevRank = getRoleRank(previousRole);
  const nextRank = getRoleRank(newRole);
  const direction = nextRank > prevRank ? 'promoted' : nextRank < prevRank ? 'downgraded' : 'unchanged';

  userDoc.role = newRole;

  // Reset role booleans so old privileges don't linger after downgrade/role-switch
  userDoc.isSuperAdmin = newRole === 'superAdmin';
  userDoc.isAdmin = newRole === 'admin';
  userDoc.isCountryManager = newRole === 'countryManager';
  userDoc.isStateManager = newRole === 'stateManager';
  userDoc.isBdLeader = newRole === 'bdLeader';
  userDoc.isBd = newRole === 'bdLeader' || newRole === 'bd';
  userDoc.isBD = newRole === 'bdLeader' || newRole === 'bd';
  userDoc.isAgency = newRole === 'agency';
  userDoc.isAgencyOwner = newRole === 'agency';
  userDoc.hasAgency = newRole === 'agency' ? true : Boolean(userDoc.agencyId);
  userDoc.isCoinSeller = newRole === 'coinSeller';
  userDoc.isHost = newRole === 'host';
  userDoc.isApprovedHost = newRole === 'host';
  userDoc.isHostApproved = newRole === 'host';
  userDoc.hostingApproved = newRole === 'host';
  userDoc.hostStatus = newRole === 'host' ? 'approved' : 'none';
  userDoc.hostingStatus = newRole === 'host' ? 'approved' : 'none';

  // Ensure staff identifiers & panel/app access flags stay clean
  if (newRole !== 'user') {
    const prefix = ROLE_CODE_PREFIX[newRole] || 'EMP';
    if (!userDoc.employeeCode || !String(userDoc.employeeCode).startsWith(prefix)) {
      userDoc.employeeCode = `${prefix}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    }
    if (!userDoc.specialCode) {
      userDoc.specialCode = `${prefix}${Math.floor(1000 + Math.random() * 9000)}`;
    }
    if (!userDoc.referralCode) {
      userDoc.referralCode = userDoc.specialCode;
    }
  }

  if (['host', 'agency', 'bd', 'bdLeader'].includes(newRole)) {
    await applyInAppRoleOption(userDoc, newRole, { enableAppAccess: true });
  } else {
    userDoc.appRole = newRole;
    await userDoc.save();
  }

  if (newRole === 'agency') {
    const existingAgency = await Agency.findOne({ ownerId: userDoc._id, isDeleted: { $ne: true } });
    if (!existingAgency) {
      await Agency.create({
        name: userDoc.name ? `${userDoc.name} Agency` : `Agency ${userDoc.userId}`,
        code: userDoc.referralCode || userDoc.specialCode || `AGY${userDoc.userId}`,
        ownerId: userDoc._id,
        commissionRate: 2,
        status: 'active',
      }).catch(() => null);
    }
  }

  return { previousRole, newRole, direction };
}

export async function assignStrictHigherParent(targetUser: any, newParentUser: any): Promise<{
  oldParentId: any;
  oldParentRole: string;
  newParentRole: string;
}> {
  if (!targetUser || !newParentUser) {
    throw new Error('Both target member and new parent account are required');
  }
  if (String(targetUser._id) === String(newParentUser._id)) {
    throw new Error('Cannot transfer a member under themselves');
  }

  const targetRole = normalizeCanonicalRole(targetUser.role);
  const parentRole = normalizeCanonicalRole(newParentUser.role);
  const targetRank = getRoleRank(targetRole);
  const parentRank = getRoleRank(parentRole);

  if (parentRank <= targetRank) {
    const tLabel = ROLE_LABELS_MAP[targetRole] || targetRole;
    const pLabel = ROLE_LABELS_MAP[parentRole] || parentRole;
    throw new Error(
      `Invalid transfer: "${newParentUser.name || pLabel}" (${pLabel}) is not above "${targetUser.name || tLabel}" (${tLabel}). Select a higher role.`
    );
  }

  // Guard against direct circular reference
  const targetIdStr = String(targetUser._id);
  const parentPath = Array.isArray(newParentUser.hierarchyPath)
    ? newParentUser.hierarchyPath.map((x: any) => String(x))
    : [];
  if (parentPath.includes(targetIdStr) || String(newParentUser.parentId || '') === targetIdStr) {
    throw new Error('Circular hierarchy detected: target user is already above the selected parent');
  }

  const oldParentId = targetUser.parentId || targetUser.referredBy || null;
  const oldParentRole = targetUser.parentRole || '';

  // Clear direct hierarchy parent refs before rewriting from newParentUser
  targetUser.operatorId = undefined;
  targetUser.superAdminId = undefined;
  targetUser.adminId = undefined;
  targetUser.countryManagerId = undefined;
  targetUser.stateManagerId = undefined;
  targetUser.bdLeaderId = undefined;
  targetUser.bdId = undefined;
  targetUser.agencyId = undefined;

  // Inherit upstream hierarchy links from the new parent
  const upstreamFields = [
    'operatorId',
    'superAdminId',
    'adminId',
    'countryManagerId',
    'stateManagerId',
    'bdLeaderId',
    'bdId',
    'agencyId',
  ] as const;
  for (const field of upstreamFields) {
    if (newParentUser[field]) {
      targetUser[field] = newParentUser[field];
    }
  }

  // Assign direct parent pointer matching parentRole
  targetUser.parentId = newParentUser._id;
  targetUser.parentRole = parentRole;
  targetUser.referredBy = newParentUser._id;
  const parentRefCode = newParentUser.referralCode || newParentUser.specialCode || newParentUser.employeeCode || '';
  if (parentRefCode) {
    targetUser.referredByCode = parentRefCode;
    targetUser.invitedByCode = parentRefCode;
  }
  targetUser.invitedBy = newParentUser.name || parentRefCode || String(newParentUser.userId || '');
  targetUser.hierarchyPath = [
    ...(Array.isArray(newParentUser.hierarchyPath) ? newParentUser.hierarchyPath : []),
    newParentUser._id,
  ].filter((v, i, arr) => arr.findIndex((x) => String(x) === String(v)) === i);

  if (parentRole === 'operator') targetUser.operatorId = newParentUser._id;
  else if (parentRole === 'superAdmin') targetUser.superAdminId = newParentUser._id;
  else if (parentRole === 'admin') targetUser.adminId = newParentUser._id;
  else if (parentRole === 'countryManager') targetUser.countryManagerId = newParentUser._id;
  else if (parentRole === 'stateManager') targetUser.stateManagerId = newParentUser._id;
  else if (parentRole === 'bdLeader') targetUser.bdLeaderId = newParentUser._id;
  else if (parentRole === 'bd') targetUser.bdId = newParentUser._id;
  else if (parentRole === 'agency') {
    const ag = await Agency.findOne({ ownerId: newParentUser._id, isDeleted: { $ne: true } }).select('_id').lean();
    targetUser.agencyId = ag?._id || newParentUser._id;
  }

  await targetUser.save();

  return { oldParentId, oldParentRole, newParentRole: parentRole };
}

export async function findEligibleHigherParents(targetRoleInput: string, options?: {
  excludeUserId?: string;
  search?: string;
  limit?: number;
}) {
  const targetRole = normalizeCanonicalRole(targetRoleInput);
  const targetRank = getRoleRank(targetRole);
  const eligibleRoles = Object.entries(ROLE_RANK_ORDER)
    .filter(([, rank]) => rank > targetRank)
    .map(([role]) => role);

  if (eligibleRoles.length === 0) return [];

  const roleVariantList = Array.from(
    new Set(eligibleRoles.flatMap((role) => ROLE_DB_QUERY_VARIANTS[role] || [role]))
  );
  const roleOrClauses: any[] = [{ role: { $in: roleVariantList } }];
  if (eligibleRoles.includes('countryManager')) roleOrClauses.push({ isCountryManager: true });
  if (eligibleRoles.includes('stateManager')) roleOrClauses.push({ isStateManager: true });
  if (eligibleRoles.includes('superAdmin')) roleOrClauses.push({ isSuperAdmin: true });
  if (eligibleRoles.includes('admin')) roleOrClauses.push({ isAdmin: true });
  if (eligibleRoles.includes('bdLeader')) roleOrClauses.push({ isBdLeader: true });
  if (eligibleRoles.includes('bd')) roleOrClauses.push({ isBd: true }, { isBD: true });
  if (eligibleRoles.includes('agency')) roleOrClauses.push({ isAgency: true }, { isAgencyOwner: true });

  const andClauses: any[] = [
    { isDeleted: { $ne: true } },
    { isBlocked: { $ne: true } },
    { $or: roleOrClauses },
  ];

  if (options?.excludeUserId && mongoose.Types.ObjectId.isValid(options.excludeUserId)) {
    andClauses.push({ _id: { $ne: new mongoose.Types.ObjectId(options.excludeUserId) } });
  }

  const searchStr = String(options?.search || '').trim();
  if (searchStr) {
    const escaped = searchStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(escaped, 'i');
    const compactSearch = searchStr.toLowerCase().replace(/[^a-z0-9]/g, '');
    const matchingCanonicalRoles = eligibleRoles.filter((role) => {
      const label = (ROLE_LABELS_MAP[role] || role).toLowerCase().replace(/[^a-z0-9]/g, '');
      return label.includes(compactSearch) || role.toLowerCase().includes(compactSearch);
    });
    const orSearch: any[] = [
      { name: rx },
      { userName: rx },
      { email: rx },
      { phoneNumber: rx },
      { referralCode: rx },
      { specialCode: rx },
      { employeeCode: rx },
      { role: rx },
      { state: rx },
      { country: rx },
      { 'country.name': rx },
    ];
    if (matchingCanonicalRoles.length > 0) {
      const searchVariants = Array.from(
        new Set(matchingCanonicalRoles.flatMap((r) => ROLE_DB_QUERY_VARIANTS[r] || [r]))
      );
      orSearch.push({ role: { $in: searchVariants } });
    }
    if (/^\d+$/.test(searchStr)) {
      orSearch.push({ userId: Number(searchStr) });
    }
    andClauses.push({ $or: orSearch });
  }

  const docs = await User.find({ $and: andClauses })
    .select('_id userId name userName email phoneNumber role image referralCode specialCode employeeCode country state isCountryManager isStateManager isSuperAdmin isAdmin isBdLeader isBd isBD isAgency isAgencyOwner')
    .limit(500)
    .lean();

  const mapped = docs
    .map((u: any) => {
      let canonical = normalizeCanonicalRole(u.role);
      if (canonical === 'user') {
        if (u.isCountryManager) canonical = 'countryManager';
        else if (u.isStateManager) canonical = 'stateManager';
        else if (u.isSuperAdmin) canonical = 'superAdmin';
        else if (u.isAdmin) canonical = 'admin';
        else if (u.isBdLeader) canonical = 'bdLeader';
        else if (u.isBd || u.isBD) canonical = 'bd';
        else if (u.isAgency || u.isAgencyOwner) canonical = 'agency';
      }
      const countryName =
        typeof u.country === 'object' && u.country !== null
          ? String(u.country.name || '').trim()
          : String(u.country || '').trim();
      return {
        _id: String(u._id),
        userId: u.userId,
        name: u.name || u.userName || u.email || ROLE_LABELS_MAP[canonical] || 'Account',
        email: u.email || '',
        phoneNumber: u.phoneNumber || '',
        role: canonical,
        roleLabel: ROLE_LABELS_MAP[canonical] || canonical,
        roleRank: getRoleRank(canonical),
        referralCode: u.referralCode || u.specialCode || u.employeeCode || '',
        country: countryName,
        state: String(u.state || '').trim(),
      };
    })
    .filter((entry) => entry.roleRank > targetRank)
    .sort((a, b) => b.roleRank - a.roleRank || a.name.localeCompare(b.name));

  return mapped.slice(0, options?.limit || 150);
}
