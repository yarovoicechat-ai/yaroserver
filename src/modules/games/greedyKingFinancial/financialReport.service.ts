import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { DailyFinancialSummary } from './DailyFinancialSummary.model';
import { GameFinancialTransaction } from './GameFinancialTransaction.model';
import { GameExpense, GameExpenseCategory } from './GameExpense.model';
import { GameRoundFinancial } from './GameRoundFinancial.model';
import { RechargeHistory } from '../../../models/RechargeHistory';
import {
  AccountingCurrency,
  GREEDY_KING_GAME_ID,
  TARGET_NET_PROFIT_MARGIN_PCT,
  assertIntegerAmount,
  getIstDateKey,
  getIstMonthKey,
  withOptionalMongoTransaction,
} from './greedyKingConstants';
import { BettingTrackerService } from './bettingTracker.service';
import { PayoutCalculatorService } from './payoutCalculator.service';
import { DailyFinancialMonitorService } from './dailyFinancialMonitor.service';
import { GameAuditService } from './gameAudit.service';

export class FinancialReportService {
  /**
   * Full Dashboard payload for Greedy King Financial Control (Owner & Super Admin only).
   * Keeps Coins/Beans virtual game ledger strictly separated from INR (paise) real-money ledger.
   */
  public static async getDashboardReport(params: {
    istDateKey?: string;
    days?: number;
    gameId?: string;
  } = {}) {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const istDateKey = params.istDateKey || getIstDateKey();
    const days = Math.min(90, Math.max(7, Number(params.days || 30)));

    await DailyFinancialMonitorService.rolloverIstDay(new Date(), gameId);
    const monitor = await DailyFinancialMonitorService.evaluateDailyMonitor(istDateKey, gameId);
    const theoreticalAnalysis = PayoutCalculatorService.analyzeTheoreticalProfitability();

    const [todaySummary, recentDailyDocs, monthlyRows, recentRounds, recentExpenses, inrRechargeAgg] =
      await Promise.all([
        DailyFinancialSummary.findOne({ gameId, istDateKey }).lean(),
        DailyFinancialSummary.find({ gameId }).sort({ istDateKey: -1 }).limit(days).lean(),
        this.getMonthlyReports({ gameId, limit: 12 }),
        GameRoundFinancial.find({ gameId }).sort({ createdAt: -1 }).limit(10).lean(),
        GameExpense.find({ gameId }).sort({ incurredAt: -1 }).limit(10).lean(),
        mongoose.connection.readyState === 1
          ? RechargeHistory.aggregate([
              { $match: { status: 'COMPLETED', currency: { $in: ['INR', null] } } },
              {
                $group: {
                  _id: null,
                  totalRechargeInr: { $sum: '$amount' },
                  totalCoinsSold: { $sum: '$coins' },
                },
              },
            ])
          : Promise.resolve([]),
      ]);

    const dailyChartSeries = [...recentDailyDocs].reverse().map((d) => ({
      date: d.istDateKey,
      bettingCoins: d.totalValidBetsAmount,
      payoutCoins: d.totalWinningPayouts,
      refundsCoins: d.totalRefunds,
      expensesCoins: d.paymentFeesCoins + d.serverInfraExpensesCoins + d.otherOperationalExpensesCoins,
      netProfitCoins: d.actualNetProfitCoins,
      profitMarginPct: d.actualNetProfitMarginPct,
      targetMarginPct: d.targetProfitMarginPct || TARGET_NET_PROFIT_MARGIN_PCT,
      expensesInrRupees: Number(
        (
          (d.paymentFeesInrPaise + d.serverInfraExpensesInrPaise + d.otherOperationalExpensesInrPaise) /
          100
        ).toFixed(2)
      ),
      netProfitInrRupees: Number(((d.actualNetProfitInrPaise || 0) / 100).toFixed(2)),
    }));

    const totalBetting = todaySummary?.totalValidBetsAmount || 0;
    const totalPayout = todaySummary?.totalWinningPayouts || 0;
    const totalRefunds = todaySummary?.totalRefunds || 0;
    const totalExpensesCoins =
      (todaySummary?.paymentFeesCoins || 0) +
      (todaySummary?.serverInfraExpensesCoins || 0) +
      (todaySummary?.otherOperationalExpensesCoins || 0);
    const totalExpensesInrPaise =
      (todaySummary?.paymentFeesInrPaise || 0) +
      (todaySummary?.serverInfraExpensesInrPaise || 0) +
      (todaySummary?.otherOperationalExpensesInrPaise || 0);

    const grossRevenueCoins = todaySummary?.recognizedRevenueCoins || totalBetting;
    const actualNetProfitCoins = todaySummary?.actualNetProfitCoins || 0;
    const actualNetProfitMarginPct = todaySummary?.actualNetProfitMarginPct || 0;
    const targetProgressPct = Number(
      Math.max(0, Math.min(100, (actualNetProfitMarginPct / TARGET_NET_PROFIT_MARGIN_PCT) * 100)).toFixed(2)
    );

    const inrSummary = inrRechargeAgg[0] || { totalRechargeInr: 0, totalCoinsSold: 0 };

    return {
      gameId,
      timezone: 'Asia/Kolkata',
      istDateKey,
      currencyPolicy: {
        virtualGameUnit: 'COINS',
        creatorEarningsUnit: 'BEANS',
        fiatUnit: 'INR_PAISE',
        strictlySeparated: true,
        note: 'Virtual Coins/Beans wagers and payouts are never mixed into real-money INR revenue totals.',
      },
      today: {
        istDateKey,
        reportStatus: todaySummary?.reportStatus || 'OPEN',
        totalDailyBettingCoins: totalBetting,
        totalWinningPayoutCoins: totalPayout,
        totalLosingBetsCoins: todaySummary?.totalLosingBetsAmount || 0,
        totalRefundsCoins: totalRefunds,
        cancelledBetsCount: todaySummary?.cancelledBetsCount || 0,
        totalValidBetsCount: todaySummary?.totalValidBetsCount || 0,
        totalExpensesCoins,
        grossRevenueCoins,
        actualNetProfitCoins,
        actualNetProfitMarginPct,
        targetMarginPct: TARGET_NET_PROFIT_MARGIN_PCT,
        targetProgressPct,
        varianceFromTargetPct: todaySummary?.marginVarianceFromTargetPct ?? -TARGET_NET_PROFIT_MARGIN_PCT,
        prizeBudgetCoins: todaySummary?.prizeBudgetCoins ?? 10_000_000,
        haltedRoundsCount: todaySummary?.haltedRoundsCount || 0,
        roundsCount: todaySummary?.roundsCount || 0,
      },
      beansLedger: {
        totalBeansWagered: todaySummary?.totalBeansWagered || 0,
        totalBeansPayout: todaySummary?.totalBeansPayout || 0,
        totalBeansRefunds: todaySummary?.totalBeansRefunds || 0,
      },
      inrLedger: {
        recognizedRevenueInrPaise: todaySummary?.recognizedRevenueInrPaise || 0,
        paymentFeesInrPaise: todaySummary?.paymentFeesInrPaise || 0,
        serverInfraExpensesInrPaise: todaySummary?.serverInfraExpensesInrPaise || 0,
        otherOperationalExpensesInrPaise: todaySummary?.otherOperationalExpensesInrPaise || 0,
        totalExpensesInrPaise,
        totalExpensesInrRupees: Number((totalExpensesInrPaise / 100).toFixed(2)),
        actualNetProfitInrPaise: todaySummary?.actualNetProfitInrPaise || 0,
        actualNetProfitInrRupees: Number((((todaySummary?.actualNetProfitInrPaise || 0) as number) / 100).toFixed(2)),
        actualNetProfitMarginInrPct: todaySummary?.actualNetProfitMarginInrPct || 0,
        platformTotalRechargeInrReference: Number(inrSummary.totalRechargeInr || 0),
        platformTotalCoinsSoldReference: Number(inrSummary.totalCoinsSold || 0),
      },
      monitor,
      theoreticalAnalysis,
      charts: {
        dailySeries: dailyChartSeries,
        monthlyTrend: monthlyRows.months,
      },
      recentRounds,
      recentExpenses,
    };
  }

