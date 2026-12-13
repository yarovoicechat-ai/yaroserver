import mongoose, { Schema, Document } from 'mongoose';
import { GREEDY_KING_GAME_ID } from './greedyKingConstants';

export type GameProfitAuditEventType =
  | 'BET_TRACKED'
  | 'PAYOUT_TRACKED'
  | 'REFUND_TRACKED'
  | 'ROUND_PRECHECK'
  | 'ROUND_SETTLED'
  | 'ROUND_HALTED_BUDGET'
  | 'EXPENSE_RECORDED'
  | 'DAILY_RESET_ROLLOVER'
  | 'MONITOR_ALERT'
  | 'FAIRNESS_RNG_CHECK'
  | 'FINANCIAL_RECONCILIATION';

export interface IGameProfitAuditLog extends Document {
  auditId: string;
  gameId: string;
  istDateKey: string;
  istMonthKey: string;
  eventType: GameProfitAuditEventType;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  actorId?: string;
  roundId?: string;
  transactionRef?: string;
  details: string;
  snapshot?: Record<string, any>;
  integrityHash: string;
  createdAt: Date;
}

const GameProfitAuditLogSchema = new Schema<IGameProfitAuditLog>(
  {
    auditId: { type: String, required: true, unique: true, index: true },
    gameId: { type: String, required: true, default: GREEDY_KING_GAME_ID, index: true },
    istDateKey: { type: String, required: true, index: true },
    istMonthKey: { type: String, required: true, index: true },
    eventType: {
      type: String,
      enum: [
        'BET_TRACKED',
        'PAYOUT_TRACKED',
        'REFUND_TRACKED',
        'ROUND_PRECHECK',
        'ROUND_SETTLED',
        'ROUND_HALTED_BUDGET',
        'EXPENSE_RECORDED',
        'DAILY_RESET_ROLLOVER',
        'MONITOR_ALERT',
        'FAIRNESS_RNG_CHECK',
        'FINANCIAL_RECONCILIATION',
      ],
      required: true,
      index: true,
    },
    severity: { type: String, enum: ['INFO', 'WARNING', 'CRITICAL'], default: 'INFO', index: true },
    actorId: { type: String },
    roundId: { type: String, index: true },
    transactionRef: { type: String, index: true },
    details: { type: String, required: true },
    snapshot: { type: Schema.Types.Mixed, default: {} },
    integrityHash: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

GameProfitAuditLogSchema.index({ gameId: 1, istDateKey: 1, createdAt: -1 });
GameProfitAuditLogSchema.index({ gameId: 1, eventType: 1, createdAt: -1 });

// Audit log entries are strictly append-only and immutable
const blockAuditMutation = function (next: (err?: Error) => void) {
  next(new Error('GameProfitAuditLog is strictly immutable and cannot be modified'));
};
GameProfitAuditLogSchema.pre('updateOne', blockAuditMutation);
GameProfitAuditLogSchema.pre('updateMany', blockAuditMutation);
GameProfitAuditLogSchema.pre('findOneAndUpdate', blockAuditMutation);

export const GameProfitAuditLog =
  (mongoose.models.GameProfitAuditLog as mongoose.Model<IGameProfitAuditLog>) ||
  mongoose.model<IGameProfitAuditLog>('GameProfitAuditLog', GameProfitAuditLogSchema);
