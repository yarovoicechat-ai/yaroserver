import express from 'express';
import mongoose from 'mongoose';
import { User } from '../models/user.model';
import { verifyToken, requireRoles } from '../middlewares/authorize.middleware';
import { HierarchyScopeService } from '../utils/hierarchyScope';
import {
    adminLogin,
    adminLogout,
    changePassword,
    getAdminProfile,
    updateAdminProfile,
    addCoinsToUser,
    addDiamondsToUser,
    getAdminRechargeHistory,
    verifyUserForRecharge,
    createAgencyAdmin,
    getAllAdmins,
    toggleBlockAdmin,
    createEmployee,
    listEmployees,
    toggleBlockEmployee,
    overrideEmployeeLinkage,
    createMockUser,
} from '../controllers/adminAuthController';
import {
    getDashboardStats,
    getRevenueChart,
    getEarningsChart,
    getCallTrends,
    getCoinDistribution,
} from '../controllers/dashboardController';
import {
    getAllReports,
    getReportById,
    resolveReport,
    dismissReport,
} from '../controllers/reportsController';
import {
  listAdmins,
  getAdmin,
  toggleAdminBlock,
  deleteAdmin,
  resetAdminPassword,
  getRecruitedMembers,
  updateCustomUserIdByOwner,
  deleteMessageByOwner,
  deleteConversationByOwner,
  toggleWatchTogetherAccess,
  getWatchTogetherUsers,
  cleanAllChatsByOwner,
  cleanSingleUserChatsByOwner,
  cleanAllRoomsByOwner,
  updateCustomRoomIdByOwner,
} from '../controllers/adminController';
import { listSuperAdmins, getSuperAdmin, toggleSuperAdminBlock, deleteSuperAdmin, resetSuperAdminPassword } from '../controllers/superAdminController';
import { getDeviceLimits, updateDeviceLimit, getUserDeviceDetails, getAdminReferrals, getReferrerReferees } from '../controllers/referralController';
import assetQuotaRoutes from './assetQuotaRoutes';

const router = express.Router();

// Asset Quota & Operator Allocation Routes
router.use('/asset-quota', assetQuotaRoutes);

// Device Limits & User Device Identifier Lookup Routes
router.get('/users/device-info/:identifier', verifyToken, getUserDeviceDetails);
router.get('/device-limits', verifyToken, requireRoles('owner', 'operator'), getDeviceLimits);
router.post('/device-limits', verifyToken, requireRoles('owner', 'operator'), updateDeviceLimit);
router.get('/referrals/admin-stats', verifyToken, getAdminReferrals);
router.get('/referrals/user/:referrerId', verifyToken, getReferrerReferees);


// ============ Admin Authentication Routes ============
router.post('/login', adminLogin);
router.post('/logout', verifyToken, adminLogout);
router.post('/change-password', verifyToken, changePassword);
router.get('/profile', verifyToken, getAdminProfile);
router.patch('/profile', verifyToken, updateAdminProfile);
router.get('/users/verify/:identifier', verifyToken, verifyUserForRecharge);
router.post('/users/add-coins', verifyToken, addCoinsToUser);
router.post('/users/add-diamonds', verifyToken, addDiamondsToUser);
router.get('/recharges/history', verifyToken, getAdminRechargeHistory);
router.post('/users/create-fake', verifyToken, createMockUser);
router.post('/users/create', verifyToken, createMockUser);

