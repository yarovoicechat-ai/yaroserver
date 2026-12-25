import mongoose, { Schema, Document, Types } from 'mongoose';

export type RtcProviderType = 'AGORA' | 'YARO_RTC' | 'NONE';
export type RtcEnvironment = 'production' | 'staging';
export type RtcServiceScope = 'voiceCalls' | 'videoCalls' | 'voiceRooms' | 'liveStreaming';

export interface IAgoraHealthSnapshot {
  status: 'HEALTHY' | 'DEGRADED' | 'UNCONFIGURED' | 'UNKNOWN';
  connectionStatus: string;
  appIdConfigured: boolean;
  appIdPreview?: string;
  tokenServiceStatus: string;
  lastCheckedAt: Date | null;
  latencyMs?: number;
  message?: string;
}

export interface IYaroRtcHealthSnapshot {
  status: 'HEALTHY' | 'DEGRADED' | 'UNCONFIGURED' | 'UNREACHABLE' | 'UNKNOWN';
  signalingStatus: string;
  sfuStatus: string;
  mediaStatus: string;
  turnStatus: string;
  lastCheckedAt: Date | null;
  latencyMs?: number;
  message?: string;
}

export interface IRtcProviderConfig extends Document {
  environment: RtcEnvironment;
  activeProvider: RtcProviderType;
  agoraEnabled: boolean;
  yaroRtcEnabled: boolean;
  perServiceEnabled: boolean;
  serviceScopes: {
    voiceCalls: RtcProviderType;
    videoCalls: RtcProviderType;
    voiceRooms: RtcProviderType;
    liveStreaming: RtcProviderType;
  };
  health: {
    agora: IAgoraHealthSnapshot;
    yaroRtc: IYaroRtcHealthSnapshot;
  };
  version: number;
  lastSwitchedAt: Date | null;
  lastSwitchedBy: Types.ObjectId | null;
  lastSwitchReason: string;
  createdAt: Date;
  updatedAt: Date;
}

const RtcProviderConfigSchema = new Schema<IRtcProviderConfig>(
  {
    environment: {
      type: String,
      enum: ['production', 'staging'],
      default: 'production',
      unique: true,
      index: true,
    },
    activeProvider: {
      type: String,
      enum: ['AGORA', 'YARO_RTC', 'NONE'],
      default: 'AGORA',
      required: true,
    },
    agoraEnabled: {
      type: Boolean,
      default: true,
      required: true,
    },
    yaroRtcEnabled: {
      type: Boolean,
      default: false,
      required: true,
    },
    perServiceEnabled: {
      type: Boolean,
      default: false,
    },
    serviceScopes: {
      voiceCalls: { type: String, enum: ['AGORA', 'YARO_RTC', 'NONE'], default: 'AGORA' },
      videoCalls: { type: String, enum: ['AGORA', 'YARO_RTC', 'NONE'], default: 'AGORA' },
      voiceRooms: { type: String, enum: ['AGORA', 'YARO_RTC', 'NONE'], default: 'AGORA' },
      liveStreaming: { type: String, enum: ['AGORA', 'YARO_RTC', 'NONE'], default: 'AGORA' },
    },
    health: {
      agora: {
        status: { type: String, enum: ['HEALTHY', 'DEGRADED', 'UNCONFIGURED', 'UNKNOWN'], default: 'UNKNOWN' },
        connectionStatus: { type: String, default: 'Unknown' },
        appIdConfigured: { type: Boolean, default: false },
        appIdPreview: { type: String, default: '' },
        tokenServiceStatus: { type: String, default: 'Unknown' },
        lastCheckedAt: { type: Date, default: null },
        latencyMs: { type: Number, default: 0 },
        message: { type: String, default: '' },
      },
      yaroRtc: {
        status: { type: String, enum: ['HEALTHY', 'DEGRADED', 'UNCONFIGURED', 'UNREACHABLE', 'UNKNOWN'], default: 'UNKNOWN' },
        signalingStatus: { type: String, default: 'Unknown' },
        sfuStatus: { type: String, default: 'Unknown' },
        mediaStatus: { type: String, default: 'Unknown' },
        turnStatus: { type: String, default: 'Unknown' },
        lastCheckedAt: { type: Date, default: null },
        latencyMs: { type: Number, default: 0 },
        message: { type: String, default: '' },
      },
    },
    version: { type: Number, default: 1 },
    lastSwitchedAt: { type: Date, default: null },
    lastSwitchedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastSwitchReason: { type: String, default: 'Initial default configuration' },
  },
  { timestamps: true }
);

// Hard database-level mutual exclusion invariant
RtcProviderConfigSchema.pre('validate', function (next) {
  if (this.agoraEnabled && this.yaroRtcEnabled) {
    return next(new Error('MUTUAL_EXCLUSION_VIOLATION: AGORA and YARO_RTC cannot be active simultaneously.'));
  }
  if (this.activeProvider === 'AGORA' && (!this.agoraEnabled || this.yaroRtcEnabled)) {
    return next(new Error('MUTUAL_EXCLUSION_VIOLATION: activeProvider AGORA requires agoraEnabled=true and yaroRtcEnabled=false.'));
  }
  if (this.activeProvider === 'YARO_RTC' && (!this.yaroRtcEnabled || this.agoraEnabled)) {
    return next(new Error('MUTUAL_EXCLUSION_VIOLATION: activeProvider YARO_RTC requires yaroRtcEnabled=true and agoraEnabled=false.'));
  }
  if (this.activeProvider === 'NONE' && (this.agoraEnabled || this.yaroRtcEnabled)) {
    return next(new Error('MUTUAL_EXCLUSION_VIOLATION: activeProvider NONE requires both providers disabled.'));
  }
  next();
});

export const RtcProviderConfig = mongoose.model<IRtcProviderConfig>('RtcProviderConfig', RtcProviderConfigSchema);
