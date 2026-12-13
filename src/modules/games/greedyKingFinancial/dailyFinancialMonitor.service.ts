import mongoose from 'mongoose';
import { DailyFinancialSummary, IDailyMonitorAlertSnapshot } from './DailyFinancialSummary.model';
import { GameFinancialTransaction } from './GameFinancialTransaction.model';
import {
  GREEDY_KING_GAME_ID,
  TARGET_NET_PROFIT_MARGIN_PCT,
  getIstDateKey,
  getIstDayBoundsUtc,
  getIstMonthKey,
} from './greedyKingConstants';
import { BettingTrackerService } from './bettingTracker.service';
import { GameAuditService } from './gameAudit.service';

export interface MonitorEvaluationResult {
  istDateKey: string;
  timezone: 'Asia/Kolkata';
  dailyBettingCoins: number;
  dailyPayoutCoins: number;
  dailyRefundsCoins: number;
  dailyExpensesCoins: number;
  dailyExpensesInrPaise: number;
  actualProfitMarginPct: number;
  targetProfitMarginPct: number;
  varianceFromTargetPct: number;
  alerts: IDailyMonitorAlertSnapshot[];
}

export class DailyFinancialMonitorService {
  /**
   * Roll over at 00:00 IST: finalize any previous OPEN daily summaries without deleting history,
   * and open/ensure today's fresh IST DailyFinancialSummary document.
   */
  public static async rolloverIstDay(
    referenceDate: Date = new Date(),
    gameId: string = GREEDY_KING_GAME_ID
  ): Promise<{ currentIstDateKey: string; finalizedCount: number }> {
    const currentIstDateKey = getIstDateKey(referenceDate);
    if (mongoose.connection.readyState !== 1) {
      return { currentIstDateKey, finalizedCount: 0 };
    }

    const openPastSummaries = await DailyFinancialSummary.find({
      gameId,
      reportStatus: 'OPEN',
      istDateKey: { $lt: currentIstDateKey },
    }).lean();

    let finalizedCount = 0;
    for (const past of openPastSummaries) {
      await BettingTrackerService.recomputeDailySummaryProfit(past.istDateKey, gameId);
      const res = await DailyFinancialSummary.updateOne(
        { _id: past._id, reportStatus: 'OPEN' },
        {
          $set: {
            reportStatus: 'FINALIZED',
            finalizedAt: referenceDate,
          },
        }
      );
      if (res.modifiedCount > 0) {
        finalizedCount += 1;
        await GameAuditService.recordAudit({
          gameId,
          eventType: 'DAILY_RESET_ROLLOVER',
          severity: 'INFO',
          details: `Finalized IST daily financial report ${past.istDateKey} at midnight rollover; preserved historical records permanently.`,
          snapshot: {
            finalizedIstDateKey: past.istDateKey,
            newIstDateKey: currentIstDateKey,
            totalValidBetsAmount: past.totalValidBetsAmount,
            totalWinningPayouts: past.totalWinningPayouts,
            actualNetProfitCoins: past.actualNetProfitCoins,
            actualNetProfitMarginPct: past.actualNetProfitMarginPct,
          },
          occurredAt: referenceDate,
        });
      }
    }

    await BettingTrackerService.ensureDailySummary(currentIstDateKey, gameId);
    return { currentIstDateKey, finalizedCount };
  }

