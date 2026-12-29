import mongoose, { Schema, Document, Types } from 'mongoose';

export type InfraAlertSeverity = 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED';
export type InfraAlertStatus = 'active' | 'acknowledged' | 'resolved';

export interface IRtcInfraAlert extends Document {
  dedupeKey: string;
  title: string;
  severity: InfraAlertSeverity;
  service: string;
  metricValue: string;
  threshold: string;
  affectedWorker?: string;
  affectedSessions: number;
  recommendedAction: string;
  providerState: string;
  status: InfraAlertStatus;
  firstDetectedAt: Date;
  lastUpdatedAt: Date;
  acknowledgedAt?: Date | null;
  acknowledgedBy?: Types.ObjectId | null;
  resolvedAt?: Date | null;
  resolvedBy?: Types.ObjectId | null;
}

const RtcInfraAlertSchema = new Schema<IRtcInfraAlert>(
  {
    dedupeKey: { type: String, required: true, index: true },
    title: { type: String, required: true },
    severity: { type: String, enum: ['GREEN', 'YELLOW', 'ORANGE', 'RED'], required: true, index: true },
    service: { type: String, required: true },
    metricValue: { type: String, required: true },
    threshold: { type: String, required: true },
    affectedWorker: { type: String, default: '' },
    affectedSessions: { type: Number, default: 0 },
    recommendedAction: { type: String, required: true },
    providerState: { type: String, default: 'YARO_RTC' },
    status: { type: String, enum: ['active', 'acknowledged', 'resolved'], default: 'active', index: true },
    firstDetectedAt: { type: Date, default: Date.now },
    lastUpdatedAt: { type: Date, default: Date.now },
    acknowledgedAt: { type: Date, default: null },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

export const RtcInfraAlert = mongoose.model<IRtcInfraAlert>('RtcInfraAlert', RtcInfraAlertSchema);