// Self-promote to owner (superAdmin only, one-time setup)
router.post('/promote-owner', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const user = await User.findById(req.user?.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        if (!['superAdmin', 'owner'].includes(String(user.role))) {
            return res.status(403).json({ success: false, message: 'Only superAdmin can self-promote to owner' });
        }
        user.role = 'owner' as any;
        await user.save();
        return res.json({ success: true, message: 'Role updated to owner. Please re-login.' });
    } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// Role Hierarchy: Create/List/Block employees
router.post('/employees/create', verifyToken, createEmployee);
router.get('/employees/list', verifyToken, listEmployees);
router.patch('/employees/block/:id', verifyToken, toggleBlockEmployee);
router.patch('/employees/override/:id', verifyToken, overrideEmployeeLinkage);
// Legacy routes (kept for backward compat)
router.post('/create-admin', verifyToken, createAgencyAdmin);
router.get('/list-admins', verifyToken, getAllAdmins);
router.patch('/block-admin/:id', verifyToken, toggleBlockAdmin);

// ============ Dashboard Analytics Routes ============
router.get('/dashboard/stats', verifyToken, getDashboardStats);
router.get('/dashboard/revenue-chart', verifyToken, getRevenueChart);
router.get('/dashboard/earnings-chart', verifyToken, getEarningsChart);
router.get('/dashboard/coin-distribution', verifyToken, getCoinDistribution);

// ============ Reports/Moderation Routes ============
router.get('/reports', verifyToken, getAllReports);
router.get('/reports/:id', verifyToken, getReportById);
router.post('/reports/:id/resolve', verifyToken, resolveReport);
router.post('/reports/:id/dismiss', verifyToken, dismissReport);

// ============ Host Management Routes ============
import {
    getHosts,
    getAppliedHosts,
    approveHost,
    blockHost
} from '../controllers/hostController';
import { getAdminHostUsers, getUsers, getAdminUserDetail } from '../controllers/userController';

// User Search & Management (Admin Panel)
router.get('/users', verifyToken, getUsers);
router.get('/users/:identifier', verifyToken, getAdminUserDetail);

router.get('/hosts/users', verifyToken, getAdminHostUsers);  // All users with role: host
router.get('/hosts/list', verifyToken, getHosts);
router.get('/hosts/applications', verifyToken, getAppliedHosts);
router.post('/hosts/approve/:id', verifyToken, approveHost);
router.patch('/hosts/block/:id', verifyToken, blockHost);

import { triggerWeeklyLevelRecalculation } from '../controllers/managementController';
router.post('/hosts/recalculate-levels', verifyToken, triggerWeeklyLevelRecalculation);

// ============ Call Management Routes ============

// ============ System Settings Routes ============
import { getSettings, updateSettings } from '../controllers/settingsController';
router.get('/settings', verifyToken, getSettings);
router.patch('/settings', verifyToken, updateSettings);

import { grantGlobalRoomManager, listGlobalRoomManagers, revokeGlobalRoomManager } from '../controllers/roomManagerController';
router.get('/room-managers', verifyToken, requireRoles('owner'), listGlobalRoomManagers);
router.post('/room-managers', verifyToken, requireRoles('owner'), grantGlobalRoomManager);
router.delete('/room-managers/:userId', verifyToken, requireRoles('owner'), revokeGlobalRoomManager);

// ============ Official ID Powers & In-App Moderation (Owner Only) ============
import {
  listOfficialPowerUsers,
  searchUserForPowers,
  setOfficialPowers,
  revokeAllOfficialPowers,
} from '../controllers/officialPowersController';
router.get('/official-powers', verifyToken, requireRoles('owner'), listOfficialPowerUsers);
router.get('/official-powers/search', verifyToken, requireRoles('owner'), searchUserForPowers);
router.post('/official-powers', verifyToken, requireRoles('owner'), setOfficialPowers);
router.delete('/official-powers/:userId', verifyToken, requireRoles('owner'), revokeAllOfficialPowers);

// ============ Withdrawal Management Routes ============
import { getPendingWithdrawals, processWithdrawal } from '../controllers/withdrawalController';
router.get('/withdrawals/pending', verifyToken, getPendingWithdrawals);
router.post('/withdrawals/process', verifyToken, processWithdrawal);

// ============ Enterprise Management Panel Routes ============
import {
    getAllRooms,
    createRoom,
    toggleLockRoom,
    deleteRoom,
    banRoom,
    unbanRoom,
    kickUserFromRoom,
    muteUserInRoom,
    getAllBanners,
    createBanner,
    deleteBanner,
    updateBannerPriority,
    toggleBannerActive,
    getAllAds,
    createAd,
    deleteAd,
    updateAd,
    getReferralStats,
    getPromoCodes,
    createPromoCode,
    deletePromoCode,
    getVipPlans,
    createVipPlan,
    deleteVipPlan,
    getVipSubscribers,
    getAllAgencies,
    createAgency,
    blockAgency,
    assignHostToAgency,
    getBlockedWords,
    addBlockedWord,
    deleteBlockedWord,
    getAuditLogs,
    getSystemLogs,
    getHelpTickets,
    replyHelpTicket,
    getDeletionRequests,
    processDeletionRequest
} from '../controllers/managementController';
import {
    getActiveRoomsAdmin,
    emergencyCloseRoom,
    togglePinRoomAdmin,
    toggleOfficialPinRoomAdmin,
    updatePinnedOrderAdmin
} from '../controllers/liveRoomAdminController';

import {
  banUser,
  unbanUser,
  banDevice,
  unbanDevice,
  getBanHistory,
  listDevices,
  getBanDashboard,
  getBannedUsers,
} from '../controllers/banController';

import {
  getAdminRoomPKDashboard,
  getAdminRoomPKSessions,
  getAdminRoomPKDetail,
  cancelAdminRoomPK,
  getAdminLivePKSessions,
} from '../controllers/adminRoomPkController';

import {
  getVideoAccessUsers,
  toggleVideoAccess,
} from '../controllers/videoAccessController';

import {
  getOwnerUsers,
  changeUserRole,
} from '../controllers/ownerPanelController';

// Rooms Management
router.get('/rooms', verifyToken, getAllRooms);
router.post('/rooms', verifyToken, createRoom);
router.delete('/rooms/:id', verifyToken, deleteRoom);
router.patch('/rooms/:id/lock', verifyToken, toggleLockRoom);
router.post('/rooms/:id/ban', verifyToken, banRoom);
router.patch('/rooms/:id/ban', verifyToken, banRoom);
router.post('/rooms/:id/unban', verifyToken, unbanRoom);
router.patch('/rooms/:id/unban', verifyToken, unbanRoom);
router.patch('/rooms/:id/pin', verifyToken, togglePinRoomAdmin);
router.post('/rooms/:id/pin', verifyToken, togglePinRoomAdmin);
router.patch('/rooms/:id/official-pin', verifyToken, toggleOfficialPinRoomAdmin);
router.post('/rooms/:id/official-pin', verifyToken, toggleOfficialPinRoomAdmin);
router.post('/rooms/:id/kick', verifyToken, kickUserFromRoom);
router.post('/rooms/:id/mute', verifyToken, muteUserInRoom);

// Banners Management
router.get('/banners', verifyToken, getAllBanners);
router.post('/banners', verifyToken, createBanner);
router.delete('/banners/:id', verifyToken, deleteBanner);
router.patch('/banners/:id', verifyToken, updateBannerPriority);
router.patch('/banners/:id/toggle', verifyToken, toggleBannerActive);

// ============ Complete ID Ban / Unban + Device Ban / Unban (Owner & Operator Only) ============
router.post('/bans/user', verifyToken, requireRoles('owner', 'operator'), banUser);
router.post('/bans/user/unban', verifyToken, requireRoles('owner', 'operator'), unbanUser);
router.post('/bans/device', verifyToken, requireRoles('owner', 'operator'), banDevice);
router.post('/bans/device/unban', verifyToken, requireRoles('owner', 'operator'), unbanDevice);
router.get('/bans/users', verifyToken, requireRoles('owner', 'operator'), getBannedUsers);
router.get('/bans/history', verifyToken, requireRoles('owner', 'operator'), getBanHistory);
router.get('/bans/devices', verifyToken, requireRoles('owner', 'operator'), listDevices);
router.get('/bans/dashboard', verifyToken, requireRoles('owner', 'operator'), getBanDashboard);

// ============ Dedicated Room PK Management ============
router.get('/room-pk/dashboard', verifyToken, getAdminRoomPKDashboard);
router.get('/room-pk/sessions', verifyToken, getAdminRoomPKSessions);
router.get('/room-pk/sessions/:id', verifyToken, getAdminRoomPKDetail);
router.post('/room-pk/sessions/:id/cancel', verifyToken, cancelAdminRoomPK);

// ============ Live Streaming PK Sessions ============
router.get('/live-pk/sessions', verifyToken, getAdminLivePKSessions);

// ============ Video Access Management ============
router.get('/video-access/users', verifyToken, getVideoAccessUsers);
router.post('/video-access/toggle', verifyToken, toggleVideoAccess);

// ============ Owner Console (Change Anyone's Role / Panel) ============
router.get('/owner/users', verifyToken, getOwnerUsers);
router.post('/owner/change-role', verifyToken, changeUserRole);

// Ads Management
router.get('/ads', verifyToken, getAllAds);
router.post('/ads', verifyToken, createAd);
router.delete('/ads/:id', verifyToken, deleteAd);
router.patch('/ads/:id', verifyToken, updateAd);

// Referrals & Promo Codes
router.get('/referrals/stats', verifyToken, getReferralStats);
router.get('/referrals/promo-codes', verifyToken, getPromoCodes);
router.post('/referrals/promo-code', verifyToken, createPromoCode);
router.delete('/referrals/promo-code/:id', verifyToken, deletePromoCode);

// VIP Management
router.get('/vip/plans', verifyToken, getVipPlans);
router.post('/vip/plans', verifyToken, createVipPlan);
router.delete('/vip/plans/:id', verifyToken, deleteVipPlan);
router.get('/vip/subscribers', verifyToken, getVipSubscribers);

// Agency Management
router.get('/agencies', verifyToken, getAllAgencies);
router.post('/agencies', verifyToken, createAgency);
router.patch('/agencies/:id', verifyToken, blockAgency);
router.post('/agencies/assign-host', verifyToken, assignHostToAgency);
// User Deletion Approval Management
router.get('/deletion-requests', verifyToken, getDeletionRequests);
router.post('/deletion-requests/:id/process', verifyToken, processDeletionRequest);

import { getLevels, createLevel, updateLevel, deleteLevel } from '../controllers/levelController';
router.get('/levels', verifyToken, getLevels);
router.post('/levels', verifyToken, createLevel);
router.patch('/levels/:id', verifyToken, updateLevel);
router.delete('/levels/:id', verifyToken, deleteLevel);

// Alias routes under /host-levels for admin Host Level Config page
router.get('/host-levels', verifyToken, getLevels);
router.post('/host-levels', verifyToken, createLevel);
router.patch('/host-levels/:id', verifyToken, updateLevel);
router.delete('/host-levels/:id', verifyToken, deleteLevel);

// ============ Unique ID Requests (Level Perk Approvals) ============
import {
  listUniqueIdRequests,
  approveUniqueIdRequest,
  rejectUniqueIdRequest,
  checkUniqueIdAvailability,
} from '../controllers/uniqueIdRequest.controller';
router.get('/unique-id-requests', verifyToken, listUniqueIdRequests);
router.get('/unique-id-requests/check/:requestedId', verifyToken, checkUniqueIdAvailability);
router.post('/unique-id-requests/:id/approve', verifyToken, approveUniqueIdRequest);
router.post('/unique-id-requests/:id/reject', verifyToken, rejectUniqueIdRequest);

// ============ Default Bio App Management ============
import { getAdminDefaultBios, createDefaultBio, updateDefaultBio, deleteDefaultBio } from '../controllers/defaultBioController';
router.get('/default-bios', verifyToken, getAdminDefaultBios);
router.post('/default-bios', verifyToken, createDefaultBio);
router.patch('/default-bios/:id', verifyToken, updateDefaultBio);
router.delete('/default-bios/:id', verifyToken, deleteDefaultBio);

// System Messages & Bulk Asset Broadcast Center
import { sendSystemNotification } from '../controllers/notificationController';
import {
  previewBroadcastAudience,
  sendBulkSystemMessage,
  sendBulkAssets,
  getBulkBroadcastHistory,
} from '../controllers/bulkBroadcastController';

const broadcastManagers = requireRoles('owner', 'superAdmin', 'admin', 'operator');
router.post('/system-messages', verifyToken, broadcastManagers, sendSystemNotification as any);
router.post('/broadcast/preview', verifyToken, broadcastManagers, previewBroadcastAudience as any);
router.post('/broadcast/send-message', verifyToken, broadcastManagers, sendBulkSystemMessage as any);
router.post('/broadcast/send-assets', verifyToken, broadcastManagers, sendBulkAssets as any);
router.get('/broadcast/history', verifyToken, broadcastManagers, getBulkBroadcastHistory as any);

// ============ Event/Offer Broadcast Route ============
import { broadcastEvent, getActivityEvents, createActivityEvent, updateActivityEvent, deleteActivityEvent, publishActivityEvent, closeActivityEvent } from '../controllers/managementController';
import {
    adminListEventVolunteerTasks,
    adminCreateEventVolunteerTask,
    adminUpdateEventVolunteerTask,
    adminDeleteEventVolunteerTask,
    adminSeedEventVolunteerDefaults,
} from '../controllers/eventVolunteerController';
import {
    adminGetRoomEvents,
    adminApproveRoomEvent,
    adminRejectRoomEvent,
    adminUpdateRoomEvent,
} from '../controllers/roomEventController';
router.get('/events', verifyToken, getActivityEvents);
router.post('/events', verifyToken, createActivityEvent);
router.patch('/events/:id', verifyToken, updateActivityEvent);
router.delete('/events/:id', verifyToken, deleteActivityEvent);
router.post('/events/:id/publish', verifyToken, publishActivityEvent);
router.patch('/events/:id/close', verifyToken, closeActivityEvent);
router.post('/events/broadcast', verifyToken, broadcastEvent);

// ============ Room Events Review (Accept / Reject + Yaro Official Notice) ============
router.get('/room-events', verifyToken, adminGetRoomEvents);
router.patch('/room-events/:id', verifyToken, adminUpdateRoomEvent);
router.post('/room-events/:id/approve', verifyToken, adminApproveRoomEvent);
router.post('/room-events/:id/reject', verifyToken, adminRejectRoomEvent);

// ============ Event Volunteer Tasks & Rewards Management ============
router.get('/event-volunteer/tasks', verifyToken, adminListEventVolunteerTasks);
router.post('/event-volunteer/tasks', verifyToken, adminCreateEventVolunteerTask);
router.patch('/event-volunteer/tasks/:id', verifyToken, adminUpdateEventVolunteerTask);
router.delete('/event-volunteer/tasks/:id', verifyToken, adminDeleteEventVolunteerTask);
router.post('/event-volunteer/seed-defaults', verifyToken, adminSeedEventVolunteerDefaults);

import {
  listOperators, getOperator, toggleOperatorBlock, deleteOperator, resetOperatorPassword,
  listBdLeaders, getBdLeader, toggleBdLeaderBlock, deleteBdLeader, resetBdLeaderPassword,
  listBds, getBd, toggleBdBlock, deleteBd, resetBdPassword,
} from '../controllers/operatorController';

// ============ Operator Module Routes ============
router.get('/operators', verifyToken, listOperators);
router.get('/operators/:id', verifyToken, getOperator);
router.patch('/operators/:id/toggle-block', verifyToken, toggleOperatorBlock);
router.delete('/operators/:id', verifyToken, deleteOperator);
router.post('/operators/:id/reset-password', verifyToken, resetOperatorPassword);

// ============ BD Leader Module Routes ============
router.get('/bd-leaders', verifyToken, listBdLeaders);
router.get('/bd-leaders/:id', verifyToken, getBdLeader);
router.patch('/bd-leaders/:id/toggle-block', verifyToken, toggleBdLeaderBlock);
router.delete('/bd-leaders/:id', verifyToken, deleteBdLeader);
router.post('/bd-leaders/:id/reset-password', verifyToken, resetBdLeaderPassword);

// ============ BD Module Routes ============
router.get('/bds', verifyToken, listBds);
router.get('/bds/:id', verifyToken, getBd);
router.patch('/bds/:id/toggle-block', verifyToken, toggleBdBlock);
router.delete('/bds/:id', verifyToken, deleteBd);
router.post('/bds/:id/reset-password', verifyToken, resetBdPassword);

// ============ Admin Module Routes ============
router.get('/admins', verifyToken, listAdmins);
router.get('/admins/:id', verifyToken, getAdmin);
router.patch('/admins/:id/toggle-block', verifyToken, toggleAdminBlock);
router.delete('/admins/:id', verifyToken, deleteAdmin);
router.post('/admins/:id/reset-password', verifyToken, resetAdminPassword);

// ============ Super Admin Module Routes ============
router.get('/super-admins', verifyToken, listSuperAdmins);
router.get('/super-admins/:id', verifyToken, getSuperAdmin);
router.patch('/super-admins/:id/toggle-block', verifyToken, toggleSuperAdminBlock);
router.delete('/super-admins/:id', verifyToken, deleteSuperAdmin);
// ============ Recruited Members Module Routes ============
router.get('/recruited-members', verifyToken, getRecruitedMembers);

// ============ Sellers (Coin Sellers) Module Routes ============
router.get('/sellers', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { search, page = 1, limit = 20 } = req.query;
        const filter: any = { $and: [
            HierarchyScopeService.buildUserScope({ id: String(req.user.id), role: req.user.role }),
            {
                $or: [
                    { role: 'coinSeller' },
                    { isCoinSeller: true },
                    { 'appFeatures.coinSeller': true },
                ],
                isDeleted: false,
            },
        ] };
        if (search) filter.$and.push({ $or: [
            { name: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
            { employeeCode: { $regex: search, $options: 'i' } },
        ] });
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const [sellers, total] = await Promise.all([
            User.find(filter).select('-password -refreshToken').sort({ createdAt: -1 }).skip((pageNum-1)*limitNum).limit(limitNum),
            User.countDocuments(filter)
        ]);
        return res.json({ success: true, message: 'Sellers listed', data: { sellers, pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total/limitNum) } } });
    } catch (e: any) { return res.status(500).json({ success: false, message: e.message }); }
});