  /**
   * 24-Hour Financial Monitor (Pure observation + alerts; NEVER modifies game RNG or outcomes).
   */
  public static async evaluateDailyMonitor(
    dateOrKey: Date | string = new Date(),
    gameId: string = GREEDY_KING_GAME_ID
  ): Promise<MonitorEvaluationResult> {
    const istDateKey = typeof dateOrKey === 'string' ? dateOrKey : getIstDateKey(dateOrKey);
    const now = new Date();

    if (mongoose.connection.readyState !== 1) {
      return {
        istDateKey,
        timezone: 'Asia/Kolkata',
        dailyBettingCoins: 0,
        dailyPayoutCoins: 0,
        dailyRefundsCoins: 0,
        dailyExpensesCoins: 0,
        dailyExpensesInrPaise: 0,
        actualProfitMarginPct: 0,
        targetProfitMarginPct: TARGET_NET_PROFIT_MARGIN_PCT,
        varianceFromTargetPct: -TARGET_NET_PROFIT_MARGIN_PCT,
        alerts: [],
      };
    }

    const summary = await BettingTrackerService.recomputeDailySummaryProfit(istDateKey, gameId);
    const alerts: IDailyMonitorAlertSnapshot[] = [];

    const dailyBettingCoins = summary.totalValidBetsAmount;
    const dailyPayoutCoins = summary.totalWinningPayouts;
    const dailyRefundsCoins = summary.totalRefunds;
    const dailyExpensesCoins =
      summary.paymentFeesCoins + summary.serverInfraExpensesCoins + summary.otherOperationalExpensesCoins;
    const dailyExpensesInrPaise =
      summary.paymentFeesInrPaise + summary.serverInfraExpensesInrPaise + summary.otherOperationalExpensesInrPaise;
    const margin = summary.actualNetProfitMarginPct;
    const variance = summary.marginVarianceFromTargetPct;

    // 1. Target margin status alerts
    if (dailyBettingCoins > 0 || dailyExpensesCoins > 0) {
      if (margin < TARGET_NET_PROFIT_MARGIN_PCT) {
        alerts.push({
          code: 'BELOW_TARGET_40',
          severity: margin < 0 ? 'CRITICAL' : 'WARNING',
          message: `Actual Net Profit Margin (${margin}%) is ${Math.abs(variance).toFixed(2)}% below the 40% company target.`,
          triggeredAt: now,
        });
      } else {
        alerts.push({
          code: 'AT_OR_ABOVE_TARGET_40',
          severity: 'INFO',
          message: `Actual Net Profit Margin (${margin}%) is at or above the 40% company target (+${variance.toFixed(2)}%).`,
          triggeredAt: now,
        });
      }
    }

    // 2. Negative daily profit alert (Coins OR INR)
    if (summary.actualNetProfitCoins < 0 || summary.actualNetProfitInrPaise < 0) {
      alerts.push({
        code: 'NEGATIVE_DAILY_PROFIT',
        severity: 'CRITICAL',
        message: `Negative daily profit detected for ${istDateKey} IST (Coins net: ${summary.actualNetProfitCoins}, INR net paise: ${summary.actualNetProfitInrPaise}).`,
        triggeredAt: now,
      });
    }

    // 3. Unusual payout activity & Abnormal betting activity (last 24h IST transactions inspection)
    const { periodStartUtc, periodEndUtc } = getIstDayBoundsUtc(istDateKey);
    const [recentBigWins, betDistribution] = await Promise.all([
      GameFinancialTransaction.find({
        gameId,
        istDateKey,
        type: 'WIN',
        status: 'COMPLETED',
        amount: { $gte: 100_000 },
      })
        .select('amount multiplier betTarget userId')
        .limit(5)
        .lean(),
      GameFinancialTransaction.aggregate([
        {
          $match: {
            gameId,
            istDateKey,
            type: 'BET',
            status: 'COMPLETED',
            recordedAt: { $gte: periodStartUtc, $lte: periodEndUtc },
          },
        },
        {
          $group: {
            _id: '$userId',
            userBetsCount: { $sum: 1 },
            userBetAmount: { $sum: '$amount' },
          },
        },
        { $sort: { userBetAmount: -1 } },
        { $limit: 1 },
      ]),
    ]);

    const payoutExceedsNormalRatio = dailyBettingCoins >= 5_000 && dailyPayoutCoins > dailyBettingCoins * 1.25;
    if (payoutExceedsNormalRatio || recentBigWins.length > 0) {
      alerts.push({
        code: 'UNUSUAL_PAYOUT_ACTIVITY',
        severity: 'WARNING',
        message: payoutExceedsNormalRatio
          ? `Unusual payout ratio: payouts (${dailyPayoutCoins.toLocaleString()} Coins) exceed 125% of today's wagers (${dailyBettingCoins.toLocaleString()} Coins).`
          : `High single-win payout event detected (${recentBigWins.length} win(s) >= 100,000 Coins today).`,
        triggeredAt: now,
      });
    }

    const topBettor = betDistribution[0];
    const hasSinglePlayerDominance =
      dailyBettingCoins >= 10_000 &&
      summary.totalValidBetsCount >= 10 &&
      topBettor &&
      topBettor.userBetAmount >= dailyBettingCoins * 0.75;
    const hasHighBetVelocity = topBettor && topBettor.userBetsCount >= 500;

    if (hasSinglePlayerDominance || hasHighBetVelocity) {
      alerts.push({
        code: 'ABNORMAL_BETTING_ACTIVITY',
        severity: 'WARNING',
        message: hasHighBetVelocity
          ? `Abnormal betting frequency: single user placed ${topBettor.userBetsCount} bets in the current IST day.`
          : `Abnormal betting concentration: top user accounts for ${Math.round((topBettor.userBetAmount / dailyBettingCoins) * 100)}% of today's betting volume.`,
        triggeredAt: now,
      });
    }

    await DailyFinancialSummary.updateOne(
      { _id: summary._id },
      { $set: { alerts } }
    );

    const hasWarningOrCritical = alerts.some((a) => a.severity === 'WARNING' || a.severity === 'CRITICAL');
    if (hasWarningOrCritical) {
      const existingRecentAlertLog = await GameAuditService.listAuditLogs({
        gameId,
        istDateKey,
        eventType: 'MONITOR_ALERT',
        limit: 1,
      });
      const lastAlertMs = existingRecentAlertLog.logs[0]?.createdAt
        ? new Date(existingRecentAlertLog.logs[0].createdAt).getTime()
        : 0;
      // Avoid spamming duplicate monitor audit logs every second; log at most every 5 min unless none logged yet
      if (Date.now() - lastAlertMs > 5 * 60 * 1000) {
        await GameAuditService.recordAudit({
          gameId,
          eventType: 'MONITOR_ALERT',
          severity: alerts.some((a) => a.severity === 'CRITICAL') ? 'CRITICAL' : 'WARNING',
          details: alerts.map((a) => `[${a.code}] ${a.message}`).join(' | '),
          snapshot: { istDateKey, margin, alerts },
        });
      }
    }

    return {
      istDateKey,
      timezone: 'Asia/Kolkata',
      dailyBettingCoins,
      dailyPayoutCoins,
      dailyRefundsCoins,
      dailyExpensesCoins,
      dailyExpensesInrPaise,
      actualProfitMarginPct: margin,
      targetProfitMarginPct: TARGET_NET_PROFIT_MARGIN_PCT,
      varianceFromTargetPct: variance,
      alerts,
    };
  }
}

export const dailyFinancialMonitorService = DailyFinancialMonitorService;
