import { effectiveEconomy, getVersion } from '../economy/service';
import { sendVersionedRoomGift } from '../economy/giftAdapter';
import mongoose, { Types } from 'mongoose';
import redis from '../configs/redisConfig';
import { Gift, GiftCategory, GiftTransaction } from './gift.model';

// Short L1 + Redis cache for read-heavy gift catalog (invalidated on admin mutations)
const GIFT_CACHE_REDIS_TTL_SEC = 60;
const GIFT_CACHE_MEM_TTL_MS = 15000;
const giftMemCache = new Map<string, { data: any; expiresAt: number }>();
const giftInFlight = new Map<string, Promise<any>>();

const invalidateGiftCache = () => {
  giftMemCache.clear();
  try {
    redis.del('cache:gift_categories').catch(() => {});
    redis.del('cache:gifts:all:all:any').catch(() => {});
  } catch (_) {}
};
import { User } from '../models/user.model';
import { CoinsTransaction } from '../models/spentCoinModel';
import { TransactionType } from '../constants/user';
import { giftSettlement, GIFT_COMMISSION_PERCENT } from '../utils/giftSettlement';
import { capturePKGift, notifyPKGift } from '../services/roomPk.service';
import { recordRoomEventGiftSending } from '../controllers/roomEventController';
import { recordRelationshipGiftExp } from '../controllers/couple.controller';
import { broadcastGiftSuccess } from './gift.socket';
import { LevelService } from '../services/level.service';
import { RoomTaskService } from '../services/roomTask.service';
import { RoomContributionService } from '../services/roomContribution.service';
import { creditFamilyContribution } from '../controllers/family.controller';
import { canSendVipGift } from './gift.eligibility';
import {
  CreateCategoryDTO,
  CreateGiftDTO,
  GiftFilterQuery,
  SendGiftDTO,
  UpdateCategoryDTO,
  UpdateGiftDTO,
} from './gift.types';

// Standard categories as required by the design
export const INITIAL_CATEGORIES = [
  { name: 'Popular', slug: 'popular', sortOrder: 0, icon: '??', isActive: true },
  { name: 'Gifts', slug: 'gifts', sortOrder: 1, icon: '🎁', isActive: true },
  { name: 'Lucky', slug: 'lucky', sortOrder: 2, icon: '🍀', isActive: true },
  { name: 'Event', slug: 'event', sortOrder: 3, icon: '🎉', isActive: true },
  { name: 'Surprise', slug: 'surprise', sortOrder: 4, icon: '✨', isActive: true },
  { name: 'Custom', slug: 'custom', sortOrder: 5, icon: '💎', isActive: true },
  { name: 'VIP', slug: 'vip', sortOrder: 6, icon: '👑', isActive: true, isVipOnly: true },
  { name: 'Special', slug: 'special', sortOrder: 7, icon: '⭐', isActive: true },
];

