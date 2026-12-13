import { Response } from 'express';
import { AuthRequest } from '../../../middlewares/authorize.middleware';
import { normalizeRbacRole } from '../../../configs/rbacMatrix';
import sendResponse from '../../../utils/reponse';
import { FinancialReportService } from './financialReport.service';
import { DailyFinancialMonitorService } from './dailyFinancialMonitor.service';
import { GameAuditService } from './gameAudit.service';
import { PayoutCalculatorService } from './payoutCalculator.service';
import { getIstDateKey } from './greedyKingConstants';

function ensureOwnerOrSuperAdmin(req: AuthRequest, res: Response): boolean {
  if (!req.user) {
    sendResponse(res, 401, false, 'Unauthorized - Authentication required');
    return false;
  }
  const canonicalRole = normalizeRbacRole(req.user.role);
  if (canonicalRole !== 'owner' && canonicalRole !== 'superAdmin') {
    sendResponse(
      res,
      403,
      false,
      `403 Forbidden - Role '${req.user.role}' is not authorized. Only Owner and Super Admin can access Greedy King Financial Control.`
    );
    return false;
  }
  return true;
}

/**
 * GET /api/admin/greedy-king/financial/dashboard
 */
export const getGreedyKingFinancialDashboard = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const istDateKey = req.query.istDateKey ? String(req.query.istDateKey) : undefined;
    const days = req.query.days ? Number(req.query.days) : 30;
    const data = await FinancialReportService.getDashboardReport({ istDateKey, days });
    return sendResponse(res, 200, true, 'Greedy King financial dashboard loaded', data);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to load financial dashboard');
  }
};

/**
 * GET /api/admin/greedy-king/financial/daily
 */
export const getGreedyKingFinancialDaily = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const from = req.query.from ? String(req.query.from) : undefined;
    const to = req.query.to ? String(req.query.to) : undefined;
    const page = req.query.page ? Number(req.query.page) : 1;
    const limit = req.query.limit ? Number(req.query.limit) : 30;

    await DailyFinancialMonitorService.rolloverIstDay();
    const data = await FinancialReportService.getDailyReports({ from, to, page, limit });
    return sendResponse(res, 200, true, 'Greedy King daily IST reports retrieved', data);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to load daily financial reports');
  }
};

/**
 * GET /api/admin/greedy-king/financial/monthly
 */
export const getGreedyKingFinancialMonthly = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 12;
    const data = await FinancialReportService.getMonthlyReports({ limit });
    return sendResponse(res, 200, true, 'Greedy King monthly financial reports retrieved', data);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to load monthly reports');
  }
};

/**
 * GET /api/admin/greedy-king/financial/transactions
 */
export const getGreedyKingFinancialTransactions = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const data = await FinancialReportService.getTransactions({
      istDateKey: req.query.istDateKey ? String(req.query.istDateKey) : undefined,
      type: req.query.type ? String(req.query.type) : undefined,
      currency: req.query.currency ? String(req.query.currency) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    return sendResponse(res, 200, true, 'Greedy King financial transactions retrieved', data);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to load financial transactions');
  }
};

/**
 * GET /api/admin/greedy-king/financial/audit
 */
export const getGreedyKingFinancialAudit = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const data = await GameAuditService.listAuditLogs({
      istDateKey: req.query.istDateKey ? String(req.query.istDateKey) : undefined,
      eventType: req.query.eventType ? String(req.query.eventType) : undefined,
      severity: req.query.severity ? String(req.query.severity) : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    return sendResponse(res, 200, true, 'Greedy King audit logs retrieved', data);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to load financial audit logs');
  }
};

/**
 * POST /api/admin/greedy-king/financial/expenses
 */
export const createGreedyKingExpense = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const {
      category,
      currency = 'INR_PAISE',
      amount,
      amountInrRupees,
      description,
      provider,
      incurredAt,
      expenseRef,
    } = req.body || {};

    const result = await FinancialReportService.recordExpense({
      category,
      currency,
      amount: Number(amount),
      amountInrRupees: amountInrRupees !== undefined ? Number(amountInrRupees) : undefined,
      description,
      provider,
      incurredAt,
      expenseRef,
      recordedBy: String(req.user?.id || req.user?._id || ''),
    });

    await DailyFinancialMonitorService.evaluateDailyMonitor(result.expense.istDateKey);
    return sendResponse(res, 201, true, 'Greedy King expense recorded successfully', result);
  } catch (err: any) {
    const msg = String(err?.message || '');
    const status = msg.includes('Duplicate') ? 409 : msg.includes('Invalid') || msg.includes('must be') ? 400 : 500;
    return sendResponse(res, status, false, msg || 'Failed to record financial expense');
  }
};

/**
 * POST /api/admin/greedy-king/financial/reconcile
 */
export const reconcileGreedyKingDaily = async (req: AuthRequest, res: Response) => {
  if (!ensureOwnerOrSuperAdmin(req, res)) return;
  try {
    const istDateKey = req.body?.istDateKey ? String(req.body.istDateKey) : getIstDateKey();
    const actorId = String(req.user?.id || req.user?._id || '');
    const [reconciliation, monitor] = await Promise.all([
      GameAuditService.verifyDailyReconciliation(istDateKey, actorId),
      DailyFinancialMonitorService.evaluateDailyMonitor(istDateKey),
    ]);
    return sendResponse(res, 200, true, 'Greedy King reconciliation completed', {
      reconciliation,
      monitor,
      theoreticalAnalysis: PayoutCalculatorService.analyzeTheoreticalProfitability(),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to reconcile Greedy King financials');
  }
};
