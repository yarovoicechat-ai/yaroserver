import mongoose, { Types } from 'mongoose';
import { User } from '../../models/user.model';
import { GameTransaction } from './game.models/gameTransaction.model';
import { CoinsTransaction } from '../../models/spentCoinModel';
import { TransactionType } from '../../constants/user';
import { v4 as uuidv4 } from 'uuid';

export interface DebitBetParams {
  userId: string | Types.ObjectId;
  gameId: string;
  sessionId: string;
  roundNumber?: number;
  betTarget: string;
  amount: number;
  idempotencyKey?: string;
}

export interface CreditWinParams {
  userId: string | Types.ObjectId;
  gameId: string;
  sessionId: string;
  roundNumber?: number;
  betTarget: string;
  multiplier: number;
  winAmount: number;
  idempotencyKey?: string;
  metadata?: Record<string, any>;
}

export interface RefundBetParams {
  userId: string | Types.ObjectId;
  gameId: string;
  sessionId: string;
  roundNumber?: number;
  amount: number;
  reason: string;
  idempotencyKey?: string;
}

export class GameWalletService {
  // Per-user sequential lock prevents concurrent Mongo write races during rapid betting
  private static userLocks = new Map<string, Promise<any>>();
  private static clientManagedUsers = new Map<string, number>();
  private static CLIENT_MANAGED_PREFIX = 'wallet:client_managed:';

  private static async getReadyRedis() {
    if (
      process.env.NODE_ENV === 'test' ||
      process.argv.some((a) => a.includes('.test.')) ||
      process.execArgv.some((a) => a.includes('test'))
    ) {
      return null;
    }
    try {
      const mod = await import('../../configs/redisConfig');
      const client = mod?.default;
      return client && (client.status === 'ready' || client.status === 'connect') ? client : null;
    } catch {
      return null;
    }
  }

  public static async markClientManagedWallet(
    userId: unknown,
    ttlSeconds = 86400
  ): Promise<void> {
    const key = String(userId || '').trim();
    if (!key) return;
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    this.clientManagedUsers.set(key, expiresAtMs);
    try {
      const redis = await this.getReadyRedis();
      if (redis) {
        await redis.set(`${this.CLIENT_MANAGED_PREFIX}${key}`, '1', 'EX', ttlSeconds);
      }
    } catch {
      // Non-blocking fallback to in-memory map & DB
    }
    try {
      if (mongoose.connection.readyState === 1 && Types.ObjectId.isValid(key)) {
        await User.updateOne(
          { _id: new Types.ObjectId(key) },
          { $set: { clientManagedWalletUntil: new Date(expiresAtMs) } }
        );
      }
    } catch {
      // Non-blocking fallback
    }
  }

  public static async isClientManagedWallet(userId: unknown, dbTimestamp?: Date | string | number | null): Promise<boolean> {
    if (dbTimestamp) {
      const dbMs = new Date(dbTimestamp).getTime();
      if (!isNaN(dbMs) && dbMs > Date.now()) {
        const key = String(userId || '').trim();
        if (key) this.clientManagedUsers.set(key, dbMs);
        return true;
      }
    }
    const key = String(userId || '').trim();
    if (!key) return false;
    const localExp = this.clientManagedUsers.get(key);
    if (localExp && localExp > Date.now()) {
      return true;
    }
    if (localExp) {
      this.clientManagedUsers.delete(key);
    }
    try {
      const redis = await this.getReadyRedis();
      if (redis) {
        const val = await redis.get(`${this.CLIENT_MANAGED_PREFIX}${key}`);
        if (val === '1') {
          this.clientManagedUsers.set(key, Date.now() + 60 * 1000);
          return true;
        }
      }
    } catch {
      // Redis unavailable; check DB / local fallback
    }
    try {
      if (mongoose.connection.readyState === 1 && Types.ObjectId.isValid(key)) {
        const doc = await User.findById(key).select('clientManagedWalletUntil').lean();
        const untilMs = doc?.clientManagedWalletUntil ? new Date(doc.clientManagedWalletUntil).getTime() : 0;
        if (untilMs > Date.now()) {
          this.clientManagedUsers.set(key, untilMs);
          return true;
        }
      }
    } catch {
      // Non-blocking fallback
    }
    return false;
  }

  private static emitBalanceUpdated(userObjectId: any, numericUserId: any, diamonds: number) {
    import('../../sockets')
      .then(({ getIO, getUserRoom }) => {
        try {
          const io = getIO();
          if (!io) return;
          const payload = { diamonds, coins: diamonds, updatedAt: Date.now() };
          if (userObjectId) io.to(getUserRoom(String(userObjectId))).emit('balanceUpdated', payload);
          if (numericUserId) io.to(getUserRoom(String(numericUserId))).emit('balanceUpdated', payload);
        } catch (_) {}
      })
      .catch(() => {});
  }