// Rich default gifts with Diamond pricing matching reference design
export const INITIAL_GIFTS: Array<Partial<CreateGiftDTO>> = [
  {
    name: 'Glory Crown',
    slug: 'glory-crown',
    category: 'Gifts',
    icon: '👑',
    price: 50,
    cost: 50,
    currency: 'diamonds',
    rarity: 'common',
    animationType: 'NORMAL',
    duration: 2500,
    sortOrder: 1,
    isActive: true,
  },
  {
    name: 'Clover',
    slug: 'clover',
    category: 'Lucky',
    icon: '🍀',
    price: 25,
    cost: 25,
    currency: 'diamonds',
    rarity: 'common',
    animationType: 'NORMAL',
    duration: 2200,
    sortOrder: 2,
    isActive: true,
  },
  {
    name: 'Friends Player',
    slug: 'friends-player',
    category: 'Surprise',
    icon: '🎰',
    price: 25,
    cost: 25,
    currency: 'diamonds',
    rarity: 'common',
    animationType: 'SPECIAL',
    duration: 2600,
    sortOrder: 3,
    isActive: true,
  },
  {
    name: 'Rich',
    slug: 'rich',
    category: 'Event',
    icon: '🎩',
    price: 3999,
    cost: 3999,
    currency: 'diamonds',
    rarity: 'rare',
    animationType: 'CENTER_STAGE',
    duration: 3500,
    sortOrder: 4,
    isActive: true,
  },
  {
    name: 'Friend Gift',
    slug: 'friend-gift',
    category: 'Custom',
    icon: '🐯',
    price: 5999,
    cost: 5999,
    currency: 'diamonds',
    rarity: 'rare',
    animationType: 'CENTER_STAGE',
    duration: 3500,
    sortOrder: 5,
    isActive: true,
  },
  {
    name: 'MASUM',
    slug: 'masum',
    category: 'Special',
    icon: '👸',
    price: 29999,
    cost: 29999,
    currency: 'diamonds',
    rarity: 'epic',
    animationType: 'FULL_SCREEN',
    duration: 5000,
    sortOrder: 6,
    isActive: true,
  },
  {
    name: 'Falcon King',
    slug: 'falcon-king',
    category: 'VIP',
    icon: '🦅',
    price: 49999,
    cost: 49999,
    currency: 'diamonds',
    rarity: 'legendary',
    isVipOnly: true,
    animationType: 'VIP',
    duration: 6000,
    sortOrder: 7,
    isActive: true,
  },
  {
    name: 'Boss Arrival',
    slug: 'boss-arrival',
    category: 'SVIP',
    icon: '🏎️',
    price: 99999,
    cost: 99999,
    currency: 'diamonds',
    rarity: 'legendary',
    isVipOnly: true,
    animationType: 'LUXURY',
    duration: 7000,
    sortOrder: 8,
    isActive: true,
  },
  {
    name: 'Rose',
    slug: 'rose',
    category: 'Gifts',
    icon: '🌹',
    price: 1,
    cost: 1,
    currency: 'diamonds',
    rarity: 'common',
    animationType: 'NORMAL',
    duration: 2000,
    sortOrder: 9,
    isActive: true,
  },
  {
    name: 'Heart',
    slug: 'heart',
    category: 'Gifts',
    icon: '❤️',
    price: 5,
    cost: 5,
    currency: 'diamonds',
    rarity: 'common',
    animationType: 'FLOATING',
    duration: 2200,
    sortOrder: 10,
    isActive: true,
  },
  {
    name: 'Lollipop',
    slug: 'lollipop',
    category: 'Gifts',
    icon: '🍭',
    price: 10,
    cost: 10,
    currency: 'diamonds',
    rarity: 'common',
    animationType: 'NORMAL',
    duration: 2200,
    sortOrder: 11,
    isActive: true,
  },
  {
    name: 'Ice Cream',
    slug: 'ice-cream',
    category: 'Gifts',
    icon: '🍦',
    price: 15,
    cost: 15,
    currency: 'diamonds',
    rarity: 'rare',
    animationType: 'NORMAL',
    duration: 2400,
    sortOrder: 12,
    isActive: true,
  },
  {
    name: 'Diamond Ring',
    slug: 'diamond-ring',
    category: 'Custom',
    icon: '💍',
    price: 99,
    cost: 99,
    currency: 'diamonds',
    rarity: 'epic',
    animationType: 'FLY_TO_RECEIVER',
    duration: 3000,
    sortOrder: 13,
    isActive: true,
  },
  {
    name: 'Love Letter',
    slug: 'love-letter',
    category: 'Surprise',
    icon: '💌',
    price: 20,
    cost: 20,
    currency: 'diamonds',
    rarity: 'rare',
    animationType: 'FLOATING',
    duration: 2500,
    sortOrder: 14,
    isActive: true,
  },
  {
    name: 'Romantic Kiss',
    slug: 'romantic-kiss',
    category: 'Surprise',
    icon: '💋',
    price: 50,
    cost: 50,
    currency: 'diamonds',
    rarity: 'epic',
    animationType: 'SPECIAL',
    duration: 3000,
    sortOrder: 15,
    isActive: true,
  },
  {
    name: 'Flower Bouquet',
    slug: 'flower-bouquet',
    category: 'Event',
    icon: '💐',
    price: 88,
    cost: 88,
    currency: 'diamonds',
    rarity: 'epic',
    animationType: 'CENTER_STAGE',
    duration: 3200,
    sortOrder: 16,
    isActive: true,
  },
];

export class GiftService {
  /**
   * Seed initial catalog with Diamond pricing if empty.
   */
  static async seedInitialCatalog() {
    try {
      const categoryCount = await GiftCategory.countDocuments();
      if (categoryCount === 0) {
        console.log('[GiftService] Seeding default gift categories...');
        await GiftCategory.insertMany(INITIAL_CATEGORIES);
      }

      const giftCount = await Gift.countDocuments();
      if (giftCount === 0) {
        console.log('[GiftService] Seeding initial rich gifts catalog with Diamonds...');
        const categories = await GiftCategory.find().lean();
        const categoryMap = new Map(categories.map((c) => [c.name.toLowerCase(), c._id]));

        const giftsWithRefs = INITIAL_GIFTS.map((g) => ({
          ...g,
          categoryId: categoryMap.get((g.category || 'Gifts').toLowerCase()) || categories[0]?._id,
          currency: 'diamonds',
          cost: g.price,
        }));
        await Gift.insertMany(giftsWithRefs);
      }
    } catch (err: any) {
      console.warn('[GiftService] Seed warning:', err.message);
    }
  }

