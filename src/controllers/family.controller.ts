import { Request, Response } from 'express';
import Family from '../models/family.model';
import FamilyMessage from '../models/familyMessage.model';
import sendResponse from '../utils/reponse';
import { User } from '../models/user.model';
import { Room } from '../models/room.model';
import { getIOOptional } from '../sockets';
import mongoose from 'mongoose';

const FAMILY_USER_FIELDS =
  'name userName avatar image level wealthLevel svipLevel userId gender customDisplayId uniqueId isOnline lastSeen';

export const FAMILY_WEEKLY_EXP_CAP = 5000000;

export const FAMILY_LEVEL_CONFIG: {
  [level: number]: { name: string; expRequired: number; maxMembers: number; maxCoLeaders: number; perk: string };
} = {
  1: { name: 'Lv.1 Hearth Clan', expRequired: 0, maxMembers: 50, maxCoLeaders: 5, perk: 'Lv.1 Family Tag, Frame, Background & Medal' },
  2: { name: 'Lv.2 Rising Clan', expRequired: 1000, maxMembers: 100, maxCoLeaders: 6, perk: '100 Member Capacity & 6 Co-Leader Slots' },
  3: { name: 'Lv.3 Valor Clan', expRequired: 3000, maxMembers: 150, maxCoLeaders: 7, perk: '150 Member Capacity & 7 Co-Leader Slots' },
  4: { name: 'Lv.4 Noble Clan', expRequired: 6000, maxMembers: 200, maxCoLeaders: 8, perk: '200 Member Capacity & 8 Co-Leader Slots' },
  5: { name: 'Lv.5 Sapphire Dynasty', expRequired: 12000, maxMembers: 300, maxCoLeaders: 9, perk: 'Lv.5 Sapphire Identity Pack & 300 Members' },
  6: { name: 'Lv.6 Emerald Order', expRequired: 22000, maxMembers: 400, maxCoLeaders: 10, perk: '400 Member Capacity & 10 Co-Leader Slots' },
  7: { name: 'Lv.7 Crimson Guard', expRequired: 38000, maxMembers: 500, maxCoLeaders: 11, perk: '500 Member Capacity & 11 Co-Leader Slots' },
  8: { name: 'Lv.8 Astral Union', expRequired: 60000, maxMembers: 600, maxCoLeaders: 12, perk: '600 Member Capacity & 12 Co-Leader Slots' },
  9: { name: 'Lv.9 Amethyst Empire', expRequired: 95000, maxMembers: 750, maxCoLeaders: 13, perk: 'Lv.9 Violet Identity Pack & 750 Members' },
  10: { name: 'Lv.10 Crown Legion', expRequired: 145000, maxMembers: 900, maxCoLeaders: 14, perk: '900 Member Capacity & 14 Co-Leader Slots' },
  11: { name: 'Lv.11 Celestial Realm', expRequired: 215000, maxMembers: 1050, maxCoLeaders: 15, perk: '1,050 Member Capacity & 15 Co-Leader Slots' },
  12: { name: 'Lv.12 Imperial Crest', expRequired: 310000, maxMembers: 1200, maxCoLeaders: 16, perk: '1,200 Member Capacity & 16 Co-Leader Slots' },
  13: { name: 'Lv.13 Sovereign Flame', expRequired: 440000, maxMembers: 1350, maxCoLeaders: 18, perk: 'Lv.13 Sovereign Identity Pack & 1,350 Members' },
  14: { name: 'Lv.14 Mythic Dominion', expRequired: 610000, maxMembers: 1500, maxCoLeaders: 20, perk: '1,500 Member Capacity & 20 Co-Leader Slots' },
  15: { name: 'Lv.15 Eternal Glory', expRequired: 830000, maxMembers: 1650, maxCoLeaders: 22, perk: '1,650 Member Capacity & 22 Co-Leader Slots' },
  16: { name: 'Lv.16 Legend Supreme', expRequired: 1100000, maxMembers: 1800, maxCoLeaders: 26, perk: 'Max Level Glory, 1,800 Members & 26 Co-Leaders' },
};

export const CLAN_LEVEL_CONFIG = FAMILY_LEVEL_CONFIG;

const resolveFamilyLevel = (exp: number): number => {
  let lvl = 1;
  for (let i = 16; i >= 1; i--) {
    if (exp >= (FAMILY_LEVEL_CONFIG[i]?.expRequired || 0)) {
      lvl = i;
      break;
    }
  }
  return lvl;
};

