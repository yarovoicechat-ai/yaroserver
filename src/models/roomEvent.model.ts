import mongoose, { Schema, Document } from 'mongoose';

export interface IRoomEvent extends Document {
    roomId: mongoose.Types.ObjectId;
    channelName?: string;
    title: string;
    description: string;
    tag?: string;
    imageUrl?: string;
    coinFee?: number;
    diamondFee?: number;
    totalCoinsSent: number;
    uniqueSenders: mongoose.Types.ObjectId[];
    startAt: Date;
    endAt?: Date;
    createdBy: mongoose.Types.ObjectId;
    subscribers: mongoose.Types.ObjectId[];
    status: 'in_review' | 'upcoming' | 'live' | 'ended' | 'cancelled' | 'rejected';
    rejectionReason?: string;
    reviewedBy?: mongoose.Types.ObjectId;
    reviewedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const RoomEventSchema = new Schema<IRoomEvent>({
    roomId: { type: Schema.Types.ObjectId, ref: 'Room', required: true, index: true },
    channelName: { type: String, default: '' },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: '', trim: true, maxlength: 2000 },
    tag: { type: String, default: '', trim: true, maxlength: 60 },
    imageUrl: { type: String, default: '' },
    coinFee: { type: Number, default: 50, min: 0 },
    diamondFee: { type: Number, default: 50, min: 0 },
    totalCoinsSent: { type: Number, default: 0, min: 0, index: true },
    uniqueSenders: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    startAt: { type: Date, required: true, index: true },
    endAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    subscribers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    status: {
        type: String,
        enum: ['in_review', 'upcoming', 'live', 'ended', 'cancelled', 'rejected'],
        default: 'in_review',
        index: true,
    },
    rejectionReason: { type: String, default: '' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
}, { timestamps: true });

RoomEventSchema.index({ roomId: 1, status: 1, startAt: 1 });
RoomEventSchema.index({ roomId: 1, status: 1, createdAt: -1 });
RoomEventSchema.index({ subscribers: 1, status: 1, startAt: 1 });
RoomEventSchema.index({ createdBy: 1, status: 1, createdAt: -1 });
RoomEventSchema.index({ createdBy: 1, createdAt: -1 });
RoomEventSchema.index({ createdBy: 1, createdAt: 1 });
// The admin review queue sorts across all rooms; keep that sort index-backed.
RoomEventSchema.index({ createdAt: -1 });
RoomEventSchema.index({ status: 1, createdAt: -1 });

export const RoomEvent = mongoose.model<IRoomEvent>('RoomEvent', RoomEventSchema);
