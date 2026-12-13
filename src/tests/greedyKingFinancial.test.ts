import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  assertIntegerAmount,
  computeNetProfitMetrics,
  getIstDateKey,
  getIstDayBoundsUtc,
  getIstMonthKey,
  normalizeSpotId,
} from '../modules/games/greedyKingFinancial/greedyKingConstants';
import { PayoutCalculatorService } from '../modules/games/greedyKingFinancial/payoutCalculator.service';
import {
  getGreedyKingFinancialDashboard,
  getGreedyKingFinancialDaily,
  getGreedyKingFinancialMonthly,
  getGreedyKingFinancialTransactions,
  getGreedyKingFinancialAudit,
  createGreedyKingExpense,
} from '../modules/games/greedyKingFinancial/greedyKingFinancial.controller';
import { FinancialReportService } from '../modules/games/greedyKingFinancial/financialReport.service';
import { GameAuditService } from '../modules/games/greedyKingFinancial/gameAudit.service';
import { DailyFinancialMonitorService } from '../modules/games/greedyKingFinancial/dailyFinancialMonitor.service';
import { BettingTrackerService } from '../modules/games/greedyKingFinancial/bettingTracker.service';
import { isRouteAllowed } from '../configs/rbacMatrix';
import { DailyFinancialSummary } from '../modules/games/greedyKingFinancial/DailyFinancialSummary.model';
import { GameFinancialTransaction } from '../modules/games/greedyKingFinancial/GameFinancialTransaction.model';
import { GameRoundFinancial } from '../modules/games/greedyKingFinancial/GameRoundFinancial.model';
import { GameExpense } from '../modules/games/greedyKingFinancial/GameExpense.model';
import { GameProfitAuditLog } from '../modules/games/greedyKingFinancial/GameProfitAuditLog.model';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('IST Timezone Accounting Window: exact 12:00 AM to 11:59:59.999 PM Asia/Kolkata rollover', () => {
  // 2026-12-11T18:29:59.999Z === 2026-12-11 23:59:59.999 IST
  const beforeMidnightIst = new Date('2026-12-11T18:29:59.999Z');
  // 2026-12-11T18:30:00.000Z === 2026-12-12 00:00:00.000 IST
  const atMidnightIst = new Date('2026-12-11T18:30:00.000Z');

  assert.equal(getIstDateKey(beforeMidnightIst), '2026-12-11');
  assert.equal(getIstDateKey(atMidnightIst), '2026-12-12');
  assert.equal(getIstMonthKey(atMidnightIst), '2026-12');

  const bounds = getIstDayBoundsUtc('2026-12-12');
  assert.equal(bounds.periodStartUtc.toISOString(), '2026-12-11T18:30:00.000Z');
  assert.equal(bounds.periodEndUtc.toISOString(), '2026-12-12T18:29:59.999Z');
  assert.equal(bounds.periodEndUtc.getTime() - bounds.periodStartUtc.getTime(), 86_399_999);
});

test('Net Profit Formula & Strict Integer / Currency Enforcement', () => {
  // Net Profit = Recognized Revenue - Winning Payouts - Refunds - Payment Fees - Operational Expenses
  const metrics = computeNetProfitMetrics({
    recognizedRevenue: 100000,
    winningPayouts: 45000,
    refunds: 5000,
    paymentFees: 3000,
    operationalExpenses: 7000,
  });

  assert.equal(metrics.netProfit, 40000);
  assert.equal(metrics.netProfitMarginPct, 40);
  assert.equal(metrics.varianceFromTargetPct, 0);

  // Below 40% target case & negative profit case
  const lossMetrics = computeNetProfitMetrics({
    recognizedRevenue: 50000,
    winningPayouts: 60000,
    refunds: 0,
    paymentFees: 1000,
    operationalExpenses: 2000,
  });
  assert.equal(lossMetrics.netProfit, -13000);
  assert.equal(lossMetrics.netProfitMarginPct, -26);
  assert.equal(lossMetrics.varianceFromTargetPct, -66);

  // Rejects non-integer / negative amounts
  assert.equal(assertIntegerAmount(500), 500);
  assert.throws(() => assertIntegerAmount(12.5, 'amount'));
  assert.throws(() => assertIntegerAmount(-100, 'amount'));
  assert.throws(() => assertIntegerAmount(0, 'amount', false));
});

