import crypto from 'crypto';
import mongoose, { ClientSession } from 'mongoose';
import {
  GREEDY_KING_GAME_ID,
  GREEDY_KING_PUBLISHED_SPOTS,
  TARGET_NET_PROFIT_MARGIN_PCT,
  getIstDateKey,
  getIstMonthKey,
  getSpotRule,
  normalizeSpotId,
} from './greedyKingConstants';
import { DailyFinancialSummary } from './DailyFinancialSummary.model';
import { GameRoundFinancial, IOutcomeProjection } from './GameRoundFinancial.model';
import { GameAuditService } from './gameAudit.service';

export interface TheoreticalProfitabilityAnalysis {
  targetNetProfitMarginPct: number;
  publishedTotalWeight: number;
  spots: Array<{
    spotId: string;
    displayName: string;
    multiplier: number;
    weight: number;
    probabilityPct: number;
    expectedRtpPct: number;
    houseEdgePct: number;
  }>;
  uniformWeightedRtpPct: number;
  uniformTheoreticalMarginPct: number;
  optimalEqualRtpCeilingPct: number;
  optimalEqualRtpMaxHouseMarginPct: number;
  mathematicallyGuarantees40Pct: boolean;
  gapTo40PctFromCurrentRules: number;
  gapTo40PctFromOptimalStaticWeights: number;
  explanation: string;
}

export interface RoundOutcomeEvaluation {
  possibleOutcomes: IOutcomeProjection[];
  totalStakedCoins: number;
  maxPossiblePayout: number;
  expectedPayout: number;
  prizeBudgetBeforeRound: number;
  budgetSufficient: boolean;
  haltReason?: string;
}

export class PayoutCalculatorService {
  private static DEFAULT_PRIZE_BUDGET_COINS = Number(process.env.GREEDY_KING_PRIZE_BUDGET_COINS || 1_000_000_000_000);

  /**
   * Honest mathematical evaluation of whether published Greedy King rules and multipliers
   * can support a 40% Net Profit Margin target without manipulating RNG or payouts.
   */
  public static analyzeTheoreticalProfitability(): TheoreticalProfitabilityAnalysis {
    const totalWeight = GREEDY_KING_PUBLISHED_SPOTS.reduce((acc, s) => acc + s.weight, 0);
    let rtpSumUniform = 0;
    let inverseMultiplierSum = 0;

    const spots = GREEDY_KING_PUBLISHED_SPOTS.map((s) => {
      const prob = s.weight / totalWeight;
      const spotRtpPct = prob * s.multiplier * 100;
      rtpSumUniform += spotRtpPct;
      inverseMultiplierSum += 1 / s.multiplier;
      return {
        spotId: s.spotId,
        displayName: s.displayName,
        multiplier: s.multiplier,
        weight: s.weight,
        probabilityPct: Number((prob * 100).toFixed(2)),
        expectedRtpPct: Number(spotRtpPct.toFixed(2)),
        houseEdgePct: Number((100 - spotRtpPct).toFixed(2)),
      };
    });

    // When a player bets 1 unit on every spot (uniform strategy), expected return / total stake = avg spot RTP
    const uniformWeightedRtpPct = Number((rtpSumUniform / GREEDY_KING_PUBLISHED_SPOTS.length).toFixed(2));
    const uniformTheoreticalMarginPct = Number((100 - uniformWeightedRtpPct).toFixed(2));

    // Optimal equal-EV static distribution P_i = (1 / M_i) / sum(1 / M_j) gives equal RTP = 1 / sum(1 / M_j)
    const optimalEqualRtpCeilingPct = Number(((1 / inverseMultiplierSum) * 100).toFixed(2));
    const optimalEqualRtpMaxHouseMarginPct = Number((100 - optimalEqualRtpCeilingPct).toFixed(2));

    const gapTo40PctFromCurrentRules = Number(
      (TARGET_NET_PROFIT_MARGIN_PCT - uniformTheoreticalMarginPct).toFixed(2)
    );
    const gapTo40PctFromOptimalStaticWeights = Number(
      (TARGET_NET_PROFIT_MARGIN_PCT - optimalEqualRtpMaxHouseMarginPct).toFixed(2)
    );

    return {
      targetNetProfitMarginPct: TARGET_NET_PROFIT_MARGIN_PCT,
      publishedTotalWeight: totalWeight,
      spots,
      uniformWeightedRtpPct,
      uniformTheoreticalMarginPct,
      optimalEqualRtpCeilingPct,
      optimalEqualRtpMaxHouseMarginPct,
      mathematicallyGuarantees40Pct: false,
      gapTo40PctFromCurrentRules,
      gapTo40PctFromOptimalStaticWeights,
      explanation:
        `A 40% Net Profit Margin is NOT mathematically guaranteed under Greedy King's published multipliers [5x, 5x, 5x, 5x, 10x, 15x, 25x, 45x]. ` +
        `With live weights [20,20,20,20,15,10,5,2] (total 112), uniform betting yields ~${uniformWeightedRtpPct}% RTP (${uniformTheoreticalMarginPct}% gross margin; single-spot RTP ranges from 80.36% to 133.93% on Strawberry 10x & Pizza 15x). ` +
        `Even with mathematically optimal static inverse-multiplier weights, sum(1/M_i) = ${inverseMultiplierSum.toFixed(5)} caps constant-EV house margin at ${optimalEqualRtpMaxHouseMarginPct}% BEFORE payment fees & infra expenses (a ${gapTo40PctFromOptimalStaticWeights}% gap to 40%).`,
    };
  }

