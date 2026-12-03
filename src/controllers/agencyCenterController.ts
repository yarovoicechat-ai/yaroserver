import { Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import { Agency, IAgency } from '../models/agency.model';
import { HostInvitation } from '../models/hostInvitation.model';
import { createNotification } from './notificationController';
import { UserRole } from '../constants/user';
import sendResponse from '../utils/reponse';

const HOST_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Generates a cryptographically random 6-char Host Code guaranteed unique across all users.
 */
async function generateUniqueHostCode(): Promise<string> {
    for (let attempt = 0; attempt < 15; attempt++) {
        const bytes = crypto.randomBytes(6);
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += HOST_CODE_ALPHABET[bytes[i] % HOST_CODE_ALPHABET.length];
        }
        const exists = await User.exists({ hostCode: code });
        if (!exists) return code;
    }
    return `y${Date.now().toString(36).slice(-5).toUpperCase()}`;
}

/**
 * Ensures a user has a permanent, unique per-user hostCode stored in MongoDB.
 */
export async function ensureUserHostCode(userId: mongoose.Types.ObjectId | string): Promise<string> {
    const existing: any = await User.findById(userId).select('hostCode').lean();
    if (existing?.hostCode && String(existing.hostCode).trim()) {
        return String(existing.hostCode).trim();
    }
    const newCode = await generateUniqueHostCode();
    const updated: any = await User.findOneAndUpdate(
        {
            _id: userId,
            $or: [{ hostCode: { $exists: false } }, { hostCode: null }, { hostCode: '' }],
        },
        { $set: { hostCode: newCode } },
        { new: true }
    ).select('hostCode').lean();
    if (updated?.hostCode) {
        return String(updated.hostCode).trim();
    }
    const refreshed: any = await User.findById(userId).select('hostCode').lean();
    return String(refreshed?.hostCode || newCode).trim();
}

// Default Commission Tiers (Target Beans/Revenue -> % Commission)
export const DEFAULT_COMMISSION_TIERS = [
    { target: 100000, percent: 10 },
    { target: 500000, percent: 15 },
    { target: 1000000, percent: 20 },
    { target: 3000000, percent: 25 },
    { target: 5000000, percent: 30 }
];

/**
 * 1. Get Agency Center Data
 * GET /api/agency/center
 */
export const getAgencyCenter = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        // Find agency where user is owner or affiliated
        let agency = await Agency.findOne({ ownerId: user._id, isDeleted: { $ne: true } });
        if (!agency && user.agencyId) {
            agency = await Agency.findById(user.agencyId);
        }

        if (!agency) {
            // Check if user has isAgency flag, create a default agency record if missing
            if (user.isAgency || user.role === 'agency' || ['owner', 'operator', 'superAdmin', 'admin'].includes(user.role)) {
                const code = `AGY-${user.userId || Math.floor(10000 + Math.random() * 90000)}`;
                agency = await Agency.create({
                    name: `${user.name || 'Official'}'s Agency`,
                    code,
                    ownerId: user._id,
                    logo: user.image || '',
                    commissionRate: 15,
                    commissionTiers: DEFAULT_COMMISSION_TIERS,
                    balance: 0,
                    status: 'active'
                });
            } else {
                return sendResponse(res, 404, false, "No active agency found for this account", undefined, undefined, "AGENCY_NOT_FOUND");
            }
        }

        // Get hosts under this agency
        const hosts = await User.find({
            agencyId: agency._id,
            isHost: true,
            isDeleted: false
        }).select('userId name userName meethiId image diamonds beans level status hostStatus createdAt').lean();

        // Get pending host applications
        const pendingApplications = await HostInvitation.find({
            agencyId: agency._id,
            status: 'PENDING_AGENCY_APPROVAL'
        }).populate('hostObjectId', 'userId name userName meethiId image').lean();

        // Target calculations
        const tiers = agency.commissionTiers && agency.commissionTiers.length > 0
            ? agency.commissionTiers
            : DEFAULT_COMMISSION_TIERS;

        // Calculate achieved beans of hosts this month (or total balance)
        const totalBeans = hosts.reduce((acc, h) => acc + (h.beans || 0), 0);
        let currentTier = tiers[0];
        for (const tier of tiers) {
            if (totalBeans >= tier.target) {
                currentTier = tier;
            }
        }

        return sendResponse(res, 200, true, "Agency center data retrieved", {
            agency: {
                id: agency._id,
                name: agency.name,
                code: agency.code,
                logo: agency.logo || user.image || '',
                ownerId: user.userId,
                ownerName: user.name,
                status: agency.status,
                commissionRate: currentTier.percent,
                balance: agency.balance || 0,
                totalHosts: hosts.length,
                totalBeans,
                commissionTiers: tiers,
                currentTier
            },
            hosts,
            pendingApplications
        });
    } catch (error: any) {
        console.error("Error in getAgencyCenter:", error);
        return sendResponse(res, 500, false, error.message || "Failed to get agency center");
    }
};

