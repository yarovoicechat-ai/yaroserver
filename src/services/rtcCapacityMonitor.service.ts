import fs from 'fs';
import os from 'os';
import mongoose, { Types } from 'mongoose';
import { RtcEnvironment } from '../models/rtcProviderConfig.model';
import { InfraAlertSeverity, RtcInfraAlert } from '../models/rtcInfraAlert.model';
import { RtcProviderService } from './rtcProvider.service';

export interface InfraThresholds {
  cpuWarning: number;
  cpuCritical: number;
  ramWarning: number;
  ramCritical: number;
  diskWarning: number;
  diskCritical: number;
}

export const DEFAULT_INFRA_THRESHOLDS: InfraThresholds = {
  cpuWarning: Number(process.env.RTC_CPU_WARN_PCT || 75),
  cpuCritical: Number(process.env.RTC_CPU_CRIT_PCT || 90),
  ramWarning: Number(process.env.RTC_RAM_WARN_PCT || 80),
  ramCritical: Number(process.env.RTC_RAM_CRIT_PCT || 90),
  diskWarning: Number(process.env.RTC_DISK_WARN_PCT || 80),
  diskCritical: Number(process.env.RTC_DISK_CRIT_PCT || 90),
};

export interface InfraMetricsInput {
  cpuPercent: number;
  ramPercent: number;
  diskPercent: number;
  sfuStatus?: string;
  turnStatus?: string;
  apiStatus?: string;
  databaseStatus?: string;
  redisStatus?: string;
  activeSessions?: number;
}

export interface EvaluatedAlertCandidate {
  dedupeKey: string;
  title: string;
  severity: InfraAlertSeverity;
  service: string;
  metricValue: string;
  threshold: string;
  affectedWorker?: string;
  recommendedAction: string;
}

const SEVERITY_RANK: Record<InfraAlertSeverity, number> = {
  GREEN: 0,
  YELLOW: 1,
  ORANGE: 2,
  RED: 3,
};

