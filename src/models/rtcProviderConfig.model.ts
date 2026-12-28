import mongoose, { Schema, Document, Types } from 'mongoose';

export type RtcProviderType = 'AGORA' | 'YARO_RTC' | 'NONE';
export type RtcEnvironment = 'production' | 'staging';
export type RtcServiceScope = 'voiceCalls' | 'videoCalls' | 'voiceRooms' | 'liveStreaming';

export interface IAgoraHealthSnapshot {
  status: 'CONFIGURED' | 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'UNCONFIGURED';
  connectionStatus: string;
  appIdConfigured: boolean;
  appIdPreview?: string;
  tokenServiceStatus: string;
  lastCheckedAt: Date | null;
  latencyMs?: number;
  message?: string;
}

export interface IYaroRtcHealthSnapshot {
  status: 'CONFIGURED' | 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'UNCONFIGURED';
  configValid?: boolean;
  signalingReachable?: boolean;
  sfuControlHealthy?: boolean;
  udpMediaReady?: boolean;
  turnReachable?: boolean;
  endToEndReady?: boolean;
  signalingStatus: string;
  sfuStatus: string;
  mediaStatus: string;
  turnStatus: string;
  apiStatus?: string;
  databaseStatus?: string;
  redisStatus?: string;
  tokenServiceStatus?: string;
  transportTestStatus?: string;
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
        status: { type: String, enum: ['CONFIGURED', 'HEALTHY', 'DEGRADED', 'UNHEALTHY', 'UNCONFIGURED'], default: 'CONFIGURED' },
        connectionStatus: { type: String, default: 'Not Checked' },
        appIdConfigured: { type: Boolean, default: false },
        appIdPreview: { type: String, default: '' },
        tokenServiceStatus: { type: String, default: 'Not Checked' },
        lastCheckedAt: { type: Date, default: null },
        latencyMs: { type: Number, default: 0 },
        message: { type: String, default: '' },
      },
      yaroRtc: {
        status: { type: String, enum: ['CONFIGURED', 'HEALTHY', 'DEGRADED', 'UNHEALTHY', 'UNCONFIGURED'], default: 'UNCONFIGURED' },
        configValid: { type: Boolean, default: false },
        signalingReachable: { type: Boolean, default: false },
        sfuControlHealthy: { type: Boolean, default: false },
        udpMediaReady: { type: Boolean, default: false },
        turnReachable: { type: Boolean, default: false },
        endToEndReady: { type: Boolean, default: false },
        signalingStatus: { type: String, default: 'Not Configured' },
        sfuStatus: { type: String, default: 'Not Configured' },
        mediaStatus: { type: String, default: 'Not Configured' },
        turnStatus: { type: String, default: 'Not Configured' },
        apiStatus: { type: String, default: 'Not Checked' },
        databaseStatus: { type: String, default: 'Not Checked' },
        redisStatus: { type: String, default: 'Not Checked' },
        tokenServiceStatus: { type: String, default: 'Not Checked' },
        transportTestStatus: { type: String, default: 'Not Checked' },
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