const getCurrentWeekWindow = () => {
  const now = new Date();
  const utcDay = now.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (utcDay + 6) % 7;
  const startOfWeek = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffToMon, 0, 0, 0));
  const endOfWeek = new Date(startOfWeek.getTime() + 7 * 24 * 60 * 60 * 1000);
  const yearStart = new Date(Date.UTC(startOfWeek.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil(((startOfWeek.getTime() - yearStart.getTime()) / 86400000 + yearStart.getUTCDay() + 1) / 7);
  return {
    weekKey: `${startOfWeek.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`,
    weekEndsAt: endOfWeek.toISOString(),
  };
};

const syncWeekWindowOnDoc = (family: any): boolean => {
  const { weekKey } = getCurrentWeekWindow();
  if (family.weekKey === weekKey) return false;
  if (family.weekKey) {
    family.lastWeekExp = Number(family.weeklyExp || 0);
    family.lastWeekCoins = Number(family.weeklyCoins || 0);
    family.lastWeekContributions = Array.isArray(family.weeklyContributions) ? [...family.weeklyContributions] : [];
  }
  family.weeklyExp = 0;
  family.weeklyCoins = 0;
  family.weeklyContributions = [];
  family.weekKey = weekKey;
  return true;
};

const buildWeeklySupportData = (family: any, currentUserId?: string) => {
  const weekContrib = Number(family?.weeklyCoins || family?.diamondsEarned || 0);
  const lastContrib = Number(family?.lastWeekCoins || Math.floor(weekContrib * 0.45));
  const tiers = [
    { lv: 1, req: 0, bonus: 100000 },
    { lv: 2, req: 500000, bonus: 500000 },
    { lv: 3, req: 2000000, bonus: 2000000 },
    { lv: 4, req: 5000000, bonus: 6000000 },
    { lv: 5, req: 15000000, bonus: 18000000 },
    { lv: 6, req: 40000000, bonus: 50000000 },
    { lv: 7, req: 100000000, bonus: 120000000 },
    { lv: 8, req: 250000000, bonus: 300000000 },
    { lv: 9, req: 500000000, bonus: 528000000 },
    { lv: 10, req: 1200000000, bonus: 1000000000 },
  ];
  let currentTier = tiers[0];
  let nextTier = tiers[1];
  for (let i = tiers.length - 1; i >= 0; i--) {
    if (weekContrib >= tiers[i].req) {
      currentTier = tiers[i];
      nextTier = tiers[i + 1] || tiers[i];
      break;
    }
  }
  const mapList = (raw: any[]) =>
    (Array.isArray(raw) ? raw : [])
      .map((entry: any) => ({
        user: entry.user,
        exp: Number(entry.exp || 0),
        coins: Number(entry.coins || 0),
      }))
      .sort((a, b) => b.coins - a.coins)
      .slice(0, 50);

  const thisWeekSource =
    Array.isArray(family?.weeklyContributions) && family.weeklyContributions.length > 0
      ? family.weeklyContributions
      : family?.memberContributions || [];
  const topSupporters = mapList(thisWeekSource);
  const lastWeekSupporters = mapList(family?.lastWeekContributions || []);
  const totalBonus = currentTier.bonus;
  const selfIdx = currentUserId
    ? topSupporters.findIndex((s) => String(s.user?._id || s.user) === String(currentUserId))
    : -1;

  return {
    supportLevel: currentTier.lv,
    totalBonus,
    thisWeekContribution: weekContrib,
    lastWeekContribution: lastContrib,
    nextLevelTarget: nextTier.req || 1200000000,
    weekEndsAt: getCurrentWeekWindow().weekEndsAt,
    rewardBreakdown: {
      leaderCoins: Math.round(totalBonus * 0.08),
      top1: Math.round(totalBonus * 0.31),
      top2: Math.round(totalBonus * 0.23),
      top3: Math.round(totalBonus * 0.15),
      top4to6: Math.round(totalBonus * 0.045),
      top7to10: Math.round(totalBonus * 0.022),
      top11to15: Math.round(totalBonus * 0.014),
      top16to20: Math.round(totalBonus * 0.009),
    },
    topSupporters,
    lastWeekSupporters,
    myRank: selfIdx >= 0 ? selfIdx + 1 : null,
    myContribution: selfIdx >= 0 ? topSupporters[selfIdx].coins : 0,
  };
};

const buildDailyTasksData = (family: any, userId?: string, svipLevel = 0) => {
  const todayStr = new Date().toISOString().slice(0, 10);
  const checkinsToday = (family?.checkins || []).filter((c: any) => c?.date === todayStr);
  const signedIn = Boolean(userId && checkinsToday.some((c: any) => String(c.user) === String(userId)));
  const micClaimsToday = (family?.micClaims || []).filter((c: any) => c?.date === todayStr);
  const uniqueMicUsersToday = new Set(micClaimsToday.map((c: any) => String(c.user))).size;
  const userMicExpToday = userId
    ? micClaimsToday
        .filter((c: any) => String(c.user) === String(userId))
        .reduce((sum: number, c: any) => sum + Number(c.expEarned || 0), 0)
    : 0;
  const activeGiftContributors = Array.isArray(family?.weeklyContributions)
    ? family.weeklyContributions.filter((c: any) => Number(c.coins || 0) > 0).length
    : 0;
  const userChestClaims = (family?.chestClaims || []).filter(
    (c: any) => c?.date === todayStr && userId && String(c.user) === String(userId)
  );
  const hasTier = (tier: number) => userChestClaims.some((c: any) => Number(c.tier) === tier);

  return {
    signedIn,
    checkinExpReward: svipLevel >= 3 ? 15 : 5,
    userMicExpToday,
    userMicCap: 600,
    treasureChests: [
      {
        tier: 1,
        label: 'Completed Family sign in',
        current: checkinsToday.length,
        target: 11,
        rewardCoins: 100,
        claimed: hasTier(1),
      },
      {
        tier: 2,
        label: 'On mic in Family member room for 5 mins',
        current: uniqueMicUsersToday,
        target: 15,
        rewardCoins: 200,
        claimed: hasTier(2),
      },
      {
        tier: 3,
        label: 'Send gifts to Family Members',
        current: activeGiftContributors,
        target: 21,
        rewardCoins: 500,
        claimed: hasTier(3),
      },
    ],
  };
};

export const recalculateFamilyRankings = async (): Promise<void> => {
  try {
    const approved = await Family.find({ approvalStatus: 'approved', isActive: true })
      .sort({ diamondsEarned: -1, exp: -1, memberCount: -1, createdAt: 1 })
      .select('_id ranking')
      .lean();
    const ops = approved
      .map((fam: any, idx: number) => ({ fam, rank: idx + 1 }))
      .filter(({ fam, rank }) => fam.ranking !== rank)
      .map(({ fam, rank }) => ({
        updateOne: {
          filter: { _id: fam._id },
          update: { $set: { ranking: rank } },
        },
      }));
    if (ops.length > 0) {
      await Family.bulkWrite(ops);
    }
  } catch (err: any) {
    console.warn('[Family] Ranking recalculation notice:', err?.message);
  }
};

const formatFamilyRooms = async (memberIds: any[]) => {
  if (!Array.isArray(memberIds) || memberIds.length === 0) return [];
  try {
    const rooms = await Room.find({
      ownerId: { $in: memberIds },
      isActive: true,
    })
      .select('title channelName customDisplayId uniqueId coverImage seatCount ownerId isLocked mode')
      .populate('ownerId', 'name avatar image userId gender level')
      .lean();
    return rooms.map((r: any) => {
      const owner = r.ownerId || {};
      const canonical = String(r.channelName || r._id);
      return {
        ...r,
        id: canonical,
        roomId: canonical,
        channelName: canonical,
        displayRoomId: String(r.customDisplayId || r.uniqueId || canonical),
        hostName: owner.name || 'Host',
        hostId: String(owner.userId || owner._id || ''),
        coverImage: r.coverImage || owner.image || owner.avatar || '',
      };
    });
  } catch (err: any) {
    console.warn('[Family] Active rooms lookup notice:', err?.message);
    return [];
  }
};

const normalizeFamilyDoc = (fam: any) => {
  if (!fam) return fam;
  const membersArr = Array.isArray(fam.members) ? fam.members : [];
  const memberAvatars = membersArr
    .map((m: any) => (typeof m === 'object' ? m.avatar || m.image || '' : ''))
    .filter(Boolean)
    .slice(0, 6);
  return {
    ...fam,
    badge: fam.badgeText || fam.badge || 'YARO',
    badgeText: fam.badgeText || fam.badge || 'YARO',
    badgeColor: fam.badgeColor || '#8B5CF6',
    status: fam.approvalStatus || (fam.isActive ? 'approved' : 'pending'),
    memberAvatars,
    weeklyCoins: Number(fam.weeklyCoins ?? fam.diamondsEarned ?? 0),
    lastWeekCoins: Number(fam.lastWeekCoins ?? 0),
    weeklyExp: Number(fam.weeklyExp ?? 0),
    lastWeekExp: Number(fam.lastWeekExp ?? 0),
  };
};

const emitFamilySystemNotice = async (familyId: string, text: string) => {
  try {
    const sysMsg = await FamilyMessage.create({
      familyId,
      sender: null,
      type: 'system',
      text,
    });
    const io = getIOOptional();
    if (io) {
      io.to(`family:${familyId}`).emit('family:message', sysMsg);
    }
  } catch (_) {}
};

export const creditFamilyContribution = async (
  participantIds: string[],
  coinsSpent: number
): Promise<void> => {
  const cleanIds = Array.from(new Set(participantIds.filter((id) => mongoose.Types.ObjectId.isValid(id))));
  const amount = Math.floor(Number(coinsSpent || 0));
  if (cleanIds.length === 0 || amount <= 0) return;

  try {
    const objectIds = cleanIds.map((id) => new mongoose.Types.ObjectId(id));
    const family = await Family.findOne({
      $or: [
        { leader: { $in: objectIds } },
        { coLeaders: { $in: objectIds } },
        { members: { $in: objectIds } },
      ],
      approvalStatus: 'approved',
      isActive: true,
    });
    if (!family) return;
    syncWeekWindowOnDoc(family);

    const senderObjId = objectIds[0];
    const isSameFamilyGift =
      objectIds.length > 1 &&
      objectIds.slice(1).some(
        (oid) =>
          String(family.leader) === String(oid) ||
          family.coLeaders.some((cl) => String(cl) === String(oid)) ||
          family.members.some((m) => String(m) === String(oid))
      );

    // Per Family rules: 600 coins = 2 Exp to family members, 1 Exp to non-family members (5M weekly EXP cap)
    const expRate = isSameFamilyGift ? 2 : 1;
    const rawExp = Math.max(1, Math.floor((amount / 600) * expRate));
    const remainingWeeklyCap = Math.max(0, FAMILY_WEEKLY_EXP_CAP - Number(family.weeklyExp || 0));
    const expGain = Math.min(rawExp, remainingWeeklyCap);
    const coinsGain = amount;

    family.exp = (family.exp || 0) + expGain;
    family.weeklyExp = (family.weeklyExp || 0) + expGain;
    family.diamondsEarned = (family.diamondsEarned || 0) + coinsGain;
    family.weeklyCoins = (family.weeklyCoins || 0) + coinsGain;

    const actorId = objectIds.find(
      (oid) =>
        String(family.leader) === String(oid) ||
        family.coLeaders.some((cl) => String(cl) === String(oid)) ||
        family.members.some((m) => String(m) === String(oid))
    ) || senderObjId;

    const upsertContribution = (list: any[]) => {
      const existing = list.find((c) => String(c.user) === String(actorId));
      if (existing) {
        existing.exp = (existing.exp || 0) + expGain;
        existing.coins = (existing.coins || 0) + coinsGain;
        existing.updatedAt = new Date();
      } else {
        list.push({
          user: actorId,
          exp: expGain,
          coins: coinsGain,
          updatedAt: new Date(),
        });
      }
    };

    if (!Array.isArray(family.memberContributions)) family.memberContributions = [];
    if (!Array.isArray(family.weeklyContributions)) family.weeklyContributions = [];
    upsertContribution(family.memberContributions);
    upsertContribution(family.weeklyContributions);

    const prevLevel = family.level || 1;
    const nextLevel = resolveFamilyLevel(family.exp);
    if (nextLevel > prevLevel) {
      family.level = nextLevel;
      family.maxMembers = FAMILY_LEVEL_CONFIG[nextLevel]?.maxMembers || family.maxMembers;
    }

    await family.save();
    await recalculateFamilyRankings();
    if (nextLevel > prevLevel) {
      void emitFamilySystemNotice(
        String(family._id),
        `🎉 ${family.name} leveled up to Lv.${nextLevel} (${FAMILY_LEVEL_CONFIG[nextLevel]?.name})!`
      );
    }
  } catch (err: any) {
    console.warn('[Family] Contribution credit notice:', err?.message);
  }
};

export const SeededLevelConfigNote = true;

// Seed default approved families if collection is empty
const seedDefaultFamilies = async () => {
  const count = await Family.countDocuments();
  if (count === 0) {
    const adminUser = await User.findOne({}).select('_id');
    const leaderId = adminUser ? adminUser._id : null;
    if (leaderId) {
      await Family.create([
        {
          name: 'Royal Emperors',
          badgeText: 'ROYAL',
          avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200',
          cover: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800',
          notice: 'Top clan in Yaro. Only elite gifters and high-level callers allowed!',
          slogan: 'Conquer the throne, rule the night!',
          level: 4,
          exp: 58000,
          ranking: 1,
          diamondsEarned: 1500000,
          leader: leaderId,
          coLeaders: [],
          members: [leaderId],
          memberCount: 28,
          maxMembers: 100,
          approvalStatus: 'approved',
          isActive: true,
          diamondsPaidForCreation: 10000,
        },
        {
          name: 'Galaxy Warriors',
          badgeText: 'GLXY',
          avatar: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=200',
          cover: 'https://images.unsplash.com/photo-1506744038136-46273834b3fb?w=800',
          notice: 'Reaching for the stars! Friendly community with daily voice parties.',
          slogan: 'Shine brighter than the cosmos!',
          level: 3,
          exp: 24500,
          ranking: 2,
          diamondsEarned: 890000,
          leader: leaderId,
          coLeaders: [],
          members: [leaderId],
          memberCount: 19,
          maxMembers: 70,
          approvalStatus: 'approved',
          isActive: true,
          diamondsPaidForCreation: 10000,
        },
        {
          name: 'Sweet Harmony',
          badgeText: 'HARM',
          avatar: 'https://images.unsplash.com/photo-1517841905240-472988babdf9?w=200',
          cover: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=800',
          notice: 'Music, singing and friendship. Join our cozy rooms every evening!',
          slogan: 'Melodies that bind our souls.',
          level: 2,
          exp: 7200,
          ranking: 3,
          diamondsEarned: 420000,
          leader: leaderId,
          coLeaders: [],
          members: [leaderId],
          memberCount: 14,
          maxMembers: 40,
          approvalStatus: 'approved',
          isActive: true,
          diamondsPaidForCreation: 10000,
        },
      ]);
    }
  }
};

/**
 * Get all approved active families for Ranking / Explore screen
 */
export const getFamilies = async (req: Request, res: Response) => {
  try {
    await seedDefaultFamilies();
    const { search, limit = 50 } = req.query;

    const filter: any = {
      approvalStatus: 'approved',
      isActive: true,
    };

    if (search && typeof search === 'string' && search.trim()) {
      filter.$or = [
        { name: { $regex: search.trim(), $options: 'i' } },
        { badgeText: { $regex: search.trim(), $options: 'i' } },
        { slogan: { $regex: search.trim(), $options: 'i' } },
      ];
    }

    const families = await Family.find(filter)
      .populate('leader', FAMILY_USER_FIELDS)
      .populate('members', 'avatar image name userId level svipLevel')
      .sort({ ranking: 1, weeklyCoins: -1, diamondsEarned: -1, level: -1 })
      .limit(Number(limit))
      .lean();

    const lastWeekFamilies = [...families]
      .sort((a: any, b: any) => Number(b.lastWeekCoins || 0) - Number(a.lastWeekCoins || 0))
      .map(normalizeFamilyDoc);

    return sendResponse(res, 200, true, 'Approved families retrieved successfully', {
      families: families.map(normalizeFamilyDoc),
      lastWeekFamilies,
      weekEndsAt: getCurrentWeekWindow().weekEndsAt,
      levelConfig: FAMILY_LEVEL_CONFIG,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch families');
  }
};

/**
 * Get current user's active family (or pending application)
 * + Active voice rooms of clan members ("famly me jo jo hai kisne kisne room open kar rakha hai")
 * + Incoming invitations
 */
export const getMyFamily = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    // Find family where user is leader, co-leader, or member
    const family = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }, { coLeaders: userId }],
      approvalStatus: { $in: ['approved', 'pending'] },
    })
      .populate('leader', FAMILY_USER_FIELDS)
      .populate('coLeaders', FAMILY_USER_FIELDS)
      .populate('members', FAMILY_USER_FIELDS)
      .populate('memberContributions.user', FAMILY_USER_FIELDS)
      .populate('weeklyContributions.user', FAMILY_USER_FIELDS)
      .populate('lastWeekContributions.user', FAMILY_USER_FIELDS)
      .populate('joinRequests.user', FAMILY_USER_FIELDS)
      .populate('invitations.inviter', FAMILY_USER_FIELDS)
      .lean();

    // Query incoming invitations for current user across any approved family
    const incomingInvitations = await Family.find({
      'invitations.invitee': userId,
      'invitations.status': 'pending',
      approvalStatus: 'approved',
      isActive: true,
    })
      .populate('leader', 'name userName avatar level userId')
      .populate('invitations.inviter', 'name userName avatar level userId')
      .select('name badgeText avatar level memberCount ranking invitations')
      .lean();

    const formattedInvites = incomingInvitations.map((fam: any) => {
      const invite = fam.invitations.find(
        (inv: any) => String(inv.invitee) === String(userId) && inv.status === 'pending'
      );
      return {
        familyId: fam._id,
        familyName: fam.name,
        familyAvatar: fam.avatar,
        badgeText: fam.badgeText,
        level: fam.level,
        inviter: invite?.inviter || fam.leader,
        invitedAt: invite?.invitedAt,
        invitationId: invite?._id,
      };
    });

    if (!family) {
      return sendResponse(res, 200, true, 'No family joined', {
        family: null,
        myInvitations: formattedInvites,
        levelConfig: CLAN_LEVEL_CONFIG,
      });
    }

    const isLeader = String((family.leader as any)?._id || family.leader) === String(userId);
    const isCoLeader = (family.coLeaders || []).some(
      (cl: any) => String(cl?._id || cl) === String(userId)
    );

    const todayStr = new Date().toISOString().slice(0, 10);
    const isCheckedInToday = (family.checkins || []).some(
      (chk: any) => String(chk?.user) === String(userId) && chk?.date === todayStr
    );

    // Look up any active voice rooms opened by clan members
    const memberIds = (family.members || []).map((m: any) => m._id || m);
    const activeRooms = await formatFamilyRooms(memberIds);

    // Pending membership requests (for Leader / Co-Leaders)
    const pendingRequests = (family.joinRequests || []).filter(
      (reqItem: any) => reqItem.status === 'pending'
    );

    const currentLevel = family.level || 1;
    const nextLevelTarget =
      currentLevel < 16
        ? FAMILY_LEVEL_CONFIG[currentLevel + 1]?.expRequired
        : FAMILY_LEVEL_CONFIG[16].expRequired;
    const currentUserDoc: any = await User.findById(userId).select('svipLevel').lean();
    const weeklySupport = buildWeeklySupportData(family, String(userId));
    const dailyTasks = buildDailyTasksData(family, String(userId), Number(currentUserDoc?.svipLevel || 0));

    return sendResponse(res, 200, true, 'My family details retrieved', {
      family: normalizeFamilyDoc(family),
      isLeader,
      isCoLeader,
      isCheckedInToday,
      activeRooms,
      pendingRequests,
      myInvitations: formattedInvites,
      levelConfig: FAMILY_LEVEL_CONFIG,
      nextLevelExp: nextLevelTarget,
      weeklySupport,
      dailyTasks,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch user family');
  }
};

