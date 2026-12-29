import mongoose, { Schema, Document } from 'mongoose';

export type RtcUsageSessionType = 'voiceRoom' | 'liveStream';
export type RtcUsageRole = 'host' | 'participant' | 'broadcaster' | 'viewer';

export interface IRtcUsageRecord extends Document {
  sessionType: RtcUsageSessionType;
  sessionId: string;
  roomId: string;
  roomName?: string;
  hostUserId?: string;
  userId: string;
  role: RtcUsageRole;
  provider: 'YARO_RTC' | 'AGORA';
  joinedAt: Date;
  leftAt?: Date | null;
  durationSeconds: number;
  reconnectCount: number;
  status: 'active' | 'ended';
}

const RtcUsageRecordSchema = new Schema<IRtcUsageRecord>(
  {
    sessionType: { type: String, enum: ['voiceRoom', 'liveStream'], required: true, index: true },
    sessionId: { type: String, required: true, index: true },
    roomId: { type: String, required: true, index: true },
    roomName: { type: String, default: '' },
    hostUserId: { type: String, default: '' },
    userId: { type: String, required: true, index: true },
    role: { type: String, enum: ['host', 'participant', 'broadcaster', 'viewer'], required: true },
    provider: { type: String, enum: ['YARO_RTC', 'AGORA'], required: true, index: true },
    joinedAt: { type: Date, required: true, default: Date.now, index: true },
    leftAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
    reconnectCount: { type: Number, default: 0 },
    status: { type: String, enum: ['active', 'ended'], default: 'active', index: true },
  },
  { timestamps: true }
);

RtcUsageRecordSchema.index({ sessionId: 1, userId: 1, status: 1 });

export const RtcUsageRecord = mongoose.model<IRtcUsageRecord>('RtcUsageRecord', RtcUsageRecordSchema);
