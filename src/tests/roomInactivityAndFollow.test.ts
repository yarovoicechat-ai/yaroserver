import assert from 'assert';
import { describe, it } from 'node:test';
import { evaluateRoomInactivity, ROOM_INACTIVITY_TIMEOUT_MS } from '../utils/roomInactivity';

describe('Room Inactivity Timeout Rules (10 minutes)', () => {
  it('flags unseated audience user after 10 minutes', () => {
    const start = 10_000_000;
    assert.strictEqual(
      evaluateRoomInactivity({
        now: start + ROOM_INACTIVITY_TIMEOUT_MS - 1,
        isSeated: false,
        isMuted: true,
        unseatedSince: start,
      }).shouldKick,
      false
    );

    const res = evaluateRoomInactivity({
      now: start + ROOM_INACTIVITY_TIMEOUT_MS,
      isSeated: false,
      isMuted: true,
      unseatedSince: start,
    });
    assert.strictEqual(res.shouldKick, true);
    assert.strictEqual(res.reason, 'no_seat');
  });

  it('never kicks seated muted user even after 10+ minutes', () => {
    const start = 20_000_000;
    const res = evaluateRoomInactivity({
      now: start + ROOM_INACTIVITY_TIMEOUT_MS * 2,
      isSeated: true,
      isMuted: true,
      seatedSince: start,
      mutedSince: start,
      lastSpokeAt: start,
    });
    assert.strictEqual(res.shouldKick, false);
    assert.strictEqual(res.reason, null);
  });

  it('keeps seated unmuted user in the room even when silent', () => {
    const start = 30_000_000;
    assert.strictEqual(
      evaluateRoomInactivity({
        now: start + ROOM_INACTIVITY_TIMEOUT_MS,
        isSeated: true,
        isMuted: false,
        seatedSince: start,
        lastSpokeAt: start + 60_000,
        supportsSpeechCheck: true,
      }).shouldKick,
      false
    );

    const res = evaluateRoomInactivity({
      now: start + 60_000 + ROOM_INACTIVITY_TIMEOUT_MS,
      isSeated: true,
      isMuted: false,
      seatedSince: start,
      lastSpokeAt: start + 60_000,
      supportsSpeechCheck: true,
    });
    assert.strictEqual(res.shouldKick, false);
    assert.strictEqual(res.reason, null);
  });

  it('skips speech check for legacy clients that do not report speech pings', () => {
    const start = 40_000_000;
    assert.strictEqual(
      evaluateRoomInactivity({
        now: start + ROOM_INACTIVITY_TIMEOUT_MS * 2,
        isSeated: true,
        isMuted: false,
        seatedSince: start,
        lastSpokeAt: start,
        supportsSpeechCheck: false,
      }).shouldKick,
      false
    );
  });

  it('never kicks a participant who is actively speaking even if mute/seat flags lag', () => {
    const start = 50_000_000;
    const now = start + ROOM_INACTIVITY_TIMEOUT_MS + 60_000;
    assert.strictEqual(
      evaluateRoomInactivity({
        now,
        isSeated: true,
        isMuted: true,
        seatedSince: start,
        mutedSince: start,
        lastSpokeAt: now - 15_000,
      }).shouldKick,
      false
    );
    assert.strictEqual(
      evaluateRoomInactivity({
        now,
        isSeated: false,
        isMuted: true,
        unseatedSince: start,
        lastSpokeAt: now - 30_000,
      }).shouldKick,
      false
    );
  });
});
