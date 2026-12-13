import mongoose, { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { DailyFinancialSummary, IDailyFinancialSummary } from './DailyFinancialSummary.model';
import { GameFinancialTransaction } from './GameFinancialTransaction.model';
import { GameRoundFinancial } from './GameRoundFinancial.model';
import {
  GREEDY_KING_GAME_ID,
  assertIntegerAmount,
  computeIntegrityHash,
  computeNetProfitMetrics,
  getIstDateKey,
  getIstDayBoundsUtc,
  getIstMonthKey,
  getSpotRule,
  normalizeSpotId,
  withOptionalMongoTransaction,
} from './greedyKingConstants';
import { GameAuditService } from './gameAudit.service';
import { PayoutCalculatorService } from './payoutCalculator.service';

export class BettingTrackerService {
  /**
   * Ensure DailyFinancialSummary document exists for a given IST date key (00:00:00 - 23:59:59 IST).
   */
  public static async ensureDailySummary(
    dateOrKey: Date | string = new Date(),
    gameId: string = GREEDY_KING_GAME_ID,
    session?: ClientSession | null
  ): Promise<IDailyFinancialSummary> {
    const istDateKey = typeof dateOrKey === 'string' ? dateOrKey : getIstDateKey(dateOrKey);
    const istMonthKey = istDateKey.slice(0, 7);
    const { periodStartUtc, periodEndUtc } = getIstDayBoundsUtc(istDateKey);

    const existing = await DailyFinancialSummary.findOne({ gameId, istDateKey }).session(session || null);
    if (existing) {
      return existing;
    }

    const initialBudget = Number(process.env.GREEDY_KING_PRIZE_BUDGET_COINS || 10_000_000);
    const created = await DailyFinancialSummary.findOneAndUpdate(
      { gameId, istDateKey },
      {
        $setOnInsert: {
          gameId,
          istDateKey,
          istMonthKey,
          timezone: 'Asia/Kolkata',
          periodStartUtc,
          periodEndUtc,
          reportStatus: 'OPEN',
          prizeBudgetCoins: initialBudget,
          targetProfitMarginPct: 40,
        },
      },
      { upsert: true, new: true, session: session || undefined }
    );
    return created!;
  }

  /**
   * Recalculate derived Recognized Revenue, Net Profit, Net Profit Margin %, and Target Variance
   * in BOTH separated ledgers (Coins and INR Paise) without ever mixing them.
   */
  public static async recomputeDailySummaryProfit(
    istDateKey: string,
    gameId: string = GREEDY_KING_GAME_ID,
    session?: ClientSession | null
  ): Promise<IDailyFinancialSummary> {
    const doc = await this.ensureDailySummary(istDateKey, gameId, session);

    const coinsMetrics = computeNetProfitMetrics({
      recognizedRevenue: doc.totalValidBetsAmount,
      winningPayouts: doc.totalWinningPayouts,
      refunds: doc.totalRefunds,
      paymentFees: doc.paymentFeesCoins,
      operationalExpenses: doc.serverInfraExpensesCoins + doc.otherOperationalExpensesCoins,
      targetMarginPct: doc.targetProfitMarginPct || 40,
    });

    const inrMetrics = computeNetProfitMetrics({
      recognizedRevenue: doc.recognizedRevenueInrPaise,
      winningPayouts: doc.payoutsInrPaise,
      refunds: doc.refundsInrPaise,
      paymentFees: doc.paymentFeesInrPaise,
      operationalExpenses: doc.serverInfraExpensesInrPaise + doc.otherOperationalExpensesInrPaise,
      targetMarginPct: doc.targetProfitMarginPct || 40,
    });

    doc.recognizedRevenueCoins = coinsMetrics.recognizedRevenue;
    doc.actualNetProfitCoins = coinsMetrics.netProfit;
    doc.actualNetProfitMarginPct = coinsMetrics.netProfitMarginPct;
    doc.marginVarianceFromTargetPct = coinsMetrics.varianceFromTargetPct;

    doc.actualNetProfitInrPaise = inrMetrics.netProfit;
    doc.actualNetProfitMarginInrPct = inrMetrics.netProfitMarginPct;
    doc.lastReconciledAt = new Date();

    await doc.save({ session: session || undefined });
    return doc;
  }

  /**
   * Track a validated Coins bet transaction idempotently (prevents double-counting on retries).
   */
  public static async recordValidBet(params: {
    userId: string;
    gameId?: string;
    sessionId: string;
    roundNumber?: number;
    betTarget: string;
    amount: number;
    balanceBefore?: number;
    balanceAfter?: number;
    sourceTransactionId: string;
    idempotencyKey?: string;
    occurredAt?: Date;
  }) {
    if (mongoose.connection.readyState !== 1) return null;

    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const roundNumber = Math.max(1, Math.trunc(Number(params.roundNumber || 1)));
    const amount = assertIntegerAmount(params.amount, 'bet amount');
    const normalizedTarget = normalizeSpotId(params.betTarget);
    const occurredAt = params.occurredAt || new Date();
    const istDateKey = getIstDateKey(occurredAt);
    const istMonthKey = getIstMonthKey(occurredAt);
    const roundKey = `${gameId}:${params.sessionId}:r${roundNumber}`;
    const idempotencyKey =
      params.idempotencyKey || `gk_fin_bet_${params.sourceTransactionId}`;
    const txRef = `GK-BET-${params.sourceTransactionId || uuidv4()}`;

    return withOptionalMongoTransaction(async (session) => {
      const existing = await GameFinancialTransaction.findOne({ idempotencyKey })
        .session(session || null)
        .lean();
      if (existing) {
        return { duplicate: true, transaction: existing };
      }

      await this.ensureDailySummary(istDateKey, gameId, session);

      const txDoc = {
        txRef,
        idempotencyKey,
        sourceTransactionId: params.sourceTransactionId,
        gameId,
        sessionId: params.sessionId,
        roundId: roundKey,
        roundNumber,
        userId: params.userId,
        betTarget: normalizedTarget,
        type: 'BET' as const,
        currency: 'COINS' as const,
        amount,
        balanceBefore: params.balanceBefore,
        balanceAfter: params.balanceAfter,
        status: 'COMPLETED' as const,
        istDateKey,
        istMonthKey,
        recordedAt: occurredAt,
        integrityHash: computeIntegrityHash({
          txRef,
          idempotencyKey,
          userId: params.userId,
          amount,
          betTarget: normalizedTarget,
          roundKey,
          currency: 'COINS',
        }),
      };

      try {
        if (session) {
          await GameFinancialTransaction.create([txDoc], { session });
        } else {
          await GameFinancialTransaction.create(txDoc);
        }
      } catch (err: any) {
        if (err?.code === 11000) {
          const dup = await GameFinancialTransaction.findOne({ idempotencyKey })
            .session(session || null)
            .lean();
          return { duplicate: true, transaction: dup };
        }
        throw err;
      }

      // Ensure GameRoundFinancial exists and update spot stake + pre-round outcome projections
      let roundDoc = await GameRoundFinancial.findOne({ roundKey }).session(session || null);
      if (!roundDoc) {
        const budget = await PayoutCalculatorService.getAvailablePrizeBudget(istDateKey, gameId, session);
        roundDoc = new GameRoundFinancial({
          roundKey,
          roundId: roundKey,
          gameId,
          sessionId: params.sessionId,
          roundNumber,
          istDateKey,
          istMonthKey,
          status: 'OPEN',
          currency: 'COINS',
          betsBySpot: {},
          prizeBudgetBeforeRound: budget,
          openedAt: occurredAt,
        });
      }

      const betsBySpot = { ...(roundDoc.betsBySpot || {}) };
      betsBySpot[normalizedTarget] = Number(betsBySpot[normalizedTarget] || 0) + amount;
      const projection = PayoutCalculatorService.computeAllPossibleOutcomes(
        betsBySpot,
        roundDoc.prizeBudgetBeforeRound
      );

      roundDoc.betsBySpot = betsBySpot;
      roundDoc.possibleOutcomes = projection.possibleOutcomes;
      roundDoc.maxPossiblePayout = projection.maxPossiblePayout;
      roundDoc.expectedPayout = projection.expectedPayout;
      roundDoc.budgetSufficient = projection.budgetSufficient;
      roundDoc.totalBetsCount = Number(roundDoc.totalBetsCount || 0) + 1;
      roundDoc.validBetsCount = Number(roundDoc.validBetsCount || 0) + 1;
      roundDoc.totalWagered = Number(roundDoc.totalWagered || 0) + amount;
      roundDoc.totalValidBets = Number(roundDoc.totalValidBets || 0) + amount;
      roundDoc.markModified('betsBySpot');
      await roundDoc.save({ session: session || undefined });

      // Update DailyFinancialSummary atomically + recalculate profit/margin
      await DailyFinancialSummary.updateOne(
        { gameId, istDateKey },
        {
          $inc: {
            totalCoinsWagered: amount,
            totalValidBetsCount: 1,
            totalValidBetsAmount: amount,
          },
        },
        { session: session || undefined }
      );
      const summary = await this.recomputeDailySummaryProfit(istDateKey, gameId, session);

      await GameAuditService.recordAudit({
        gameId,
        eventType: 'BET_TRACKED',
        severity: 'INFO',
        actorId: String(params.userId),
        roundId: roundKey,
        transactionRef: txRef,
        details: `Tracked valid BET of ${amount} COINS on ${normalizedTarget} (round #${roundNumber}).`,
        snapshot: { amount, betTarget: normalizedTarget, roundKey, istDateKey },
        occurredAt,
        session,
      });

      return { duplicate: false, txRef, summary, round: roundDoc };
    });
  }

  /**
   * Track winning payout idempotently (called both from live /payout claim and server settleRound).
   */
  public static async recordWinPayout(params: {
    userId: string;
    gameId?: string;
    sessionId: string;
    roundNumber?: number;
    betTarget: string;
    multiplier: number;
    winAmount: number;
    balanceBefore?: number;
    balanceAfter?: number;
    sourceTransactionId: string;
    idempotencyKey?: string;
    occurredAt?: Date;
  }) {
    if (mongoose.connection.readyState !== 1) return null;

    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const roundNumber = Math.max(1, Math.trunc(Number(params.roundNumber || 1)));
    const winAmount = assertIntegerAmount(params.winAmount, 'winAmount');
    const normalizedTarget = normalizeSpotId(params.betTarget);
    const occurredAt = params.occurredAt || new Date();
    const istDateKey = getIstDateKey(occurredAt);
    const istMonthKey = getIstMonthKey(occurredAt);
    const roundKey = `${gameId}:${params.sessionId}:r${roundNumber}`;
    const idempotencyKey =
      params.idempotencyKey || `gk_fin_win_${params.sourceTransactionId}`;
    const txRef = `GK-WIN-${params.sourceTransactionId || uuidv4()}`;

    return withOptionalMongoTransaction(async (session) => {
      const existing = await GameFinancialTransaction.findOne({ idempotencyKey })
        .session(session || null)
        .lean();
      if (existing) {
        return { duplicate: true, transaction: existing };
      }

      await this.ensureDailySummary(istDateKey, gameId, session);

      const txDoc = {
        txRef,
        idempotencyKey,
        sourceTransactionId: params.sourceTransactionId,
        gameId,
        sessionId: params.sessionId,
        roundId: roundKey,
        roundNumber,
        userId: params.userId,
        betTarget: normalizedTarget,
        multiplier: params.multiplier,
        type: 'WIN' as const,
        currency: 'COINS' as const,
        amount: winAmount,
        balanceBefore: params.balanceBefore,
        balanceAfter: params.balanceAfter,
        status: 'COMPLETED' as const,
        istDateKey,
        istMonthKey,
        recordedAt: occurredAt,
        integrityHash: computeIntegrityHash({
          txRef,
          idempotencyKey,
          userId: params.userId,
          winAmount,
          multiplier: params.multiplier,
          betTarget: normalizedTarget,
          roundKey,
        }),
      };

      try {
        if (session) {
          await GameFinancialTransaction.create([txDoc], { session });
        } else {
          await GameFinancialTransaction.create(txDoc);
        }
      } catch (err: any) {
        if (err?.code === 11000) {
          const dup = await GameFinancialTransaction.findOne({ idempotencyKey })
            .session(session || null)
            .lean();
          return { duplicate: true, transaction: dup };
        }
        throw err;
      }

      await GameRoundFinancial.findOneAndUpdate(
        { roundKey },
        {
          $setOnInsert: {
            roundKey,
            roundId: roundKey,
            gameId,
            sessionId: params.sessionId,
            roundNumber,
            istDateKey,
            istMonthKey,
            currency: 'COINS',
            openedAt: occurredAt,
          },
          $inc: {
            actualPayout: winAmount,
            totalWinningPayout: winAmount,
          },
          $set: {
            winningTarget: normalizedTarget,
            winningMultiplier: params.multiplier,
          },
        },
        { upsert: true, session: session || undefined }
      );

      await DailyFinancialSummary.updateOne(
        { gameId, istDateKey },
        {
          $inc: {
            totalWinningPayouts: winAmount,
          },
        },
        { session: session || undefined }
      );
      const summary = await this.recomputeDailySummaryProfit(istDateKey, gameId, session);

      await GameAuditService.recordAudit({
        gameId,
        eventType: 'PAYOUT_TRACKED',
        severity: winAmount >= 50000 ? 'WARNING' : 'INFO',
        actorId: String(params.userId),
        roundId: roundKey,
        transactionRef: txRef,
        details: `Tracked WIN payout of ${winAmount} COINS (${params.multiplier}x on ${normalizedTarget}).`,
        snapshot: { winAmount, multiplier: params.multiplier, betTarget: normalizedTarget, roundKey },
        occurredAt,
        session,
      });

      return { duplicate: false, txRef, summary };
    });
  }

  /**
   * Track a bet refund or cancelled bet idempotently without double-counting.
   */
  public static async recordBetRefund(params: {
    userId: string;
    gameId?: string;
    sessionId: string;
    roundNumber?: number;
    amount: number;
    reason: string;
    isCancellation?: boolean;
    balanceBefore?: number;
    balanceAfter?: number;
    sourceTransactionId: string;
    idempotencyKey?: string;
    occurredAt?: Date;
  }) {
    if (mongoose.connection.readyState !== 1) return null;

    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const roundNumber = Math.max(1, Math.trunc(Number(params.roundNumber || 1)));
    const amount = assertIntegerAmount(params.amount, 'refund amount');
    const occurredAt = params.occurredAt || new Date();
    const istDateKey = getIstDateKey(occurredAt);
    const istMonthKey = getIstMonthKey(occurredAt);
    const roundKey = `${gameId}:${params.sessionId}:r${roundNumber}`;
    const type = params.isCancellation ? ('CANCELLED_BET' as const) : ('REFUND' as const);
    const idempotencyKey =
      params.idempotencyKey || `gk_fin_refund_${params.sourceTransactionId}`;
    const txRef = `GK-RFD-${params.sourceTransactionId || uuidv4()}`;

    return withOptionalMongoTransaction(async (session) => {
      const existing = await GameFinancialTransaction.findOne({ idempotencyKey })
        .session(session || null)
        .lean();
      if (existing) {
        return { duplicate: true, transaction: existing };
      }

      await this.ensureDailySummary(istDateKey, gameId, session);

      const txDoc = {
        txRef,
        idempotencyKey,
        sourceTransactionId: params.sourceTransactionId,
        gameId,
        sessionId: params.sessionId,
        roundId: roundKey,
        roundNumber,
        userId: params.userId,
        type,
        currency: 'COINS' as const,
        amount,
        balanceBefore: params.balanceBefore,
        balanceAfter: params.balanceAfter,
        status: 'REFUNDED' as const,
        istDateKey,
        istMonthKey,
        recordedAt: occurredAt,
        metadata: { reason: params.reason },
        integrityHash: computeIntegrityHash({
          txRef,
          idempotencyKey,
          userId: params.userId,
          amount,
          type,
          reason: params.reason,
        }),
      };

      // Note: Reconciliation matches status === 'COMPLETED'; wait — store COMPLETED so ledger sums REFUND cleanly!
      txDoc.status = 'COMPLETED' as any;

      try {
        if (session) {
          await GameFinancialTransaction.create([txDoc], { session });
        } else {
          await GameFinancialTransaction.create(txDoc);
        }
      } catch (err: any) {
        if (err?.code === 11000) {
          const dup = await GameFinancialTransaction.findOne({ idempotencyKey })
            .session(session || null)
            .lean();
          return { duplicate: true, transaction: dup };
        }
        throw err;
      }

      await GameRoundFinancial.updateOne(
        { roundKey },
        {
          $inc: { totalRefunds: amount },
        },
        { session: session || undefined }
      );

      await DailyFinancialSummary.updateOne(
        { gameId, istDateKey },
        {
          $inc: {
            totalRefunds: amount,
            cancelledBetsCount: 1,
          },
        },
        { session: session || undefined }
      );
      const summary = await this.recomputeDailySummaryProfit(istDateKey, gameId, session);

      await GameAuditService.recordAudit({
        gameId,
        eventType: 'REFUND_TRACKED',
        severity: 'INFO',
        actorId: String(params.userId),
        roundId: roundKey,
        transactionRef: txRef,
        details: `Tracked ${type} of ${amount} COINS (${params.reason}).`,
        snapshot: { amount, type, reason: params.reason, roundKey },
        occurredAt,
        session,
      });

      return { duplicate: false, txRef, summary };
    });
  }

  /**
   * Finalize settlement metrics for a round after outcome is determined.
   */
  public static async recordRoundSettlement(params: {
    gameId?: string;
    sessionId: string;
    roundNumber: number;
    winningTarget: string;
    winningMultiplier: number;
    totalBets: number;
    totalPayout: number;
    betsBySpot?: Record<string, number>;
    rngMethod?: string;
    rngSeedHash?: string;
    rngDrawValue?: number;
    occurredAt?: Date;
  }) {
    if (mongoose.connection.readyState !== 1) return null;

    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const roundNumber = Math.max(1, Math.trunc(Number(params.roundNumber || 1)));
    const normalizedWinner = normalizeSpotId(params.winningTarget);
    const occurredAt = params.occurredAt || new Date();
    const istDateKey = getIstDateKey(occurredAt);
    const istMonthKey = getIstMonthKey(occurredAt);
    const roundKey = `${gameId}:${params.sessionId}:r${roundNumber}`;

    return withOptionalMongoTransaction(async (session) => {
      const existingRound = await GameRoundFinancial.findOne({ roundKey }).session(session || null);
      if (existingRound?.status === 'SETTLED') {
        return { duplicate: true, round: existingRound };
      }

      const spotRule = getSpotRule(normalizedWinner);
      const mult = Number(params.winningMultiplier || spotRule?.multiplier || 5);
      const mergedBets = params.betsBySpot || existingRound?.betsBySpot || {};
      const winningStake = Number(mergedBets[normalizedWinner] || mergedBets[params.winningTarget] || 0);
      const totalStaked = Math.max(
        Math.trunc(Number(params.totalBets || 0)),
        Object.values(mergedBets).reduce((a, b) => a + Number(b || 0), 0)
      );
      const totalLosingBets = Math.max(0, totalStaked - winningStake);
      const actualPayout = Math.max(0, Math.trunc(Number(params.totalPayout || 0)));

      await this.ensureDailySummary(istDateKey, gameId, session);
      const budgetBefore = await PayoutCalculatorService.getAvailablePrizeBudget(istDateKey, gameId, session);
      const preEval = PayoutCalculatorService.computeAllPossibleOutcomes(mergedBets, budgetBefore);

      const round = await GameRoundFinancial.findOneAndUpdate(
        { roundKey },
        {
          $setOnInsert: {
            roundKey,
            roundId: roundKey,
            gameId,
            sessionId: params.sessionId,
            roundNumber,
            istDateKey,
            istMonthKey,
            currency: 'COINS',
            openedAt: occurredAt,
          },
          $set: {
            status: 'SETTLED',
            betsBySpot: mergedBets,
            possibleOutcomes: preEval.possibleOutcomes,
            prizeBudgetBeforeRound: preEval.prizeBudgetBeforeRound,
            maxPossiblePayout: preEval.maxPossiblePayout,
            expectedPayout: existingRound?.expectedPayout ?? preEval.expectedPayout,
            actualPayout,
            budgetSufficient: preEval.budgetSufficient,
            winningTarget: normalizedWinner,
            winningMultiplier: mult,
            rngMethod: params.rngMethod || existingRound?.rngMethod || 'CRYPTO_RANDOM_INT_STATIC_WEIGHTS_V1',
            rngSeedHash: params.rngSeedHash || existingRound?.rngSeedHash || '',
            rngDrawValue: params.rngDrawValue ?? existingRound?.rngDrawValue,
            totalValidBets: Math.max(existingRound?.totalValidBets || 0, totalStaked),
            totalWagered: Math.max(existingRound?.totalWagered || 0, totalStaked),
            totalLosingBets,
            totalWinningPayout: actualPayout,
            netRoundProfitCoins: totalStaked - actualPayout - (existingRound?.totalRefunds || 0),
            settledAt: occurredAt,
          },
        },
        { upsert: true, new: true, session: session || undefined }
      );

      // Update losing bets, rounds count, and adjust prize budget by net round flow safely
      const budgetDelta = totalStaked - actualPayout;
      await DailyFinancialSummary.updateOne(
        { gameId, istDateKey },
        {
          $inc: {
            roundsCount: 1,
            totalLosingBetsAmount: totalLosingBets,
            prizeBudgetCoins: budgetDelta,
          },
        },
        { session: session || undefined }
      );
      await this.recomputeDailySummaryProfit(istDateKey, gameId, session);

      await GameAuditService.recordAudit({
        gameId,
        eventType: 'ROUND_SETTLED',
        severity: actualPayout > totalStaked * 3 ? 'WARNING' : 'INFO',
        roundId: roundKey,
        details: `Settled ${roundKey}: winner=${normalizedWinner} (${mult}x), staked=${totalStaked}, expectedPayout=${round?.expectedPayout ?? 0}, actualPayout=${actualPayout}.`,
        snapshot: {
          roundKey,
          winningTarget: normalizedWinner,
          multiplier: mult,
          totalStaked,
          totalLosingBets,
          expectedPayout: round?.expectedPayout ?? 0,
          actualPayout,
          rngMethod: round?.rngMethod,
          rngSeedHash: round?.rngSeedHash,
        },
        occurredAt,
        session,
      });

      return { duplicate: false, round };
    });
  }
}

export const bettingTrackerService = BettingTrackerService;
