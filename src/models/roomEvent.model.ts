import mongoose, { Schema, Document } from 'mongoose';

export interface IRoomEvent extends Document {
    roomId: mongoose.Types.ObjectId;
    channelName?: string;
    title: string;
    description: string;
    imageUrl?: string;
    startAt: Date;
    endAt?: Date;
    createdBy: mongoose.Types.ObjectId;
    subscribers: mongoose.Types.ObjectId[];
    status: 'upcoming' | 'live' | 'ended' | 'cancelled';
    createdAt: Date;
    updatedAt: Date;
}

const RoomEventSchema = new Schema<IRoomEvent>({
    roomId: { type: Schema.Types.ObjectId, ref: 'Room', required: true, index: true },
    channelName: { type: String, default: '' },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: '', trim: true, maxlength: 2000 },
    imageUrl: { type: String, default: '' },
    startAt: { type: Date, required: true, index: true },
    endAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    subscribers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    status: { type: String, enum: ['upcoming', 'live', 'ended', 'cancelled'], default: 'upcoming', index: true }
}, { timestamps: true });

RoomEventSchema.index({ roomId: 1, status: 1, startAt: 1 });

export const RoomEvent = mongoose.model<IRoomEvent>('RoomEvent', RoomEventSchema);
