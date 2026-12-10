export const ROOM_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
export const SPEECH_ACTIVITY_GRACE_MS = 2 * 60 * 1000;

export type RoomInactivityReason = 'no_seat' | 'muted' | 'no_speech';

export interface RoomInactivityInput {
  now?: number;
  isExempt?: boolean;
  isSeated: boolean;
  isMuted: boolean;
  unseatedSince?: number | null;
  seatedSince?: number | null;
  mutedSince?: number | null;
  lastSpokeAt?: number | null;
  supportsSpeechCheck?: boolean;
  timeoutMs?: number;
}

export interface RoomInactivityEvaluation {
  shouldKick: boolean;
  reason: RoomInactivityReason | null;
  message: string | null;
}

export const evaluateRoomInactivity = (input: RoomInactivityInput): RoomInactivityEvaluation => {
  if (input.isExempt) {
    return { shouldKick: false, reason: null, message: null };
  }

  const now = Number(input.now) || Date.now();
  const limit = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : ROOM_INACTIVITY_TIMEOUT_MS;
  const speechGrace = Math.min(limit, SPEECH_ACTIVITY_GRACE_MS);

  // Never auto-kick a participant who has spoken within the recent speech window,
  // even if a mute/seat state update lagged behind Agora audio.
  if (typeof input.lastSpokeAt === 'number' && input.lastSpokeAt > 0 && now - input.lastSpokeAt < speechGrace) {
    return { shouldKick: false, reason: null, message: null };
  }

  if (!input.isSeated) {
    if (typeof input.unseatedSince === 'number' && input.unseatedSince > 0 && now - input.unseatedSince >= limit) {
      return {
        shouldKick: true,
        reason: 'no_seat',
        message: 'Aap 10 minute se zyada bina seat join kiye room me the, isliye room se bahar kar diya gaya.',
      };
    }
    return { shouldKick: false, reason: null, message: null };
  }

  if (input.isMuted) {
    if (typeof input.mutedSince === 'number' && input.mutedSince > 0 && now - input.mutedSince >= limit) {
      return {
        shouldKick: true,
        reason: 'muted',
        message: 'Aapka mic seat par 10 minute se zyada mute tha, isliye aapko room se bahar kar diya gaya.',
      };
    }
  }

  // Keep users who are actively seated with their microphone ON in the room.
  // Do not auto-kick unmuted speakers if hardware mic levels dip or stay quiet.
  return { shouldKick: false, reason: null, message: null };
};