/**
 * Get family details by ID
 */
export const getFamilyById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendResponse(res, 400, false, 'Invalid Family ID');
    }

    const family = await Family.findById(id)
      .populate('leader', FAMILY_USER_FIELDS)
      .populate('coLeaders', FAMILY_USER_FIELDS)
      .populate('members', FAMILY_USER_FIELDS)
      .populate('memberContributions.user', FAMILY_USER_FIELDS)
      .populate('weeklyContributions.user', FAMILY_USER_FIELDS)
      .populate('lastWeekContributions.user', FAMILY_USER_FIELDS)
      .lean();

    if (!family) {
      return sendResponse(res, 404, false, 'Family not found');
    }
    const memberIds = (family.members || []).map((m: any) => m._id || m);
    const activeRooms = await formatFamilyRooms(memberIds);
    const currentLevel = family.level || 1;
    const nextLevelTarget =
      currentLevel < 16
        ? FAMILY_LEVEL_CONFIG[currentLevel + 1]?.expRequired
        : FAMILY_LEVEL_CONFIG[16].expRequired;
    return sendResponse(res, 200, true, 'Family details retrieved', {
      family: normalizeFamilyDoc(family),
      activeRooms,
      nextLevelExp: nextLevelTarget,
      levelConfig: FAMILY_LEVEL_CONFIG,
      weeklySupport: buildWeeklySupportData(family),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch family');
  }
};

/**
 * Create a new Family
 * Cost: 10,000 Diamonds
 * Admin Approval: Saved as approvalStatus = 'pending', sends request to Admin Panel
 */
