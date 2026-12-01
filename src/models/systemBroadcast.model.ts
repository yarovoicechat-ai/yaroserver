import mongoose, { Schema, Document } from 'mongoose';

export interface ISystemBroadcastAsset {
  assetId: mongoose.Types.ObjectId;
  uniqueId?: string;
  assetName: string;
  category: string;
  imageUrl?: string;
  durationDays: number;
  autoEquip: boolean;
}

export interface ISystemBroadcast extends Document {
  kind: 'message' | 'asset';
  title: string;
  message: string;
  notificationType: 'system' | 'promo' | 'event';
  targetType: string;
  targetRoles: string[];
  targetLabel: string;
  filters: {
    excludeBanned: boolean;
    excludeFake: boolean;
    onlineOnly: boolean;
  };
  sendInApp: boolean;
  sendPush: boolean;
  assets: ISystemBroadcastAsset[];
  stats: {
    totalTargeted: number;
    deliveredInApp: number;
    pushAttempted: number;
    pushSuccess: number;
    pushFailed: number;
    assetsGranted: number;
    failedCount: number;
  };
  status: 'processing' | 'completed' | 'failed';
  errorMessage?: string;
  sentBy?: mongoose.Types.ObjectId;
  sentByName: string;
  sentByRole: string;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SystemBroadcastAssetSchema = new Schema<ISystemBroadcastAsset>(
  {
    assetId: { type: Schema.Types.ObjectId, ref: 'StoreItem', required: true },
    uniqueId: { type: String, default: '' },
    assetName: { type: String, required: true },
    category: { type: String, required: true },
    imageUrl: { type: String, default: '' },
    durationDays: { type: Number, default: 30 },
    autoEquip: { type: Boolean, default: true },
  },
  { _id: false }
);

const SystemBroadcastSchema = new Schema<ISystemBroadcast>(
  {
    kind: { type: String, enum: ['message', 'asset'], required: true, index: true },
    title: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },
    notificationType: { type: String, enum: ['system', 'promo', 'event'], default: 'system' },
    targetType: { type: String, required: true, index: true },
    targetRoles: { type: [String], default: [] },
    targetLabel: { type: String, required: true },
    filters: {
      excludeBanned: { type: Boolean, default: true },
      excludeFake: { type: Boolean, default: true },
      onlineOnly: { type: Boolean, default: false },
    },
    sendInApp: { type: Boolean, default: true },
    sendPush: { type: Boolean, default: true },
    assets: { type: [SystemBroadcastAssetSchema], default: [] },
    stats: {
      totalTargeted: { type: Number, default: 0 },
      deliveredInApp: { type: Number, default: 0 },
      pushAttempted: { type: Number, default: 0 },
      pushSuccess: { type: Number, default: 0 },
      pushFailed: { type: Number, default: 0 },
      assetsGranted: { type: Number, default: 0 },
      failedCount: { type: Number, default: 0 },
    },
    status: {
      type: String,
      enum: ['processing', 'completed', 'failed'],
      default: 'processing',
      index: true,
    },
    errorMessage: { type: String, default: '' },
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sentByName: { type: String, default: 'Admin' },
    sentByRole: { type: String, default: 'owner' },
    completedAt: { type: Date },
  },
  { timestamps: true }
);

SystemBroadcastSchema.index({ createdAt: -1 });

export const SystemBroadcast = mongoose.model<ISystemBroadcast>(
  'SystemBroadcast',
  SystemBroadcastSchema
);
