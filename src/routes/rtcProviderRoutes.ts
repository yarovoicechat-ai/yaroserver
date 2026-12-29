import { Router } from 'express';
import {
  getRtcAuditLogs,
  getRtcProviderSettings,
  runRtcHealthCheck,
  switchRtcProvider,
  updateRtcServiceScope,
} from '../controllers/rtcProvider.controller';
import {
  acknowledgeInfraAlert,
  getInfraAlerts,
  getInfraMonitoringSummary,
  getRtcUsageAnalytics,
  resolveInfraAlert,
} from '../controllers/rtcCapacityMonitor.controller';
import { requireRoles, verifyToken } from '../middlewares/authorize.middleware';

const router = Router();

// Strictly restrict RTC provider switching to Super Admin / Platform Owner
const rtcAdmins = requireRoles('owner', 'superAdmin', 'root');

router.use(verifyToken as any, rtcAdmins as any);

router.get('/providers', getRtcProviderSettings as any);
router.post('/providers/switch', switchRtcProvider as any);
router.post('/providers/scope', updateRtcServiceScope as any);
router.post('/providers/health-check', runRtcHealthCheck as any);
router.get('/providers/audit-logs', getRtcAuditLogs as any);

router.get('/monitoring/summary', getInfraMonitoringSummary as any);
router.get('/monitoring/alerts', getInfraAlerts as any);
router.post('/monitoring/alerts/:id/acknowledge', acknowledgeInfraAlert as any);
router.post('/monitoring/alerts/:id/resolve', resolveInfraAlert as any);
router.get('/monitoring/usage-analytics', getRtcUsageAnalytics as any);

export default router;
