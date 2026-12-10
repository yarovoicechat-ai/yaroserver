import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { User } from '../models/user.model';
import { CoinSellerProfile, IPaymentCountry, SellerLevelType } from '../models/coinSellerProfile.model';
import { SellerTransaction } from '../models/sellerTransaction.model';
import { SellerLedger } from '../models/sellerLedger.model';
import { RechargeHistory } from '../models/RechargeHistory';
import { AuditLog } from '../models/auditLog.model';
import { createNotification } from './notificationController';
import { getActiveSellerPricing } from './sellerController';
import { RechargeType } from '../constants/user';
import sendResponse from '../utils/reponse';

const BEANS_PER_UNIT = 10000;
const MIN_EXCHANGE_BEANS = 10;
const RECOMMEND_MIN_OFFLINE_COINS = 500000;
const FIFTEEN_DAYS_MS = 15 * 24 * 60 * 60 * 1000;

function getExchangeRateForLevel(level?: SellerLevelType | string) {
  if (level === 'Senior Seller') return { beansPerUnit: BEANS_PER_UNIT, coinsPerUnit: 10000 };
  if (level === 'Standard Seller') return { beansPerUnit: BEANS_PER_UNIT, coinsPerUnit: 9700 };
  return { beansPerUnit: BEANS_PER_UNIT, coinsPerUnit: 9500 };
}

const isUserSellerEligible = (u: any): boolean => {
  const role = String(u?.role || '').toLowerCase();
  return Boolean(
    u?.isCoinSeller ||
      u?.appFeatures?.coinSeller ||
      ['coinseller', 'seller', 'admin', 'superadmin', 'super_admin', 'owner'].includes(role)
  );
};

async function runWithTransaction<T>(fn: (session: mongoose.ClientSession | null) => Promise<T>): Promise<T> {
  let session: mongoose.ClientSession | null = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
    const result = await fn(session);
    await session.commitTransaction();
    return result;
  } catch (error: any) {
    if (session && session.inTransaction()) {
      await session.abortTransaction();
    }
    if (error?.message && (error.message.includes('replica set') || error.message.includes('standalone'))) {
      return await fn(null);
    }
    throw error;
  } finally {
    if (session) session.endSession();
  }
}