/**
 * 2. Agency Invites Host by User ID
 * POST /api/agency/invite-host
 */
export const inviteHostByAgency = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { hostUserId, hostCode } = req.body;
        if (!hostUserId) {
            return sendResponse(res, 400, false, "Host ID number is required");
        }

        // Find agency of current user
        let agency = await Agency.findOne({ ownerId: user._id, isDeleted: { $ne: true } });
        if (!agency && user.agencyId) {
            agency = await Agency.findById(user.agencyId);
        }
        if (!agency) {
            return sendResponse(res, 403, false, "Only agency owners can invite hosts");
        }

        if (agency.status === 'blocked') {
            return sendResponse(res, 403, false, "Your agency is currently blocked from inviting hosts");
        }

        // Find target host user by userId, meethiId or userName
        const queryId = parseInt(String(hostUserId).trim(), 10);
        const query = isNaN(queryId)
            ? { $or: [{ meethiId: String(hostUserId).trim() }, { userName: String(hostUserId).trim() }], isDeleted: false }
            : { $or: [{ userId: queryId }, { meethiId: String(hostUserId).trim() }], isDeleted: false };

        const targetUser = await User.findOne(query);
        if (!targetUser) {
            return sendResponse(res, 404, false, `User with ID '${hostUserId}' not found`);
        }

        // If agency provided a Host Code (Method 2), verify it matches this user's unique Host Code
        if (hostCode !== undefined && String(hostCode).trim() !== '') {
            const expectedCode = await ensureUserHostCode(targetUser._id as any);
            if (String(hostCode).trim().toLowerCase() !== expectedCode.toLowerCase()) {
                return sendResponse(res, 400, false, "Invalid Host Code for this User ID. Please check the user's Host Code on their Join Agency page.");
            }
        }

        // CRUCIAL REQUIREMENT: "jab tab user host nhi ban jata hai host banne k bad show ho already host"
        if (targetUser.isHost || targetUser.hostStatus === 'approved') {
            return sendResponse(res, 400, false, "Already Host", undefined, undefined, "ALREADY_HOST");
        }

        // Check if already invited to this agency
        const existingInvite = await HostInvitation.findOne({
            agencyId: agency._id,
            hostObjectId: targetUser._id,
            status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] }
        });

        if (existingInvite) {
            return sendResponse(res, 400, false, "Invitation already pending for this user");
        }

        const invitation = await HostInvitation.create({
            agencyId: agency._id,
            agencyCode: agency.code,
            agencyName: agency.name,
            agencyLogo: agency.logo || '',
            hostUserId: targetUser.userId,
            hostObjectId: targetUser._id,
            status: 'INVITED',
            invitedBy: user._id
        });

        // Send notification to target user
        await createNotification(
            String(targetUser._id),
            "Host Invitation from Agency",
            `Agency "${agency.name}" has invited you to join as an Official Host! Tap to submit your hosting details.`,
            'system',
            {
                invitationId: invitation._id,
                agencyId: agency._id,
                agencyName: agency.name,
                agencyCode: agency.code,
                action: 'HOST_APPLY_FORM'
            }
        );

        return sendResponse(res, 201, true, `Invitation sent to ${targetUser.name || targetUser.userId}`, { invitation });
    } catch (error: any) {
        console.error("Error in inviteHostByAgency:", error);
        return sendResponse(res, 500, false, error.message || "Failed to invite host");
    }
};

/**
 * 3. Get Host Invitations for Current User
 * GET /api/agency/invitations/my
 */
