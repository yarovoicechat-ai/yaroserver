import mongoose, { Schema, Document } from 'mongoose';

export type VolunteerTaskTab = 'basic' | 'advance';
export type VolunteerRewardType =
    | 'frame'
    | 'tag'
    | 'entry'
    | 'badge'
    | 'chat_bubble'
    | 'unique_id'
    | 'coins';

export interface IVolunteerRewardItem {
    rewardType: VolunteerRewardType;
    name: string;
    storeItemId?: mongoose.Types.ObjectId;
    previewUrl?: string;
    mediaUrl?: string;
    mediaFormat?: 'png' | 'gif' | 'svga' | 'webp' | 'jpg' | '';
    uniqueIdValue?: string;
    durationDays: number;
    quantity: number;
    autoEquip?: boolean;
}

export interface IEventVolunteerTask extends Document {
    tab: VolunteerTaskTab;
    level: number;
    title: string;
    description: string;
    requiredEvents: number;
    minCoinsPerEvent: number;
    minUniqueSenders: number;
    rewards: IVolunteerRewardItem[];
    isActive: boolean;
    sortOrder: number;
    createdAt: Date;
    updatedAt: Date;
}

const VolunteerRewardSchema = new Schema<IVolunteerRewardItem>(
    {
        rewardType: {
            type: String,
            enum: ['frame', 'tag', 'entry', 'badge', 'chat_bubble', 'unique_id', 'coins'],
            required: true,
        },
        name: { type: String, required: true, trim: true, maxlength: 120 },
        storeItemId: { type: Schema.Types.ObjectId, ref: 'StoreItem' },
        previewUrl: { type: String, default: '', trim: true },
        mediaUrl: { type: String, default: '', trim: true },
        mediaFormat: {
            type: String,
            enum: ['png', 'gif', 'svga', 'webp', 'jpg', ''],
            default: '',
        },
        uniqueIdValue: { type: String, default: '', trim: true },
        durationDays: { type: Number, default: 7, min: 0 },
        quantity: { type: Number, default: 1, min: 1 },
        autoEquip: { type: Boolean, default: false },
    },
    { _id: true }
);

const EventVolunteerTaskSchema = new Schema<IEventVolunteerTask>(
    {
        tab: { type: String, enum: ['basic', 'advance'], required: true, index: true },
        level: { type: Number, required: true, min: 1 },
        title: { type: String, required: true, trim: true, maxlength: 120 },
        description: { type: String, required: true, trim: true, maxlength: 500 },
        requiredEvents: { type: Number, required: true, min: 1, default: 1 },
        minCoinsPerEvent: { type: Number, required: true, min: 0, default: 300000 },
        minUniqueSenders: { type: Number, default: 0, min: 0 },
        rewards: { type: [VolunteerRewardSchema], default: [] },
        isActive: { type: Boolean, default: true, index: true },
        sortOrder: { type: Number, default: 0 },
    },
    { timestamps: true }
);

EventVolunteerTaskSchema.index({ tab: 1, sortOrder: 1, level: 1 });

export const EventVolunteerTask = mongoose.model<IEventVolunteerTask>(
    'EventVolunteerTask',
    EventVolunteerTaskSchema
);

export interface IEventVolunteerClaim extends Document {
    userId: mongoose.Types.ObjectId;
    taskId: mongoose.Types.ObjectId;
    tab: VolunteerTaskTab;
    periodKey: string;
    usedEventIds: mongoose.Types.ObjectId[];
    rewardsDelivered: any[];
    claimedAt: Date;
    createdAt: Date;
    updatedAt: Date;
}

const EventVolunteerClaimSchema = new Schema<IEventVolunteerClaim>(
    {
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
        taskId: { type: Schema.Types.ObjectId, ref: 'EventVolunteerTask', required: true, index: true },
        tab: { type: String, enum: ['basic', 'advance'], required: true },
        periodKey: { type: String, required: true, trim: true },
        usedEventIds: [{ type: Schema.Types.ObjectId, ref: 'RoomEvent' }],
        rewardsDelivered: { type: [Schema.Types.Mixed] as any, default: [] },
        claimedAt: { type: Date, default: Date.now },
    },
    { timestamps: true }
);

EventVolunteerClaimSchema.index({ userId: 1, taskId: 1, periodKey: 1 }, { unique: true });

export const EventVolunteerClaim = mongoose.model<IEventVolunteerClaim>(
    'EventVolunteerClaim',
    EventVolunteerClaimSchema
);
