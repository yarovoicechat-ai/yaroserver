import mongoose from 'mongoose';
import { RtcUsageRecord, RtcUsageRole, RtcUsageSessionType } from '../models/rtcUsageRecord.model';

export class RtcUsageAnalyticsService {
  /**
   * Informational-only usage tracking. Never blocks or disconnects any RTC session.
   */
  static async recordJoin(params: {
    sessionType: RtcUsageSessionType;
    sessionId: string;
    roomId: string;
    roomName?: string;
    hostUserId?: string;
    userId: string;
    role: RtcUsageRole;
    provider: 'YARO_RTC' | 'AGORA';
  }) {
    if (mongoose.connection?.readyState !== 1) return null;
    const existing = await RtcUsageRecord.findOne({
      sessionId: String(params.sessionId),
      userId: String(params.userId),
      status: 'active',
    });
    if (existing) {
      existing.reconnectCount += 1;
      existing.provider = params.provider;
      await existing.save();
      return existing;
    }
    return RtcUsageRecord.create({
      sessionType: params.sessionType,
      sessionId: String(params.sessionId),
      roomId: String(params.roomId),
      roomName: String(params.roomName || ''),
      hostUserId: String(params.hostUserId || ''),
      userId: String(params.userId),
      role: params.role,
      provider: params.provider,
      joinedAt: new Date(),
      durationSeconds: 0,
      reconnectCount: 0,
      status: 'active',
    });
  }

  static async recordLeave(params: { sessionId: string; userId: string }) {
    if (mongoose.connection?.readyState !== 1) return null;
    const active = await RtcUsageRecord.findOne({
      sessionId: String(params.sessionId),
      userId: String(params.userId),
      status: 'active',
    });
    if (!active) return null;
    const now = new Date();
    const elapsed = Math.max(0, Math.round((now.getTime() - active.joinedAt.getTime()) / 1000));
    active.leftAt = now;
    active.durationSeconds += elapsed;
    active.status = 'ended';
    await active.save();
    return active;
  }

  static async endSession(sessionId: string) {
    if (mongoose.connection?.readyState !== 1) return 0;
    const actives = await RtcUsageRecord.find({ sessionId: String(sessionId), status: 'active' });
    const now = new Date();
    for (const rec of actives) {
      const elapsed = Math.max(0, Math.round((now.getTime() - rec.joinedAt.getTime()) / 1000));
      rec.leftAt = now;
      rec.durationSeconds += elapsed;
      rec.status = 'ended';
      await rec.save();
    }
    return actives.length;
  }

  static computeRecordMinutes(rec: { durationSeconds?: number; joinedAt: Date; status: string }, nowMs = Date.now()): number {
    let totalSec = Number(rec.durationSeconds || 0);
    if (rec.status === 'active' && rec.joinedAt) {
      totalSec += Math.max(0, Math.round((nowMs - new Date(rec.joinedAt).getTime()) / 1000));
    }
    return Number((totalSec / 60).toFixed(2));
  }

  static async getAnalyticsSummary(range: 'today' | '7d' | '30d' | 'all' = '7d') {
    const now = new Date();
    let since: Date | null = null;
    if (range === 'today') {
      since = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    } else if (range === '7d') {
      since = new Date(now.getTime() - 7 * 86400_000);
    } else if (range === '30d') {
      since = new Date(now.getTime() - 30 * 86400_000);
    }

    const filter: any = since ? { joinedAt: { $gte: since } } : {};
    const records =
      mongoose.connection?.readyState === 1
        ? await RtcUsageRecord.find(filter).sort({ joinedAt: -1 }).limit(2000).lean()
        : [];

    const nowMs = now.getTime();
    let voiceRoomMinutes = 0;
    let liveStreamMinutes = 0;
    let activeVoiceParticipants = 0;
    let activeLiveParticipants = 0;
    const dailyMap = new Map<string, { date: string; voiceRoomMinutes: number; liveStreamMinutes: number; totalMinutes: number }>();
    const activeSessionsMap = new Map<string, any>();

    for (const r of records) {
      const mins = this.computeRecordMinutes(r, nowMs);
      if (r.sessionType === 'voiceRoom') {
        voiceRoomMinutes += mins;
        if (r.status === 'active') activeVoiceParticipants += 1;
      } else {
        liveStreamMinutes += mins;
        if (r.status === 'active') activeLiveParticipants += 1;
      }

      const day = new Date(r.joinedAt).toISOString().slice(0, 10);
      const bucket = dailyMap.get(day) || { date: day, voiceRoomMinutes: 0, liveStreamMinutes: 0, totalMinutes: 0 };
      if (r.sessionType === 'voiceRoom') bucket.voiceRoomMinutes = Number((bucket.voiceRoomMinutes + mins).toFixed(2));
      else bucket.liveStreamMinutes = Number((bucket.liveStreamMinutes + mins).toFixed(2));
      bucket.totalMinutes = Number((bucket.voiceRoomMinutes + bucket.liveStreamMinutes).toFixed(2));
      dailyMap.set(day, bucket);

      if (r.status === 'active') {
        const s = activeSessionsMap.get(r.sessionId) || {
          sessionId: r.sessionId,
          sessionType: r.sessionType,
          roomId: r.roomId,
          roomName: r.roomName || r.roomId,
          provider: r.provider,
          startedAt: r.joinedAt,
          participantCount: 0,
          elapsedMinutes: mins,
        };
        s.participantCount += 1;
        if (new Date(r.joinedAt) < new Date(s.startedAt)) s.startedAt = r.joinedAt;
        s.elapsedMinutes = Number((Math.max(0, nowMs - new Date(s.startedAt).getTime()) / 60000).toFixed(2));
        activeSessionsMap.set(r.sessionId, s);
      }
    }

    return {
      range,
      generatedAt: now.toISOString(),
      quotaPolicy: 'UNLIMITED_INFORMATIONAL_ONLY',
      totals: {
        voiceRoomMinutes: Number(voiceRoomMinutes.toFixed(2)),
        liveStreamMinutes: Number(liveStreamMinutes.toFixed(2)),
        totalParticipantMinutes: Number((voiceRoomMinutes + liveStreamMinutes).toFixed(2)),
        activeVoiceParticipants,
        activeLiveParticipants,
      },
      activeSessions: Array.from(activeSessionsMap.values()),
      dailyBreakdown: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
      recentRecords: records.slice(0, 50).map((r) => ({
        _id: r._id,
        sessionType: r.sessionType,
        sessionId: r.sessionId,
        roomId: r.roomId,
        roomName: r.roomName,
        userId: r.userId,
        role: r.role,
        provider: r.provider,
        joinedAt: r.joinedAt,
        leftAt: r.leftAt,
        durationMinutes: this.computeRecordMinutes(r, nowMs),
        reconnectCount: r.reconnectCount,
        status: r.status,
      })),
    };
  }
}