  /**
   * Daily IST reports history (preserved permanently across midnight IST resets).
   */
  public static async getDailyReports(params: {
    gameId?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  } = {}) {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const page = Math.max(1, Number(params.page || 1));
    const limit = Math.min(180, Math.max(1, Number(params.limit || 30)));
    const filter: any = { gameId };

    if (params.from || params.to) {
      filter.istDateKey = {};
      if (params.from) filter.istDateKey.$gte = params.from;
      if (params.to) filter.istDateKey.$lte = params.to;
    }

    const [reports, total] = await Promise.all([
      DailyFinancialSummary.find(filter)
        .sort({ istDateKey: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      DailyFinancialSummary.countDocuments(filter),
    ]);

    return {
      reports,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * Monthly reports aggregated cleanly from preserved DailyFinancialSummary records by istMonthKey (YYYY-MM).
   */
  public static async getMonthlyReports(params: { gameId?: string; limit?: number } = {}) {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const limit = Math.min(36, Math.max(1, Number(params.limit || 12)));

    if (mongoose.connection.readyState !== 1) {
      return { months: [] };
    }

    const rows = await DailyFinancialSummary.aggregate([
      { $match: { gameId } },
      {
        $group: {
          _id: '$istMonthKey',
          daysCount: { $sum: 1 },
          roundsCount: { $sum: '$roundsCount' },
          totalBettingCoins: { $sum: '$totalValidBetsAmount' },
          totalWinningPayoutCoins: { $sum: '$totalWinningPayouts' },
          totalLosingBetsCoins: { $sum: '$totalLosingBetsAmount' },
          totalRefundsCoins: { $sum: '$totalRefunds' },
          totalExpensesCoins: {
            $sum: {
              $add: ['$paymentFeesCoins', '$serverInfraExpensesCoins', '$otherOperationalExpensesCoins'],
            },
          },
          recognizedRevenueCoins: { $sum: '$recognizedRevenueCoins' },
          actualNetProfitCoins: { $sum: '$actualNetProfitCoins' },
          recognizedRevenueInrPaise: { $sum: '$recognizedRevenueInrPaise' },
          totalExpensesInrPaise: {
            $sum: {
              $add: [
                '$paymentFeesInrPaise',
                '$serverInfraExpensesInrPaise',
                '$otherOperationalExpensesInrPaise',
              ],
            },
          },
          actualNetProfitInrPaise: { $sum: '$actualNetProfitInrPaise' },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: limit },
    ]);

    const months = [...rows]
      .reverse()
      .map((r) => {
        const revCoins = Number(r.recognizedRevenueCoins || 0);
        const profitCoins = Number(r.actualNetProfitCoins || 0);
        const marginPct = revCoins > 0 ? Number(((profitCoins / revCoins) * 100).toFixed(2)) : 0;
        const expensesInrPaise = Number(r.totalExpensesInrPaise || 0);
        const profitInrPaise = Number(r.actualNetProfitInrPaise || 0);
        return {
          month: r._id,
          daysCount: r.daysCount,
          roundsCount: r.roundsCount,
          totalBettingCoins: r.totalBettingCoins,
          totalWinningPayoutCoins: r.totalWinningPayoutCoins,
          totalLosingBetsCoins: r.totalLosingBetsCoins,
          totalRefundsCoins: r.totalRefundsCoins,
          totalExpensesCoins: r.totalExpensesCoins,
          recognizedRevenueCoins: revCoins,
          actualNetProfitCoins: profitCoins,
          profitMarginPct: marginPct,
          targetMarginPct: TARGET_NET_PROFIT_MARGIN_PCT,
          recognizedRevenueInrRupees: Number(((r.recognizedRevenueInrPaise || 0) / 100).toFixed(2)),
          totalExpensesInrRupees: Number((expensesInrPaise / 100).toFixed(2)),
          actualNetProfitInrRupees: Number((profitInrPaise / 100).toFixed(2)),
        };
      });

    return { months };
  }

  /**
   * Paginated financial transactions explorer.
   */
  public static async getTransactions(params: {
    gameId?: string;
    istDateKey?: string;
    type?: string;
    currency?: string;
    search?: string;
    page?: number;
    limit?: number;
  } = {}) {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const page = Math.max(1, Number(params.page || 1));
    const limit = Math.min(200, Math.max(1, Number(params.limit || 50)));
    const filter: any = { gameId };

    if (params.istDateKey) filter.istDateKey = params.istDateKey;
    if (params.type && params.type !== 'ALL') filter.type = params.type;
    if (params.currency && params.currency !== 'ALL') filter.currency = params.currency;
    if (params.search && params.search.trim()) {
      const escaped = params.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [
        { txRef: regex },
        { idempotencyKey: regex },
        { sessionId: regex },
        { roundId: regex },
        { betTarget: regex },
      ];
    }

    const [transactions, total] = await Promise.all([
      GameFinancialTransaction.find(filter)
        .sort({ recordedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      GameFinancialTransaction.countDocuments(filter),
    ]);

    return {
      transactions,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * Record operational, server/infra, or payment fee expense.
   * Stores integer INR paise OR integer Coins/Beans cleanly without mixing currencies.
   */
  public static async recordExpense(params: {
    gameId?: string;
    category: GameExpenseCategory;
    currency?: AccountingCurrency;
    amount: number; // integer paise (when INR_PAISE) OR integer Coins/Beans; or use amountInrRupees helper below
    amountInrRupees?: number;
    description: string;
    provider?: string;
    incurredAt?: Date | string;
    expenseRef?: string;
    recordedBy?: string;
  }) {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const currency: AccountingCurrency = params.currency || 'INR_PAISE';
    const incurredAt = params.incurredAt ? new Date(params.incurredAt) : new Date();
    if (isNaN(incurredAt.getTime())) {
      throw new Error('Invalid incurredAt date');
    }

    const rawAmount =
      currency === 'INR_PAISE' && params.amountInrRupees !== undefined
        ? Math.round(Number(params.amountInrRupees) * 100)
        : Number(params.amount);
    const amount = assertIntegerAmount(rawAmount, 'expense amount');

    const description = String(params.description || '').trim();
    if (description.length < 3) {
      throw new Error('Expense description must be at least 3 characters');
    }

    const validCategories: GameExpenseCategory[] = ['PAYMENT_FEE', 'SERVER_INFRA', 'OPERATIONAL', 'OTHER'];
    if (!validCategories.includes(params.category)) {
      throw new Error(`Invalid expense category: ${params.category}`);
    }

    const istDateKey = getIstDateKey(incurredAt);
    const istMonthKey = getIstMonthKey(incurredAt);
    const expenseRef = params.expenseRef?.trim() || `GK-EXP-${Date.now()}-${uuidv4().slice(0, 8)}`;

    return withOptionalMongoTransaction(async (session) => {
      const existing = await GameExpense.findOne({ expenseRef }).session(session || null).lean();
      if (existing) {
        throw new Error(`Duplicate expenseRef '${expenseRef}' has already been recorded.`);
      }

      await BettingTrackerService.ensureDailySummary(istDateKey, gameId, session);

      const expenseData = {
        expenseRef,
        gameId,
        category: params.category,
        currency,
        amount,
        description,
        provider: params.provider || '',
        istDateKey,
        istMonthKey,
        incurredAt,
        recordedBy: params.recordedBy,
      };

      const [expense] = session
        ? await GameExpense.create([expenseData], { session })
        : [await GameExpense.create(expenseData)];

      const summaryInc: Record<string, number> = {};
      if (currency === 'INR_PAISE') {
        if (params.category === 'PAYMENT_FEE') summaryInc.paymentFeesInrPaise = amount;
        else if (params.category === 'SERVER_INFRA') summaryInc.serverInfraExpensesInrPaise = amount;
        else summaryInc.otherOperationalExpensesInrPaise = amount;
      } else if (currency === 'COINS') {
        if (params.category === 'PAYMENT_FEE') summaryInc.paymentFeesCoins = amount;
        else if (params.category === 'SERVER_INFRA') summaryInc.serverInfraExpensesCoins = amount;
        else summaryInc.otherOperationalExpensesCoins = amount;
      }

      if (Object.keys(summaryInc).length > 0) {
        await DailyFinancialSummary.updateOne(
          { gameId, istDateKey },
          { $inc: summaryInc },
          { session: session || undefined }
        );
      }

      const summary = await BettingTrackerService.recomputeDailySummaryProfit(istDateKey, gameId, session);

      await GameAuditService.recordAudit({
        gameId,
        eventType: 'EXPENSE_RECORDED',
        severity: 'INFO',
        actorId: params.recordedBy,
        transactionRef: expenseRef,
        details: `Recorded ${params.category} expense of ${amount} ${currency}: ${description}`,
        snapshot: { expenseRef, category: params.category, currency, amount, istDateKey },
        occurredAt: incurredAt,
        session,
      });

      return { expense, summary };
    });
  }
}

export const financialReportService = FinancialReportService;