export const getMyHostInvitations = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const invitations = await HostInvitation.find({
            hostObjectId: user._id,
            status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] }
        }).sort({ createdAt: -1 }).lean();

        return sendResponse(res, 200, true, "Host invitations retrieved", { invitations });
    } catch (error: any) {
        console.error("Error in getMyHostInvitations:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch invitations");
    }
};

/**
 * 4. Host Submits Application Form (Name, ID, WhatsApp)
 * POST /api/agency/invitations/:id/apply
 */
export const submitHostApplication = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { id } = req.params;
        const { fullName, whatsappNumber } = req.body;

        if (!fullName || !whatsappNumber) {
            return sendResponse(res, 400, false, "Full name and WhatsApp number are required");
        }

        const invitation = await HostInvitation.findById(id);
        if (!invitation) {
            return sendResponse(res, 404, false, "Invitation not found");
        }

        if (String(invitation.hostObjectId) !== String(user._id)) {
            return sendResponse(res, 403, false, "Unauthorized to submit this application");
        }

        if (invitation.status === 'APPROVED') {
            return sendResponse(res, 400, false, "Already Host", undefined, undefined, "ALREADY_HOST");
        }

        invitation.fullName = fullName.trim();
        invitation.whatsappNumber = whatsappNumber.trim();
        invitation.status = 'PENDING_AGENCY_APPROVAL';
        invitation.appliedAt = new Date();
        await invitation.save();

        // Notify agency owner
        const agency = await Agency.findById(invitation.agencyId);
        if (agency && agency.ownerId) {
            await createNotification(
                String(agency.ownerId),
                "New Host Application Received",
                `${fullName} (ID: ${user.userId}) submitted hosting application for your agency. Tap to review and approve.`,
                'system',
                { invitationId: invitation._id, agencyId: agency._id }
            );
        }

        return sendResponse(res, 200, true, "Application submitted to agency for approval", { invitation });
    } catch (error: any) {
        console.error("Error in submitHostApplication:", error);
        return sendResponse(res, 500, false, error.message || "Failed to submit application");
    }
};

/**
 * 5. Agency Approves Host -> Official Host
 * POST /api/agency/invitations/:id/approve
 */
export const approveHostByAgency = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { id } = req.params;
        const invitation = await HostInvitation.findById(id);
        if (!invitation) {
            return sendResponse(res, 404, false, "Host application not found");
        }

        // Verify agency ownership
        const agency = await Agency.findById(invitation.agencyId);
        if (!agency) {
            return sendResponse(res, 404, false, "Agency not found");
        }

        const isAgencyOwner = String(agency.ownerId) === String(user._id);
        const isAdmin = ['owner', 'operator', 'superAdmin', 'admin'].includes(user.role);
        if (!isAgencyOwner && !isAdmin) {
            return sendResponse(res, 403, false, "Only the agency owner or admin can approve hosts");
        }

        // Make user Official Host!
        const hostUser = await User.findById(invitation.hostObjectId);
        if (!hostUser) {
            return sendResponse(res, 404, false, "Host user account not found");
        }

        hostUser.isHost = true;
        hostUser.hostStatus = 'approved';
        hostUser.isApprovedHost = true;
        hostUser.isHostApproved = true;
        hostUser.hostingApproved = true;
        hostUser.agencyId = agency._id as any;
        if (hostUser.role === UserRole.USER) {
            hostUser.role = UserRole.HOST;
        }
        await hostUser.save();

        invitation.status = 'APPROVED';
        invitation.approvedAt = new Date();
        await invitation.save();

        // Send celebration notification to new host
        await createNotification(
            String(hostUser._id),
            "🎉 Official Host Approved!",
            `Your hosting application for Agency "${agency.name}" has been approved! You are now an Official Host. Check Host Center for your stats.`,
            'system',
            { agencyId: agency._id, agencyName: agency.name, agencyCode: agency.code }
        );

        return sendResponse(res, 200, true, "Host approved successfully as Official Host", {
            hostUser: {
                userId: hostUser.userId,
                name: hostUser.name,
                isHost: true,
                hostStatus: 'approved',
                agencyId: agency._id
            }
        });
    } catch (error: any) {
        console.error("Error in approveHostByAgency:", error);
        return sendResponse(res, 500, false, error.message || "Failed to approve host");
    }
};

/**
 * 6. Agency Rejects Host
 * POST /api/agency/invitations/:id/reject
 */