test('PayoutCalculator: pre-round outcome projections, budget gate, fair static RNG & honest 40% math', async () => {
  // 1. Pre-round possible outcomes computation
  const evalOk = PayoutCalculatorService.computeAllPossibleOutcomes(
    { burger: 1000, hot_dog: 100, pizza: 200 },
    10_000
  );
  assert.equal(evalOk.possibleOutcomes.length, 8);
  assert.equal(evalOk.totalStakedCoins, 1300);
  assert.equal(evalOk.maxPossiblePayout, 5000); // burger 1000 * 5 = 5000 vs hot_dog 100 * 45 = 4500
  assert.equal(evalOk.budgetSufficient, true);
  assert.ok(evalOk.expectedPayout > 0);

  // Verify budget gate halts BEFORE betting starts/locks if max payout > prize budget
  const evalInsufficient = PayoutCalculatorService.computeAllPossibleOutcomes(
    { hot_dog: 500 },
    10_000 // hot_dog worst-case payout = 500 * 45 = 22,500 > 10,000 budget
  );
  assert.equal(evalInsufficient.budgetSufficient, false);
  assert.equal(evalInsufficient.maxPossiblePayout, 22500);
  assert.ok(evalInsufficient.haltReason?.includes('cannot safely cover'));

  // 2. Fair independently verifiable RNG draws validly over static weights without taking bets
  const seen = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const draw = PayoutCalculatorService.selectFairVerifiableWinner();
    assert.ok(draw.rngSeedHash.length === 64);
    assert.equal(draw.rngMethod, 'CRYPTO_RANDOM_INT_STATIC_WEIGHTS_V1');
    assert.ok(draw.multiplier >= 5 && draw.multiplier <= 45);
    seen.add(draw.spotId);
  }
  assert.ok(seen.size >= 3, 'RNG should draw across multiple outcomes fairly');

  // 3. Honest profitability reality check (never claims 40% is guaranteed)
  const theory = PayoutCalculatorService.analyzeTheoreticalProfitability();
  assert.equal(theory.mathematicallyGuarantees40Pct, false);
  assert.equal(theory.publishedTotalWeight, 112);
  assert.ok(theory.uniformWeightedRtpPct > 100, 'Live weights [20,20,20,20,15,10,5,2] yield >100% uniform RTP');
  assert.ok(theory.optimalEqualRtpMaxHouseMarginPct < 5, 'Ceiling house margin under current multipliers is <5%');
  assert.ok(theory.explanation.includes('NOT mathematically guaranteed'));

  // 4. Legacy alias normalization
  assert.equal(normalizeSpotId('fruit'), 'fruit_bowl');
  assert.equal(normalizeSpotId('hotdog'), 'hot_dog');
});