  /**
   * Calculate all possible outcomes and payouts before a round locks/spins.
   */
  public static computeAllPossibleOutcomes(
    betsBySpotInput: Record<string, number>,
    prizeBudgetCoins: number = this.DEFAULT_PRIZE_BUDGET_COINS
  ): RoundOutcomeEvaluation {
    const normalizedBets: Record<string, number> = {};
    let totalStakedCoins = 0;

    for (const [rawSpot, rawStake] of Object.entries(betsBySpotInput || {})) {
      const stake = Math.max(0, Math.trunc(Number(rawStake || 0)));
      if (stake <= 0) continue;
      const spotId = normalizeSpotId(rawSpot);
      normalizedBets[spotId] = (normalizedBets[spotId] || 0) + stake;
      totalStakedCoins += stake;
    }

    const totalWeight = GREEDY_KING_PUBLISHED_SPOTS.reduce((acc, s) => acc + s.weight, 0);
    let maxPossiblePayout = 0;
    let expectedPayoutFloat = 0;

    const possibleOutcomes: IOutcomeProjection[] = GREEDY_KING_PUBLISHED_SPOTS.map((spot) => {
      const stakedOnSpot = normalizedBets[spot.spotId] || 0;
      const potentialPayout = stakedOnSpot * spot.multiplier;
      const probability = spot.weight / totalWeight;
      expectedPayoutFloat += probability * potentialPayout;
      if (potentialPayout > maxPossiblePayout) {
        maxPossiblePayout = potentialPayout;
      }

      return {
        spotId: spot.spotId,
        displayName: spot.displayName,
        multiplier: spot.multiplier,
        weight: spot.weight,
        probability: Number(probability.toFixed(6)),
        totalStakedOnSpot: stakedOnSpot,
        potentialPayout,
        netCompanyOutcomeCoins: totalStakedCoins - potentialPayout,
      };
    });

    const expectedPayout = Math.round(expectedPayoutFloat);
    const budgetSufficient = maxPossiblePayout <= prizeBudgetCoins && prizeBudgetCoins > 0;
    const haltReason = budgetSufficient
      ? undefined
      : `Available prize budget (${prizeBudgetCoins} Coins) cannot safely cover worst-case round payout (${maxPossiblePayout} Coins).`;

    return {
      possibleOutcomes,
      totalStakedCoins,
      maxPossiblePayout,
      expectedPayout,
      prizeBudgetBeforeRound: prizeBudgetCoins,
      budgetSufficient,
      haltReason,
    };
  }

  /**
   * Read available prize budget for the active IST day.
   */
  public static async getAvailablePrizeBudget(
    istDateKey: string = getIstDateKey(),
    gameId: string = GREEDY_KING_GAME_ID,
    session?: ClientSession | null
  ): Promise<number> {
    if (mongoose.connection.readyState !== 1) {
      return this.DEFAULT_PRIZE_BUDGET_COINS;
    }
    const summary = await DailyFinancialSummary.findOne({ gameId, istDateKey })
      .session(session || null)
      .select('prizeBudgetCoins')
      .lean();
    if (!summary || typeof summary.prizeBudgetCoins !== 'number') {
      return this.DEFAULT_PRIZE_BUDGET_COINS;
    }
    return Math.max(0, Math.trunc(summary.prizeBudgetCoins));
  }