export const rejectHostByAgency = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { id } = req.params;
        const { reason } = req.body;
        const invitation = await HostInvitation.findById(id);
        if (!invitation) {
            return sendResponse(res, 404, false, "Host application not found");
        }

        invitation.status = 'REJECTED';
        invitation.rejectedAt = new Date();
        invitation.rejectReason = reason || 'Application rejected by agency';
        await invitation.save();

        return sendResponse(res, 200, true, "Host application rejected", { invitation });
    } catch (error: any) {
        console.error("Error in rejectHostByAgency:", error);
        return sendResponse(res, 500, false, error.message || "Failed to reject host");
    }
};

/**
 * 7. Host Center: Shows Agency number, name, logo and host performance
 * GET /api/host/center
 */
export const getHostCenter = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        // Fetch agency details if host is linked to agency
        let agencyInfo: any = null;
        if (user.agencyId) {
            const agency = await Agency.findById(user.agencyId).select('name code logo status ownerId');
            if (agency) {
                agencyInfo = {
                    agencyId: agency._id,
                    agencyCode: agency.code,
                    agencyName: agency.name,
                    agencyLogo: agency.logo || ''
                };
            }
        }

        // If no agency is linked, check approved host invitation
        if (!agencyInfo) {
            const approvedInvite = await HostInvitation.findOne({
                hostObjectId: user._id,
                status: 'APPROVED'
            }).sort({ approvedAt: -1 });

            if (approvedInvite) {
                agencyInfo = {
                    agencyId: approvedInvite.agencyId,
                    agencyCode: approvedInvite.agencyCode,
                    agencyName: approvedInvite.agencyName,
                    agencyLogo: approvedInvite.agencyLogo || ''
                };
            }
        }

        return sendResponse(res, 200, true, "Host center data retrieved", {
            host: {
                userId: user.userId,
                name: user.name,
                userName: user.userName,
                image: user.image,
                isHost: Boolean(user.isHost || user.hostStatus === 'approved'),
                hostStatus: user.hostStatus || (user.isHost ? 'approved' : 'none'),
                beans: user.beans || 0,
                diamonds: user.diamonds || 0,
                agency: agencyInfo || {
                    agencyCode: 'N/A',
                    agencyName: 'Direct Creator',
                    agencyLogo: ''
                }
            }
        });
    } catch (error: any) {
        console.error("Error in getHostCenter:", error);
        return sendResponse(res, 500, false, error.message || "Failed to get host center");
    }
};

/**
 * 8. BD System: Apply / Register Agency with Documents
 * POST /api/agency/apply-bd
 */
export const applyAgencyWithDocuments = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { name, code, logo, documents, bdId, commissionRate } = req.body;
        if (!name) {
            return sendResponse(res, 400, false, "Agency name is required");
        }

        const agencyCode = (code || `AGY-${user.userId || Math.floor(10000 + Math.random() * 90000)}`).toUpperCase().trim();

        // Check if code exists
        const existing = await Agency.findOne({ code: agencyCode });
        if (existing) {
            return sendResponse(res, 400, false, "Agency code already exists. Please pick a different code.");
        }

        const agency = await Agency.create({
            name: name.trim(),
            code: agencyCode,
            ownerId: user._id,
            logo: logo || user.image || '',
            commissionRate: Number(commissionRate) || 15,
            commissionTiers: DEFAULT_COMMISSION_TIERS,
            documents: Array.isArray(documents) ? documents : [],
            bdId: bdId ? new mongoose.Types.ObjectId(bdId) : undefined,
            balance: 0,
            status: 'active'
        });

        // Grant user agency privilege
        await User.findByIdAndUpdate(user._id, {
            isAgency: true,
            isAgencyOwner: true,
            hasAgency: true,
            role: user.role === 'user' ? 'agency' : user.role
        });

        return sendResponse(res, 201, true, "Agency successfully registered! Agency Center is now unlocked.", { agency });
    } catch (error: any) {
        console.error("Error in applyAgencyWithDocuments:", error);
        return sendResponse(res, 500, false, error.message || "Failed to register agency");
    }
};

/**
 * 9. Admin Actions: Ban Agency, Delete Agency, Ban Hosting, Remove Host
 */
