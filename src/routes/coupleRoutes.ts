import { Router } from 'express';
import {
  getCouples,
  getMyCp,
  getUserRelationships,
  getRoomActiveBonds,
  proposeCp,
  getPendingProposals,
  respondProposal,
  cpCheckin,
  postLoveWallMessage,
  upgradeRing,
  dissolveCp,
  adminGetCouples,
  adminCreateCouple,
  adminUpdateCouple,
  adminDeleteCouple,
} from '../controllers/couple.controller';
import { verifyToken, requireRoles } from '../middlewares/authorize.middleware';

const router = Router();
const adminManagers = requireRoles('owner', 'superAdmin', 'admin', 'operator');

// Public / Mobile app
router.get('/', getCouples);
router.get('/room-bonds', getRoomActiveBonds);
router.get('/user/:userId', getUserRelationships);
router.get('/my', verifyToken, getMyCp);
router.get('/me', verifyToken, getMyCp);
router.get('/proposals', verifyToken, getPendingProposals);
router.post('/propose', verifyToken, proposeCp);
router.post('/confess', verifyToken, proposeCp); // alias for backwards compatibility
router.post('/proposals/:proposalId/respond', verifyToken, respondProposal);
router.post('/checkin', verifyToken, cpCheckin);
router.post('/wall', verifyToken, postLoveWallMessage);
router.post('/ring/upgrade', verifyToken, upgradeRing);
router.post('/dissolve', verifyToken, dissolveCp);

// Admin management
router.get('/admin/all', verifyToken, adminManagers, adminGetCouples);
router.post('/admin/create', verifyToken, adminManagers, adminCreateCouple);
router.put('/admin/:id', verifyToken, adminManagers, adminUpdateCouple);
router.delete('/admin/:id', verifyToken, adminManagers, adminDeleteCouple);

export default router;