export class RtcCapacityMonitorService {
  static evaluateMetrics(
    metrics: InfraMetricsInput,
    thresholds: InfraThresholds = DEFAULT_INFRA_THRESHOLDS
  ): EvaluatedAlertCandidate[] {
    const alerts: EvaluatedAlertCandidate[] = [];

    if (metrics.cpuPercent >= thresholds.cpuCritical) {
      alerts.push({
        dedupeKey: 'host:cpu',
        title: `Host CPU utilization reached ${metrics.cpuPercent.toFixed(1)}% (Critical)`,
        severity: 'RED',
        service: 'Host CPU / Node Runtime',
        metricValue: `${metrics.cpuPercent.toFixed(1)}%`,
        threshold: `>= ${thresholds.cpuCritical}%`,
        recommendedAction: 'Scale SFU/API capacity or add media nodes; preserve active healthy sessions.',
      });
    } else if (metrics.cpuPercent >= thresholds.cpuWarning) {
      alerts.push({
        dedupeKey: 'host:cpu',
        title: `Yaro RTC CPU utilization reached ${metrics.cpuPercent.toFixed(1)}%`,
        severity: 'YELLOW',
        service: 'Host CPU / Node Runtime',
        metricValue: `${metrics.cpuPercent.toFixed(1)}%`,
        threshold: `>= ${thresholds.cpuWarning}%`,
        recommendedAction: 'Monitor sustained load and prepare additional SFU workers.',
      });
    }

    if (metrics.ramPercent >= thresholds.ramCritical) {
      alerts.push({
        dedupeKey: 'host:ram',
        title: `Host RAM utilization reached ${metrics.ramPercent.toFixed(1)}% (Critical)`,
        severity: 'RED',
        service: 'Host Memory',
        metricValue: `${metrics.ramPercent.toFixed(1)}%`,
        threshold: `>= ${thresholds.ramCritical}%`,
        recommendedAction: 'Inspect memory pressure and scale VPS RAM before OOM.',
      });
    } else if (metrics.ramPercent >= thresholds.ramWarning) {
      alerts.push({
        dedupeKey: 'host:ram',
        title: `Host RAM utilization reached ${metrics.ramPercent.toFixed(1)}%`,
        severity: 'YELLOW',
        service: 'Host Memory',
        metricValue: `${metrics.ramPercent.toFixed(1)}%`,
        threshold: `>= ${thresholds.ramWarning}%`,
        recommendedAction: 'Watch memory headroom across YaroServer and Mediasoup workers.',
      });
    }

    if (metrics.diskPercent >= thresholds.diskCritical) {
      alerts.push({
        dedupeKey: 'host:disk',
        title: `Available disk space is below critical threshold (${metrics.diskPercent.toFixed(1)}% used)`,
        severity: 'RED',
        service: 'Host Storage',
        metricValue: `${metrics.diskPercent.toFixed(1)}%`,
        threshold: `>= ${thresholds.diskCritical}%`,
        recommendedAction: 'Rotate logs/backups immediately or expand VPS storage.',
      });
    } else if (metrics.diskPercent >= thresholds.diskWarning) {
      alerts.push({
        dedupeKey: 'host:disk',
        title: `Disk usage reached ${metrics.diskPercent.toFixed(1)}%`,
        severity: 'YELLOW',
        service: 'Host Storage',
        metricValue: `${metrics.diskPercent.toFixed(1)}%`,
        threshold: `>= ${thresholds.diskWarning}%`,
        recommendedAction: 'Clean old deployment archives and monitor disk growth.',
      });
    }

    if (metrics.sfuStatus && /fail|unreachable|error|down/i.test(metrics.sfuStatus)) {
      alerts.push({
        dedupeKey: 'rtc:sfu',
        title: `Yaro RTC SFU Worker degradation: ${metrics.sfuStatus}`,
        severity: 'RED',
        service: 'Mediasoup SFU Workers',
        metricValue: metrics.sfuStatus,
        threshold: 'Operational',
        affectedWorker: 'sfu-workers',
        recommendedAction: 'Verify signaling/SFU workers; automatic Agora emergency backup protects new sessions.',
      });
    }

    if (metrics.turnStatus && /fail|unreachable|error|down/i.test(metrics.turnStatus)) {
      alerts.push({
        dedupeKey: 'rtc:turn',
        title: `TURN server failure detected: ${metrics.turnStatus}`,
        severity: 'ORANGE',
        service: 'TURN Relay Server',
        metricValue: metrics.turnStatus,
        threshold: 'Reachable',
        recommendedAction: 'Check coturn process and UDP relay ports; NAT-restricted users may fail ICE.',
      });
    }

    if (metrics.databaseStatus && /down|fail|unreachable/i.test(metrics.databaseStatus)) {
      alerts.push({
        dedupeKey: 'dep:mongodb',
        title: `MongoDB connectivity issue: ${metrics.databaseStatus}`,
        severity: 'RED',
        service: 'MongoDB',
        metricValue: metrics.databaseStatus,
        threshold: 'Up',
        recommendedAction: 'Inspect MongoDB Atlas/cluster connectivity immediately.',
      });
    }

    if (metrics.redisStatus && /down|fail|unreachable/i.test(metrics.redisStatus)) {
      alerts.push({
        dedupeKey: 'dep:redis',
        title: `Redis connectivity issue: ${metrics.redisStatus}`,
        severity: 'RED',
        service: 'Redis State',
        metricValue: metrics.redisStatus,
        threshold: 'Up',
        recommendedAction: 'Inspect Redis server health and memory limits.',
      });
    }

    return alerts;
  }