export const banAgencyAdmin = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        const agency = await Agency.findById(id);
        if (!agency) {
            return sendResponse(res, 404, false, "Agency not found");
        }

        agency.status = agency.status === 'blocked' ? 'active' : 'blocked';
        agency.bannedAt = agency.status === 'blocked' ? new Date() : undefined;
        agency.bannedReason = reason || (agency.status === 'blocked' ? 'Banned by admin' : '');
        await agency.save();

        return sendResponse(res, 200, true, `Agency ${agency.status === 'blocked' ? 'banned' : 'unbanned'} successfully`, { agency });
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

export const deleteAgencyAdmin = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const agency = await Agency.findById(id);
        if (!agency) {
            return sendResponse(res, 404, false, "Agency not found");
        }

        agency.isDeleted = true;
        agency.status = 'blocked';
        await agency.save();

        // Unlink hosts
        await User.updateMany({ agencyId: agency._id }, { $unset: { agencyId: 1 } });

        return sendResponse(res, 200, true, "Agency deleted successfully");
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

export const banHostAdmin = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params; // userId or mongoId
        const { reason } = req.body;

        const numId = parseInt(id, 10);
        const query = isNaN(numId) ? { _id: id } : { userId: numId };

        const host = await User.findOne(query);
        if (!host) {
            return sendResponse(res, 404, false, "Host not found");
        }

        host.isHost = false;
        host.hostStatus = 'banned';
        host.isApprovedHost = false;
        host.isHostApproved = false;
        host.hostingApproved = false;
        await host.save();

        // Update any invitation
        await HostInvitation.updateMany({ hostObjectId: host._id }, { status: 'BANNED', banReason: reason || 'Banned by Admin' });

        return sendResponse(res, 200, true, "Host banned from hosting successfully");
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

export const removeHostFromAgencyAdmin = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const numId = parseInt(id, 10);
        const query = isNaN(numId) ? { _id: id } : { userId: numId };

        const host = await User.findOne(query);
        if (!host) {
            return sendResponse(res, 404, false, "Host not found");
        }

        host.agencyId = undefined as any;
        await host.save();

        await HostInvitation.updateMany({ hostObjectId: host._id }, { status: 'REJECTED', rejectReason: 'Removed from agency' });

        return sendResponse(res, 200, true, "Host removed from agency successfully");
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

/**
 * 10. Join Agency Info: Returns current user's User ID, unique permanent Host Code,
 * current Agency affiliation (if any), and pending invitations / join requests.
 * GET /api/agency/join-info
 */
export const getJoinAgencyInfo = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const userDoc: any = await User.findById(authUser._id)
            .select('userId name userName image meethiId customDisplayId uniqueId yaroId hostCode isHost hostStatus agencyId')
            .lean();
        if (!userDoc) {
            return sendResponse(res, 404, false, "User not found");
        }

        const hostCode = await ensureUserHostCode(userDoc._id);

        let currentAgency: any = null;
        if (userDoc.agencyId) {
            const agency: any = await Agency.findOne({ _id: userDoc.agencyId, isDeleted: { $ne: true } })
                .populate('ownerId', 'userId name image')
                .lean();
            if (agency) {
                const ownerObj: any = agency.ownerId && typeof agency.ownerId === 'object' ? agency.ownerId : null;
                currentAgency = {
                    id: String(agency._id),
                    name: agency.name,
                    code: agency.code,
                    logo: agency.logo || ownerObj?.image || '',
                    ownerUserId: ownerObj?.userId || null,
                    ownerName: ownerObj?.name || '',
                    commissionRate: agency.commissionRate || 15,
                    status: agency.status || 'active',
                };
            }
        }

        const pendingInvitations = await HostInvitation.find({
            hostObjectId: userDoc._id,
            status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] },
        })
            .sort({ createdAt: -1 })
            .lean();

        return sendResponse(res, 200, true, "Join agency info retrieved", {
            userId: userDoc.userId,
            displayId: userDoc.customDisplayId || userDoc.uniqueId || userDoc.meethiId || String(userDoc.userId || ''),
            name: userDoc.name || '',
            hostCode,
            isHost: Boolean(userDoc.isHost || userDoc.hostStatus === 'approved'),
            hostStatus: userDoc.hostStatus || '',
            currentAgency,
            pendingInvitations: pendingInvitations.map((inv: any) => ({
                id: String(inv._id),
                agencyId: String(inv.agencyId),
                agencyName: inv.agencyName,
                agencyCode: inv.agencyCode,
                agencyLogo: inv.agencyLogo || '',
                status: inv.status,
                createdAt: inv.createdAt,
            })),
        });
    } catch (error: any) {
        console.error("Error in getJoinAgencyInfo:", error);
        return sendResponse(res, 500, false, error.message || "Failed to load Join Agency info");
    }
};