  /**
   * Fetch categories with automatic fallback seed if empty (cached via L1 + Redis + single-flight).
   */
  static async getCategories() {
    const cacheKey = 'cache:gift_categories';
    const memHit = giftMemCache.get(cacheKey);
    if (memHit && memHit.expiresAt > Date.now()) {
      return memHit.data;
    }
    try {
      const cached = await redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          giftMemCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + GIFT_CACHE_MEM_TTL_MS });
          return parsed;
        }
      }
    } catch (_) {}

    let inflight = giftInFlight.get(cacheKey);
    if (!inflight) {
      inflight = (async () => {
        await this.createCategory({ name: 'Popular', slug: 'popular', icon: '??', sortOrder: 0 });
        const [names, known] = await Promise.all([
          Gift.distinct('category', { isActive: true }),
          GiftCategory.find().select('name').lean(),
        ]);
        const knownNames = new Set(known.map((category) => category.name.toLowerCase()));
        const missing = names.filter((name) => typeof name === 'string' && name.trim() && !knownNames.has(name.toLowerCase()));
        if (missing.length > 0) {
          await Promise.all(missing.map((name) => this.createCategory({ name })));
        }
        let categories = await GiftCategory.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean();
        if (!categories || categories.length === 0) {
          await this.seedInitialCatalog();
          categories = await GiftCategory.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean();
        }
        if (categories.length > 0) {
          giftMemCache.set(cacheKey, { data: categories, expiresAt: Date.now() + GIFT_CACHE_MEM_TTL_MS });
          redis.setex(cacheKey, GIFT_CACHE_REDIS_TTL_SEC, JSON.stringify(categories)).catch(() => {});
        }
        return categories;
      })().finally(() => {
        giftInFlight.delete(cacheKey);
      });
      giftInFlight.set(cacheKey, inflight);
    }
    return inflight;
  }

  /**
   * Fetch active gifts with optional category, search, and rarity filtering (cached for standard client queries).
   */
  static async getGifts(filter: GiftFilterQuery = {}) {
    const includeInactive = String(filter.includeInactive) === 'true';
    const isCacheable = !includeInactive && !filter.categoryId;
    const cacheKey = isCacheable
      ? `cache:gifts:${String(filter.category || 'all').toLowerCase()}:${String(filter.rarity || 'all').toLowerCase()}:${filter.isVipOnly === undefined ? 'any' : String(filter.isVipOnly)}`
      : null;

    if (cacheKey) {
      const memHit = giftMemCache.get(cacheKey);
      if (memHit && memHit.expiresAt > Date.now()) {
        return memHit.data;
      }
      try {
        const cached = await redis.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            giftMemCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + GIFT_CACHE_MEM_TTL_MS });
            return parsed;
          }
        }
      } catch (_) {}
    }

    const fetchGiftsFromDb = async () => {
      const now = new Date();
      const query: any = {};

      if (!includeInactive) {
        query.isActive = true;
        query.$and = [
          { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
          { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
        ];
      }

      if (filter.categoryId && Types.ObjectId.isValid(String(filter.categoryId))) {
        query.categoryId = filter.categoryId;
      } else if (filter.category && filter.category.toLowerCase() !== 'all') {
        const cat = await GiftCategory.findOne({
          $or: [
            { slug: filter.category.toLowerCase() },
            { name: new RegExp(`^${filter.category}$`, 'i') },
          ],
        }).lean();
        if (cat) {
          query.$or = [{ categoryId: cat._id }, { category: new RegExp(`^${filter.category}$`, 'i') }];
        } else {
          query.category = new RegExp(`^${filter.category}$`, 'i');
        }
      }

      if (filter.rarity) {
        query.rarity = filter.rarity;
      }

      if (filter.isVipOnly !== undefined) {
        query.isVipOnly = String(filter.isVipOnly) === 'true';
      }

      let gifts = await Gift.find(query).sort({ sortOrder: 1, price: 1, cost: 1 }).lean();

      if ((!gifts || gifts.length === 0) && (!filter.category || filter.category.toLowerCase() === 'all')) {
        await this.seedInitialCatalog();
        gifts = await Gift.find(query).sort({ sortOrder: 1, price: 1, cost: 1 }).lean();
      }

      return gifts.map((g) => ({
        ...g,
        price: g.price !== undefined ? g.price : g.cost,
        cost: g.cost !== undefined ? g.cost : g.price,
        currency: 'diamonds',
      }));
    };

    if (!cacheKey) {
      return fetchGiftsFromDb();
    }

    let inflight = giftInFlight.get(cacheKey);
    if (!inflight) {
      inflight = fetchGiftsFromDb()
        .then((mapped) => {
          if (mapped.length > 0) {
            giftMemCache.set(cacheKey, { data: mapped, expiresAt: Date.now() + GIFT_CACHE_MEM_TTL_MS });
            redis.setex(cacheKey, GIFT_CACHE_REDIS_TTL_SEC, JSON.stringify(mapped)).catch(() => {});
          }
          return mapped;
        })
        .finally(() => {
          giftInFlight.delete(cacheKey);
        });
      giftInFlight.set(cacheKey, inflight);
    }
    return inflight;
  }

  /**
   * Get user's current Coins balance (authoritative spending currency from diamonds).
   */
  static async getUserCoinsBalance(userId: string | Types.ObjectId): Promise<number> {
    const user = await User.findById(userId).select('diamonds').lean();
    if (!user) return 0;
    return Math.max(0, Number(user.diamonds ?? 0));
  }

  /**
   * Backward-compatibility alias for older gift endpoints.
   */
  static async getUserDiamondsBalance(userId: string | Types.ObjectId): Promise<number> {
    return this.getUserCoinsBalance(userId);
  }

  /**
   * Core Send Gift Engine using DIAMONDS:
   * 1. Idempotency protection with requestId
   * 2. Server-side gift and price validation
   * 3. Multi-receiver calculation
   * 4. Atomic Diamond balance deduction (sender.diamonds >= totalDiamonds)
   * 5. Platform commission and host earnings split
   * 6. GiftTransaction creation with currency: "DIAMONDS"
   * 7. Real-time Socket broadcast
   */
  static async sendGift(senderId: string | Types.ObjectId, dto: SendGiftDTO) {
    const { requestId, giftId, quantity: rawQty = 1, comboCount = 1, roomId, callId } = dto;

    if (!requestId || typeof requestId !== 'string') {
      throw new Error('requestId is required for idempotency protection');
    }

    // 1. Idempotency Check
    const existingTx = await GiftTransaction.findOne({ requestId })
      .populate('giftId')
      .lean();
    if (existingTx && String(existingTx.senderId) !== String(senderId)) throw new Error('Gift request belongs to another sender');
    if (existingTx?.meta?.economyVersion && existingTx.status === 'REFUNDED') throw new Error('Gift was already refunded');
    if (existingTx && !existingTx.meta?.economyVersion) {
      if (String(existingTx.senderId) !== String(senderId)) throw new Error('Gift request belongs to another sender');
      console.log(`[GiftService] Idempotent replay detected for requestId: ${requestId}`);
      const senderBal = await this.getUserDiamondsBalance(senderId);
      return {
        isReplay: true,
        transaction: existingTx,
        newBalance: senderBal,
        gift: existingTx.giftId,
        totalDiamonds: existingTx.totalDiamonds || existingTx.totalPrice || 0,
        quantity: existingTx.quantity,
      };
    }

    // 2. Validate Gift
    if (!giftId || !Types.ObjectId.isValid(String(giftId))) {
      throw new Error('Invalid giftId specified');
    }
    const gift = await Gift.findById(giftId);
    if (!gift || !gift.isActive) {
      throw new Error('Gift not found or currently unavailable');
    }

    const now = new Date();
    if (gift.startsAt && gift.startsAt > now) {
      throw new Error(`This event gift is not yet active (starts at ${gift.startsAt.toISOString()})`);
    }
    if (gift.endsAt && gift.endsAt < now) {
      throw new Error('This limited-time gift has expired');
    }

    const unitPrice = Number(gift.price !== undefined ? gift.price : gift.cost);
    if (isNaN(unitPrice) || unitPrice < 0) {
      throw new Error('Invalid gift price');
    }

    // 3. Validate Quantity
    const qty = Math.max(1, Math.min(1000, Math.floor(Number(rawQty) || 1)));

    // 4. Resolve Receivers
    let targetReceiverIds: string[] = [];
    if (Array.isArray(dto.receiverIds) && dto.receiverIds.length > 0) {
      targetReceiverIds = dto.receiverIds.map(String);
    } else if (dto.receiverId) {
      targetReceiverIds = [String(dto.receiverId)];
    }

    targetReceiverIds = Array.from(new Set(targetReceiverIds.filter(Boolean)));
    if (targetReceiverIds.length === 0) {
      throw new Error('Please select at least one gift recipient');
    }

    const validObjectIds = targetReceiverIds.filter((rawId) => Types.ObjectId.isValid(rawId));
    const fallbackIds = targetReceiverIds.filter((rawId) => !Types.ObjectId.isValid(rawId));
    const [foundByObjectId, foundByFallback] = await Promise.all([
      validObjectIds.length > 0
        ? User.find({ _id: { $in: validObjectIds } })
            .select('_id userId name image avatar coins diamonds')
            .lean()
        : Promise.resolve([]),
      fallbackIds.length > 0
        ? User.find({
            $or: fallbackIds.flatMap((rawId) => {
              const num = Number(rawId);
              return [
                ...(isNaN(num) ? [] : [{ userId: num }]),
                { meethiId: String(rawId) },
              ];
            }),
          })
            .select('_id userId name image avatar coins diamonds')
            .lean()
        : Promise.resolve([]),
    ]);
    const recMap = new Map<string, any>();
    for (const r of [...foundByObjectId, ...foundByFallback]) {
      recMap.set(String((r as any)._id), r);
    }
    const receivers: any[] = Array.from(recMap.values());

    if (receivers.length === 0) {
      throw new Error('Selected recipients could not be found');
    }

    // 5. Total Diamonds Calculation
    const totalDiamonds = unitPrice * qty * receivers.length;
    const perReceiverCost = unitPrice * qty;
    const perReceiverEarning = giftSettlement(perReceiverCost).receiverBeans;

    // 6. Sender Validation
    const sender = await User.findById(senderId).select('_id userId name image avatar coins diamonds level wealthLevel').lean();
    if (!sender) {
      throw new Error('Sender user not found');
    }

    if (gift.isVipOnly) {
      if (!canSendVipGift(sender)) {
        throw new Error('This gift is exclusive to VIP members (Level 5+)');
      }
    }

    const pinnedEconomy = existingTx?.meta?.economyVersion
      ? await getVersion(existingTx.meta.economyVersion)
      : roomId ? await effectiveEconomy() : null;
    if (pinnedEconomy) {
      if (callId) throw new Error('A room gift cannot use a call settlement context');
      return sendVersionedRoomGift(sender, receivers, gift, dto, qty, pinnedEconomy);
    }

    const pkMeta = roomId ? await capturePKGift(String(roomId), sender, receivers, gift?._id ? String(gift._id) : undefined) : {};

    // 7. Check Balance & Deduct Atomically in COINS (stored in diamonds)
    const currentCoins = Number(sender.diamonds ?? 0);

    if (currentCoins < totalDiamonds) {
      const err: any = new Error(
        `Insufficient Coins. Required: ${totalDiamonds} 🪙, Available: ${currentCoins} 🪙`
      );
      err.code = 'INSUFFICIENT_COINS';
      err.requiredCoins = totalDiamonds;
      err.requiredDiamonds = totalDiamonds;
      err.availableCoins = currentCoins;
      err.availableDiamonds = currentCoins;
      throw err;
    }

    // Perform atomic deduction on sender's spending coins (diamonds in DB)
    const updatedSender = await User.findOneAndUpdate(
      { _id: sender._id, diamonds: { $gte: totalDiamonds } },
      { $inc: { diamonds: -totalDiamonds } },
      { new: true }
    );

    if (!updatedSender) {
      const err: any = new Error('Insufficient Coins (concurrency lock)');
      err.code = 'INSUFFICIENT_COINS';
      err.requiredCoins = totalDiamonds;
      err.requiredDiamonds = totalDiamonds;
      throw err;
    }

    // 8. Calculate Earnings & Credit Receivers (self-gifts NEVER mint withdrawable Beans)
    const commissionPercent = GIFT_COMMISSION_PERCENT;
    const senderIdStr = String(sender._id);
    const nonSelfReceivers = receivers.filter((rec) => String(rec._id) !== senderIdStr);
    const hasSelfGift = nonSelfReceivers.length < receivers.length;
    const totalHostEarnings = perReceiverEarning * nonSelfReceivers.length;
    const platformCommission = Math.max(0, totalDiamonds - totalHostEarnings);

    const receiverBalances: Array<{ userId: string; diamonds: number; coins?: number; beans?: number }> = await Promise.all(
      receivers.map(async (rec) => {
        const isSelfRecipient = String(rec._id) === senderIdStr;
        if (perReceiverEarning > 0 && !isSelfRecipient) {
          const updatedRec = await User.findByIdAndUpdate(
            rec._id,
            { $inc: { coins: perReceiverEarning } },
            { new: true }
          ).select('_id coins diamonds').lean();
          return {
            userId: String(rec._id),
            coins: Number((updatedRec as any)?.diamonds ?? 0),
            beans: Number((updatedRec as any)?.coins ?? 0),
            diamonds: Number((updatedRec as any)?.diamonds ?? 0),
          };
        }
        return {
          userId: String(rec._id),
          coins: Number(isSelfRecipient ? (updatedSender as any)?.diamonds ?? rec.diamonds ?? 0 : rec.diamonds ?? 0),
          beans: Number(rec.coins ?? 0),
          diamonds: Number(isSelfRecipient ? (updatedSender as any)?.diamonds ?? rec.diamonds ?? 0 : rec.diamonds ?? 0),
        };
      })
    );

    // 9. Record Gift Transaction with Unique RequestId
    let transactionDoc: any;
    try {
      transactionDoc = await GiftTransaction.create({
        requestId,
        senderId: sender._id,
        receiverId: receivers[0]._id,
        receiverIds: receivers.map((r) => r._id),
        roomId: roomId || '',
        callId: callId || '',
        giftId: gift._id,
        quantity: qty,
        unitPrice,
        totalDiamonds,
        totalCoins: totalDiamonds,
        totalPrice: totalDiamonds,
        currency: 'COINS',
        type: 'GIFT_SEND',
        status: 'SUCCESS',
        hostEarning: totalHostEarnings,
        platformCommission,
        commissionPercent,
        comboCount: Number(comboCount) || 1,
        meta: {
          ...pkMeta,
          isSelfGift: hasSelfGift,
          giftName: gift.name,
          giftIcon: gift.icon,
          animationType: gift.animationType,
          receiverCount: receivers.length,
          currency: 'COINS',
          earningCurrency: 'BEAN',
        },
      });
    } catch (createErr: any) {
      if (createErr.code === 11000) {
        console.warn(`[GiftService] Duplicate key conflict caught on requestId ${requestId}`);
        const existing = await GiftTransaction.findOne({ requestId }).lean();
        if (existing) {
          return {
            isReplay: true,
            transaction: existing,
            newBalance: await this.getUserDiamondsBalance(senderId),
            gift,
            totalDiamonds,
            quantity: qty,
          };
        }
      }
      throw createErr;
    }

    // 10. Real-time Socket Broadcast immediately after financial commit
    const payload = {
      transactionId: String(transactionDoc._id),
      requestId,
      roomId: roomId || '',
      callId: callId || '',
      sender: {
        id: String(sender._id),
        userId: sender.userId,
        name: sender.name,
        avatar: sender.image || (sender as any).avatar,
      },
      receivers: receivers.map((r) => ({
        id: String(r._id),
        userId: r.userId,
        name: r.name,
        avatar: r.image || r.avatar,
      })),
      receiver: {
        id: String(receivers[0]._id),
        userId: receivers[0].userId,
        name: receivers[0].name,
        avatar: receivers[0].image || receivers[0].avatar,
      },
      gift: {
        id: String(gift._id),
        name: gift.name,
        icon: gift.icon,
        image: (gift as any).image || (gift as any).imageUrl || (gift as any).previewUrl || '',
        giftImage: (gift as any).image || (gift as any).imageUrl || (gift as any).previewUrl || '',
        previewUrl: (gift as any).previewUrl || (gift as any).imageUrl || '',
        animationUrl: gift.animationUrl,
        mediaType: gift.mediaType || 'image',
        animationType: gift.animationType,
        rarity: gift.rarity,
        duration: gift.duration,
        price: unitPrice,
        currency: 'COINS',
      },
      quantity: qty,
      totalCoins: totalDiamonds,
      totalDiamonds,
      comboCount: Number(comboCount) || 1,
      senderBalance: Number(updatedSender.diamonds || 0),
      senderCoins: Number(updatedSender.diamonds || 0),
      receiverBalances,
      timestamp: Date.now(),
    };

    broadcastGiftSuccess({ ...payload, transaction: transactionDoc });

    // Non-blocking secondary analytics, XP, and social side effects
    const sideEffects: Promise<any>[] = [
      notifyPKGift(pkMeta).catch((error) => console.warn('[RoomPK] Gift score notification:', error?.message)),
      CoinsTransaction.create({
        userId: sender._id,
        hostId: receivers[0]._id,
        type: TransactionType.GIFT_SENT || 'gift_sent',
        coinsSpent: totalDiamonds,
        diamondsEarned: perReceiverEarning,
        callStatus: 'completed',
        callDuration: 0,
      }).catch((logErr) => console.warn('[GiftService] CoinsTransaction log error:', logErr)),
      LevelService.addWealthExp(
        String(sender._id),
        totalDiamonds,
        'send_gift',
        String(transactionDoc?._id || requestId)
      ).catch((levelErr: any) => console.warn('[GiftService] Wealth EXP award error:', levelErr?.message)),
      ...receivers.map((rec) =>
        LevelService.addCharmExp(
          String(rec._id),
          perReceiverCost,
          'receive_gift',
          String(transactionDoc?._id || requestId)
        ).catch((levelErr: any) => console.warn('[GiftService] Charm EXP award error:', levelErr?.message))
      ),
    ];

    if (roomId && totalDiamonds > 0) {
      sideEffects.push(
        recordRoomEventGiftSending(String(roomId), String(sender._id), totalDiamonds).catch((error) =>
          console.warn('[RoomEvent] Gift sending track warning:', error?.message)
        ),
        RoomTaskService.recordGiftActivity(
          String(roomId),
          String(sender._id),
          receivers.map((r) => String(r._id)),
          totalDiamonds
        ).catch((taskErr: any) => console.warn('[GiftService] Room task activity recording error:', taskErr?.message)),
        RoomContributionService.recordContribution(
          String(roomId),
          String(sender._id),
          totalDiamonds
        ).catch((contribErr: any) => console.warn('[GiftService] Room contribution recording error:', contribErr?.message))
      );
    }

    if (totalDiamonds > 0 && Array.isArray(receivers) && receivers.length > 0) {
      const perReceiverSpent = Math.floor(totalDiamonds / receivers.length) || totalDiamonds;
      for (const rec of receivers) {
        sideEffects.push(
          recordRelationshipGiftExp(
            String(sender._id),
            String(rec._id),
            gift,
            perReceiverSpent,
            roomId ? String(roomId) : undefined
          ).catch((error) => console.warn('[Relationship] Gift EXP track warning:', error?.message))
        );
      }
      sideEffects.push(
        creditFamilyContribution(
          [String(sender._id), ...receivers.map((r) => String(r._id))],
          totalDiamonds
        ).catch((famErr: any) => console.warn('[GiftService] Family contribution recording error:', famErr?.message))
      );
    }

    void Promise.allSettled(sideEffects);

    return {
      success: true,
      data: payload,
      transaction: transactionDoc,
      newBalance: updatedSender.diamonds,
    };
  }

  /**
   * Get User Sent Gifts History
   */
  static async getSentGifts(userId: string | Types.ObjectId, page = 1, limit = 20) {
    const skip = (Math.max(1, page) - 1) * limit;
    const successfulStatuses = ['SUCCESS', 'COMPLETED'];
    const [transactions, total] = await Promise.all([
      GiftTransaction.find({ senderId: userId, status: { $in: successfulStatuses } })
        .populate('giftId')
        .populate('receiverId', 'name image avatar userId')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      GiftTransaction.countDocuments({ senderId: userId, status: { $in: successfulStatuses } }),
    ]);

    return {
      transactions,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get User Received Gifts History
   */
  static async getReceivedGifts(userId: string | Types.ObjectId, page = 1, limit = 20) {
    const skip = (Math.max(1, page) - 1) * limit;
    const query = {
      $or: [{ receiverId: userId }, { receiverIds: userId }],
      status: { $in: ['SUCCESS', 'COMPLETED'] },
    };

    const [transactions, total] = await Promise.all([
      GiftTransaction.find(query)
        .populate('giftId')
        .populate('senderId', 'name image avatar userId')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      GiftTransaction.countDocuments(query),
    ]);

    return {
      transactions,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Admin: Create Gift
   */
  static async createGift(dto: CreateGiftDTO) {
    const rawVal = dto.price ?? dto.cost ?? (dto as any).diamond ?? (dto as any).diamonds ?? 0;
    const diamondVal = Number(rawVal);
    const slug = dto.slug || dto.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') || `gift-${Date.now()}`;
    const category = await this.createCategory({ name: dto.category || 'Popular' });
    const gift = new Gift({
      ...dto,
      category: category.name,
      categoryId: category._id,
      slug,
      price: diamondVal,
      cost: diamondVal,
      currency: dto.currency || 'DIAMONDS',
    });
    return gift.save();
  }

  /**
   * Admin: Update Gift
   */
  static async updateGift(id: string, dto: UpdateGiftDTO) {
    const updateData: any = { ...dto };
    if (dto.category) {
      const category = await this.createCategory({ name: dto.category });
      updateData.category = category.name;
      updateData.categoryId = category._id;
    }
    if (dto.price !== undefined || dto.cost !== undefined || (dto as any).diamond !== undefined || (dto as any).diamonds !== undefined) {
      const rawVal = dto.price ?? dto.cost ?? (dto as any).diamond ?? (dto as any).diamonds;
      const diamondVal = Number(rawVal);
      updateData.price = diamondVal;
      updateData.cost = diamondVal;
    }
    return Gift.findByIdAndUpdate(id, { $set: updateData }, { new: true, runValidators: true });
  }

  /**
   * Admin: Toggle Status
   */
  static async toggleGiftStatus(id: string, active?: boolean) {
    const gift = await Gift.findById(id);
    if (!gift) throw new Error('Gift not found');
    gift.isActive = active !== undefined ? active : !gift.isActive;
    return gift.save();
  }

  /**
   * Admin: Delete Gift
   */
  static async deleteGift(id: string) {
    return Gift.findByIdAndDelete(id);
  }

  /**
   * Admin: Create Category
   */
  static async createCategory(dto: CreateCategoryDTO) {
    const name = String(dto.name || '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 80) throw new Error('Category name must contain 1 to 80 characters');
    const slug = String(dto.slug || name).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    if (!slug) throw new Error('Category name must include letters or numbers');
    try {
      return await GiftCategory.findOneAndUpdate({ slug }, { $setOnInsert: { ...dto, name, slug, isActive: dto.isActive ?? true } }, { upsert: true, new: true, runValidators: true });
    } catch (error: any) {
      if (error.code === 11000) {
        const existing = await GiftCategory.findOne({ slug });
        if (existing) return existing;
      }
      throw error;
    }
  }

  /**
   * Admin: Update Category
   */
  static async updateCategory(id: string, dto: UpdateCategoryDTO) {
    return GiftCategory.findByIdAndUpdate(id, { $set: dto }, { new: true, runValidators: true });
  }

  /**
   * Admin: Delete Category
   */
  static async deleteCategory(id: string) {
    return GiftCategory.findByIdAndDelete(id);
  }

  /**
   * History helper for gift controller
   */
  static async getHistory(userId: string | Types.ObjectId, type: 'all' | 'sent' | 'received' = 'all', page = 1, limit = 20) {
    if (type === 'sent') return this.getSentGifts(userId, page, limit);
    if (type === 'received') return this.getReceivedGifts(userId, page, limit);
    const [sent, received] = await Promise.all([
      this.getSentGifts(userId, page, limit),
      this.getReceivedGifts(userId, page, limit),
    ]);
    return {
      sent: sent.transactions,
      received: received.transactions,
      pagination: sent.pagination,
    };
  }

  static async adminCreateGift(dto: CreateGiftDTO) {
    const res = await this.createGift(dto);
    invalidateGiftCache();
    return res;
  }

  static async adminUpdateGift(id: string, dto: UpdateGiftDTO) {
    const res = await this.updateGift(id, dto);
    invalidateGiftCache();
    return res;
  }

  static async adminDeleteGift(id: string) {
    const res = await this.deleteGift(id);
    invalidateGiftCache();
    return res;
  }

  static async adminToggleGiftActive(id: string, active?: boolean) {
    const res = await this.toggleGiftStatus(id, active);
    invalidateGiftCache();
    return res;
  }

  static async adminCreateCategory(dto: CreateCategoryDTO) {
    const res = await this.createCategory(dto);
    invalidateGiftCache();
    return res;
  }

  static async adminUpdateCategory(id: string, dto: UpdateCategoryDTO) {
    const res = await this.updateCategory(id, dto);
    invalidateGiftCache();
    return res;
  }

  static async adminDeleteCategory(id: string) {
    const res = await this.deleteCategory(id);
    invalidateGiftCache();
    return res;
  }
}
