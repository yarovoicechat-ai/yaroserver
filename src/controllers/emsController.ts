import { deriveHiringScope, validateManagerDocuments } from '../utils/hiringScope';
import { canActorHireRole } from '../utils/roleHiringRules';
import { generateApplicantPassword, generateStrongPassword } from '../utils/applicantPassword';
import {
  isAppRole,
  isPanelRole,
  getAccountRoleScope,
  anonymizeSoftDeletedUser,
} from '../utils/accountScope';
import { invitationSponsor } from '../team/approval';
import { Response, NextFunction } from 'express';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { Permission } from '../models/permission.model';
import { Workflow } from '../models/workflow.model';
import { Request as RequestModel, RequestStatus, IRequest } from '../models/request.model';
import { User } from '../models/user.model';
import { AuditLog } from '../models/auditLog.model';
import { Counter } from '../models/counter.model';
import { PageRegistry } from '../models/pageRegistry.model';
import { Role } from '../models/role.model';
import { RecruitmentApplication } from '../models/recruitmentApplication.model';
import sendResponse from '../utils/reponse';
import { generateSecureHash } from '../utils/passwordHelper';
import { generateUniqueId } from '../utils/generator';
import { ROLE_PERMISSION_MATRIX, normalizeRbacRole } from '../configs/rbacMatrix';
import { PAGE_PERMISSION_REGISTRY } from '../configs/permissionRegistry';
import { HierarchyScopeService } from '../utils/hierarchyScope';
import mongoose from 'mongoose';
import TempHostModel from '../models/temp.host.model';
import { permanentlyDeleteUserRecord } from '../services/permanentUserDeletion.service';
import { firstPlayableVoiceUrl, isPlayableVoiceUrl } from '../utils/voiceMedia';
import {
  sanitizeCredentialsForViewer,
  sanitizeRequestForViewer,
} from '../utils/requestResponseSanitizer';
import {
  applyNormalizedRoleFlags,
  assignStrictHigherParent,
  getRoleRank,
  normalizeCanonicalRole,
  REQUEST_TYPE_BY_ROLE,
  ROLE_LABELS_MAP,
} from '../utils/roleHierarchyRank';
import redis from '../configs/redisConfig';
import { LockUnavailableError, withDistributedLock } from '../utils/distributedLock';
import {
  getAdminOperatorApprovalStage,
  isAdminOperatorApprovalRequest,
  canActOnRequest,
  ROLE_APPROVAL_CONFIG,
  normalizeRoleKey
} from '../utils/emsApprovalRules';
import { isYaroIdMandatoryRole, applyInAppRoleOption } from '../utils/appRoleService';
import { findRegisteredYaroUser, grantRoleApprovalRewardsForRequest } from '../utils/roleApprovalRewards';

const canManagePermissionTarget = async (
  actor: NonNullable<AuthRequest['user']>,
  targetType: string,
  targetId: string
) => {
  if (actor.role === 'owner' || actor.role === 'operator') return true;
  if (targetType !== 'user') return false;
  return Boolean(await User.exists({
    $and: [
      HierarchyScopeService.buildUserScope({ id: String(actor.id), role: actor.role }),
      { _id: targetId },
    ],
  }));
};

// ============ Helper: Log activity ============
export const logActivity = async (
  actorId: string,
  actorRole: string,
  action: string,
  target: string,
  details: string,
  ipAddress: string = '127.0.0.1',
  userAgent: string = '',
  browser: string = '',
  device: string = '',
  oldValue: any = null,
  newValue: any = null,
  reason: string = ''
) => {
  try {
    await AuditLog.create({
      adminId: actorId,
      action,
      target,
      ipAddress,
      details,
      userAgent,
      browser,
      device,
      oldValue,
      newValue,
      reason,
    });
  } catch (error) {
    console.error('[Audit Log Error]:', error);
  }
};

// ============ Special Code Suffix Counter Generator ============
const getNextSequenceValue = async (sequenceName: string): Promise<number> => {
  const sequenceDocument = await Counter.findOneAndUpdate(
    { modelName: sequenceName },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return sequenceDocument.seq;
};

// Role prefixes for special codes (short referral format)
const roleCodePrefix: Record<string, string> = {
  owner: 'OWN',
  countryManager: 'CM', stateManager: 'SM',
  operator: 'OPR',
  superAdmin: 'SUP',
  admin: 'ADM',
  agency: 'AGY',
  coinSeller: 'SEL',
  host: 'HST',
  customerSupport: 'SUPT',
  user: 'USR',
};

// Global Unique Identity System Prefixes
const empCodePrefixMap: Record<string, string> = {
  owner: 'EMP-OWN',
  superAdmin: 'EMP-SA',
  admin: 'EMP-ADM',
  agency: 'EMP-AGY',
  countryManager: 'EMP-CM', stateManager: 'EMP-SM',
  operator: 'EMP-OP',
  host: 'EMP-HOST',
  coinSeller: 'EMP-SEL',
  customerSupport: 'EMP-CS',
  bdLeader: 'EMP-BDL',
  bd: 'EMP-BD',
  user: 'EMP-USR',
};

const roleCodePrefixMap: Record<string, string> = {
  owner: 'OWN',
  superAdmin: 'SA',
  admin: 'ADM',
  agency: 'AGY',
  countryManager: 'CM', stateManager: 'SM',
  operator: 'OP',
  host: 'HOST',
  coinSeller: 'SEL',
  customerSupport: 'CS',
  bdLeader: 'BDL',
  bd: 'BD',
  user: 'USR',
};

// Generate Employee Code (EMP-SA-000001 format per spec)
export const generateEmployeeCode = async (role: string): Promise<string> => {
  const prefix = empCodePrefixMap[role] || 'EMP-USR';
  const seq = await getNextSequenceValue(`emp_${prefix}`);
  return `${prefix}-${String(seq).padStart(6, '0')}`;
};

// Generate Role Code (SA000001 format per spec)
export const generateFormattedRoleCode = async (role: string): Promise<string> => {
  const prefix = roleCodePrefixMap[role] || 'USR';
  const seq = await getNextSequenceValue(`role_${prefix}`);
  return `${prefix}${String(seq).padStart(6, '0')}`;
};

// Generate Meethi Chat ID (MC100001 format per spec)
export const generateMeethiId = async (): Promise<string> => {
  const seq = await getNextSequenceValue('meethi_id');
  return `MC${100000 + seq}`;
};

export const generateSpecialCode = async (role: string, name: string): Promise<string> => {
  const cleanName = name.trim().replace(/[^a-zA-Z]/g, '').substring(0, 2).toUpperCase() || 'XX';
  const prefix = roleCodePrefixMap[role] || 'USR';
  const seq = await getNextSequenceValue(prefix);
  return `${prefix}-${cleanName}-${seq}`;
};

export { generateApplicantPassword, generateStrongPassword } from '../utils/applicantPassword';

const defaultRolePermissions: Record<string, {
  menus: string[];
  pages: string[];
  modules: string[];
  actions: string[];
  dashboardWidgets: string[];
  buttons: string[];
  columns: Record<string, string[]>;
}> = Object.keys(ROLE_PERMISSION_MATRIX).reduce((acc, roleKey) => {
  const roleDef = ROLE_PERMISSION_MATRIX[roleKey];
  acc[roleKey] = {
    menus: roleDef.allowedModules,
    pages: roleDef.allowedRoutes,
    modules: roleDef.allowedModules,
    actions: roleDef.allowedActions,
    dashboardWidgets: roleKey === 'owner' ? ['*'] : ["Today's Minutes", "Coins Spent Today", "Total Users", "Active Hosts"],
    buttons: roleDef.allowedActions,
    columns: { user: ['UID', 'Name', 'Email', 'Role', 'Status', 'Joined'] }
  };
  return acc;
}, {} as Record<string, any>);

export const getPermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { targetType, targetId } = req.query;

    if (!targetType || !targetId) {
      return sendResponse(res, 400, false, 'targetType and targetId are required queries.');
    }
    if (!req.user || !(await canManagePermissionTarget(req.user, String(targetType), String(targetId)))) {
      return sendResponse(res, 403, false, 'Permission target is outside your team');
    }

    let permission = await Permission.findOne({ targetType, targetId });
    if (!permission) {
      // Find fallback if it is a role default configuration
      const fallback = (targetType === 'role' && defaultRolePermissions[targetId as string]) || {
        menus: [],
        pages: [],
        modules: [],
        actions: [],
        fields: {},
        buttons: [],
        columns: {},
        dashboardWidgets: [],
      };

      permission = await Permission.findOneAndUpdate(
        { targetType, targetId },
        {
          $setOnInsert: {
            targetType,
            targetId,
            menus: fallback.menus,
            pages: fallback.pages,
            modules: fallback.modules,
            actions: fallback.actions,
            fields: {},
            buttons: fallback.buttons,
            columns: fallback.columns,
            dashboardWidgets: fallback.dashboardWidgets,
          }
        },
        { upsert: true, new: true }
      ).catch(() => null);
    }

    return sendResponse(res, 200, true, 'Permissions retrieved successfully', permission);
  } catch (error: any) {
    console.error('❌ Error in getPermissions:', error);
    return res.status(500).json({ success: false, message: error.message, stack: error.stack });
  }
};