/**
 * 11. Search Agency by Agency's Owner User ID or Agency Code (Method 1)
 * GET /api/agency/search?query=...
 */
export const searchAgencyByUserId = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const rawQuery = String(req.query.query || req.query.agencyUserId || '').trim();
        if (!rawQuery) {
            return sendResponse(res, 400, false, "Please enter Agency's User ID");
        }

        let agency: any = null;
        let ownerDoc: any = null;

        // 1. Try matching by Agency Owner's User ID / Display ID / Meethi ID
        const numericId = Number(rawQuery);
        const ownerOrConditions: any[] = [
            { meethiId: rawQuery },
            { customDisplayId: rawQuery },
            { uniqueId: rawQuery },
            { yaroId: rawQuery },
        ];
        if (!Number.isNaN(numericId) && Number.isFinite(numericId) && numericId > 0) {
            ownerOrConditions.unshift({ userId: numericId });
        }
        if (mongoose.Types.ObjectId.isValid(rawQuery)) {
            ownerOrConditions.push({ _id: rawQuery });
        }

        ownerDoc = await User.findOne({ $or: ownerOrConditions, isDeleted: { $ne: true } })
            .select('_id userId name image role isAgency isAgencyOwner hasAgency agencyId appFeatures')
            .lean();

        if (ownerDoc) {
            agency = await Agency.findOne({ ownerId: ownerDoc._id, isDeleted: { $ne: true } }).lean();
            if (!agency && ownerDoc.agencyId) {
                agency = await Agency.findOne({ _id: ownerDoc.agencyId, isDeleted: { $ne: true } }).lean();
            }
            // Auto-provision Agency document if this owner has agency privilege enabled via Admin Panel
            const hasAgencyAccess = Boolean(
                ownerDoc.isAgency ||
                ownerDoc.isAgencyOwner ||
                ownerDoc.hasAgency ||
                ownerDoc.role === 'agency' ||
                ownerDoc.appFeatures?.agencyPortal ||
                ownerDoc.appFeatures?.agencyDashboard
            );
            if (!agency && hasAgencyAccess) {
                const code = `AGY-${ownerDoc.userId || Math.floor(10000 + Math.random() * 90000)}`;
                const created = await Agency.create({
                    name: `${ownerDoc.name || 'Official'}'s Agency`,
                    code,
                    ownerId: ownerDoc._id,
                    logo: ownerDoc.image || '',
                    commissionRate: 15,
                    commissionTiers: DEFAULT_COMMISSION_TIERS,
                    balance: 0,
                    status: 'active',
                });
                agency = created.toObject();
            }
        }

        // 2. Fallback: match by Agency code (case-insensitive) or Agency ObjectId
        if (!agency) {
            const escaped = rawQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const agencyOr: any[] = [{ code: { $regex: `^${escaped}$`, $options: 'i' } }];
            if (mongoose.Types.ObjectId.isValid(rawQuery)) {
                agencyOr.push({ _id: rawQuery });
            }
            agency = await Agency.findOne({ $or: agencyOr, isDeleted: { $ne: true } }).lean();
            if (agency && !ownerDoc && agency.ownerId) {
                ownerDoc = await User.findById(agency.ownerId).select('_id userId name image').lean();
            }
        }

        if (!agency) {
            return sendResponse(res, 404, false, `No agency found for User ID "${rawQuery}". Please verify the ID with your agency.`);
        }

        if (agency.status === 'blocked') {
            return sendResponse(res, 403, false, "This agency is currently unavailable.");
        }

        const totalHosts = await User.countDocuments({
            agencyId: agency._id,
            isHost: true,
            isDeleted: { $ne: true },
        });

        const existingInvite = await HostInvitation.findOne({
            agencyId: agency._id,
            hostObjectId: authUser._id,
            status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] },
        }).lean();

        return sendResponse(res, 200, true, "Agency found", {
            agency: {
                id: String(agency._id),
                name: agency.name,
                code: agency.code,
                logo: agency.logo || ownerDoc?.image || '',
                ownerUserId: ownerDoc?.userId || null,
                ownerName: ownerDoc?.name || 'Agency Owner',
                ownerAvatar: ownerDoc?.image || '',
                totalHosts,
                commissionRate: agency.commissionRate || 15,
                status: agency.status || 'active',
                existingRequestStatus: existingInvite?.status || null,
                existingInvitationId: existingInvite ? String(existingInvite._id) : null,
            },
        });
    } catch (error: any) {
        console.error("Error in searchAgencyByUserId:", error);
        return sendResponse(res, 500, false, error.message || "Failed to search agency");
    }
};

