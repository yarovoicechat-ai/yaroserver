import mongoose, { Schema, Document } from 'mongoose';
import { GREEDY_KING_GAME_ID } from './greedyKingConstants';

export interface IOutcomeProjection {
  spotId: string;
  displayName: string;
  multiplier: number;
  weight: number;
  probability: number;
  totalStakedOnSpot: number;
  potentialPayout: number;
  netCompanyOutcomeCoins: number;
}

export interface IGameRoundFinancial extends Document {
  roundKey: string;
  roundId: string;
  gameId: string;
  sessionId: string;
  roundNumber: number;
  istDateKey: string;
  istMonthKey: string;
  status: 'OPEN' | 'BETTING_CLOSED' | 'SETTLED' | 'HALTED_BUDGET' | 'CANCELLED';

  currency: 'COINS';
  betsBySpot: Record<string, number>;
  possibleOutcomes: IOutcomeProjection[];

  prizeBudgetBeforeRound: number;
  maxPossiblePayout: number;
  expectedPayout: number; // Probability-weighted mathematical expectation
  actualPayout: number; // Real payout settled
  budgetSufficient: boolean;
  haltReason?: string;

  // Independently verifiable fair RNG record (NEVER selected by lowest payout)
  winningTarget?: string;
  winningMultiplier?: number;
  rngMethod: string;
  rngSeedHash: string;
  rngDrawValue?: number;

  totalBetsCount: number;
  validBetsCount: number;
  totalWagered: number;
  totalValidBets: number;
  totalLosingBets: number;
  totalWinningPayout: number;
  totalRefunds: number;
  netRoundProfitCoins: number;

  openedAt: Date;
  bettingClosedAt?: Date;
  settledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const OutcomeProjectionSchema = new Schema<IOutcomeProjection>(
  {
    spotId: { type: String, required: true },
    displayName: { type: String, required: true },
    multiplier: { type: Number, required: true },
    weight: { type: Number, required: true },
    probability: { type: Number, required: true },
    totalStakedOnSpot: { type: Number, required: true, default: 0 },
    potentialPayout: { type: Number, required: true, default: 0 },
    netCompanyOutcomeCoins: { type: Number, required: true, default: 0 },
  },
  { _id: false }
);

const GameRoundFinancialSchema = new Schema<IGameRoundFinancial>(
  {
    roundKey: { type: String, required: true, unique: true, index: true },
    roundId: { type: String, required: true, index: true },
    gameId: { type: String, required: true, default: GREEDY_KING_GAME_ID, index: true },
    sessionId: { type: String, required: true, index: true },
    roundNumber: { type: Number, required: true, default: 1 },
    istDateKey: { type: String, required: true, index: true },
    istMonthKey: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: ['OPEN', 'BETTING_CLOSED', 'SETTLED', 'HALTED_BUDGET', 'CANCELLED'],
      default: 'OPEN',
      index: true,
    },
    currency: { type: String, enum: ['COINS'], default: 'COINS' },
    betsBySpot: { type: Schema.Types.Mixed, default: {} },
    possibleOutcomes: { type: [OutcomeProjectionSchema], default: [] },

    prizeBudgetBeforeRound: { type: Number, default: 10000000 },
    maxPossiblePayout: { type: Number, default: 0 },
    expectedPayout: { type: Number, default: 0 },
    actualPayout: { type: Number, default: 0 },
    budgetSufficient: { type: Boolean, default: true },
    haltReason: { type: String },

    winningTarget: { type: String },
    winningMultiplier: { type: Number },
    rngMethod: { type: String, default: 'CRYPTO_WEIGHTED_STATIC_V1' },
    rngSeedHash: { type: String, default: '' },
    rngDrawValue: { type: Number },

    totalBetsCount: { type: Number, default: 0 },
    validBetsCount: { type: Number, default: 0 },
    totalWagered: { type: Number, default: 0 },
    totalValidBets: { type: Number, default: 0 },
    totalLosingBets: { type: Number, default: 0 },
    totalWinningPayout: { type: Number, default: 0 },
    totalRefunds: { type: Number, default: 0 },
    netRoundProfitCoins: { type: Number, default: 0 },

    openedAt: { type: Date, default: Date.now },
    bettingClosedAt: { type: Date },
    settledAt: { type: Date },
  },
  { timestamps: true }
);

GameRoundFinancialSchema.index({ gameId: 1, istDateKey: 1, status: 1 });

export const GameRoundFinancial =
  (mongoose.models.GameRoundFinancial as mongoose.Model<IGameRoundFinancial>) ||
  mongoose.model<IGameRoundFinancial>('GameRoundFinancial', GameRoundFinancialSchema);