// ============ Customer Support Module Routes ============
router.get('/customer-support', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { search, page = 1, limit = 20 } = req.query;
        const filter: any = { $and: [
            HierarchyScopeService.buildUserScope({ id: String(req.user.id), role: req.user.role }),
            { role: 'customerSupport', isDeleted: false },
        ] };
        if (search) filter.$and.push({ $or: [
            { name: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
            { employeeCode: { $regex: search, $options: 'i' } },
        ] });
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const [staff, total] = await Promise.all([
            User.find(filter).select('-password -refreshToken').sort({ createdAt: -1 }).skip((pageNum-1)*limitNum).limit(limitNum),
            User.countDocuments(filter)
        ]);
        return res.json({ success: true, message: 'Customer Support staff listed', data: { staff, pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total/limitNum) } } });
    } catch (e: any) { return res.status(500).json({ success: false, message: e.message }); }
});

// ============ Agencies Module Routes (EMS-based) ============
router.get('/agencies-list', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { search, page = 1, limit = 20 } = req.query;
        const filter: any = { $and: [
            HierarchyScopeService.buildUserScope({ id: String(req.user.id), role: req.user.role }),
            { role: 'agency', isDeleted: false },
        ] };
        if (search) filter.$and.push({ $or: [
            { name: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
            { employeeCode: { $regex: search, $options: 'i' } },
        ] });
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const [agencies, total] = await Promise.all([
            User.find(filter).select('-password -refreshToken').sort({ createdAt: -1 }).skip((pageNum-1)*limitNum).limit(limitNum),
            User.countDocuments(filter)
        ]);
        return res.json({ success: true, message: 'Agencies listed', data: { agencies, pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total/limitNum) } } });
    } catch (e: any) { return res.status(500).json({ success: false, message: e.message }); }
});