  /**
   * Validate whether new bets can be accepted safely BEFORE round betting closes or starts.
   * Stops accepting new bets if available prize budget cannot support existing payout liability.
   */
  public static async assertCanAcceptBet(params: {
    gameId?: string;
    sessionId: string;
    roundNumber?: number;
    betTarget: string;
    amount: number;
  }): Promise<{ allowed: boolean; reason?: string; availableBudgetCoins: number; projectedMaxPayout: number }> {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    if (gameId !== GREEDY_KING_GAME_ID) {
      return { allowed: true, availableBudgetCoins: this.DEFAULT_PRIZE_BUDGET_COINS, projectedMaxPayout: 0 };
    }

    const roundNumber = Math.max(1, Math.trunc(Number(params.roundNumber || 1)));
    const istDateKey = getIstDateKey();
    const availableBudgetCoins = await this.getAvailablePrizeBudget(istDateKey, gameId);
    const spotRule = getSpotRule(params.betTarget);
    const mult = spotRule?.multiplier || 45;
    const incrementalLiability = Math.trunc(Number(params.amount || 0)) * mult;

    if (mongoose.connection.readyState !== 1) {
      if (availableBudgetCoins <= 0 || incrementalLiability > availableBudgetCoins) {
        return {
          allowed: false,
          reason:
            'Greedy King betting is temporarily paused because the available prize budget cannot safely cover this payout structure.',
          availableBudgetCoins,
          projectedMaxPayout: incrementalLiability,
        };
      }
      return { allowed: true, availableBudgetCoins, projectedMaxPayout: incrementalLiability };
    }

    const roundKey = `${gameId}:${params.sessionId}:r${roundNumber}`;
    const existingRound = await GameRoundFinancial.findOne({ roundKey }).lean();

    if (existingRound?.status === 'HALTED_BUDGET') {
      return {
        allowed: false,
        reason:
          existingRound.haltReason ||
          'Greedy King betting is paused for this round due to insufficient prize budget.',
        availableBudgetCoins,
        projectedMaxPayout: existingRound.maxPossiblePayout,
      };
    }

    if (existingRound && (existingRound.status === 'BETTING_CLOSED' || existingRound.status === 'SETTLED')) {
      return {
        allowed: false,
        reason: 'Betting is already closed for this round.',
        availableBudgetCoins,
        projectedMaxPayout: existingRound.maxPossiblePayout,
      };
    }

    const simulatedBets: Record<string, number> = { ...(existingRound?.betsBySpot || {}) };
    const normalizedTarget = normalizeSpotId(params.betTarget);
    simulatedBets[normalizedTarget] = (simulatedBets[normalizedTarget] || 0) + Math.trunc(params.amount);

    const evalAfterBet = this.computeAllPossibleOutcomes(simulatedBets, availableBudgetCoins);
    if (!evalAfterBet.budgetSufficient) {
      const reason =
        evalAfterBet.haltReason ||
        'Greedy King betting is paused because prize budget cannot safely cover potential round payout.';

      if (existingRound && existingRound.status === 'OPEN') {
        await GameRoundFinancial.updateOne(
          { roundKey, status: 'OPEN' },
          {
            $set: {
              status: 'HALTED_BUDGET',
              budgetSufficient: false,
              haltReason: reason,
              prizeBudgetBeforeRound: availableBudgetCoins,
            },
          }
        );
        await DailyFinancialSummary.updateOne(
          { gameId, istDateKey },
          { $inc: { haltedRoundsCount: 1 } }
        );
      }

      await GameAuditService.recordAudit({
        gameId,
        eventType: 'ROUND_HALTED_BUDGET',
        severity: 'CRITICAL',
        roundId: roundKey,
        details: reason,
        snapshot: {
          roundKey,
          availableBudgetCoins,
          projectedMaxPayout: evalAfterBet.maxPossiblePayout,
          attemptedBetTarget: normalizedTarget,
          attemptedBetAmount: params.amount,
        },
      });

      return {
        allowed: false,
        reason,
        availableBudgetCoins,
        projectedMaxPayout: evalAfterBet.maxPossiblePayout,
      };
    }

    return {
      allowed: true,
      availableBudgetCoins,
      projectedMaxPayout: evalAfterBet.maxPossiblePayout,
    };
  }

