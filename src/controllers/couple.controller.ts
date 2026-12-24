import { Request, Response } from 'express';
import Couple, { CoupleProposal, RelationType } from '../models/couple.model';
import SystemConfig from '../models/systemConfig.model';
import sendResponse from '../utils/reponse';
import { User } from '../models/user.model';
import { getIO } from '../sockets';
import mongoose from 'mongoose';

export const RELATIONSHIP_LEVEL_THRESHOLDS = [
  { level: 1, expRequired: 0 },
  { level: 2, expRequired: 5000 },
  { level: 3, expRequired: 20000 },
  { level: 4, expRequired: 60000 },
  { level: 5, expRequired: 150000 },
  { level: 6, expRequired: 350000 },
  { level: 7, expRequired: 700000 },
  { level: 8, expRequired: 1500000 },
  { level: 9, expRequired: 3000000 },
  { level: 10, expRequired: 6000000 },
];

export const DEFAULT_RELATIONSHIP_SETTINGS = {
  proposalCosts: {
    cp: 100000,
    bestfriend: 75000,
    brother_sister: 50000,
  },
  penalties: {
    cp: 50000,
    bestfriend: 20000,
    brother_sister: 20000,
  },
  maxSlots: {
    cp: 1,
    bestfriend: 3,
    brother_sister: 5,
  },
};

export const RELATION_LABELS: Record<RelationType, { title: string; defaultBondTitle: string; defaultRing: string }> = {
  cp: { title: 'CP', defaultBondTitle: 'Eternal Soulmates', defaultRing: 'Diamond Promise Ring' },
  bestfriend: { title: 'Best Friend', defaultBondTitle: 'Besties Forever', defaultRing: 'Golden Friendship Star' },
  brother_sister: { title: 'Brother / Sister', defaultBondTitle: 'Lifelong Siblings', defaultRing: 'Royal Sibling Crest' },
};

export const normalizeRelationType = (raw: unknown, fallback: RelationType = 'cp'): RelationType => {
  const clean = String(raw || '').trim().toLowerCase().replace(/[\s/-]+/g, '_');
  if (clean === 'cp' || clean === 'couple' || clean === 'lover') return 'cp';
  if (clean === 'bestfriend' || clean === 'best_friend' || clean === 'bff' || clean === 'friend') return 'bestfriend';
  if (
    clean === 'brother_sister' ||
    clean === 'brothersister' ||
    clean === 'brother' ||
    clean === 'sister' ||
    clean === 'sibling' ||
    clean === 'bro_sis'
  ) {
    return 'brother_sister';
  }
  return fallback;
};

export const resolveGiftRelationType = (gift: any): RelationType | null => {
  const explicit = String(gift?.relationType || '').trim().toLowerCase();
  if (explicit === 'cp' || explicit === 'bestfriend' || explicit === 'brother_sister') {
    return explicit;
  }
  if (explicit === 'none') return null;
  const cat = String(gift?.category || '').trim().toLowerCase().replace(/[\s/-]+/g, '_');
  if (cat === 'cp' || cat === 'couple') return 'cp';
  if (cat === 'bestfriend' || cat === 'best_friend' || cat === 'bff') return 'bestfriend';
  if (cat === 'brother_sister' || cat === 'brothersister' || cat === 'bro_sis' || cat === 'sibling') {
    return 'brother_sister';
  }
  return null;
};

export const resolveRelationshipLevel = (intimacyScore: number): number => {
  const score = Math.max(0, Number(intimacyScore) || 0);
  let lvl = 1;
  for (const tier of RELATIONSHIP_LEVEL_THRESHOLDS) {
    if (score >= tier.expRequired) lvl = tier.level;
  }
  return lvl;
};

export const getNextLevelIntimacy = (level: number): number => {
  const next = RELATIONSHIP_LEVEL_THRESHOLDS.find((t) => t.level === Number(level || 1) + 1);
  return next ? next.expRequired : RELATIONSHIP_LEVEL_THRESHOLDS[RELATIONSHIP_LEVEL_THRESHOLDS.length - 1].expRequired;
};

