import test from 'node:test';
import assert from 'node:assert/strict';
import { RtcCapacityMonitorService } from '../services/rtcCapacityMonitor.service';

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