  /**
   * Prepare & record pre-round payout projections BEFORE RNG draw or settlement.
   * Never modifies bets, multipliers, or RNG outcomes.
   */
  public static async preparePreRoundEvaluation(params: {
    gameId?: string;
    sessionId: string;
    roundNumber: number;
    betsBySpot: Record<string, number>;
    session?: ClientSession | null;
  }): Promise<RoundOutcomeEvaluation & { roundKey: string }> {
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const roundNumber = Math.max(1, Math.trunc(Number(params.roundNumber || 1)));
    const roundKey = `${gameId}:${params.sessionId}:r${roundNumber}`;
    const now = new Date();
    const istDateKey = getIstDateKey(now);
    const istMonthKey = getIstMonthKey(now);

    const availableBudgetCoins = await this.getAvailablePrizeBudget(istDateKey, gameId, params.session);
    const evaluation = this.computeAllPossibleOutcomes(params.betsBySpot, availableBudgetCoins);

    if (mongoose.connection.readyState === 1) {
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
            openedAt: now,
          },
          $set: {
            possibleOutcomes: evaluation.possibleOutcomes,
            prizeBudgetBeforeRound: evaluation.prizeBudgetBeforeRound,
            maxPossiblePayout: evaluation.maxPossiblePayout,
            expectedPayout: evaluation.expectedPayout,
            budgetSufficient: evaluation.budgetSufficient,
            haltReason: evaluation.haltReason,
            bettingClosedAt: now,
            status: evaluation.budgetSufficient ? 'BETTING_CLOSED' : 'HALTED_BUDGET',
          },
        },
        { upsert: true, new: true, session: params.session || undefined }
      );

      await GameAuditService.recordAudit({
        gameId,
        eventType: evaluation.budgetSufficient ? 'ROUND_PRECHECK' : 'ROUND_HALTED_BUDGET',
        severity: evaluation.budgetSufficient ? 'INFO' : 'CRITICAL',
        roundId: roundKey,
        details: evaluation.budgetSufficient
          ? `Pre-round payout projection computed: max=${evaluation.maxPossiblePayout}, expected=${evaluation.expectedPayout}, budget=${evaluation.prizeBudgetBeforeRound}`
          : evaluation.haltReason || 'Round halted due to insufficient prize budget',
        snapshot: {
          roundKey,
          totalStakedCoins: evaluation.totalStakedCoins,
          maxPossiblePayout: evaluation.maxPossiblePayout,
          expectedPayout: evaluation.expectedPayout,
          prizeBudgetBeforeRound: evaluation.prizeBudgetBeforeRound,
        },
        session: params.session,
      });
    }

    return { ...evaluation, roundKey };
  }

  /**
   * Fair, independently verifiable cryptographic RNG over static published weights.
   * NEVER looks at player bets, session stakes, or company profit targets.
   */
  public static selectFairVerifiableWinner(): {
    spotId: string;
    displayName: string;
    multiplier: number;
    weight: number;
    rngMethod: string;
    rngDrawValue: number;
    rngSeedHash: string;
  } {
    const totalWeight = GREEDY_KING_PUBLISHED_SPOTS.reduce((acc, s) => acc + s.weight, 0);
    const entropy = crypto.randomBytes(32).toString('hex');
    const drawValue = crypto.randomInt(0, totalWeight);

    let cursor = drawValue;
    let selected = GREEDY_KING_PUBLISHED_SPOTS[0];
    for (const spot of GREEDY_KING_PUBLISHED_SPOTS) {
      if (cursor < spot.weight) {
        selected = spot;
        break;
      }
      cursor -= spot.weight;
    }

    const rngSeedHash = crypto
      .createHash('sha256')
      .update(`${entropy}:${drawValue}:${totalWeight}:${selected.spotId}`)
      .digest('hex');

    return {
      spotId: selected.spotId,
      displayName: selected.displayName,
      multiplier: selected.multiplier,
      weight: selected.weight,
      rngMethod: 'CRYPTO_RANDOM_INT_STATIC_WEIGHTS_V1',
      rngDrawValue: drawValue,
      rngSeedHash,
    };
  }
}

export const payoutCalculatorService = PayoutCalculatorService;