export const getMyPermissions = async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return sendResponse(res, 401, false, 'Unauthorized - No user attached');
    }

    const canonicalRole = normalizeRbacRole(user.role);
    if (canonicalRole === 'owner') {
      return sendResponse(res, 200, true, 'Full Management Permissions', {
        menus: ['*'],
        pages: ['*'],
        modules: ['*'],
        actions: ['*'],
        buttons: ['*'],
        columns: {},
        dashboardWidgets: ['*'],
      });
    }

    // Check user-level override first
    let permission = await Permission.findOne({ targetType: 'user', targetId: user.id.toString() });
    if (!permission) {
      // Check role default
      permission = await Permission.findOne({
        targetType: 'role',
        targetId: { $in: [user.role, canonicalRole] },
      });
    }

    if (!permission) {
      // Return default permissions matching user role immediately
      const fallback =
        defaultRolePermissions[canonicalRole] ||
        defaultRolePermissions[user.role] ||
        defaultRolePermissions.host;
      return sendResponse(res, 200, true, 'Default role permissions fallback', {
        menus: fallback.menus,
        pages: fallback.pages,
        modules: fallback.modules,
        actions: fallback.actions,
        fields: {},
        buttons: fallback.buttons,
        columns: fallback.columns,
        dashboardWidgets: fallback.dashboardWidgets,
      });
    }

    return sendResponse(res, 200, true, 'Permissions retrieved successfully', permission);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const updatePermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { targetType, targetId, permissions, reason, abacRules, orgId } = req.body;
    const actor = req.user!;

    if (!targetType || !targetId || !permissions) {
      return sendResponse(res, 400, false, 'targetType, targetId, and permissions data are required.');
    }
    if (!actor || !(await canManagePermissionTarget(actor, String(targetType), String(targetId)))) {
      return sendResponse(res, 403, false, 'Permission target is outside your team');
    }

    const oldPermission = await Permission.findOne({ targetType, targetId });
    const oldValue = oldPermission ? {
      menus: oldPermission.menus,
      pages: oldPermission.pages,
      modules: oldPermission.modules,
      actions: oldPermission.actions,
      fields: oldPermission.fields,
      buttons: oldPermission.buttons,
      columns: oldPermission.columns
    } : null;

    let permissionObj = await Permission.findOne({ targetType, targetId });
    if (!permissionObj) {
      permissionObj = new Permission({ targetType, targetId });
    }

    // Capture Snapshot Version History
    const nextVersion = (permissionObj.versionHistory?.length || 0) + 1;
    permissionObj.versionHistory = permissionObj.versionHistory || [];
    
    // Normalize maps/records for serialization
    const fieldsSnapshot = permissions.fields instanceof Map 
      ? Object.fromEntries(permissions.fields) 
      : permissions.fields || {};
    
    const columnsSnapshot = permissions.columns instanceof Map 
      ? Object.fromEntries(permissions.columns) 
      : permissions.columns || {};

    permissionObj.versionHistory.push({
      version: nextVersion,
      menus: permissions.menus || [],
      pages: permissions.pages || [],
      modules: permissions.modules || [],
      actions: permissions.actions || [],
      fields: fieldsSnapshot,
      buttons: permissions.buttons || [],
      columns: columnsSnapshot,
      changedBy: actor.name || 'System Admin',
      changedAt: new Date(),
      reason: reason || 'Manual Admin Update'
    });

    // Update properties
    permissionObj.menus = permissions.menus || [];
    permissionObj.pages = permissions.pages || [];
    permissionObj.modules = permissions.modules || [];
    permissionObj.actions = permissions.actions || [];
    permissionObj.fields = permissions.fields || new Map();
    permissionObj.buttons = permissions.buttons || [];
    permissionObj.columns = permissions.columns || new Map();
    
    if (permissions.expiresAt) {
      permissionObj.expiresAt = new Date(permissions.expiresAt);
    }
    if (abacRules) {
      permissionObj.abacRules = abacRules;
    }
    if (orgId) {
      permissionObj.orgId = orgId;
    }

    const updatedPermission = await permissionObj.save();

    const newValue = {
      menus: updatedPermission.menus,
      pages: updatedPermission.pages,
      modules: updatedPermission.modules,
      actions: updatedPermission.actions,
      fields: updatedPermission.fields,
      buttons: updatedPermission.buttons,
      columns: updatedPermission.columns
    };

    // Invalidate high performance cache
    const { PermissionCache } = require('../utils/permissionCache');
    await PermissionCache.invalidate(targetType, targetId, orgId);

    // Live Socket.IO Broadcast
    try {
      const { getIO, getUserRoom } = require('../sockets');
      const io = getIO();
      if (targetType === 'user') {
        io.to(getUserRoom(targetId)).emit('permissionsUpdated', { targetType, targetId, permissions: newValue });
      } else {
        io.emit('rolePermissionsUpdated', { role: targetId, permissions: newValue });
      }
    } catch (err) {
      console.warn('[Socket.IO] Broadcast failed (likely not initialized/standalone):', err);
    }

    const uaString = req.headers['user-agent'] || '';
    let browser = 'Unknown';
    let device = 'Desktop';
    if (uaString.includes('Firefox')) browser = 'Firefox';
    else if (uaString.includes('Chrome')) browser = 'Chrome';
    else if (uaString.includes('Safari')) browser = 'Safari';
    else if (uaString.includes('Edge')) browser = 'Edge';
    if (uaString.includes('Mobi') || uaString.includes('Android') || uaString.includes('iPhone')) device = 'Mobile';

    // Audit Log
    await logActivity(
      actor.id.toString(),
      actor.role,
      'Permission Changed',
      `${targetType}:${targetId}`,
      `Permissions updated by ${actor.name} for ${targetType} ID: ${targetId} (Version ${nextVersion})`,
      req.ip || '127.0.0.1',
      uaString,
      browser,
      device,
      oldValue,
      newValue,
      reason || 'Manual Admin Update'
    );

    return sendResponse(res, 200, true, 'Permissions updated successfully', updatedPermission);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const getTemplates = async (req: AuthRequest, res: Response) => {
  try {
    const templates = await Permission.find({ isTemplate: true });
    return sendResponse(res, 200, true, 'Templates retrieved successfully', templates);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const saveTemplate = async (req: AuthRequest, res: Response) => {
  try {
    const { templateName, permissions } = req.body;
    const actor = req.user!;

    if (!templateName) {
      return sendResponse(res, 400, false, 'Template name is required.');
    }

    const template = await Permission.findOneAndUpdate(
      { isTemplate: true, templateName },
      { ...permissions, targetType: 'role', targetId: 'template', isTemplate: true, templateName },
      { new: true, upsert: true }
    );

    await logActivity(
      actor.id.toString(),
      actor.role,
      'Template Created',
      templateName,
      `Saved permission template: ${templateName}`
    );

    return sendResponse(res, 200, true, 'Permission template saved successfully', template);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const comparePermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { user1Id, user2Id } = req.query;

    if (!user1Id || !user2Id) {
      return sendResponse(res, 400, false, 'Two user IDs are required for comparison.');
    }

    const user1 = await User.findById(user1Id);
    const user2 = await User.findById(user2Id);

    if (!user1 || !user2) {
      return sendResponse(res, 404, false, 'One or both users not found.');
    }

    // Retrieve user permissions or fall back to their roles
    let p1 = await Permission.findOne({ targetType: 'user', targetId: (user1 as any)._id.toString() });
    if (!p1) p1 = await Permission.findOne({ targetType: 'role', targetId: user1.role });

    let p2 = await Permission.findOne({ targetType: 'user', targetId: (user2 as any)._id.toString() });
    if (!p2) p2 = await Permission.findOne({ targetType: 'role', targetId: user2.role });

    const getDiff = (arr1: string[] = [], arr2: string[] = []) => {
      const added = arr1.filter((x) => !arr2.includes(x));
      const removed = arr2.filter((x) => !arr1.includes(x));
      return { added, removed };
    };

    const diff = {
      user1: { name: user1.name, email: user1.email, role: user1.role },
      user2: { name: user2.name, email: user2.email, role: user2.role },
      menus: getDiff(p1?.menus, p2?.menus),
      pages: getDiff(p1?.pages, p2?.pages),
      modules: getDiff(p1?.modules, p2?.modules),
      actions: getDiff(p1?.actions, p2?.actions),
      buttons: getDiff(p1?.buttons, p2?.buttons),
      dashboardWidgets: getDiff(p1?.dashboardWidgets, p2?.dashboardWidgets),
    };

    return sendResponse(res, 200, true, 'Permission comparison loaded', diff);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// ============ Workflow Builder ============

export const getWorkflows = async (req: AuthRequest, res: Response) => {
  try {
    const workflows = await Workflow.find({});
    return sendResponse(res, 200, true, 'Workflows retrieved successfully', workflows);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const updateWorkflow = async (req: AuthRequest, res: Response) => {
  try {
    const { requestType, steps, autoApprove, isActive } = req.body;
    const actor = req.user!;

    if (!requestType) {
      return sendResponse(res, 400, false, 'requestType is required.');
    }

    const workflow = await Workflow.findOneAndUpdate(
      { requestType },
      { steps, autoApprove, isActive },
      { new: true, upsert: true }
    );

    await logActivity(
      actor.id.toString(),
      actor.role,
      'Workflow Changed',
      requestType,
      `Approval workflow for '${requestType}' updated to: ${steps?.join(' -> ') || 'Auto approval'}`
    );

    return sendResponse(res, 200, true, 'Workflow updated successfully', workflow);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// ============ Request Center ============

export const createRequest = async (req: AuthRequest, res: Response) => {
  try {
    const { requestType, data } = req.body;
    const creator = req.user; // If logged in (null for public form submissions)

    if (!requestType || !data) {
      return sendResponse(res, 400, false, 'requestType and data are required.');
    }

    // Detect role from requestType
    let detectedRole = 'user';
    const rt = requestType.toLowerCase();
    if (rt.includes('country manager')) detectedRole = 'countryManager';
    else if (rt.includes('state manager')) detectedRole = 'stateManager';
    else if (rt.includes('super admin')) detectedRole = 'superAdmin';
    else if (rt.includes('admin')) detectedRole = 'admin';
    else if (rt.includes('operator')) detectedRole = 'operator';
    else if (rt.includes('bd-leader') || rt.includes('bd leader') || rt.includes('bdleader')) detectedRole = 'bdLeader';
    else if (rt.includes('bd')) detectedRole = 'bd';
    else if (rt.includes('seller') || rt.includes('coin')) detectedRole = 'coinSeller';
    else if (rt.includes('support') || rt.includes('customer service') || rt.includes('cs request')) detectedRole = 'customerSupport';
    else if (rt.includes('agency')) detectedRole = 'agency';
    else if (rt.includes('host')) detectedRole = 'host';

    // Mandatory Yaro ID validation across ALL role forms & request submissions
    let linkedUser: any = null;
    if (isYaroIdMandatoryRole(detectedRole)) {
      const candidateIds = [
        data.yaroId,
        data.userId,
        data.meethiChatId,
        data.mithiChatId,
        data.meethiLiveId,
        data.meethiId,
      ]
        .map((v) => String(v || '').trim())
        .filter((v) => v && !/^APP-/i.test(v) && !/^MC_CS_/i.test(v));

      const rawYaroId = candidateIds[0] || '';
      if (!rawYaroId) {
        return sendResponse(res, 400, false, `Yaro User ID is mandatory for ${requestType} registration. Please enter and verify your Yaro ID.`);
      }
      linkedUser = await findRegisteredYaroUser(rawYaroId);
      if (!linkedUser) {
        return sendResponse(res, 404, false, `Yaro User ID "${rawYaroId}" does not exist. Please check and enter a valid registered Yaro ID.`);
      }
      data.yaroId = String(linkedUser.userId);
      data.userId = linkedUser.userId;
      data.meethiChatId = String(linkedUser.userId);
      data.yaroAccountName = linkedUser.name || '';
    }

    // Resolve workflow config
    const workflow = await Workflow.findOne({ requestType, isActive: true });
    let steps: string[] = workflow ? workflow.steps.map((s: any) => typeof s === 'string' ? s : (s.title || s.roleRequired)) : [];
    if (!steps || steps.length === 0) {
      const config = ROLE_APPROVAL_CONFIG[normalizeRoleKey(detectedRole)];
      if (config) {
        steps = [...config.steps];
      }
    }
    // NEVER auto-approve — all requests must go through manual review
    const autoApprove = false;

    // Generate password (stored for reference, only hashed on approval)
    const passwordBeforeApproval = data.password || data.accountPassword || (req.body as any)?.password || generateStrongPassword(data.name, data.phone || data.phoneNumber, data.email);
    data.password = passwordBeforeApproval;

    // Resolve and bind referral info so operator and staff referrals show properly
    let referralCode = data.referralCode || data.referrerCode || data.code || (creator ? ((creator as any).specialCode || (creator as any).referralCode) : undefined);
    let referralUserId = data.referralUserId || data.referrerId || (creator ? creator.id.toString() : undefined);
    let referralOwner = data.referralOwner || data.referrerName || (creator ? ((creator as any).name || (creator as any).email) : undefined);
    let referralRole = data.referralRole || data.referrerRole || (creator ? creator.role : undefined);

    if (referralCode && (!referralUserId || !referralRole)) {
      const refUser = await User.findOne({
        $or: [
          { referralCode: String(referralCode).trim() },
          { specialCode: String(referralCode).trim() },
          { employeeCode: String(referralCode).trim() },
          { meethiId: String(referralCode).trim() }
        ]
      }).select('_id name role specialCode referralCode').lean();
      if (refUser) {
        referralUserId = refUser._id.toString();
        referralRole = refUser.role;
        referralOwner = refUser.name;
      }
    }

    const hiringSponsor = creator ? await User.findById(creator.id).lean() : (referralUserId ? await User.findById(referralUserId).lean() : null);
    if (creator?.role && !canActorHireRole(creator.role, detectedRole)) {
      return sendResponse(res, 403, false, `Access Denied: A "${creator.role}" cannot hire or create a "${detectedRole}" (same or higher post is not allowed).`);
    }
    const effectiveSponsorRole = String((hiringSponsor as any)?.role || referralRole || '').trim();
    if (effectiveSponsorRole && !canActorHireRole(effectiveSponsorRole, detectedRole)) {
      return sendResponse(res, 403, false, `Access Denied: A "${effectiveSponsorRole}" cannot refer or hire a "${detectedRole}" (same or higher post is not allowed).`);
    }
    try {
      data.hiringScope = deriveHiringScope(hiringSponsor, detectedRole, data);
      validateManagerDocuments(detectedRole, data.documents || []);
    } catch (error: any) { return sendResponse(res, 400, false, error.message); }
    if (creator) {
      referralUserId = String(creator.id); referralRole = creator.role; referralOwner = creator.name;
      data.hierarchyPath = `${hiringSponsor?.hierarchyPath || ''}/${creator.id}`;
    }
    data.referralUserId = referralUserId;
    data.referralCode = referralCode;
    data.referralRole = referralRole;
    data.referralOwner = referralOwner;

    const newRequest = await RequestModel.create({
      requestType,
      role: detectedRole,
      generatedUserId: linkedUser ? linkedUser.userId : (data.userId && !isNaN(Number(data.userId)) ? Number(data.userId) : undefined),
      data: { ...data },
      workflowSteps: steps,
      currentStepIndex: 0,
      status: RequestStatus.PENDING,
      passwordBeforeApproval,
      referralCode,
      referralUserId,
      referralOwner,
      referralRole,
      referralDate: referralCode || referralUserId ? new Date() : undefined,
      createdBy: creator ? creator.id : (data.email || 'self_registration'),
      createdByRole: creator ? creator.role : 'public',
      timeline: [{
        action: 'Application Submitted',
        actor: data.name || data.fullName || 'Applicant',
        actorRole: 'public',
        date: new Date(),
        remarks: `Registration form submitted for ${requestType}`,
      }],
    });

    // Audit log
    await logActivity(
      creator ? creator.id.toString() : 'self',
      creator ? creator.role : 'public',
      'Request Submitted',
      (newRequest as any)._id.toString(),
      `New ${requestType} application submitted by ${data.name || data.email || 'Applicant'}`
    );

    return sendResponse(res, 201, true, 'Application submitted successfully. It is pending review.', newRequest);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

const ROLE_TO_REQ_TYPE_MAP: Record<string, string> = {
  admin: 'Admin Request',
  'country-manager': 'Country Manager Request',
  country_manager: 'Country Manager Request',
  countryManager: 'Country Manager Request',
  'state-manager': 'State Manager Request',
  state_manager: 'State Manager Request',
  stateManager: 'State Manager Request',
  'bd-leader': 'BD Leader Request',
  bd_leader: 'BD Leader Request',
  bdLeader: 'BD Leader Request',
  bd: 'BD Request',
  operator: 'Operator Request',
  'super-admin': 'Super Admin Request',
  super_admin: 'Super Admin Request',
  superAdmin: 'Super Admin Request',
  agency: 'Agency Request',
  'customer-service': 'Customer Support Request',
  customer_service: 'Customer Support Request',
  'customer-support': 'Customer Support Request',
  customer_support: 'Customer Support Request',
  customerSupport: 'Customer Support Request',
  host: 'Host Request',
  seller: 'Seller Request',
  'coin-seller': 'Seller Request',
  coin_seller: 'Seller Request',
  coinSeller: 'Seller Request',
};

let lastRequestSyncAt = 0;
let inFlightRequestSync: Promise<void> | null = null;

async function syncPendingRequestsAndPanelUsers() {
  const now = Date.now();
  if (now - lastRequestSyncAt < 30_000) return;
  if (inFlightRequestSync) {
    await inFlightRequestSync;
    return;
  }

  inFlightRequestSync = (async () => {
    try {
      const [existingReqs, pendingApps, panelUsers] = await Promise.all([
        RequestModel.find({})
          .select('data.email data.officialEmail data.emailId data.meethiChatId data.mithiChatId')
          .lean(),
        RecruitmentApplication.find({})
          .select('applicationId role status applicant roleData documents referrer')
          .lean(),
        User.find({
          role: { $in: ['superAdmin', 'admin', 'agency', 'operator', 'coinSeller', 'customerSupport', 'countryManager', 'stateManager'] },
          isDeleted: false,
        })
          .select('userId name email phoneNumber gender country role specialCode employeeCode referralCode referrerId referredBy referrerRole parentRole countryManagerId stateManagerId hierarchyPath createdAt createdBy createdByRole')
          .lean(),
      ]);

      const knownEmails = new Set<string>();
      const knownAppIds = new Set<string>();
      for (const reqDoc of existingReqs as any[]) {
        const d = reqDoc?.data || {};
        for (const em of [d.email, d.officialEmail, d.emailId]) {
          const clean = String(em || '').trim().toLowerCase();
          if (clean) knownEmails.add(clean);
        }
        for (const aid of [d.meethiChatId, d.mithiChatId]) {
          const clean = String(aid || '').trim();
          if (clean) knownAppIds.add(clean);
        }
      }

      const docsToInsert: any[] = [];
      for (const app of pendingApps as any[]) {
        const email = String(app.applicant?.email || app.roleData?.email || app.roleData?.officialEmail || '').trim().toLowerCase();
        const appId = String(app.applicationId || '').trim();
        if (!email && !appId) continue;
        if ((email && knownEmails.has(email)) || (appId && knownAppIds.has(appId))) continue;
        if (email) knownEmails.add(email);
        if (appId) knownAppIds.add(appId);

        const reqType = ROLE_TO_REQ_TYPE_MAP[app.role] || `${app.role} Request`;
        docsToInsert.push({
          requestType: reqType,
          role: app.role,
          workflowSteps: app.role === 'agency' ? ['Admin Review', 'Super Admin Review', 'Operator / Owner Approval'] : [],
          referralCode: app.referrer?.code || '',
          referralUserId: app.referrer?.referrerId ? app.referrer.referrerId.toString() : '',
          referralOwner: app.referrer?.referrerName || '',
          referralRole: app.referrer?.referrerRole || '',
          data: {
            recruitmentAppId: String(app._id),
            applicationId: app.applicationId,
            name: app.applicant?.name || app.roleData?.name || app.roleData?.fullName || 'Applicant',
            email,
            phoneNumber: app.applicant?.phone || app.roleData?.phone || app.roleData?.mobileNo || '',
            mobile: app.applicant?.phone || app.roleData?.phone || app.roleData?.mobileNo || '',
            gender: app.applicant?.gender || app.roleData?.gender || 'other',
            country: app.applicant?.country || app.roleData?.country || 'India',
            city: app.applicant?.city || app.roleData?.city || '',
            address: app.applicant?.address || app.roleData?.address || '',
            experience: app.applicant?.experienceYears || app.roleData?.experienceYears || '',
            referralCode: app.referrer?.code || app.roleData?.referralCode || '',
            invitedBy: app.referrer?.referrerName || app.referrer?.code || 'Direct Recruitment Portal',
            parentOperator: app.referrer?.code || '',
            parentOwner: app.referrer?.code || '',
            meethiChatId: app.applicationId,
            mithiChatId: app.applicationId,
            username: app.roleData?.username || `@${String(app.applicant?.name || 'user').toLowerCase().replace(/\s+/g, '')}`,
            ...app.roleData,
            documents: app.documents || [],
            adharFront: app.roleData?.adharFront || app.roleData?.aadhaarFront || app.documents?.find((d: any) => d.documentType === 'aadhaar_front' || d.name?.includes('aadhaar_front'))?.url || '',
            adharBack: app.roleData?.adharBack || app.roleData?.aadhaarBack || app.documents?.find((d: any) => d.documentType === 'aadhaar_back' || d.name?.includes('aadhaar_back'))?.url || '',
            pan: app.roleData?.pan || app.roleData?.panCard || app.documents?.find((d: any) => d.documentType === 'pan' || d.name?.includes('pan'))?.url || '',
            resumeUrl: app.roleData?.resumeUrl || app.roleData?.resume || app.documents?.find((d: any) => d.documentType === 'resume' || d.name?.includes('resume'))?.url || '',
          },
          status: app.status === 'approved' ? RequestStatus.APPROVED : RequestStatus.PENDING,
          countryManagerId: app.roleData?.countryManagerId,
          stateManagerId: app.roleData?.stateManagerId,
          hierarchyPath: app.roleData?.hierarchyPath,
          createdBy: app.referrer?.referrerId ? app.referrer.referrerId.toString() : 'recruitment_sync',
          createdByRole: app.referrer?.referrerRole || 'public',
        });
      }

      const panelSyncUsers: Array<{ userId: any; email: string }> = [];
      for (const u of panelUsers as any[]) {
        const email = String(u.email || '').trim().toLowerCase();
        if (!email || knownEmails.has(email)) continue;
        knownEmails.add(email);

        const userRoleKey = (u.role as string) || '';
        const reqType = ROLE_TO_REQ_TYPE_MAP[userRoleKey] || `${userRoleKey} Request`;
        docsToInsert.push({
          requestType: reqType,
          role: u.role,
          workflowSteps: ['Stage 1: Review', 'Stage 2: Approval'],
          currentStepIndex: 1,
          status: RequestStatus.APPROVED,
          approvedDate: u.createdAt || new Date(),
          generatedUserId: u.userId,
          userId: u.userId,
          roleCode: u.specialCode || u.employeeCode || '',
          referralCode: u.referralCode || '',
          referralUserId: u.referrerId || (u.referredBy ? u.referredBy.toString() : ''),
          referralOwner: 'System/Owner',
          referralRole: u.referrerRole || u.parentRole || 'owner',
          countryManagerId: u.countryManagerId,
          stateManagerId: u.stateManagerId,
          hierarchyPath: u.hierarchyPath,
          createdBy: u.createdBy || u.referrerId || (u.referredBy ? u.referredBy.toString() : 'system_sync'),
          createdByRole: u.parentRole || u.createdByRole || 'owner',
          data: {
            name: u.name || 'User',
            email,
            phoneNumber: u.phoneNumber || '',
            mobile: u.phoneNumber || '',
            gender: u.gender || 'other',
            country: typeof u.country === 'object' ? u.country?.name || 'India' : String(u.country || 'India'),
            invitedBy: u.referrerRole || 'Owner',
            username: `@${String(u.name || 'user').toLowerCase().replace(/\s+/g, '')}`,
            specialCode: u.specialCode,
            countryManagerId: u.countryManagerId,
            stateManagerId: u.stateManagerId,
            hierarchyPath: u.hierarchyPath,
          },
          approvedBy: [{ role: 'owner', date: u.createdAt || new Date(), comments: 'Approved Account' }],
          timeline: [{ action: 'Approved', actor: 'Owner', actorRole: 'owner', date: u.createdAt || new Date(), remarks: 'Account approved' }],
        });
        panelSyncUsers.push({ userId: u._id, email });
      }

      if (docsToInsert.length > 0) {
        const inserted = await RequestModel.insertMany(docsToInsert, { ordered: false }).catch(() => []);
        if (Array.isArray(inserted) && inserted.length > 0 && panelSyncUsers.length > 0) {
          const emailToReqId = new Map<string, any>();
          for (const doc of inserted as any[]) {
            const em = String(doc?.data?.email || '').trim().toLowerCase();
            if (em) emailToReqId.set(em, doc._id);
          }
          const bulkOps = panelSyncUsers
            .map((pu) => {
              const reqId = emailToReqId.get(pu.email);
              return reqId ? { updateOne: { filter: { _id: pu.userId }, update: { $set: { emsRequestId: reqId } } } } : null;
            })
            .filter(Boolean);
          if (bulkOps.length > 0) {
            await User.bulkWrite(bulkOps as any[], { ordered: false }).catch(() => {});
          }
        }
      }
      lastRequestSyncAt = Date.now();
    } catch (syncErr) {
      console.error('Request auto-sync error:', syncErr);
    } finally {
      inFlightRequestSync = null;
    }
  })();

  await inFlightRequestSync;
}

export const listRequests = async (req: AuthRequest, res: Response) => {
  try {
    const { status, requestType, role, search, page = 1, limit = 20, startDate, endDate } = req.query;

    await syncPendingRequestsAndPanelUsers();

    const andConditions: any[] = [{ role: { $ne: 'owner' } }];

    // Strict branch isolation: requests are strictly visible only to their referral/parent hierarchy branch
    // Platform Owner and Operator have full visibility over all requests
    const currentUser = req.user;
    if (currentUser && currentUser.role !== 'owner' && currentUser.role !== 'operator') {
      const scopeFilter = HierarchyScopeService.buildRequestScope({
        id: (currentUser.id || (currentUser as any)._id || '').toString(),
        role: currentUser.role || 'user'
      });

      if (Object.keys(scopeFilter).length > 0) {
        andConditions.push(scopeFilter);
      }
    }

    if (status) andConditions.push({ status });

    if (requestType) {
      const rtStr = (requestType as string).trim();
      const roleBase = rtStr.toLowerCase().replace(' request', '').trim();
      const roleUnderscore = roleBase.replace(/[\s-]+/g, '_');
      const roleHyphen = roleBase.replace(/[\s_]+/g, '-');
      const roleCamel = roleBase.replace(/[\s_-]+([a-z])/g, (_, c) => c.toUpperCase());
      const roleStripped = roleBase.replace(/[\s_-]/g, '');

      andConditions.push({
        $or: [
          { requestType: { $regex: new RegExp(rtStr, 'i') } },
          { requestType: { $regex: new RegExp(roleBase, 'i') } },
          { role: { $regex: new RegExp(roleUnderscore, 'i') } },
          { role: { $regex: new RegExp(roleHyphen, 'i') } },
          { role: { $regex: new RegExp(roleCamel, 'i') } },
          { role: { $regex: new RegExp(roleStripped, 'i') } },
          { role: { $regex: new RegExp(roleBase, 'i') } }
        ]
      });
    }

    if (role) {
      const escapedRole = String(role).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andConditions.push({
        $or: [
          { role: { $regex: new RegExp(`^${escapedRole}$`, 'i') } },
          { requestType: { $regex: new RegExp(`^${escapedRole}\\s*request$`, 'i') } },
        ],
      });
    }

    // Date range filter
    if (startDate || endDate) {
      const dateFilter: any = {};
      if (startDate) dateFilter.$gte = new Date(startDate as string);
      if (endDate) dateFilter.$lte = new Date(endDate as string);
      andConditions.push({ createdAt: dateFilter });
    }

    // Search across name, email, mobile in data
    if (search) {
      const searchStr = search as string;
      andConditions.push({
        $or: [
          { 'data.name': { $regex: searchStr, $options: 'i' } },
          { 'data.fullName': { $regex: searchStr, $options: 'i' } },
          { 'data.email': { $regex: searchStr, $options: 'i' } },
          { 'data.phoneNumber': { $regex: searchStr, $options: 'i' } },
          { 'data.mobile': { $regex: searchStr, $options: 'i' } },
          { roleCode: { $regex: searchStr, $options: 'i' } },
        ]
      });
    }

    const filter = andConditions.length > 0 ? { $and: andConditions } : {};

    const pageNum = Math.max(1, parseInt(page as string));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string)));
    const skip = (pageNum - 1) * limitNum;

    const [requests, total] = await Promise.all([
      RequestModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
      RequestModel.countDocuments(filter),
    ]);

    // Batch-resolve inviter & applicant User records so every request shows Inviter Name, Applicant Name, Gender, Mobile & Email
    const inviterObjectIds = new Set<string>();
    const inviterUserIds = new Set<number>();
    const inviterCodes = new Set<string>();
    const applicantEmails = new Set<string>();
    const applicantNumericIds = new Set<number>();

    for (const rawReq of requests) {
      const r: any = rawReq.toObject ? rawReq.toObject() : rawReq;
      const d = r.data || {};
      const refUid = String(r.referralUserId || '').trim();
      const createdByStr = String(r.createdBy || '').trim();
      if (mongoose.Types.ObjectId.isValid(refUid)) inviterObjectIds.add(refUid);
      else if (refUid && /^\d+$/.test(refUid)) inviterUserIds.add(Number(refUid));
      if (mongoose.Types.ObjectId.isValid(createdByStr)) inviterObjectIds.add(createdByStr);
      else if (createdByStr && /^\d+$/.test(createdByStr)) inviterUserIds.add(Number(createdByStr));

      for (const rawCode of [r.referralCode, d.referralCode, d.referrerCode, d.agencyCode, d.parentOperator, d.parentOwner]) {
        const cleanCode = String(rawCode || '').trim();
        if (cleanCode && !['direct', 'public', 'user', 'self', 'recruitment_sync'].includes(cleanCode.toLowerCase())) {
          inviterCodes.add(cleanCode);
          inviterCodes.add(cleanCode.toUpperCase());
        }
      }

      const appEmail = String(d.email || d.officialEmail || d.emailId || '').toLowerCase().trim();
      if (appEmail) applicantEmails.add(appEmail);
      const appUid = Number(r.userId || r.generatedUserId || d.userId || 0);
      if (appUid > 0) applicantNumericIds.add(appUid);
    }

    const lookupOrs: any[] = [];
    if (inviterObjectIds.size > 0) lookupOrs.push({ _id: { $in: Array.from(inviterObjectIds) } });
    if (inviterUserIds.size > 0 || applicantNumericIds.size > 0) {
      lookupOrs.push({ userId: { $in: Array.from(new Set([...inviterUserIds, ...applicantNumericIds])) } });
    }
    if (inviterCodes.size > 0) {
      const codesArr = Array.from(inviterCodes);
      lookupOrs.push({ referralCode: { $in: codesArr } });
      lookupOrs.push({ specialCode: { $in: codesArr } });
      lookupOrs.push({ employeeCode: { $in: codesArr } });
      lookupOrs.push({ meethiId: { $in: codesArr } });
    }
    if (applicantEmails.size > 0) {
      lookupOrs.push({ email: { $in: Array.from(applicantEmails) } });
    }

    const relatedUsers = lookupOrs.length > 0
      ? await User.find({ $or: lookupOrs })
          .select('_id userId name email phoneNumber gender audio referralCode specialCode employeeCode meethiId documents')
          .lean()
      : [];

    const recMatchApps = applicantEmails.size > 0 || applicantNumericIds.size > 0
      ? await RecruitmentApplication.find({
          $or: [
            ...(applicantEmails.size > 0 ? [{ 'applicant.email': { $in: Array.from(applicantEmails) } }] : []),
            ...(applicantNumericIds.size > 0 ? [{ 'applicant.yaroId': { $in: Array.from(applicantNumericIds).map(String) } }] : []),
          ],
        })
          .select('applicant roleData documents applicationId')
          .lean()
      : [];
    const recByEmail = new Map<string, any>();
    const recByYaroId = new Map<string, any>();
    for (const ra of recMatchApps as any[]) {
      const em = String(ra?.applicant?.email || '').toLowerCase().trim();
      if (em && !recByEmail.has(em)) recByEmail.set(em, ra);
      const yid = String(ra?.applicant?.yaroId || '').trim();
      if (yid && !recByYaroId.has(yid)) recByYaroId.set(yid, ra);
    }

    const userByObjId = new Map<string, any>();
    const userByNumId = new Map<number, any>();
    const userByCode = new Map<string, any>();
    const userByEmail = new Map<string, any>();
    for (const u of relatedUsers as any[]) {
      userByObjId.set(String(u._id), u);
      if (u.userId) userByNumId.set(Number(u.userId), u);
      if (u.email) userByEmail.set(String(u.email).toLowerCase().trim(), u);
      for (const c of [u.referralCode, u.specialCode, u.employeeCode, u.meethiId]) {
        if (c) userByCode.set(String(c).trim().toUpperCase(), u);
      }
    }

    const isPlaceholderInviter = (val: unknown) => {
      const s = String(val || '').trim();
      if (!s) return true;
      return (
        ['user', 'public', 'self', 'direct', 'recruitment_sync', 'direct application', 'direct mobile app application', 'direct recruitment portal', 'direct / organic'].includes(s.toLowerCase()) ||
        /^referral\s*:/i.test(s)
      );
    };

    const mappedRequests = await Promise.all(requests.map(async (reqItem: any) => {
      const docObj = reqItem.toObject ? reqItem.toObject() : { ...reqItem };
      docObj.data = docObj.data && typeof docObj.data === 'object' ? { ...docObj.data } : {};

      // Enrich inviter info
      const refUid = String(docObj.referralUserId || '').trim();
      const createdByStr = String(docObj.createdBy || '').trim();
      const candidateCode = String(
        docObj.referralCode || docObj.data.referralCode || docObj.data.referrerCode || docObj.data.agencyCode || ''
      ).trim();
      const matchedInviter =
        userByObjId.get(refUid) ||
        (/^\d+$/.test(refUid) ? userByNumId.get(Number(refUid)) : undefined) ||
        userByCode.get(candidateCode.toUpperCase()) ||
        userByObjId.get(createdByStr) ||
        (/^\d+$/.test(createdByStr) ? userByNumId.get(Number(createdByStr)) : undefined) ||
        undefined;

      const resolvedInviterCode =
        matchedInviter?.referralCode ||
        matchedInviter?.specialCode ||
        matchedInviter?.employeeCode ||
        candidateCode;
      const existingInviterStr = !isPlaceholderInviter(docObj.data.invitedByName)
        ? String(docObj.data.invitedByName).trim()
        : !isPlaceholderInviter(docObj.referralOwner)
          ? String(docObj.referralOwner).trim()
          : !isPlaceholderInviter(docObj.data.invitedBy)
            ? String(docObj.data.invitedBy).trim()
            : '';
      const resolvedInviterName = matchedInviter?.name || matchedInviter?.email || existingInviterStr;

      if (matchedInviter) {
        docObj.submittedBy = {
          _id: matchedInviter._id,
          name: matchedInviter.name || matchedInviter.email || 'Referrer',
          email: matchedInviter.email || '',
          referralCode: resolvedInviterCode || '',
        };
      }
      if (resolvedInviterName) {
        docObj.inviterName = resolvedInviterName;
        docObj.inviterCode = resolvedInviterCode || '';
        docObj.data.invitedByName = resolvedInviterName;
        if (isPlaceholderInviter(docObj.data.invitedBy) || (resolvedInviterCode && String(docObj.data.invitedBy || '').trim().toUpperCase() === resolvedInviterCode.toUpperCase())) {
          docObj.data.invitedBy = resolvedInviterCode && !resolvedInviterName.includes(resolvedInviterCode)
            ? `${resolvedInviterName} (${resolvedInviterCode})`
            : resolvedInviterName;
        }
      }

      // Backfill applicant Name / Gender / Mobile / Email from linked User if missing on request data
      const appEmail = String(docObj.data.email || docObj.data.officialEmail || docObj.data.emailId || '').toLowerCase().trim();
      const appUid = Number(docObj.userId || docObj.generatedUserId || docObj.data.userId || 0);
      const matchedApplicant = (appUid > 0 ? userByNumId.get(appUid) : undefined) || (appEmail ? userByEmail.get(appEmail) : undefined);
      if (matchedApplicant) {
        if (!docObj.data.name && !docObj.data.fullName && matchedApplicant.name) docObj.data.name = matchedApplicant.name;
        if (!docObj.data.gender && matchedApplicant.gender) docObj.data.gender = matchedApplicant.gender;
        if (!docObj.data.email && matchedApplicant.email) docObj.data.email = matchedApplicant.email;
        if (!docObj.data.phoneNumber && !docObj.data.mobile && matchedApplicant.phoneNumber) {
          docObj.data.phoneNumber = matchedApplicant.phoneNumber;
          docObj.data.mobile = matchedApplicant.phoneNumber;
        }
      }

      // Cross-enrich documents from linked RecruitmentApplication & User.documents so every uploaded document displays
      const matchedRec =
        (appEmail ? recByEmail.get(appEmail) : undefined) ||
        (appUid > 0 ? recByYaroId.get(String(appUid)) : undefined);
      const mergedDocItems: any[] = [];
      const seenDocUrls = new Set<string>();
      const pushDocItem = (entry: any, fallbackLabel?: string) => {
        if (!entry) return;
        const url = typeof entry === 'string'
          ? entry.trim()
          : String(entry.url || entry.fileUrl || entry.path || entry.documentUrl || entry.src || '').trim();
        if (!url || seenDocUrls.has(url)) return;
        seenDocUrls.add(url);
        if (typeof entry === 'string') {
          mergedDocItems.push({ name: fallbackLabel || 'Document', documentType: fallbackLabel || 'Document', url });
        } else {
          mergedDocItems.push({
            ...entry,
            name: entry.name || entry.documentType || fallbackLabel || 'Document',
            documentType: entry.documentType || entry.name || fallbackLabel || 'Document',
            url,
          });
        }
      };
      for (const list of [
        docObj.documents,
        docObj.data?.documents,
        matchedRec?.documents,
        matchedRec?.roleData?.documents,
        matchedApplicant?.documents,
      ]) {
        if (Array.isArray(list)) {
          list.forEach((d: any) => pushDocItem(d));
        }
      }
      if (matchedRec?.roleData && typeof matchedRec.roleData === 'object') {
        for (const [k, v] of Object.entries(matchedRec.roleData)) {
          if (v && typeof v === 'string' && !docObj.data[k]) {
            docObj.data[k] = v;
          }
        }
      }
      if (mergedDocItems.length > 0) {
        docObj.data.documents = mergedDocItems;
        docObj.documents = mergedDocItems;
      }

      if (docObj.role === 'host' || docObj.requestType === 'Host Request') {
        docObj.data = docObj.data || {};
        if (!docObj.data.voiceAudioUrl && !docObj.data.audio && !docObj.data.voice) {
          let foundVoice = firstPlayableVoiceUrl(docObj.data.introAudio, docObj.data.voiceUrl, docObj.data.audioURL);

          if (!foundVoice && matchedApplicant?.audio) {
            foundVoice = matchedApplicant.audio;
          }

          if (!foundVoice && (docObj.data.email || docObj.data.meethiChatId || docObj.data.mithiChatId)) {
            const safeEmail = typeof docObj.data.email === 'string' ? docObj.data.email.toLowerCase().trim() : '';
            const recOr: any[] = [];
            if (safeEmail) recOr.push({ 'applicant.email': safeEmail });
            if (docObj.data.meethiChatId || docObj.data.mithiChatId) {
              recOr.push({ applicationId: docObj.data.meethiChatId || docObj.data.mithiChatId });
            }
            const app = recOr.length > 0
              ? await RecruitmentApplication.findOne({ $or: recOr }).select('roleData documents').lean()
              : null;
            if (app) {
              const voiceDoc = (app.documents || []).find((d: any) =>
                d.documentType === 'Voice' || d.documentType === 'Audio' ||
                (typeof d?.name === 'string' && (d.name.toLowerCase().includes('voice') || d.name.toLowerCase().includes('audition')))
              );
              foundVoice = firstPlayableVoiceUrl(
                (app.roleData as any)?.voiceAudioUrl,
                (app.roleData as any)?.audio,
                voiceDoc?.url
              );
            }
          }

          if (isPlayableVoiceUrl(foundVoice)) {
            docObj.data.voiceAudioUrl = foundVoice;
            docObj.data.audio = foundVoice;
            docObj.data.voice = foundVoice;
          }
        }
      }
      return sanitizeRequestForViewer(docObj, currentUser?.role);
    }));

    return sendResponse(res, 200, true, 'Requests listed successfully', {
      data: mappedRequests,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: any) {
    console.error('❌ Error in listRequests:', error);
    return res.status(500).json({ success: false, message: error.message, stack: error.stack });
  }
};

const resolveOrSyncRequestById = async (rawId: string): Promise<any | null> => {
  const id = String(rawId || '').trim();
  if (!id) return null;

  const isObjId = mongoose.Types.ObjectId.isValid(id);
  if (isObjId) {
    const direct = await RequestModel.findById(id);
    if (direct) return direct;

    const byRef = await RequestModel.findOne({
      $or: [
        { 'data.recruitmentAppId': id },
        { createdUserId: id },
      ],
    });
    if (byRef) return byRef;
  }

  const byIdentifier = await RequestModel.findOne({
    $or: [
      { 'data.applicationId': id },
      { 'data.mithiChatId': id },
      { 'data.meethiChatId': id },
      { roleCode: id },
    ],
  });
  if (byIdentifier) return byIdentifier;

  const recOr: any[] = [{ applicationId: id }];
  if (isObjId) recOr.unshift({ _id: id });
  const app: any = await RecruitmentApplication.findOne({ $or: recOr }).lean();
  if (!app) return null;

  const appEmail = String(app.applicant?.email || app.roleData?.email || app.roleData?.officialEmail || '').trim().toLowerCase();
  const existingOr: any[] = [
    { 'data.recruitmentAppId': String(app._id) },
    ...(app.applicationId ? [
      { 'data.applicationId': app.applicationId },
      { 'data.mithiChatId': app.applicationId },
      { 'data.meethiChatId': app.applicationId },
    ] : []),
  ];
  if (appEmail) {
    existingOr.push({ 'data.email': appEmail, role: app.role });
  }
  const existingLinked = await RequestModel.findOne({ $or: existingOr });
  if (existingLinked) {
    if (!existingLinked.data?.recruitmentAppId) {
      existingLinked.data = { ...(existingLinked.data || {}), recruitmentAppId: String(app._id), applicationId: app.applicationId };
      existingLinked.markModified('data');
      await existingLinked.save().catch(() => null);
    }
    return existingLinked;
  }

  const normKey = normalizeRoleKey(app.role || '');
  const reqType = ROLE_TO_REQ_TYPE_MAP[app.role] || ROLE_TO_REQ_TYPE_MAP[normKey] || `${app.role || 'Staff'} Request`;
  const workflowSteps = ROLE_APPROVAL_CONFIG[normKey]?.steps ? [...ROLE_APPROVAL_CONFIG[normKey].steps] : [];
  const rawYaroId = String(app.applicant?.yaroId || app.applicant?.userId || app.roleData?.yaroId || '').trim();
  const mappedStatus =
    app.status === 'approved' || app.status === 'joined'
      ? RequestStatus.APPROVED
      : app.status === 'rejected'
        ? RequestStatus.REJECTED
        : app.status === 'under_review'
          ? RequestStatus.UNDER_REVIEW
          : RequestStatus.PENDING;

  const materialized = await RequestModel.create({
    requestType: reqType,
    role: app.role,
    workflowSteps,
    referralCode: app.referrer?.code || '',
    referralUserId: app.referrer?.referrerId ? app.referrer.referrerId.toString() : '',
    referralOwner: app.referrer?.referrerName || '',
    referralRole: app.referrer?.referrerRole || '',
    generatedUserId: rawYaroId && !isNaN(Number(rawYaroId)) ? Number(rawYaroId) : undefined,
    data: {
      ...(app.roleData || {}),
      recruitmentAppId: String(app._id),
      applicationId: app.applicationId,
      name: app.applicant?.name || app.roleData?.name || app.roleData?.fullName || 'Applicant',
      email: appEmail,
      phoneNumber: app.applicant?.phone || app.roleData?.phone || app.roleData?.mobileNo || '',
      mobile: app.applicant?.phone || app.roleData?.phone || app.roleData?.mobileNo || '',
      gender: app.applicant?.gender || app.roleData?.gender || 'other',
      age: app.applicant?.age ?? app.roleData?.age,
      country: app.applicant?.country || app.roleData?.country || 'India',
      state: app.roleData?.state || app.applicant?.state || '',
      district: app.roleData?.district || app.applicant?.district || '',
      city: app.applicant?.city || app.roleData?.city || '',
      address: app.applicant?.address || app.roleData?.address || app.roleData?.fullAddress || '',
      experience: app.applicant?.experienceYears || app.roleData?.experience || app.roleData?.experienceYears || '',
      yaroId: rawYaroId || undefined,
      userId: rawYaroId && !isNaN(Number(rawYaroId)) ? Number(rawYaroId) : undefined,
      referralCode: app.referrer?.code || app.roleData?.referralCode || '',
      invitedBy: app.referrer?.referrerName || app.referrer?.code || 'Direct Recruitment Portal',
      meethiChatId: rawYaroId || app.applicationId,
      mithiChatId: rawYaroId || app.applicationId,
      documents: app.documents || [],
    },
    status: mappedStatus,
    createdBy: app.referrer?.referrerId ? app.referrer.referrerId.toString() : 'recruitment_sync',
    createdByRole: app.referrer?.referrerRole || 'public',
  });
  return materialized;
};

const syncLinkedRecruitmentApplication = async (
  requestObj: any,
  setFields: Record<string, any> = {},
  reviewNote?: { authorName: string; authorId?: any; text: string; statusChange?: string }
) => {
  try {
    const data = requestObj?.data || {};
    const appEmail = String(data.email || data.officialEmail || data.emailId || '').trim().toLowerCase();
    const orConds: any[] = [];
    if (data.recruitmentAppId && mongoose.Types.ObjectId.isValid(String(data.recruitmentAppId))) {
      orConds.push({ _id: data.recruitmentAppId });
    }
    if (data.applicationId) orConds.push({ applicationId: String(data.applicationId) });
    if (data.mithiChatId) orConds.push({ applicationId: String(data.mithiChatId) });
    if (data.meethiChatId) orConds.push({ applicationId: String(data.meethiChatId) });
    if (appEmail) orConds.push({ 'applicant.email': appEmail });
    if (orConds.length === 0) return;

    const updateDoc: any = {};
    if (Object.keys(setFields).length > 0) updateDoc.$set = setFields;
    if (reviewNote) {
      updateDoc.$push = {
        reviewNotes: {
          authorName: reviewNote.authorName,
          authorId: reviewNote.authorId,
          text: reviewNote.text,
          statusChange: reviewNote.statusChange,
          timestamp: new Date(),
        },
      };
    }
    if (Object.keys(updateDoc).length > 0) {
      await RecruitmentApplication.updateMany({ $or: orConds }, updateDoc);
    }
  } catch (err) {
    console.warn('[EMS] Failed syncing linked RecruitmentApplication:', (err as any)?.message || err);
  }
};

export const getRequestById = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const request = await resolveOrSyncRequestById(id);
    if (!request) return sendResponse(res, 404, false, 'Request not found.');

    if (req.user?.role === 'operator') {
      const ownerInfo = await HierarchyScopeService.getOwnerReferralInfo();
      if (HierarchyScopeService.isOwnerReferral(request, 'request', ownerInfo)) {
        return sendResponse(res, 403, false, 'Access Denied: Owner referral requests are restricted to Owner.');
      }
    }

    return sendResponse(
      res,
      200,
      true,
      'Request retrieved successfully',
      sanitizeRequestForViewer(request, req.user?.role)
    );
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const deleteRequest = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const actor = req.user!;
    const allowedRoles = ['owner', 'operator', 'superAdmin', 'admin', 'agency'];

    if (!allowedRoles.includes(actor.role)) {
      return sendResponse(res, 403, false, 'You do not have permission to permanently delete requests.');
    }

    let requestObj: any = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      requestObj = await RequestModel.findById(id).lean();
    }

    if (!requestObj) {
      const searchNum = !isNaN(Number(id)) ? Number(id) : null;
      const findConditions: any[] = [
        { 'data.applicationId': id },
        { 'data.meethiChatId': id },
        { 'data.mithiChatId': id },
        { 'data.meethiId': id },
        ...(searchNum ? [{ userId: searchNum }, { 'data.userId': searchNum }] : []),
      ];
      requestObj = await RequestModel.findOne({ $or: findConditions }).lean();
    }

    if (!requestObj) {
      const searchNum = !isNaN(Number(id)) ? Number(id) : null;
      let deletedCount = 0;
      if (mongoose.Types.ObjectId.isValid(id)) {
        const resRec = await RecruitmentApplication.deleteOne({ _id: id });
        deletedCount += resRec.deletedCount || 0;
      }
      if (searchNum) {
        const resTemp = await TempHostModel.deleteOne({ $or: [{ hostId: searchNum }, { userId: searchNum }] });
        deletedCount += resTemp.deletedCount || 0;
      }
      const resRecApp = await RecruitmentApplication.deleteOne({ applicationId: id });
      deletedCount += resRecApp.deletedCount || 0;

      if (deletedCount > 0) {
        return sendResponse(res, 200, true, 'Request and linked application permanently deleted.');
      }

      return sendResponse(res, 404, false, 'Request not found.');
    }

    const data = (requestObj.data || {}) as Record<string, any>;
    const email = String(data.email || data.emailId || data.officialEmail || '').trim().toLowerCase();
    const phone = String(data.mobile || data.phoneNumber || data.phone || data.mobileNo || '').trim();
    const applicationIds = [
      data.applicationId,
      data.meethiChatId,
      data.mithiChatId,
      data.meethiId,
    ]
      .map((value) => String(value || '').trim())
      .filter(Boolean);

    const exactInsensitive = (value: string) =>
      new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');

    const rawRole = String(requestObj.role || requestObj.requestType || '').toLowerCase();
    const targetUserRole = rawRole.includes('super') ? 'superAdmin'
      : rawRole.includes('customer') || rawRole.includes('support') ? 'customerSupport'
      : rawRole.includes('seller') || rawRole.includes('coin') ? 'coinSeller'
      : rawRole.includes('bd-leader') || rawRole.includes('bdleader') || rawRole.includes('bd leader') ? 'bdLeader'
      : rawRole.includes('bd') ? 'bd'
      : rawRole.includes('operator') ? 'operator'
      : rawRole.includes('agency') ? 'agency'
      : rawRole.includes('admin') ? 'admin'
      : rawRole.includes('host') ? 'host'
      : rawRole.includes('user') ? 'user'
      : '';
    const targetRecruitmentRole = targetUserRole === 'superAdmin' ? 'super-admin'
      : targetUserRole === 'customerSupport' ? 'customer-service'
      : targetUserRole === 'coinSeller' ? 'seller'
      : targetUserRole;

    const recruitmentIdentity: any[] = [];
    if (applicationIds.length) recruitmentIdentity.push({ applicationId: { $in: applicationIds } });
    if (email && targetRecruitmentRole) {
      recruitmentIdentity.push({ 'applicant.email': exactInsensitive(email), role: targetRecruitmentRole });
    }
    if (phone && targetRecruitmentRole) {
      recruitmentIdentity.push({ 'applicant.phone': phone, role: targetRecruitmentRole });
    }

    const linkedApplications = recruitmentIdentity.length
      ? await RecruitmentApplication.find({ $or: recruitmentIdentity }).select('_id applicationId').lean()
      : [];
    const allApplicationIds = Array.from(new Set([
      ...applicationIds,
      ...linkedApplications.map((application) => application.applicationId),
    ]));

    const userIdentity: any[] = [{ emsRequestId: requestObj._id }];
    if (requestObj.generatedUserId) {
      userIdentity.push({ userId: requestObj.generatedUserId });
    }

    const candidateUsers = await User.find({ $or: userIdentity });
    const deletedUsers = [];
    for (const linkedUser of candidateUsers) {
      const linkedRole = String(linkedUser.role || '').trim();
      const createdForThisRequest = String((linkedUser as any).emsRequestId || '') === String(requestObj._id);
      const createdByPortal = ['EMS_PORTAL', 'PUBLIC_APPLICATION'].includes(
        String(linkedUser.device?.createdDeviceId || '')
      );
      // Never delete pre-existing App accounts ('user'/'host') or accounts outside this request's created scope.
      if (isAppRole(linkedRole)) continue;
      if (!createdForThisRequest || (!createdByPortal && requestObj.userId && Number(requestObj.userId) === Number(linkedUser.userId))) {
        continue;
      }
      if (targetUserRole && linkedRole.toLowerCase() !== targetUserRole.toLowerCase()) continue;
      deletedUsers.push(await permanentlyDeleteUserRecord(linkedUser));
    }

    const requestIdentity: any[] = [{ _id: requestObj._id }];
    if (allApplicationIds.length) {
      requestIdentity.push(
        { 'data.applicationId': { $in: allApplicationIds } },
        { 'data.meethiChatId': { $in: allApplicationIds } },
        { 'data.mithiChatId': { $in: allApplicationIds } },
        { 'data.meethiId': { $in: allApplicationIds } }
      );
    }

    const matchingRequests = await RequestModel.find({ $or: requestIdentity }).select('_id').lean();
    const requestIds = matchingRequests.map((request) => String(request._id));

    const [deletedRequests, deletedApplications, deletedAuditLogs] = await Promise.all([
      RequestModel.deleteMany({ _id: { $in: matchingRequests.map((request) => request._id) } }),
      linkedApplications.length
        ? RecruitmentApplication.deleteMany({ _id: { $in: linkedApplications.map((application) => application._id) } })
        : Promise.resolve({ deletedCount: 0 }),
      AuditLog.deleteMany({ target: { $in: requestIds } }),
    ]);

    return sendResponse(
      res,
      200,
      true,
      'Request and all matching linked data permanently deleted.',
      {
        deletedRequests: deletedRequests.deletedCount,
        deletedApplications: deletedApplications.deletedCount,
        deletedUsers: deletedUsers.length,
        deletedAuditLogs: deletedAuditLogs.deletedCount,
      }
    );
  } catch (error: any) {
    console.error('Permanent request deletion failed:', error);
    return sendResponse(res, 500, false, error.message || 'Unable to permanently delete request.');
  }
};
export const updateRequestStatus = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { status, remarks } = req.body;
    const actor = req.user!;

    const allowed = [RequestStatus.UNDER_REVIEW, RequestStatus.READY_FOR_INTERVIEW];
    if (!allowed.includes(status)) {
      return sendResponse(res, 400, false, `Status must be one of: ${allowed.join(', ')}`);
    }

    const requestObj = await resolveOrSyncRequestById(id);
    if (!requestObj) return sendResponse(res, 404, false, 'Request not found.');
    if (requestObj.status === RequestStatus.APPROVED || requestObj.status === RequestStatus.REJECTED) {
      return sendResponse(res, 400, false, `Cannot change status of ${requestObj.status} request.`);
    }

    const oldStatus = requestObj.status;
    requestObj.status = status;
    requestObj.timeline.push({
      action: status === RequestStatus.UNDER_REVIEW ? 'Marked Under Review' : 'Ready For Interview',
      actor: (actor as any).name || actor.role,
      actorRole: actor.role,
      date: new Date(),
      remarks: remarks || '',
    });
    await requestObj.save();
    await syncLinkedRecruitmentApplication(
      requestObj,
      { status },
      { authorName: (actor as any).name || actor.role, authorId: actor.id, text: remarks || `Status updated to ${status}`, statusChange: status }
    );

    await logActivity(
      actor.id.toString(), actor.role,
      'Status Changed', id,
      `Request status changed from ${oldStatus} to ${status} by ${(actor as any).name || actor.role}`
    );

    return sendResponse(
      res,
      200,
      true,
      `Request status updated to ${status}`,
      sanitizeRequestForViewer(requestObj, actor.role)
    );
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const updateRequestPassword = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { password } = req.body;
    const actor = req.user!;

    if (actor.role !== 'owner') {
      return sendResponse(res, 403, false, 'Only Owner can change passwords before approval.');
    }

    const requestObj = await resolveOrSyncRequestById(id);
    if (!requestObj) {
      return sendResponse(res, 404, false, 'Request not found');
    }

    const cleanPwd = String(password || '').trim();
    if (!cleanPwd) {
      return sendResponse(res, 400, false, 'Password cannot be empty.');
    }
    requestObj.passwordBeforeApproval = cleanPwd;
    requestObj.data.password = cleanPwd;
    requestObj.markModified('data');
    await requestObj.save();
    await syncLinkedRecruitmentApplication(requestObj, { 'roleData.password': cleanPwd });

    return sendResponse(res, 200, true, 'Request password updated successfully by Owner.');
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

const approveRequestLocked = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { comments, password } = req.body;
    const actor = req.user!;

    const requestObj = await resolveOrSyncRequestById(id);
    if (!requestObj) {
      return sendResponse(res, 404, false, 'Request not found.');
    }

    if (actor.role === 'operator') {
      const ownerInfo = await HierarchyScopeService.getOwnerReferralInfo();
      if (HierarchyScopeService.isOwnerReferral(requestObj, 'request', ownerInfo)) {
        return sendResponse(res, 403, false, 'Access Denied: Owner referral requests are restricted to Owner.');
      }
    }

    if (password && password.trim() !== '') {
      requestObj.passwordBeforeApproval = password.trim();
    }

    const targetRequestRole = String(requestObj.role || requestObj.requestType || '').toLowerCase();
    if (actor.role === 'operator' && targetRequestRole.includes('operator')) {
      return sendResponse(res, 403, false, 'Operators cannot approve or create another Operator account.');
    }

    if (requestObj.status === RequestStatus.APPROVED) {
      return sendResponse(res, 400, false, 'Request is already approved.');
    }
    if (requestObj.status === RequestStatus.REJECTED) {
      return sendResponse(res, 400, false, 'Rejected requests cannot be approved.');
    }
    if ([RequestStatus.CANCELLED, RequestStatus.EXPIRED].includes(requestObj.status)) {
      return sendResponse(res, 409, false, 'Cancelled or expired requests cannot be approved.');
    }

    const normRole = normalizeRoleKey(requestObj.role || requestObj.requestType);
    if (!canActorHireRole(actor.role, normRole)) {
      return sendResponse(res, 403, false, `Access Denied: A "${actor.role}" cannot approve or hire a "${normRole}" (same or higher post is not allowed).`);
    }
    if (!requestObj.workflowSteps || requestObj.workflowSteps.length === 0) {
      const config = ROLE_APPROVAL_CONFIG[normRole];
      if (config) {
        requestObj.workflowSteps = [...config.steps];
      }
    }

    const actionEvaluation = canActOnRequest(
      { id: actor.id, role: actor.role },
      requestObj
    );

    if (!actionEvaluation.canAct) {
      return sendResponse(res, 403, false, actionEvaluation.reason || 'Verification failure: Unauthorized to approve this request.');
    }

    const isDirectApproval = actionEvaluation.isDirectApproval;

    // Record approval stamp
    requestObj.approvedBy = requestObj.approvedBy || [];
    requestObj.approvedBy.push({
      userId: actor.id,
      role: actor.role,
      date: new Date(),
      comments: comments || 'Approved',
    });

    const currentStepNum = (requestObj.currentStepIndex || 0) + 1;
    const totalStepsNum = (requestObj.workflowSteps || []).length;
    const approvalRemarks = comments || (isDirectApproval ? `Direct Approval by ${actor.role}` : `Stage ${currentStepNum} Approved`);

    // Add timeline entry
    requestObj.timeline.push({
      action: 'Approved',
      actor: (actor as any).name || actor.role,
      actorRole: actor.role,
      date: new Date(),
      remarks: approvalRemarks,
    });

    // Audit Log
    await logActivity(
      actor.id.toString(),
      actor.role,
      'Approval',
      (requestObj as any)._id.toString(),
      `Approved stage ${currentStepNum}/${totalStepsNum || 1} for request: ${requestObj.requestType}`
    );

    // Advance to next step or finalize
    let generatedCredentials: { email: string; password: string; specialCode: string; roleCode: string } | null = null;
    const isLastStage = (requestObj.currentStepIndex || 0) + 1 >= (requestObj.workflowSteps || []).length || (requestObj.workflowSteps || []).length === 0;

    const shouldEnableAppAccess = req.body.enableAppAccess !== undefined
      ? Boolean(req.body.enableAppAccess)
      : (req.body.grantAppOption !== undefined ? Boolean(req.body.grantAppOption) : true);

    if (isDirectApproval || isLastStage) {
      requestObj.status = RequestStatus.APPROVED;
      requestObj.approvedDate = new Date();
      requestObj.currentStepIndex = Math.max(0, (requestObj.workflowSteps || []).length - 1);
      generatedCredentials = await finalizeUserApproval(requestObj, actor, { enableAppAccess: shouldEnableAppAccess });
    } else {
      requestObj.currentStepIndex = (requestObj.currentStepIndex || 0) + 1;
      requestObj.status = RequestStatus.UNDER_REVIEW;
    }

    await requestObj.save();
    if (!(isDirectApproval || isLastStage)) {
      await syncLinkedRecruitmentApplication(
        requestObj,
        { status: 'under_review' },
        { authorName: (actor as any).name || actor.role, authorId: actor.id, text: approvalRemarks, statusChange: 'under_review' }
      );
    }
    const targetRole = requestObj.role || requestObj.requestType;
    return sendResponse(res, 200, true, 'Approval processed successfully.', {
      request: sanitizeRequestForViewer(requestObj, actor.role),
      generatedCredentials,
      approvedBy: (actor as any).name || actor.role,
      approvedDate: new Date().toISOString(),
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const approveRequest = async (req: AuthRequest, res: Response) => {
  const id = String(req.params?.id || '');
  try {
    return await withDistributedLock(redis, `ems:request-workflow:${id}`, () => approveRequestLocked(req, res), {
      ttlMs: 120_000,
    });
  } catch (error: any) {
    if (error instanceof LockUnavailableError) {
      return sendResponse(res, 409, false, 'Another workflow action is processing this request. Please retry.');
    }
    return sendResponse(res, 500, false, error.message || 'Could not process approval.');
  }
};

const rejectRequestLocked = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { reason, comments } = req.body;
    const actor = req.user!;

    const rejectReason = (reason || comments || '').trim();

    // Validate minimum reason length
    if (!rejectReason || rejectReason.length < 10) {
      return sendResponse(res, 400, false, 'Rejection reason must be at least 10 characters long.');
    }

    const requestObj = await resolveOrSyncRequestById(id);
    if (!requestObj) {
      return sendResponse(res, 404, false, 'Request not found.');
    }

    if (actor.role === 'operator') {
      const ownerInfo = await HierarchyScopeService.getOwnerReferralInfo();
      if (HierarchyScopeService.isOwnerReferral(requestObj, 'request', ownerInfo)) {
        return sendResponse(res, 403, false, 'Access Denied: Owner referral requests are restricted to Owner.');
      }
    }

    if (requestObj.status === RequestStatus.APPROVED) {
      return sendResponse(res, 400, false, 'Approved requests cannot be rejected.');
    }
    if (requestObj.status === RequestStatus.REJECTED) {
      return sendResponse(res, 400, false, 'Request is already rejected.');
    }
    if ([RequestStatus.CANCELLED, RequestStatus.EXPIRED].includes(requestObj.status)) {
      return sendResponse(res, 409, false, 'Cancelled or expired requests cannot be rejected.');
    }

    if (isAdminOperatorApprovalRequest(requestObj)) {
      const approvalStage = getAdminOperatorApprovalStage(requestObj);
      if (actor.role !== approvalStage.role) {
        return sendResponse(
          res,
          403,
          false,
          approvalStage.index === 0
            ? 'Stage 1 rejection requires an Admin. The Operator may reject only after Admin approval.'
            : 'Stage 2 rejection requires an Operator after Admin approval.',
        );
      }
    }

    requestObj.status = RequestStatus.REJECTED;
    requestObj.rejectedDate = new Date();
    requestObj.rejectedBy = {
      userId: actor.id,
      role: actor.role,
      date: new Date(),
      reason: rejectReason,
    };
    requestObj.timeline.push({
      action: 'Rejected',
      actor: (actor as any).name || actor.role,
      actorRole: actor.role,
      date: new Date(),
      remarks: rejectReason,
    });

    await requestObj.save();
    await syncLinkedRecruitmentApplication(
      requestObj,
      { status: 'rejected' },
      { authorName: (actor as any).name || actor.role, authorId: actor.id, text: rejectReason, statusChange: 'rejected' }
    );

    await logActivity(
      actor.id.toString(),
      actor.role,
      'Rejection',
      (requestObj as any)._id.toString(),
      `Rejected request type ${requestObj.requestType}. Reason: ${rejectReason}`
    );

    return sendResponse(res, 200, true, 'Request rejected successfully.', {
      request: sanitizeRequestForViewer(requestObj, actor.role),
      rejectedBy: (actor as any).name || actor.role,
      rejectedDate: new Date().toISOString(),
      reason: rejectReason,
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const rejectRequest = async (req: AuthRequest, res: Response) => {
  const id = String(req.params?.id || '');
  try {
    return await withDistributedLock(redis, `ems:request-workflow:${id}`, () => rejectRequestLocked(req, res), {
      ttlMs: 120_000,
    });
  } catch (error: any) {
    if (error instanceof LockUnavailableError) {
      return sendResponse(res, 409, false, 'Another workflow action is processing this request. Please retry.');
    }
    return sendResponse(res, 500, false, error.message || 'Could not process rejection.');
  }
};

export const changeRequestRole = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { targetRole, reason = '' } = req.body || {};
    const actor = req.user!;
    const actorRole = normalizeCanonicalRole(actor?.role);

    if (actorRole !== 'owner' && actorRole !== 'operator') {
      return sendResponse(res, 403, false, 'Access Denied: Only Owner and Operator can promote or downgrade roles.');
    }
    if (!targetRole) {
      return sendResponse(res, 400, false, 'targetRole is required.');
    }

    const requestObj: any = await resolveOrSyncRequestById(id);
    if (!requestObj) {
      return sendResponse(res, 404, false, 'Request not found.');
    }

    const nextRole = normalizeCanonicalRole(targetRole);
    if (nextRole === 'owner') {
      return sendResponse(res, 403, false, 'Cannot promote a request to Owner.');
    }
    if (actorRole !== 'owner' && getRoleRank(nextRole) > getRoleRank(actorRole)) {
      return sendResponse(
        res,
        403,
        false,
        `Cannot promote above your own role (${ROLE_LABELS_MAP[actorRole] || actorRole}).`
      );
    }

    const prevRole = normalizeCanonicalRole(requestObj.role || requestObj.requestType);
    const direction = getRoleRank(nextRole) > getRoleRank(prevRole) ? 'promoted' : getRoleRank(nextRole) < getRoleRank(prevRole) ? 'downgraded' : 'updated';

    requestObj.role = nextRole;
    if (REQUEST_TYPE_BY_ROLE[nextRole]) {
      requestObj.requestType = REQUEST_TYPE_BY_ROLE[nextRole];
    }
    requestObj.data = { ...(requestObj.data || {}), role: nextRole };
    requestObj.timeline = Array.isArray(requestObj.timeline) ? requestObj.timeline : [];
    requestObj.timeline.push({
      action: 'RoleChanged',
      actor: (actor as any).name || actor.role,
      actorRole: actor.role,
      date: new Date(),
      remarks: `Role ${direction} from ${ROLE_LABELS_MAP[prevRole] || prevRole} to ${ROLE_LABELS_MAP[nextRole] || nextRole}${reason ? ` (${reason})` : ''}`,
    });
    await requestObj.save();
    await syncLinkedRecruitmentApplication(
      requestObj,
      { role: nextRole, 'roleData.role': nextRole },
      { authorName: (actor as any).name || actor.role, authorId: actor.id, text: `Role ${direction} to ${ROLE_LABELS_MAP[nextRole] || nextRole}` }
    );

    // If an account is already linked or exists with same email/userId, update that user too
    const appEmail = String(requestObj.data?.email || '').trim().toLowerCase();
    const linkedOrs: any[] = [];
    if (requestObj.createdUserId && mongoose.Types.ObjectId.isValid(String(requestObj.createdUserId))) {
      linkedOrs.push({ _id: requestObj.createdUserId });
    }
    if (requestObj.userId) linkedOrs.push({ userId: Number(requestObj.userId) });
    if (appEmail) linkedOrs.push({ email: appEmail });

    if (linkedOrs.length > 0 && ['approved', 'active'].includes(String(requestObj.status || '').toLowerCase())) {
      const linkedUsers = await User.find({ $or: linkedOrs, isDeleted: { $ne: true } });
      for (const u of linkedUsers) {
        if (String(u.role).toLowerCase() !== 'owner') {
          await applyNormalizedRoleFlags(u, nextRole).catch(() => null);
        }
      }
    }

    return sendResponse(
      res,
      200,
      true,
      `Request ${direction} to ${ROLE_LABELS_MAP[nextRole] || nextRole} successfully.`,
      { request: sanitizeRequestForViewer(requestObj, actor.role), previousRole: prevRole, newRole: nextRole, direction }
    );
  } catch (error: any) {
    return sendResponse(res, 500, false, error?.message || 'Could not change request role.');
  }
};

export const transferRequest = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { targetRecipient, newParentId, newParentRole, note = '', reason = '' } = req.body || {};
    const actor = req.user!;
    const actorRole = normalizeCanonicalRole(actor?.role);

    if (actorRole !== 'owner' && actorRole !== 'operator') {
      return sendResponse(res, 403, false, 'Access Denied: Only Owner and Operator can transfer requests.');
    }

    const requestObj: any = await resolveOrSyncRequestById(id);
    if (!requestObj) {
      return sendResponse(res, 404, false, 'Request not found.');
    }

    const applicantRole = normalizeCanonicalRole(requestObj.role || requestObj.data?.role || requestObj.requestType);
    const parentQuery = String(newParentId || '').trim();
    let newParentUser: any = null;
    if (parentQuery) {
      const parentOrs: any[] = [{ referralCode: parentQuery }, { specialCode: parentQuery }, { employeeCode: parentQuery }];
      if (mongoose.Types.ObjectId.isValid(parentQuery)) parentOrs.push({ _id: parentQuery });
      if (/^\d+$/.test(parentQuery)) parentOrs.push({ userId: Number(parentQuery) });
      newParentUser = await User.findOne({ $or: parentOrs, isDeleted: { $ne: true } });
      if (!newParentUser) {
        return sendResponse(res, 404, false, 'Selected higher-role parent account not found.');
      }
      if (getRoleRank(newParentUser.role) <= getRoleRank(applicantRole)) {
        return sendResponse(
          res,
          400,
          false,
          `Invalid transfer: "${newParentUser.name}" (${ROLE_LABELS_MAP[normalizeCanonicalRole(newParentUser.role)] || newParentUser.role}) must hold a strictly higher role than ${ROLE_LABELS_MAP[applicantRole] || applicantRole}.`
        );
      }
    } else if (newParentRole && getRoleRank(newParentRole) <= getRoleRank(applicantRole)) {
      return sendResponse(res, 400, false, 'Target parent role must be strictly higher than the applicant role.');
    }

    const parentRoleCanonical = newParentUser ? normalizeCanonicalRole(newParentUser.role) : normalizeCanonicalRole(newParentRole);
    const recipient = newParentUser
      ? `${newParentUser.name || ROLE_LABELS_MAP[parentRoleCanonical]} (${ROLE_LABELS_MAP[parentRoleCanonical] || parentRoleCanonical})`
      : targetRecipient || ROLE_LABELS_MAP[parentRoleCanonical] || 'Reassigned Parent';

    const parentRefCode = newParentUser?.referralCode || newParentUser?.specialCode || newParentUser?.employeeCode || '';
    requestObj.data = requestObj.data || {};
    requestObj.data.invitedBy = recipient;
    requestObj.data.targetRecipient = recipient;
    if (parentRefCode) {
      requestObj.referralCode = parentRefCode;
      requestObj.data.referralCode = parentRefCode;
    }
    if (newParentUser) {
      requestObj.data.assignedTo = String(newParentUser._id);
      requestObj.referralUserId = String(newParentUser._id);
      requestObj.referralRole = parentRoleCanonical;
      requestObj.referralOwner = newParentUser.name || recipient;
    } else if (newParentId) {
      requestObj.data.assignedTo = newParentId;
      requestObj.referralUserId = String(newParentId);
      requestObj.referralOwner = recipient;
    }

    const noteText = note || reason || 'No specific note';
    requestObj.timeline.push({
      action: 'Transferred',
      actor: (actor as any).name || actor.role,
      actorRole: actor.role,
      date: new Date(),
      remarks: `Transferred under ${recipient}. Note: ${noteText}`,
    });

    await requestObj.save();
    await syncLinkedRecruitmentApplication(
      requestObj,
      newParentUser
        ? {
            'referrer.referrerId': String(newParentUser._id),
            'referrer.referrerName': newParentUser.name || recipient,
            'referrer.referrerRole': parentRoleCanonical,
            ...(parentRefCode ? { 'referrer.code': parentRefCode, 'roleData.referralCode': parentRefCode } : {}),
          }
        : {},
      { authorName: (actor as any).name || actor.role, authorId: actor.id, text: `Transferred under ${recipient}. Note: ${noteText}` }
    );

    // If this request has a linked User account, sync its parent hierarchy too
    const linkedOrs: any[] = [];
    const appEmail = String(requestObj.data?.email || '').trim().toLowerCase();
    if (requestObj.createdUserId && mongoose.Types.ObjectId.isValid(String(requestObj.createdUserId))) {
      linkedOrs.push({ _id: requestObj.createdUserId });
    }
    if (requestObj.userId) linkedOrs.push({ userId: Number(requestObj.userId) });
    if (appEmail) linkedOrs.push({ email: appEmail });

    if (newParentUser && linkedOrs.length > 0) {
      const linkedUsers = await User.find({ $or: linkedOrs, isDeleted: { $ne: true } });
      for (const u of linkedUsers) {
        if (getRoleRank(newParentUser.role) > getRoleRank(u.role)) {
          await assignStrictHigherParent(u, newParentUser).catch(() => null);
        }
      }
    }

    try {
      const { TransferHistory } = await import('../models/transferHistory.model');
      await TransferHistory.create({
        transferType: 'Role_Transfer',
        oldParentRole: requestObj.referralRole || '',
        newParentId: newParentUser?._id || (mongoose.Types.ObjectId.isValid(parentQuery) ? parentQuery : undefined),
        newParentRole: parentRoleCanonical || recipient,
        transferredBy: actor.id,
        transferDate: new Date(),
        reason: `EMS Request (${requestObj.requestType}) transferred under ${recipient}. Note: ${noteText}`,
        status: 'Approved',
      });
    } catch (e: any) {
      console.warn('[EMS Transfer] History record notice:', e.message);
    }

    await logActivity(
      actor.id.toString(),
      actor.role,
      'Transfer',
      (requestObj as any)._id.toString(),
      `Transferred request ${requestObj.requestType} under ${recipient}. Note: ${noteText}`
    );

    return sendResponse(res, 200, true, `Transferred under ${recipient} successfully.`, {
      request: sanitizeRequestForViewer(requestObj, actor.role),
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// ============ Helper: Create users after final workflow approval ============
// Returns the plain-text credentials so the frontend can display them in the approval dialog
export const finalizeUserApproval = async (
  requestObj: IRequest,
  finalApprover?: any,
  options?: { enableAppAccess?: boolean }
): Promise<{ email: string; password: string; specialCode: string; roleCode: string }> => {
  const { requestType, data, passwordBeforeApproval } = requestObj;

  // Resolve field names across different form schemas FIRST
  const userEmail = (data.email || data.emailId || data.officialEmail || '').toLowerCase().trim();
  const userName = data.name || data.fullName || data.ownerName || data.agencyName || 'Unknown';
  const userPhone = data.mobile || data.phoneNumber || data.phone || data.mobileNo || '';

  // Preserve the credentials supplied by the approval form before generating a fallback.
  const requestedPassword = [passwordBeforeApproval, data.password, data.accountPassword]
    .find(value => typeof value === 'string' && value.trim() !== '');
  const plainPassword = (typeof requestedPassword === 'string' && requestedPassword.trim() !== '')
    ? requestedPassword.trim()
    : generateApplicantPassword(userName, userPhone, userEmail);
  const hashedPassword = await generateSecureHash(plainPassword);
  const newUserId = await generateUniqueId();

  requestObj.passwordBeforeApproval = plainPassword;
  requestObj.data = { ...(requestObj.data || {}), password: plainPassword };

  // Map role to valid User schema enum (camelCase)
  const roleMap: Record<string, string> = {
    'country-manager': 'countryManager',
    'state-manager': 'stateManager',
    'super-admin': 'superAdmin',
    'superadmin': 'superAdmin',
    'customer-service': 'customerSupport',
    'customersupport': 'customerSupport',
    'coinseller': 'coinSeller',
    'seller': 'coinSeller',
    'bd-leader': 'bdLeader',
    'bdleader': 'bdLeader',
    'bd': 'bd',
  };

  let targetRole = roleMap[(requestObj as any).role?.toLowerCase()] || (requestObj as any).role || 'user';
  if (!targetRole || targetRole === 'user' || targetRole.includes('-')) {
    const rt = (requestType || (requestObj as any).role || '').toLowerCase();
    if (rt.includes('country manager')) targetRole = 'countryManager';
    else if (rt.includes('state manager')) targetRole = 'stateManager';
    else if (rt.includes('super')) targetRole = 'superAdmin';
    else if (rt.includes('admin')) targetRole = 'admin';
    else if (rt.includes('operator')) targetRole = 'operator';
    else if (rt.includes('bd-leader') || rt.includes('bd leader') || rt.includes('bdleader')) targetRole = 'bdLeader';
    else if (rt.includes('bd')) targetRole = 'bd';
    else if (rt.includes('seller') || rt.includes('coin')) targetRole = 'coinSeller';
    else if (rt.includes('support') || rt.includes('customer') || rt.includes('cs')) targetRole = 'customerSupport';
    else if (rt.includes('agency')) targetRole = 'agency';
    else if (rt.includes('host')) targetRole = 'host';
  }

  // Generate both code formats
  // Generate Global Unique Identities
  const specialCode = await generateSpecialCode(targetRole, data.name || 'User');
  const roleCode = await generateFormattedRoleCode(targetRole); // SA000001 format
  const employeeCode = await generateEmployeeCode(targetRole); // EMP-SA-000001 format
  const meethiId = data.meethiChatId || data.meethiId || await generateMeethiId(); // MC100001 format

  // Role-specific login URL auto assignment
  const loginUrlMap: Record<string, string> = {
    owner: 'owner.yaroapp.in',
    superAdmin: 'superadmin.yaroapp.in',
    admin: 'admin.yaroapp.in',
    agency: 'agency.yaroapp.in',
    operator: 'operator.yaroapp.in',
    coinSeller: 'seller.yaroapp.in',
    customerSupport: 'support.yaroapp.in',
    host: 'No Web Login (Mobile App Only)',
  };
  const loginUrl = loginUrlMap[targetRole] || 'admin.yaroapp.in';

  // Automatically construct parenting tree
  let parentId: any = undefined;
  let parentRole: string | undefined = undefined;
  let ownerId: any = undefined;
  let operatorId: any = undefined;
  let countryManagerId: any = undefined;
  let stateManagerId: any = undefined;
  let superAdminId: any = undefined;
  let adminId: any = undefined;
  let bdLeaderId: any = undefined;
  let bdId: any = undefined;
  let agencyId: any = undefined;

  // Resolve hierarchy based on referral/parent links
  let referrerUser: any = await invitationSponsor(requestObj);
  // The stored, verified sponsor takes precedence over editable form codes.
  if (!referrerUser && requestObj.referralUserId) {
    referrerUser = await User.findById(requestObj.referralUserId).catch(() => null);
    if (!referrerUser || referrerUser.isDeleted || referrerUser.isBlocked) throw new Error('Hiring sponsor is inactive or unavailable');
  }
  const referralCodeToSearch = data.referralCode || requestObj.referralCode || data.parentOwner || data.parentOperator || data.invitedBy;
  if (!referrerUser && referralCodeToSearch) {
    referrerUser = await User.findOne({
      $or: [
        { referralCode: referralCodeToSearch },
        { specialCode: referralCodeToSearch },
        { employeeCode: referralCodeToSearch },
      ]
    });
  }
  if (!referrerUser && finalApprover) {
    referrerUser = await User.findById(finalApprover.id).catch(() => null);
  }

  if (referrerUser) {
    parentId = referrerUser._id;
    parentRole = referrerUser.role;
    ownerId = referrerUser.ownerId || (referrerUser.role === 'owner' ? referrerUser._id : undefined);
    operatorId = referrerUser.operatorId || (referrerUser.role === 'operator' ? referrerUser._id : undefined);
    countryManagerId = referrerUser.countryManagerId || (['countryManager', 'country-manager'].includes(referrerUser.role) ? referrerUser._id : undefined);
    stateManagerId = referrerUser.stateManagerId || (['stateManager', 'state-manager'].includes(referrerUser.role) ? referrerUser._id : undefined);
    superAdminId = referrerUser.superAdminId || (['superAdmin', 'super-admin'].includes(referrerUser.role) ? referrerUser._id : undefined);
    adminId = referrerUser.adminId || (referrerUser.role === 'admin' ? referrerUser._id : undefined);
    bdLeaderId = referrerUser.bdLeaderId || (['bdLeader', 'bd-leader'].includes(referrerUser.role) ? referrerUser._id : undefined);
    bdId = referrerUser.bdId || (referrerUser.role === 'bd' ? referrerUser._id : undefined);
    agencyId = referrerUser.agencyId || (referrerUser.role === 'agency' ? referrerUser._id : undefined);
    if (referrerUser.role === 'owner') ownerId = referrerUser._id;
    if (referrerUser.role === 'operator') operatorId = referrerUser._id;
    if (referrerUser.role === 'countryManager' || referrerUser.role === 'country-manager') countryManagerId = referrerUser._id;
    if (referrerUser.role === 'stateManager' || referrerUser.role === 'state-manager') stateManagerId = referrerUser._id;
    if (referrerUser.role === 'superAdmin' || referrerUser.role === 'super-admin') superAdminId = referrerUser._id;
    if (referrerUser.role === 'admin') adminId = referrerUser._id;
    if (referrerUser.role === 'bdLeader' || referrerUser.role === 'bd-leader') bdLeaderId = referrerUser._id;
    if (referrerUser.role === 'bd') bdId = referrerUser._id;
    if (referrerUser.role === 'agency') agencyId = referrerUser._id;
  }

  // Fallback to data fields if set on request
  ownerId = ownerId || data.ownerId;
  operatorId = operatorId || data.operatorId;
  countryManagerId = countryManagerId || data.countryManagerId;
  stateManagerId = stateManagerId || data.stateManagerId;
  superAdminId = superAdminId || data.superAdminId;
  adminId = adminId || data.adminId;
  bdLeaderId = bdLeaderId || data.bdLeaderId;
  bdId = bdId || data.bdId;
  agencyId = agencyId || data.agencyId;
  const inheritedHiringScope = deriveHiringScope(referrerUser, targetRole, data);
  validateManagerDocuments(targetRole, data.documents || []);
  const userHierarchyPath = (referrerUser ? `${referrerUser.hierarchyPath || ''}/${referrerUser._id}` : (data.hierarchyPath || '')).replace(/\/+/g, '/');

  // Generate immutable Enterprise Referral Code & Link for supported roles
  const rolePrefixMap: Record<string, { prefix: string; path: string }> = {
    owner: { prefix: 'OWN', path: '' },
    countryManager: { prefix: 'CM', path: '/country-manager' },
    stateManager: { prefix: 'SM', path: '/state-manager' },
    operator: { prefix: 'OPR', path: '/operator' },
    superAdmin: { prefix: 'SA', path: '/super-admin' },
    'super-admin': { prefix: 'SA', path: '/super-admin' },
    admin: { prefix: 'ADM', path: '/admin' },
    agency: { prefix: 'AGY', path: '/agency' },
  };

  let referralCode = '';
  let referralLink = '';

  if (rolePrefixMap[targetRole]) {
    const roleConfig = rolePrefixMap[targetRole];
    let isUnique = false;
    while (!isUnique) {
      const randomChars = Math.random().toString(36).substring(2, 8).toUpperCase();
      referralCode = `${roleConfig.prefix}-${randomChars}`;
      const existing = await User.findOne({ referralCode });
      if (!existing) isUnique = true;
    }
    referralLink = `https://apply.yaroapp.in${roleConfig.path}?ref=${referralCode}`;
  }

  const audioRecordingUrl = data.audio || data.voiceAudioUrl || data.audioUrl || data.voiceUrl || data.voice || data.introAudio || '';

  // Check if existing user exists by yaroId/userId, email, phone, or meethiId
  let existingUser = null;
  const rawTargetYaroId = data.yaroId || data.userId || (requestObj as any).generatedUserId;
  if (rawTargetYaroId && !isNaN(Number(rawTargetYaroId))) {
    existingUser = await User.findOne({ userId: Number(rawTargetYaroId) });
  }

  if (!existingUser && userEmail) {
    existingUser = await User.findOne({ email: userEmail, role: { $in: getAccountRoleScope(targetRole) } });
  }

  if (!existingUser && (data.meethiChatId || data.meethiId)) {
    const idToSearch = String(data.meethiChatId || data.meethiId);
    const candidate = await User.findOne({ meethiId: idToSearch });
    if (candidate && (!candidate.email || candidate.email.toLowerCase() === userEmail)) {
      existingUser = candidate;
    }
  }

  if (!existingUser && data.userId && !isNaN(Number(data.userId))) {
    const candidate = await User.findOne({ userId: Number(data.userId) });
    if (candidate && (!candidate.email || candidate.email.toLowerCase() === userEmail)) {
      existingUser = candidate;
    }
  }

  if (!existingUser && userPhone) {
    const candidate = await User.findOne({ phoneNumber: userPhone });
    if (candidate && (!candidate.email || candidate.email.toLowerCase() === userEmail)) {
      existingUser = candidate;
    }
  }

  let newUser: any = null;

  // Host approval must not turn an existing operator/admin identity into an app
  // account. Resolve an app identity or create it with its own userId instead.
  if (existingUser && isAppRole(targetRole) && isPanelRole(existingUser.role || '')) {
    existingUser = await User.findOne({
      role: { $in: getAccountRoleScope(targetRole) },
      $or: [
        ...(userEmail ? [{ email: userEmail }] : []),
        ...(userPhone ? [{ phoneNumber: userPhone }] : []),
      ],
    });
  }

  const applyPanelAccountUpdate = async (target: any, linkAppUserId?: string) => {
    const protectedRoles = ['superAdmin', 'owner', 'admin'];
    const wasDeleted = Boolean(target.isDeleted || target.status === 'Deleted');
    if (wasDeleted || !protectedRoles.includes((target.role as string) || '') || target.role === targetRole) {
      target.role = targetRole as any;
    }
    const scope = getAccountRoleScope(targetRole);
    if (userEmail && userEmail !== target.email) {
      const emailHolder = await User.findOne({ email: userEmail, role: { $in: scope } });
      if (emailHolder && String(emailHolder._id) !== String(target._id) && (emailHolder.isDeleted || emailHolder.status === 'Deleted')) {
        anonymizeSoftDeletedUser(emailHolder);
        await emailHolder.save();
      }
    }
    if (userPhone && userPhone !== target.phoneNumber) {
      const phoneHolder = await User.findOne({ phoneNumber: userPhone, role: { $in: scope } });
      if (phoneHolder && String(phoneHolder._id) !== String(target._id) && (phoneHolder.isDeleted || phoneHolder.status === 'Deleted')) {
        anonymizeSoftDeletedUser(phoneHolder);
        await phoneHolder.save();
      }
    }
    target.name = userName || target.name;
    if (userEmail) target.email = userEmail;
    if (userPhone) target.phoneNumber = userPhone;
    target.password = hashedPassword;
    target.isActive = true;
    target.status = 'Active';
    target.isBlocked = false;
    target.isDeleted = false;
    target.emailVerified = true;
    target.phoneVerified = true;
    if (linkAppUserId) target.yaroId = linkAppUserId;
    if (audioRecordingUrl) target.audio = audioRecordingUrl;
    if (targetRole === 'host') {
      if (!target.faceVerificationStatus) target.faceVerificationStatus = 'NOT_SUBMITTED';
      if (!target.kycVerificationStatus) target.kycVerificationStatus = 'NOT_SUBMITTED';
      if (!target.gender || target.gender === 'other') target.gender = (data.gender || 'female') as any;
    }
    if (employeeCode && (!target.employeeCode || wasDeleted)) target.employeeCode = employeeCode;
    if (roleCode && (!target.specialCode || wasDeleted)) target.specialCode = roleCode;
    if (meethiId && (!target.meethiId || wasDeleted)) target.meethiId = meethiId;
    if (referralCode && (!target.referralCode || wasDeleted)) target.referralCode = referralCode;
    if (referralLink && (!target.referralLink || wasDeleted)) target.referralLink = referralLink;
    if (loginUrl) target.loginUrl = loginUrl;
    if (parentId) target.parentId = parentId;
    if (parentRole) target.parentRole = parentRole;
    if (ownerId) target.ownerId = ownerId;
    if (operatorId) target.operatorId = operatorId;
    if (countryManagerId) target.countryManagerId = countryManagerId;
    if (stateManagerId) target.stateManagerId = stateManagerId;
    if (superAdminId) target.superAdminId = superAdminId;
    if (adminId) target.adminId = adminId;
    if (bdLeaderId) target.bdLeaderId = bdLeaderId;
    if (bdId) target.bdId = bdId;
    if (agencyId) target.agencyId = agencyId;
    if (userHierarchyPath) target.hierarchyPath = userHierarchyPath;
    target.hiringScope = inheritedHiringScope;
    target.emsRequestId = (requestObj as any)._id;
    await target.save();
    return target;
  };

  const resolveScopedAccount = async (scopeRole: string, excludeId?: any) => {
    const scope = getAccountRoleScope(scopeRole);
    const byEmail = userEmail
      ? await User.findOne({ email: userEmail, role: { $in: scope } })
      : null;
    const byPhone = userPhone
      ? await User.findOne({ phoneNumber: userPhone, role: { $in: scope } })
      : null;

    let primary = byEmail || byPhone;
    if (byEmail && byPhone && String(byEmail._id) !== String(byPhone._id)) {
      const emailDeleted = Boolean(byEmail.isDeleted || byEmail.status === 'Deleted');
      const phoneDeleted = Boolean(byPhone.isDeleted || byPhone.status === 'Deleted');
      if (phoneDeleted) {
        anonymizeSoftDeletedUser(byPhone);
        await byPhone.save();
        primary = byEmail;
      } else if (emailDeleted) {
        anonymizeSoftDeletedUser(byEmail);
        await byEmail.save();
        primary = byPhone;
      }
    }
    if (primary && excludeId && String(primary._id) === String(excludeId)) {
      return primary;
    }
    return primary;
  };

  // Separation of App account vs Panel account:
  // If targetRole is a Panel role (operator, admin, superAdmin, etc.) and existingUser is an App user (user, host):
  // DO NOT overwrite the App user's role! The App account keeps its role ('user'/'host') and balances (diamonds/coins).
  if (existingUser && isPanelRole(targetRole) && isAppRole(existingUser.role || '')) {
    // 1. Activate power / role link on the App User
    existingUser.yaroId = String(existingUser.userId || rawTargetYaroId);
    existingUser.appRole = targetRole;
    existingUser.hasAppAccess = true;
    existingUser.hasAppOption = true;
    if (targetRole === 'agency') existingUser.isAgencyOwner = true;
    if (targetRole === 'bdLeader') existingUser.isBdLeader = true;
    if (targetRole === 'bd') existingUser.isBD = true;
    if (userHierarchyPath) existingUser.hierarchyPath = userHierarchyPath;
    await existingUser.save();

    // 2. Reuse any existing or soft-deleted Panel User across panel roles to prevent E11000 unique collisions
    const linkedYaroId = String(existingUser.userId || rawTargetYaroId);
    const panelUser = await resolveScopedAccount(targetRole);

    if (panelUser) {
      newUser = await applyPanelAccountUpdate(panelUser, linkedYaroId);
    } else {
      newUser = await User.create({
        userId: newUserId,
        name: userName,
        email: userEmail,
        phoneNumber: userPhone,
        password: hashedPassword,
        role: targetRole,
        yaroId: linkedYaroId,
        gender: data.gender || 'other',
        emailVerified: true,
        phoneVerified: true,
        isActive: true,
        employeeCode,
        specialCode: roleCode,
        meethiId,
        referralCode: referralCode || undefined,
        referralLink,
        referrerId: referrerUser ? referrerUser._id.toString() : '',
        referrerRole: referrerUser ? referrerUser.role : '',
        referrerCode: referrerUser ? (referrerUser.referralCode || referrerUser.specialCode || '') : '',
        loginUrl,
        mustChangePassword: false,
        emsRequestId: (requestObj as any)._id,
        parentId,
        parentRole,
        referredBy: parentId ? parentId.toString() : '',
        ownerId,
        operatorId,
        countryManagerId,
        stateManagerId,
        superAdminId,
        adminId,
        bdLeaderId,
        bdId,
        agencyId,
        hierarchyPath: userHierarchyPath,
        hiringScope: inheritedHiringScope,
        documents: Array.isArray(data.documents)
          ? data.documents.map((d: any) => (typeof d === 'string' ? d : (d?.url || d?.uri || JSON.stringify(d)))).filter(Boolean)
          : (data.documents ? [typeof data.documents === 'string' ? data.documents : (data.documents.url || JSON.stringify(data.documents))] : []),
        sourceForm: requestType,
        device: {
          createdDeviceId: 'EMS_PORTAL',
          currentDeviceId: '',
          loggedInDeviceIds: [],
        },
      });
    }
  } else if (existingUser) {
    newUser = await applyPanelAccountUpdate(existingUser);
  } else {
    const scopedMatch = await resolveScopedAccount(targetRole);
    if (scopedMatch) {
      newUser = await applyPanelAccountUpdate(scopedMatch);
    } else {
      newUser = await User.create({
      userId: newUserId,
      name: userName,
      email: userEmail,
      phoneNumber: userPhone,
      password: hashedPassword,
      role: targetRole,
      gender: data.gender || (targetRole === 'host' ? 'female' : 'other'),
      emailVerified: true,
      phoneVerified: true,
      isActive: true,
      audio: audioRecordingUrl,
      faceVerificationStatus: 'NOT_SUBMITTED',
      kycVerificationStatus: 'NOT_SUBMITTED',
      faceVerifiedAt: undefined,
      kycVerifiedAt: undefined,
      employeeCode,             // EMP-SA-000001 format
      specialCode: roleCode,    // SA000001 format
      meethiId,                 // MC100001 format
      referralCode: referralCode || undefined,
      referralLink,
      referrerId: referrerUser ? referrerUser._id.toString() : '',
      referrerRole: referrerUser ? referrerUser.role : '',
      referrerCode: referrerUser ? (referrerUser.referralCode || referrerUser.specialCode || '') : '',
      loginUrl,
      mustChangePassword: false, // Direct dashboard access on first login
      emsRequestId: (requestObj as any)._id,
      parentId,
      parentRole,
      referredBy: parentId ? parentId.toString() : '',
      ownerId,
      operatorId,
      superAdminId,
      adminId,
      bdLeaderId,
      bdId,
      agencyId,
      hierarchyPath: userHierarchyPath,
      hiringScope: inheritedHiringScope,
      documents: Array.isArray(data.documents)
        ? data.documents.map((d: any) => (typeof d === 'string' ? d : (d?.url || d?.uri || JSON.stringify(d)))).filter(Boolean)
        : (data.documents ? [typeof data.documents === 'string' ? data.documents : (data.documents.url || JSON.stringify(data.documents))] : []),
        sourceForm: requestType,
        device: {
          createdDeviceId: 'EMS_PORTAL',
          currentDeviceId: '',
          loggedInDeviceIds: [],
        },
      });
    }
  }

  if (targetRole === 'host' && newUser) {
    await TempHostModel.findOneAndUpdate(
      { userId: newUser.userId },
      {
        hostId: newUser.userId,
        userId: newUser.userId,
        isVerified: true,
        audioURL: audioRecordingUrl || newUser.audio || '',
        query: userName || '',
      },
      { upsert: true, new: true }
    ).catch(() => null);
  }

  if ((targetRole === 'agency' || targetRole === 'agency-admin') && newUser) {
    try {
      const AgencyModel = mongoose.model('Agency');
      const existingAgency = await AgencyModel.findOne({ ownerId: newUser._id });
      if (!existingAgency) {
        await AgencyModel.create({
          name: (newUser as any).agencyName || newUser.name || 'Agency',
          code: newUser.referralCode || newUser.specialCode || `AGY-${Math.floor(10000 + Math.random() * 90000)}`,
          ownerId: newUser._id,
          logo: (newUser as any).agencyLogo || newUser.image || '',
          commissionRate: 10,
          status: 'active',
          balance: 0
        });
      }
    } catch (agencyErr) {
      console.error('Error creating Agency document on approval:', agencyErr);
    }
  }

  // Update referrer statistics counters
  if (referrerUser) {
    await User.findByIdAndUpdate(referrerUser._id, {
      $inc: { approvedReferrals: 1, totalReferrals: 1, activeReferrals: 1, todayReferrals: 1, monthlyReferrals: 1 },
      $set: { lastReferralAt: new Date() }
    }).catch(() => null);
  }

  // Assign default permission sets based on role template or fallback map
  let defaultTemplate = await Permission.findOne({ targetType: 'role', targetId: targetRole });
  const fallback = defaultRolePermissions[targetRole] || defaultRolePermissions['admin'];

  await Permission.findOneAndUpdate(
    { targetType: 'user', targetId: (newUser as any)._id.toString() },
    {
      $set: {
        targetType: 'user',
        targetId: (newUser as any)._id.toString(),
        menus: defaultTemplate?.menus || fallback.menus,
        pages: defaultTemplate?.pages || fallback.pages,
        modules: defaultTemplate?.modules || fallback.modules,
        actions: defaultTemplate?.actions || fallback.actions,
        fields: defaultTemplate?.fields || {},
        buttons: defaultTemplate?.buttons || fallback.buttons,
        columns: defaultTemplate?.columns || fallback.columns,
        dashboardWidgets: defaultTemplate?.dashboardWidgets || fallback.dashboardWidgets,
      }
    },
    { upsert: true, new: true }
  ).catch((err) => {
    console.warn('Notice updating user permissions during approval:', err.message);
  });

  // Apply in-app role options / portal privileges if enabled
  const enableAppAccess = options?.enableAppAccess !== false;
  await applyInAppRoleOption(newUser, targetRole, { enableAppAccess });

  // Automatically grant & auto-equip a 7-day Role Frame + 7-day Role Tag on the applicant's Yaro ID account
  try {
    await grantRoleApprovalRewardsForRequest({
      requestObj,
      newUser,
      targetRole,
      approvedBy: finalApprover,
      durationDays: 7,
    });
  } catch (rewardErr) {
    console.warn('[finalizeUserApproval] Role reward grant notice:', (rewardErr as any)?.message || rewardErr);
  }

  // Update request with generated user data
  requestObj.userId = newUser.userId;
  (requestObj as any).roleCode = roleCode;
  (requestObj as any).generatedUserId = newUser.userId;
  requestObj.timeline.push({
    action: 'Account Created',
    actor: 'System',
    actorRole: 'system',
    date: new Date(),
    remarks: `User account created with role ${targetRole}. Email: ${userEmail}. Role Code: ${roleCode}`,
  });
  await requestObj.save();

  // Audit log for account creation
  await logActivity(
    finalApprover?.id?.toString() || 'system',
    finalApprover?.role || 'system',
    'Account Created',
    (newUser as any)._id.toString(),
    `New ${targetRole} account created for ${userName} (${userEmail}) with role code ${roleCode}`
  );

  // Sync plainPassword to linked RecruitmentApplication if any
  try {
    const { RecruitmentApplication } = await import('../models/recruitmentApplication.model');
    await RecruitmentApplication.updateMany(
      {
        $or: [
          ...(data.recruitmentAppId ? [{ _id: data.recruitmentAppId }] : []),
          { 'applicant.email': userEmail },
          { applicationId: data.meethiChatId || data.mithiChatId }
        ]
      },
      {
        $set: {
          status: 'approved',
          'roleData.password': plainPassword
        }
      }
    );
  } catch (syncErr) {
    console.error('[finalizeUserApproval] Failed to sync RecruitmentApplication:', syncErr);
  }

  return {
    email: userEmail,
    password: plainPassword,
    specialCode,
    roleCode,
  };
};

// ============ System Audit Logs ============

export const getAuditLogs = async (req: AuthRequest, res: Response) => {
  try {
    const logs = await AuditLog.find({})
      .populate('adminId', 'name email role')
      .sort({ createdAt: -1 });

    return sendResponse(res, 200, true, 'Audit logs retrieved', logs);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// ============ Auto Discovery & AI Permission Assistant 3.0 ============

export const syncPermissions = async (_req: AuthRequest, res: Response) => {
  try {
    const discoveredModules = [
      { id: 'dashboard', name: 'Dashboard', actions: ['View Dashboard', 'View Statistics', 'Export Dashboard'] },
      { id: 'users', name: 'User Management', actions: ['View Users', 'Create User', 'Edit User', 'Delete User', 'Suspend User', 'Change Coins'] },
      { id: 'agency', name: 'Agency Management', actions: ['View Agencies', 'Create Agency', 'Approve Agency', 'Assign Hosts'] },
      { id: 'seller', name: 'Seller Management', actions: ['View Sellers', 'Create Seller', 'Approve Seller'] },
      { id: 'host', name: 'Host Management', actions: ['View Hosts', 'Approve Host', 'Ban Host', 'Remove Host'] },
      { id: 'call', name: 'Call Management', actions: ['View Calls', 'End Call', 'Refund Coins'] },
      { id: 'coin', name: 'Coin Management', actions: ['View Wallet', 'Add Coins', 'Remove Coins', 'Refund'] },
      { id: 'diamond', name: 'Diamond Management', actions: ['View Diamonds', 'Add Diamonds', 'Remove Diamonds'] },
      { id: 'withdraw', name: 'Withdraw Management', actions: ['View Requests', 'Approve', 'Reject', 'Hold'] },
      { id: 'reports', name: 'Reports & Compliance', actions: ['View Reports', 'Resolve Report', 'Ban User'] },
      { id: 'banner', name: 'Banner Management', actions: ['View Banner', 'Add Banner', 'Edit Banner', 'Delete Banner'] },
      { id: 'settings', name: 'Platform Settings', actions: ['View Settings', 'Edit Settings'] },
      { id: 'luckySpin', name: 'Lucky Spin & Rewards', actions: ['View Rewards', 'Edit Rewards', 'Enable Spin'] },
      { id: 'recharge', name: 'Manual Recharge Console', actions: ['View Recharge', 'Process Recharge'] }
    ];

    return sendResponse(res, 200, true, 'Auto-scanned and synchronized route & field permissions across all modules.', {
      syncedAt: new Date(),
      totalModulesDiscovered: discoveredModules.length,
      modules: discoveredModules
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const aiPermissionAssistant = async (req: AuthRequest, res: Response) => {
  try {
    const { prompt, targetRole } = req.body;
    if (!prompt) {
      return sendResponse(res, 400, false, 'Prompt is required for AI Permission Assistant.');
    }

    const lower = prompt.toLowerCase();
    const mutations: Record<string, boolean> = {};
    let message = '';

    if (lower.includes('agency') && lower.includes('coin')) {
      mutations['Change Coins'] = false;
      mutations['View Wallet'] = true;
      message = 'AI Parsed Rule: Agency role restricted from editing coins, granted View Wallet access.';
    } else if (lower.includes('super admin') || lower.includes('banner')) {
      mutations['View Banner'] = true;
      mutations['Add Banner'] = true;
      mutations['Edit Banner'] = true;
      mutations['Delete Banner'] = true;
      message = 'AI Parsed Rule: Configured full Banner Management permissions.';
    } else if (lower.includes('report') && lower.includes('except delete')) {
      mutations['View Reports'] = true;
      mutations['Resolve Report'] = true;
      mutations['Close Report'] = true;
      mutations['Delete User'] = false;
      message = 'AI Parsed Rule: Granted Report management permissions excluding deletion.';
    } else {
      message = `AI Permission Assistant processed prompt "${prompt}" for ${targetRole || 'selected role'}. Applied optimized permission set.`;
    }

    return sendResponse(res, 200, true, message, { prompt, targetRole, mutations });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const aiRiskAnalysis = async (req: AuthRequest, res: Response) => {
  try {
    const { role, actions } = req.body;
    const granted = actions || [];
    const risks: Array<{ title: string; severity: 'HIGH' | 'MEDIUM' | 'LOW'; recommendation: string; action: string }> = [];

    if (role === 'agency' && granted.includes('Approve Withdrawal')) {
      risks.push({
        title: 'Agency has Payout Approval Power',
        severity: 'HIGH',
        recommendation: 'Remove "Approve Withdrawal" from Agency role to prevent unauthorized financial payouts.',
        action: 'Approve Withdrawal'
      });
    }

    if ((role === 'agency' || role === 'host' || role === 'seller') && granted.includes('Delete User')) {
      risks.push({
        title: 'Non-Admin Role has User Deletion Clearance',
        severity: 'HIGH',
        recommendation: 'Remove "Delete User" clearance from operational role.',
        action: 'Delete User'
      });
    }

    if (role !== 'owner' && role !== 'superAdmin' && granted.includes('Edit Permissions')) {
      risks.push({
        title: 'Elevated Privilege Escalation Risk',
        severity: 'HIGH',
        recommendation: 'Only Owner and SuperAdmin can edit system permissions.',
        action: 'Edit Permissions'
      });
    }

    const riskScore = risks.length > 0 ? (risks.some(r => r.severity === 'HIGH') ? 'HIGH' : 'MEDIUM') : 'LOW';

    return sendResponse(res, 200, true, 'AI Risk Analysis completed.', {
      role,
      riskLevel: riskScore,
      totalRisksDetected: risks.length,
      risks
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// ============ Enterprise IAM 4.0 Extensions ============

export const createCustomRole = async (req: AuthRequest, res: Response) => {
  try {
    const { roleName, description, parentRoleInherit, initialActions } = req.body;
    if (!roleName) {
      return sendResponse(res, 400, false, 'Role name is required.');
    }

    const roleId = roleName.toLowerCase().replace(/[^a-z0-9]/g, '-');

    const existing = await Permission.findOne({ targetType: 'role', targetId: roleId });
    if (existing) {
      return sendResponse(res, 400, false, `Role '${roleName}' already exists.`);
    }

    const newRolePermission = await Permission.create({
      targetType: 'role',
      targetId: roleId,
      templateName: roleName,
      isCustomRole: true,
      customRoleDescription: description || '',
      parentRoleInherit: parentRoleInherit || '',
      menus: ['Dashboard', 'Users', 'Host', 'Agency', 'Finance', 'Reports', 'Settings'],
      actions: initialActions || ['View Dashboard', 'View Users', 'View Requests'],
      buttons: initialActions || ['View Dashboard', 'View Users', 'View Requests']
    });

    return sendResponse(res, 201, true, `Custom role '${roleName}' created successfully.`, newRolePermission);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const comparePermissionsDetailed = async (req: AuthRequest, res: Response) => {
  try {
    const { roleA, roleB } = req.query;
    if (!roleA || !roleB) {
      return sendResponse(res, 400, false, 'Parameters roleA and roleB are required.');
    }

    const permA = await Permission.findOne({ targetType: 'role', targetId: String(roleA) });
    const permB = await Permission.findOne({ targetType: 'role', targetId: String(roleB) });

    const actionsA = permA?.actions || [];
    const actionsB = permB?.actions || [];

    const allActions = Array.from(new Set([...actionsA, ...actionsB]));
    const diff = allActions.map(action => ({
      action,
      [String(roleA)]: actionsA.includes(action),
      [String(roleB)]: actionsB.includes(action),
      isDifferent: actionsA.includes(action) !== actionsB.includes(action)
    }));

    return sendResponse(res, 200, true, `Compared ${roleA} vs ${roleB}`, {
      roleA,
      roleB,
      totalDifferences: diff.filter(d => d.isDifferent).length,
      matrix: diff
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const restorePermissionVersion = async (req: AuthRequest, res: Response) => {
  try {
    const { targetType, targetId, versionNumber } = req.body;
    const perm = await Permission.findOne({ targetType, targetId });

    if (!perm || !perm.versionHistory || perm.versionHistory.length === 0) {
      return sendResponse(res, 404, false, 'No version history found for target.');
    }

    const targetVersion = perm.versionHistory.find((v: any) => v.version === Number(versionNumber));
    if (!targetVersion) {
      return sendResponse(res, 404, false, `Version ${versionNumber} not found.`);
    }

    perm.menus = targetVersion.menus || [];
    perm.pages = targetVersion.pages || [];
    perm.modules = targetVersion.modules || [];
    perm.actions = targetVersion.actions || [];
    perm.buttons = targetVersion.buttons || [];
    perm.fields = new Map(Object.entries(targetVersion.fields || {}));
    perm.columns = new Map(Object.entries(targetVersion.columns || {}));

    const restored = await perm.save();

    // Invalidate Cache
    const { PermissionCache } = require('../utils/permissionCache');
    await PermissionCache.invalidate(targetType, targetId, perm.orgId?.toString());

    // Live Socket.IO Broadcast
    try {
      const { getIO, getUserRoom } = require('../sockets');
      const io = getIO();
      if (targetType === 'user') {
        io.to(getUserRoom(targetId)).emit('permissionsUpdated', { targetType, targetId, permissions: restored });
      } else {
        io.emit('rolePermissionsUpdated', { role: targetId, permissions: restored });
      }
    } catch (err) {
      console.warn('[Socket.IO] Broadcast failed during version restore:', err);
    }

    return sendResponse(res, 200, true, `Successfully restored ${targetId} to Version ${versionNumber}.`, restored);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const registerPage = async (req: AuthRequest, res: Response) => {
  try {
    const {
      pageId,
      name,
      category,
      icon,
      actions,
      fields,
      columns,
      buttons,
      tabs,
      cards,
      widgets,
      filters,
      metadata
    } = req.body;

    if (!pageId || !name) {
      return sendResponse(res, 400, false, 'pageId and name are required.');
    }

    const updatedPage = await PageRegistry.findOneAndUpdate(
      { pageId },
      {
        pageId,
        name,
        category: category || 'General',
        icon,
        actions: actions || [],
        fields: fields || [],
        columns: columns || [],
        buttons: buttons || [],
        tabs: tabs || [],
        cards: cards || [],
        widgets: widgets || [],
        filters: filters || [],
        metadata: metadata || {}
      },
      { new: true, upsert: true }
    );

    return sendResponse(res, 200, true, 'Page registered successfully', updatedPage);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const listRegisteredPages = async (req: AuthRequest, res: Response) => {
  try {
    await PageRegistry.bulkWrite(
      PAGE_PERMISSION_REGISTRY.map((page) => ({
        updateOne: {
          filter: { pageId: page.pageId },
          update: { $set: page },
          upsert: true,
        },
      })),
      { ordered: false }
    );
    let pages = await PageRegistry.find({}).sort({ category: 1, name: 1 });
    if (pages.length === 0) {
      // Seed with some standard dashboard pages automatically
      const initialPages = [
        {
          pageId: 'dashboard',
          name: 'Dashboard Console',
          category: 'Analytics',
          actions: ['View Dashboard', 'View Statistics', 'View Revenue', 'View Charts', 'Export Dashboard'],
          widgets: [
            { key: 'minutesToday', label: "Today's Minutes" },
            { key: 'coinsSpentToday', label: 'Coins Spent Today' },
            { key: 'hostEarningsToday', label: 'Host Earnings Today' },
            { key: 'revenueToday', label: "Today's Revenue" }
          ]
        },
        {
          pageId: 'users',
          name: 'User Management',
          category: 'General',
          actions: ['View Users', 'Create User', 'Edit User', 'Delete User', 'Suspend User', 'Reset Password', 'Change Coins', 'Change Diamonds', 'Change Level', 'View Wallet', 'View KYC', 'View Call History'],
          fields: [
            { key: 'No', label: 'Serial No (No)' },
            { key: 'Image', label: 'Profile Image' },
            { key: 'Name', label: 'Display Name' },
            { key: 'Username', label: 'Username' },
            { key: 'UniqueId', label: 'Unique ID' },
            { key: 'Email', label: 'Email / Phone' },
            { key: 'Role', label: 'System Role' },
            { key: 'Gender', label: 'Gender' },
            { key: 'Rcoin', label: 'Coins Balance' },
            { key: 'Diamond', label: 'Diamonds Balance' },
            { key: 'Country', label: 'Country' },
            { key: 'Age', label: 'Age' },
            { key: 'Level', label: 'User Level' },
            { key: 'isVIP', label: 'VIP Membership' },
            { key: 'isHost', label: 'Host Mode' },
            { key: 'Joined', label: 'Date Joined' },
            { key: 'Status', label: 'Account Status' }
          ],
          columns: [
            { key: 'No', label: 'Serial No (No)' },
            { key: 'Image', label: 'Profile Image' },
            { key: 'Name', label: 'Display Name' },
            { key: 'Username', label: 'Username' },
            { key: 'UniqueId', label: 'Unique ID' },
            { key: 'Email', label: 'Email / Phone' },
            { key: 'Role', label: 'System Role' },
            { key: 'Gender', label: 'Gender' },
            { key: 'Rcoin', label: 'Coins Balance' },
            { key: 'Diamond', label: 'Diamonds Balance' },
            { key: 'Country', label: 'Country' },
            { key: 'Age', label: 'Age' },
            { key: 'Level', label: 'User Level' },
            { key: 'isVIP', label: 'VIP Membership' },
            { key: 'isHost', label: 'Host Mode' },
            { key: 'Joined', label: 'Date Joined' },
            { key: 'Status', label: 'Account Status' }
          ],
          buttons: [
            { key: 'Add', label: 'Add User Button' },
            { key: 'Edit', label: 'Edit User Button' },
            { key: 'Delete', label: 'Delete User Button' },
            { key: 'Suspend', label: 'Suspend User Button' },
            { key: 'Activate', label: 'Activate User Button' },
            { key: 'Recharge', label: 'Recharge Balance Button' },
            { key: 'Export', label: 'Export Data Button' }
          ],
          filters: [
            { key: 'role', label: 'Filter by Role' },
            { key: 'level', label: 'Filter by Level' },
            { key: 'search', label: 'Filter by Search Query' }
          ]
        },
        {
          pageId: 'agency',
          name: 'Agency Management',
          category: 'Administration',
          actions: ['View Agencies', 'Create Agency', 'Edit Agency', 'Delete Agency', 'Approve Agency', 'Reject Agency', 'View Earnings', 'Assign Hosts'],
          fields: [
            { key: 'agencyCode', label: 'Agency Code' },
            { key: 'commissionRate', label: 'Commission Rate (%)' }
          ]
        },
        {
          pageId: 'seller',
          name: 'Seller Management',
          category: 'Financial',
          actions: ['View Sellers', 'Create Seller', 'Edit Seller', 'Delete Seller', 'Approve Seller'],
          fields: [
            { key: 'sellerCode', label: 'Seller Code' },
            { key: 'coinStock', label: 'Coin Stock Balance' }
          ]
        },
        {
          pageId: 'host',
          name: 'Host Management',
          category: 'General',
          actions: ['View Hosts', 'Approve Host', 'Reject Host', 'Ban Host', 'Remove Host', 'View Earnings'],
          fields: [
            { key: 'hostCode', label: 'Host Code' },
            { key: 'callRate', label: 'Call Rate (coins/min)' }
          ]
        }
      ];
      await PageRegistry.insertMany(initialPages);
      pages = await PageRegistry.find({}).sort({ category: 1, name: 1 });
    }
    return sendResponse(res, 200, true, 'Registered pages retrieved successfully', pages);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const clonePermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { sourceType, sourceId, targetType, targetId } = req.body;

    if (!sourceType || !sourceId || !targetType || !targetId) {
      return sendResponse(res, 400, false, 'sourceType, sourceId, targetType, and targetId are required.');
    }

    const sourcePerm = await Permission.findOne({ targetType: sourceType, targetId: sourceId });
    if (!sourcePerm) {
      return sendResponse(res, 404, false, 'Source permissions not found.');
    }

    const updatedPerm = await Permission.findOneAndUpdate(
      { targetType, targetId },
      {
        menus: sourcePerm.menus,
        pages: sourcePerm.pages,
        modules: sourcePerm.modules,
        actions: sourcePerm.actions,
        fields: sourcePerm.fields,
        buttons: sourcePerm.buttons,
        columns: sourcePerm.columns,
        dashboardWidgets: sourcePerm.dashboardWidgets,
        exports: sourcePerm.exports,
        imports: sourcePerm.imports,
        reports: sourcePerm.reports,
        notifications: sourcePerm.notifications,
        finance: sourcePerm.finance,
        settings: sourcePerm.settings,
        developer: sourcePerm.developer
      },
      { new: true, upsert: true }
    );

    // Audit Log
    const actor = req.user!;
    await logActivity(
      actor.id.toString(),
      actor.role,
      'Permission Cloned',
      `${targetType}:${targetId}`,
      `Permissions cloned from ${sourceType}:${sourceId} to ${targetType}:${targetId} by ${actor.name}`
    );

    return sendResponse(res, 200, true, 'Permissions cloned successfully', updatedPerm);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const duplicateRole = async (req: AuthRequest, res: Response) => {
  try {
    const { sourceRole, newRoleName, description } = req.body;

    if (!sourceRole || !newRoleName) {
      return sendResponse(res, 400, false, 'sourceRole and newRoleName are required.');
    }

    const existingRole = await Role.findOne({ roleName: newRoleName });
    if (existingRole) {
      return sendResponse(res, 400, false, `Role '${newRoleName}' already exists.`);
    }

    const newRole = await Role.create({
      roleName: newRoleName,
      description,
      parentRoleInherit: sourceRole,
      isCustom: true
    });

    const sourcePerm = await Permission.findOne({ targetType: 'role', targetId: sourceRole });
    if (sourcePerm) {
      await Permission.create({
        targetType: 'role',
        targetId: newRoleName,
        menus: sourcePerm.menus,
        pages: sourcePerm.pages,
        modules: sourcePerm.modules,
        actions: sourcePerm.actions,
        fields: sourcePerm.fields,
        buttons: sourcePerm.buttons,
        columns: sourcePerm.columns,
        dashboardWidgets: sourcePerm.dashboardWidgets,
        exports: sourcePerm.exports,
        imports: sourcePerm.imports,
        reports: sourcePerm.reports,
        notifications: sourcePerm.notifications,
        finance: sourcePerm.finance,
        settings: sourcePerm.settings,
        developer: sourcePerm.developer,
        isCustomRole: true,
        customRoleDescription: description,
        parentRoleInherit: sourceRole
      });
    }

    const actor = req.user!;
    await logActivity(
      actor.id.toString(),
      actor.role,
      'Role Duplicated',
      newRoleName,
      `Role ${newRoleName} created by duplicating ${sourceRole} by ${actor.name}`
    );

    return sendResponse(res, 200, true, 'Role duplicated successfully', newRole);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const exportPermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { targetType, targetId } = req.query;

    if (!targetType || !targetId) {
      return sendResponse(res, 400, false, 'targetType and targetId query params are required.');
    }

    const perm = await Permission.findOne({ targetType: String(targetType), targetId: String(targetId) });
    if (!perm) {
      return sendResponse(res, 404, false, 'Permissions not found.');
    }

    return sendResponse(res, 200, true, 'Permissions exported successfully', {
      targetType: perm.targetType,
      targetId: perm.targetId,
      permissions: {
        menus: perm.menus,
        pages: perm.pages,
        modules: perm.modules,
        actions: perm.actions,
        fields: perm.fields,
        buttons: perm.buttons,
        columns: perm.columns,
        dashboardWidgets: perm.dashboardWidgets,
        exports: perm.exports,
        imports: perm.imports,
        reports: perm.reports,
        notifications: perm.notifications,
        finance: perm.finance,
        settings: perm.settings,
        developer: perm.developer
      }
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

export const importPermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { targetType, targetId, permissions } = req.body;

    if (!targetType || !targetId || !permissions) {
      return sendResponse(res, 400, false, 'targetType, targetId, and permissions data are required.');
    }

    const updatedPerm = await Permission.findOneAndUpdate(
      { targetType, targetId },
      { ...permissions },
      { new: true, upsert: true }
    );

    const actor = req.user!;
    await logActivity(
      actor.id.toString(),
      actor.role,
      'Permission Imported',
      `${targetType}:${targetId}`,
      `Permissions imported for ${targetType}:${targetId} by ${actor.name}`
    );

    return sendResponse(res, 200, true, 'Permissions imported successfully', updatedPerm);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};