/**
 * 12. Method 1: User submits Join Request to a searched Agency
 * POST /api/agency/join-request
 */
export const requestJoinAgency = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { agencyId } = req.body;
        if (!agencyId || !mongoose.Types.ObjectId.isValid(String(agencyId))) {
            return sendResponse(res, 400, false, "Valid agencyId is required");
        }

        const userDoc: any = await User.findById(authUser._id);
        if (!userDoc) {
            return sendResponse(res, 404, false, "User not found");
        }

        if ((userDoc.isHost || userDoc.hostStatus === 'approved') && userDoc.agencyId) {
            return sendResponse(res, 400, false, "You have already joined an agency.", undefined, undefined, "ALREADY_IN_AGENCY");
        }

        const agency: any = await Agency.findOne({ _id: agencyId, isDeleted: { $ne: true } });
        if (!agency) {
            return sendResponse(res, 404, false, "Agency not found");
        }
        if (agency.status === 'blocked') {
            return sendResponse(res, 403, false, "This agency is currently blocked from accepting new hosts");
        }
        if (String(agency.ownerId) === String(userDoc._id)) {
            return sendResponse(res, 400, false, "You cannot apply to join your own agency");
        }

        const hostCode = await ensureUserHostCode(userDoc._id);

        // If the agency already sent an INVITED invitation to this user, auto-approve right away!
        const existingInvite = await HostInvitation.findOne({
            agencyId: agency._id,
            hostObjectId: userDoc._id,
            status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] },
        });

        if (existingInvite) {
            if (existingInvite.status === 'PENDING_AGENCY_APPROVAL') {
                return sendResponse(res, 400, false, "Your join request is already pending approval from this agency.");
            }
            // Existing agency invitation -> approve immediately
            userDoc.isHost = true;
            userDoc.hostStatus = 'approved';
            userDoc.isApprovedHost = true;
            userDoc.isHostApproved = true;
            userDoc.hostingApproved = true;
            userDoc.agencyId = agency._id as any;
            if (userDoc.role === UserRole.USER) {
                userDoc.role = UserRole.HOST;
            }
            await userDoc.save();

            existingInvite.status = 'APPROVED';
            existingInvite.approvedAt = new Date();
            existingInvite.fullName = existingInvite.fullName || userDoc.name || String(userDoc.userId);
            await existingInvite.save();

            return sendResponse(res, 200, true, `Joined "${agency.name}" successfully!`, {
                joinedImmediately: true,
                invitation: existingInvite,
            });
        }

        const invitation = await HostInvitation.create({
            agencyId: agency._id,
            agencyCode: agency.code,
            agencyName: agency.name,
            agencyLogo: agency.logo || '',
            hostUserId: userDoc.userId,
            hostObjectId: userDoc._id,
            fullName: userDoc.name || String(userDoc.userId),
            whatsappNumber: userDoc.phoneNumber || '',
            status: 'PENDING_AGENCY_APPROVAL',
            invitedBy: agency.ownerId,
            appliedAt: new Date(),
        });

        // Notify agency owner so they can approve in Agency Center -> Pending
        if (agency.ownerId) {
            await createNotification(
                String(agency.ownerId),
                "📩 New Agency Join Request",
                `${userDoc.name || 'A user'} (ID: ${userDoc.userId}, Host Code: ${hostCode}) requested to join "${agency.name}". Open Agency Center → Pending to approve.`,
                'system',
                {
                    invitationId: invitation._id,
                    agencyId: agency._id,
                    hostUserId: userDoc.userId,
                    hostCode,
                    action: 'AGENCY_CENTER',
                }
            ).catch(() => {});
        }

        return sendResponse(res, 201, true, `Join request sent to "${agency.name}"! Waiting for agency approval.`, {
            joinedImmediately: false,
            invitation: {
                id: String(invitation._id),
                agencyId: String(agency._id),
                agencyName: agency.name,
                agencyCode: agency.code,
                status: invitation.status,
            },
        });
    } catch (error: any) {
        console.error("Error in requestJoinAgency:", error);
        return sendResponse(res, 500, false, error.message || "Failed to send join request");
    }
};

