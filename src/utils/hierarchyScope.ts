import mongoose from 'mongoose';
import { User } from '../models/user.model';

export interface OwnerReferralInfo {
  ownerIds: any[];
  ownerIdStrs: string[];
  ownerCodes: string[];
}

/**
 * Enterprise HierarchyScopeService (Production Architecture V3.0)
 * Single source of truth for ownership, visibility, dashboard statistics, reports, referrals, transfers, searches, and approvals.
 */
export class HierarchyScopeService {

  /**
   * Fetch all owner IDs and referral codes for dynamic owner-referral exclusion filtering
   */
  static async getOwnerReferralInfo(): Promise<OwnerReferralInfo> {
    try {
      const owners = await User.find({ role: 'owner', isDeleted: false })
        .select('_id referralCode employeeCode specialCode meethiId')
        .lean();

      const ownerIds = owners.map(o => o._id);
      const ownerIdStrs = owners.map(o => o._id.toString());
      const ownerCodes = owners.flatMap(o => [
        o.referralCode,
        o.employeeCode,
        o.specialCode,
        o.meethiId
      ]).filter(Boolean).map(c => String(c).trim());

      return { ownerIds, ownerIdStrs, ownerCodes };
    } catch (err) {
      return { ownerIds: [], ownerIdStrs: [], ownerCodes: [] };
    }
  }