// ============ Universal User Soft Delete & Restore Endpoints ============
router.post('/users/:id/soft-delete', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { id } = req.params;
        const { reason = 'Soft deleted by Administrator' } = req.body;
        const actor = req.user;

        const userObj = await User.findById(id);
        if (!userObj) return res.status(404).json({ success: false, message: 'User not found' });

        const { anonymizeSoftDeletedUser } = await import('../utils/accountScope');
        anonymizeSoftDeletedUser(userObj);
        userObj.isDeleted = true;
        userObj.status = 'Deleted';
        userObj.deletedAt = new Date();
        userObj.deletedBy = actor?.id || actor?._id;
        userObj.deleteReason = reason;
        await userObj.save();

        return res.json({ success: true, message: `User ${userObj.name || userObj.employeeCode} has been soft-deleted`, data: userObj });
    } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/users/:id/restore', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { id } = req.params;

        const userObj = await User.findById(id);
        if (!userObj) return res.status(404).json({ success: false, message: 'User not found' });

        userObj.isDeleted = false;
        userObj.status = 'Active';
        userObj.deletedAt = undefined;
        userObj.deletedBy = undefined;
        userObj.deleteReason = '';
        await userObj.save();

        return res.json({ success: true, message: `User ${userObj.name || userObj.employeeCode} restored successfully`, data: userObj });
    } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// ============ 👑 Owner-Exclusive User ID & Custom ID Management ============
