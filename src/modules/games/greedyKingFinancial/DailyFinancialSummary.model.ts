import mongoose, { Schema, Document } from 'mongoose';
import { GREEDY_KING_GAME_ID, TARGET_NET_PROFIT_MARGIN_PCT } from './greedyKingConstants';

export interface IDailyMonitorAlertSnapshot {
  code:
    | 'BELOW_TARGET_40'
    | 'AT_OR_ABOVE_TARGET_40'
    | 'NEGATIVE_DAILY_PROFIT'
    | 'UNUSUAL_PAYOUT_ACTIVITY'
    | 'ABNORMAL_BETTING_ACTIVITY';
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  message: string;
  triggeredAt: Date;
}

export interface IDailyFinancialSummary extends Document {
  gameId: string;
  istDateKey: string; // YYYY-MM-DD (Asia/Kolkata)
  istMonthKey: string; // YYYY-MM
  timezone: string; // 'Asia/Kolkata'
  periodStartUtc: Date;
  periodEndUtc: Date;
  reportStatus: 'OPEN' | 'FINALIZED';
  finalizedAt?: Date;

  // Virtual Game Currency Accounting (Integer Coins / Diamonds; NEVER mixed into INR revenue)
  totalCoinsWagered: number;
  totalValidBetsCount: number;
  totalValidBetsAmount: number;
  totalWinningPayouts: number;
  totalLosingBetsAmount: number;
  totalRefunds: number;
  cancelledBetsCount: number;
  paymentFeesCoins: number;
  serverInfraExpensesCoins: number;
  otherOperationalExpensesCoins: number;
  recognizedRevenueCoins: number;
  actualNetProfitCoins: number;
  actualNetProfitMarginPct: number;

  // Beans Accounting (Separated strictly from Coins & INR)
  totalBeansWagered: number;
  totalBeansPayout: number;
  totalBeansRefunds: number;

  // Real-Money INR Accounting (Integer Paise: 100 paise = ₹1; NEVER mixes virtual Coins/Beans)
  recognizedRevenueInrPaise: number;
  paymentFeesInrPaise: number;
  serverInfraExpensesInrPaise: number;
  otherOperationalExpensesInrPaise: number;
  refundsInrPaise: number;
  payoutsInrPaise: number;
  actualNetProfitInrPaise: number;
  actualNetProfitMarginInrPct: number;

  // Target & Operational Status
  targetProfitMarginPct: number;
  marginVarianceFromTargetPct: number;
  roundsCount: number;
  haltedRoundsCount: number;
  prizeBudgetCoins: number;
  alerts: IDailyMonitorAlertSnapshot[];
  lastReconciledAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const DailyFinancialSummarySchema = new Schema<IDailyFinancialSummary>(
  {
    gameId: { type: String, required: true, default: GREEDY_KING_GAME_ID, index: true },
    istDateKey: { type: String, required: true, index: true },
    istMonthKey: { type: String, required: true, index: true },
    timezone: { type: String, default: 'Asia/Kolkata' },
    periodStartUtc: { type: Date, required: true },
    periodEndUtc: { type: Date, required: true },
    reportStatus: { type: String, enum: ['OPEN', 'FINALIZED'], default: 'OPEN', index: true },
    finalizedAt: { type: Date },

    // Coins ledger (integers)
    totalCoinsWagered: { type: Number, default: 0 },
    totalValidBetsCount: { type: Number, default: 0 },
    totalValidBetsAmount: { type: Number, default: 0 },
    totalWinningPayouts: { type: Number, default: 0 },
    totalLosingBetsAmount: { type: Number, default: 0 },
    totalRefunds: { type: Number, default: 0 },
    cancelledBetsCount: { type: Number, default: 0 },
    paymentFeesCoins: { type: Number, default: 0 },
    serverInfraExpensesCoins: { type: Number, default: 0 },
    otherOperationalExpensesCoins: { type: Number, default: 0 },
    recognizedRevenueCoins: { type: Number, default: 0 },
    actualNetProfitCoins: { type: Number, default: 0 },
    actualNetProfitMarginPct: { type: Number, default: 0 },

    // Beans ledger (integers, strictly separated)
    totalBeansWagered: { type: Number, default: 0 },
    totalBeansPayout: { type: Number, default: 0 },
    totalBeansRefunds: { type: Number, default: 0 },

    // INR ledger (integer paise, strictly separated)
    recognizedRevenueInrPaise: { type: Number, default: 0 },
    paymentFeesInrPaise: { type: Number, default: 0 },
    serverInfraExpensesInrPaise: { type: Number, default: 0 },
    otherOperationalExpensesInrPaise: { type: Number, default: 0 },
    refundsInrPaise: { type: Number, default: 0 },
    payoutsInrPaise: { type: Number, default: 0 },
    actualNetProfitInrPaise: { type: Number, default: 0 },
    actualNetProfitMarginInrPct: { type: Number, default: 0 },

    // Target & Operational Status
    targetProfitMarginPct: { type: Number, default: TARGET_NET_PROFIT_MARGIN_PCT },
    marginVarianceFromTargetPct: { type: Number, default: 0 },
    roundsCount: { type: Number, default: 0 },
    haltedRoundsCount: { type: Number, default: 0 },
    prizeBudgetCoins: { type: Number, default: 10000000 },
    alerts: {
      type: [
        {
          code: { type: String, required: true },
          severity: { type: String, enum: ['INFO', 'WARNING', 'CRITICAL'], required: true },
          message: { type: String, required: true },
          triggeredAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    lastReconciledAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

DailyFinancialSummarySchema.index({ gameId: 1, istDateKey: 1 }, { unique: true });
DailyFinancialSummarySchema.index({ gameId: 1, istMonthKey: 1 });

export const DailyFinancialSummary =
  (mongoose.models.DailyFinancialSummary as mongoose.Model<IDailyFinancialSummary>) ||
  mongoose.model<IDailyFinancialSummary>('DailyFinancialSummary', DailyFinancialSummarySchema);
