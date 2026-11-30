import mongoose, { Schema, Document } from 'mongoose';

export type HostInvitationStatus = 'INVITED' | 'PENDING_AGENCY_APPROVAL' | 'APPROVED' | 'REJECTED' | 'BANNED';

export interface IHostInvitation extends Document {
    agencyId: mongoose.Types.ObjectId;
    agencyCode: string;
    agencyName: string;
    agencyLogo?: string;
    hostUserId: number;
    hostObjectId: mongoose.Types.ObjectId;
    fullName?: string;
    whatsappNumber?: string;
    status: HostInvitationStatus;
    invitedBy: mongoose.Types.ObjectId;
    appliedAt?: Date;
    approvedAt?: Date;
    rejectedAt?: Date;
    bannedAt?: Date;
    rejectReason?: string;
    banReason?: string;
    createdAt: Date;
    updatedAt: Date;
}

const HostInvitationSchema = new Schema<IHostInvitation>({
    agencyId: { type: Schema.Types.ObjectId, ref: 'Agency', required: true, index: true },
    agencyCode: { type: String, default: '' },
    agencyName: { type: String, default: '' },
    agencyLogo: { type: String, default: '' },
    hostUserId: { type: Number, required: true, index: true },
    hostObjectId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    fullName: { type: String, default: '' },
    whatsappNumber: { type: String, default: '' },
    status: {
        type: String,
        enum: ['INVITED', 'PENDING_AGENCY_APPROVAL', 'APPROVED', 'REJECTED', 'BANNED'],
        default: 'INVITED',
        index: true
    },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    appliedAt: { type: Date },
    approvedAt: { type: Date },
    rejectedAt: { type: Date },
    bannedAt: { type: Date },
    rejectReason: { type: String, default: '' },
    banReason: { type: String, default: '' }
}, { timestamps: true });

HostInvitationSchema.index({ hostObjectId: 1, status: 1 });
HostInvitationSchema.index({ agencyId: 1, status: 1 });

export const HostInvitation = mongoose.model<IHostInvitation>('HostInvitation', HostInvitationSchema);