async function resolveTargetByIdentifier(rawId: string) {
  let clean = String(rawId || '').trim();
  if (!clean) return null;
  if (/^id\s*[:#-]?\s*/i.test(clean)) {
    clean = clean.replace(/^id\s*[:#-]?\s*/i, '').trim();
  }
  const withoutAt = clean.startsWith('@') ? clean.slice(1).trim() : clean;
  if (!clean) return null;

  const num = Number(clean);
  const orConds: any[] = [
    { meethiId: clean },
    { customDisplayId: clean },
    { uniqueId: clean },
    { userName: clean },
    { userName: withoutAt },
    { userName: `@${withoutAt}` },
    { employeeCode: clean },
    { employeeCode: clean.toUpperCase() },
    { specialCode: clean },
    { specialCode: clean.toUpperCase() },
  ];
  if (mongoose.Types.ObjectId.isValid(clean)) {
    orConds.push({ _id: new mongoose.Types.ObjectId(clean) });
  }
  if (!isNaN(num) && Number.isFinite(num)) {
    orConds.push({ userId: num });
  }

  return User.findOne({ $or: orConds, isDeleted: { $ne: true } });
}

function computeCommissionBreakdown(profile: any) {
  const giftCommissionRate = Number(profile?.giftCommissionRate ?? 70);
  const incomeRewardRate = Number(profile?.incomeRewardRate ?? 4);
  const giftBonusRate = Number(profile?.giftBonusRate ?? 0);
  const maxCommissionRate = Number(profile?.maxCommissionRate ?? 94.5);
  // Matches reference screen 1 math where base effective display starts at 72.8% when gift=70, income=4, bonus=0
  const computedTotal = Math.min(
    maxCommissionRate,
    Number((giftCommissionRate * (1 + incomeRewardRate / 100) + giftBonusRate).toFixed(1))
  );
  return {
    giftCommissionRate,
    incomeRewardRate,
    giftBonusRate,
    maxCommissionRate,
    totalCommissionRate: computedTotal,
  };
}

async function ensureSellerProfile(userDoc: any) {
  let profile = await CoinSellerProfile.findOne({ userObjectId: userDoc._id });
  if (!profile) {
    const rawDial = userDoc?.phoneNumber && String(userDoc.phoneNumber).startsWith('+')
      ? String(userDoc.phoneNumber).slice(0, 3)
      : '+91';
    profile = await CoinSellerProfile.create({
      userId: userDoc.userId,
      userObjectId: userDoc._id,
      sellerLevel: 'Beginner Seller',
      securityDeposit: 0,
      paymentCountries: userDoc?.country?.name
        ? [
            {
              countryName: String(userDoc.country.name),
              countryCode: String(userDoc.country.code || 'IN'),
              dialCode: rawDial,
              flag: String(userDoc.country.flag || ''),
            },
          ]
        : [],
      salesPriceImages: [],
      whatsappCountryCode: '+91',
      whatsappNumber: '',
      quickMessages: '',
      giftCommissionRate: 70,
      incomeRewardRate: 4,
      giftBonusRate: 0,
      maxCommissionRate: 94.5,
      isActiveSeller: true,
    });
  }

  // Enforce 15 consecutive days without sales -> Beginner Seller downgrade
  if (
    profile.sellerLevel !== 'Beginner Seller' &&
    profile.lastSaleAt &&
    Date.now() - new Date(profile.lastSaleAt).getTime() > FIFTEEN_DAYS_MS
  ) {
    profile.sellerLevel = 'Beginner Seller';
    await profile.save();
  }

  return profile;
}

function computeNextSellerLevel(totalSold: number, current: SellerLevelType): SellerLevelType {
  if (totalSold >= 5000000) return 'Senior Seller';
  if (totalSold >= 500000) return 'Standard Seller';
  return current || 'Beginner Seller';
}

/**
 * GET /api/coin-seller/overview
 */
export const getCoinSellerOverview = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const sellerDoc = await User.findById(authUser.id)
      .select('userId name image avatar coins diamonds sellerCoins isCoinSeller appFeatures role phoneNumber country')
      .lean();
    if (!sellerDoc) return sendResponse(res, 404, false, 'Seller profile not found');

    const profile = await ensureSellerProfile(sellerDoc);
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [monthAgg, totalAgg, distinctBuyers, topMonthSellers] = await Promise.all([
      SellerTransaction.aggregate([
        {
          $match: {
            sellerObjectId: sellerDoc._id,
            transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
            status: 'SUCCESS',
            createdAt: { $gte: startOfMonth },
          },
        },
        { $group: { _id: null, total: { $sum: '$diamonds' } } },
      ]),
      SellerTransaction.aggregate([
        {
          $match: {
            sellerObjectId: sellerDoc._id,
            transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
            status: 'SUCCESS',
          },
        },
        { $group: { _id: null, total: { $sum: '$diamonds' } } },
      ]),
      SellerTransaction.distinct('userId', {
        sellerObjectId: sellerDoc._id,
        transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
        status: 'SUCCESS',
      }),
      SellerTransaction.aggregate([
        {
          $match: {
            transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
            status: 'SUCCESS',
            createdAt: { $gte: startOfMonth },
          },
        },
        { $group: { _id: '$sellerObjectId', totalCoins: { $sum: '$diamonds' } } },
        { $sort: { totalCoins: -1 } },
        { $limit: 3 },
      ]),
    ]);

    const topIds = topMonthSellers.map((s) => s._id).filter(Boolean);
    const topUsers = topIds.length
      ? await User.find({ _id: { $in: topIds } }).select('userId name image avatar').lean()
      : [];
    const topUserMap = new Map(topUsers.map((u: any) => [String(u._id), u]));

    const topRankAvatars = topMonthSellers
      .map((s) => topUserMap.get(String(s._id)))
      .filter(Boolean)
      .map((u: any) => ({
        userId: u.userId,
        name: u.name,
        image: u.image || u.avatar || '',
      }));

    const commission = computeCommissionBreakdown(profile);
    const coinsSoldMonth = Number(monthAgg[0]?.total || 0);
    const coinsSoldTotal = Number(totalAgg[0]?.total || 0);

    return sendResponse(res, 200, true, 'Coin seller overview fetched', {
      seller: {
        _id: String(sellerDoc._id),
        userId: sellerDoc.userId,
        name: sellerDoc.name || 'Seller',
        image: sellerDoc.image || (sellerDoc as any).avatar || '',
        availableBalance: Number(sellerDoc.sellerCoins || 0),
        myBeans: Number(sellerDoc.coins || 0),
        personalCoins: Number(sellerDoc.diamonds || 0),
        securityDeposit: Number(profile.securityDeposit || 0),
        sellerLevel: profile.sellerLevel || 'Beginner Seller',
        isActiveSeller: profile.isActiveSeller !== false,
      },
      profile: {
        paymentCountries: profile.paymentCountries || [],
        salesPriceImages: profile.salesPriceImages || [],
        whatsappCountryCode: profile.whatsappCountryCode || '+91',
        whatsappNumber: profile.whatsappNumber || '',
        quickMessages: profile.quickMessages || '',
      },
      overview: {
        coinsSold: coinsSoldTotal,
        coinsSoldMonth,
        customerNumbers: distinctBuyers.filter(Boolean).length,
        topRankAvatars,
      },
      commission,
      exchangeRate: getExchangeRateForLevel(profile.sellerLevel),
    });
  } catch (error: any) {
    console.error('Error loading coin seller overview:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to load coin seller overview');
  }
};

/**
 * PUT /api/coin-seller/profile
 */
export const updateCoinSellerProfile = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const sellerDoc = await User.findById(authUser.id);
    if (!sellerDoc) return sendResponse(res, 404, false, 'Seller not found');

    const profile = await ensureSellerProfile(sellerDoc);
    const {
      paymentCountries,
      salesPriceImages,
      whatsappCountryCode,
      whatsappNumber,
      quickMessages,
    } = req.body;

    if (paymentCountries !== undefined) {
      if (!Array.isArray(paymentCountries)) {
        return sendResponse(res, 400, false, 'paymentCountries must be an array');
      }
      if (paymentCountries.length > 4) {
        return sendResponse(res, 400, false, 'You can add up to 4 countries');
      }
      const cleanedCountries: IPaymentCountry[] = [];
      const seen = new Set<string>();
      for (const item of paymentCountries) {
        if (!item?.countryName || !item?.countryCode) continue;
        const code = String(item.countryCode).trim().toUpperCase();
        if (seen.has(code)) continue;
        seen.add(code);
        cleanedCountries.push({
          countryName: String(item.countryName).trim(),
          countryCode: code,
          dialCode: String(item.dialCode || '').trim(),
          flag: String(item.flag || '').trim(),
        });
      }
      profile.paymentCountries = cleanedCountries;
    }

    if (salesPriceImages !== undefined) {
      if (!Array.isArray(salesPriceImages)) {
        return sendResponse(res, 400, false, 'salesPriceImages must be an array');
      }
      profile.salesPriceImages = salesPriceImages
        .map((url) => String(url || '').trim())
        .filter(Boolean)
        .slice(0, 6);
    }

    if (whatsappCountryCode !== undefined) {
      profile.whatsappCountryCode = String(whatsappCountryCode || '+91').trim() || '+91';
    }
    if (whatsappNumber !== undefined) {
      profile.whatsappNumber = String(whatsappNumber || '').replace(/[^\d+\-\s]/g, '').trim().slice(0, 25);
    }
    if (quickMessages !== undefined) {
      profile.quickMessages = String(quickMessages || '').trim().slice(0, 100);
    }

    await profile.save();

    return sendResponse(res, 200, true, 'Seller profile updated successfully', {
      profile: {
        paymentCountries: profile.paymentCountries,
        salesPriceImages: profile.salesPriceImages,
        whatsappCountryCode: profile.whatsappCountryCode,
        whatsappNumber: profile.whatsappNumber,
        quickMessages: profile.quickMessages,
      },
    });
  } catch (error: any) {
    console.error('Error updating coin seller profile:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to update seller profile');
  }
};

