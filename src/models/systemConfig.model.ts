import mongoose, { Schema, Document } from 'mongoose';

export interface ISystemConfig extends Document {
  key: string;
  isFamilyEnabled: boolean;
  isCpEnabled: boolean;
  relationshipSettings?: {
    penalties: {
      cp: number;
      bestfriend: number;
      brother_sister: number;
    };
    maxSlots: {
      cp: number;
      bestfriend: number;
      brother_sister: number;
    };
  };
  isInviteEarnEnabled: boolean;
  isDailyTaskEnabled: boolean;
  isChangeAgencyEnabled: boolean;
  isBecomeAgencyEnabled: boolean;
  isOfflineCoinEnabled: boolean;
  storeCategories: string[];
  maintenanceMode: boolean;
  maintenanceMessage?: string;
  maintenanceResumeAt?: string | null;
  metadata?: Record<string, any>;
  defaultSeatMicImage?: string;
  defaultSeatLockImage?: string;
  defaultRoomThemeImage?: string;
  eventVolunteerThumbImage?: string;
  eventVolunteerHeroBgImage?: string;
  eventVolunteerBasicTaskBgImage?: string;
  seatMicOptions?: Array<{ id: string; name: string; url: string }>;
  seatLockOptions?: Array<{ id: string; name: string; url: string }>;
  roomThemeOptions?: Array<{ id: string; name: string; url: string }>;
  dailyCheckinRewards?: Array<{
    day: number;
    reward: number;
    rewardType?: string;
    label?: string;
    icon?: string;
    isBig?: boolean;
  }>;
  dailyTasksList?: Array<{
    id: string;
    title: string;
    desc?: string;
    day?: number;
    category?: string;
    type?: string;
    reward: number;
    target: number;
    isActive?: boolean;
  }>;
  updatedAt: Date;
  createdAt: Date;
}

const SystemConfigSchema = new Schema<ISystemConfig>(
  {
    key: { type: String, required: true, unique: true, default: 'global_config' },
    isFamilyEnabled: { type: Boolean, default: true },
    isCpEnabled: { type: Boolean, default: true },
    relationshipSettings: {
      type: {
        penalties: {
          cp: { type: Number, default: 50000 },
          bestfriend: { type: Number, default: 20000 },
          brother_sister: { type: Number, default: 20000 },
        },
        maxSlots: {
          cp: { type: Number, default: 1 },
          bestfriend: { type: Number, default: 3 },
          brother_sister: { type: Number, default: 5 },
        },
      },
      default: () => ({
        penalties: { cp: 50000, bestfriend: 20000, brother_sister: 20000 },
        maxSlots: { cp: 1, bestfriend: 3, brother_sister: 5 },
      }),
    },
    isInviteEarnEnabled: { type: Boolean, default: false },
    isDailyTaskEnabled: { type: Boolean, default: true },
    isChangeAgencyEnabled: { type: Boolean, default: true },
    isBecomeAgencyEnabled: { type: Boolean, default: true },
    isOfflineCoinEnabled: { type: Boolean, default: true },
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
        'Room Lock',
      ],
    },
    maintenanceMode: { type: Boolean, default: false },
    maintenanceMessage: {
      type: String,
      default: 'Yaro is currently undergoing scheduled maintenance. We will be back shortly!',
    },
    maintenanceResumeAt: { type: String, default: null },
    defaultSeatMicImage: { type: String, default: '' },
    defaultSeatLockImage: { type: String, default: '' },
    defaultRoomThemeImage: { type: String, default: '' },
    eventVolunteerThumbImage: { type: String, default: '' },
    eventVolunteerHeroBgImage: { type: String, default: '' },
    eventVolunteerBasicTaskBgImage: { type: String, default: '' },
    seatMicOptions: { type: Array, default: [] },
    seatLockOptions: { type: Array, default: [] },
    roomThemeOptions: { type: Array, default: [] },
    dailyCheckinRewards: {
      type: [
        {
          day: { type: Number, required: true },
          reward: { type: Number, required: true },
          rewardType: { type: String, default: 'coins' },
          label: { type: String, default: '' },
          icon: { type: String, default: 'coin' },
          isBig: { type: Boolean, default: false },
        },
      ],
      default: [
        { day: 1, reward: 50, rewardType: 'coins', label: 'Day 1', icon: 'coin', isBig: false },
        { day: 2, reward: 100, rewardType: 'coins', label: 'Day 2', icon: 'coin', isBig: false },
        { day: 3, reward: 150, rewardType: 'coins', label: 'Day 3', icon: 'gift', isBig: false },
        { day: 4, reward: 200, rewardType: 'coins', label: 'Day 4', icon: 'coin', isBig: false },
        { day: 5, reward: 300, rewardType: 'coins', label: 'Day 5', icon: 'star', isBig: false },
        { day: 6, reward: 400, rewardType: 'coins', label: 'Day 6', icon: 'coin', isBig: false },
        { day: 7, reward: 1000, rewardType: 'coins', label: 'Day 7', icon: 'crown', isBig: true },
      ],
    },
    dailyTasksList: {
      type: [
        {
          id: { type: String, required: true },
          title: { type: String, required: true },
          desc: { type: String, default: '' },
          day: { type: Number, default: 0 },
          category: { type: String, default: 'Daily' },
          type: { type: String, default: 'coins' },
          reward: { type: Number, default: 50 },
          target: { type: Number, default: 1 },
          isActive: { type: Boolean, default: true },
        },
      ],
      default: [
        { id: '1', title: 'Complete a 5-minute Live Stream', desc: 'Go live in a room for 5 minutes', day: 1, category: 'Daily', type: 'coins', reward: 150, target: 1, isActive: true },
        { id: '2', title: 'Gift 5 different hosts in a single day', desc: 'Send gifts to 5 unique hosts', day: 2, category: 'Daily', type: 'coins', reward: 250, target: 5, isActive: true },
        { id: '3', title: 'Stay on mic for 10 minutes', desc: 'Sit on room mic and talk', day: 3, category: 'Daily', type: 'coins', reward: 100, target: 10, isActive: true },
        { id: '4', title: 'Send 10 messages in room chat', desc: 'Chat actively in any voice room', day: 4, category: 'Daily', type: 'coins', reward: 80, target: 10, isActive: true },
        { id: '5', title: 'Follow 3 new friends', desc: 'Expand your social network', day: 5, category: 'Daily', type: 'coins', reward: 120, target: 3, isActive: true },
        { id: '6', title: 'Share room link with friends', desc: 'Invite friends to join room', day: 6, category: 'Daily', type: 'coins', reward: 200, target: 1, isActive: true },
        { id: '7', title: 'Login 7 consecutive days', desc: 'Claim all 7 days streak', day: 7, category: 'Weekly', type: 'coins', reward: 500, target: 7, isActive: true },
      ],
    },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

export const SystemConfig =
  (mongoose.models.SystemConfig as mongoose.Model<ISystemConfig>) ||
  mongoose.model<ISystemConfig>('SystemConfig', SystemConfigSchema);

export default SystemConfig;
