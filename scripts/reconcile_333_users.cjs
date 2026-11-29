require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function reconcile333() {
  const uri = process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;
  const users = db.collection('users');

  // Query only the 333 legitimate users (excluding test account 1000000002)
  const legitFilter = { userId: { $ne: 1000000002 } };

  const count = await users.countDocuments(legitFilter);

  // 1. Aggregation pipeline
  const agg = await users.aggregate([
    { $match: legitFilter },
    {
      $group: {
        _id: null,
        totalHistoricalDiamonds: { $sum: '$diamonds' },
        totalHistoricalCoins: { $sum: '$coins' },
        minDiamonds: { $min: '$diamonds' },
        maxDiamonds: { $max: '$diamonds' },
        minCoins: { $min: '$coins' },
        maxCoins: { $max: '$coins' }
      }
    }
  ]).toArray();

  // 2. Independent BigInt accumulation over cursor
  let bigIntDiamonds = 0n;
  let bigIntCoins = 0n;
  let nonZeroDiamondsCount = 0;
  let nonZeroCoinsCount = 0;
  let zeroBothCount = 0;
  let nonZeroBothCount = 0;
  let nonZeroDiamondsOnlyCount = 0;
  let nonZeroCoinsOnlyCount = 0;
  let anomalousUsers = [];

  const cursor = users.find(legitFilter, {
    projection: { userId: 1, role: 1, diamonds: 1, coins: 1, createdAt: 1 }
  });

  while (await cursor.hasNext()) {
    const doc = await cursor.next();
    const d = doc.diamonds;
    const c = doc.coins;

    // Check for any unexpected data types or values
    if (typeof d !== 'number' || typeof c !== 'number' || isNaN(d) || isNaN(c) || d < 0 || c < 0 || d > Number.MAX_SAFE_INTEGER || c > Number.MAX_SAFE_INTEGER) {
      anomalousUsers.push({
        userId: doc.userId,
        diamonds: d,
        coins: c,
        diamondsType: typeof d,
        coinsType: typeof c
      });
    }

    bigIntDiamonds += BigInt(d || 0);
    bigIntCoins += BigInt(c || 0);

    const hasD = (d || 0) > 0;
    const hasC = (c || 0) > 0;

    if (hasD) nonZeroDiamondsCount++;
    if (hasC) nonZeroCoinsCount++;

    if (hasD && hasC) nonZeroBothCount++;
    else if (hasD && !hasC) nonZeroDiamondsOnlyCount++;
    else if (!hasD && hasC) nonZeroCoinsOnlyCount++;
    else zeroBothCount++;
  }

  // 3. Complete list of all 333 users with non-zero balances (masked)
  const maskId = (id) => {
    if (!id) return 'UNKNOWN';
    const s = String(id);
    if (s.length <= 4) return s.charAt(0) + '***' + s.slice(-1);
    return s.slice(0, 4) + '****' + s.slice(-2);
  };

  const nonZeroUsersList = await users.find(
    { $and: [legitFilter, { $or: [{ diamonds: { $gt: 0 } }, { coins: { $gt: 0 } }] }] },
    { projection: { userId: 1, role: 1, diamonds: 1, coins: 1, createdAt: 1, _id: 0 } }
  ).sort({ diamonds: -1 }).toArray();

  const report = {
    legitimateUsersCount: count,
    historicalTotals: {
      totalSpendingCoins_diamonds: agg[0]?.totalHistoricalDiamonds,
      totalCreatorBeans_coins: agg[0]?.totalHistoricalCoins,
      bigIntVerification: {
        diamonds: bigIntDiamonds.toString(),
        coins: bigIntCoins.toString(),
        matchesAggExactly: (
          bigIntDiamonds.toString() === String(agg[0]?.totalHistoricalDiamonds) &&
          bigIntCoins.toString() === String(agg[0]?.totalHistoricalCoins)
        )
      }
    },
    balanceExtremes: {
      minDiamonds: agg[0]?.minDiamonds,
      maxDiamonds: agg[0]?.maxDiamonds,
      minCoins: agg[0]?.minCoins,
      maxCoins: agg[0]?.maxCoins
    },
    userBreakdown: {
      nonZeroBothCount,
      nonZeroDiamondsOnlyCount,
      nonZeroCoinsOnlyCount,
      zeroBothCount,
      sumCheck: (nonZeroBothCount + nonZeroDiamondsOnlyCount + nonZeroCoinsOnlyCount + zeroBothCount) === count
    },
    anomalousBalancesFound: anomalousUsers,
    allNonZeroLegitimateUsers: nonZeroUsersList.map(u => ({
      maskedUserId: maskId(u.userId),
      role: u.role,
      diamonds: u.diamonds,
      coins: u.coins,
      createdAt: u.createdAt
    }))
  };

  console.log(JSON.stringify(report, null, 2));

  await mongoose.disconnect();
}

reconcile333().catch(err => {
  console.error(err);
  process.exit(1);
});