/**
 * GET /api/coin-seller/verify-target/:targetId?type=user|coinseller
 */
export const verifyTransferTarget = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const { targetId } = req.params;
    const type = String(req.query.type || 'user').toLowerCase() === 'coinseller' ? 'coinseller' : 'user';

    const target = await resolveTargetByIdentifier(targetId);
    if (!target) {
      return sendResponse(res, 404, false, 'User account not found with this ID');
    }
    if (target.isBlocked || target.status === 'Blocked') {
      return sendResponse(res, 403, false, 'Target account is currently blocked');
    }
    if (String(target._id) === String(authUser.id)) {
      return sendResponse(res, 400, false, 'You cannot transfer coins to yourself');
    }

    const targetIsSeller = isUserSellerEligible(target);
    if (type === 'user' && ['coinSeller', 'seller', 'agency'].includes(String(target.role))) {
      return sendResponse(res, 400, false, 'This account is a Seller/Agency. Switch sales method to Coinseller.');
    }
    if (type === 'coinseller' && !targetIsSeller) {
      return sendResponse(res, 400, false, 'Target user is not an authorized Coin Seller.');
    }

    return sendResponse(res, 200, true, 'Recipient verified successfully', {
      user: {
        _id: String(target._id),
        userId: target.userId,
        name: target.name || 'User',
        userName: target.userName || `@user_${target.userId}`,
        meethiId: target.meethiId || `ID:${target.userId}`,
        image: target.image || (target as any).avatar || '',
        isCoinSeller: targetIsSeller,
        role: target.role,
      },
    });
  } catch (error: any) {
    console.error('Error verifying coin seller target:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to verify target account');
  }
};

/**
 * POST /api/coin-seller/transfer
 * Body: { targetType: 'user' | 'coinseller', targetUserId, amount, idempotencyKey? }
 */
