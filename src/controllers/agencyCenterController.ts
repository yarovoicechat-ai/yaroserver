import { Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import { Agency, IAgency } from '../models/agency.model';
import { HostInvitation } from '../models/hostInvitation.model';
import SystemConfig from '../models/systemConfig.model';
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
        }).select('userId name userName meethiId image gender diamonds beans level status hostStatus createdAt').lean();

        // Get pending host applications
        const pendingApplications = await HostInvitation.find({
            agencyId: agency._id,
            status: 'PENDING_AGENCY_APPROVAL'
        }).populate('hostObjectId', 'userId name userName meethiId image gender').lean();

        // Recent sent host invitations (for Invite New Hosts history drawer)
        const sentInvitations = await HostInvitation.find({
            agencyId: agency._id
        }).populate('hostObjectId', 'userId name image').sort({ createdAt: -1 }).limit(30).lean();

        // Invited sub-agencies (agencies referred/managed by this agency owner)
        const invitedAgencies = await Agency.find({
            bdId: user._id,
            _id: { $ne: agency._id },
            isDeleted: { $ne: true }
        }).select('name code logo commissionRate balance status ownerId createdAt').lean();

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
                ownerImage: user.image || '',
                ownerGender: (user as any).gender || 'male',
                status: agency.status,
                commissionRate: currentTier.percent,
                balance: agency.balance || 0,
                totalHosts: hosts.length,
                totalBeans,
                commissionTiers: tiers,
                currentTier
            },
            hosts,
            pendingApplications,
            sentInvitations,
            invitedAgencies,
        });
    } catch (error: any) {
        console.error("Error in getAgencyCenter:", error);
        return sendResponse(res, 500, false, error.message || "Failed to get agency center");
    }
};

/**
 * 1b. Update Agency Name
 * PATCH /api/agency/name
 */
