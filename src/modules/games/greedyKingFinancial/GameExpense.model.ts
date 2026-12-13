import mongoose, { Schema, Document, Types } from 'mongoose';
import { AccountingCurrency, GREEDY_KING_GAME_ID } from './greedyKingConstants';

export type GameExpenseCategory = 'PAYMENT_FEE' | 'SERVER_INFRA' | 'OPERATIONAL' | 'OTHER';

export interface IGameExpense extends Document {
  expenseRef: string;
  gameId: string;
  category: GameExpenseCategory;
  currency: AccountingCurrency;
  amount: number; // Integer paise for INR_PAISE, whole integer units for COINS/BEANS
  description: string;
  provider?: string;
  istDateKey: string;
  istMonthKey: string;
  incurredAt: Date;
  recordedBy?: Types.ObjectId | string;
  metadata?: Record<string, any>;
  createdAt: Date;
}

const GameExpenseSchema = new Schema<IGameExpense>(
  {
    expenseRef: { type: String, required: true, unique: true, index: true },
    gameId: { type: String, required: true, default: GREEDY_KING_GAME_ID, index: true },
    category: {
      type: String,
      enum: ['PAYMENT_FEE', 'SERVER_INFRA', 'OPERATIONAL', 'OTHER'],
      required: true,
      index: true,
    },
    currency: {
      type: String,
      enum: ['INR_PAISE', 'COINS', 'BEANS'],
      required: true,
      default: 'INR_PAISE',
      index: true,
    },
    amount: {
      type: Number,
      required: true,
      validate: {
        validator: (v: number) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0,
        message: 'Expense amount must be a positive safe integer',
      },
    },
    description: { type: String, required: true, trim: true },
    provider: { type: String, default: '' },
    istDateKey: { type: String, required: true, index: true },
    istMonthKey: { type: String, required: true, index: true },
    incurredAt: { type: Date, default: Date.now, index: true },
    recordedBy: { type: Schema.Types.Mixed },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

GameExpenseSchema.index({ gameId: 1, istDateKey: 1, category: 1 });
GameExpenseSchema.index({ gameId: 1, istMonthKey: 1, currency: 1 });

export const GameExpense =
  (mongoose.models.GameExpense as mongoose.Model<IGameExpense>) ||
  mongoose.model<IGameExpense>('GameExpense', GameExpenseSchema);
