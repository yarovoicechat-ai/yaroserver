import { Request, Response } from 'express';
import { User } from '../models/user.model';
import { AuthRequest } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import { generateSecureHash } from '../utils/passwordHelper';
import { generateStrongPassword, logActivity } from './emsController';
import mongoose from 'mongoose';
import { HierarchyScopeService } from '../utils/hierarchyScope';
import { anonymizeSoftDeletedUser } from '../utils/accountScope';

// Helper to build a safe query for _id or userId
const getSafeUserQuery = (id: string, role?: string) => {
  const isObjId = mongoose.Types.ObjectId.isValid(id);
  const numId = Number(id);

  const filter: any = { isDeleted: false };
  if (role) filter.role = role;

  if (isObjId && !isNaN(numId)) {
    filter.$or = [{ _id: id }, { userId: numId }];
  } else if (isObjId) {
    filter._id = id;
  } else if (!isNaN(numId)) {
    filter.userId = numId;
  } else {
    return null;
  }
  return filter;
};

// ─── GET: Operator List with aggregations ──────────────────────────────────────
export const listOperators = async (req: AuthRequest, res: Response) => {
  try {
    const { search, status, page = 1, limit = 20 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const actor = req.user!;
    const matchStage: any = {
      $and: [
        HierarchyScopeService.buildUserScope({ id: String(actor.id), role: actor.role }),
        { role: 'operator', isDeleted: false },
      ],
    };
    if (status === 'active') matchStage.isBlocked = false;
    if (status === 'suspended') matchStage.isBlocked = true;
    if (search) {
      const searchStr = String(search).trim();
      const escapedSearch = searchStr.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const q = new RegExp(escapedSearch, 'i');
      const searchNum = Number(searchStr);
      matchStage.$and.push({
        $or: [
          { name: q },
          { email: q },
          { phoneNumber: q },
          { meethiId: q },
          ...(isNaN(searchNum) ? [] : [{ userId: searchNum }])
        ]
      });
    }

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const [operators, total] = await Promise.all([
      User.find(matchStage)
        .select('userId name email phoneNumber image role isBlocked isActive isOnline lastOnline coins diamonds createdAt country specialCode agencyId createdBy')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      User.countDocuments(matchStage),
    ]);

    // Enhance each operator with counts & recruited lists
    const enrichedOperators = await Promise.all(
      operators.map(async (opr) => {
        const oprObjId = opr._id;

        const [
          activeSuperAdminsCount, newSuperAdminsCount,
          activeAdminsCount, newAdminsCount,
          activeAgenciesCount, newAgenciesCount,
          activeHostsCount, newHostsCount,
          recruitedSuperAdmins, recruitedAdmins, recruitedAgencies
        ] = await Promise.all([
          User.countDocuments({ role: 'superAdmin', operatorId: oprObjId, isBlocked: false, isDeleted: false }),
          User.countDocuments({ role: 'superAdmin', operatorId: oprObjId, isDeleted: false, createdAt: { $gte: thirtyDaysAgo } }),
          User.countDocuments({ role: 'admin', operatorId: oprObjId, isBlocked: false, isDeleted: false }),
          User.countDocuments({ role: 'admin', operatorId: oprObjId, isDeleted: false, createdAt: { $gte: thirtyDaysAgo } }),
          User.countDocuments({ role: 'agency', operatorId: oprObjId, isBlocked: false, isDeleted: false }),
          User.countDocuments({ role: 'agency', operatorId: oprObjId, isDeleted: false, createdAt: { $gte: thirtyDaysAgo } }),
          User.countDocuments({ role: 'host', operatorId: oprObjId, isBlocked: false, isDeleted: false }),
          User.countDocuments({ role: 'host', operatorId: oprObjId, isDeleted: false, createdAt: { $gte: thirtyDaysAgo } }),
          User.find({ role: 'superAdmin', operatorId: oprObjId, isDeleted: false })
            .select('userId name email phoneNumber specialCode referralCode isBlocked createdAt')
            .lean(),
          User.find({ role: 'admin', operatorId: oprObjId, isDeleted: false })
            .select('userId name email phoneNumber specialCode referralCode isBlocked createdAt')
            .lean(),
          User.find({ role: 'agency', operatorId: oprObjId, isDeleted: false })
            .select('userId name email phoneNumber specialCode referralCode isBlocked createdAt')
            .lean(),
        ]);

        return {
          ...opr,
          activeSuperAdminsCount,
          newSuperAdminsCount,
          activeAdminsCount,
          newAdminsCount,
          activeAgenciesCount,
          newAgenciesCount,
          activeHostsCount,
          newHostsCount,
          recruitedSuperAdmins,
          recruitedAdmins,
          recruitedAgencies,
        };
      })
    );

    // Aggregated stats
    const stats = await User.aggregate([
      { $match: { role: 'operator', isDeleted: false } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ['$isBlocked', false] }, 1, 0] } },
          suspended: { $sum: { $cond: [{ $eq: ['$isBlocked', true] }, 1, 0] } },
          totalCoins: { $sum: '$coins' },
          totalDiamonds: { $sum: '$diamonds' },
        },
      },
    ]);

    return sendResponse(res, 200, true, 'Operators fetched', {
      operators: enrichedOperators,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
      stats: stats[0] || { total: 0, active: 0, suspended: 0, totalCoins: 0, totalDiamonds: 0 },
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── GET: Single Operator ──────────────────────────────────────────────────────
export const getOperator = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id, 'operator');
    if (!query) return sendResponse(res, 404, false, 'Operator not found');

    const operator = await User.findOne(query).lean();
    if (!operator) return sendResponse(res, 404, false, 'Operator not found');
    return sendResponse(res, 200, true, 'Operator fetched', operator);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── PATCH: Toggle Block/Unblock Operator ───────────────────────────────────────
export const toggleOperatorBlock = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id, 'operator');
    if (!query) return sendResponse(res, 404, false, 'Operator not found');

    const operator = await User.findOne(query);
    if (!operator) return sendResponse(res, 404, false, 'Operator not found');

    operator.isBlocked = !operator.isBlocked;
    await operator.save();

    await logActivity(
      req.user!.id.toString(), req.user!.role,
      operator.isBlocked ? 'operator_suspended' : 'operator_activated',
      (operator as any)._id.toString(),
      `Operator ${operator.name} ${operator.isBlocked ? 'suspended' : 'activated'}`,
      req.ip || '127.0.0.1'
    );

    return sendResponse(res, 200, true, `Operator ${operator.isBlocked ? 'suspended' : 'activated'}`, { isBlocked: operator.isBlocked });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── DELETE: Soft-delete Operator ──────────────────────────────────────────────
