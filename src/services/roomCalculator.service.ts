import { Types } from 'mongoose';
import { Room } from '../models/room.model';
import redis from '../configs/redisConfig';
import { User } from '../models/user.model';
import { explicitRoomPowers } from '../utils/roomOfficialPowers';

export interface CalculatorParticipant {
  userId: string;
  name: string;
  avatar?: string;
  score: number;
}

export interface RoomCalculatorState {
  roomId: string;
  canonicalRoomId: string;
  theme: string;
  durationMins: number;
  startedAt: number;
  endsAt: number;
  status: 'active' | 'ended';
  startedBy: {
    userId: string;
    name: string;
    avatar?: string;
  };
  totalScore: number;
  totalPeople: number;
  topSupporter: CalculatorParticipant | null;
  topCharming: CalculatorParticipant | null;
  supporterMap: Record<string, CalculatorParticipant>;
  charmingMap: Record<string, CalculatorParticipant>;
}

// In-memory registry for active room calculators and timers
const activeCalculators = new Map<string, RoomCalculatorState>();
const calculatorTimers = new Map<string, NodeJS.Timeout>();

function normalizeId(raw: string): string {
  return String(raw || '').trim();
}

function getRoomChannels(roomId: string, canonicalId?: string): string[] {
  const norm = normalizeId(roomId);
  const canon = canonicalId ? normalizeId(canonicalId) : norm;
  const list = [`voice_room_channel:${norm}`];
  if (canon && canon !== norm) {
    list.push(`voice_room_channel:${canon}`);
  }
  return list;
}

function emitToRoom(io: any, roomId: string, canonicalId: string, event: string, payload: any) {
  if (!io) return;
  const channels = getRoomChannels(roomId, canonicalId);
  for (const ch of channels) {
    io.to(ch).emit(event, payload);
  }
}

