import { Response } from 'express';
import { AuthRequest } from '../middlewares/authorize.middleware';
import sendResponse from '../utils/reponse';
import { RtcEnvironment } from '../models/rtcProviderConfig.model';
import { RtcInfraAlert } from '../models/rtcInfraAlert.model';
import { RtcCapacityMonitorService } from '../services/rtcCapacityMonitor.service';

function parseEnv(raw: any): RtcEnvironment {
  return String(raw || '').toLowerCase() === 'staging' ? 'staging' : 'production';
}

export const getInfraMonitoringSummary = async (req: AuthRequest, res: Response) => {
  try {
    const env = parseEnv(req.query.environment);
    const result = await RtcCapacityMonitorService.evaluateAndPersist(env);
    return sendResponse(res, 200, true, 'Infrastructure capacity summary fetched', result);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'Failed to load infrastructure summary');
  }
};

export const getInfraAlerts = async (req: AuthRequest, res: Response) => {
  try {
    const status = String(req.query.status || '').trim();
    const filter = status ? { status } : {};
    const alerts = await RtcInfraAlert.find(filter).sort({ lastUpdatedAt: -1 }).limit(100).lean();
    return sendResponse(res, 200, true, 'Infrastructure alerts fetched', alerts);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'Failed to load infrastructure alerts');
  }
};

export const acknowledgeInfraAlert = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = String(req.user?.id || req.user?._id || '');
    if (!adminId) return sendResponse(res, 401, false, 'Authentication required');
    const updated = await RtcCapacityMonitorService.acknowledgeAlert(req.params.id, adminId);
    if (!updated) return sendResponse(res, 404, false, 'Alert not found');
    return sendResponse(res, 200, true, 'Alert acknowledged', updated);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'Failed to acknowledge alert');
  }
};

export const resolveInfraAlert = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = String(req.user?.id || req.user?._id || '');
    if (!adminId) return sendResponse(res, 401, false, 'Authentication required');
    const updated = await RtcCapacityMonitorService.resolveAlert(req.params.id, adminId);
    if (!updated) return sendResponse(res, 404, false, 'Alert not found');
    return sendResponse(res, 200, true, 'Alert resolved', updated);
  } catch (err: any) {
    return sendResponse(res, 500, false, err?.message || 'Failed to resolve alert');
  }
};