/**
 * 13. Method 2: User Accepts an Agency Invitation directly from Join Agency screen
 * POST /api/agency/invitations/:id/accept
 */
export const acceptAgencyInvitation = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { id } = req.params;
        const invitation = await HostInvitation.findById(id);
        if (!invitation) {
            return sendResponse(res, 404, false, "Invitation not found");
        }
        if (String(invitation.hostObjectId) !== String(authUser._id)) {
            return sendResponse(res, 403, false, "Unauthorized to accept this invitation");
        }
        if (invitation.status !== 'INVITED') {
            return sendResponse(res, 400, false, `This invitation is already ${invitation.status}`);
        }

        const agency: any = await Agency.findOne({ _id: invitation.agencyId, isDeleted: { $ne: true } });
        if (!agency || agency.status === 'blocked') {
            return sendResponse(res, 404, false, "This agency is no longer available");
        }

        const hostUser: any = await User.findById(authUser._id);
        if (!hostUser) {
            return sendResponse(res, 404, false, "User account not found");
        }

        hostUser.isHost = true;
        hostUser.hostStatus = 'approved';
        hostUser.isApprovedHost = true;
        hostUser.isHostApproved = true;
        hostUser.hostingApproved = true;
        hostUser.agencyId = agency._id as any;
        if (hostUser.role === UserRole.USER) {
            hostUser.role = UserRole.HOST;
        }
        await hostUser.save();

        invitation.status = 'APPROVED';
        invitation.approvedAt = new Date();
        invitation.fullName = invitation.fullName || hostUser.name || String(hostUser.userId);
        await invitation.save();

        // Reject any other pending invitations for this user
        await HostInvitation.updateMany(
            {
                hostObjectId: hostUser._id,
                _id: { $ne: invitation._id },
                status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] },
            },
            { $set: { status: 'REJECTED', rejectReason: 'Joined another agency' } }
        );

        if (agency.ownerId) {
            await createNotification(
                String(agency.ownerId),
                "🎉 Host Accepted Invitation",
                `${hostUser.name || 'User'} (ID: ${hostUser.userId}) accepted your invitation and joined "${agency.name}"!`,
                'system',
                { agencyId: agency._id, hostUserId: hostUser.userId }
            ).catch(() => {});
        }

        return sendResponse(res, 200, true, `You have joined "${agency.name}"!`, {
            agency: {
                id: String(agency._id),
                name: agency.name,
                code: agency.code,
                logo: agency.logo || '',
            },
        });
    } catch (error: any) {
        console.error("Error in acceptAgencyInvitation:", error);
        return sendResponse(res, 500, false, error.message || "Failed to accept invitation");
    }
};

/**
 * 14. User Declines an Invitation or Cancels their Pending Join Request
 * POST /api/agency/invitations/:id/decline
 */
export const declineAgencyInvitation = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { id } = req.params;
        const invitation = await HostInvitation.findById(id);
        if (!invitation) {
            return sendResponse(res, 404, false, "Invitation not found");
        }
        if (String(invitation.hostObjectId) !== String(authUser._id)) {
            return sendResponse(res, 403, false, "Unauthorized");
        }
        if (!['INVITED', 'PENDING_AGENCY_APPROVAL'].includes(invitation.status)) {
            return sendResponse(res, 400, false, "This request can no longer be declined");
        }

        const wasInvited = invitation.status === 'INVITED';
        invitation.status = 'REJECTED';
        invitation.rejectedAt = new Date();
        invitation.rejectReason = wasInvited ? 'Declined by user' : 'Cancelled by user';
        await invitation.save();

        return sendResponse(res, 200, true, "Request cancelled", { invitation });
    } catch (error: any) {
        console.error("Error in declineAgencyInvitation:", error);
        return sendResponse(res, 500, false, error.message || "Failed to decline invitation");
    }
};
