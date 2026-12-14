import mongoose, { Schema, Document } from 'mongoose';

export type RelationType = 'cp' | 'bestfriend' | 'brother_sister';

export interface ICouple extends Document {
  user1: mongoose.Types.ObjectId;
  user2: mongoose.Types.ObjectId;
  relationType: RelationType;
  ringName: string;
  ringImage: string;
  ringTier?: number;
  intimacyScore: number;
  totalGiftCoins?: number;
  cpLevel: number;
  status: 'active' | 'broken';
  anniversaryDate: Date;
  cpTitle: string;
  lastCheckinDate?: Date;
  brokenBy?: mongoose.Types.ObjectId;
  brokenAt?: Date;
  penaltyPaid?: number;
  loveWall: {
    sender: mongoose.Types.ObjectId;
    text: string;
    createdAt: Date;
  }[];
  createdAt: Date;
  updatedAt: Date;
}

const CoupleSchema = new Schema<ICouple>(
  {
    user1: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    user2: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    relationType: {
      type: String,
      enum: ['cp', 'bestfriend', 'brother_sister'],
      default: 'cp',
      index: true,
    },
    ringName: { type: String, default: 'Diamond Promise Ring' },
    ringImage: {
      type: String,
      default: '',
    },
    ringTier: { type: Number, default: 1 },
    intimacyScore: { type: Number, default: 0, min: 0 },
    totalGiftCoins: { type: Number, default: 0, min: 0 },
    cpLevel: { type: Number, default: 1, min: 1 },
    status: { type: String, enum: ['active', 'broken'], default: 'active', index: true },
    anniversaryDate: { type: Date, default: Date.now },
    cpTitle: { type: String, default: 'Eternal Soulmates' },
    lastCheckinDate: { type: Date },
    brokenBy: { type: Schema.Types.ObjectId, ref: 'User' },
    brokenAt: { type: Date },
    penaltyPaid: { type: Number, default: 0 },
    loveWall: [
      {
        sender: { type: Schema.Types.ObjectId, ref: 'User' },
        text: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

CoupleSchema.index({ user1: 1, user2: 1, relationType: 1, status: 1 });

export const Couple =
  (mongoose.models.Couple as mongoose.Model<ICouple>) ||
  mongoose.model<ICouple>('Couple', CoupleSchema);

export interface ICoupleProposal extends Document {
  sender: mongoose.Types.ObjectId;
  receiver: mongoose.Types.ObjectId;
  relationType: RelationType;
  ringName: string;
  ringImage: string;
  message: string;
  status: 'pending' | 'accepted' | 'declined';
  createdAt: Date;
  updatedAt: Date;
}

const CoupleProposalSchema = new Schema<ICoupleProposal>(
  {
    sender: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    receiver: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    relationType: {
      type: String,
      enum: ['cp', 'bestfriend', 'brother_sister'],
      default: 'cp',
      index: true,
    },
    ringName: { type: String, default: 'Diamond Promise Ring' },
    ringImage: {
      type: String,
      default: '',
    },
    message: { type: String, default: 'Will you bond with me on Yaro?' },
    status: { type: String, enum: ['pending', 'accepted', 'declined'], default: 'pending', index: true },
  },
  { timestamps: true }
);

CoupleProposalSchema.index({ receiver: 1, status: 1 });

export const CoupleProposal =
  (mongoose.models.CoupleProposal as mongoose.Model<ICoupleProposal>) ||
  mongoose.model<ICoupleProposal>('CoupleProposal', CoupleProposalSchema);

export default Couple;