  static async collectSnapshot(environment: RtcEnvironment = 'production') {
    const totalMemMb = Math.round(os.totalmem() / 1024 / 1024);
    const freeMemMb = Math.round(os.freemem() / 1024 / 1024);
    const usedMemMb = Math.max(0, totalMemMb - freeMemMb);
    const ramPercent = totalMemMb > 0 ? Number(((usedMemMb / totalMemMb) * 100).toFixed(1)) : 0;
    const cpuCount = Math.max(1, os.cpus().length);
    const loadAvg1m = Number((os.loadavg()[0] || 0).toFixed(2));
    const cpuPercent = Number(Math.min(100, (loadAvg1m / cpuCount) * 100).toFixed(1));

    let diskPercent = 0;
    let diskFreeGb = 0;
    try {
      const stat = (fs as any).statfsSync?.(process.cwd());
      if (stat && stat.blocks > 0) {
        const total = stat.blocks * stat.bsize;
        const avail = stat.bavail * stat.bsize;
        diskFreeGb = Number((avail / 1024 / 1024 / 1024).toFixed(1));
        diskPercent = Number((((total - avail) / total) * 100).toFixed(1));
      }
    } catch {
      diskPercent = 0;
    }

    let mongoLatencyMs = 0;
    let mongoUp = false;
    try {
      const t0 = Date.now();
      if (mongoose.connection?.readyState === 1 && mongoose.connection.db) {
        await mongoose.connection.db.admin().ping();
        mongoUp = true;
        mongoLatencyMs = Date.now() - t0;
      }
    } catch {
      mongoUp = false;
    }

    let redisLatencyMs = 0;
    let redisUp = false;
    try {
      const t0 = Date.now();
      if (mongoose.connection?.readyState === 1) {
        const { default: redis } = await import('../configs/redisConfig');
        if (redis && typeof (redis as any).ping === 'function') {
          await (redis as any).ping();
          redisUp = true;
          redisLatencyMs = Date.now() - t0;
        }
      }
    } catch {
      redisUp = false;
    }

    const config = await RtcProviderService.getOrCreateConfig(environment);
    const circuit = RtcProviderService.getCircuitSnapshot(environment);

    let activeVoiceRooms = 0;
    let activeLiveStreams = 0;
    try {
      if (mongoose.connection?.readyState === 1) {
        const { Room } = await import('../models/room.model');
        const liveBroadcastMod: any = await import('../models/liveBroadcast.model');
        const LiveBroadcast = liveBroadcastMod.LiveBroadcast || liveBroadcastMod.default;
        [activeVoiceRooms, activeLiveStreams] = await Promise.all([
          Room.countDocuments({ isActive: true }).catch(() => 0),
          LiveBroadcast?.countDocuments ? LiveBroadcast.countDocuments({ status: 'live' }).catch(() => 0) : 0,
        ]);
      }
    } catch {
      // Non-fatal
    }

    return {
      environment,
      collectedAt: new Date().toISOString(),
      host: {
        cpuCount,
        loadAvg1m,
        cpuPercent,
        totalMemMb,
        usedMemMb,
        freeMemMb,
        ramPercent,
        diskPercent,
        diskFreeGb,
        uptimeSeconds: Math.round(os.uptime()),
        processRssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      },
      dependencies: {
        mongodb: { up: mongoUp, latencyMs: mongoLatencyMs },
        redis: { up: redisUp, latencyMs: redisLatencyMs },
      },
      rtc: {
        voiceRoomsProvider: config.perServiceEnabled ? config.serviceScopes?.voiceRooms : config.activeProvider,
        liveStreamingProvider: config.perServiceEnabled ? config.serviceScopes?.liveStreaming : config.activeProvider,
        agoraBackupHealthy: config.health?.agora?.status === 'HEALTHY',
        yaroRtcHealth: config.health?.yaroRtc,
        circuitBreaker: circuit,
      },
      usage: {
        activeVoiceRooms,
        activeLiveStreams,
        quotaPolicy: 'UNLIMITED_OWNER_PRODUCTION',
      },
    };
  }