function emitSystemChat(io: any, roomId: string, canonicalId: string, text: string) {
  if (!io) return;
  const msg = {
    id: `calc_sys_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    text,
    isSystem: true,
    user: {
      name: 'System',
      isOfficial: true,
    },
    createdAt: new Date().toISOString(),
  };
  emitToRoom(io, roomId, canonicalId, 'voice_room:chat_message', msg);
}

const participantId = (value: any): string => String(value?.userId || value?.id || value?._id || '').trim();
const canManageCalculator = (room: any, user: any): boolean => {
  const ids = [user?.id, user?._id, user?.userId].filter(Boolean).map(String);
  if (!ids.length) return false;
  if (['admin', 'superadmin', 'root', 'owner'].includes(String(user?.role || '').toLowerCase())) return true;
  const ownerIds = [room.ownerId?._id, room.ownerId?.userId, typeof room.ownerId === 'object' ? null : room.ownerId].filter(Boolean).map(String);
  return ownerIds.some(id => ids.includes(id)) || (room.admins || []).some((entry: any) => [entry?._id, entry?.userId, typeof entry === 'object' ? null : entry].filter(Boolean).some(id => ids.includes(String(id))));
};
const hasOfficialCalculatorPower = async (room: any, user: any): Promise<boolean> => {
  const userLookup: any[] = [];
  if (user?.id && Types.ObjectId.isValid(String(user.id))) userLookup.push({ _id: user.id });
  if (user?._id && Types.ObjectId.isValid(String(user._id))) userLookup.push({ _id: user._id });
  if (user?.userId) userLookup.push({ userId: user.userId });
  if (!userLookup.length) return false;
  const doc = await User.findOne({ $or: userLookup }).select('role isGlobalRoomManager officialPowers').lean();
  if (!doc) return false;
  const roomIds = [room?.channelName, room?.uniqueId, room?.customDisplayId, room?._id].filter(Boolean).map(String);
  const powers = explicitRoomPowers(doc, roomIds);
  if (powers.isGlobalRoomManager || powers.isFullPower || powers.canAssignRoomAdmin || powers.canMuteAnyUser || powers.canKickAnyUser || powers.canLockAnySeat) return true;
  try {
    const { getVoiceRoomState } = await import('../sockets/voiceRoomSocket');
    const state = await getVoiceRoomState(String(room.channelName || room._id).replace(/^room_/, ''));
    const ids = [user?.id, user?._id, user?.userId].filter(Boolean).map(String);
    return (state?.admins || []).some((id: any) => ids.includes(String(id)));
  } catch {
    return false;
  }
};
const findCalculatorRoom = (rawId: string) => Room.findOne({ $or: [
  { channelName: rawId }, { uniqueId: rawId }, { customDisplayId: rawId },
  ...(Types.ObjectId.isValid(rawId) ? [{ _id: rawId }] : []),
] }).populate('ownerId', 'userId name image avatar').lean();

export class RoomCalculatorService {
  /**
   * Start a new calculator session in a voice room
   */
  public static async startCalculator(
    roomId: string,
    user: any,
    theme: string,
    durationMins: number,
    io?: any
  ): Promise<RoomCalculatorState> {
    const rawId = normalizeId(roomId);
    if (!rawId) throw new Error('Invalid Room ID');

    const cleanTheme = String(theme || '').trim();
    if (!cleanTheme || cleanTheme.length > 30) {
      throw new Error('Activity theme must be between 1 and 30 characters');
    }

    const suppliedMins = Number(durationMins);
    const mins = Math.max(1, Math.min(60, Math.floor(Number.isFinite(suppliedMins) ? suppliedMins : 10)));

    // Verify room
    const room = await findCalculatorRoom(rawId);

    if (!room) throw new Error('Room not found');

    const canonicalRoomId = room.channelName || rawId;

    const actorId = String(user?.id || user?._id || user?.userId || '');
    if (!canManageCalculator(room, user) && !(await hasOfficialCalculatorPower(room, user))) throw new Error('Only the room host, room admin, or authorized official power can start Calculator');

    // Clear previous timer if running
    if (calculatorTimers.has(canonicalRoomId)) {
      clearTimeout(calculatorTimers.get(canonicalRoomId)!);
      calculatorTimers.delete(canonicalRoomId);
    }

    const now = Date.now();
    const endsAt = now + mins * 60 * 1000;

    const state: RoomCalculatorState = {
      roomId: rawId,
      canonicalRoomId,
      theme: cleanTheme,
      durationMins: mins,
      startedAt: now,
      endsAt,
      status: 'active',
      startedBy: {
        userId: actorId,
        name: user?.name || 'Host',
        avatar: user?.avatar || user?.image || '',
      },
      totalScore: 0,
      totalPeople: 0,
      topSupporter: null,
      topCharming: null,
      supporterMap: {},
      charmingMap: {},
    };

    activeCalculators.set(canonicalRoomId, state);
    if (rawId !== canonicalRoomId) {
      activeCalculators.set(rawId, state);
    }

    // Schedule auto end
    const timer = setTimeout(() => {
      RoomCalculatorService.endCalculator(canonicalRoomId, null, io).catch((err) => {
        console.error('[RoomCalculator] Auto-end error:', err);
      });
    }, mins * 60 * 1000);

    calculatorTimers.set(canonicalRoomId, timer);

    // Save state to Redis for durability if available
    try {
      await redis.setex(`room_calc:${canonicalRoomId}`, (mins + 5) * 60, JSON.stringify(state));
    } catch (e) {
      // Redis optional
    }

    // Broadcast started event
    emitToRoom(io, rawId, canonicalRoomId, 'room:calculator:started', state);

    // Room chat announcement
    emitSystemChat(
      io,
      rawId,
      canonicalRoomId,
      `Calculator opened by ${state.startedBy.name}. ⭐777`
    );

    return state;
  }

  /**
   * Get active or cached calculator state for room
   */
  public static async getCalculator(roomId: string): Promise<RoomCalculatorState | null> {
    const rawId = normalizeId(roomId);
    if (activeCalculators.has(rawId)) {
      return activeCalculators.get(rawId)!;
    }

    try {
      const cached = await redis.get(`room_calc:${rawId}`);
      if (cached) {
        const parsed = JSON.parse(cached) as RoomCalculatorState;
        activeCalculators.set(rawId, parsed);
        return parsed;
      }
    } catch {}

    return null;
  }

  /**
   * Record gift sending event to update calculator stats
   */
  public static async recordGift(
    roomId: string,
    sender: any,
    receivers: any[],
    giftDiamonds: number,
    io?: any
  ): Promise<void> {
    const rawId = normalizeId(roomId);
    let state = activeCalculators.get(rawId);

    if (!state) {
      try {
        const cached = await redis.get(`room_calc:${rawId}`);
        if (cached) {
          state = JSON.parse(cached) as RoomCalculatorState;
          activeCalculators.set(rawId, state);
        }
      } catch {}
    }

    if (!state || state.status !== 'active') return;

    if (Date.now() >= state.endsAt) {
      await RoomCalculatorService.endCalculator(state.canonicalRoomId, null, io);
      return;
    }

    const diamonds = Number(giftDiamonds);
    const senderKey = participantId(sender);
    const uniqueReceivers = [...new Map((Array.isArray(receivers) ? receivers : [])
      .filter(rec => participantId(rec)).map(rec => [participantId(rec), rec] as [string, any])).values()];
    if (!Number.isSafeInteger(diamonds) || diamonds <= 0 || !senderKey || !uniqueReceivers.length) return;
    state.totalScore += diamonds;

    // Update sender (Supporter)
    const senderId = senderKey;
    const senderName = sender?.name || 'Supporter';
    const senderAvatar = sender?.avatar || sender?.image || '';

    if (!state.supporterMap[senderId]) {
      state.supporterMap[senderId] = {
        userId: senderId,
        name: senderName,
        avatar: senderAvatar,
        score: 0,
      };
    }
    state.supporterMap[senderId].score += diamonds;
    if (senderAvatar) state.supporterMap[senderId].avatar = senderAvatar;
    if (senderName) state.supporterMap[senderId].name = senderName;

    // Update receivers (Charming)
    const perReceiver = Math.floor(diamonds / uniqueReceivers.length);
    let remainder = diamonds % uniqueReceivers.length;
    for (const rec of uniqueReceivers) {
      const recId = participantId(rec);
      const recName = rec?.name || 'Charming';
      const recAvatar = rec?.avatar || rec?.image || '';

      if (!state.charmingMap[recId]) {
        state.charmingMap[recId] = {
          userId: recId,
          name: recName,
          avatar: recAvatar,
          score: 0,
        };
      }
      state.charmingMap[recId].score += perReceiver + (remainder-- > 0 ? 1 : 0);
      if (recAvatar) state.charmingMap[recId].avatar = recAvatar;
      if (recName) state.charmingMap[recId].name = recName;
    }

    // Determine Top Supporter
    let topSup: CalculatorParticipant | null = null;
    for (const s of Object.values(state.supporterMap)) {
      if (!topSup || s.score > topSup.score) {
        topSup = s;
      }
    }
    state.topSupporter = topSup;

    // Determine Top Charming
    let topCharm: CalculatorParticipant | null = null;
    for (const c of Object.values(state.charmingMap)) {
      if (!topCharm || c.score > topCharm.score) {
        topCharm = c;
      }
    }
    state.topCharming = topCharm;

    // Total unique people
    const uniquePeople = new Set([
      ...Object.keys(state.supporterMap),
      ...Object.keys(state.charmingMap),
    ]);
    state.totalPeople = uniquePeople.size;

    // Persist
    try {
      await redis.setex(`room_calc:${state.canonicalRoomId}`, 3600, JSON.stringify(state));
    } catch {}

    // Broadcast updated event
    emitToRoom(io, state.roomId, state.canonicalRoomId, 'room:calculator:updated', state);
  }

  /**
   * End calculator session (manual or timer expired)
   */
  public static async endCalculator(
    roomId: string,
    user?: any,
    io?: any
  ): Promise<RoomCalculatorState | null> {
    const rawId = normalizeId(roomId);
    let state = activeCalculators.get(rawId);

    if (!state) {
      try {
        const cached = await redis.get(`room_calc:${rawId}`);
        if (cached) {
          state = JSON.parse(cached) as RoomCalculatorState;
        }
      } catch {}
    }

    if (!state) return null;

    if (user) {
      const room = await findCalculatorRoom(state.canonicalRoomId);
      if (!room || (!canManageCalculator(room, user) && !(await hasOfficialCalculatorPower(room, user)))) throw new Error('Only the room host, room admin, or authorized official power can end Calculator');
    }
    if (state.status === 'ended') return state;

    // Clear auto-timer
    if (calculatorTimers.has(state.canonicalRoomId)) {
      clearTimeout(calculatorTimers.get(state.canonicalRoomId)!);
      calculatorTimers.delete(state.canonicalRoomId);
    }

    state.status = 'ended';

    // Persist ended state for 15 minutes so users can view results
    try {
      await redis.setex(`room_calc:${state.canonicalRoomId}`, 900, JSON.stringify(state));
    } catch {}

    // Broadcast ended event
    emitToRoom(io, state.roomId, state.canonicalRoomId, 'room:calculator:ended', state);

    // Chat announcement
    const supName = state.topSupporter?.name || 'None';
    const charmName = state.topCharming?.name || 'None';
    emitSystemChat(
      io,
      state.roomId,
      state.canonicalRoomId,
      `Calculator closed. The top supporter is ${supName}. The top charming is ${charmName}.`
    );

    return state;
  }
}