test('RBAC Security: Only Owner and Super Admin can access Greedy King Financial Control routes & endpoints', async () => {
  // Route matrix check
  assert.equal(isRouteAllowed('owner', '/finance/greedy-king'), true);
  assert.equal(isRouteAllowed('superAdmin', '/finance/greedy-king'), true);
  assert.equal(isRouteAllowed('admin', '/finance/greedy-king'), false);
  assert.equal(isRouteAllowed('operator', '/finance/greedy-king'), false);
  assert.equal(isRouteAllowed('user', '/finance/greedy-king'), false);

  // Controller endpoints authorization tests (with safe service stubs so no DB is needed)
  const origGetDashboard = FinancialReportService.getDashboardReport;
  const origGetDaily = FinancialReportService.getDailyReports;
  const origGetMonthly = FinancialReportService.getMonthlyReports;
  const origGetTx = FinancialReportService.getTransactions;
  const origAudit = GameAuditService.listAuditLogs;
  const origRollover = DailyFinancialMonitorService.rolloverIstDay;
  const origRecordExpense = FinancialReportService.recordExpense;
  const origEvalMonitor = DailyFinancialMonitorService.evaluateDailyMonitor;

  FinancialReportService.getDashboardReport = async () => ({ ok: true } as any);
  FinancialReportService.getDailyReports = async () => ({ reports: [], pagination: {} } as any);
  FinancialReportService.getMonthlyReports = async () => ({ months: [] } as any);
  FinancialReportService.getTransactions = async () => ({ transactions: [], pagination: {} } as any);
  GameAuditService.listAuditLogs = async () => ({ logs: [], pagination: {} } as any);
  DailyFinancialMonitorService.rolloverIstDay = async () => ({ currentIstDateKey: '2026-12-12', finalizedCount: 0 });
  FinancialReportService.recordExpense = async (p: any) =>
    ({ expense: { istDateKey: '2026-12-12', ...p }, summary: {} } as any);
  DailyFinancialMonitorService.evaluateDailyMonitor = async () => ({} as any);

  try {
    const unauthorizedRoles = ['admin', 'operator', 'agency', 'bd', 'coinSeller', 'host', 'user'];
    for (const role of unauthorizedRoles) {
      for (const handler of [
        getGreedyKingFinancialDashboard,
        getGreedyKingFinancialDaily,
        getGreedyKingFinancialMonthly,
        getGreedyKingFinancialTransactions,
        getGreedyKingFinancialAudit,
        createGreedyKingExpense,
      ]) {
        const res = createMockRes();
        await handler({ user: { role, id: 'u1' }, query: {}, body: {} } as any, res);
        assert.equal(res.statusCode, 403, `Role ${role} must receive 403 Forbidden`);
      }
    }

    for (const authorizedRole of ['owner', 'superAdmin', 'super-admin']) {
      const dashRes = createMockRes();
      await getGreedyKingFinancialDashboard({ user: { role: authorizedRole, id: 'u1' }, query: {} } as any, dashRes);
      assert.equal(dashRes.statusCode, 200);

      const dailyRes = createMockRes();
      await getGreedyKingFinancialDaily({ user: { role: authorizedRole, id: 'u1' }, query: {} } as any, dailyRes);
      assert.equal(dailyRes.statusCode, 200);

      const monthlyRes = createMockRes();
      await getGreedyKingFinancialMonthly({ user: { role: authorizedRole, id: 'u1' }, query: {} } as any, monthlyRes);
      assert.equal(monthlyRes.statusCode, 200);

      const txRes = createMockRes();
      await getGreedyKingFinancialTransactions({ user: { role: authorizedRole, id: 'u1' }, query: {} } as any, txRes);
      assert.equal(txRes.statusCode, 200);

      const auditRes = createMockRes();
      await getGreedyKingFinancialAudit({ user: { role: authorizedRole, id: 'u1' }, query: {} } as any, auditRes);
      assert.equal(auditRes.statusCode, 200);

      const expRes = createMockRes();
      await createGreedyKingExpense(
        {
          user: { role: authorizedRole, id: 'u1' },
          body: { category: 'SERVER_INFRA', currency: 'INR_PAISE', amount: 50000, description: 'AWS node' },
        } as any,
        expRes
      );
      assert.equal(expRes.statusCode, 201);
    }
  } finally {
    FinancialReportService.getDashboardReport = origGetDashboard;
    FinancialReportService.getDailyReports = origGetDaily;
    FinancialReportService.getMonthlyReports = origGetMonthly;
    FinancialReportService.getTransactions = origGetTx;
    GameAuditService.listAuditLogs = origAudit;
    DailyFinancialMonitorService.rolloverIstDay = origRollover;
    FinancialReportService.recordExpense = origRecordExpense;
    DailyFinancialMonitorService.evaluateDailyMonitor = origEvalMonitor;
  }
});

const mongoTestUri = process.env.GREEDY_KING_TEST_MONGO_URI || process.env.ECONOMY_TEST_URI;

