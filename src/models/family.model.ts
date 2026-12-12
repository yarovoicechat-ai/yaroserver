import mongoose, { Schema, Document } from 'mongoose';

export interface IFamilyJoinRequest {
  _id?: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  message?: string;
  requestedAt: Date;
  status: 'pending' | 'accepted' | 'rejected';
}

export interface IFamilyInvitation {
  _id?: mongoose.Types.ObjectId;
  invitee: mongoose.Types.ObjectId;
  inviter: mongoose.Types.ObjectId;
  invitedAt: Date;
  status: 'pending' | 'accepted' | 'rejected';
}

export interface IFamilyContribution {
  user: mongoose.Types.ObjectId;
  exp: number;
  coins: number;
  updatedAt: Date;
}

export interface IFamilyChestClaim {
  user: mongoose.Types.ObjectId;
  date: string;
  tier: number;
}

export interface IFamilyMicClaim {
  user: mongoose.Types.ObjectId;
  date: string;
  expEarned: number;
}

export interface IFamily extends Document {
  name: string;
  badgeText: string;
  badgeColor?: string;
  avatar: string;
  cover?: string;
  notice?: string;
  slogan?: string;
  familyRoomId?: string;
  level: number; // 1..16
  exp: number;
  leader: mongoose.Types.ObjectId;
  coLeaders: mongoose.Types.ObjectId[];
  members: mongoose.Types.ObjectId[];
  memberCount: number;
  maxMembers: number;
  ranking: number;
  diamondsEarned: number;
  weeklyExp: number;
  weeklyCoins: number;
  lastWeekExp: number;
  lastWeekCoins: number;
  weekKey: string;
  memberContributions: IFamilyContribution[];
  weeklyContributions: IFamilyContribution[];
  lastWeekContributions: IFamilyContribution[];
  chestClaims: IFamilyChestClaim[];
  micClaims: IFamilyMicClaim[];
  isActive: boolean;
  approvalStatus: 'pending' | 'approved' | 'rejected';
  rejectionReason?: string;
  diamondsPaidForCreation: number;
  checkins: {
    user: mongoose.Types.ObjectId;
    date: string;
  }[];
  joinRequests: IFamilyJoinRequest[];
  invitations: IFamilyInvitation[];
  createdAt: Date;
  updatedAt: Date;
}

const FamilySchema = new Schema<IFamily>(
  {
    name: { type: String, required: true, trim: true, unique: true },
    badgeText: { type: String, required: true, trim: true, default: 'YARO' },
    badgeColor: { type: String, default: '#8B5CF6' },
    avatar: {
      type: String,
      default: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200',
    },
    cover: {
      type: String,
      default: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800',
    },
    notice: { type: String, default: 'Welcome to our Family! Let us conquer the leaderboards together.' },
    slogan: { type: String, default: 'United we rise, together we conquer!' },
    familyRoomId: { type: String, default: '' },
    level: { type: Number, default: 1, min: 1, max: 16 },
    exp: { type: Number, default: 0, min: 0 },
    leader: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    coLeaders: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    members: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    memberCount: { type: Number, default: 1 },
    maxMembers: { type: Number, default: 50 },
    ranking: { type: Number, default: 999 },
    diamondsEarned: { type: Number, default: 0 },
    weeklyExp: { type: Number, default: 0 },
    weeklyCoins: { type: Number, default: 0 },
    lastWeekExp: { type: Number, default: 0 },
    lastWeekCoins: { type: Number, default: 0 },
    weekKey: { type: String, default: '' },
    memberContributions: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        exp: { type: Number, default: 0 },
        coins: { type: Number, default: 0 },
        updatedAt: { type: Date, default: Date.now },
      },
    ],
    weeklyContributions: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        exp: { type: Number, default: 0 },
        coins: { type: Number, default: 0 },
        updatedAt: { type: Date, default: Date.now },
      },
    ],
    lastWeekContributions: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        exp: { type: Number, default: 0 },
        coins: { type: Number, default: 0 },
        updatedAt: { type: Date, default: Date.now },
      },
    ],
    chestClaims: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        date: { type: String },
        tier: { type: Number },
      },
    ],
    micClaims: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        date: { type: String },
        expEarned: { type: Number, default: 0 },
      },
    ],
    isActive: { type: Boolean, default: true, index: true },
    approvalStatus: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    rejectionReason: { type: String, default: '' },
    diamondsPaidForCreation: { type: Number, default: 500000 },
    checkins: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        date: { type: String }, // YYYY-MM-DD
      },
    ],
    joinRequests: [
      {
        user: { type: Schema.Types.ObjectId, ref: 'User' },
        message: { type: String, default: 'I would love to join your clan!' },
        requestedAt: { type: Date, default: Date.now },
        status: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
      },
    ],
    invitations: [
      {
        invitee: { type: Schema.Types.ObjectId, ref: 'User' },
        inviter: { type: Schema.Types.ObjectId, ref: 'User' },
        invitedAt: { type: Date, default: Date.now },
        status: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
      },
    ],
  },
  { timestamps: true }
);

FamilySchema.index({ approvalStatus: 1, ranking: 1, diamondsEarned: -1, level: -1 });

export const Family =
  (mongoose.models.Family as mongoose.Model<IFamily>) ||
  mongoose.model<IFamily>('Family', FamilySchema);

export default Family;
