import { Router } from 'express';
import { GameController } from './game.controller';
import { verifyToken, requireRoles } from '../../middlewares/authorize.middleware';

const router = Router();

// Game Catalog & Client Visibility Config
router.get('/config', GameController.getGameConfig);
router.get('/', verifyToken, GameController.getAllGames);

// Admin Management (RBAC-enforced: owner, superAdmin, admin only)
router.get('/admin/all', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), GameController.getAdminGames);
router.patch('/:gameId/status', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), GameController.updateGameStatus);
router.put('/:gameId/status', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), GameController.updateGameStatus);

// Game Sessions
router.post('/session', verifyToken, GameController.createOrJoinSession);
router.post('/session/ticket', verifyToken, GameController.createOrJoinSession);
router.get('/session/:id', verifyToken, GameController.getSession);
router.post('/session/:id/join', verifyToken, GameController.joinSession);
router.post('/session/:id/leave', verifyToken, GameController.leaveSession);
router.post('/session/:id/bet', verifyToken, GameController.placeBet);
router.post('/session/:id/payout', verifyToken, GameController.claimPayout);
router.post('/session/:id/result', verifyToken, requireRoles('owner', 'superAdmin', 'admin'), GameController.settleRound);

// Game Wallet
router.get('/wallet', verifyToken, GameController.getWallet);

export default router;
