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
  createAdminViaPowerManage,
} from '../controllers/powerManageController';
import {
  banUser,
  unbanUser,
  banDevice,
  unbanDevice,
  getBannedUsers,
  listDevices,
} from '../controllers/banController';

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
router.post('/bans/user', banUser);
router.post('/bans/user/unban', unbanUser);
router.post('/bans/device', banDevice);
router.post('/bans/device/unban', unbanDevice);
router.get('/bans/users', getBannedUsers);
router.get('/bans/devices', listDevices);
router.post('/admins/create', createAdminViaPowerManage);

export default router;
