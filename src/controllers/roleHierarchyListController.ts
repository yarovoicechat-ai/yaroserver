import { Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import { Agency } from '../models/agency.model';
import { HierarchyScopeService } from '../utils/hierarchyScope';
import { anonymizeSoftDeletedUser } from '../utils/accountScope';

const ROLE_KEY_ALIASES: Record<string, string[]> = {
  'super-admin': ['superAdmin', 'super-admin', 'super_admin'],
  'admin': ['admin'],
  'country-manager': ['countryManager', 'country-manager', 'country_manager'],
  'state-manager': ['stateManager', 'state-manager', 'state_manager'],
  'bd-leader': ['bdLeader', 'bd-leader', 'bd_leader'],
  'bd': ['bd', 'BD'],
  'agency': ['agency'],
  'operator': ['operator'],
  'seller': ['coinSeller', 'seller', 'coin-seller'],
  'host': ['host'],
};

const normalizeRoleBucket = (u: any): string => {
  const r = String(u?.role || '').trim().toLowerCase().replace(/[-_\s]/g, '');
  if (r === 'superadmin') return 'super-admin';
  if (r === 'admin') return 'admin';
  if (r === 'countrymanager') return 'country-manager';
  if (r === 'statemanager') return 'state-manager';
  if (r === 'bdleader') return 'bd-leader';
  if (r === 'bd' || u?.isBd || u?.isBD) return 'bd';
  if (r === 'agency' || u?.isAgency || u?.isAgencyOwner) return 'agency';
  if (r === 'operator') return 'operator';
  if (r === 'coinseller' || r === 'seller' || u?.isCoinSeller) return 'seller';
  if (r === 'host' || u?.isHost || u?.isApprovedHost || u?.hostStatus === 'approved') return 'host';
  return 'user';
};

const buildRoleQuery = (roleKey: string): Record<string, any> => {
  const key = String(roleKey || '').toLowerCase().trim();
  const aliases = ROLE_KEY_ALIASES[key];
  if (key === 'agency') {
    return {
      $or: [
        { role: { $in: aliases || ['agency'] } },
        { isAgency: true },
        { isAgencyOwner: true },
      ],
    };
  }
  if (key === 'bd') {
    return {
      $or: [
        { role: { $in: aliases || ['bd'] } },
        { isBd: true, isBdLeader: { $ne: true } },
        { isBD: true, isBdLeader: { $ne: true } },
      ],
    };
  }
  if (key === 'bd-leader') {
    return {
      $or: [
        { role: { $in: aliases || ['bdLeader', 'bd-leader', 'bd_leader'] } },
        { isBdLeader: true },
      ],
    };
  }
  if (key === 'host') {
    return {
      $or: [
        { role: 'host' },
        { isHost: true },
        { isApprovedHost: true },
        { hostStatus: 'approved' },
      ],
    };
  }
  return { role: { $in: aliases || [roleKey] } };
};

const safeString = (val: any): string => (val === null || val === undefined ? '' : String(val).trim());

/**
 * Recursively collects all subordinates under a root user (up to 6 levels deep, cycle-safe).
 */
async function collectSubordinates(rootUser: any, maxDepth = 6): Promise<any[]> {
  const rootIdStr = String(rootUser._id);
  const visitedIds = new Set<string>([rootIdStr]);
  const allFound: Array<any & { depth: number }> = [];

  // Preload agencies owned by root
  const rootAgencies = await Agency.find({ ownerId: rootUser._id, isDeleted: { $ne: true } })
    .select('_id')
    .lean();
  let frontierUserIds: mongoose.Types.ObjectId[] = [rootUser._id];
  let frontierCodes: string[] = [
    safeString(rootUser.referralCode),
    safeString(rootUser.specialCode),
  ].filter(Boolean);
  let frontierAgencyIds: mongoose.Types.ObjectId[] = rootAgencies.map((a: any) => a._id);

  for (let depth = 1; depth <= maxDepth; depth++) {
    if (!frontierUserIds.length && !frontierCodes.length && !frontierAgencyIds.length) break;

    const orClauses: any[] = [];
    if (frontierUserIds.length) {
      orClauses.push(
        { parentId: { $in: frontierUserIds } },
        { createdBy: { $in: frontierUserIds } },
        { referredBy: { $in: frontierUserIds } },
        { superAdminId: { $in: frontierUserIds } },
        { adminId: { $in: frontierUserIds } },
        { countryManagerId: { $in: frontierUserIds } },
        { stateManagerId: { $in: frontierUserIds } },
        { bdLeaderId: { $in: frontierUserIds } },
        { bdId: { $in: frontierUserIds } },
        { agencyId: { $in: frontierUserIds } }
      );
    }
    if (frontierAgencyIds.length) {
      orClauses.push({ agencyId: { $in: frontierAgencyIds } });
    }
    if (frontierCodes.length) {
      orClauses.push(
        { referredByCode: { $in: frontierCodes } },
        { invitedByCode: { $in: frontierCodes } }
      );
    }

    const batch = await User.find({
      isDeleted: { $ne: true },
      $or: orClauses,
    })
      .select(
        'userId name userName email phoneNumber image gender role isBlocked isActive isOnline lastOnline specialCode referralCode coins diamonds beans sellerCoins level wealthLevel charmLevel country state district isHost isApprovedHost hostStatus isAgency isAgencyOwner isBd isBD isBdLeader isCoinSeller agencyId parentId createdAt'
      )
      .limit(1500)
      .lean();

    const nextUserIds: mongoose.Types.ObjectId[] = [];
    const nextCodes: string[] = [];

    for (const u of batch) {
      const idStr = String(u._id);
      if (visitedIds.has(idStr)) continue;
      visitedIds.add(idStr);
      allFound.push({ ...u, depth });
      nextUserIds.push(u._id as any);
      if (u.referralCode) nextCodes.push(String(u.referralCode).trim());
      if (u.specialCode) nextCodes.push(String(u.specialCode).trim());
    }

    if (nextUserIds.length) {
      const nextAgencies = await Agency.find({ ownerId: { $in: nextUserIds }, isDeleted: { $ne: true } })
        .select('_id')
        .lean();
      frontierAgencyIds = nextAgencies.map((a: any) => a._id);
    } else {
      frontierAgencyIds = [];
    }

    frontierUserIds = nextUserIds;
    frontierCodes = [...new Set(nextCodes)];
    if (allFound.length >= 2500) break;
  }

  return allFound;
}

/**
 * GET /api/admin/roles/:roleKey/list
 * Unified enterprise role directory (Super Admin, Admin, Country Manager, State Manager, BD Leader, BD, Agency)
 */
export const getUnifiedRoleList = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const roleKey = String(req.params.roleKey || '').toLowerCase().trim();
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || 'all').toLowerCase().trim();
    const region = String(req.query.region || '').trim();
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(50, Math.max(5, parseInt(String(req.query.limit || '15'), 10) || 15));

    const scopeFilter = await HierarchyScopeService.buildUserScope({
      id: String(authUser.id || authUser._id),
      role: String(authUser.role || ''),
    });

    const andConditions: any[] = [{ isDeleted: { $ne: true } }, buildRoleQuery(roleKey)];
    if (scopeFilter && Object.keys(scopeFilter).length > 0) {
      andConditions.push(scopeFilter);
    }

    if (status === 'active') {
      andConditions.push({ isBlocked: { $ne: true } });
    } else if (status === 'suspended' || status === 'blocked') {
      andConditions.push({ isBlocked: true });
    }

    if (region) {
      const rx = new RegExp(region.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      andConditions.push({
        $or: [{ 'country.name': rx }, { country: rx }, { state: rx }, { district: rx }],
      });
    }

    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const num = Number(search);
      const searchOr: any[] = [
        { name: rx },
        { email: rx },
        { phoneNumber: rx },
        { specialCode: rx },
        { referralCode: rx },
        { meethiId: rx },
        { state: rx },
        { district: rx },
      ];
      if (!Number.isNaN(num) && num > 0) searchOr.push({ userId: num });
      andConditions.push({ $or: searchOr });
    }

    const filter = andConditions.length > 1 ? { $and: andConditions } : andConditions[0];
    const [total, members] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select(
          'userId name userName email phoneNumber image gender role isBlocked isActive isOnline lastOnline specialCode referralCode coins diamonds beans sellerCoins level country state district isHost isAgency isAgencyOwner isBd isBD isBdLeader agencyId parentId createdAt'
        )
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);

    // Summary KPIs across the role
    const baseStatsFilter =
      scopeFilter && Object.keys(scopeFilter).length > 0
        ? { $and: [{ isDeleted: { $ne: true } }, buildRoleQuery(roleKey), scopeFilter] }
        : { $and: [{ isDeleted: { $ne: true } }, buildRoleQuery(roleKey)] };

    const [totalAll, suspendedAll, onlineAll, sumsAgg] = await Promise.all([
      User.countDocuments(baseStatsFilter),
      User.countDocuments({ ...baseStatsFilter, isBlocked: true }),
      User.countDocuments({ ...baseStatsFilter, isOnline: true }),
      User.aggregate([
        { $match: baseStatsFilter },
        {
          $group: {
            _id: null,
            totalCoins: { $sum: { $ifNull: ['$coins', 0] } },
            totalDiamonds: { $sum: { $ifNull: ['$diamonds', 0] } },
            totalBeans: { $sum: { $ifNull: ['$beans', 0] } },
          },
        },
      ]),
    ]);

    // Attach agency details & direct subordinate counts for each member on current page
    const memberIds = members.map((m: any) => m._id);
    const ownedAgencies = await Agency.find({ ownerId: { $in: memberIds }, isDeleted: { $ne: true } })
      .select('_id ownerId name code commissionRate balance status')
      .lean();
    const agencyByOwner = new Map<string, any>();
    for (const ag of ownedAgencies) {
      agencyByOwner.set(String(ag.ownerId), ag);
    }

    const enrichedMembers = await Promise.all(
      members.map(async (m: any) => {
        const ownedAg = agencyByOwner.get(String(m._id));
        const directOr: any[] = [
          { parentId: m._id },
          { createdBy: m._id },
          { referredBy: m._id },
          { bdId: m._id },
          { bdLeaderId: m._id },
          { stateManagerId: m._id },
          { countryManagerId: m._id },
          { agencyId: m._id },
        ];
        if (ownedAg?._id) directOr.push({ agencyId: ownedAg._id });
        if (m.referralCode) directOr.push({ referredByCode: m.referralCode });
        if (m.specialCode) directOr.push({ referredByCode: m.specialCode });

        const directTeamCount = await User.countDocuments({
          _id: { $ne: m._id },
          isDeleted: { $ne: true },
          $or: directOr,
        });

        const countryLabel =
          typeof m.country === 'object' && m.country !== null
            ? m.country.name || ''
            : String(m.country || '');

        return {
          ...m,
          roleBucket: normalizeRoleBucket(m),
          countryName: countryLabel,
          beans: Number(m.beans || m.coins || 0),
          diamonds: Number(m.diamonds || 0),
          directTeamCount,
          agencyInfo: ownedAg
            ? {
                id: String(ownedAg._id),
                name: ownedAg.name,
                code: ownedAg.code,
                commissionRate: ownedAg.commissionRate || 15,
                balance: ownedAg.balance || 0,
              }
            : null,
        };
      })
    );

    const sums = sumsAgg[0] || { totalCoins: 0, totalDiamonds: 0, totalBeans: 0 };

    return res.status(200).json({
      success: true,
      data: {
        roleKey,
        members: enrichedMembers,
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        stats: {
          total: totalAll,
          active: Math.max(0, totalAll - suspendedAll),
          suspended: suspendedAll,
          online: onlineAll,
          totalBeans: Number(sums.totalBeans || sums.totalCoins || 0),
          totalDiamonds: Number(sums.totalDiamonds || 0),
        },
      },
    });
  } catch (err: any) {
    console.error('Error in getUnifiedRoleList:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to load role list' });
  }
};

