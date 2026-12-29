import test from 'node:test';
import assert from 'node:assert/strict';
import { RtcCapacityMonitorService } from '../services/rtcCapacityMonitor.service';
import { RtcUsageAnalyticsService } from '../services/rtcUsageAnalytics.service';

test('Capacity Monitor: healthy metrics produce zero alerts', () => {
  const alerts = RtcCapacityMonitorService.evaluateMetrics({
    cpuPercent: 32,
    ramPercent: 48,
    diskPercent: 45,
    sfuStatus: 'Operational (4-Worker SFU)',
    turnStatus: 'Reachable',
    databaseStatus: 'Up',
    redisStatus: 'Up',
  });
  assert.equal(alerts.length, 0);
});

test('Capacity Monitor: simulated CPU 82%, RAM 85%, Disk 92%, SFU failure, TURN failure trigger accurate severities', () => {
  const alerts = RtcCapacityMonitorService.evaluateMetrics({
    cpuPercent: 82,
    ramPercent: 85,
    diskPercent: 92,
    sfuStatus: 'SFU Probe Failed',
    turnStatus: 'Unreachable',
    databaseStatus: 'Up',
    redisStatus: 'Up',
  });

  const byKey = new Map(alerts.map((a) => [a.dedupeKey, a]));
  assert.equal(byKey.get('host:cpu')?.severity, 'YELLOW');
  assert.equal(byKey.get('host:ram')?.severity, 'YELLOW');
  assert.equal(byKey.get('host:disk')?.severity, 'RED');
  assert.equal(byKey.get('rtc:sfu')?.severity, 'RED');
  assert.equal(byKey.get('rtc:turn')?.severity, 'ORANGE');
});

test('Usage Analytics: computeRecordMinutes accurately measures ended and active server-timestamped intervals', () => {
  const nowMs = Date.now();
  const endedMins = RtcUsageAnalyticsService.computeRecordMinutes(
    { durationSeconds: 180, joinedAt: new Date(nowMs - 300_000), status: 'ended' },
    nowMs
  );
  assert.equal(endedMins, 3);

  const activeMins = RtcUsageAnalyticsService.computeRecordMinutes(
    { durationSeconds: 0, joinedAt: new Date(nowMs - 150_000), status: 'active' },
    nowMs
  );
  assert.equal(activeMins, 2.5);

  // 60-minute session with 10 participants = 600 participant-minutes
  let totalParticipantMinutes = 0;
  for (let i = 0; i < 10; i++) {
    totalParticipantMinutes += RtcUsageAnalyticsService.computeRecordMinutes(
      { durationSeconds: 3600, joinedAt: new Date(nowMs - 3600_000), status: 'ended' },
      nowMs
    );
  }
  assert.equal(totalParticipantMinutes, 600);
});
