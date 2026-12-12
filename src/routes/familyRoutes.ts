import { Router } from 'express';
import {
  getFamilies,
  getMyFamily,
  getFamilyById,
  createFamily,
  requestJoinFamily,
  handleJoinRequest,
  inviteToFamily,
  respondFamilyInvitation,
  leaveFamily,
  manageMember,
  familyCheckin,
  updateFamilyNotice,
  updateFamilyDetails,
  getFamilyMessages,
  sendFamilyMessage,
  sendFamilyLuckyBag,
  claimFamilyLuckyBag,
  getSupportRoom,
  getFamilyRecommendations,
  claimFamilyChest,
  completeFamilyMicTask,
  adminGetFamilies,
  adminCreateFamily,
  adminApproveFamily,
  adminRejectFamily,
  adminUpdateFamily,
  adminDeleteFamily,
} from '../controllers/family.controller';
import { verifyToken, requireRoles } from '../middlewares/authorize.middleware';

const router = Router();
const adminManagers = requireRoles('owner', 'superAdmin', 'admin', 'operator');

// Public / Mobile app
router.get('/', getFamilies);
router.get('/my', verifyToken, getMyFamily);
router.get('/me', verifyToken, getMyFamily);
router.get('/support-room', getSupportRoom);
router.post('/create', verifyToken, createFamily);
router.post('/checkin', verifyToken, familyCheckin);
router.post('/tasks/chest', verifyToken, claimFamilyChest);
router.post('/tasks/mic', verifyToken, completeFamilyMicTask);
router.post('/leave', verifyToken, leaveFamily);
router.post('/invitations/:familyId/:invitationId/respond', verifyToken, respondFamilyInvitation);

// Admin management (registered before generic :id routes)
router.get('/admin/all', verifyToken, adminManagers, adminGetFamilies);
router.post('/admin/create', verifyToken, adminManagers, adminCreateFamily);
router.post('/admin/:id/approve', verifyToken, adminManagers, adminApproveFamily);
router.post('/admin/:id/reject', verifyToken, adminManagers, adminRejectFamily);
router.put('/admin/:id', verifyToken, adminManagers, adminUpdateFamily);
router.delete('/admin/:id', verifyToken, adminManagers, adminDeleteFamily);

// Parameterized family routes
router.get('/:id/recommendations', verifyToken, getFamilyRecommendations);
router.get('/:id', getFamilyById);
router.put('/:id', verifyToken, updateFamilyDetails);
router.post('/:id/request', verifyToken, requestJoinFamily);
router.post('/:id/join', verifyToken, requestJoinFamily); // alias
router.post('/:id/requests/:requestId/action', verifyToken, handleJoinRequest);
router.post('/:id/invite', verifyToken, inviteToFamily);
router.put('/:id/notice', verifyToken, updateFamilyNotice);
router.post('/:id/member/:memberId/action', verifyToken, manageMember);
router.get('/:id/messages', verifyToken, getFamilyMessages);
router.post('/:id/messages', verifyToken, sendFamilyMessage);
router.post('/:id/lucky-bag', verifyToken, sendFamilyLuckyBag);
router.post('/:id/lucky-bag/:messageId/claim', verifyToken, claimFamilyLuckyBag);

export default router;