  /**
   * Build query filter to exclude Owner-referred records for Operator role
   */
  static buildOwnerReferralExclusionFilter(
    userRole: string,
    modelType: 'request' | 'recruitment' | 'user',
    ownerInfo: OwnerReferralInfo
  ): Record<string, any> {
    if (userRole !== 'operator') return {};

    const { ownerIds, ownerIdStrs, ownerCodes } = ownerInfo;
    const ownerConditions: any[] = [];

    if (modelType === 'request') {
      ownerConditions.push({ createdByRole: 'owner' });
      ownerConditions.push({ referralRole: 'owner' });
      ownerConditions.push({ 'data.referredByRole': 'owner' });
      ownerConditions.push({ 'data.referrerRole': 'owner' });

      if (ownerIds.length > 0) {
        ownerConditions.push({ createdBy: { $in: [...ownerIds, ...ownerIdStrs] } });
        ownerConditions.push({ referralUserId: { $in: ownerIdStrs } });
      }

      if (ownerCodes.length > 0) {
        const codeRegexes = ownerCodes.map(c => new RegExp(`^${c.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i'));
        ownerConditions.push({ referralCode: { $in: codeRegexes } });
        ownerConditions.push({ 'data.referralCode': { $in: codeRegexes } });
        ownerConditions.push({ 'data.parentOwnerCode': { $in: codeRegexes } });
      }
    } else if (modelType === 'recruitment') {
      ownerConditions.push({ 'referrer.referrerRole': 'owner' });
      ownerConditions.push({ createdByRole: 'owner' });

      if (ownerIds.length > 0) {
        ownerConditions.push({ 'referrer.referrerId': { $in: [...ownerIds, ...ownerIdStrs] } });
      }

      if (ownerCodes.length > 0) {
        const codeRegexes = ownerCodes.map(c => new RegExp(`^${c.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i'));
        ownerConditions.push({ 'referrer.code': { $in: codeRegexes } });
        ownerConditions.push({ 'roleData.referralCode': { $in: codeRegexes } });
      }
    } else if (modelType === 'user') {
      ownerConditions.push({ createdByRole: 'owner' });
      ownerConditions.push({ referrerRole: 'owner' });
      ownerConditions.push({ parentRole: 'owner' });

      if (ownerIds.length > 0) {
        ownerConditions.push({ referredBy: { $in: ownerIds } });
        ownerConditions.push({ createdBy: { $in: ownerIds } });
        ownerConditions.push({ ownerId: { $in: ownerIds } });
        ownerConditions.push({ referrerId: { $in: ownerIdStrs } });
      }

      if (ownerCodes.length > 0) {
        const codeRegexes = ownerCodes.map(c => new RegExp(`^${c.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i'));
        ownerConditions.push({ referrerCode: { $in: codeRegexes } });
      }
    }

    if (ownerConditions.length === 0) return {};
    return { $nor: ownerConditions };
  }

  /**
   * Check if a document is an owner referral
   */
  static isOwnerReferral(doc: any, modelType: 'request' | 'recruitment' | 'user', ownerInfo: OwnerReferralInfo): boolean {
    if (!doc) return false;
    const { ownerIdStrs, ownerCodes } = ownerInfo;
    const lowerCodes = ownerCodes.map(c => c.toLowerCase());

    if (modelType === 'request') {
      if (doc.createdByRole === 'owner' || doc.referralRole === 'owner') return true;
      if (doc.data?.referredByRole === 'owner' || doc.data?.referrerRole === 'owner') return true;
      if (doc.createdBy && ownerIdStrs.includes(doc.createdBy.toString())) return true;
      if (doc.referralUserId && ownerIdStrs.includes(doc.referralUserId.toString())) return true;
      if (doc.referralCode && lowerCodes.includes(doc.referralCode.toLowerCase())) return true;
      if (doc.data?.referralCode && lowerCodes.includes(doc.data.referralCode.toLowerCase())) return true;
      if (doc.data?.parentOwnerCode && lowerCodes.includes(doc.data.parentOwnerCode.toLowerCase())) return true;
    } else if (modelType === 'recruitment') {
      if (doc.referrer?.referrerRole === 'owner' || doc.createdByRole === 'owner') return true;
      if (doc.referrer?.referrerId && ownerIdStrs.includes(doc.referrer.referrerId.toString())) return true;
      if (doc.referrer?.code && lowerCodes.includes(doc.referrer.code.toLowerCase())) return true;
      if (doc.roleData?.referralCode && lowerCodes.includes(doc.roleData.referralCode.toLowerCase())) return true;
    } else if (modelType === 'user') {
      if (doc.createdByRole === 'owner' || doc.referrerRole === 'owner' || doc.parentRole === 'owner') return true;
      if (doc.referredBy && ownerIdStrs.includes(doc.referredBy.toString())) return true;
      if (doc.createdBy && ownerIdStrs.includes(doc.createdBy.toString())) return true;
      if (doc.ownerId && ownerIdStrs.includes(doc.ownerId.toString())) return true;
      if (doc.referrerId && ownerIdStrs.includes(doc.referrerId.toString())) return true;
      if (doc.referrerCode && lowerCodes.includes(doc.referrerCode.toLowerCase())) return true;
    }

    return false;
  }

  /**
   * Build User Query Scope Filter
   */
  static buildUserScope(user: { id: string; role: string }): Record<string, any> {
    const role = user.role;
    const normRole = (user.role || '').toLowerCase().replace(/[-_]/g, '');
    const userId = user.id.toString();
    const isValidObjectId = mongoose.Types.ObjectId.isValid(userId);
    const objId = isValidObjectId ? new mongoose.Types.ObjectId(userId) : null;

    // 1. Owner: Full platform visibility (Everything)
    if (normRole === 'owner') {
      return { isDeleted: false };
    }

    // 2. Country Manager: Strictly own subordinates within country manager branch (excluding Owner, Operator, and other Country Managers)
    if (normRole === 'countrymanager') {
      const orConditions: any[] = [
        { countryManagerId: isValidObjectId ? objId : userId },
        { referrerId: userId },
        { hierarchyPath: { $regex: userId } },
      ];
      if (objId) {
        orConditions.push(
          { _id: objId },
          { parentId: objId },
          { referredBy: objId },
          { createdBy: objId }
        );
      }
      return {
        $and: [
          { isDeleted: false },
          {
            $or: [
              { _id: objId || userId },
              { role: { $nin: ['owner', 'operator', 'countryManager', 'country-manager'] } }
            ]
          },
          { $or: orConditions }
        ]
      };
    }

    // 3. State Manager: Strictly own subordinates within state manager branch (excluding Owner, Operator, Country Manager, and other State Managers)
    if (normRole === 'statemanager') {
      const orConditions: any[] = [
        { stateManagerId: isValidObjectId ? objId : userId },
        { referrerId: userId },
        { hierarchyPath: { $regex: userId } },
      ];
      if (objId) {
        orConditions.push(
          { _id: objId },
          { parentId: objId },
          { referredBy: objId },
          { createdBy: objId }
        );
      }
      return {
        $and: [
          { isDeleted: false },
          {
            $or: [
              { _id: objId || userId },
              { role: { $nin: ['owner', 'operator', 'countryManager', 'country-manager', 'stateManager', 'state-manager'] } }
            ]
          },
          { $or: orConditions }
        ]
      };
    }

    // 4. Operator: Branch-isolated operational visibility
    if (normRole === 'operator') {
      return {
        role: { $ne: 'owner' },
        $or: [
          { operatorId: userId },
          { referrerId: userId },
          { hierarchyPath: { $regex: userId } },
          { _id: userId }
        ],
        isDeleted: false
      };
    }

    // 5. Super Admin: Restricted strictly to own hierarchy branch
    if (normRole === 'superadmin') {
      return {
        $or: [
          { superAdminId: userId },
          { referrerId: userId },
          { hierarchyPath: { $regex: userId } },
          { _id: userId }
        ],
        isDeleted: false
      };
    }

    // 6. Admin: Restricted strictly to own hierarchy branch
    if (normRole === 'admin') {
      return {
        $or: [
          { adminId: userId },
          { referrerId: userId },
          { hierarchyPath: { $regex: userId } },
          { _id: userId }
        ],
        isDeleted: false
      };
    }

    // 7. BD Leader: Restricted strictly to own hierarchy branch
    if (normRole === 'bdleader') {
      return {
        $or: [
          { bdLeaderId: userId },
          { referrerId: userId },
          { hierarchyPath: { $regex: userId } },
          { _id: userId }
        ],
        isDeleted: false
      };
    }

    // 8. BD: Restricted strictly to own hierarchy branch
    if (normRole === 'bd') {
      return {
        $or: [
          { bdId: userId },
          { referrerId: userId },
          { hierarchyPath: { $regex: userId } },
          { _id: userId }
        ],
        isDeleted: false
      };
    }

    // 9. Agency: Restricted strictly to own network & hosts
    if (normRole === 'agency') {
      return {
        $or: [
          { agencyId: userId },
          { referrerId: userId },
          { hierarchyPath: { $regex: userId } },
          { _id: userId }
        ],
        isDeleted: false
      };
    }

    // 10. Host, Seller, CS: Own record only
    return { _id: userId, isDeleted: false };
  }

  /**
   * Build EMS Request Scope Filter
   * Enforces strict branch isolation: forms filled under one branch are strictly invisible
   * to other agencies, BDs, BD Leaders, Admins, Super Admins, or Operators.
   */
  static buildRequestScope(user: { id: string; role: string }): Record<string, any> {
    const role = user.role;
    const normRole = (user.role || '').toLowerCase().replace(/[-_]/g, '');
    const userId = user.id.toString();

    if (normRole === 'owner') return {};

    // Country Manager: Strictly scoped to requests under this Country Manager's branch
    // Country Manager A can NEVER see Country Manager B's requests or Owner/Operator/Country Manager requests
    if (normRole === 'countrymanager') {
      return {
        role: { $nin: ['owner', 'operator', 'country-manager', 'countryManager'] },
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { countryManagerId: userId },
          { 'data.countryManagerId': userId },
          { 'roleData.countryManagerId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'roleData.hierarchyPath': { $regex: userId } },
          { hierarchyPath: { $regex: userId } },
          { 'referrer.referrerId': userId }
        ]
      };
    }

    // State Manager: Strictly scoped to requests under this State Manager's branch
    // State Manager can NEVER see Country Manager requests, other State Managers, or Owner/Operator
    if (normRole === 'statemanager') {
      return {
        role: { $nin: ['owner', 'operator', 'country-manager', 'countryManager', 'state-manager', 'stateManager'] },
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { stateManagerId: userId },
          { 'data.stateManagerId': userId },
          { 'roleData.stateManagerId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'roleData.hierarchyPath': { $regex: userId } },
          { hierarchyPath: { $regex: userId } },
          { 'referrer.referrerId': userId }
        ]
      };
    }

    // Operator: visible to requests in this Operator's branch (excluding Owner direct referrals) + unassigned public/app applications
    if (normRole === 'operator') {
      return {
        role: { $ne: 'owner' },
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { 'data.operatorId': userId },
          { 'data.parentOperator': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'referrer.referrerId': userId },
          { 'roleData.operatorId': userId },
          { 'roleData.hierarchyPath': { $regex: userId } },
          { createdBy: { $in: ['public', 'recruitment_sync', 'public_recruitment', 'app_host_apply', 'self_registration', 'system_sync', '', null] } },
          { createdByRole: 'public' },
          { referralUserId: { $in: ['', null, undefined] } }
        ]
      };
    }

    // Super Admin: visible strictly to requests in this Super Admin's branch + unassigned public/app applications
    if (normRole === 'superadmin') {
      return {
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { 'data.superAdminId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'referrer.referrerId': userId },
          { 'roleData.superAdminId': userId },
          { 'roleData.hierarchyPath': { $regex: userId } },
          { createdBy: { $in: ['public', 'recruitment_sync', 'public_recruitment', 'app_host_apply', 'self_registration', 'system_sync', '', null] } },
          { createdByRole: 'public' },
          { referralUserId: { $in: ['', null, undefined] } }
        ]
      };
    }

    // Admin: visible strictly to requests in this Admin's branch + unassigned public/app applications
    if (normRole === 'admin') {
      return {
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { 'data.adminId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'referrer.referrerId': userId },
          { 'roleData.adminId': userId },
          { 'roleData.hierarchyPath': { $regex: userId } },
          { createdBy: { $in: ['public', 'recruitment_sync', 'public_recruitment', 'app_host_apply', 'self_registration', 'system_sync', '', null] } },
          { createdByRole: 'public' },
          { referralUserId: { $in: ['', null, undefined] } }
        ]
      };
    }

    // BD Leader: visible only to requests in this BD Leader's branch
    if (normRole === 'bdleader') {
      return {
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { 'data.bdLeaderId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'referrer.referrerId': userId },
          { 'roleData.bdLeaderId': userId },
          { 'roleData.hierarchyPath': { $regex: userId } }
        ]
      };
    }

    // BD: visible only to requests in this BD's branch
    if (normRole === 'bd') {
      return {
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { 'data.bdId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'referrer.referrerId': userId },
          { 'roleData.bdId': userId },
          { 'roleData.hierarchyPath': { $regex: userId } }
        ]
      };
    }

    // Agency: visible only to requests in this Agency's branch
    if (normRole === 'agency') {
      return {
        $or: [
          { referralUserId: userId },
          { createdBy: userId },
          { 'data.agencyId': userId },
          { 'data.hierarchyPath': { $regex: userId } },
          { 'referrer.referrerId': userId },
          { 'roleData.agencyId': userId },
          { 'roleData.hierarchyPath': { $regex: userId } }
        ]
      };
    }

    return {
      $or: [
        { createdBy: userId },
        { referralUserId: userId }
      ]
    };
  }

  /**
   * Build Referral Network Scope Filter
   */
  static buildReferralScope(user: { id: string; role: string }): Record<string, any> {
    return this.buildUserScope(user);
  }

  /**
   * Build Audit Log Scope Filter
   */
  static buildAuditScope(user: { id: string; role: string }): Record<string, any> {
    const role = user.role;
    const userId = user.id.toString();

    if (role === 'owner' || role === 'operator') return {};

    return {
      $or: [
        { actorId: userId },
        { targetId: userId }
      ]
    };
  }

  /**
   * Build Dashboard Counter Scope Filter
   */
  static buildDashboardScope(user: { id: string; role: string }): Record<string, any> {
    return this.buildUserScope(user);
  }

  /**
   * Build Wallet Scope Filter
   */
  static buildWalletScope(user: { id: string; role: string }): Record<string, any> {
    return this.buildUserScope(user);
  }

  /**
   * Build Withdrawal Scope Filter
   */
  static buildWithdrawalScope(user: { id: string; role: string }): Record<string, any> {
    return this.buildUserScope(user);
  }

  /**
   * Build Analytics Scope Filter
   */
  static buildAnalyticsScope(user: { id: string; role: string }): Record<string, any> {
    return this.buildUserScope(user);
  }

  /**
   * Build Report Scope Filter
   */
  static buildReportScope(user: { id: string; role: string }): Record<string, any> {
    return this.buildUserScope(user);
  }

  /**
   * Build Transfer Scope Filter
   */
  static buildTransferScope(user: { id: string; role: string }): Record<string, any> {
    const role = (user?.role || '').toLowerCase();
    if (!['owner', 'operator'].includes(role)) {
      return { _id: null }; // Strictly restricted: only Owner and Operator have transfer power
    }
    return this.buildUserScope(user);
  }

  /**
   * Build Global Search Scope Filter
   */
  static buildSearchScope(user: { id: string; role: string }, searchKeyword: string): Record<string, any> {
    const scopeFilter = this.buildUserScope(user);
    if (!searchKeyword || !searchKeyword.trim()) return scopeFilter;

    const regex = new RegExp(searchKeyword.trim(), 'i');

    return {
      $and: [
        scopeFilter,
        {
          $or: [
            { name: regex },
            { email: regex },
            { phoneNumber: regex },
            { specialCode: regex },
            { employeeCode: regex },
            { meethiId: regex },
            { referralCode: regex }
          ]
        }
      ]
    };
  }
}

export const buildHierarchyQueryFilter = HierarchyScopeService.buildUserScope.bind(HierarchyScopeService);