export const transferOfflineCoins = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const { targetType = 'user', targetUserId, amount, idempotencyKey } = req.body;
    const mode = String(targetType).toLowerCase() === 'coinseller' ? 'coinseller' : 'user';
    const numAmount = Number(amount);

    if (!targetUserId || !String(targetUserId).trim()) {
      return sendResponse(res, 400, false, 'Target User ID is required');
    }
    if (!Number.isInteger(numAmount) || numAmount < 1) {
      return sendResponse(res, 400, false, 'Please enter a positive integer multiple of 1');
    }

    if (idempotencyKey && String(idempotencyKey).trim()) {
      const existing = await SellerTransaction.findOne({ idempotencyKey: String(idempotencyKey).trim() }).lean();
      if (existing) {
        return sendResponse(res, 200, true, 'Transfer already processed', {
          transaction: existing,
          availableBalance: existing.balanceAfter,
        });
      }
    }

    const sellerDoc = await User.findById(authUser.id);
    if (!sellerDoc || sellerDoc.isDeleted) return sendResponse(res, 401, false, 'Seller account not found');
    if (sellerDoc.isBlocked || sellerDoc.status === 'Blocked') {
      return sendResponse(res, 403, false, 'Your seller account is blocked');
    }

    const target = await resolveTargetByIdentifier(String(targetUserId));
    if (!target) return sendResponse(res, 404, false, 'Target user account not found');
    if (target.isBlocked || target.status === 'Blocked') {
      return sendResponse(res, 403, false, 'Target user account is blocked');
    }
    if (String(target._id) === String(sellerDoc._id)) {
      return sendResponse(res, 400, false, 'Cannot transfer to your own account');
    }

    const targetIsSeller = isUserSellerEligible(target);
    const targetRoleLower = String(target.role || '').toLowerCase();
    if (mode === 'coinseller' && !targetIsSeller) {
      return sendResponse(res, 400, false, 'Target user is not an authorized Coin Seller');
    }
    if (mode === 'user' && ['coinseller', 'seller', 'agency'].includes(targetRoleLower)) {
      return sendResponse(res, 400, false, 'Select "Coinseller" sales method to transfer to a Coin Seller');
    }

    const currentStock = Number(sellerDoc.sellerCoins || 0);
    if (currentStock < numAmount) {
      return sendResponse(
        res,
        400,
        false,
        `Insufficient Offline Coins. Available: ${currentStock.toLocaleString()}, Required: ${numAmount.toLocaleString()}`
      );
    }

    const pricing = await getActiveSellerPricing();
    const userRate = pricing.userDiamondsPerRupee || 16.7;
    const discountFactor = pricing.sellerDiscountFactor || 0.95;
    const customerAmount = Math.round(numAmount / userRate);
    const sellerCost = Math.round((numAmount * discountFactor) / userRate);
    const profitAmount = Math.max(0, customerAmount - sellerCost);

    const txId = `CSTX${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
    const ledgerId = `CSLD${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
    const txType = mode === 'coinseller' ? 'SELLER_TRANSFER' : 'USER_RECHARGE';
    const ik = idempotencyKey && String(idempotencyKey).trim() ? String(idempotencyKey).trim() : `IK_${txId}`;

    const outcome = await runWithTransaction(async (session) => {
      const opts = session ? { session } : {};

      const updatedSeller = await User.findOneAndUpdate(
        { _id: sellerDoc._id, sellerCoins: { $gte: numAmount } },
        { $inc: { sellerCoins: -numAmount } },
        { new: true, ...opts }
      );
      if (!updatedSeller) {
        throw new Error('INSUFFICIENT_STOCK');
      }

      const closingBalance = Number(updatedSeller.sellerCoins || 0);
      const openingBalance = closingBalance + numAmount;

      if (mode === 'coinseller') {
        const updatedRecvSeller = await User.findByIdAndUpdate(
          target._id,
          { $inc: { sellerCoins: numAmount } },
          { new: true, ...opts }
        );
        if (!updatedRecvSeller) throw new Error('Target seller not found');

        const recvAfter = Number(updatedRecvSeller.sellerCoins || 0);
        const recvBefore = Math.max(0, recvAfter - numAmount);

        await SellerLedger.create(
          [
            {
              ledgerId: `${ledgerId}_RCV`,
              sellerId: target.userId,
              sellerObjectId: target._id,
              transactionType: 'SELLER_TRANSFER_IN',
              openingBalance: recvBefore,
              credit: numAmount,
              debit: 0,
              closingBalance: recvAfter,
              transactionId: txId,
              targetUserId: sellerDoc.userId,
              sellerCost: 0,
              customerAmount: 0,
              profitAmount: 0,
            },
          ],
          opts
        );
      } else {
        await User.findByIdAndUpdate(target._id, { $inc: { diamonds: numAmount } }, { new: true, ...opts });
        await RechargeHistory.create(
          [
            {
              userId: target.userId,
              sellerId: sellerDoc.userId,
              userObjectId: target._id,
              diamonds: numAmount,
              coins: 0,
              amount: customerAmount,
              type: RechargeType.SELLER_CREDIT,
              paymentGateway: 'coin_seller_portal',
              date: new Date(),
            },
          ],
          opts
        );
      }

      const [transaction] = await SellerTransaction.create(
        [
          {
            transactionId: txId,
            sellerId: sellerDoc.userId,
            sellerObjectId: sellerDoc._id,
            userId: target.userId,
            userObjectId: target._id,
            transactionType: txType,
            diamonds: numAmount,
            sellerCost,
            customerAmount,
            profitAmount,
            balanceBefore: openingBalance,
            balanceAfter: closingBalance,
            status: 'SUCCESS',
            idempotencyKey: ik,
            referenceId: txId,
            metadata: {
              salesMethod: mode,
              targetUserName: target.name || 'User',
              targetUserAvatar: target.image || '',
              targetIsSeller,
            },
          },
        ],
        opts
      );

      await SellerLedger.create(
        [
          {
            ledgerId,
            sellerId: sellerDoc.userId,
            sellerObjectId: sellerDoc._id,
            transactionType: txType,
            openingBalance,
            credit: 0,
            debit: numAmount,
            closingBalance,
            transactionId: txId,
            transactionObjectId: transaction._id,
            targetUserId: target.userId,
            sellerCost,
            customerAmount,
            profitAmount,
          },
        ],
        opts
      );

      await AuditLog.create(
        [
          {
            adminId: sellerDoc._id,
            action: mode === 'coinseller' ? 'COIN_SELLER_TO_SELLER_TRANSFER' : 'COIN_SELLER_USER_TRANSFER',
            target: `${mode === 'coinseller' ? 'CoinSeller' : 'User'} #${target.userId}`,
            details: `Transferred ${numAmount.toLocaleString()} Offline Coins to ${target.name} (#${target.userId})`,
            ipAddress: req.ip || '127.0.0.1',
          },
        ],
        opts
      );

      return { transaction, closingBalance };
    });

    if (mode !== 'coinseller' && numAmount > 0) {
      const { VipService } = await import('../services/vip.service');
      void VipService.recordCoinRechargeAndSyncVip(target._id, numAmount, 'coin_seller_portal').catch(() => {});
    }

    // Update seller activity & level
    const profile = await ensureSellerProfile(sellerDoc);
    profile.lastSaleAt = new Date();
    const totalSoldAgg = await SellerTransaction.aggregate([
      {
        $match: {
          sellerObjectId: sellerDoc._id,
          transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
          status: 'SUCCESS',
        },
      },
      { $group: { _id: null, total: { $sum: '$diamonds' } } },
    ]);
    const nextLevel = computeNextSellerLevel(Number(totalSoldAgg[0]?.total || 0), profile.sellerLevel);
    if (nextLevel !== profile.sellerLevel) profile.sellerLevel = nextLevel;
    await profile.save();

    void createNotification(
      String(target._id),
      mode === 'coinseller' ? 'Offline Coins Received' : 'Coins Recharged',
      `Coin Seller ${sellerDoc.name || sellerDoc.userId} sent you ${numAmount.toLocaleString()} ${mode === 'coinseller' ? 'Offline Coins' : 'Coins'}.`,
      'official',
      { transactionId: txId, amount: numAmount, senderUserId: sellerDoc.userId }
    ).catch(() => {});

    if (!targetIsSeller) {
      Promise.all([import('../sockets'), User.findById(target._id).select('diamonds userId').lean()])
        .then(([{ getIO, getUserRoom }, latestTarget]) => {
          const io = getIO?.();
          if (io && latestTarget) {
            const bal = Number((latestTarget as any).diamonds ?? 0);
            const payload = { diamonds: bal, coins: bal, updatedAt: Date.now() };
            io.to(getUserRoom(String(target._id))).emit('balanceUpdated', payload);
            if ((latestTarget as any).userId) {
              io.to(getUserRoom(String((latestTarget as any).userId))).emit('balanceUpdated', payload);
            }
          }
        })
        .catch(() => {});
    }

    return sendResponse(
      res,
      200,
      true,
      `Successfully transferred ${numAmount.toLocaleString()} coins to ${target.name || target.userId}`,
      {
        availableBalance: outcome.closingBalance,
        sellerCoins: outcome.closingBalance,
        sellerLevel: profile.sellerLevel,
        transaction: outcome.transaction,
      }
    );
  } catch (error: any) {
    console.error('Error in transferOfflineCoins:', error);
    if (String(error?.message).includes('INSUFFICIENT_STOCK')) {
      return sendResponse(res, 400, false, 'Insufficient Offline Coins balance');
    }
    return sendResponse(res, 500, false, error.message || 'Transfer failed');
  }
};