  static async evaluateAndPersist(environment: RtcEnvironment = 'production', override?: Partial<InfraMetricsInput>) {
    const snapshot = await this.collectSnapshot(environment);
    const metrics: InfraMetricsInput = {
      cpuPercent: override?.cpuPercent ?? snapshot.host.cpuPercent,
      ramPercent: override?.ramPercent ?? snapshot.host.ramPercent,
      diskPercent: override?.diskPercent ?? snapshot.host.diskPercent,
      sfuStatus: override?.sfuStatus ?? snapshot.rtc.yaroRtcHealth?.sfuStatus,
      turnStatus: override?.turnStatus ?? snapshot.rtc.yaroRtcHealth?.turnStatus,
      databaseStatus: override?.databaseStatus ?? (snapshot.dependencies.mongodb.up ? 'Up' : 'Down'),
      redisStatus: override?.redisStatus ?? (snapshot.dependencies.redis.up ? 'Up' : 'Down'),
      activeSessions: override?.activeSessions ?? snapshot.usage.activeVoiceRooms + snapshot.usage.activeLiveStreams,
    };

    const candidates = this.evaluateMetrics(metrics);
    const activeKeys = new Set(candidates.map((c) => c.dedupeKey));
    const providerState = String(snapshot.rtc.voiceRoomsProvider || 'YARO_RTC');

    if (mongoose.connection?.readyState === 1) {
      for (const cand of candidates) {
        const existing = await RtcInfraAlert.findOne({
          dedupeKey: cand.dedupeKey,
          status: { $in: ['active', 'acknowledged'] },
        });
        if (existing) {
          const escalated = SEVERITY_RANK[cand.severity] > SEVERITY_RANK[existing.severity];
          existing.title = cand.title;
          existing.metricValue = cand.metricValue;
          existing.threshold = cand.threshold;
          existing.affectedSessions = metrics.activeSessions || 0;
          existing.providerState = providerState;
          existing.lastUpdatedAt = new Date();
          if (escalated) {
            existing.severity = cand.severity;
            existing.status = 'active';
          }
          await existing.save();
        } else {
          await RtcInfraAlert.create({
            ...cand,
            affectedSessions: metrics.activeSessions || 0,
            providerState,
            status: 'active',
            firstDetectedAt: new Date(),
            lastUpdatedAt: new Date(),
          });
        }
      }

      // Resolve alerts whose condition has cleared
      await RtcInfraAlert.updateMany(
        {
          status: { $in: ['active', 'acknowledged'] },
          dedupeKey: { $nin: Array.from(activeKeys) },
        },
        {
          $set: { status: 'resolved', resolvedAt: new Date(), lastUpdatedAt: new Date() },
        }
      );
    }

    const activeAlerts =
      mongoose.connection?.readyState === 1
        ? await RtcInfraAlert.find({ status: { $in: ['active', 'acknowledged'] } })
            .sort({ severity: -1, lastUpdatedAt: -1 })
            .limit(50)
            .lean()
        : candidates.map((c, idx) => ({ _id: `sim_${idx}`, ...c, status: 'active', firstDetectedAt: new Date(), lastUpdatedAt: new Date() }));

    const criticalCount = activeAlerts.filter((a: any) => a.severity === 'RED').length;
    const warningCount = activeAlerts.filter((a: any) => a.severity === 'YELLOW' || a.severity === 'ORANGE').length;

    return {
      snapshot,
      activeAlerts,
      counts: {
        critical: criticalCount,
        warning: warningCount,
        healthy: criticalCount === 0 && warningCount === 0 ? 1 : 0,
      },
      overallSeverity: criticalCount > 0 ? 'RED' : warningCount > 0 ? 'YELLOW' : 'GREEN',
    };
  }

  static async acknowledgeAlert(alertId: string, adminId: string) {
    const adminObjId = Types.ObjectId.isValid(adminId) ? new Types.ObjectId(adminId) : null;
    return RtcInfraAlert.findByIdAndUpdate(
      alertId,
      { $set: { status: 'acknowledged', acknowledgedAt: new Date(), acknowledgedBy: adminObjId, lastUpdatedAt: new Date() } },
      { new: true }
    ).lean();
  }

  static async resolveAlert(alertId: string, adminId: string) {
    const adminObjId = Types.ObjectId.isValid(adminId) ? new Types.ObjectId(adminId) : null;
    return RtcInfraAlert.findByIdAndUpdate(
      alertId,
      { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: adminObjId, lastUpdatedAt: new Date() } },
      { new: true }
    ).lean();
  }
}