/**
 * GET /api/admin/roles/member/:id/downline
 * Recursive downline directory + role breakdown + live performance analytics for ANY member
 */
export const getMemberDownlineAndPerformance = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { id } = req.params;
    const roleFilter = String(req.query.roleFilter || 'all').toLowerCase().trim();
    const search = String(req.query.search || '').toLowerCase().trim();

    let member: any = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      member = await User.findById(id)
        .select(
          'userId name userName email phoneNumber image gender role isBlocked isActive isOnline lastOnline specialCode referralCode coins diamonds beans level country state district isHost isAgency isAgencyOwner isBd isBD isBdLeader agencyId createdAt'
        )
        .lean();
    } else if (!Number.isNaN(Number(id))) {
      member = await User.findOne({ userId: Number(id) })
        .select(
          'userId name userName email phoneNumber image gender role isBlocked isActive isOnline lastOnline specialCode referralCode coins diamonds beans level country state district isHost isAgency isAgencyOwner isBd isBD isBdLeader agencyId createdAt'
        )
        .lean();
    }

    if (!member) {
      return res.status(404).json({ success: false, message: 'Member not found' });
    }

    const allSubordinates = await collectSubordinates(member, 6);

    const roleCounts: Record<string, number> = {
      all: allSubordinates.length,
      'admin': 0,
      'country-manager': 0,
      'state-manager': 0,
      'bd-leader': 0,
      'bd': 0,
      'agency': 0,
      'host': 0,
      'user': 0,
    };

    const rolePerfMap: Record<string, { roleKey: string; count: number; active: number; online: number; beans: number; diamonds: number }> = {};

    let totalTeamBeans = 0;
    let totalTeamDiamonds = 0;
    let activeMembers = 0;
    let onlineNow = 0;

    const normalizedSubs = allSubordinates.map((sub: any) => {
      const bucket = normalizeRoleBucket(sub);
      roleCounts[bucket] = (roleCounts[bucket] || 0) + 1;

      const subBeans = Number(sub.beans || sub.coins || 0);
      const subDiamonds = Number(sub.diamonds || 0);
      const isActive = !sub.isBlocked;
      const isOnline = Boolean(sub.isOnline);

      totalTeamBeans += subBeans;
      totalTeamDiamonds += subDiamonds;
      if (isActive) activeMembers += 1;
      if (isOnline) onlineNow += 1;

      if (!rolePerfMap[bucket]) {
        rolePerfMap[bucket] = { roleKey: bucket, count: 0, active: 0, online: 0, beans: 0, diamonds: 0 };
      }
      rolePerfMap[bucket].count += 1;
      if (isActive) rolePerfMap[bucket].active += 1;
      if (isOnline) rolePerfMap[bucket].online += 1;
      rolePerfMap[bucket].beans += subBeans;
      rolePerfMap[bucket].diamonds += subDiamonds;

      const countryName =
        typeof sub.country === 'object' && sub.country !== null
          ? sub.country.name || ''
          : String(sub.country || '');

      return {
        _id: String(sub._id),
        userId: sub.userId,
        name: sub.name || sub.userName || 'User',
        email: sub.email || '',
        phoneNumber: sub.phoneNumber || '',
        image: sub.image || '',
        role: sub.role,
        roleBucket: bucket,
        depth: sub.depth,
        isBlocked: Boolean(sub.isBlocked),
        isOnline,
        countryName,
        state: sub.state || '',
        district: sub.district || '',
        beans: subBeans,
        diamonds: subDiamonds,
        level: sub.wealthLevel || sub.level || 1,
        createdAt: sub.createdAt,
      };
    });

    const filteredSubs = normalizedSubs.filter((s) => {
      const roleMatch = roleFilter === 'all' || s.roleBucket === roleFilter;
      const searchMatch =
        !search ||
        s.name.toLowerCase().includes(search) ||
        String(s.userId || '').includes(search) ||
        s.email.toLowerCase().includes(search) ||
        s.phoneNumber.includes(search) ||
        s.state.toLowerCase().includes(search) ||
        s.countryName.toLowerCase().includes(search);
      return roleMatch && searchMatch;
    });

    // Sort by performance (beans desc) then depth asc
    filteredSubs.sort((a, b) => b.beans - a.beans || a.depth - b.depth);

    const ownedAgency = await Agency.findOne({ ownerId: member._id, isDeleted: { $ne: true } })
      .select('_id name code commissionRate balance status')
      .lean();

    return res.status(200).json({
      success: true,
      data: {
        member: {
          ...member,
          _id: String(member._id),
          roleBucket: normalizeRoleBucket(member),
          beans: Number(member.beans || member.coins || 0),
          diamonds: Number(member.diamonds || 0),
          countryName:
            typeof member.country === 'object' && member.country !== null
              ? member.country.name || ''
              : String(member.country || ''),
          agencyInfo: ownedAgency || null,
        },
        roleCounts,
        performance: {
          totalTeamMembers: allSubordinates.length,
          activeMembers,
          onlineNow,
          totalTeamBeans,
          totalTeamDiamonds,
          totalTeamHosts: roleCounts['host'] || 0,
          totalTeamAgencies: roleCounts['agency'] || 0,
          roleBreakdown: Object.values(rolePerfMap).sort((a, b) => b.beans - a.beans),
        },
        subordinates: filteredSubs,
      },
    });
  } catch (err: any) {
    console.error('Error in getMemberDownlineAndPerformance:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to load downline & performance' });
  }
};