export const getRelationshipConfig = async () => {
  const cfg: any = await SystemConfig.findOne({ key: 'global_config' })
    .select('isCpEnabled relationshipSettings')
    .lean();
  const penalties = {
    cp: Math.max(0, Number(cfg?.relationshipSettings?.penalties?.cp ?? DEFAULT_RELATIONSHIP_SETTINGS.penalties.cp)),
    bestfriend: Math.max(0, Number(cfg?.relationshipSettings?.penalties?.bestfriend ?? DEFAULT_RELATIONSHIP_SETTINGS.penalties.bestfriend)),
    brother_sister: Math.max(0, Number(cfg?.relationshipSettings?.penalties?.brother_sister ?? DEFAULT_RELATIONSHIP_SETTINGS.penalties.brother_sister)),
  };
  const maxSlots = {
    cp: Math.max(1, Number(cfg?.relationshipSettings?.maxSlots?.cp ?? DEFAULT_RELATIONSHIP_SETTINGS.maxSlots.cp)),
    bestfriend: Math.max(1, Number(cfg?.relationshipSettings?.maxSlots?.bestfriend ?? DEFAULT_RELATIONSHIP_SETTINGS.maxSlots.bestfriend)),
    brother_sister: Math.max(1, Number(cfg?.relationshipSettings?.maxSlots?.brother_sister ?? DEFAULT_RELATIONSHIP_SETTINGS.maxSlots.brother_sister)),
  };
  return {
    isCpEnabled: cfg?.isCpEnabled ?? true,
    relationshipSettings: { penalties, maxSlots },
  };
};

const buildRelationTypeFilter = (relType: RelationType) => {
  if (relType === 'cp') {
    return { $or: [{ relationType: 'cp' }, { relationType: { $exists: false } }, { relationType: null }] };
  }
  return { relationType: relType };
};

const formatRelationshipForUser = (doc: any, viewerId: string, penalties: Record<RelationType, number>) => {
  const relType: RelationType = normalizeRelationType(doc.relationType, 'cp');
  const isUser1 = String(doc.user1?._id || doc.user1) === String(viewerId);
  const partner = isUser1 ? doc.user2 : doc.user1;
  const selfUser = isUser1 ? doc.user1 : doc.user2;
  const anniversary = new Date(doc.anniversaryDate || doc.createdAt || Date.now());
  const daysTogether = Math.max(1, Math.floor((Date.now() - anniversary.getTime()) / (1000 * 60 * 60 * 24)));
  const level = Math.max(1, Number(doc.cpLevel || resolveRelationshipLevel(doc.intimacyScore || 0)));
  return {
    ...doc,
    relationType: relType,
    cpLevel: level,
    level,
    intimacyScore: Number(doc.intimacyScore || 0),
    nextLevelIntimacy: getNextLevelIntimacy(level),
    daysTogether,
    partner,
    selfUser,
    breakupPenalty: penalties[relType] ?? 20000,
  };
};

const USER_PUBLIC_FIELDS = 'name userName avatar image level userId gender svipLevel';

/**
 * Called automatically from GiftService.sendGift whenever a user sends a gift to another user.
 * STRICT RULE: Relationship EXP & Level increase ONLY when sender & receiver have an active
 * bond whose relationType matches the gift's relationType (e.g. CP gift -> CP bond only).
 */
export const recordRelationshipGiftExp = async (
  senderId: string | mongoose.Types.ObjectId,
  receiverId: string | mongoose.Types.ObjectId,
  gift: any,
  coinsAmount: number,
  roomId?: string
): Promise<any | null> => {
  try {
    const amount = Math.max(0, Number(coinsAmount) || 0);
    if (!senderId || !receiverId || amount <= 0) return null;
    if (String(senderId) === String(receiverId)) return null;

    const giftRelationType = resolveGiftRelationType(gift);
    if (!giftRelationType) return null; // Non-relation gifts never increase CP/BFF/Bro-Sis level

    const bond = await Couple.findOne({
      status: 'active',
      $and: [
        buildRelationTypeFilter(giftRelationType),
        {
          $or: [
            { user1: senderId, user2: receiverId },
            { user1: receiverId, user2: senderId },
          ],
        },
      ],
    });
    if (!bond) return null;

    const prevLevel = Number(bond.cpLevel || 1);
    const nextScore = Number(bond.intimacyScore || 0) + amount;
    const nextLevel = Math.max(prevLevel, resolveRelationshipLevel(nextScore));

    bond.intimacyScore = nextScore;
    bond.totalGiftCoins = Number(bond.totalGiftCoins || 0) + amount;
    bond.cpLevel = nextLevel;
    await bond.save();

    const payload = {
      bondId: String(bond._id),
      relationType: normalizeRelationType(bond.relationType, 'cp'),
      user1: String(bond.user1),
      user2: String(bond.user2),
      intimacyScore: bond.intimacyScore,
      cpLevel: bond.cpLevel,
      leveledUp: nextLevel > prevLevel,
      addedExp: amount,
    };

    try {
      const io = getIO();
      io.to(`user:${String(bond.user1)}`).emit('relationship:updated', payload);
      io.to(`user:${String(bond.user2)}`).emit('relationship:updated', payload);
      if (roomId) {
        io.to(String(roomId)).emit('relationship:updated', payload);
      }
    } catch (_) {}

    return payload;
  } catch (err: any) {
    console.warn('[Relationship] recordRelationshipGiftExp warning:', err?.message || err);
    return null;
  }
};