export const createFamily = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const user = await User.findById(userId);
    if (!user) return sendResponse(res, 404, false, 'User not found');

    const userWealthLevel = Number((user as any).wealthLevel || (user as any).level || 1);
    const isFreeByWealth = userWealthLevel > 35;
    const CREATION_COST = isFreeByWealth ? 0 : 500000;
    const userDiamonds = Number(user.diamonds || 0);

    if (CREATION_COST > 0 && userDiamonds < CREATION_COST) {
      return sendResponse(
        res,
        400,
        false,
        `Insufficient Coins! Creating a family requires ${CREATION_COST.toLocaleString()} Coins (free for Wealth Lv.35+). Your balance is ${userDiamonds.toLocaleString()} Coins.`
      );
    }

    const { name, badgeText, badge, notice, slogan, avatar, cover } = req.body;
    const finalBadge = (badgeText || badge || 'YARO').trim().toUpperCase().slice(0, 8);
    const finalName = (name || '').trim().slice(0, 20);
    const finalNotice = String(notice || slogan || 'Welcome to our family!').trim().slice(0, 300);

    if (!finalName) {
      return sendResponse(res, 400, false, 'Family name is required');
    }
    if (!finalBadge) {
      return sendResponse(res, 400, false, 'Family tag is required');
    }

    // Check if user is already in an active or pending family
    const existingFamily = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }],
      approvalStatus: { $in: ['pending', 'approved'] },
    });
    if (existingFamily) {
      return sendResponse(
        res,
        400,
        false,
        existingFamily.approvalStatus === 'pending'
          ? 'You already have a clan creation application under review by the Admin team.'
          : 'You are already a member of a clan. Please leave it before creating a new one.'
      );
    }

    const existingName = await Family.findOne({
      name: { $regex: `^${finalName}$`, $options: 'i' },
      approvalStatus: { $in: ['pending', 'approved'] },
    });
    if (existingName) {
      return sendResponse(res, 400, false, 'Family name is already taken. Please choose another name.');
    }

    // Deduct creation fee from user if applicable
    if (CREATION_COST > 0) {
      user.diamonds = userDiamonds - CREATION_COST;
      await user.save();
    }

    const totalCount = await Family.countDocuments();

    // Create clan in 'pending' status for admin approval
    const family = await Family.create({
      name: finalName,
      badgeText: finalBadge,
      notice: finalNotice,
      slogan: slogan || finalNotice,
      avatar: avatar || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200',
      cover: cover || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800',
      leader: userId,
      members: [userId],
      coLeaders: [],
      memberCount: 1,
      maxMembers: 50, // Level 1 starts with 50 members max
      level: 1,
      exp: 0,
      ranking: totalCount + 1,
      diamondsEarned: 0,
      weekKey: getCurrentWeekWindow().weekKey,
      isActive: false, // Inactive until admin approves
      approvalStatus: 'pending',
      diamondsPaidForCreation: CREATION_COST,
    });

    const populated = await Family.findById(family._id)
      .populate('leader', 'name userName avatar level userId')
      .populate('members', 'name userName avatar level userId')
      .lean();

    return sendResponse(
      res,
      201,
      true,
      isFreeByWealth
        ? 'Family application submitted and is now Under Review by Admin (Free with Wealth Lv.35+).'
        : `Family application submitted and is now Under Review by Admin (${CREATION_COST.toLocaleString()} Coins deducted).`,
      {
        family: populated,
        remainingDiamonds: user.diamonds,
      }
    );
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to create family');
  }
};

/**
 * Send Join Request to a Family
 */
export const requestJoinFamily = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    const { message } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendResponse(res, 400, false, 'Invalid Family ID');
    }

    const family = await Family.findById(id);
    if (!family || !family.isActive || family.approvalStatus !== 'approved') {
      return sendResponse(res, 404, false, 'Family not found or not currently active');
    }

    // Check if user is already in any approved clan
    const alreadyInFamily = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }],
      approvalStatus: 'approved',
      isActive: true,
    });
    if (alreadyInFamily) {
      return sendResponse(res, 400, false, `You are already a member of "${alreadyInFamily.name}". Please leave it first.`);
    }

    // Check clan capacity based on level
    const maxCapacity = family.maxMembers || CLAN_LEVEL_CONFIG[family.level || 1]?.maxMembers || 20;
    if (family.members.length >= maxCapacity) {
      return sendResponse(res, 400, false, 'This clan has reached its maximum member capacity for its current level.');
    }

    // Check if already requested
    const existingReq = family.joinRequests.find(
      (r) => String(r.user) === String(userId) && r.status === 'pending'
    );
    if (existingReq) {
      return sendResponse(res, 400, false, 'You already have a pending join request with this clan.');
    }

    family.joinRequests.push({
      user: userId,
      message: message || 'I would love to join your clan!',
      requestedAt: new Date(),
      status: 'pending',
    });

    await family.save();

    return sendResponse(res, 200, true, `Join request sent to "${family.name}" leadership! 🛡️`, {
      familyId: family._id,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to send join request');
  }
};

/**
 * Leader / Co-Leader handles Join Request (Accept / Reject)
 */
export const handleJoinRequest = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id, requestId } = req.params;
    const { action } = req.body; // 'accept' | 'reject'

    const family = await Family.findById(id);
    if (!family || !family.isActive) {
      return sendResponse(res, 404, false, 'Family not found');
    }

    const isLeader = String(family.leader) === String(userId);
    const isCoLeader = family.coLeaders.some((cl) => String(cl) === String(userId));
    if (!isLeader && !isCoLeader) {
      return sendResponse(res, 403, false, 'Only the Clan Leader or Co-Leaders can handle join requests');
    }

    const reqItem = family.joinRequests.find((r) => String(r._id) === String(requestId));
    if (!reqItem || reqItem.status !== 'pending') {
      return sendResponse(res, 404, false, 'Request not found or already processed');
    }

    if (action === 'reject') {
      reqItem.status = 'rejected';
      await family.save();
      return sendResponse(res, 200, true, 'Join request rejected');
    }

    if (action === 'accept') {
      // Check capacity
      const maxCapacity = family.maxMembers || CLAN_LEVEL_CONFIG[family.level || 1]?.maxMembers || 20;
      if (family.members.length >= maxCapacity) {
        return sendResponse(res, 400, false, `Clan is full at Lv.${family.level} capacity (${maxCapacity} members).`);
      }

      // Check applicant isn't in another clan
      const applicantId = reqItem.user;
      const otherClan = await Family.findOne({
        _id: { $ne: family._id },
        $or: [{ members: applicantId }, { leader: applicantId }],
        approvalStatus: 'approved',
        isActive: true,
      });
      if (otherClan) {
        reqItem.status = 'rejected';
        await family.save();
        return sendResponse(res, 400, false, 'Applicant has already joined another clan.');
      }

      if (!family.members.some((m) => String(m) === String(applicantId))) {
        family.members.push(applicantId);
        family.memberCount = family.members.length;
      }
      reqItem.status = 'accepted';
      await family.save();

      return sendResponse(res, 200, true, 'Member welcomed into the clan! 🎉', {
        memberCount: family.memberCount,
      });
    }

    return sendResponse(res, 400, false, 'Invalid action');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to process request');
  }
};

/**
 * Leader / Co-Leader invites a user to the clan by Numeric ID
 */
export const inviteToFamily = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    const { targetNumericId, targetId } = req.body;

    const family = await Family.findById(id);
    if (!family || !family.isActive || family.approvalStatus !== 'approved') {
      return sendResponse(res, 404, false, 'Family not found or not active');
    }

    const isLeader = String(family.leader) === String(userId);
    const isCoLeader = family.coLeaders.some((cl) => String(cl) === String(userId));
    if (!isLeader && !isCoLeader) {
      return sendResponse(res, 403, false, 'Only Clan Leader or Co-Leaders can invite members');
    }

    const lookupQuery = targetNumericId
      ? { userId: Number(targetNumericId) }
      : { _id: targetId };

    const targetUser = await User.findOne(lookupQuery);
    if (!targetUser) {
      return sendResponse(res, 404, false, 'User not found. Please verify the numeric ID.');
    }

    if (String(targetUser._id) === String(userId)) {
      return sendResponse(res, 400, false, 'You cannot invite yourself');
    }

    // Check if target is already in clan
    if (family.members.some((m) => String(m) === String(targetUser._id))) {
      return sendResponse(res, 400, false, 'User is already a member of this clan');
    }

    // Check if already invited
    const existingInvite = family.invitations.find(
      (inv) => String(inv.invitee) === String(targetUser._id) && inv.status === 'pending'
    );
    if (existingInvite) {
      return sendResponse(res, 400, false, 'An invitation has already been sent to this user.');
    }

    family.invitations.push({
      invitee: targetUser._id as any,
      inviter: userId,
      invitedAt: new Date(),
      status: 'pending',
    });

    await family.save();

    return sendResponse(res, 200, true, `Invitation sent to ${targetUser.name || 'user'}! 💌`, {
      targetUserName: targetUser.name,
      targetUserId: targetUser.userId,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to send invitation');
  }
};

/**
 * Invitee responds to clan invitation (Accept / Decline)
 */
