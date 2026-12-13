import mongoose, { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { GameProfitAuditLog, GameProfitAuditEventType, IGameProfitAuditLog } from './GameProfitAuditLog.model';
import { GameFinancialTransaction } from './GameFinancialTransaction.model';
import { DailyFinancialSummary } from './DailyFinancialSummary.model';
import { GameExpense } from './GameExpense.model';
import {
  GREEDY_KING_GAME_ID,
  computeIntegrityHash,
  computeNetProfitMetrics,
  getIstDateKey,
  getIstMonthKey,
} from './greedyKingConstants';

export interface RecordAuditParams {
  gameId?: string;
  eventType: GameProfitAuditEventType;
  severity?: 'INFO' | 'WARNING' | 'CRITICAL';
  actorId?: string;
  roundId?: string;
  transactionRef?: string;
  details: string;
  snapshot?: Record<string, any>;
  occurredAt?: Date;
  session?: ClientSession | null;
}

export class GameAuditService {
  /**
   * Append an immutable, SHA-256 hashed audit event to GameProfitAuditLog.
   */
  public static async recordAudit(params: RecordAuditParams): Promise<IGameProfitAuditLog | null> {
    if (mongoose.connection.readyState !== 1) {
      return null;
    }

    const occurredAt = params.occurredAt || new Date();
    const gameId = params.gameId || GREEDY_KING_GAME_ID;
    const istDateKey = getIstDateKey(occurredAt);
    const istMonthKey = getIstMonthKey(occurredAt);
    const auditId = `AUD-GK-${Date.now()}-${uuidv4().slice(0, 8)}`;

    const integrityHash = computeIntegrityHash({
      auditId,
      gameId,
      istDateKey,
      eventType: params.eventType,
      severity: params.severity || 'INFO',
      actorId: params.actorId || '',
      roundId: params.roundId || '',
      transactionRef: params.transactionRef || '',
      details: params.details,
      snapshot: params.snapshot || {},
      occurredAt: occurredAt.toISOString(),
    });

    const docData = {
      auditId,
      gameId,
      istDateKey,
      istMonthKey,
      eventType: params.eventType,
      severity: params.severity || 'INFO',
      actorId: params.actorId,
      roundId: params.roundId,
      transactionRef: params.transactionRef,
      details: params.details,
      snapshot: params.snapshot || {},
      integrityHash,
    };

    if (params.session) {
      const [created] = await GameProfitAuditLog.create([docData], { session: params.session });
      return created;
    }

    return GameProfitAuditLog.create(docData);
  }

  /**
   * Query paginated immutable audit logs for Owner / Super Admin review.
   */
  public static async listAuditLogs(params: {
    gameId?: string;
    istDateKey?: string;
    eventType?: string;
    severity?: string;
    page?: number;
    limit?: number;
  } = {}) {
    const page = Math.max(1, Number(params.page || 1));
    const limit = Math.min(200, Math.max(1, Number(params.limit || 50)));
    const filter: any = { gameId: params.gameId || GREEDY_KING_GAME_ID };

    if (params.istDateKey) filter.istDateKey = params.istDateKey;
    if (params.eventType && params.eventType !== 'ALL') filter.eventType = params.eventType;
    if (params.severity && params.severity !== 'ALL') filter.severity = params.severity;

    const [logs, total] = await Promise.all([
      GameProfitAuditLog.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      GameProfitAuditLog.countDocuments(filter),
    ]);

    return {
      logs,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * Reconcile DailyFinancialSummary for a specific IST date directly against raw immutable
   * GameFinancialTransaction and GameExpense entries to confirm zero double-counting or drift.
   */
  public static async verifyDailyReconciliation(
    istDateKey: string = getIstDateKey(),
    actorId?: string,
    gameId: string = GREEDY_KING_GAME_ID
  ) {
    const [txAgg, expenseAgg, summary] = await Promise.all([
      GameFinancialTransaction.aggregate([
        { $match: { gameId, istDateKey, status: 'COMPLETED' } },
        {
          $group: {
            _id: { type: '$type', currency: '$currency' },
            totalAmount: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
      ]),
      GameExpense.aggregate([
        { $match: { gameId, istDateKey } },
        {
          $group: {
            _id: { category: '$category', currency: '$currency' },
            totalAmount: { $sum: '$amount' },
          },
        },
      ]),
      DailyFinancialSummary.findOne({ gameId, istDateKey }).lean(),
    ]);

    const txByKey = new Map<string, { total: number; count: number }>();
    for (const row of txAgg) {
      txByKey.set(`${row._id.type}:${row._id.currency}`, {
        total: Number(row.totalAmount || 0),
        count: Number(row.count || 0),
      });
    }

    const expByKey = new Map<string, number>();
    for (const row of expenseAgg) {
      expByKey.set(`${row._id.category}:${row._id.currency}`, Number(row.totalAmount || 0));
    }

    const expectedBetsCoins = txByKey.get('BET:COINS')?.total || 0;
    const expectedBetsCount = txByKey.get('BET:COINS')?.count || 0;
    const expectedWinsCoins = txByKey.get('WIN:COINS')?.total || 0;
    const expectedRefundsCoins =
      (txByKey.get('REFUND:COINS')?.total || 0) + (txByKey.get('CANCELLED_BET:COINS')?.total || 0);
    const expectedFeeCoins = expByKey.get('PAYMENT_FEE:COINS') || 0;
    const expectedInfraCoins = expByKey.get('SERVER_INFRA:COINS') || 0;
    const expectedOtherOpCoins =
      (expByKey.get('OPERATIONAL:COINS') || 0) + (expByKey.get('OTHER:COINS') || 0);

    const expectedCoinsMetrics = computeNetProfitMetrics({
      recognizedRevenue: expectedBetsCoins,
      winningPayouts: expectedWinsCoins,
      refunds: expectedRefundsCoins,
      paymentFees: expectedFeeCoins,
      operationalExpenses: expectedInfraCoins + expectedOtherOpCoins,
    });

    const expectedFeeInrPaise = expByKey.get('PAYMENT_FEE:INR_PAISE') || 0;
    const expectedInfraInrPaise = expByKey.get('SERVER_INFRA:INR_PAISE') || 0;
    const expectedOtherOpInrPaise =
      (expByKey.get('OPERATIONAL:INR_PAISE') || 0) + (expByKey.get('OTHER:INR_PAISE') || 0);

    const mismatches: string[] = [];
    if (!summary && (expectedBetsCount > 0 || expenseAgg.length > 0)) {
      mismatches.push(`Missing DailyFinancialSummary for ${istDateKey}`);
    } else if (summary) {
      if (summary.totalValidBetsAmount !== expectedBetsCoins) {
        mismatches.push(`totalValidBetsAmount=${summary.totalValidBetsAmount} vs ledger=${expectedBetsCoins}`);
      }
      if (summary.totalWinningPayouts !== expectedWinsCoins) {
        mismatches.push(`totalWinningPayouts=${summary.totalWinningPayouts} vs ledger=${expectedWinsCoins}`);
      }
      if (summary.totalRefunds !== expectedRefundsCoins) {
        mismatches.push(`totalRefunds=${summary.totalRefunds} vs ledger=${expectedRefundsCoins}`);
      }
      if (summary.actualNetProfitCoins !== expectedCoinsMetrics.netProfit) {
        mismatches.push(`actualNetProfitCoins=${summary.actualNetProfitCoins} vs ledger=${expectedCoinsMetrics.netProfit}`);
      }
      if (summary.paymentFeesInrPaise !== expectedFeeInrPaise) {
        mismatches.push(`paymentFeesInrPaise=${summary.paymentFeesInrPaise} vs expense=${expectedFeeInrPaise}`);
      }
      if (summary.serverInfraExpensesInrPaise !== expectedInfraInrPaise) {
        mismatches.push(
          `serverInfraExpensesInrPaise=${summary.serverInfraExpensesInrPaise} vs expense=${expectedInfraInrPaise}`
        );
      }
      if (summary.otherOperationalExpensesInrPaise !== expectedOtherOpInrPaise) {
        mismatches.push(
          `otherOperationalExpensesInrPaise=${summary.otherOperationalExpensesInrPaise} vs expense=${expectedOtherOpInrPaise}`
        );
      }
    }

    const reconciled = mismatches.length === 0;
    await this.recordAudit({
      gameId,
      eventType: 'FINANCIAL_RECONCILIATION',
      severity: reconciled ? 'INFO' : 'CRITICAL',
      actorId,
      details: reconciled
        ? `Reconciliation passed for IST date ${istDateKey} (0 discrepancies).`
        : `Reconciliation detected ${mismatches.length} mismatch(es) for ${istDateKey}: ${mismatches.join('; ')}`,
      snapshot: {
        istDateKey,
        reconciled,
        mismatches,
        expectedCoinsMetrics,
        expectedInrExpensesPaise: {
          paymentFeesInrPaise: expectedFeeInrPaise,
          serverInfraExpensesInrPaise: expectedInfraInrPaise,
          otherOperationalExpensesInrPaise: expectedOtherOpInrPaise,
        },
      },
    });

    return {
      istDateKey,
      gameId,
      reconciled,
      mismatches,
      expectedCoins: expectedCoinsMetrics,
      summarySnapshot: summary || null,
    };
  }
}

export const gameAuditService = GameAuditService;