// STRICT REQUIREMENT: Only the Owner panel can edit or assign custom User IDs!
router.patch('/users/:id/custom-id', verifyToken, requireRoles('owner'), updateCustomUserIdByOwner);
router.post('/users/:id/custom-id', verifyToken, requireRoles('owner'), updateCustomUserIdByOwner);

// ============ 👑 Owner-Exclusive Chat & Message Deletion ============
// STRICT REQUIREMENT: From chat and message panel, only Owner can delete messages/chats!
router.delete('/chats/messages/:id', verifyToken, requireRoles('owner'), deleteMessageByOwner);
router.delete('/chats/conversations/:id', verifyToken, requireRoles('owner'), deleteConversationByOwner);

// ============ 👑 Authorized Admin Video / Watch Together Permissions ============
router.post('/watch-together/toggle', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), toggleWatchTogetherAccess);
router.get('/watch-together/users', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), getWatchTogetherUsers);

// ============ 👑 Owner-Exclusive Chat & Room Cleanup / Custom Room ID ============
router.post('/chats/clean-all', verifyToken, requireRoles('owner'), cleanAllChatsByOwner);
router.post('/chats/clean-user', verifyToken, requireRoles('owner'), cleanSingleUserChatsByOwner);
router.post('/rooms/clean-all', verifyToken, requireRoles('owner'), cleanAllRoomsByOwner);
router.post('/rooms/custom-id', verifyToken, requireRoles('owner'), updateCustomRoomIdByOwner);

// ============ Transfer Management Endpoints ============
router.post('/users/:id/transfer', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { TransferHistory } = await import('../models/transferHistory.model');
        const { id } = req.params;
        const { newParentId, newParentRole, targetRecipient, reason = 'Transfer approved by Admin' } = req.body;
        const actor = req.user;
        const actorRole = (actor?.role || '').toLowerCase();

        // STRICT PERMISSION: Only Owner and Operator have transfer power!
        if (!['owner', 'operator'].includes(actorRole)) {
            return res.status(403).json({ success: false, message: 'Access Denied: Only Platform Owner and Operator have transfer power.' });
        }

        const userObj = await User.findById(id);
        if (!userObj) return res.status(404).json({ success: false, message: 'Target user not found' });

        if (actorRole === 'operator') {
            const { HierarchyScopeService } = await import('../utils/hierarchyScope');
            const ownerInfo = await HierarchyScopeService.getOwnerReferralInfo();
            if (HierarchyScopeService.isOwnerReferral(userObj, 'user', ownerInfo)) {
                return res.status(403).json({ success: false, message: 'Access Denied: Owner referral accounts can only be transferred by Platform Owner.' });
            }
        }

        const oldParentId = userObj.parentId;
        const oldParentRole = userObj.parentRole || '';

        // Update user parentage
        if (newParentId) userObj.parentId = newParentId;
        if (newParentRole) userObj.parentRole = newParentRole;
        if (newParentRole === 'agency') userObj.agencyId = newParentId;
        if (newParentRole === 'operator') userObj.operatorId = newParentId;
        if (newParentRole === 'superAdmin') userObj.superAdminId = newParentId;
        if (targetRecipient) (userObj as any).invitedBy = targetRecipient;
        await userObj.save();

        // Record Transfer History
        const transferRecord = await TransferHistory.create({
            targetUserId: userObj._id,
            transferType: 'Role_Transfer',
            oldParentId,
            oldParentRole,
            newParentId: newParentId || undefined,
            newParentRole: newParentRole || targetRecipient || 'Transferred',
            transferredBy: actor?.id || actor?._id,
            transferDate: new Date(),
            reason: `${reason}${targetRecipient ? ` (Transferred to ${targetRecipient})` : ''}`,
            status: 'Approved'
        });

        return res.json({
            success: true,
            message: `User ${userObj.name || userObj.employeeCode || userObj.userId} transferred successfully.`,
            data: { user: userObj, transferRecord }
        });
    } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/sellers/:id/transfer', verifyToken, async (req: any, res: any) => {
    try {
        const { User } = await import('../models/user.model');
        const { TransferHistory } = await import('../models/transferHistory.model');
        const { id } = req.params;
        const { targetRecipient, note = '' } = req.body;
        const actor = req.user;
        const actorRole = (actor?.role || '').toLowerCase();

        // STRICT PERMISSION: Only Owner and Operator have transfer power!
        if (!['owner', 'operator'].includes(actorRole)) {
            return res.status(403).json({ success: false, message: 'Access Denied: Only Platform Owner and Operator have transfer power.' });
        }

        const isOid = (await import('mongoose')).default.Types.ObjectId.isValid(id);
        const seller = await User.findOne({
            $or: [
                ...(isOid ? [{ _id: id }] : []),
                { meethiId: id },
                { specialCode: id },
                { employeeCode: id }
            ]
        });
        if (!seller) return res.status(404).json({ success: false, message: 'Target seller not found' });

        const oldInvitedBy = (seller as any).invitedBy || '';
        (seller as any).invitedBy = targetRecipient;
        await seller.save();

        const transferRecord = await TransferHistory.create({
            targetUserId: seller._id,
            transferType: 'Role_Transfer',
            oldParentRole: oldInvitedBy,
            newParentRole: targetRecipient,
            transferredBy: actor?.id || actor?._id,
            transferDate: new Date(),
            reason: `Coin Seller transferred to ${targetRecipient}. Note: ${note || 'None'}`,
            status: 'Approved'
        });

        return res.json({
            success: true,
            message: `Seller ${seller.name} transferred to ${targetRecipient} successfully.`,
            data: { seller, transferRecord }
        });
    } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

