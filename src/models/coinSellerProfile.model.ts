import mongoose, { Schema, Document } from 'mongoose';

export type SellerLevelType = 'Beginner Seller' | 'Standard Seller' | 'Senior Seller';

export interface IPaymentCountry {
  countryName: string;
  countryCode: string;
  dialCode: string;
  flag: string;
}

export interface ICoinSellerProfile extends Document {
  userId: number;
  userObjectId: mongoose.Types.ObjectId;
  sellerLevel: SellerLevelType;
  securityDeposit: number;
  paymentCountries: IPaymentCountry[];
  salesPriceImages: string[];
  whatsappCountryCode: string;
  whatsappNumber: string;
  quickMessages: string;
  giftCommissionRate: number;
  incomeRewardRate: number;
  giftBonusRate: number;
  maxCommissionRate: number;
  lastSaleAt?: Date;
  isActiveSeller: boolean;
  quitAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentCountrySchema = new Schema<IPaymentCountry>(
  {
    countryName: { type: String, required: true, trim: true },
    countryCode: { type: String, required: true, trim: true },
    dialCode: { type: String, default: '' },
    flag: { type: String, default: '' },
  },
  { _id: false }
);

const CoinSellerProfileSchema = new Schema<ICoinSellerProfile>(
  {
    userId: { type: Number, required: true, index: true },
    userObjectId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    sellerLevel: {
      type: String,
      enum: ['Beginner Seller', 'Standard Seller', 'Senior Seller'],
      default: 'Beginner Seller',
    },
    securityDeposit: { type: Number, default: 0, min: 0 },
    paymentCountries: {
      type: [PaymentCountrySchema],
      default: [],
      validate: {
        validator: (arr: IPaymentCountry[]) => !Array.isArray(arr) || arr.length <= 4,
        message: 'You can add up to 4 countries',
      },
    },
    salesPriceImages: { type: [String], default: [] },
    whatsappCountryCode: { type: String, default: '+91', trim: true },
    whatsappNumber: { type: String, default: '', trim: true, maxlength: 25 },
    quickMessages: { type: String, default: '', trim: true, maxlength: 100 },
    giftCommissionRate: { type: Number, default: 70, min: 0, max: 94.5 },
    incomeRewardRate: { type: Number, default: 4, min: 0, max: 20 },
    giftBonusRate: { type: Number, default: 0, min: 0, max: 15 },
    maxCommissionRate: { type: Number, default: 94.5 },
    lastSaleAt: { type: Date },
    isActiveSeller: { type: Boolean, default: true },
    quitAt: { type: Date },
  },
  { timestamps: true }
);

export const CoinSellerProfile = mongoose.model<ICoinSellerProfile>(
  'CoinSellerProfile',
  CoinSellerProfileSchema
);
