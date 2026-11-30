import mongoose, { Schema, Document } from 'mongoose';

export interface ICommissionTier {
    target: number;
    percent: number;
}

export interface IAgencyDocument {
    type: string;
    url: string;
    name?: string;
}

export interface IAgency extends Document {
    name: string;
    code: string;
    ownerId: mongoose.Types.ObjectId;
    logo?: string;
    commissionRate: number;
    commissionTiers?: ICommissionTier[];
    documents?: IAgencyDocument[];
    bdId?: mongoose.Types.ObjectId;
    balance: number;
    status: 'active' | 'blocked';
    isDeleted?: boolean;
    bannedAt?: Date;
    bannedReason?: string;
    createdAt: Date;
    updatedAt: Date;
}

const AgencySchema = new Schema<IAgency>({
    name: { type: String, required: true },
    code: { type: String, required: true, unique: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    logo: { type: String, default: '' },
    commissionRate: { type: Number, required: true, default: 10 }, // Default Base Agency percentage
    commissionTiers: [{
        target: { type: Number, default: 0 },
        percent: { type: Number, default: 10 }
    }],
    documents: [{
        type: { type: String, default: 'ID_PROOF' },
        url: { type: String, default: '' },
        name: { type: String, default: '' }
    }],
    bdId: { type: Schema.Types.ObjectId, ref: 'User' },
    balance: { type: Number, default: 0 },
    status: { type: String, enum: ['active', 'blocked'], default: 'active' },
    isDeleted: { type: Boolean, default: false },
    bannedAt: { type: Date },
    bannedReason: { type: String, default: '' }
}, { timestamps: true });

AgencySchema.index({ ownerId: 1 });

export const Agency = mongoose.model<IAgency>('Agency', AgencySchema);