export const deleteOperator = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (req.user?.role !== 'owner') return sendResponse(res, 403, false, 'Owner only');

    const query = getSafeUserQuery(id, 'operator');
    if (!query) return sendResponse(res, 404, false, 'Operator not found');

    const operator = await User.findOne(query);
    if (!operator) return sendResponse(res, 404, false, 'Operator not found');

    anonymizeSoftDeletedUser(operator);
    operator.isDeleted = true;
    await operator.save();

    await logActivity(req.user.id.toString(), req.user.role, 'operator_deleted', id, `Operator ${operator.name} deleted`, req.ip || '127.0.0.1');
    return sendResponse(res, 200, true, 'Operator deleted');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── POST: Reset Operator Password ─────────────────────────────────────────────
export const resetOperatorPassword = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id, 'operator');
    if (!query) return sendResponse(res, 404, false, 'Operator not found');

    const operator = await User.findOne(query).select('+password');
    if (!operator) return sendResponse(res, 404, false, 'Operator not found');

    const newPassword = generateStrongPassword();
    operator.password = await generateSecureHash(newPassword);
    await operator.save();

    return sendResponse(res, 200, true, 'Password reset', { newPassword });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── HELPER: Generic Staff Listing by Role ──────────────────────────────────
const listStaffByRoles = async (req: AuthRequest, res: Response, roles: string[], roleKey: string) => {
  try {
    const { search, status, page = 1, limit = 20 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const actor = req.user!;
    const matchStage: any = {
      $and: [
        HierarchyScopeService.buildUserScope({ id: String(actor.id), role: actor.role }),
        { role: { $in: roles }, isDeleted: false },
      ],
    };
    if (status === 'active') matchStage.isBlocked = false;
    if (status === 'suspended') matchStage.isBlocked = true;
    if (search) {
      const searchStr = String(search).trim();
      const escapedSearch = searchStr.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const q = new RegExp(escapedSearch, 'i');
      const searchNum = Number(searchStr);
      matchStage.$and.push({
        $or: [
          { name: q },
          { email: q },
          { phoneNumber: q },
          { meethiId: q },
          ...(isNaN(searchNum) ? [] : [{ userId: searchNum }])
        ]
      });
    }

    const [staffList, total] = await Promise.all([
      User.find(matchStage)
        .select('userId name email phoneNumber image role isBlocked isActive isOnline lastOnline coins diamonds createdAt country specialCode agencyId createdBy')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      User.countDocuments(matchStage),
    ]);

    return sendResponse(res, 200, true, `${roleKey} list fetched`, {
      [roleKey + 's']: staffList,
      operators: staffList,
      bdLeaders: staffList,
      bds: staffList,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── BD LEADER CONTROLLERS ──────────────────────────────────────────────────
export const listBdLeaders = async (req: AuthRequest, res: Response) => {
  return listStaffByRoles(req, res, ['bdLeader', 'bd-leader'], 'bdLeader');
};

export const getBdLeader = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD Leader not found');
    query.role = { $in: ['bdLeader', 'bd-leader'] };
    const user = await User.findOne(query).lean();
    if (!user) return sendResponse(res, 404, false, 'BD Leader not found');
    return sendResponse(res, 200, true, 'BD Leader fetched', user);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

export const toggleBdLeaderBlock = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD Leader not found');
    query.role = { $in: ['bdLeader', 'bd-leader'] };
    const user = await User.findOne(query);
    if (!user) return sendResponse(res, 404, false, 'BD Leader not found');
    user.isBlocked = !user.isBlocked;
    await user.save();
    return sendResponse(res, 200, true, `BD Leader ${user.isBlocked ? 'suspended' : 'activated'}`, { isBlocked: user.isBlocked });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

export const deleteBdLeader = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD Leader not found');
    query.role = { $in: ['bdLeader', 'bd-leader'] };
    const user = await User.findOne(query);
    if (!user) return sendResponse(res, 404, false, 'BD Leader not found');
    anonymizeSoftDeletedUser(user);
    user.isDeleted = true;
    await user.save();
    return sendResponse(res, 200, true, 'BD Leader deleted');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

export const resetBdLeaderPassword = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD Leader not found');
    query.role = { $in: ['bdLeader', 'bd-leader'] };
    const user = await User.findOne(query).select('+password');
    if (!user) return sendResponse(res, 404, false, 'BD Leader not found');
    const newPassword = generateStrongPassword();
    user.password = await generateSecureHash(newPassword);
    await user.save();
    return sendResponse(res, 200, true, 'Password reset', { newPassword });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

// ─── BD CONTROLLERS ─────────────────────────────────────────────────────────
export const listBds = async (req: AuthRequest, res: Response) => {
  return listStaffByRoles(req, res, ['bd'], 'bd');
};

export const getBd = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD not found');
    query.role = 'bd';
    const user = await User.findOne(query).lean();
    if (!user) return sendResponse(res, 404, false, 'BD not found');
    return sendResponse(res, 200, true, 'BD fetched', user);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

export const toggleBdBlock = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD not found');
    query.role = 'bd';
    const user = await User.findOne(query);
    if (!user) return sendResponse(res, 404, false, 'BD not found');
    user.isBlocked = !user.isBlocked;
    await user.save();
    return sendResponse(res, 200, true, `BD ${user.isBlocked ? 'suspended' : 'activated'}`, { isBlocked: user.isBlocked });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

export const deleteBd = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD not found');
    query.role = 'bd';
    const user = await User.findOne(query);
    if (!user) return sendResponse(res, 404, false, 'BD not found');
    anonymizeSoftDeletedUser(user);
    user.isDeleted = true;
    await user.save();
    return sendResponse(res, 200, true, 'BD deleted');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};

export const resetBdPassword = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const query = getSafeUserQuery(id);
    if (!query) return sendResponse(res, 404, false, 'BD not found');
    query.role = 'bd';
    const user = await User.findOne(query).select('+password');
    if (!user) return sendResponse(res, 404, false, 'BD not found');
    const newPassword = generateStrongPassword();
    user.password = await generateSecureHash(newPassword);
    await user.save();
    return sendResponse(res, 200, true, 'Password reset', { newPassword });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message);
  }
};