router.get('/users/:id/transfer-history', verifyToken, async (req: any, res: any) => {
    try {
        const { TransferHistory } = await import('../models/transferHistory.model');
        const { id } = req.params;
        const history = await TransferHistory.find({ targetUserId: id })
            .populate('oldParentId', 'name email role employeeCode')
            .populate('newParentId', 'name email role employeeCode')
            .populate('transferredBy', 'name email role employeeCode')
            .sort({ createdAt: -1 });

        return res.json({ success: true, message: 'Transfer history retrieved', data: history });
    } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// Security & Logs Management Routes
router.get('/security/system-logs', verifyToken, getSystemLogs);
router.get('/security/audit-logs', verifyToken, getAuditLogs);
router.get('/logs', verifyToken, getSystemLogs);

// Reports Management Routes
router.get('/reports', verifyToken, getAllReports);
router.get('/reports/:id', verifyToken, getReportById);
router.post('/reports/:id/resolve', verifyToken, resolveReport);
router.post('/reports/:id/dismiss', verifyToken, dismissReport);
router.patch('/reports/:id/resolve', verifyToken, resolveReport);
router.patch('/reports/:id/dismiss', verifyToken, dismissReport);

// Help & Support Tickets Routes
router.get('/help', verifyToken, getHelpTickets);
router.get('/help-tickets', verifyToken, getHelpTickets);
router.post('/help/resolve', verifyToken, replyHelpTicket);
router.post('/help/:id/reply', verifyToken, replyHelpTicket);
router.patch('/help/:id/reply', verifyToken, replyHelpTicket);

// ============ Content Moderation & Blocked Words ============
router.get('/moderation/blocked-words', verifyToken, getBlockedWords);
router.post('/moderation/blocked-words', verifyToken, addBlockedWord);
router.delete('/moderation/blocked-words/:id', verifyToken, deleteBlockedWord);
router.get('/blocked-words', verifyToken, getBlockedWords);
router.post('/blocked-words', verifyToken, addBlockedWord);
router.delete('/blocked-words/:id', verifyToken, deleteBlockedWord);

// ============ Enterprise Platform Command Center Endpoints ============
import {
    getFinanceOverview,
    getReconciliationStatus,
    runReconciliation,
    adjustWalletBalance
} from '../controllers/financeCommandController';
import {
    getAllFeatureFlags,
    getFeatureFlagByKey,
    createFeatureFlag,
    updateFeatureFlag,
    deleteFeatureFlag,
    triggerKillSwitch
} from '../controllers/featureFlagController';
import {
    getCampaigns,
    getCampaignById,
    createCampaign,
    dispatchCampaign,
    cancelCampaign
} from '../controllers/campaignController';
import {
    getSegments,
    getSegmentById,
    createSegment,
    updateSegment,
    deleteSegment,
    previewSegmentCount,
    getSegmentUsersList
} from '../controllers/segmentController';

// Finance Command
router.get('/finance/overview', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), getFinanceOverview);
router.get('/finance/reconciliation-status', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), getReconciliationStatus);
router.post('/finance/run-reconciliation', verifyToken, requireRoles('owner', 'superAdmin'), runReconciliation);
router.post('/wallet/adjust', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), adjustWalletBalance);

// ============ Greedy King Financial Control (Owner & Super Admin Only) ============
import {
    getGreedyKingFinancialDashboard,
    getGreedyKingFinancialDaily,
    getGreedyKingFinancialMonthly,
    getGreedyKingFinancialTransactions,
    getGreedyKingFinancialAudit,
    createGreedyKingExpense,
    reconcileGreedyKingDaily,
} from '../modules/games/greedyKingFinancial/greedyKingFinancial.controller';

router.get('/greedy-king/financial/dashboard', verifyToken, requireRoles('owner', 'superAdmin'), getGreedyKingFinancialDashboard);
router.get('/greedy-king/financial/daily', verifyToken, requireRoles('owner', 'superAdmin'), getGreedyKingFinancialDaily);
router.get('/greedy-king/financial/monthly', verifyToken, requireRoles('owner', 'superAdmin'), getGreedyKingFinancialMonthly);
router.get('/greedy-king/financial/transactions', verifyToken, requireRoles('owner', 'superAdmin'), getGreedyKingFinancialTransactions);
router.get('/greedy-king/financial/audit', verifyToken, requireRoles('owner', 'superAdmin'), getGreedyKingFinancialAudit);
router.post('/greedy-king/financial/expenses', verifyToken, requireRoles('owner', 'superAdmin'), createGreedyKingExpense);
router.post('/greedy-king/financial/reconcile', verifyToken, requireRoles('owner', 'superAdmin'), reconcileGreedyKingDaily);

// Live Operations

router.get('/rooms/active', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator', 'customerSupport'), getActiveRoomsAdmin);
router.post('/rooms/:id/pin', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), togglePinRoomAdmin);
router.patch('/rooms/:id/official-pin', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), toggleOfficialPinRoomAdmin);
router.post('/rooms/:id/official-pin', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), toggleOfficialPinRoomAdmin);
router.post('/rooms/pinned-order', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), updatePinnedOrderAdmin);
router.post('/rooms/:id/close', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator', 'customerSupport'), emergencyCloseRoom);

// Feature Flags
router.get('/feature-flags', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getAllFeatureFlags);
router.get('/feature-flags/:keyOrId', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getFeatureFlagByKey);
router.post('/feature-flags', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), createFeatureFlag);
router.put('/feature-flags/:keyOrId', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), updateFeatureFlag);
router.patch('/feature-flags/:keyOrId', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), updateFeatureFlag);
router.delete('/feature-flags/:keyOrId', verifyToken, requireRoles('owner', 'superAdmin'), deleteFeatureFlag);
router.post('/feature-flags/:keyOrId/kill-switch', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), triggerKillSwitch);

// Campaigns
router.get('/campaigns', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getCampaigns);
router.get('/campaigns/:id', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getCampaignById);
router.post('/campaigns', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), createCampaign);
router.post('/campaigns/dispatch', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), dispatchCampaign);
router.patch('/campaigns/:id/cancel', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), cancelCampaign);

// Segments
router.get('/segments', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getSegments);
router.get('/segments/:id', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getSegmentById);
router.post('/segments', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), createSegment);
router.patch('/segments/:id', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), updateSegment);
router.delete('/segments/:id', verifyToken, requireRoles('owner', 'superAdmin'), deleteSegment);
router.post('/segments/preview-count', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), previewSegmentCount);
router.get('/segments/:id/users', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), getSegmentUsersList);