test(
  'MongoDB Integration & Reconciliation: duplicate-proof betting, payout, refund, INR/Coins separation & midnight IST reset preservation',
  { skip: !mongoTestUri && 'Set GREEDY_KING_TEST_MONGO_URI or ECONOMY_TEST_URI to a local test MongoDB database' },
  async () => {
    const parsed = new URL(mongoTestUri!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      throw new Error('Integration test refuses non-local database URI');
    }

    await mongoose.connect(mongoTestUri!);
    const testSessionId = `gk_test_${Date.now()}`;
    const testUserId = new mongoose.Types.ObjectId().toString();
    const day1Date = new Date('2026-12-10T18:00:00.000Z'); // 23:30 IST on 2026-12-10
    const day2Date = new Date('2026-12-10T18:35:00.000Z'); // 00:05 IST on 2026-12-11 (after midnight IST reset!)

    try {
      await Promise.all([
        DailyFinancialSummary.init(),
        GameFinancialTransaction.init(),
        GameRoundFinancial.init(),
        GameExpense.init(),
        GameProfitAuditLog.init(),
      ]);

      // 1. Place duplicate-retried bet on Day 1 (must only count ONCE!)
      const betKey = `bet_${testSessionId}_1`;
      const bet1 = await BettingTrackerService.recordValidBet({
        userId: testUserId,
        sessionId: testSessionId,
        roundNumber: 1,
        betTarget: 'burger',
        amount: 1000,
        sourceTransactionId: `src_${betKey}`,
        idempotencyKey: betKey,
        occurredAt: day1Date,
      });
      const bet1Dup = await BettingTrackerService.recordValidBet({
        userId: testUserId,
        sessionId: testSessionId,
        roundNumber: 1,
        betTarget: 'burger',
        amount: 1000,
        sourceTransactionId: `src_${betKey}`,
        idempotencyKey: betKey,
        occurredAt: day1Date,
      });
      assert.equal(bet1?.duplicate, false);
      assert.equal(bet1Dup?.duplicate, true);

      // 2. Track Win + Refund + Operational Expense in INR (separated from Coins!)
      await BettingTrackerService.recordWinPayout({
        userId: testUserId,
        sessionId: testSessionId,
        roundNumber: 1,
        betTarget: 'burger',
        multiplier: 5,
        winAmount: 300,
        sourceTransactionId: `win_${testSessionId}_1`,
        idempotencyKey: `win_${testSessionId}_1`,
        occurredAt: day1Date,
      });
      await BettingTrackerService.recordBetRefund({
        userId: testUserId,
        sessionId: testSessionId,
        roundNumber: 1,
        amount: 100,
        reason: 'cancelled disconnect bet',
        sourceTransactionId: `rfd_${testSessionId}_1`,
        idempotencyKey: `rfd_${testSessionId}_1`,
        occurredAt: day1Date,
      });
      await FinancialReportService.recordExpense({
        category: 'SERVER_INFRA',
        currency: 'INR_PAISE',
        amount: 150000, // Rs 1500.00 INR
        description: 'Cloud VM cost test',
        expenseRef: `exp_${testSessionId}`,
        incurredAt: day1Date,
      });

      // 3. Reconcile Day 1 against raw transactions & verify strict separation + net profit = 1000 - 300 - 100 = 600 Coins
      const rec1 = await GameAuditService.verifyDailyReconciliation('2026-12-10');
      assert.equal(rec1.reconciled, true);
      assert.equal(rec1.expectedCoins.recognizedRevenue, 1000);
      assert.equal(rec1.expectedCoins.netProfit, 600);
      assert.equal(rec1.summarySnapshot?.serverInfraExpensesInrPaise, 150000);
      assert.equal(rec1.summarySnapshot?.serverInfraExpensesCoins, 0);

      // 4. Midnight IST Rollover on Day 2 MUST finalize 2026-12-10 AND preserve history permanently!
      const rollover = await DailyFinancialMonitorService.rolloverIstDay(day2Date);
      assert.equal(rollover.currentIstDateKey, '2026-12-11');

      const day1Preserved = await DailyFinancialSummary.findOne({
        gameId: 'greedy-king',
        istDateKey: '2026-12-10',
      }).lean();
      assert.ok(day1Preserved, 'Historical IST report must remain stored permanently');
      assert.equal(day1Preserved.reportStatus, 'FINALIZED');
      assert.equal(day1Preserved.totalValidBetsAmount, 1000);

      const day2Opened = await DailyFinancialSummary.findOne({
        gameId: 'greedy-king',
        istDateKey: '2026-12-11',
      }).lean();
      assert.ok(day2Opened, 'Fresh IST day summary must open cleanly at midnight IST');
      assert.equal(day2Opened.totalValidBetsAmount, 0);
    } finally {
      await Promise.all([
        GameFinancialTransaction.deleteMany({ sessionId: testSessionId }),
        GameRoundFinancial.deleteMany({ sessionId: testSessionId }),
        GameExpense.deleteMany({ expenseRef: `exp_${testSessionId}` }),
        GameProfitAuditLog.deleteMany({ details: { $regex: testSessionId } }),
        DailyFinancialSummary.deleteMany({ istDateKey: { $in: ['2026-12-10', '2026-12-11'] } }),
      ]);
      await mongoose.disconnect();
    }
  }
);