/**
 * POST /api/coin-seller/exchange
 * Convert Personal Beans (User.coins) -> Offline Coins (User.sellerCoins)
 * Rate: 10,000 Beans = 9,500 Offline Coins
 */
export const exchangeBeansToOfflineCoins = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const rawBeans = Number(req.body?.beans);
    if (!Number.isInteger(rawBeans) || rawBeans < MIN_EXCHANGE_BEANS) {
      return sendResponse(res, 400, false, `Please enter at least ${MIN_EXCHANGE_BEANS} Beans`);
    }

    const sellerDoc = await User.findById(authUser.id);
    if (!sellerDoc || sellerDoc.isDeleted) return sendResponse(res, 404, false, 'Seller account not found');
    const profile = await ensureSellerProfile(sellerDoc);
    const rate = getExchangeRateForLevel(profile.sellerLevel);
    const offlineCoinsOut = Math.floor((rawBeans * rate.coinsPerUnit) / rate.beansPerUnit);
    if (offlineCoinsOut < 1) {
      return sendResponse(res, 400, false, 'Entered Beans amount is too small to convert to at least 1 Offline Coin');
    }

    if (Number(sellerDoc.coins || 0) < rawBeans) {
      return sendResponse(res, 400, false, `Insufficient Beans. Available: ${Number(sellerDoc.coins || 0).toLocaleString()}`);
    }

    const txId = `EXCH${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
    const ledgerId = `EXLD${Date.now()}${Math.floor(100 + Math.random() * 900)}`;

    const outcome = await runWithTransaction(async (session) => {
      const opts = session ? { session } : {};

      const updatedSeller = await User.findOneAndUpdate(
        { _id: sellerDoc._id, coins: { $gte: rawBeans } },
        { $inc: { coins: -rawBeans, sellerCoins: offlineCoinsOut } },
        { new: true, ...opts }
      );
      if (!updatedSeller) {
        throw new Error('INSUFFICIENT_BEANS');
      }

      const closingOffline = Number(updatedSeller.sellerCoins || 0);
      const openingOffline = Math.max(0, closingOffline - offlineCoinsOut);

      const [transaction] = await SellerTransaction.create(
        [
          {
            transactionId: txId,
            sellerId: sellerDoc.userId,
            sellerObjectId: sellerDoc._id,
            userId: sellerDoc.userId,
            userObjectId: sellerDoc._id,
            transactionType: 'BEANS_EXCHANGE',
            diamonds: offlineCoinsOut,
            sellerCost: rawBeans,
            customerAmount: offlineCoinsOut,
            profitAmount: 0,
            balanceBefore: openingOffline,
            balanceAfter: closingOffline,
            status: 'SUCCESS',
            referenceId: txId,
            metadata: { beansSpent: rawBeans, offlineCoinsReceived: offlineCoinsOut, rate: `${rate.beansPerUnit}:${rate.coinsPerUnit}` },
          },
        ],
        opts
      );

      await SellerLedger.create(
        [
          {
            ledgerId,
            sellerId: sellerDoc.userId,
            sellerObjectId: sellerDoc._id,
            transactionType: 'BEANS_EXCHANGE',
            openingBalance: openingOffline,
            credit: offlineCoinsOut,
            debit: 0,
            closingBalance: closingOffline,
            transactionId: txId,
            transactionObjectId: transaction._id,
            targetUserId: sellerDoc.userId,
          },
        ],
        opts
      );

      return {
        availableBalance: closingOffline,
        myBeans: Number(updatedSeller.coins || 0),
        offlineCoinsOut,
        beansSpent: rawBeans,
        transaction,
      };
    });

    return sendResponse(
      res,
      200,
      true,
      `Exchanged ${rawBeans.toLocaleString()} Beans into ${offlineCoinsOut.toLocaleString()} Offline Coins`,
      outcome
    );
  } catch (error: any) {
    console.error('Error exchanging beans to offline coins:', error);
    if (String(error?.message).includes('INSUFFICIENT_BEANS')) {
      return sendResponse(res, 400, false, 'Insufficient Beans balance');
    }
    return sendResponse(res, 500, false, error.message || 'Exchange failed');
  }
};

/**
 * GET /api/coin-seller/details
 * Query: ?userId=...&type=ALL|USER_RECHARGE|SELLER_TRANSFER|BEANS_EXCHANGE|STOCK_PURCHASE|ADMIN_ADJUSTMENT
 */
export const getCoinSellerDetails = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const { userId, type = 'ALL', page = '1', limit = '30' } = req.query;
    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(limit), 10) || 30));
    const skip = (pageNum - 1) * limitNum;

    const query: any = { sellerObjectId: new mongoose.Types.ObjectId(authUser.id) };
    const cleanType = String(type || 'ALL').toUpperCase();
    if (cleanType !== 'ALL') {
      query.transactionType = cleanType;
    }

    if (userId && String(userId).trim()) {
      const qStr = String(userId).trim();
      const qNum = Number(qStr);
      query.$or = [
        { transactionId: { $regex: qStr, $options: 'i' } },
        ...(!isNaN(qNum) ? [{ userId: qNum }] : []),
      ];
    }

    const [items, total] = await Promise.all([
      SellerTransaction.find(query)
        .populate('userObjectId', 'userId name image avatar role isCoinSeller')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      SellerTransaction.countDocuments(query),
    ]);

    return sendResponse(res, 200, true, 'Seller details fetched', {
      details: items,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
    });
  } catch (error: any) {
    console.error('Error fetching coin seller details:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to fetch details');
  }
};

/**
 * GET /api/coin-seller/rank
 * Query: ?country=All|India|...&period=this_month|last_month
 */
export const getCoinSellerRank = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const country = String(req.query.country || 'All').trim();
    const period = String(req.query.period || 'this_month').toLowerCase() === 'last_month'
      ? 'last_month'
      : 'this_month';

    const now = new Date();
    const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const dateMatch =
      period === 'last_month'
        ? { $gte: startOfLastMonth, $lt: startOfThisMonth }
        : { $gte: startOfThisMonth, $lt: startOfNextMonth };

    const salesAgg = await SellerTransaction.aggregate([
      {
        $match: {
          transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
          status: 'SUCCESS',
          createdAt: dateMatch,
        },
      },
      {
        $group: {
          _id: '$sellerObjectId',
          coinsSold: { $sum: '$diamonds' },
          orders: { $sum: 1 },
        },
      },
    ]);

    const salesMap = new Map<string, { coinsSold: number; orders: number }>(
      salesAgg.map((row) => [String(row._id), { coinsSold: Number(row.coinsSold || 0), orders: Number(row.orders || 0) }])
    );

    const userFilter: any = {
      isDeleted: { $ne: true },
      $or: [{ isCoinSeller: true }, { role: 'coinSeller' }, { 'appFeatures.coinSeller': true }],
    };
    if (country && country.toLowerCase() !== 'all') {
      userFilter['country.name'] = { $regex: `^${country}$`, $options: 'i' };
    }

    const sellers = await User.find(userFilter)
      .select('_id userId name image avatar wealthLevel charmLevel level country')
      .lean();

    const profiles = await CoinSellerProfile.find({
      userObjectId: { $in: sellers.map((s: any) => s._id) },
    })
      .select('userObjectId paymentCountries sellerLevel')
      .lean();
    const profileMap = new Map(profiles.map((p: any) => [String(p.userObjectId), p]));

    const rankedAll = sellers
      .filter((s: any) => {
        if (!country || country.toLowerCase() === 'all') return true;
        const p: any = profileMap.get(String(s._id));
        const inProfileCountries = Array.isArray(p?.paymentCountries)
          && p.paymentCountries.some((c: any) => String(c.countryName || '').toLowerCase() === country.toLowerCase());
        const inUserCountry = String(s?.country?.name || '').toLowerCase() === country.toLowerCase();
        return inProfileCountries || inUserCountry;
      })
      .map((s: any) => {
        const stat = salesMap.get(String(s._id)) || { coinsSold: 0, orders: 0 };
        const p: any = profileMap.get(String(s._id));
        return {
          _id: String(s._id),
          userId: s.userId,
          name: s.name || 'Seller',
          image: s.image || s.avatar || '',
          level: Number(s.wealthLevel || s.level || 1),
          sellerLevel: p?.sellerLevel || 'Beginner Seller',
          coinsSold: stat.coinsSold,
          orders: stat.orders,
        };
      })
      .sort((a, b) => b.coinsSold - a.coinsSold)
      .map((entry, idx) => ({ ...entry, rank: entry.coinsSold > 0 ? idx + 1 : null }));

    const myIndex = rankedAll.findIndex((r) => String(r._id) === String(authUser.id));
    let myEntry = myIndex >= 0 ? rankedAll[myIndex] : null;
    if (!myEntry) {
      const me = await User.findById(authUser.id).select('_id userId name image avatar wealthLevel level').lean();
      const myStat = salesMap.get(String(authUser.id)) || { coinsSold: 0, orders: 0 };
      if (me) {
        myEntry = {
          _id: String(me._id),
          userId: me.userId,
          name: me.name || 'Seller',
          image: me.image || (me as any).avatar || '',
          level: Number((me as any).wealthLevel || (me as any).level || 1),
          sellerLevel: 'Beginner Seller',
          coinsSold: myStat.coinsSold,
          orders: myStat.orders,
          rank: null,
        };
      }
    }

    const secondsRemaining = Math.max(0, Math.floor((startOfNextMonth.getTime() - now.getTime()) / 1000));

    return sendResponse(res, 200, true, 'Coin seller ranking fetched', {
      period,
      country,
      secondsRemaining,
      list: rankedAll.slice(0, 50),
      myRank: myEntry,
    });
  } catch (error: any) {
    console.error('Error fetching coin seller rank:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to load ranking');
  }
};

/**
 * GET /api/coin-seller/customers
 * Query: ?tab=recommend|old&filter=all|user|agency|reseller
 */
export const getCoinSellerCustomers = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const tab = String(req.query.tab || 'recommend').toLowerCase() === 'old' ? 'old' : 'recommend';
    const filter = String(req.query.filter || 'all').toLowerCase();

    const sellerDoc = await User.findById(authUser.id)
      .select('userId sellerCoins country')
      .lean();
    if (!sellerDoc) return sendResponse(res, 404, false, 'Seller not found');

    const profile = await ensureSellerProfile(sellerDoc);

    if (tab === 'old') {
      const buyersAgg = await SellerTransaction.aggregate([
        {
          $match: {
            sellerObjectId: sellerDoc._id,
            transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
            status: 'SUCCESS',
            userObjectId: { $ne: null },
          },
        },
        {
          $group: {
            _id: '$userObjectId',
            totalCoins: { $sum: '$diamonds' },
            orderCount: { $sum: 1 },
            lastPurchasedAt: { $max: '$createdAt' },
            hasSellerTx: {
              $max: { $cond: [{ $eq: ['$transactionType', 'SELLER_TRANSFER'] }, 1, 0] },
            },
          },
        },
        { $sort: { lastPurchasedAt: -1 } },
        { $limit: 50 },
      ]);

      const buyerUsers = buyersAgg.length
        ? await User.find({ _id: { $in: buyersAgg.map((b) => b._id) } })
            .select('_id userId name image avatar gender age role isCoinSeller appFeatures isOnline')
            .lean()
        : [];
      const userMap = new Map(buyerUsers.map((u: any) => [String(u._id), u]));

      const customers = buyersAgg
        .map((agg) => {
          const u: any = userMap.get(String(agg._id));
          if (!u) return null;
          const isReseller = Boolean(
            agg.hasSellerTx ||
              u.isCoinSeller ||
              u.appFeatures?.coinSeller ||
              ['coinSeller', 'seller'].includes(String(u.role))
          );
          if (filter === 'reseller' && !isReseller) return null;
          if (filter === 'user' && isReseller) return null;
          return {
            _id: String(u._id),
            userId: u.userId,
            name: u.name || 'User',
            image: u.image || u.avatar || '',
            gender: u.gender || '',
            age: u.age || null,
            isOnline: Boolean(u.isOnline),
            customerType: isReseller ? 'reseller' : 'user',
            totalCoins: Number(agg.totalCoins || 0),
            orderCount: Number(agg.orderCount || 0),
            lastPurchasedAt: agg.lastPurchasedAt,
          };
        })
        .filter(Boolean);

      return sendResponse(res, 200, true, 'Old customers fetched', { customers });
    }

    // Recommend tab
    const supportedCountries = (profile.paymentCountries || []).map((c) => c.countryName).filter(Boolean);
    const sellerBalance = Number(sellerDoc.sellerCoins || 0);
    const levelEligible = ['Standard Seller', 'Senior Seller'].includes(profile.sellerLevel);
    const balanceEligible = sellerBalance >= RECOMMEND_MIN_OFFLINE_COINS;

    let recommended: any[] = [];
    if (levelEligible && balanceEligible && supportedCountries.length > 0) {
      const recQuery: any = {
        _id: { $ne: sellerDoc._id },
        isDeleted: { $ne: true },
        isBlocked: { $ne: true },
        isOnline: true,
        'country.name': { $in: supportedCountries.map((c) => new RegExp(`^${c}$`, 'i')) },
      };
      if (filter === 'agency') {
        recQuery.$or = [{ role: 'agency' }, { isAgency: true }, { 'appFeatures.agency': true }];
      } else if (filter === 'user') {
        recQuery.role = { $in: ['user', 'host'] };
      }

      const candidates = await User.find(recQuery)
        .select('_id userId name image avatar gender age role isAgency appFeatures country isOnline')
        .sort({ lastActiveAt: -1 })
        .limit(30)
        .lean();

      recommended = candidates.map((u: any) => {
        const isAgency = Boolean(u.role === 'agency' || u.isAgency || u.appFeatures?.agency);
        return {
          _id: String(u._id),
          userId: u.userId,
          name: u.name || 'User',
          image: u.image || u.avatar || '',
          gender: u.gender || '',
          age: u.age || null,
          country: u.country?.name || '',
          customerType: isAgency ? 'agency' : 'user',
          isOnline: Boolean(u.isOnline),
        };
      });
    }

    return sendResponse(res, 200, true, 'Recommended customers fetched', {
      customers: recommended,
      quickMessages: profile.quickMessages || '',
      eligibility: {
        supportedCountriesCount: supportedCountries.length,
        sellerLevel: profile.sellerLevel,
        levelEligible,
        balanceEligible,
        availableBalance: sellerBalance,
        minBalanceRequired: RECOMMEND_MIN_OFFLINE_COINS,
      },
    });
  } catch (error: any) {
    console.error('Error fetching customers:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to fetch customers');
  }
};

/**
 * POST /api/coin-seller/quit
 */
export const quitCoinSellerRole = async (req: AuthRequest, res: Response) => {
  try {
    const authUser = req.user;
    if (!authUser) return sendResponse(res, 401, false, 'Unauthorized');

    const sellerDoc = await User.findById(authUser.id);
    if (!sellerDoc) return sendResponse(res, 404, false, 'User not found');

    const remainingOffline = Number(sellerDoc.sellerCoins || 0);
    if (remainingOffline > 0) {
      // Per CoinSeller Rule #2: closing account transfers remaining Offline Coins to own Coins account
      sellerDoc.diamonds = Number(sellerDoc.diamonds || 0) + remainingOffline;
      sellerDoc.sellerCoins = 0;
    }

    sellerDoc.isCoinSeller = false;
    if (!sellerDoc.appFeatures) (sellerDoc as any).appFeatures = {};
    (sellerDoc as any).appFeatures.coinSeller = false;
    if (sellerDoc.role === 'coinSeller') {
      sellerDoc.role = 'user' as any;
    }
    await sellerDoc.save();

    await CoinSellerProfile.findOneAndUpdate(
      { userObjectId: sellerDoc._id },
      { $set: { isActiveSeller: false, quitAt: new Date() } }
    );

    await AuditLog.create({
      adminId: sellerDoc._id,
      action: 'QUIT_COIN_SELLER_ROLE',
      target: `User #${sellerDoc.userId}`,
      details: `User #${sellerDoc.userId} resigned from Coin Seller role`,
      ipAddress: req.ip || '127.0.0.1',
    });

    return sendResponse(res, 200, true, 'You have resigned from the Coin Seller role', {
      isCoinSeller: false,
      role: sellerDoc.role,
    });
  } catch (error: any) {
    console.error('Error quitting coin seller role:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to quit Coin Seller role');
  }
};