export const respondFamilyInvitation = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { familyId, invitationId } = req.params;
    const { action } = req.body; // 'accept' | 'decline'

    const family = await Family.findById(familyId);
    if (!family || !family.isActive || family.approvalStatus !== 'approved') {
      return sendResponse(res, 404, false, 'Clan not found or inactive');
    }

    const invite = family.invitations.find(
      (inv) => String(inv._id) === String(invitationId) && String(inv.invitee) === String(userId)
    );
    if (!invite || invite.status !== 'pending') {
      return sendResponse(res, 404, false, 'Invitation not found or already processed');
    }

    if (action === 'decline' || action === 'reject') {
      invite.status = 'rejected';
      await family.save();
      return sendResponse(res, 200, true, 'Clan invitation declined.');
    }

    if (action === 'accept') {
      // Check user not in another clan
      const inClan = await Family.findOne({
        _id: { $ne: family._id },
        $or: [{ members: userId }, { leader: userId }],
        approvalStatus: 'approved',
        isActive: true,
      });
      if (inClan) {
        return sendResponse(res, 400, false, `You are already in "${inClan.name}". Please leave it first.`);
      }

      // Check capacity
      const maxCapacity = family.maxMembers || CLAN_LEVEL_CONFIG[family.level || 1]?.maxMembers || 20;
      if (family.members.length >= maxCapacity) {
        return sendResponse(res, 400, false, 'This clan is full.');
      }

      if (!family.members.some((m) => String(m) === String(userId))) {
        family.members.push(userId);
        family.memberCount = family.members.length;
      }
      invite.status = 'accepted';
      await family.save();

      return sendResponse(res, 200, true, `Joined "${family.name}"! Welcome to the clan! 👑`, {
        family,
      });
    }

    return sendResponse(res, 400, false, 'Invalid response action');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to respond to invitation');
  }
};

/**
 * Leave current family
 */
export const leaveFamily = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const family = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }, { coLeaders: userId }],
      isActive: true,
    });

    if (!family) {
      return sendResponse(res, 404, false, 'You are not part of any active family');
    }

    const isLeader = String(family.leader) === String(userId);

    if (isLeader && family.members.length <= 1) {
      family.isActive = false;
      await family.save();
      return sendResponse(res, 200, true, 'You were the last member. Family has been dissolved.');
    }

    if (isLeader) {
      const nextLeaderId = family.coLeaders.length > 0
        ? family.coLeaders[0]
        : family.members.find((m) => String(m) !== String(userId));

      if (nextLeaderId) {
        family.leader = nextLeaderId;
        family.coLeaders = family.coLeaders.filter((cl) => String(cl) !== String(nextLeaderId));
      }
    }

    family.coLeaders = family.coLeaders.filter((cl) => String(cl) !== String(userId));
    family.members = family.members.filter((m) => String(m) !== String(userId));
    family.memberCount = family.members.length;

    await family.save();
    return sendResponse(res, 200, true, `You have left ${family.name}.`);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to leave family');
  }
};

/**
 * Member management: kick, promote to co-leader, demote
 */
export const manageMember = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id, memberId } = req.params;
    const { action } = req.body;

    const family = await Family.findById(id);
    if (!family || !family.isActive) {
      return sendResponse(res, 404, false, 'Family not found');
    }

    const isLeader = String(family.leader) === String(userId);
    const isCoLeader = family.coLeaders.some((cl) => String(cl) === String(userId));

    if (!isLeader && !isCoLeader) {
      return sendResponse(res, 403, false, 'Only the Leader or Co-Leaders can manage members');
    }

    if (String(memberId) === String(family.leader)) {
      return sendResponse(res, 400, false, 'Cannot perform this action on the family leader');
    }

    if (action === 'kick') {
      if (!isLeader && family.coLeaders.some((cl) => String(cl) === String(memberId))) {
        return sendResponse(res, 403, false, 'Co-Leaders can only be kicked by the Leader');
      }
      family.members = family.members.filter((m) => String(m) !== String(memberId));
      family.coLeaders = family.coLeaders.filter((cl) => String(cl) !== String(memberId));
      family.memberCount = family.members.length;
      await family.save();
      return sendResponse(res, 200, true, 'Member kicked from family');
    }

    if (!isLeader) {
      return sendResponse(res, 403, false, 'Only the Family Leader can promote or transfer leadership');
    }

    // Check co-leader limit based on Level
    const maxCoLeaders = CLAN_LEVEL_CONFIG[family.level || 1]?.maxCoLeaders || 0;

    if (action === 'promote_co_leader') {
      if (family.coLeaders.length >= maxCoLeaders) {
        return sendResponse(
          res,
          400,
          false,
          `At Lv.${family.level}, your clan can have a maximum of ${maxCoLeaders} Co-Leader(s). Upgrade clan level to unlock more slots!`
        );
      }
      if (!family.coLeaders.some((cl) => String(cl) === String(memberId))) {
        family.coLeaders.push(new mongoose.Types.ObjectId(memberId));
        await family.save();
      }
      return sendResponse(res, 200, true, 'Member promoted to Co-Leader! ⭐');
    }

    if (action === 'demote_co_leader') {
      family.coLeaders = family.coLeaders.filter((cl) => String(cl) !== String(memberId));
      await family.save();
      return sendResponse(res, 200, true, 'Co-Leader demoted to regular member');
    }

    if (action === 'transfer_leader') {
      family.coLeaders = family.coLeaders.filter((cl) => String(cl) !== String(memberId));
      family.leader = new mongoose.Types.ObjectId(memberId);
      await family.save();
      return sendResponse(res, 200, true, 'Family leadership transferred successfully 👑');
    }

    return sendResponse(res, 400, false, 'Invalid management action');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to manage member');
  }
};

/**
 * Daily Clan Check-in (Roll Call)
 * Grants +50 EXP and +10 clan diamonds
 * Auto checks level up according to 4 levels!
 */
export const familyCheckin = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const family = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }, { coLeaders: userId }],
      approvalStatus: 'approved',
      isActive: true,
    });

    if (!family) {
      return sendResponse(res, 404, false, 'You are not part of an active approved clan');
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const alreadyCheckedIn = (family.checkins || []).some(
      (chk: any) => String(chk?.user) === String(userId) && chk?.date === todayStr
    );

    if (alreadyCheckedIn) {
      return sendResponse(res, 400, false, 'Already signed in to family today! Come back tomorrow.');
    }

    syncWeekWindowOnDoc(family);
    const userDoc: any = await User.findById(userId).select('svipLevel').lean();
    const svipLvl = Number(userDoc?.svipLevel || 0);
    const expGain = svipLvl >= 3 ? 15 : 5;
    const diamondsGain = 10;

    family.checkins.push({
      user: userId,
      date: todayStr,
    });

    family.exp = (family.exp || 0) + expGain;
    family.weeklyExp = Math.min(FAMILY_WEEKLY_EXP_CAP, (family.weeklyExp || 0) + expGain);
    family.diamondsEarned = (family.diamondsEarned || 0) + diamondsGain;
    family.weeklyCoins = (family.weeklyCoins || 0) + diamondsGain;

    if (!Array.isArray(family.memberContributions)) family.memberContributions = [];
    if (!Array.isArray(family.weeklyContributions)) family.weeklyContributions = [];
    const upsertContrib = (list: any[]) => {
      const existing = list.find((c: any) => String(c.user) === String(userId));
      if (existing) {
        existing.exp = (existing.exp || 0) + expGain;
        existing.coins = (existing.coins || 0) + diamondsGain;
        existing.updatedAt = new Date();
      } else {
        list.push({
          user: new mongoose.Types.ObjectId(String(userId)),
          exp: expGain,
          coins: diamondsGain,
          updatedAt: new Date(),
        });
      }
    };
    upsertContrib(family.memberContributions);
    upsertContrib(family.weeklyContributions);

    const prevLevel = family.level || 1;
    const nextLevel = resolveFamilyLevel(family.exp);
    let leveledUp = false;

    if (nextLevel > prevLevel) {
      family.level = nextLevel;
      family.maxMembers = FAMILY_LEVEL_CONFIG[nextLevel]?.maxMembers || 50;
      leveledUp = true;
    }

    await family.save();
    await recalculateFamilyRankings();
    if (leveledUp) {
      void emitFamilySystemNotice(
        String(family._id),
        `🎉 ${family.name} leveled up to Lv.${family.level} (${FAMILY_LEVEL_CONFIG[family.level]?.name})!`
      );
    }

    return sendResponse(
      res,
      200,
      true,
      leveledUp
        ? `Sign-in complete! Family leveled up to Lv.${family.level}! 🌟`
        : `Family sign-in complete! +${expGain} EXP earned ✨`,
      {
        familyLevel: family.level,
        familyExp: family.exp,
        diamondsEarned: family.diamondsEarned,
        leveledUp,
        dailyTasks: buildDailyTasksData(family, String(userId), svipLvl),
      }
    );
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Check-in failed');
  }
};

/**
 * Update family announcement
 */
export const updateFamilyNotice = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    const { notice, slogan } = req.body;

    const family = await Family.findById(id);
    if (!family || !family.isActive) {
      return sendResponse(res, 404, false, 'Family not found');
    }

    const isLeader = String(family.leader) === String(userId);
    const isCoLeader = family.coLeaders.some((cl) => String(cl) === String(userId));
    if (!isLeader && !isCoLeader) {
      return sendResponse(res, 403, false, 'Only Leader or Co-Leaders can update family notices');
    }

    if (notice !== undefined) family.notice = String(notice).trim();
    if (slogan !== undefined) family.slogan = String(slogan).trim();

    await family.save();
    return sendResponse(res, 200, true, 'Family announcement updated successfully! 📢', { family: normalizeFamilyDoc(family) });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to update notice');
  }
};

/**
 * Leader / Co-Leader updates Family Profile (Avatar, Name, Badge, Slogan, Notice)
 */
