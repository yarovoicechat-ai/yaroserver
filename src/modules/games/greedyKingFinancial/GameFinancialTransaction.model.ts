import mongoose, { Schema, Document, Types } from 'mongoose';
import { AccountingCurrency, GREEDY_KING_GAME_ID } from './greedyKingConstants';

export type GameFinancialTxType =
  | 'BET'
  | 'WIN'
  | 'REFUND'
  | 'CANCELLED_BET'
  | 'FEE'
  | 'EXPENSE'
  | 'BUDGET_TOPUP';

export type GameFinancialTxStatus = 'COMPLETED' | 'VOIDED' | 'REFUNDED';

export interface IGameFinancialTransaction extends Document {
  txRef: string;
  idempotencyKey: string;
  sourceTransactionId?: string;
  gameId: string;
  sessionId: string;
  roundId?: string;
  roundNumber: number;
  userId?: Types.ObjectId | string;
  betTarget?: string;
  multiplier?: number;
  type: GameFinancialTxType;
  currency: AccountingCurrency;
  amount: number;
  balanceBefore?: number;
  balanceAfter?: number;
  status: GameFinancialTxStatus;
  istDateKey: string;
  istMonthKey: string;
  recordedAt: Date;
  metadata?: Record<string, any>;
  integrityHash: string;
  createdAt: Date;
}

const integerValidator = {
  validator: (v: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
  message: '{PATH} must be a non-negative safe integer',
};

const GameFinancialTransactionSchema = new Schema<IGameFinancialTransaction>(
  {
    txRef: { type: String, required: true, unique: true, index: true },
    idempotencyKey: { type: String, required: true, unique: true, index: true },
    sourceTransactionId: { type: String, index: true },
    gameId: { type: String, required: true, default: GREEDY_KING_GAME_ID, index: true },
    sessionId: { type: String, required: true, index: true },
    roundId: { type: String, index: true },
    roundNumber: { type: Number, required: true, default: 1, validate: integerValidator },
    userId: { type: Schema.Types.Mixed, index: true },
    betTarget: { type: String },
    multiplier: { type: Number },
    type: {
      type: String,
      enum: ['BET', 'WIN', 'REFUND', 'CANCELLED_BET', 'FEE', 'EXPENSE', 'BUDGET_TOPUP'],
      required: true,
      index: true,
    },
    currency: {
      type: String,
      enum: ['COINS', 'BEANS', 'INR_PAISE'],
      required: true,
      default: 'COINS',
      index: true,
    },
    amount: { type: Number, required: true, validate: integerValidator },
    balanceBefore: { type: Number },
    balanceAfter: { type: Number },
    status: {
      type: String,
      enum: ['COMPLETED', 'VOIDED', 'REFUNDED'],
      default: 'COMPLETED',
      index: true,
    },
    istDateKey: { type: String, required: true, index: true },
    istMonthKey: { type: String, required: true, index: true },
    recordedAt: { type: Date, required: true, default: Date.now, index: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
    integrityHash: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

GameFinancialTransactionSchema.index({ gameId: 1, istDateKey: 1, type: 1 });
GameFinancialTransactionSchema.index({ gameId: 1, istMonthKey: 1, currency: 1 });
GameFinancialTransactionSchema.index({ gameId: 1, sessionId: 1, roundNumber: 1 });

// Financial ledger records are append-only
const preventMutation = function (next: (err?: Error) => void) {
  next(new Error('GameFinancialTransaction records are immutable and cannot be modified in place'));
};
GameFinancialTransactionSchema.pre('updateOne', preventMutation);
GameFinancialTransactionSchema.pre('updateMany', preventMutation);
GameFinancialTransactionSchema.pre('findOneAndUpdate', preventMutation);

export const GameFinancialTransaction =
  (mongoose.models.GameFinancialTransaction as mongoose.Model<IGameFinancialTransaction>) ||
  mongoose.model<IGameFinancialTransaction>('GameFinancialTransaction', GameFinancialTransactionSchema);