export const updateAgencyName = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const nextName = String(req.body?.name || '').trim();
        if (nextName.length < 2 || nextName.length > 50) {
            return sendResponse(res, 400, false, "Agency name must be between 2 and 50 characters");
        }

        let agency = await Agency.findOne({ ownerId: user._id, isDeleted: { $ne: true } });
        if (!agency && user.agencyId) {
            agency = await Agency.findOne({ _id: user.agencyId, ownerId: user._id, isDeleted: { $ne: true } });
        }
        if (!agency) {
            return sendResponse(res, 404, false, "No owned agency found for this account");
        }

        agency.name = nextName;
        await agency.save();

        await Promise.all([
            User.updateMany({ agencyId: agency._id }, { $set: { agencyName: nextName } }),
            HostInvitation.updateMany(
                { agencyId: agency._id, status: { $in: ['INVITED', 'PENDING_AGENCY_APPROVAL'] } },
                { $set: { agencyName: nextName } }
            ),
        ]);

        return sendResponse(res, 200, true, "Agency name updated successfully", {
            name: agency.name,
            agencyId: agency._id,
        });
    } catch (error: any) {
        console.error("Error in updateAgencyName:", error);
        return sendResponse(res, 500, false, error.message || "Failed to update agency name");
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

        // Make user Official Host (or process Change Agency / Become Agency approval)
        const hostUser: any = await User.findById(invitation.hostObjectId);
        if (!hostUser) {
            return sendResponse(res, 404, false, "Host user account not found");
        }

        if (invitation.requestType === 'become_agency') {
            hostUser.isAgency = true;
            hostUser.isAgencyOwner = true;
            hostUser.hasAgency = true;
            hostUser.appFeatures = {
                ...(hostUser.appFeatures || {}),
                agencyPortal: true,
                agencyDashboard: true,
            };
            const meta = (invitation as any).applicationMeta || {};
            const newCode = `AGY-${hostUser.userId || Math.floor(10000 + Math.random() * 90000)}`;
            let newAgency = await Agency.findOne({ ownerId: hostUser._id, isDeleted: { $ne: true } });
            if (!newAgency) {
                newAgency = await Agency.create({
                    name: meta.businessName || `${hostUser.name || 'Official'}'s Agency`,
                    code: newCode,
                    ownerId: hostUser._id,
                    logo: meta.agencyLogo || hostUser.image || '',
                    commissionRate: 15,
                    commissionTiers: DEFAULT_COMMISSION_TIERS,
                    balance: 0,
                    status: 'active',
                });
            }
            hostUser.agencyId = newAgency._id as any;
            await hostUser.save();
            invitation.status = 'APPROVED';
            invitation.approvedAt = new Date();
            await invitation.save();

            await createNotification(
                String(hostUser._id),
                "🎉 Agency Application Approved!",
                `Congratulations! Your Become Agency application "${newAgency.name}" has been approved. Agency Center is now unlocked on your Me page.`,
                'system',
                { agencyId: newAgency._id, agencyName: newAgency.name, agencyCode: newAgency.code }
            ).catch(() => {});

            return sendResponse(res, 200, true, "Become Agency application approved!", { agency: newAgency });
        }

        hostUser.isHost = true;
        hostUser.hostStatus = 'approved';
        hostUser.isApprovedHost = true;
        hostUser.isHostApproved = true;
        hostUser.hostingApproved = true;
        hostUser.agencyId = agency._id as any;
        hostUser.appFeatures = {
            ...(hostUser.appFeatures || {}),
            hostCenter: true,
        };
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
            .select('userId name userName image phoneNumber meethiId customDisplayId uniqueId yaroId hostCode isHost hostStatus agencyId')
            .lean();
        if (!userDoc) {
            return sendResponse(res, 404, false, "User not found");
        }

        const hostCode = await ensureUserHostCode(userDoc._id);
        const sysConfig: any = await SystemConfig.findOne({ key: 'global_config' }).lean();
        const isChangeAgencyEnabled = sysConfig?.isChangeAgencyEnabled ?? true;
        const isBecomeAgencyEnabled = sysConfig?.isBecomeAgencyEnabled ?? true;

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
                    ownerObjectId: ownerObj?._id ? String(ownerObj._id) : null,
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
            .populate({
                path: 'agencyId',
                select: 'name code logo ownerId',
                populate: { path: 'ownerId', select: 'userId name image' },
            })
            .sort({ createdAt: -1 })
            .lean();

        // Find latest pending join agency so UI can show Screenshot 2 confirmation card immediately
        const pendingJoinInv: any = pendingInvitations.find(
            (inv: any) => inv.status === 'PENDING_AGENCY_APPROVAL' && (!inv.requestType || inv.requestType === 'join')
        );
        let pendingAgency: any = null;
        if (pendingJoinInv) {
            const agObj: any = pendingJoinInv.agencyId && typeof pendingJoinInv.agencyId === 'object' ? pendingJoinInv.agencyId : null;
            const ownerObj: any = agObj?.ownerId && typeof agObj.ownerId === 'object' ? agObj.ownerId : null;
            pendingAgency = {
                invitationId: String(pendingJoinInv._id),
                id: String(agObj?._id || pendingJoinInv.agencyId),
                name: agObj?.name || pendingJoinInv.agencyName,
                code: agObj?.code || pendingJoinInv.agencyCode,
                logo: agObj?.logo || pendingJoinInv.agencyLogo || ownerObj?.image || '',
                ownerUserId: ownerObj?.userId || null,
                ownerObjectId: ownerObj?._id ? String(ownerObj._id) : null,
                ownerName: ownerObj?.name || '',
                fullName: pendingJoinInv.fullName || '',
                whatsappNumber: pendingJoinInv.whatsappNumber || '',
                hostCategories: pendingJoinInv.hostCategories || ['room'],
                status: 'PENDING_AGENCY_APPROVAL',
            };
        }

        return sendResponse(res, 200, true, "Join agency info retrieved", {
            userId: userDoc.userId,
            displayId: userDoc.customDisplayId || userDoc.uniqueId || userDoc.meethiId || String(userDoc.userId || ''),
            name: userDoc.name || '',
            phoneNumber: userDoc.phoneNumber || '',
            hostCode,
            isHost: Boolean(userDoc.isHost || userDoc.hostStatus === 'approved'),
            hostStatus: userDoc.hostStatus || '',
            isChangeAgencyEnabled,
            isBecomeAgencyEnabled,
            currentAgency,
            pendingAgency,
            pendingInvitations: pendingInvitations.map((inv: any) => ({
                id: String(inv._id),
                agencyId: String(inv.agencyId?._id || inv.agencyId),
                agencyName: inv.agencyName,
                agencyCode: inv.agencyCode,
                agencyLogo: inv.agencyLogo || '',
                status: inv.status,
                requestType: inv.requestType || 'join',
                fullName: inv.fullName || '',
                whatsappNumber: inv.whatsappNumber || '',
                hostCategories: inv.hostCategories || ['room'],
                verificationVideoUrl: inv.verificationVideoUrl || '',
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

        const {
            agencyId,
            fullName,
            whatsappNumber,
            hostCategories,
            verificationVideoUrl,
        } = req.body;
        if (!agencyId || !mongoose.Types.ObjectId.isValid(String(agencyId))) {
            return sendResponse(res, 400, false, "Valid agencyId is required");
        }
        const cleanName = String(fullName || '').trim();
        const cleanWhatsapp = String(whatsappNumber || '').trim();
        if (!cleanName) {
            return sendResponse(res, 400, false, "Please enter your Full Name");
        }
        if (!cleanWhatsapp || cleanWhatsapp.replace(/\D/g, '').length < 8) {
            return sendResponse(res, 400, false, "Please enter a valid WhatsApp Number");
        }
        const normalizedCategories = Array.isArray(hostCategories) && hostCategories.length > 0
            ? hostCategories.map((c: any) => String(c).trim()).filter(Boolean)
            : ['room'];
        const includesLive = normalizedCategories.some((c: string) => c.toLowerCase().includes('live'));
        const cleanVideoUrl = String(verificationVideoUrl || '').trim();
        if (includesLive && !cleanVideoUrl) {
            return sendResponse(res, 400, false, "Please record or upload a verification video when selecting Live Host category.");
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
            fullName: cleanName || userDoc.name || String(userDoc.userId),
            whatsappNumber: cleanWhatsapp || userDoc.phoneNumber || '',
            hostCategories: normalizedCategories,
            verificationVideoUrl: cleanVideoUrl,
            requestType: 'join',
            status: 'PENDING_AGENCY_APPROVAL',
            invitedBy: agency.ownerId,
            appliedAt: new Date(),
        });

        const categoryLabel = normalizedCategories
            .map((c: string) => (c === 'room' ? 'Group Voice Room' : c === 'live' ? 'Live Host' : c))
            .join(' + ');

        // Notify agency owner (Inbox -> System AND Agency Center -> Pending)
        if (agency.ownerId) {
            await createNotification(
                String(agency.ownerId),
                "📩 New Host Agency Request",
                `${cleanName} (ID: ${userDoc.userId}, WhatsApp: ${cleanWhatsapp}, Category: ${categoryLabel}) applied to join "${agency.name}". Open Agency Center → Pending to approve.`,
                'system',
                {
                    invitationId: invitation._id,
                    agencyId: agency._id,
                    hostUserId: userDoc.userId,
                    hostCode,
                    whatsappNumber: cleanWhatsapp,
                    hostCategories: normalizedCategories,
                    verificationVideoUrl: cleanVideoUrl,
                    action: 'AGENCY_CENTER',
                }
            ).catch(() => {});
        }

        // Notify applicant confirmation in System Inbox
        await createNotification(
            String(userDoc._id),
            "Yaro Team",
            `Your application to join agency ${agency.name} [ID: ${agency.code}] has been sent! Once approved by the agency, Host Center will appear on your Me page.`,
            'system',
            {
                invitationId: invitation._id,
                agencyId: agency._id,
                agencyName: agency.name,
                agencyCode: agency.code,
                action: 'JOIN_AGENCY',
            }
        ).catch(() => {});

        const ownerDoc: any = agency.ownerId
            ? await User.findById(agency.ownerId).select('userId name image').lean()
            : null;

        return sendResponse(res, 201, true, `Request sent to "${agency.name}"! Waiting for agency approval.`, {
            joinedImmediately: false,
            invitation: {
                id: String(invitation._id),
                agencyId: String(agency._id),
                agencyName: agency.name,
                agencyCode: agency.code,
                agencyLogo: agency.logo || ownerDoc?.image || '',
                ownerUserId: ownerDoc?.userId || null,
                ownerObjectId: ownerDoc?._id ? String(ownerDoc._id) : null,
                ownerName: ownerDoc?.name || '',
                fullName: invitation.fullName,
                whatsappNumber: invitation.whatsappNumber,
                hostCategories: normalizedCategories,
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

/**
 * 15. Change Agency Request (Screenshot 3)
 * Rules: Once every 30 days (approved or rejected); auto-approved if not reviewed in 3 days.
 * POST /api/agency/change-request
 */
export const requestChangeAgency = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const sysConfig: any = await SystemConfig.findOne({ key: 'global_config' }).lean();
        if (sysConfig && sysConfig.isChangeAgencyEnabled === false) {
            return sendResponse(res, 403, false, "Change Agency option is currently disabled by management.");
        }

        const rawNewAgencyId = String(req.body?.newAgencyUserId || req.body?.query || '').trim();
        if (!rawNewAgencyId) {
            return sendResponse(res, 400, false, "Please enter the New Agency's User ID");
        }

        const userDoc: any = await User.findById(authUser._id);
        if (!userDoc) {
            return sendResponse(res, 404, false, "User not found");
        }

        // 30-day cooldown check (approved or rejected)
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const recentChange = await HostInvitation.findOne({
            hostObjectId: userDoc._id,
            requestType: 'change_agency',
            createdAt: { $gte: thirtyDaysAgo },
        }).sort({ createdAt: -1 }).lean();

        if (recentChange) {
            return sendResponse(
                res,
                400,
                false,
                "You can only apply to change agency once every 30 days, whether approved or rejected."
            );
        }

        // Find target New Agency by owner User ID or code
        let targetAgency: any = null;
        const numId = Number(rawNewAgencyId);
        const ownerOr: any[] = [
            { meethiId: rawNewAgencyId },
            { customDisplayId: rawNewAgencyId },
            { uniqueId: rawNewAgencyId },
            { yaroId: rawNewAgencyId },
        ];
        if (!Number.isNaN(numId) && numId > 0) ownerOr.unshift({ userId: numId });
        const ownerDoc: any = await User.findOne({ $or: ownerOr, isDeleted: { $ne: true } })
            .select('_id userId name image isAgency isAgencyOwner hasAgency agencyId role appFeatures')
            .lean();

        if (ownerDoc) {
            targetAgency = await Agency.findOne({ ownerId: ownerDoc._id, isDeleted: { $ne: true } }).lean();
            if (!targetAgency && ownerDoc.agencyId) {
                targetAgency = await Agency.findOne({ _id: ownerDoc.agencyId, isDeleted: { $ne: true } }).lean();
            }
            if (
                !targetAgency &&
                (ownerDoc.isAgency || ownerDoc.isAgencyOwner || ownerDoc.role === 'agency' || ownerDoc.appFeatures?.agencyPortal)
            ) {
                const created = await Agency.create({
                    name: `${ownerDoc.name || 'Official'}'s Agency`,
                    code: `AGY-${ownerDoc.userId || Math.floor(10000 + Math.random() * 90000)}`,
                    ownerId: ownerDoc._id,
                    logo: ownerDoc.image || '',
                    commissionRate: 15,
                    commissionTiers: DEFAULT_COMMISSION_TIERS,
                    balance: 0,
                    status: 'active',
                });
                targetAgency = created.toObject();
            }
        }
        if (!targetAgency) {
            const escaped = rawNewAgencyId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            targetAgency = await Agency.findOne({ code: { $regex: `^${escaped}$`, $options: 'i' }, isDeleted: { $ne: true } }).lean();
        }

        if (!targetAgency || targetAgency.status === 'blocked') {
            return sendResponse(res, 404, false, `New Agency with ID "${rawNewAgencyId}" not found.`);
        }
        if (userDoc.agencyId && String(userDoc.agencyId) === String(targetAgency._id)) {
            return sendResponse(res, 400, false, "You are already in this agency.");
        }

        const autoApproveAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
        const changeReq = await HostInvitation.create({
            agencyId: targetAgency._id,
            agencyCode: targetAgency.code,
            agencyName: targetAgency.name,
            agencyLogo: targetAgency.logo || '',
            hostUserId: userDoc.userId,
            hostObjectId: userDoc._id,
            fullName: userDoc.name || String(userDoc.userId),
            whatsappNumber: userDoc.phoneNumber || '',
            requestType: 'change_agency',
            previousAgencyId: userDoc.agencyId || undefined,
            autoApproveAt,
            status: 'PENDING_AGENCY_APPROVAL',
            invitedBy: targetAgency.ownerId,
            appliedAt: new Date(),
        });

        // Notify both current agency owner and new agency owner
        if (targetAgency.ownerId) {
            await createNotification(
                String(targetAgency.ownerId),
                "🔄 Host Change Agency Request",
                `${userDoc.name || 'User'} (ID: ${userDoc.userId}) applied to transfer into "${targetAgency.name}". Auto-approves in 3 days if not reviewed.`,
                'system',
                { invitationId: changeReq._id, agencyId: targetAgency._id, action: 'AGENCY_CENTER' }
            ).catch(() => {});
        }
        if (userDoc.agencyId) {
            const oldAgency: any = await Agency.findById(userDoc.agencyId).select('ownerId name').lean();
            if (oldAgency?.ownerId) {
                await createNotification(
                    String(oldAgency.ownerId),
                    "🔄 Host Applied to Change Agency",
                    `${userDoc.name || 'Host'} (ID: ${userDoc.userId}) applied to change from "${oldAgency.name}" to "${targetAgency.name}".`,
                    'system',
                    { invitationId: changeReq._id, agencyId: oldAgency._id }
                ).catch(() => {});
            }
        }

        return sendResponse(res, 201, true, `Change agency request sent to "${targetAgency.name}". If not reviewed within 3 days, it will be automatically approved.`, {
            request: changeReq,
        });
    } catch (error: any) {
        console.error("Error in requestChangeAgency:", error);
        return sendResponse(res, 500, false, error.message || "Failed to apply for agency change");
    }
};

/**
 * 16. Become Agency Application (Screenshot 4 + Referral-Style Form with 2 Categories: Group Voice Room Agency & Live Agency)
 * Rules: 14-day cooldown after rejection; auto-approved if not reviewed in 3 days.
 * POST /api/agency/apply-become
 */
export const applyBecomeAgency = async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const sysConfig: any = await SystemConfig.findOne({ key: 'global_config' }).lean();
        if (sysConfig && sysConfig.isBecomeAgencyEnabled === false) {
            return sendResponse(res, 403, false, "Become Agency option is currently disabled by management.");
        }

        const userDoc: any = await User.findById(authUser._id);
        if (!userDoc) {
            return sendResponse(res, 404, false, "User not found");
        }

        // 14-day cooldown after rejection
        const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
        const recentRejected = await HostInvitation.findOne({
            hostObjectId: userDoc._id,
            requestType: 'become_agency',
            status: 'REJECTED',
            rejectedAt: { $gte: fourteenDaysAgo },
        }).lean();

        if (recentRejected) {
            return sendResponse(
                res,
                400,
                false,
                "Your previous agency application was rejected. You can apply again after 14 days."
            );
        }

        const {
            businessName,
            agencyLogo,
            agencyCategories,
            city,
            state,
            district,
            country,
            address,
            managerName,
            email,
            phone,
            age,
            gender,
            expectedHostCount,
            targetMonthlyHours,
            payoutUpiOrBank,
            documents,
            verificationVideoUrl,
        } = req.body;

        if (!String(businessName || '').trim()) {
            return sendResponse(res, 400, false, "Agency / Business Name is required");
        }
        if (!String(managerName || '').trim() || !String(phone || '').trim()) {
            return sendResponse(res, 400, false, "Manager Name and WhatsApp / Phone Number are required");
        }
        const cats = Array.isArray(agencyCategories) && agencyCategories.length > 0
            ? agencyCategories.map((c: any) => String(c).trim()).filter(Boolean)
            : ['group_voice_room'];

        // Link to current parent agency if user has one, else platform official agency fallback
        let parentAgency: any = userDoc.agencyId
            ? await Agency.findById(userDoc.agencyId).lean()
            : null;
        if (!parentAgency) {
            parentAgency = await Agency.findOne({ isDeleted: { $ne: true } }).sort({ createdAt: 1 }).lean();
        }

        const autoApproveAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
        const becomeReq = await HostInvitation.create({
            agencyId: parentAgency ? parentAgency._id : userDoc._id,
            agencyCode: parentAgency?.code || 'PLATFORM',
            agencyName: String(businessName).trim(),
            agencyLogo: String(agencyLogo || userDoc.image || ''),
            hostUserId: userDoc.userId,
            hostObjectId: userDoc._id,
            fullName: String(managerName).trim(),
            whatsappNumber: String(phone).trim(),
            agencyCategories: cats,
            verificationVideoUrl: String(verificationVideoUrl || ''),
            requestType: 'become_agency',
            previousAgencyId: userDoc.agencyId || undefined,
            autoApproveAt,
            applicationMeta: {
                businessName: String(businessName).trim(),
                agencyLogo: String(agencyLogo || ''),
                agencyCategories: cats,
                city: String(city || ''),
                state: String(state || ''),
                district: String(district || ''),
                country: String(country || 'India'),
                address: String(address || ''),
                managerName: String(managerName).trim(),
                email: String(email || ''),
                phone: String(phone).trim(),
                age: age ? Number(age) : undefined,
                gender: String(gender || ''),
                expectedHostCount: String(expectedHostCount || '10-25'),
                targetMonthlyHours: String(targetMonthlyHours || '1000+'),
                payoutUpiOrBank: String(payoutUpiOrBank || ''),
                documents: Array.isArray(documents) ? documents : [],
            },
            status: 'PENDING_AGENCY_APPROVAL',
            invitedBy: parentAgency?.ownerId || userDoc._id,
            appliedAt: new Date(),
        });

        // Notify parent agency owner (if applicable) & applicant
        if (parentAgency?.ownerId && String(parentAgency.ownerId) !== String(userDoc._id)) {
            await createNotification(
                String(parentAgency.ownerId),
                "🏢 New Become Agency Application",
                `${managerName} (ID: ${userDoc.userId}) applied to become an Agency ("${businessName}" — ${cats.join(', ')}). Auto-approves in 3 days if not reviewed.`,
                'system',
                { invitationId: becomeReq._id, agencyId: parentAgency._id, action: 'AGENCY_CENTER' }
            ).catch(() => {});
        }

        await createNotification(
            String(userDoc._id),
            "🏢 Agency Application Submitted",
            `Your application to become an Agency ("${businessName}") has been submitted! If not reviewed within 3 days, it will be automatically approved.`,
            'system',
            { invitationId: becomeReq._id }
        ).catch(() => {});

        return sendResponse(res, 201, true, "Agency application submitted successfully! It will be reviewed within 3 days.", {
            applicationId: String(becomeReq._id),
            application: becomeReq,
        });
    } catch (error: any) {
        console.error("Error in applyBecomeAgency:", error);
        return sendResponse(res, 500, false, error.message || "Failed to submit agency application");
    }
};