export const updateFamilyDetails = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendResponse(res, 400, false, 'Invalid Family ID');
    }
    const family = await Family.findById(id);
    if (!family || !family.isActive) {
      return sendResponse(res, 404, false, 'Family not found');
    }
    const isLeader = String(family.leader) === String(userId);
    const isCoLeader = family.coLeaders.some((cl) => String(cl) === String(userId));
    if (!isLeader && !isCoLeader) {
      return sendResponse(res, 403, false, 'Only Leader or Co-Leaders can update family settings');
    }

    const { name, badgeText, badge, notice, slogan, avatar, cover, badgeColor } = req.body;
    if (name !== undefined && isLeader) {
      const cleanName = String(name).trim();
      if (!cleanName) return sendResponse(res, 400, false, 'Family name cannot be empty');
      if (cleanName.toLowerCase() !== family.name.toLowerCase()) {
        const dup = await Family.findOne({
          _id: { $ne: family._id },
          name: { $regex: `^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
          approvalStatus: { $in: ['pending', 'approved'] },
        });
        if (dup) return sendResponse(res, 400, false, 'A clan with this name already exists');
        family.name = cleanName;
      }
    }
    if ((badgeText !== undefined || badge !== undefined) && isLeader) {
      const cleanBadge = String(badgeText || badge).trim().toUpperCase().slice(0, 8);
      if (cleanBadge) family.badgeText = cleanBadge;
    }
    if (notice !== undefined) family.notice = String(notice).trim();
    if (slogan !== undefined) family.slogan = String(slogan).trim();
    if (avatar !== undefined && String(avatar).trim()) family.avatar = String(avatar).trim();
    if (cover !== undefined && String(cover).trim()) family.cover = String(cover).trim();
    if (badgeColor !== undefined && String(badgeColor).trim()) family.badgeColor = String(badgeColor).trim();

    await family.save();
    return sendResponse(res, 200, true, 'Family details updated successfully!', { family: normalizeFamilyDoc(family) });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to update family details');
  }
};

const verifyFamilyMembership = async (familyId: string, userId: string) => {
  if (!mongoose.Types.ObjectId.isValid(familyId)) return null;
  const family = await Family.findOne({
    _id: familyId,
    $or: [{ leader: userId }, { coLeaders: userId }, { members: userId }],
    isActive: true,
    approvalStatus: 'approved',
  });
  return family;
};

/**
 * Get Family Group Chat Messages
 */
export const getFamilyMessages = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    const family = await verifyFamilyMembership(id, String(userId));
    if (!family) {
      return sendResponse(res, 403, false, 'Only approved family members can access group chat');
    }

    const limit = Math.min(100, Math.max(10, Number(req.query.limit || 50)));
    const messages = await FamilyMessage.find({ familyId: family._id })
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('sender', 'name userName avatar image level userId role')
      .lean();

    return sendResponse(res, 200, true, 'Family messages retrieved', {
      messages: messages.reverse(),
      family: normalizeFamilyDoc(family),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to load family chat');
  }
};

/**
 * Send Family Group Chat Message (text or image)
 */
export const sendFamilyMessage = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    const { text, mediaUrl, type } = req.body;
    const family = await verifyFamilyMembership(id, String(userId));
    if (!family) {
      return sendResponse(res, 403, false, 'Only approved family members can send messages');
    }

    const cleanText = String(text || '').trim();
    const cleanMedia = String(mediaUrl || '').trim();
    const msgType = type === 'image' && cleanMedia ? 'image' : 'text';
    if (!cleanText && !cleanMedia) {
      return sendResponse(res, 400, false, 'Message text or media is required');
    }

    const created = await FamilyMessage.create({
      familyId: family._id,
      sender: userId,
      type: msgType,
      text: cleanText,
      mediaUrl: cleanMedia,
    });
    const populated = await FamilyMessage.findById(created._id)
      .populate('sender', 'name userName avatar image level userId role')
      .lean();

    const io = getIOOptional();
    if (io && populated) {
      io.to(`family:${String(family._id)}`).emit('family:message', populated);
    }

    return sendResponse(res, 201, true, 'Message sent', { message: populated });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to send message');
  }
};

/**
 * Send Lucky Coin Bag to Family Group Chat
 */
export const sendFamilyLuckyBag = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id } = req.params;
    const totalCoins = Math.floor(Number(req.body.totalCoins || req.body.amount || 0));
    const totalPackets = Math.min(20, Math.max(1, Math.floor(Number(req.body.totalPackets || 5))));
    const note = String(req.body.text || req.body.note || 'Best wishes to our Family!').trim();

    const family = await verifyFamilyMembership(id, String(userId));
    if (!family) {
      return sendResponse(res, 403, false, 'Only approved family members can send lucky bags');
    }
    if (!Number.isFinite(totalCoins) || totalCoins < totalPackets || totalCoins < 10) {
      return sendResponse(res, 400, false, `Minimum lucky bag amount is ${Math.max(10, totalPackets)} Coins`);
    }

    const updatedSender: any = await User.findOneAndUpdate(
      { _id: userId, diamonds: { $gte: totalCoins } },
      { $inc: { diamonds: -totalCoins } },
      { new: true }
    ).select('diamonds name');
    if (!updatedSender) {
      return sendResponse(res, 400, false, 'Insufficient Coins balance for lucky bag');
    }

    const created = await FamilyMessage.create({
      familyId: family._id,
      sender: userId,
      type: 'lucky_bag',
      text: note,
      luckyBag: {
        totalCoins,
        remainingCoins: totalCoins,
        totalPackets,
        claims: [],
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    await creditFamilyContribution([String(userId)], totalCoins);

    const populated = await FamilyMessage.findById(created._id)
      .populate('sender', 'name userName avatar image level userId role')
      .lean();

    const io = getIOOptional();
    if (io && populated) {
      io.to(`family:${String(family._id)}`).emit('family:message', populated);
      io.to(`user:${String(userId)}`).emit('balanceUpdated', {
        diamonds: updatedSender.diamonds,
        coins: updatedSender.diamonds,
      });
    }

    return sendResponse(res, 201, true, `Sent ${totalCoins} Coins Lucky Bag to ${family.name}!`, {
      message: populated,
      remainingCoins: updatedSender.diamonds,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to send lucky bag');
  }
};

/**
 * Claim Coins from a Family Lucky Bag
 */
export const claimFamilyLuckyBag = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { id, messageId } = req.params;
    const family = await verifyFamilyMembership(id, String(userId));
    if (!family) {
      return sendResponse(res, 403, false, 'Only approved family members can claim lucky bags');
    }
    if (!mongoose.Types.ObjectId.isValid(messageId)) {
      return sendResponse(res, 400, false, 'Invalid lucky bag message ID');
    }

    const msg = await FamilyMessage.findOne({ _id: messageId, familyId: family._id, type: 'lucky_bag' });
    if (!msg || !msg.luckyBag) {
      return sendResponse(res, 404, false, 'Lucky bag not found');
    }
    const existingClaim = (msg.luckyBag.claims || []).find((c) => String(c.user) === String(userId));
    if (existingClaim) {
      return sendResponse(res, 400, false, `You already claimed ${existingClaim.amount} Coins from this bag.`);
    }
    const claimsCount = msg.luckyBag.claims.length;
    const packetsLeft = Math.max(0, (msg.luckyBag.totalPackets || 0) - claimsCount);
    const coinsLeft = Number(msg.luckyBag.remainingCoins || 0);
    if (packetsLeft <= 0 || coinsLeft <= 0) {
      return sendResponse(res, 400, false, 'All lucky bag packets have been claimed!');
    }

    const claimer: any = await User.findById(userId).select('name image avatar diamonds').lean();
    const minReserve = packetsLeft - 1;
    const maxForThisPacket = Math.max(1, coinsLeft - minReserve);
    const reward = packetsLeft === 1
      ? coinsLeft
      : Math.max(1, Math.floor(Math.random() * Math.min(maxForThisPacket, Math.max(1, Math.ceil((coinsLeft / packetsLeft) * 2)))) + 1);

    const atomicClaim = await FamilyMessage.findOneAndUpdate(
      {
        _id: msg._id,
        'luckyBag.remainingCoins': { $gte: reward },
        'luckyBag.claims.user': { $ne: userId },
      },
      {
        $inc: { 'luckyBag.remainingCoins': -reward },
        $push: {
          'luckyBag.claims': {
            user: userId,
            userName: claimer?.name || 'Member',
            avatar: claimer?.image || claimer?.avatar || '',
            amount: reward,
            claimedAt: new Date(),
          },
        },
      },
      { new: true }
    ).populate('sender', 'name userName avatar image level userId role').lean();

    if (!atomicClaim) {
      return sendResponse(res, 400, false, 'Lucky bag was just claimed by another member. Try again!');
    }

    const updatedClaimer: any = await User.findByIdAndUpdate(
      userId,
      { $inc: { diamonds: reward } },
      { new: true }
    ).select('diamonds');

    const io = getIOOptional();
    if (io) {
      io.to(`family:${String(family._id)}`).emit('family:lucky_bag_updated', atomicClaim);
      if (updatedClaimer) {
        io.to(`user:${String(userId)}`).emit('balanceUpdated', {
          diamonds: updatedClaimer.diamonds,
          coins: updatedClaimer.diamonds,
        });
      }
    }

    return sendResponse(res, 200, true, `You claimed ${reward} Coins! 🪙`, {
      claimedAmount: reward,
      message: atomicClaim,
      newBalance: updatedClaimer?.diamonds,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to claim lucky bag');
  }
};

/**
 * Get Recommended / Searched Users to Invite to Family
 */
export const getFamilyRecommendations = async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const q = String(req.query.q || '').trim();
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendResponse(res, 400, false, 'Invalid Family ID');
    }
    const family = await Family.findById(id).select('members leader coLeaders invitations').lean();
    if (!family) return sendResponse(res, 404, false, 'Family not found');

    const excludedIds = new Set<string>([
      String(family.leader),
      ...(family.coLeaders || []).map((x: any) => String(x)),
      ...(family.members || []).map((x: any) => String(x)),
      ...(family.invitations || [])
        .filter((inv: any) => inv.status === 'pending')
        .map((inv: any) => String(inv.invitee)),
    ]);

    const filter: any = {
      isDeleted: { $ne: true },
      isBanned: { $ne: true },
    };
    if (q) {
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const numeric = /^\d+$/.test(q) ? Number(q) : null;
      filter.$or = [
        ...(numeric !== null ? [{ userId: numeric }, { customDisplayId: q }] : []),
        { name: { $regex: escaped, $options: 'i' } },
        { userName: { $regex: escaped, $options: 'i' } },
      ];
    }

    const candidates = await User.find(filter)
      .select(FAMILY_USER_FIELDS)
      .sort({ isOnline: -1, wealthLevel: -1, level: -1 })
      .limit(35)
      .lean();

    const users = candidates
      .filter((u: any) => !excludedIds.has(String(u._id)))
      .slice(0, 20);

    return sendResponse(res, 200, true, 'Recommended users fetched', { users });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch recommendations');
  }
};

/**
 * Claim Daily Family Treasure Chest (Tier 1, 2, or 3)
 */
export const claimFamilyChest = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const tier = Number(req.body?.tier || 1);
    if (![1, 2, 3].includes(tier)) {
      return sendResponse(res, 400, false, 'Invalid treasure chest tier');
    }

    const family = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }, { coLeaders: userId }],
      approvalStatus: 'approved',
      isActive: true,
    });
    if (!family) return sendResponse(res, 404, false, 'You are not in an active approved family');

    const userDoc: any = await User.findById(userId).select('svipLevel diamonds').lean();
    const summary = buildDailyTasksData(family, String(userId), Number(userDoc?.svipLevel || 0));
    const chest = summary.treasureChests.find((c) => c.tier === tier);
    if (!chest) return sendResponse(res, 400, false, 'Treasure chest not found');
    if (chest.claimed) return sendResponse(res, 400, false, 'You have already claimed this chest today');
    if (chest.current < chest.target) {
      return sendResponse(
        res,
        400,
        false,
        `Chest unlocks at ${chest.target} members (${chest.current}/${chest.target} completed today).`
      );
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    if (!Array.isArray(family.chestClaims)) family.chestClaims = [];
    family.chestClaims.push({ user: userId, date: todayStr, tier });
    await family.save();

    const updated: any = await User.findByIdAndUpdate(
      userId,
      { $inc: { diamonds: chest.rewardCoins } },
      { new: true }
    ).select('diamonds');

    const io = getIOOptional();
    if (io && updated) {
      io.to(`user:${String(userId)}`).emit('balanceUpdated', {
        diamonds: updated.diamonds,
        coins: updated.diamonds,
      });
    }

    return sendResponse(res, 200, true, `Claimed ${chest.rewardCoins} Coins from Family Treasure Chest!`, {
      rewardCoins: chest.rewardCoins,
      newBalance: updated?.diamonds,
      dailyTasks: buildDailyTasksData(family, String(userId), Number(userDoc?.svipLevel || 0)),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to claim treasure chest');
  }
};

/**
 * Record 5-min Mic Session in Family Room (+50 Exp, max 600 Exp/user/day)
 */
export const completeFamilyMicTask = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const family = await Family.findOne({
      $or: [{ members: userId }, { leader: userId }, { coLeaders: userId }],
      approvalStatus: 'approved',
      isActive: true,
    });
    if (!family) return sendResponse(res, 404, false, 'You are not in an active approved family');

    syncWeekWindowOnDoc(family);
    const todayStr = new Date().toISOString().slice(0, 10);
    if (!Array.isArray(family.micClaims)) family.micClaims = [];
    const earnedToday = family.micClaims
      .filter((c: any) => c?.date === todayStr && String(c.user) === String(userId))
      .reduce((sum: number, c: any) => sum + Number(c.expEarned || 0), 0);

    if (earnedToday >= 600) {
      return sendResponse(res, 400, false, 'Daily limit of 600 Exp reached for Family room mic task.');
    }

    const capLeft = Math.max(0, FAMILY_WEEKLY_EXP_CAP - Number(family.weeklyExp || 0));
    const gain = Math.min(50, 600 - earnedToday, capLeft);
    if (gain <= 0) {
      return sendResponse(res, 400, false, 'Weekly Family EXP limit reached.');
    }

    family.micClaims.push({ user: userId, date: todayStr, expEarned: gain });
    family.exp = (family.exp || 0) + gain;
    family.weeklyExp = (family.weeklyExp || 0) + gain;
    const nextLevel = resolveFamilyLevel(family.exp);
    if (nextLevel > (family.level || 1)) {
      family.level = nextLevel;
      family.maxMembers = FAMILY_LEVEL_CONFIG[nextLevel]?.maxMembers || family.maxMembers;
    }

    await family.save();
    await recalculateFamilyRankings();
    const userDoc: any = await User.findById(userId).select('svipLevel').lean();
    return sendResponse(res, 200, true, `+${gain} Family Exp earned for mic activity!`, {
      expEarned: gain,
      familyLevel: family.level,
      familyExp: family.exp,
      dailyTasks: buildDailyTasksData(family, String(userId), Number(userDoc?.svipLevel || 0)),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to record mic task');
  }
};

/**
 * Fetch or auto-seed Official Customer Support Voice Room
 */
export const getSupportRoom = async (req: Request, res: Response) => {
  try {
    let supportRoom = await Room.findOne({
      $or: [
        { channelName: '1000000086' },
        { roomId: '1000000086' },
        { customDisplayId: '1000000086' },
        { category: 'Support' },
        { title: { $regex: 'Customer Support|Help & Support|Official Support', $options: 'i' } }
      ],
      isActive: true,
    })
      .populate('ownerId', 'name avatar userId')
      .lean();

    if (!supportRoom) {
      // Find admin or any host
      const hostUser: any = await User.findOne({ role: { $in: ['admin', 'superAdmin', 'owner'] } }) || await User.findOne({});
      const hostId = hostUser ? hostUser._id : new mongoose.Types.ObjectId();

      supportRoom = await Room.create({
        ownerId: hostId,
        channelName: '1000000086',
        roomId: '1000000086',
        customDisplayId: '1000000086',
        uniqueId: '1000000086',
        title: '🎧 Official Help & Support',
        category: 'Support',
        about: 'Official support center for Yaro users. Ask any questions about accounts, gifts, rooms, or clans!',
        mode: 'Public',
        seatCount: 8,
        isActive: true,
        coverImage: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=500',
      }) as any;
    }

    return sendResponse(res, 200, true, 'Customer support room retrieved', { room: supportRoom });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch support room');
  }
};

// Admin Controller Functions
export const adminGetFamilies = async (req: Request, res: Response) => {
  try {
    await seedDefaultFamilies();
    const { status } = req.query;
    const filter: any = {};
    if (status && typeof status === 'string' && status !== 'all') {
      filter.approvalStatus = status;
    }

    const families = await Family.find(filter)
      .populate('leader', 'name userName email phone avatar image userId diamonds')
      .sort({ createdAt: -1 })
      .lean();
    return sendResponse(res, 200, true, 'Admin families retrieved', { families: families.map(normalizeFamilyDoc) });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch families for admin');
  }
};

export const adminCreateFamily = async (req: any, res: Response) => {
  try {
    const adminId = req.user?.id || req.user?._id;
    const {
      name,
      badgeText,
      badge,
      badgeColor,
      avatar,
      cover,
      slogan,
      notice,
      maxMembers,
      leaderNumericId,
      ranking,
      level: requestedLevel,
      exp: requestedExp,
      weeklyExp,
      weeklyCoins,
      lastWeekCoins,
      diamondsEarned,
      familyRoomId,
      approvalStatus,
    } = req.body;
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      return sendResponse(res, 400, false, 'Family name is required');
    }

    const dup = await Family.findOne({
      name: { $regex: `^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
      approvalStatus: { $in: ['pending', 'approved'] },
    });
    if (dup) {
      return sendResponse(res, 400, false, 'A family with this name already exists');
    }

    let leaderDoc: any = null;
    if (leaderNumericId && !isNaN(Number(leaderNumericId))) {
      leaderDoc = await User.findOne({ userId: Number(leaderNumericId), isDeleted: false }).select('_id');
      if (!leaderDoc) {
        return sendResponse(res, 404, false, `No user found with ID ${leaderNumericId}`);
      }
    } else if (adminId) {
      leaderDoc = { _id: adminId };
    } else {
      leaderDoc = await User.findOne({}).select('_id');
    }

    const leaderObjId = leaderDoc?._id || new mongoose.Types.ObjectId();
    const totalCount = await Family.countDocuments();
    const numericExp = requestedExp !== undefined ? Math.max(0, Number(requestedExp) || 0) : undefined;
    const level =
      requestedLevel !== undefined
        ? Math.max(1, Math.min(16, Number(requestedLevel) || 1))
        : numericExp !== undefined
        ? resolveFamilyLevel(numericExp)
        : maxMembers && Number(maxMembers) >= 1800
        ? 16
        : maxMembers && Number(maxMembers) >= 750
        ? 9
        : maxMembers && Number(maxMembers) >= 300
        ? 5
        : 1;
    const resolvedExp = numericExp !== undefined ? numericExp : (FAMILY_LEVEL_CONFIG[level]?.expRequired || 0);
    const resolvedStatus = ['pending', 'approved', 'rejected'].includes(String(approvalStatus || ''))
      ? String(approvalStatus)
      : 'approved';

    const created = await Family.create({
      name: cleanName,
      badgeText: String(badgeText || badge || 'YARO').trim().toUpperCase().slice(0, 8),
      badgeColor: badgeColor || '#8B5CF6',
      avatar: avatar || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200',
      cover: cover || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800',
      slogan: slogan || 'United we rise, together we conquer!',
      notice: notice || slogan || 'Welcome to our Family! Let us conquer the leaderboards together.',
      familyRoomId: familyRoomId ? String(familyRoomId).trim() : '',
      level,
      exp: resolvedExp,
      weeklyExp: Math.max(0, Number(weeklyExp || 0)),
      weeklyCoins: Math.max(0, Number(weeklyCoins || 0)),
      lastWeekCoins: Math.max(0, Number(lastWeekCoins || 0)),
      weekKey: getCurrentWeekWindow().weekKey,
      leader: leaderObjId,
      coLeaders: [],
      members: [leaderObjId],
      memberCount: 1,
      maxMembers: Number(maxMembers) || FAMILY_LEVEL_CONFIG[level]?.maxMembers || 50,
      ranking: Number(ranking) || totalCount + 1,
      diamondsEarned: Math.max(0, Number(diamondsEarned || 0)),
      approvalStatus: resolvedStatus,
      isActive: resolvedStatus === 'approved',
      diamondsPaidForCreation: 0,
    });

    if (ranking === undefined) {
      await recalculateFamilyRankings();
    }
    const populated = await Family.findById(created._id)
      .populate('leader', 'name userName email phone avatar image userId diamonds')
      .lean();
    return sendResponse(res, 201, true, `Family "${cleanName}" created and activated!`, normalizeFamilyDoc(populated));
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to create family');
  }
};

export const adminApproveFamily = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const family = await Family.findById(id);
    if (!family) return sendResponse(res, 404, false, 'Family not found');

    family.approvalStatus = 'approved';
    family.isActive = true;
    await family.save();
    await recalculateFamilyRankings();

    return sendResponse(res, 200, true, `Clan "${family.name}" approved successfully! 👑`, { family: normalizeFamilyDoc(family) });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to approve family');
  }
};

