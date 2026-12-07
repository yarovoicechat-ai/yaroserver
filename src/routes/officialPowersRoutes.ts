import express from 'express';
import { verifyToken } from '../middlewares/authorize.middleware';
import {
  getMyPowerManageProfile,
  updateMyPowerSettings,
  lookupUserForPowerManage,
  getPowerManageAssetCatalog,
  giftAssetViaPowerManage,
  getPowerManageVipPlans,
  grantVipViaPowerManage,
  revokeVipViaPowerManage,
} from '../controllers/powerManageController';

const router = express.Router();

router.use(verifyToken);

router.get('/my', getMyPowerManageProfile);
router.patch('/my/settings', updateMyPowerSettings);
router.get('/user-lookup', lookupUserForPowerManage);
router.get('/assets/catalog', getPowerManageAssetCatalog);
router.post('/assets/gift', giftAssetViaPowerManage);
router.get('/vip/plans', getPowerManageVipPlans);
router.post('/vip/grant', grantVipViaPowerManage);
router.post('/vip/revoke', revokeVipViaPowerManage);

export default router;