// ==========================================
// APP BD & AGENCY ACCESS MANAGEMENT
// ==========================================
router.get('/app-access/users', verifyToken, requireRoles('owner', 'superAdmin', 'admin', 'operator'), async (req: any, res: any) => {
  try {
    const { search, filter } = req.query;
    const query: any = { isDeleted: { $ne: true } };

    if (search && String(search).trim()) {
      const s = String(search).trim();
      const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const num = Number(s);
      const isNum = !isNaN(num) && s !== '';

      const orConditions: any[] = [
        { name: regex },
        { userName: regex },
        { role: regex },
        { email: regex },
        { phoneNumber: regex },
        { meethiId: regex },
        { uniqueId: regex },
        { customDisplayId: regex },
        { displayId: regex },
        { employeeCode: regex },
      ];

      if (isNum) {
        orConditions.push({ userId: num });
      }

      // Safe regex matching on numeric userId converted to string
      orConditions.push({
        $expr: {
          $regexMatch: {
            input: { $toString: { $ifNull: ["$userId", ""] } },
            regex: escaped,
            options: "i",
          },
        },
      });

      if (mongoose.Types.ObjectId.isValid(s)) {
        orConditions.push({ _id: new mongoose.Types.ObjectId(s) });
      }

      query.$or = orConditions;

      if (filter === 'agency') {
        query.isAgency = true;
      } else if (filter === 'bd') {
        query.$and = [...(query.$and || []), { $or: [{ isBd: true }, { isBD: true }] }];
      } else if (filter === 'host') {
        query.$and = [...(query.$and || []), { $or: [{ isHost: true }, { isApprovedHost: true }, { hostStatus: 'approved' }] }];
      } else if (filter === 'coinSeller') {
        query.$and = [...(query.$and || []), { $or: [{ isCoinSeller: true }, { role: 'coinSeller' }] }];
      } else if (filter === 'privateLive') {
        query.canPrivateLive = true;
      }
    } else {
      // Blank search (no search filter)
      if (filter === 'agency') {
        query.isAgency = true;
      } else if (filter === 'bd') {
        query.$or = [{ isBd: true }, { isBD: true }];
      } else if (filter === 'host') {
        query.$or = [{ isHost: true }, { isApprovedHost: true }, { hostStatus: 'approved' }];
      } else if (filter === 'coinSeller') {
        query.$or = [{ isCoinSeller: true }, { role: 'coinSeller' }];
      } else if (filter === 'privateLive') {
        query.canPrivateLive = true;
      }
      // If filter === 'all' or empty, list recent active users so admin can browse and assign!
    }

    const users = await User.find(query)
      .select('userId meethiId uniqueId customDisplayId displayId name userName image avatar role isAgency isBd isBD isHost isApprovedHost hostStatus isCoinSeller sellerCoins canPrivateLive appFeatures hasAppOption hasAppAccess createdAt')
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean();

    const normalizedUsers = users.map((u: any) => ({
      ...u,
      isAgency: Boolean(u.isAgency || u.appFeatures?.agencyPortal),
      isBd: Boolean(u.isBd || u.isBD || u.appFeatures?.bdCenter),
      isHost: Boolean(u.isHost || u.isApprovedHost || u.hostStatus === 'approved' || u.appFeatures?.hostCenter),
      isCoinSeller: Boolean(u.isCoinSeller || u.role === 'coinSeller' || u.appFeatures?.coinSeller),
      sellerCoins: Number(u.sellerCoins || 0),
      canPrivateLive: Boolean(u.canPrivateLive),
    }));

    return res.status(200).json({
      success: true,
      message: 'App access users fetched',
      data: normalizedUsers,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/app-access/toggle', verifyToken, requireRoles('owner', 'operator', 'superAdmin', 'admin'), async (req: any, res: any) => {
  try {
    const { userId, type, enabled } = req.body;
    const allowedTypes = ['agency', 'bd', 'host', 'coinSeller', 'privateLive', 'canPrivateLive'];
    if (!userId || !type || !allowedTypes.includes(type)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid payload: userId and type (agency|bd|host|coinSeller|privateLive) are required.',
      });
    }

    const isEnabled = Boolean(enabled);

    let userDoc: any = null;
    if (mongoose.Types.ObjectId.isValid(String(userId))) {
      userDoc = await User.findById(userId);
    }
    if (!userDoc && !isNaN(Number(userId))) {
      userDoc = await User.findOne({ userId: Number(userId) });
    }
    if (!userDoc) {
      userDoc = await User.findOne({
        $or: [
          { meethiId: String(userId) },
          { uniqueId: String(userId) },
          { customDisplayId: String(userId) },
          { userName: String(userId) },
        ],
      });
    }

    if (!userDoc) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    userDoc.appFeatures = { ...(userDoc.appFeatures || {}) };

    // Direct app center grant/revoke WITHOUT requiring application form or changing base user.role
    if (type === 'agency') {
      userDoc.isAgency = isEnabled;
      userDoc.isAgencyOwner = isEnabled;
      userDoc.hasAgency = isEnabled;
      userDoc.appFeatures.agencyPortal = isEnabled;
      userDoc.appFeatures.agencyDashboard = isEnabled;

      // Auto-provision an Agency document on enable so Agency Center works immediately without any form
      if (isEnabled) {
        const { Agency } = await import('../models/agency.model');
        const { DEFAULT_COMMISSION_TIERS } = await import('../controllers/agencyCenterController');
        let agency = await Agency.findOne({ ownerId: userDoc._id, isDeleted: { $ne: true } });
        if (!agency) {
          const code = `AGY-${userDoc.userId || Math.floor(10000 + Math.random() * 90000)}`;
          agency = await Agency.create({
            name: `${userDoc.name || 'Official'}'s Agency`,
            code,
            ownerId: userDoc._id,
            logo: userDoc.image || '',
            commissionRate: 2,
            commissionTiers: DEFAULT_COMMISSION_TIERS,
            balance: 0,
            status: 'active',
          });
        }
        if (!userDoc.agencyId) {
          userDoc.agencyId = agency._id;
        }
      }
    } else if (type === 'bd') {
      userDoc.isBd = isEnabled;
      userDoc.isBD = isEnabled;
      userDoc.appFeatures.bdCenter = isEnabled;
      userDoc.appFeatures.bdDashboard = isEnabled;
    } else if (type === 'host') {
      userDoc.isHost = isEnabled;
      userDoc.isApprovedHost = isEnabled;
      userDoc.isHostApproved = isEnabled;
      userDoc.hostingApproved = isEnabled;
      userDoc.hostStatus = isEnabled ? 'approved' : '';
      userDoc.canRoomHost = true;
      userDoc.canVoiceCall = isEnabled;
      userDoc.canVideoCall = isEnabled;
      if (isEnabled && (!Array.isArray(userDoc.hostTypes) || userDoc.hostTypes.length === 0)) {
        userDoc.hostTypes = ['room', 'live'];
      } else if (!isEnabled) {
        userDoc.hostTypes = [];
      }
      userDoc.appFeatures.hostCenter = isEnabled;
      userDoc.appFeatures.dataCenter = isEnabled;
    } else if (type === 'coinSeller') {
      userDoc.isCoinSeller = isEnabled;
      userDoc.appFeatures.coinSeller = isEnabled;
    } else if (type === 'privateLive' || type === 'canPrivateLive') {
      userDoc.canPrivateLive = isEnabled;
    }

    const hasAnyCenter = Boolean(
      userDoc.isAgency ||
      userDoc.isBd ||
      userDoc.isBD ||
      userDoc.isHost ||
      userDoc.isApprovedHost ||
      userDoc.isCoinSeller
    );
    userDoc.hasAppOption = hasAnyCenter;
    userDoc.hasAppAccess = hasAnyCenter;
    userDoc.markModified('appFeatures');
    await userDoc.save();

    const labelMap: Record<string, string> = {
      agency: 'Agency Center',
      bd: 'BD Center',
      host: 'Host Center',
      coinSeller: 'Coin Seller',
      privateLive: 'Private Live',
      canPrivateLive: 'Private Live',
    };

    return res.status(200).json({
      success: true,
      message: `${labelMap[type] || type} access ${isEnabled ? 'granted to' : 'revoked from'} ${userDoc.name || userDoc.userId} (role unchanged).`,
      data: {
        userId: userDoc.userId,
        _id: userDoc._id,
        name: userDoc.name,
        role: userDoc.role,
        isAgency: Boolean(userDoc.isAgency),
        isBd: Boolean(userDoc.isBd || userDoc.isBD),
        isHost: Boolean(userDoc.isHost || userDoc.isApprovedHost || userDoc.hostStatus === 'approved'),
        isCoinSeller: Boolean(userDoc.isCoinSeller),
        sellerCoins: Number(userDoc.sellerCoins || 0),
        canPrivateLive: Boolean(userDoc.canPrivateLive),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

import {
  getUnifiedRoleList,
  getMemberDownlineAndPerformance,
  toggleUnifiedMemberBlock,
  resetUnifiedMemberPassword,
  deleteUnifiedMember,
  getTransferTargets,
  changeUnifiedMemberRole,
  transferUnifiedMemberParent,
} from '../controllers/roleHierarchyListController';

// Unified Role Directory, Recursive Downline & Performance Analytics
router.get('/roles/transfer-targets', verifyToken, getTransferTargets);
router.get('/roles/:roleKey/list', verifyToken, getUnifiedRoleList);
router.get('/roles/member/:id/downline', verifyToken, getMemberDownlineAndPerformance);
router.post('/roles/member/:id/change-role', verifyToken, changeUnifiedMemberRole);
router.post('/roles/member/:id/transfer-parent', verifyToken, transferUnifiedMemberParent);
router.patch('/roles/member/:id/toggle-block', verifyToken, toggleUnifiedMemberBlock);
router.post('/roles/member/:id/reset-password', verifyToken, resetUnifiedMemberPassword);
router.delete('/roles/member/:id', verifyToken, deleteUnifiedMember);

// ==========================================
// 👑 OWNER-ONLY MODULES: TEST/FAKE IDS, ROOM IDS, DATA CLEANUP
// ==========================================
import { requireOwnerRole } from '../middlewares/authorize.middleware';
import {
  createTestOrFakeUser,
  getTestFakeUsers,
  updateTestFakeUser,
  toggleTestFakeUserStatus,
  deleteOrArchiveTestFakeUser,
} from '../controllers/ownerTestFakeUserController';

import {
  checkCustomRoomId,
  createCustomRoom,
  listRoomsWithIdMeta,
} from '../controllers/ownerRoomIdController';

import {
  getChatCleanupPreview,
  executeChatCleanup,
} from '../controllers/ownerChatCleanupController';

import {
  getRoomCleanupPreview,
  executeRoomCleanup,
  getCleanupHistory,
} from '../controllers/ownerRoomCleanupController';

// 1. Owner Test & Fake ID Management
router.post('/owner/test-fake-users', verifyToken, requireOwnerRole, createTestOrFakeUser);
router.get('/owner/test-fake-users', verifyToken, requireOwnerRole, getTestFakeUsers);
router.patch('/owner/test-fake-users/:id', verifyToken, requireOwnerRole, updateTestFakeUser);
router.patch('/owner/test-fake-users/:id/status', verifyToken, requireOwnerRole, toggleTestFakeUserStatus);
router.delete('/owner/test-fake-users/:id', verifyToken, requireOwnerRole, deleteOrArchiveTestFakeUser);

// 2. Owner Room ID Management & Custom Room ID
router.get('/owner/rooms/check-id', verifyToken, requireOwnerRole, checkCustomRoomId);
router.post('/owner/rooms/custom', verifyToken, requireOwnerRole, createCustomRoom);
router.get('/owner/rooms', verifyToken, requireOwnerRole, listRoomsWithIdMeta);

// 3. Owner Chat Cleanup
router.get('/owner/cleanup/chat/preview', verifyToken, requireOwnerRole, getChatCleanupPreview);
router.post('/owner/cleanup/chat/execute', verifyToken, requireOwnerRole, executeChatCleanup);

// 4. Owner Room Cleanup
router.get('/owner/cleanup/room/preview', verifyToken, requireOwnerRole, getRoomCleanupPreview);
router.post('/owner/cleanup/room/execute', verifyToken, requireOwnerRole, executeRoomCleanup);
router.get('/owner/cleanup/history', verifyToken, requireOwnerRole, getCleanupHistory);

export default router;


