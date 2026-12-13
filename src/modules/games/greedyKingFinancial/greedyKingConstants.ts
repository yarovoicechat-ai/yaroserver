import crypto from 'crypto';
import mongoose, { ClientSession } from 'mongoose';

export const GREEDY_KING_GAME_ID = 'greedy-king';
export const TARGET_NET_PROFIT_MARGIN_PCT = 40;
export const IST_OFFSET_MINUTES = 330; // Asia/Kolkata = UTC+05:30 (no DST)
export const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;

export type AccountingCurrency = 'COINS' | 'BEANS' | 'INR_PAISE';

export interface GreedyKingSpotRule {
  spotId: string;
  displayName: string;
  multiplier: number;
  weight: number;
}

/**
 * Official published Greedy King wheel spots and multipliers matching the live Cocos build.
 * Note: The static weights [20, 20, 20, 20, 15, 10, 5, 2] are fixed and NEVER adjusted dynamically
 * to chase profit or discriminate against players.
 */
export const GREEDY_KING_PUBLISHED_SPOTS: ReadonlyArray<GreedyKingSpotRule> = [
  { spotId: 'burger', displayName: 'Burger', multiplier: 5, weight: 20 },
  { spotId: 'lemon', displayName: 'Lemon', multiplier: 5, weight: 20 },
  { spotId: 'taco', displayName: 'Taco', multiplier: 5, weight: 20 },
  { spotId: 'mango', displayName: 'Mango', multiplier: 5, weight: 20 },
  { spotId: 'strawberry', displayName: 'Strawberry', multiplier: 10, weight: 15 },
  { spotId: 'pizza', displayName: 'Pizza', multiplier: 15, weight: 10 },
  { spotId: 'fruit_bowl', displayName: 'Fruit Bowl', multiplier: 25, weight: 5 },
  { spotId: 'hot_dog', displayName: 'Hot Dog', multiplier: 45, weight: 2 },
];

export const GREEDY_KING_LEGACY_SPOT_ALIASES: Record<string, string> = {
  fruit: 'fruit_bowl',
  fruitbowl: 'fruit_bowl',
  hotdog: 'hot_dog',
  apple: 'burger',
  orange: 'lemon',
  melon: 'pizza',
  banana: 'taco',
  berry: 'fruit_bowl',
  cherry: 'strawberry',
  grape: 'hot_dog',
};

export function normalizeSpotId(spotId: string): string {
  const raw = String(spotId || '').trim().toLowerCase();
  return GREEDY_KING_LEGACY_SPOT_ALIASES[raw] || raw;
}

export function getSpotRule(spotId: string): GreedyKingSpotRule | undefined {
  const normalized = normalizeSpotId(spotId);
  return GREEDY_KING_PUBLISHED_SPOTS.find((s) => s.spotId === normalized);
}

/**
 * Assert integer value for safe financial accounting (no floating point drift).
 */
export function assertIntegerAmount(value: unknown, fieldName = 'amount', allowZero = false): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || (allowZero ? num < 0 : num <= 0)) {
    throw new Error(`${fieldName} must be a ${allowZero ? 'non-negative' : 'positive'} integer`);
  }
  return num;
}

/**
 * Compute Asia/Kolkata (IST) calendar key YYYY-MM-DD (12:00:00 AM to 11:59:59.999 PM IST).
 */
export function getIstDateKey(date: Date = new Date()): string {
  const istShifted = new Date(date.getTime() + IST_OFFSET_MS);
  return istShifted.toISOString().slice(0, 10);
}

export function getIstMonthKey(date: Date = new Date()): string {
  return getIstDateKey(date).slice(0, 7);
}

export function getPreviousIstDateKey(istDateKey: string): string {
  const { periodStartUtc } = getIstDayBoundsUtc(istDateKey);
  return getIstDateKey(new Date(periodStartUtc.getTime() - 1000));
}

export function getIstDayBoundsUtc(istDateKey: string): { periodStartUtc: Date; periodEndUtc: Date } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(istDateKey)) {
    throw new Error(`Invalid IST date key: ${istDateKey}`);
  }
  const [y, m, d] = istDateKey.split('-').map((n) => parseInt(n, 10));
  const midnightUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endUtcMs = midnightUtcMs + 24 * 60 * 60 * 1000 - 1;
  return {
    periodStartUtc: new Date(midnightUtcMs),
    periodEndUtc: new Date(endUtcMs),
  };
}

export function computeNetProfitMetrics(params: {
  recognizedRevenue: number;
  winningPayouts: number;
  refunds: number;
  paymentFees: number;
  operationalExpenses: number;
  targetMarginPct?: number;
}): {
  recognizedRevenue: number;
  winningPayouts: number;
  refunds: number;
  paymentFees: number;
  operationalExpenses: number;
  netProfit: number;
  netProfitMarginPct: number;
  targetMarginPct: number;
  varianceFromTargetPct: number;
} {
  const recognizedRevenue = Math.trunc(Number(params.recognizedRevenue || 0));
  const winningPayouts = Math.trunc(Number(params.winningPayouts || 0));
  const refunds = Math.trunc(Number(params.refunds || 0));
  const paymentFees = Math.trunc(Number(params.paymentFees || 0));
  const operationalExpenses = Math.trunc(Number(params.operationalExpenses || 0));
  const targetMarginPct = Number(params.targetMarginPct ?? TARGET_NET_PROFIT_MARGIN_PCT);

  const netProfit = recognizedRevenue - winningPayouts - refunds - paymentFees - operationalExpenses;
  const netProfitMarginPct =
    recognizedRevenue > 0 ? Number(((netProfit / recognizedRevenue) * 100).toFixed(2)) : 0;
  const varianceFromTargetPct = Number((netProfitMarginPct - targetMarginPct).toFixed(2));

  return {
    recognizedRevenue,
    winningPayouts,
    refunds,
    paymentFees,
    operationalExpenses,
    netProfit,
    netProfitMarginPct,
    targetMarginPct,
    varianceFromTargetPct,
  };
}

export function computeIntegrityHash(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Execute MongoDB work inside a multi-document transaction when replica set supports it.
 * Falls back transparently without transaction if running on a standalone MongoDB node or mocked DB.
 */
export async function withOptionalMongoTransaction<T>(
  work: (session: ClientSession | null) => Promise<T>
): Promise<T> {
  if (mongoose.connection.readyState !== 1) {
    return work(null);
  }

  let session: ClientSession | null = null;
  try {
    session = await mongoose.startSession();
    let result!: T;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (err: any) {
    const msg = String(err?.message || '');
    const isStandaloneUnsupported =
      msg.includes('Transaction numbers are only allowed on a replica set') ||
      msg.includes('does not support transactions') ||
      err?.code === 20;
    if (isStandaloneUnsupported) {
      return work(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
}
