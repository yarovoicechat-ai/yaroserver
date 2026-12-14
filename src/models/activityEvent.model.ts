import mongoose, { Document, Schema } from "mongoose";

export type ActivityEventAudience = "all" | "users" | "hosts" | "verified";
export type ActivityEventStatus = "draft" | "published" | "closed";
export type ActivityEventType = "standard" | "winter" | "christmas";

export interface IActivityEventTopReward {
  rank: number;
  title: string;
  coins: number;
  rewardText: string;
  badge?: string;
}

export interface IActivityEvent extends Document {
  title: string;
  description: string;
  eventType: ActivityEventType;
  audience: ActivityEventAudience;
  rewardCoins: number;
  imageUrl?: string;
  roomImageUrl?: string;
  actionUrl?: string;
  priority: number;
  isActive: boolean;
  isHidden: boolean;
  topRewards: IActivityEventTopReward[];
  startAt: Date;
  endAt?: Date;
  status: ActivityEventStatus;
  createdBy: mongoose.Types.ObjectId;
  publishedAt?: Date;
  closedAt?: Date;
  recipientCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const activityEventSchema = new Schema<IActivityEvent>(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: "", trim: true, maxlength: 2000 },
    eventType: {
      type: String,
      enum: ["standard", "winter", "christmas"],
      default: "standard",
      index: true,
    },
    audience: {
      type: String,
      enum: ["all", "users", "hosts", "verified"],
      default: "all",
    },
    rewardCoins: { type: Number, default: 0, min: 0 },
    imageUrl: { type: String, trim: true },
    roomImageUrl: { type: String, trim: true, default: "" },
    actionUrl: { type: String, trim: true },
    priority: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    isHidden: { type: Boolean, default: false, index: true },
    topRewards: {
      type: [
        {
          rank: { type: Number, required: true },
          title: { type: String, default: "" },
          coins: { type: Number, default: 0 },
          rewardText: { type: String, default: "" },
          badge: { type: String, default: "" },
        },
      ],
      default: [],
    },
    startAt: { type: Date, required: true },
    endAt: { type: Date },
    status: {
      type: String,
      enum: ["draft", "published", "closed"],
      default: "draft",
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    publishedAt: { type: Date },
    closedAt: { type: Date },
    recipientCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

activityEventSchema.index({ status: 1, isActive: 1, priority: -1, createdAt: -1 });
activityEventSchema.index({ status: 1, startAt: -1 });
activityEventSchema.index({ createdAt: -1 });

export const ActivityEvent = mongoose.model<IActivityEvent>(
  "ActivityEvent",
  activityEventSchema
);
