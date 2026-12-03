import { Router, Response, NextFunction } from 'express';
import { verifyToken, AuthRequest } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import {
  getCoinSellerOverview,
  updateCoinSellerProfile,
  verifyTransferTarget,
  transferOfflineCoins,
  exchangeBeansToOfflineCoins,
  getCoinSellerDetails,
  getCoinSellerRank,
  getCoinSellerCustomers,
  quitCoinSellerRole,
} from '../controllers/coinSellerPortalController';

const router = Router();

const requireCoinSellerAccess = (req: AuthRequest, res: Response, next: NextFunction) => {
  const role = String(req.user?.role || '').toLowerCase();
  const allowed = ['coinseller', 'seller', 'admin', 'superadmin', 'super_admin', 'owner'];
  const hasFlag = Boolean(req.user?.isCoinSeller || req.user?.appFeatures?.coinSeller);
  if (!req.user || (!allowed.includes(role) && !hasFlag)) {
    return sendResponse(res, 403, false, 'Access denied: Coin Seller authorization required.');
  }
  next();
};

router.use(verifyToken);
router.use(requireCoinSellerAccess);

router.get('/overview', getCoinSellerOverview);
router.put('/profile', updateCoinSellerProfile);
router.get('/verify-target/:targetId', verifyTransferTarget);
router.post('/transfer', transferOfflineCoins);
router.post('/exchange', exchangeBeansToOfflineCoins);
router.get('/details', getCoinSellerDetails);
router.get('/rank', getCoinSellerRank);
router.get('/customers', getCoinSellerCustomers);
router.post('/quit', quitCoinSellerRole);

export default router;
