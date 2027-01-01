import mongoose, { Schema, Document } from 'mongoose';

export interface IRoom extends Document {
    title: string;
    channelName: string;
    ownerId: mongoose.Types.ObjectId;
    isLocked: boolean;
    category: string;
    roomType?: 'chat' | 'music' | 'dating' | 'gaming' | 'chill' | 'pk' | 'video';
    rtcProvider?: 'AGORA' | 'YARO_RTC';
    tags: string[];
    members: mongoose.Types.ObjectId[];
    coverImage?: string;
    about?: string;
    seatCount?: number;
    seatApplyMode?: 'free' | 'request';
    mode?: string;
    pinHash?: string;
    lockExpiresAt?: Date | null;
    isActive: boolean;
    isPinned?: boolean;
    pinnedOrder?: number;
    pinnedAt?: Date;
    isOfficialPinned?: boolean;
    officialPinnedAt?: Date;
    themeId?: string;
    themeAsset?: any;
    seatSkinId?: string;
    seatSkinAsset?: any;
    showSeatCharm?: boolean;
    admins?: string[];
    mutedUsers?: string[];
    mutedBy?: Record<string, 'official' | 'owner' | 'admin'>;
    isBanned?: boolean;
    bannedAt?: Date;
    bannedBy?: string;
    bannedByRole?: string;
    bannedBySpecialId?: string;
    banReason?: string;
    unbannedAt?: Date;
    unbannedBy?: string;
    uniqueId?: string;
    customDisplayId?: string;
    badgeUrl?: string;
    uniqueIdBadge?: any;
    isCustomId?: boolean;
    legacyId?: string;
    isArchived?: boolean;
    closedAt?: Date;
    closedReason?: string;
    createdAt: Date;
    updatedAt: Date;
}

const RoomSchema = new Schema<IRoom>({
    title: { type: String, required: true },
    channelName: { type: String, required: true, unique: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    isLocked: { type: Boolean, default: false },
    category: { type: String, default: 'General' },
    rtcProvider: { type: String, enum: ['AGORA', 'YARO_RTC'], default: undefined },
    roomType: {
        type: String,
        enum: ['chat', 'music', 'dating', 'gaming', 'chill', 'pk', 'video'],
        default: 'chat',
        index: true,
    },
    tags: [{ type: String }],
    members: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    coverImage: { type: String, default: '' },
    about: { type: String, default: '' },
    seatCount: { type: Number, default: 8 },
    seatApplyMode: { type: String, enum: ['free', 'request'], default: 'free' },
    mode: { type: String, default: 'Public' },
    pinHash: { type: String, select: false },
    lockExpiresAt: { type: Date, default: null, index: true },
    isActive: { type: Boolean, default: true },
    isPinned: { type: Boolean, default: false },
    pinnedOrder: { type: Number, default: 0 },
    pinnedAt: { type: Date },
    isOfficialPinned: { type: Boolean, default: false, index: true },
    officialPinnedAt: { type: Date },
    themeId: { type: String, default: 'theme_1' },
    themeAsset: { type: Schema.Types.Mixed, default: null },
    seatSkinId: { type: String, default: null },
    seatSkinAsset: { type: Schema.Types.Mixed, default: null },
    showSeatCharm: { type: Boolean, default: false },
    admins: { type: [String], default: [] },
    mutedUsers: { type: [String], default: [] },
    mutedBy: { type: Schema.Types.Mixed, default: {} },
    isBanned: { type: Boolean, default: false },
    bannedAt: { type: Date },
    bannedBy: { type: String, default: null },
    bannedByRole: { type: String, default: null },
    bannedBySpecialId: { type: String, default: null },
    banReason: { type: String, default: null },
    unbannedAt: { type: Date },
    unbannedBy: { type: String, default: null },
    uniqueId: { type: String, default: '' },
    customDisplayId: { type: String, default: '' },
    badgeUrl: { type: String, default: '' },
    uniqueIdBadge: { type: Schema.Types.Mixed, default: null },
    isCustomId: { type: Boolean, default: false, index: true },
    legacyId: { type: String, default: null, index: true },
    isArchived: { type: Boolean, default: false, index: true },
    closedAt: { type: Date, default: null },
    closedReason: { type: String, default: null },
}, { timestamps: true });

// A host owns one canonical room. A partial unique index retains historical
// archived records while preventing a second active room being created from
// a legacy user-ID route or a double tap/race during room creation.
RoomSchema.index(
    { ownerId: 1 },
    { unique: true, partialFilterExpression: { isArchived: { $ne: true } } }
);
RoomSchema.index({ category: 1, isActive: 1 });
RoomSchema.index({ isPinned: 1, pinnedOrder: 1 });
RoomSchema.index({ isBanned: 1 });

export const Room = mongoose.model<IRoom>('Room', RoomSchema);
