import mongoose, { Schema, Document } from 'mongoose';

export interface ISystemConfig extends Document {
  key: string;
  isFamilyEnabled: boolean;
  isCpEnabled: boolean;
  isInviteEarnEnabled: boolean;
  isDailyTaskEnabled: boolean;
  storeCategories: string[];
  maintenanceMode: boolean;
  metadata?: Record<string, any>;
  defaultSeatMicImage?: string;
  defaultSeatLockImage?: string;
  defaultRoomThemeImage?: string;
  seatMicOptions?: Array<{ id: string; name: string; url: string }>;
  seatLockOptions?: Array<{ id: string; name: string; url: string }>;
  roomThemeOptions?: Array<{ id: string; name: string; url: string }>;
  updatedAt: Date;
  createdAt: Date;
}

const SystemConfigSchema = new Schema<ISystemConfig>(
  {
    key: { type: String, required: true, unique: true, default: 'global_config' },
    isFamilyEnabled: { type: Boolean, default: true },
    isCpEnabled: { type: Boolean, default: true },
    isInviteEarnEnabled: { type: Boolean, default: false },
    isDailyTaskEnabled: { type: Boolean, default: true },
    storeCategories: {
      type: [String],
      default: [
        'Unique ID',
        'Frames',
        'Chat Bubble',
        'Theme',
        'Tassel',
        'Entry',
        'Mic Wave',
        'Profile Card',
        'Room Card',
        'Profile Entry',
        'VIP',
        'King of Kings',
      ],
    },
    maintenanceMode: { type: Boolean, default: false },
    defaultSeatMicImage: { type: String, default: '' },
    defaultSeatLockImage: { type: String, default: '' },
    defaultRoomThemeImage: { type: String, default: '' },
    seatMicOptions: { type: Array, default: [] },
    seatLockOptions: { type: Array, default: [] },
    roomThemeOptions: { type: Array, default: [] },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

export const SystemConfig =
  (mongoose.models.SystemConfig as mongoose.Model<ISystemConfig>) ||
  mongoose.model<ISystemConfig>('SystemConfig', SystemConfigSchema);

export default SystemConfig;
