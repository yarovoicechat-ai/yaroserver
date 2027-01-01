import mongoose, { Schema, Document } from "mongoose";

export interface IDeletionRequest extends Document {
  userId: mongoose.Types.ObjectId;
  ticketId?: string;
  source?: 'in_app' | 'web';
  verificationMethod?: 'email_otp' | 'phone_otp' | 'in_app_auth' | 'manual_review';
  contactEmail?: string;
  yaroId?: string;
  meethiId?: string;
  name: string;
  role: string;
  phoneNumber?: string;
  originalEmail?: string;
  originalPhoneNumber?: string;
  originalGoogleId?: string;
  originalUserName?: string;
  originalImage?: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'recovered';
  recoveredAt?: Date;
  replacedUserId?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const deletionRequestSchema = new Schema<IDeletionRequest>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    ticketId: { type: String, required: false, unique: true, sparse: true, index: true },
    source: { type: String, enum: ['in_app', 'web'], default: 'in_app' },
    verificationMethod: {
      type: String,
      enum: ['email_otp', 'phone_otp', 'in_app_auth', 'manual_review'],
      default: 'in_app_auth',
    },
    contactEmail: { type: String, required: false },
    yaroId: { type: String, required: false },
    meethiId: { type: String, required: false },
    name: { type: String, required: true },
    role: { type: String, required: true },
    phoneNumber: { type: String },
    originalEmail: { type: String },
    originalPhoneNumber: { type: String },
    originalGoogleId: { type: String },
    originalUserName: { type: String },
    originalImage: { type: String },
    reason: { type: String, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'recovered'], default: 'pending' },
    recoveredAt: { type: Date },
    replacedUserId: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default mongoose.model<IDeletionRequest>("DeletionRequest", deletionRequestSchema);
