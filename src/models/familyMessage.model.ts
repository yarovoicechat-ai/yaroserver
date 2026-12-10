import mongoose, { Schema, Document } from 'mongoose';

export interface IFamilyLuckyBagClaim {
  user: mongoose.Types.ObjectId;
  userName: string;
  avatar?: string;
  amount: number;
  claimedAt: Date;
}

export interface IFamilyMessage extends Document {
  familyId: mongoose.Types.ObjectId;
  sender?: mongoose.Types.ObjectId | null;
  type: 'text' | 'image' | 'lucky_bag' | 'system';
  text?: string;
  mediaUrl?: string;
  luckyBag?: {
    totalCoins: number;
    remainingCoins: number;
    totalPackets: number;
    claims: IFamilyLuckyBagClaim[];
    expiresAt: Date;
  };
  createdAt: Date;
  updatedAt: Date;
}

const FamilyMessageSchema = new Schema<IFamilyMessage>(
  {
    familyId: { type: Schema.Types.ObjectId, ref: 'Family', required: true, index: true },
    sender: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    type: {
      type: String,
      enum: ['text', 'image', 'lucky_bag', 'system'],
      default: 'text',
    },
    text: { type: String, trim: true, default: '' },
    mediaUrl: { type: String, trim: true, default: '' },
    luckyBag: {
      totalCoins: { type: Number, default: 0 },
      remainingCoins: { type: Number, default: 0 },
      totalPackets: { type: Number, default: 0 },
      claims: [
        {
          user: { type: Schema.Types.ObjectId, ref: 'User' },
          userName: { type: String, default: 'Member' },
          avatar: { type: String, default: '' },
          amount: { type: Number, default: 0 },
          claimedAt: { type: Date, default: Date.now },
        },
      ],
      expiresAt: { type: Date },
    },
  },
  { timestamps: true }
);

FamilyMessageSchema.index({ familyId: 1, createdAt: -1 });

export const FamilyMessage =
  (mongoose.models.FamilyMessage as mongoose.Model<IFamilyMessage>) ||
  mongoose.model<IFamilyMessage>('FamilyMessage', FamilyMessageSchema);

export default FamilyMessage;