  private static async withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const key = String(userId);
    const prev = this.userLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.userLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.userLocks.get(key) === tail) {
        this.userLocks.delete(key);
      }
    }
  }

  /**
   * Get user wallet balance safely from DB
   */
  public static async getUserBalance(userId: string | Types.ObjectId): Promise<{ diamonds: number; coins: number; beans: number }> {
    const user = await User.findById(userId).select('diamonds coins beans').lean();
    if (!user) {
      throw new Error('User not found');
    }
    const coins = Number(user.diamonds ?? 0);
    const beans = Number((user as any).beans ?? user.coins ?? 0);
    return {
      coins,
      diamonds: coins,
      beans,
    };
  }

  /**
   * Atomic debit of bet amount with strict idempotency, per-user lock, and zero WriteConflict
   */
  public static async debitBet(params: DebitBetParams): Promise<{
    success: boolean;
    balanceAfter: number;
    transactionId: string;
    alreadyProcessed?: boolean;
  }> {
    const { userId, gameId, sessionId, roundNumber = 1, betTarget, amount } = params;
    const idempotencyKey = params.idempotencyKey || `bet_${sessionId}_r${roundNumber}_u${userId}_${betTarget}_${amount}_${Date.now()}`;

    return this.withUserLock(String(userId), async () => {
      // 1. Check if this exact bet transaction was already processed
      const existing = await GameTransaction.findOne({ idempotencyKey }).lean();
      if (existing) {
        return {
          success: existing.status === 'COMPLETED',
          balanceAfter: existing.balanceAfter,
          transactionId: existing.transactionId,
          alreadyProcessed: true,
        };
      }

      // 2. Single-document atomic debit (no multi-doc transaction WriteConflict on rapid taps)
      const updatedUser = await User.findOneAndUpdate(
        { _id: userId, diamonds: { $gte: amount } },
        {
          $inc: {
            diamonds: -amount,
            wealthExp: amount,
          },
        },
        { new: true }
      );

      if (!updatedUser) {
        const current = await User.findById(userId).select('diamonds').lean();
        if (!current) {
          throw new Error('User not found');
        }
        const balanceBefore = Number(current.diamonds ?? 0);
        throw new Error(`INSUFFICIENT_COINS: Current balance is ${balanceBefore}, required is ${amount}`);
      }

      const balanceAfter = Number(updatedUser.diamonds ?? 0);
      const balanceBefore = balanceAfter + amount;
      const transactionId = uuidv4();

      // 3. Create GameTransaction record (handle duplicate idempotencyKey gracefully)
      try {
        await GameTransaction.create({
          transactionId,
          idempotencyKey,
          sessionId,
          gameId,
          userId: updatedUser._id,
          type: 'BET',
          amount,
          balanceBefore,
          balanceAfter,
          roundNumber,
          betTarget,
          status: 'COMPLETED',
        });
      } catch (txErr: any) {
        if (txErr?.code === 11000) {
          const dup = await GameTransaction.findOne({ idempotencyKey }).lean();
          if (dup) {
            return {
              success: dup.status === 'COMPLETED',
              balanceAfter: dup.balanceAfter,
              transactionId: dup.transactionId,
              alreadyProcessed: true,
            };
          }
        }
        // Non-blocking audit log fallback so valid bet still succeeds
        console.warn('[GameWalletService] GameTransaction log warning:', txErr?.message);
      }

      // 4. Also log to CoinsTransaction for app-wide audit & stats
      try {
        await CoinsTransaction.create({
          userId: updatedUser._id,
          hostId: updatedUser._id,
          type: (TransactionType as any).GAME_BET || 'game_bet',
          coinsSpent: amount,
          status: 'completed' as any,
          meta: {
            gameId,
            sessionId,
            roundNumber,
            betTarget,
            transactionId,
          },
        });
      } catch {
        // Non-blocking fallback for spentCoin schema validation differences
      }

      await this.markClientManagedWallet(updatedUser._id, 86400);
      this.emitBalanceUpdated(updatedUser._id, updatedUser.userId, balanceAfter);

      return {
        success: true,
        balanceAfter,
        transactionId,
      };
    });
  }

  /**
   * Atomic credit of game win
   */
  public static async creditWin(params: CreditWinParams): Promise<{
    success: boolean;
    balanceAfter: number;
    transactionId: string;
    alreadyProcessed?: boolean;
  }> {
    const { userId, gameId, sessionId, roundNumber = 1, betTarget, multiplier, winAmount, metadata = {} } = params;
    const idempotencyKey = params.idempotencyKey || `win_${sessionId}_r${roundNumber}_u${userId}_${winAmount}`;

    return this.withUserLock(String(userId), async () => {
      // 1. Idempotency check
      const existing = await GameTransaction.findOne({ idempotencyKey }).lean();
      if (existing) {
        return {
          success: existing.status === 'COMPLETED',
          balanceAfter: existing.balanceAfter,
          transactionId: existing.transactionId,
          alreadyProcessed: true,
        };
      }

      // 2. Single-document atomic credit
      const updatedUser = await User.findByIdAndUpdate(
        userId,
        { $inc: { diamonds: winAmount } },
        { new: true }
      );

      if (!updatedUser) {
        throw new Error('User not found');
      }

      const balanceAfter = Number(updatedUser.diamonds ?? 0);
      const balanceBefore = Math.max(0, balanceAfter - winAmount);
      const transactionId = uuidv4();

      // 3. Record GameTransaction
      try {
        await GameTransaction.create({
          transactionId,
          idempotencyKey,
          sessionId,
          gameId,
          userId: updatedUser._id,
          type: 'WIN',
          amount: winAmount,
          balanceBefore,
          balanceAfter,
          roundNumber,
          betTarget,
          multiplier,
          metadata,
          status: 'COMPLETED',
        });
      } catch (txErr: any) {
        if (txErr?.code === 11000) {
          const dup = await GameTransaction.findOne({ idempotencyKey }).lean();
          if (dup) {
            return {
              success: dup.status === 'COMPLETED',
              balanceAfter: dup.balanceAfter,
              transactionId: dup.transactionId,
              alreadyProcessed: true,
            };
          }
        }
        console.warn('[GameWalletService] Win GameTransaction log warning:', txErr?.message);
      }

      // 4. Also log to CoinsTransaction
      try {
        await CoinsTransaction.create({
          userId: updatedUser._id,
          hostId: updatedUser._id,
          type: (TransactionType as any).GAME_WIN || 'game_win',
          hostEarning: winAmount,
          status: 'completed' as any,
          meta: {
            gameId,
            sessionId,
            roundNumber,
            betTarget,
            multiplier,
            transactionId,
          },
        });
      } catch {
        // Non-blocking
      }

      await this.markClientManagedWallet(updatedUser._id, 86400);
      this.emitBalanceUpdated(updatedUser._id, updatedUser.userId, balanceAfter);

      return {
        success: true,
        balanceAfter,
        transactionId,
      };
    });
  }

  /**
   * Refund bet in case of cancelled game round or server disconnect
   */
  public static async refundBet(params: RefundBetParams): Promise<{
    success: boolean;
    balanceAfter: number;
    transactionId: string;
  }> {
    const { userId, gameId, sessionId, roundNumber, amount, reason } = params;
    const idempotencyKey = params.idempotencyKey || `refund_${sessionId}_r${roundNumber}_u${userId}_${amount}`;

    return this.withUserLock(String(userId), async () => {
      const existing = await GameTransaction.findOne({ idempotencyKey }).lean();
      if (existing) {
        return {
          success: existing.status === 'COMPLETED',
          balanceAfter: existing.balanceAfter,
          transactionId: existing.transactionId,
        };
      }

      const updatedUser = await User.findByIdAndUpdate(
        userId,
        { $inc: { diamonds: amount } },
        { new: true }
      );

      if (!updatedUser) {
        throw new Error('User not found');
      }

      const balanceAfter = Number(updatedUser.diamonds ?? 0);
      const balanceBefore = Math.max(0, balanceAfter - amount);
      const transactionId = uuidv4();

      try {
        await GameTransaction.create({
          transactionId,
          idempotencyKey,
          sessionId,
          gameId,
          userId: updatedUser._id,
          type: 'REFUND',
          amount,
          balanceBefore,
          balanceAfter,
          roundNumber,
          metadata: { reason },
          status: 'COMPLETED',
        });
      } catch (txErr: any) {
        console.warn('[GameWalletService] Refund GameTransaction log warning:', txErr?.message);
      }

      this.emitBalanceUpdated(updatedUser._id, updatedUser.userId, balanceAfter);

      if (gameId === 'greedy-king') {
        import('./greedyKingFinancial/bettingTracker.service')
          .then(({ BettingTrackerService }) =>
            BettingTrackerService.recordBetRefund({
              userId: String(updatedUser._id),
              gameId,
              sessionId,
              roundNumber: roundNumber || 1,
              amount,
              reason,
              balanceBefore,
              balanceAfter,
              sourceTransactionId: transactionId,
              idempotencyKey: `gk_rfd_${idempotencyKey}`,
            })
          )
          .catch(() => {});
      }

      return {
        success: true,
        balanceAfter,
        transactionId,
      };
    });
  }
}