/**
 * GET /api/coin-seller/public-sellers
 * Authenticated user endpoint to view active verified offline coin sellers (when enabled in SystemConfig)
 */
export const getPublicOfflineCoinSellers = async (_req: AuthRequest, res: Response) => {
  try {
    const SystemConfig = (await import('../models/systemConfig.model')).default;
    const config: any = await SystemConfig.findOne({ key: 'global_config' })
      .select('isOfflineCoinEnabled')
      .lean();
    const enabled = config?.isOfflineCoinEnabled ?? true;

    if (!enabled) {
      return sendResponse(res, 200, true, 'Offline coin sellers disabled', {
        enabled: false,
        sellers: [],
      });
    }

    const [sellers, profiles, orderStats] = await Promise.all([
      User.find({
        isDeleted: { $ne: true },
        isBlocked: { $ne: true },
        status: { $ne: 'Blocked' },
        $or: [
          { role: 'coinSeller' },
          { isCoinSeller: true },
          { 'appFeatures.coinSeller': true },
        ],
      })
        .select('_id userId name image avatar sellerCoins role country customDisplayId isVerified isOnline lastActiveAt')
        .lean(),
      CoinSellerProfile.find({})
        .select('userObjectId isActiveSeller sellerLevel paymentCountries salesPriceImages whatsappCountryCode whatsappNumber quickMessages securityDeposit')
        .lean(),
      SellerTransaction.aggregate([
        {
          $match: {
            status: 'SUCCESS',
            transactionType: { $in: ['USER_RECHARGE', 'SELLER_TRANSFER'] },
          },
        },
        {
          $group: {
            _id: '$sellerObjectId',
            totalOrders: { $sum: 1 },
            totalSold: { $sum: '$diamonds' },
          },
        },
      ]),
    ]);

    const profileMap = new Map(profiles.map((p: any) => [String(p.userObjectId), p]));
    const orderMap = new Map(orderStats.map((o: any) => [String(o._id), o]));

    const formatted = sellers
      .filter((s: any) => {
        const prof: any = profileMap.get(String(s._id));
        return !prof || prof.isActiveSeller !== false;
      })
      .map((s: any) => {
        const prof: any = profileMap.get(String(s._id));
        const stats: any = orderMap.get(String(s._id));
        return {
          _id: String(s._id),
          userId: s.userId,
          customDisplayId: s.customDisplayId || null,
          name: s.name || 'Coin Seller',
          image: s.image || s.avatar || '',
          avatar: s.avatar || s.image || '',
          availableCoins: Number(s.sellerCoins || 0),
          totalOrders: Number(stats?.totalOrders || 0),
          totalSold: Number(stats?.totalSold || 0),
          sellerLevel: prof?.sellerLevel || 'Verified Seller',
          role: s.role || 'coinSeller',
          country: s.country || null,
          isVerified: Boolean(s.isVerified),
          isOnline: Boolean(s.isOnline),
          lastActiveAt: s.lastActiveAt || null,
          paymentCountries: Array.isArray(prof?.paymentCountries) ? prof.paymentCountries : [],
          salesPriceImages: Array.isArray(prof?.salesPriceImages) ? prof.salesPriceImages : [],
          whatsappCountryCode: prof?.whatsappCountryCode || '+91',
          whatsappNumber: prof?.whatsappNumber || '',
          quickMessages: prof?.quickMessages || '',
          securityDeposit: Number(prof?.securityDeposit || 0),
        };
      })
      .sort((a, b) => {
        if (b.isOnline !== a.isOnline) return Number(b.isOnline) - Number(a.isOnline);
        if (b.availableCoins !== a.availableCoins) return b.availableCoins - a.availableCoins;
        return b.totalOrders - a.totalOrders;
      });

    return sendResponse(res, 200, true, 'Offline coin sellers retrieved', {
      enabled: true,
      sellers: formatted,
    });
  } catch (error: any) {
    console.error('Error fetching public offline coin sellers:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to fetch offline coin sellers');
  }
};