/**
 * Get active relationships leaderboard (filterable by ?relationType=cp|bestfriend|brother_sister|all)
 */
export const getCouples = async (req: Request, res: Response) => {
  try {
    const { isCpEnabled, relationshipSettings } = await getRelationshipConfig();
    if (!isCpEnabled) {
      return sendResponse(res, 200, true, 'Relationship system is currently hidden', {
        isCpEnabled: false,
        couples: [],
        relationshipSettings,
      });
    }

    const rawType = String(req.query?.relationType || '').trim().toLowerCase();
    const filter: any = { status: 'active' };
    if (rawType && rawType !== 'all') {
      Object.assign(filter, buildRelationTypeFilter(normalizeRelationType(rawType, 'cp')));
    }

    const couples = await Couple.find(filter)
      .populate('user1', USER_PUBLIC_FIELDS)
      .populate('user2', USER_PUBLIC_FIELDS)
      .sort({ cpLevel: -1, intimacyScore: -1 })
      .limit(100)
      .lean();

    const normalized = couples.map((c: any) => ({
      ...c,
      relationType: normalizeRelationType(c.relationType, 'cp'),
    }));

    return sendResponse(res, 200, true, 'Relationships retrieved successfully', {
      isCpEnabled: true,
      couples: normalized,
      relationshipSettings,
      levelThresholds: RELATIONSHIP_LEVEL_THRESHOLDS,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch relationships');
  }
};

/**
 * Get current user's CP, Best Friends, Brother/Sister bonds, proposals, and penalty config
 */
export const getMyCp = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const { isCpEnabled, relationshipSettings } = await getRelationshipConfig();

    const activeBonds = await Couple.find({
      $or: [{ user1: userId }, { user2: userId }],
      status: 'active',
    })
      .populate('user1', USER_PUBLIC_FIELDS)
      .populate('user2', USER_PUBLIC_FIELDS)
      .populate('loveWall.sender', USER_PUBLIC_FIELDS)
      .sort({ cpLevel: -1, intimacyScore: -1, createdAt: -1 })
      .lean();

    const relationships = activeBonds.map((b: any) =>
      formatRelationshipForUser(b, String(userId), relationshipSettings.penalties)
    );

    const cpBond = relationships.find((r) => r.relationType === 'cp') || null;
    const todayStr = new Date().toISOString().slice(0, 10);
    const isCheckedInToday = cpBond?.lastCheckinDate
      ? new Date(cpBond.lastCheckinDate).toISOString().slice(0, 10) === todayStr
      : false;

    const [incomingProposals, outgoingProposals] = await Promise.all([
      CoupleProposal.find({ receiver: userId, status: 'pending' })
        .populate('sender', USER_PUBLIC_FIELDS)
        .sort({ createdAt: -1 })
        .lean(),
      CoupleProposal.find({ sender: userId, status: 'pending' })
        .populate('receiver', USER_PUBLIC_FIELDS)
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    return sendResponse(res, 200, true, 'User relationships retrieved', {
      isCpEnabled,
      relationshipSettings,
      levelThresholds: RELATIONSHIP_LEVEL_THRESHOLDS,
      couple: cpBond,
      partner: cpBond?.partner || null,
      daysTogether: cpBond?.daysTogether || 0,
      isCheckedInToday,
      nextLevelIntimacy: cpBond?.nextLevelIntimacy || getNextLevelIntimacy(1),
      relationships,
      incomingProposals: incomingProposals.map((p: any) => ({
        ...p,
        relationType: normalizeRelationType(p.relationType, 'cp'),
      })),
      outgoingProposals: outgoingProposals.map((p: any) => ({
        ...p,
        relationType: normalizeRelationType(p.relationType, 'cp'),
      })),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch user relationships');
  }
};

/**
 * Public: Get active relationships for any user (Profile / OtherUserProfile Joint Display)
 * GET /api/couple/user/:userId
 */
export const getUserRelationships = async (req: Request, res: Response) => {
  try {
    const { isCpEnabled, relationshipSettings } = await getRelationshipConfig();
    if (!isCpEnabled) {
      return sendResponse(res, 200, true, 'Relationship system is hidden', {
        isCpEnabled: false,
        relationships: [],
      });
    }

    const rawId = String(req.params.userId || '').trim();
    if (!rawId) return sendResponse(res, 400, false, 'User ID is required');

    let targetObjectId: mongoose.Types.ObjectId | null = null;
    if (mongoose.Types.ObjectId.isValid(rawId)) {
      targetObjectId = new mongoose.Types.ObjectId(rawId);
    } else if (/^\d+$/.test(rawId)) {
      const u = await User.findOne({ userId: Number(rawId) }).select('_id').lean();
      if (u?._id) targetObjectId = u._id as any;
    }
    if (!targetObjectId) {
      return sendResponse(res, 200, true, 'No relationships found', {
        isCpEnabled: true,
        relationships: [],
      });
    }

    const activeBonds = await Couple.find({
      $or: [{ user1: targetObjectId }, { user2: targetObjectId }],
      status: 'active',
    })
      .populate('user1', USER_PUBLIC_FIELDS)
      .populate('user2', USER_PUBLIC_FIELDS)
      .sort({ cpLevel: -1, intimacyScore: -1 })
      .lean();

    const relationships = activeBonds.map((b: any) =>
      formatRelationshipForUser(b, String(targetObjectId), relationshipSettings.penalties)
    );

    return sendResponse(res, 200, true, 'User relationships retrieved', {
      isCpEnabled: true,
      relationships,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch user relationships');
  }
};

/**
 * Public / Room: Get active relationships between currently seated users in a Voice Room
 * GET /api/couple/room-bonds?userIds=id1,id2,...
 */
export const getRoomActiveBonds = async (req: Request, res: Response) => {
  try {
    const { isCpEnabled } = await getRelationshipConfig();
    if (!isCpEnabled) {
      return sendResponse(res, 200, true, 'Relationship system is hidden', {
        isCpEnabled: false,
        bonds: [],
      });
    }

    const rawParam = String(req.query?.userIds || '').trim();
    if (!rawParam) {
      return sendResponse(res, 200, true, 'No seated users', { isCpEnabled: true, bonds: [] });
    }

    const tokens = Array.from(new Set(rawParam.split(',').map((s) => s.trim()).filter(Boolean))).slice(0, 30);
    if (tokens.length < 2) {
      return sendResponse(res, 200, true, 'Need at least 2 users', { isCpEnabled: true, bonds: [] });
    }

    const objIds: mongoose.Types.ObjectId[] = [];
    const numIds: number[] = [];
    for (const t of tokens) {
      if (mongoose.Types.ObjectId.isValid(t)) objIds.push(new mongoose.Types.ObjectId(t));
      else if (/^\d+$/.test(t)) numIds.push(Number(t));
    }

    if (numIds.length > 0) {
      const resolvedUsers = await User.find({ userId: { $in: numIds } }).select('_id').lean();
      for (const u of resolvedUsers) {
        if (u?._id) objIds.push(u._id as any);
      }
    }

    const uniqueObjIds = Array.from(new Set(objIds.map(String))).map((id) => new mongoose.Types.ObjectId(id));
    if (uniqueObjIds.length < 2) {
      return sendResponse(res, 200, true, 'No matching seated users', { isCpEnabled: true, bonds: [] });
    }

    const bonds = await Couple.find({
      status: 'active',
      user1: { $in: uniqueObjIds },
      user2: { $in: uniqueObjIds },
    })
      .populate('user1', 'name userId avatar image')
      .populate('user2', 'name userId avatar image')
      .sort({ cpLevel: -1, intimacyScore: -1 })
      .lean();

    const formatted = bonds.map((b: any) => ({
      _id: String(b._id),
      relationType: normalizeRelationType(b.relationType, 'cp'),
      cpLevel: Number(b.cpLevel || 1),
      intimacyScore: Number(b.intimacyScore || 0),
      user1Id: String(b.user1?._id || b.user1),
      user1NumericId: b.user1?.userId ? String(b.user1.userId) : '',
      user2Id: String(b.user2?._id || b.user2),
      user2NumericId: b.user2?.userId ? String(b.user2.userId) : '',
    }));

    return sendResponse(res, 200, true, 'Room bonds retrieved', {
      isCpEnabled: true,
      bonds: formatted,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch room bonds');
  }
};

/**
 * Send a Relationship Proposal (CP / Best Friend / Brother-Sister)
 */
export const proposeCp = async (req: any, res: Response) => {
  try {
    const senderId = req.user?.id || req.user?._id;
    if (!senderId) return sendResponse(res, 401, false, 'Unauthorized');

    const { isCpEnabled, relationshipSettings } = await getRelationshipConfig();
    if (!isCpEnabled) {
      return sendResponse(res, 403, false, 'Relationship system is currently disabled.');
    }

    const { partnerNumericId, partnerId, ringName, ringImage, message, relationType: rawRelType } = req.body;
    const relType: RelationType = normalizeRelationType(rawRelType, 'cp');
    const relMeta = RELATION_LABELS[relType];
    const maxSlots = relationshipSettings.maxSlots[relType] || 1;
    const lookupTarget = partnerNumericId || partnerId;

    if (!lookupTarget) {
      return sendResponse(res, 400, false, 'Please enter partner numeric ID or select a user');
    }

    // Check sender slot capacity for this relationType
    const senderCount = await Couple.countDocuments({
      $and: [
        { $or: [{ user1: senderId }, { user2: senderId }], status: 'active' },
        buildRelationTypeFilter(relType),
      ],
    });
    if (senderCount >= maxSlots) {
      return sendResponse(
        res,
        400,
        false,
        `You already reached the maximum ${relMeta.title} limit (${maxSlots}). Break an existing bond first.`
      );
    }

    let targetUser = null;
    if (!isNaN(Number(lookupTarget))) {
      targetUser = await User.findOne({ userId: Number(lookupTarget) });
    }
    if (!targetUser && mongoose.Types.ObjectId.isValid(lookupTarget)) {
      targetUser = await User.findById(lookupTarget);
    }
    if (!targetUser) {
      targetUser = await User.findOne({ userName: String(lookupTarget).trim() });
    }
    if (!targetUser) {
      return sendResponse(res, 404, false, 'User not found. Please verify the numeric ID.');
    }

    const receiverId = targetUser._id;
    if (String(receiverId) === String(senderId)) {
      return sendResponse(res, 400, false, 'You cannot send a relationship invite to yourself!');
    }

    // Prevent duplicate active bond between same two users of same relationType
    const alreadyBonded = await Couple.findOne({
      status: 'active',
      $and: [
        buildRelationTypeFilter(relType),
        {
          $or: [
            { user1: senderId, user2: receiverId },
            { user1: receiverId, user2: senderId },
          ],
        },
      ],
    });
    if (alreadyBonded) {
      return sendResponse(res, 400, false, `You are already ${relMeta.title} with ${targetUser.name || 'this user'}.`);
    }

    // Check receiver slot capacity for this relationType
    const receiverCount = await Couple.countDocuments({
      $and: [
        { $or: [{ user1: receiverId }, { user2: receiverId }], status: 'active' },
        buildRelationTypeFilter(relType),
      ],
    });
    if (receiverCount >= maxSlots) {
      return sendResponse(
        res,
        400,
        false,
        `${targetUser.name || 'This user'} already reached the maximum ${relMeta.title} limit (${maxSlots}).`
      );
    }

    const existingProposal = await CoupleProposal.findOne({
      sender: senderId,
      receiver: receiverId,
      status: 'pending',
      ...buildRelationTypeFilter(relType),
    });
    if (existingProposal) {
      return sendResponse(res, 400, false, `You already have a pending ${relMeta.title} invite to this user.`);
    }

    const proposalCostsMap: Record<string, number> = DEFAULT_RELATIONSHIP_SETTINGS.proposalCosts;
    const proposalCost = Number(proposalCostsMap[relType] || 0);
    if (proposalCost > 0) {
      const updatedSender = await User.findOneAndUpdate(
        { _id: senderId, diamonds: { $gte: proposalCost } },
        { $inc: { diamonds: -proposalCost } },
        { new: true }
      );
      if (!updatedSender) {
        return sendResponse(
          res,
          400,
          false,
          `Insufficient Coins. Sending a ${relMeta.title} invite requires ${proposalCost.toLocaleString()} Coins.`
        );
      }
    }

    let proposal;
    try {
      proposal = await CoupleProposal.create({
        sender: senderId,
        receiver: receiverId,
        relationType: relType,
        ringName: ringName || relMeta.defaultRing,
        ringImage: ringImage || '',
        message: message || `Will you be my ${relMeta.title} on Yaro?`,
        status: 'pending',
      });
    } catch (createErr) {
      if (proposalCost > 0) {
        await User.findByIdAndUpdate(senderId, { $inc: { diamonds: proposalCost } }).catch(() => {});
      }
      throw createErr;
    }

    const populatedProposal = await CoupleProposal.findById(proposal._id)
      .populate('receiver', USER_PUBLIC_FIELDS)
      .lean();

    return sendResponse(res, 201, true, `${relMeta.title} invite sent to ${targetUser.name || 'partner'}!`, {
      proposal: populatedProposal,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to send invite');
  }
};

/**
 * Get pending proposals for current user
 */
export const getPendingProposals = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const [incoming, outgoing] = await Promise.all([
      CoupleProposal.find({ receiver: userId, status: 'pending' })
        .populate('sender', USER_PUBLIC_FIELDS)
        .sort({ createdAt: -1 })
        .lean(),
      CoupleProposal.find({ sender: userId, status: 'pending' })
        .populate('receiver', USER_PUBLIC_FIELDS)
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    return sendResponse(res, 200, true, 'Proposals retrieved', {
      incoming: incoming.map((p: any) => ({ ...p, relationType: normalizeRelationType(p.relationType, 'cp') })),
      outgoing: outgoing.map((p: any) => ({ ...p, relationType: normalizeRelationType(p.relationType, 'cp') })),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch proposals');
  }
};

/**
 * Respond to a Relationship Proposal (Accept / Decline)
 */
export const respondProposal = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { proposalId } = req.params;
    const { action } = req.body;

    if (!mongoose.Types.ObjectId.isValid(proposalId)) {
      return sendResponse(res, 400, false, 'Invalid proposal ID');
    }

    const proposal = await CoupleProposal.findById(proposalId);
    if (!proposal || proposal.status !== 'pending') {
      return sendResponse(res, 404, false, 'Proposal not found or already handled');
    }

    if (String(proposal.receiver) !== String(userId)) {
      return sendResponse(res, 403, false, 'You can only respond to proposals sent to you');
    }

    if (action === 'decline' || action === 'reject') {
      proposal.status = 'declined';
      await proposal.save();
      return sendResponse(res, 200, true, 'Proposal declined.');
    }

    if (action === 'accept') {
      const { relationshipSettings } = await getRelationshipConfig();
      const relType: RelationType = normalizeRelationType(proposal.relationType, 'cp');
      const relMeta = RELATION_LABELS[relType];
      const maxSlots = relationshipSettings.maxSlots[relType] || 1;

      const [senderCount, receiverCount, existingPair] = await Promise.all([
        Couple.countDocuments({
          $and: [{ $or: [{ user1: proposal.sender }, { user2: proposal.sender }], status: 'active' }, buildRelationTypeFilter(relType)],
        }),
        Couple.countDocuments({
          $and: [{ $or: [{ user1: proposal.receiver }, { user2: proposal.receiver }], status: 'active' }, buildRelationTypeFilter(relType)],
        }),
        Couple.findOne({
          status: 'active',
          $and: [
            buildRelationTypeFilter(relType),
            {
              $or: [
                { user1: proposal.sender, user2: proposal.receiver },
                { user1: proposal.receiver, user2: proposal.sender },
              ],
            },
          ],
        }),
      ]);

      if (existingPair) {
        proposal.status = 'declined';
        await proposal.save();
        return sendResponse(res, 400, false, `This ${relMeta.title} bond is already active.`);
      }
      if (senderCount >= maxSlots || receiverCount >= maxSlots) {
        return sendResponse(res, 400, false, `One of the parties already reached the ${relMeta.title} limit (${maxSlots}).`);
      }

      const couple = await Couple.create({
        user1: proposal.sender,
        user2: proposal.receiver,
        relationType: relType,
        ringName: proposal.ringName || relMeta.defaultRing,
        ringImage: proposal.ringImage || '',
        intimacyScore: 0,
        totalGiftCoins: 0,
        cpLevel: 1,
        anniversaryDate: new Date(),
        status: 'active',
        cpTitle: relMeta.defaultBondTitle,
        loveWall: [
          {
            sender: proposal.sender,
            text: proposal.message || `Our ${relMeta.title} bond begins today!`,
            createdAt: new Date(),
          },
        ],
      });

      proposal.status = 'accepted';
      await proposal.save();

      // Only auto-decline other pending proposals when CP (slot=1) is filled
      if (relType === 'cp' && maxSlots === 1) {
        await CoupleProposal.updateMany(
          {
            _id: { $ne: proposal._id },
            ...buildRelationTypeFilter('cp'),
            $or: [
              { sender: proposal.sender },
              { receiver: proposal.sender },
              { sender: proposal.receiver },
              { receiver: proposal.receiver },
            ],
            status: 'pending',
          },
          { status: 'declined' }
        );
      }

      const populatedCouple = await Couple.findById(couple._id)
        .populate('user1', USER_PUBLIC_FIELDS)
        .populate('user2', USER_PUBLIC_FIELDS)
        .lean();

      return sendResponse(res, 200, true, `${relMeta.title} bond activated! Send ${relMeta.title} gifts to level up!`, {
        couple: populatedCouple,
      });
    }

    return sendResponse(res, 400, false, 'Invalid response action');
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to respond to proposal');
  }
};

/**
 * Daily Relationship Check-in (records daily streak without bypassing strict gift-only level-up rule)
 */
export const cpCheckin = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const { bondId } = req.body || {};
    const query: any = bondId && mongoose.Types.ObjectId.isValid(bondId)
      ? { _id: bondId, $or: [{ user1: userId }, { user2: userId }], status: 'active' }
      : { $or: [{ user1: userId }, { user2: userId }], status: 'active', ...buildRelationTypeFilter('cp') };

    const couple = await Couple.findOne(query);
    if (!couple) return sendResponse(res, 404, false, 'No active bond found');

    const todayStr = new Date().toISOString().slice(0, 10);
    if (couple.lastCheckinDate && new Date(couple.lastCheckinDate).toISOString().slice(0, 10) === todayStr) {
      return sendResponse(res, 400, false, 'Already checked in today!');
    }

    couple.lastCheckinDate = new Date();
    await couple.save();

    const relType = normalizeRelationType(couple.relationType, 'cp');
    return sendResponse(
      res,
      200,
      true,
      `Check-in recorded! Send ${RELATION_LABELS[relType].title} gifts to each other to increase your level.`,
      {
        intimacyScore: couple.intimacyScore,
        cpLevel: couple.cpLevel,
        leveledUp: false,
      }
    );
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Check-in failed');
  }
};

/**
 * Post a memory on the Relationship Wall (does not bypass gift-only level-up rule)
 */
export const postLoveWallMessage = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { text, bondId } = req.body;

    if (!text || !text.trim()) {
      return sendResponse(res, 400, false, 'Message text is required');
    }

    const query: any = bondId && mongoose.Types.ObjectId.isValid(bondId)
      ? { _id: bondId, $or: [{ user1: userId }, { user2: userId }], status: 'active' }
      : { $or: [{ user1: userId }, { user2: userId }], status: 'active' };

    const couple = await Couple.findOne(query);
    if (!couple) return sendResponse(res, 404, false, 'No active relationship found');

    couple.loveWall.unshift({
      sender: userId,
      text: text.trim().slice(0, 300),
      createdAt: new Date(),
    } as any);
    if (couple.loveWall.length > 50) {
      couple.loveWall = couple.loveWall.slice(0, 50);
    }

    await couple.save();

    const updated = await Couple.findById(couple._id)
      .populate('loveWall.sender', USER_PUBLIC_FIELDS)
      .lean();

    return sendResponse(res, 201, true, 'Memory posted to your bond wall!', {
      loveWall: updated?.loveWall || [],
      intimacyScore: couple.intimacyScore,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to post wall message');
  }
};

/**
 * Upgrade Couple Ring / Crest cosmetic (level still strictly grows via relation gifts)
 */
export const upgradeRing = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    const { ringName, ringImage, tier = 2, bondId } = req.body;

    const query: any = bondId && mongoose.Types.ObjectId.isValid(bondId)
      ? { _id: bondId, $or: [{ user1: userId }, { user2: userId }], status: 'active' }
      : { $or: [{ user1: userId }, { user2: userId }], status: 'active' };

    const couple = await Couple.findOne(query);
    if (!couple) return sendResponse(res, 404, false, 'No active relationship found');

    if (ringName) couple.ringName = ringName;
    if (ringImage !== undefined) couple.ringImage = String(ringImage || '');
    couple.ringTier = Number(tier);
    await couple.save();

    return sendResponse(res, 200, true, `Badge upgraded to "${couple.ringName}"!`, {
      ringName: couple.ringName,
      ringImage: couple.ringImage,
      ringTier: couple.ringTier,
      intimacyScore: couple.intimacyScore,
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to upgrade ring');
  }
};

/**
 * Break up / dissolve a relationship WITH Coin Penalty deduction!
 * POST /api/couple/dissolve  { bondId?: string }
 */
export const dissolveCp = async (req: any, res: Response) => {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) return sendResponse(res, 401, false, 'Unauthorized');

    const { bondId } = req.body || {};
    const query: any = bondId && mongoose.Types.ObjectId.isValid(bondId)
      ? { _id: bondId, $or: [{ user1: userId }, { user2: userId }], status: 'active' }
      : { $or: [{ user1: userId }, { user2: userId }], status: 'active', ...buildRelationTypeFilter('cp') };

    const couple = await Couple.findOne(query);
    if (!couple) return sendResponse(res, 404, false, 'No active relationship found');

    const relType: RelationType = normalizeRelationType(couple.relationType, 'cp');
    const relMeta = RELATION_LABELS[relType];
    const { relationshipSettings } = await getRelationshipConfig();
    const penalty = Math.max(0, Number(relationshipSettings.penalties[relType] ?? 0));

    let remainingCoins: number | undefined;
    if (penalty > 0) {
      // Atomic coin deduction (spending wallet is User.diamonds)
      const deducted = await User.findOneAndUpdate(
        { _id: userId, diamonds: { $gte: penalty } },
        { $inc: { diamonds: -penalty } },
        { new: true }
      ).select('diamonds');
      if (!deducted) {
        return sendResponse(
          res,
          400,
          false,
          `Breaking this ${relMeta.title} bond requires a ${penalty.toLocaleString()} Coins penalty. Insufficient Coins balance.`
        );
      }
      remainingCoins = Number(deducted.diamonds || 0);
    }

    couple.status = 'broken';
    couple.brokenBy = userId as any;
    couple.brokenAt = new Date();
    couple.penaltyPaid = penalty;
    await couple.save();

    return sendResponse(
      res,
      200,
      true,
      penalty > 0
        ? `${relMeta.title} bond dissolved. ${penalty.toLocaleString()} Coins penalty deducted.`
        : `${relMeta.title} bond dissolved.`,
      {
        bondId: String(couple._id),
        relationType: relType,
        penaltyPaid: penalty,
        remainingCoins,
      }
    );
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to dissolve relationship');
  }
};

// Admin Controller Functions
export const adminGetCouples = async (req: Request, res: Response) => {
  try {
    const rawType = String(req.query?.relationType || '').trim().toLowerCase();
    const filter: any = {};
    if (rawType && rawType !== 'all') {
      Object.assign(filter, buildRelationTypeFilter(normalizeRelationType(rawType, 'cp')));
    }

    const [{ isCpEnabled, relationshipSettings }, couples] = await Promise.all([
      getRelationshipConfig(),
      Couple.find(filter)
        .populate('user1', 'name userName userId email phone avatar image gender')
        .populate('user2', 'name userName userId email phone avatar image gender')
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    return sendResponse(res, 200, true, 'Admin relationships retrieved', {
      isCpEnabled,
      relationshipSettings,
      couples: couples.map((c: any) => ({
        ...c,
        relationType: normalizeRelationType(c.relationType, 'cp'),
      })),
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch relationships for admin');
  }
};

export const adminCreateCouple = async (req: Request, res: Response) => {
  try {
    const {
      user1NumericId,
      user2NumericId,
      relationType: rawRelType,
      intimacyScore = 0,
      cpLevel,
      ringName,
      cpTitle,
      anniversaryDate,
    } = req.body || {};

    if (!user1NumericId || !user2NumericId) {
      return sendResponse(res, 400, false, 'Both User 1 and User 2 Yaro IDs are required');
    }

    const [u1, u2] = await Promise.all([
      User.findOne({ userId: Number(user1NumericId) }).select('_id name userId'),
      User.findOne({ userId: Number(user2NumericId) }).select('_id name userId'),
    ]);
    if (!u1 || !u2) {
      return sendResponse(res, 404, false, 'One or both users not found by Yaro ID');
    }
    if (String(u1._id) === String(u2._id)) {
      return sendResponse(res, 400, false, 'User 1 and User 2 must be different users');
    }

    const relType: RelationType = normalizeRelationType(rawRelType, 'cp');
    const relMeta = RELATION_LABELS[relType];
    const cleanExp = Math.max(0, Number(intimacyScore) || 0);
    const resolvedLevel = cpLevel !== undefined && cpLevel !== ''
      ? Math.max(1, Math.min(10, Number(cpLevel) || 1))
      : resolveRelationshipLevel(cleanExp);

    const created = await Couple.create({
      user1: u1._id,
      user2: u2._id,
      relationType: relType,
      intimacyScore: cleanExp,
      totalGiftCoins: cleanExp,
      cpLevel: resolvedLevel,
      ringName: ringName || relMeta.defaultRing,
      ringImage: '',
      cpTitle: cpTitle || relMeta.defaultBondTitle,
      anniversaryDate: anniversaryDate ? new Date(anniversaryDate) : new Date(),
      status: 'active',
    });

    const populated = await Couple.findById(created._id)
      .populate('user1', 'name userName userId email avatar image')
      .populate('user2', 'name userName userId email avatar image')
      .lean();

    return sendResponse(res, 201, true, `${relMeta.title} relationship created`, populated);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to create relationship');
  }
};

export const adminUpdateCouple = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const update: any = {};
    if (body.relationType !== undefined) update.relationType = normalizeRelationType(body.relationType, 'cp');
    if (body.intimacyScore !== undefined) update.intimacyScore = Math.max(0, Number(body.intimacyScore) || 0);
    if (body.cpLevel !== undefined) update.cpLevel = Math.max(1, Math.min(10, Number(body.cpLevel) || 1));
    else if (body.intimacyScore !== undefined) update.cpLevel = resolveRelationshipLevel(update.intimacyScore);
    if (body.ringName !== undefined) update.ringName = String(body.ringName);
    if (body.cpTitle !== undefined) update.cpTitle = String(body.cpTitle);
    if (body.anniversaryDate !== undefined) update.anniversaryDate = new Date(body.anniversaryDate);
    if (body.status === 'active' || body.status === 'broken') update.status = body.status;

    const updated = await Couple.findByIdAndUpdate(id, { $set: update }, { new: true })
      .populate('user1', 'name userName userId email avatar image')
      .populate('user2', 'name userName userId email avatar image')
      .lean();
    if (!updated) return sendResponse(res, 404, false, 'Relationship not found');
    return sendResponse(res, 200, true, 'Relationship updated successfully', updated);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to update relationship');
  }
};

export const adminDeleteCouple = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const deleted = await Couple.findByIdAndDelete(id);
    if (!deleted) return sendResponse(res, 404, false, 'Relationship not found');
    return sendResponse(res, 200, true, 'Relationship deleted successfully', { id });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to delete relationship');
  }
};