export const adminRejectFamily = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const family = await Family.findById(id);
    if (!family) return sendResponse(res, 404, false, 'Family not found');

    family.approvalStatus = 'rejected';
    family.isActive = false;
    family.rejectionReason = reason || 'Clan creation guidelines not met';
    await family.save();

    // Refund creation fee paid (if any) back to creator
    const refundAmount =
      typeof family.diamondsPaidForCreation === 'number' ? family.diamondsPaidForCreation : 0;
    if (refundAmount > 0) {
      await User.findByIdAndUpdate(family.leader, {
        $inc: { diamonds: refundAmount },
      });
    }

    return sendResponse(
      res,
      200,
      true,
      refundAmount > 0
        ? `Family rejected. ${refundAmount.toLocaleString()} Coins refunded to applicant.`
        : 'Family application rejected.',
      { family }
    );
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to reject family');
  }
};

export const adminUpdateFamily = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await Family.findById(id);
    if (!existing) return sendResponse(res, 404, false, 'Family not found');

    const {
      name,
      badge,
      badgeText,
      badgeColor,
      avatar,
      cover,
      slogan,
      notice,
      familyRoomId,
      level,
      exp,
      weeklyExp,
      weeklyCoins,
      lastWeekCoins,
      diamondsEarned,
      maxMembers,
      ranking,
      approvalStatus,
      isActive,
      leaderNumericId,
    } = req.body;

    if (name !== undefined && String(name).trim()) {
      existing.name = String(name).trim().slice(0, 20);
    }
    if (badgeText !== undefined || badge !== undefined) {
      const cleanBadge = String(badgeText ?? badge ?? '').trim().toUpperCase().slice(0, 8);
      if (cleanBadge) existing.badgeText = cleanBadge;
    }
    if (badgeColor !== undefined) existing.badgeColor = String(badgeColor).trim();
    if (avatar !== undefined) existing.avatar = String(avatar).trim();
    if (cover !== undefined) existing.cover = String(cover).trim();
    if (slogan !== undefined) existing.slogan = String(slogan).trim();
    if (notice !== undefined) existing.notice = String(notice).trim();
    if (familyRoomId !== undefined) existing.familyRoomId = String(familyRoomId).trim();

    if (exp !== undefined && exp !== '') {
      existing.exp = Math.max(0, Number(exp) || 0);
    }
    if (level !== undefined && level !== '') {
      const nextLevel = Math.max(1, Math.min(16, Number(level) || 1));
      existing.level = nextLevel;
      if (exp === undefined) {
        existing.exp = FAMILY_LEVEL_CONFIG[nextLevel]?.expRequired || existing.exp;
      }
      if (maxMembers === undefined) {
        existing.maxMembers = FAMILY_LEVEL_CONFIG[nextLevel]?.maxMembers || existing.maxMembers;
      }
    } else if (exp !== undefined && exp !== '') {
      existing.level = resolveFamilyLevel(existing.exp);
      if (maxMembers === undefined) {
        existing.maxMembers = FAMILY_LEVEL_CONFIG[existing.level]?.maxMembers || existing.maxMembers;
      }
    }

    if (maxMembers !== undefined && maxMembers !== '') {
      existing.maxMembers = Math.max(1, Number(maxMembers) || 50);
    }
    if (weeklyExp !== undefined && weeklyExp !== '') {
      existing.weeklyExp = Math.max(0, Number(weeklyExp) || 0);
    }
    if (weeklyCoins !== undefined && weeklyCoins !== '') {
      existing.weeklyCoins = Math.max(0, Number(weeklyCoins) || 0);
    }
    if (lastWeekCoins !== undefined && lastWeekCoins !== '') {
      existing.lastWeekCoins = Math.max(0, Number(lastWeekCoins) || 0);
    }
    if (diamondsEarned !== undefined && diamondsEarned !== '') {
      existing.diamondsEarned = Math.max(0, Number(diamondsEarned) || 0);
    }
    if (ranking !== undefined && ranking !== '') {
      existing.ranking = Math.max(1, Number(ranking) || 1);
    }
    if (approvalStatus !== undefined && ['pending', 'approved', 'rejected'].includes(String(approvalStatus))) {
      existing.approvalStatus = approvalStatus;
      existing.isActive = approvalStatus === 'approved';
    }
    if (typeof isActive === 'boolean') {
      existing.isActive = isActive;
    }

    if (leaderNumericId !== undefined && String(leaderNumericId).trim() !== '') {
      const numericId = Number(leaderNumericId);
      if (isNaN(numericId)) {
        return sendResponse(res, 400, false, 'Leader Yaro ID must be numeric');
      }
      const newLeader = await User.findOne({ userId: numericId, isDeleted: false }).select('_id');
      if (!newLeader) {
        return sendResponse(res, 404, false, `No user found with ID ${numericId}`);
      }
      existing.leader = newLeader._id as any;
      if (!existing.members.some((m) => String(m) === String(newLeader._id))) {
        existing.members.push(newLeader._id as any);
        existing.memberCount = existing.members.length;
      }
    }

    await existing.save();
    if (ranking === undefined) {
      await recalculateFamilyRankings();
    }
    const updated = await Family.findById(existing._id)
      .populate('leader', 'name userName email phone avatar image userId diamonds')
      .lean();
    return sendResponse(res, 200, true, 'Family updated successfully', normalizeFamilyDoc(updated));
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to update family');
  }
};

export const adminDeleteFamily = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const deleted = await Family.findByIdAndDelete(id);
    if (!deleted) return sendResponse(res, 404, false, 'Family not found');
    await FamilyMessage.deleteMany({ familyId: id }).catch(() => {});
    await recalculateFamilyRankings();
    return sendResponse(res, 200, true, 'Family dissolved and deleted successfully', { id });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to delete family');
  }
};