/**
 * PATCH /api/admin/roles/member/:id/toggle-block
 */
export const toggleUnifiedMemberBlock = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'Member not found' });
    if (String(target.role).toLowerCase() === 'owner') {
      return res.status(403).json({ success: false, message: 'Owner account cannot be blocked' });
    }

    target.isBlocked = !target.isBlocked;
    await target.save();
    return res.status(200).json({
      success: true,
      message: `Account ${target.isBlocked ? 'suspended' : 'activated'} successfully`,
      data: { _id: target._id, isBlocked: target.isBlocked },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * POST /api/admin/roles/member/:id/reset-password
 */
export const resetUnifiedMemberPassword = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const target: any = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'Member not found' });
    if (String(target.role).toLowerCase() === 'owner' && String(authUser.role).toLowerCase() !== 'owner') {
      return res.status(403).json({ success: false, message: 'Only Owner can reset Owner password' });
    }

    const newPassword = `Yaro@${crypto.randomBytes(3).toString('hex').toUpperCase()}!`;
    target.password = await bcrypt.hash(newPassword, 10);
    await target.save();

    return res.status(200).json({
      success: true,
      message: 'Password reset successfully',
      data: { newPassword },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * DELETE /api/admin/roles/member/:id
 */
export const deleteUnifiedMember = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser || !['owner', 'operator', 'superadmin', 'super-admin'].includes(String(authUser.role || '').toLowerCase())) {
      return res.status(403).json({ success: false, message: 'Insufficient privileges to delete member' });
    }

    const target: any = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'Member not found' });
    if (String(target.role).toLowerCase() === 'owner') {
      return res.status(403).json({ success: false, message: 'Owner account cannot be deleted' });
    }

    anonymizeSoftDeletedUser(target);
    target.isDeleted = true;
    target.isBlocked = true;
    await target.save();

    return res.status(200).json({ success: true, message: 'Member account soft-deleted' });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
