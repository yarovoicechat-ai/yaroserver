require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function investigate() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ error: 'MONGODB_URI missing' }));
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;
  const users = db.collection('users');

  const totalUsers = await users.countDocuments();

  // 1. Exact BSON Type distribution for diamonds and coins
  const bsonDistribution = await users.aggregate([
    {
      $project: {
        diamondsType: { $type: '$diamonds' },
        coinsType: { $type: '$coins' }
      }
    },
    {
      $group: {
        _id: {
          diamondsBsonType: '$diamondsType',
          coinsBsonType: '$coinsType'
        },
        count: { $sum: 1 }
      }
    }
  ]).toArray();

  // 2. Minimum and Maximum balance values in DB
  const minMaxAgg = await users.aggregate([
    {
      $group: {
        _id: null,
        minDiamonds: { $min: '$diamonds' },
        maxDiamonds: { $max: '$diamonds' },
        minCoins: { $min: '$coins' },
        maxCoins: { $max: '$coins' }
      }
    }
  ]).toArray();

  // 3. Check for special values: Number.MAX_VALUE, Infinity, -Infinity, NaN, Null, Strings, Objects
  const specialChecks = {
    nanDiamonds: await users.countDocuments({ diamonds: NaN }),
    nanCoins: await users.countDocuments({ coins: NaN }),
    nullDiamonds: await users.countDocuments({ diamonds: null }),
    nullCoins: await users.countDocuments({ coins: null }),
    missingDiamonds: await users.countDocuments({ diamonds: { $exists: false } }),
    missingCoins: await users.countDocuments({ coins: { $exists: false } }),
    stringDiamonds: await users.countDocuments({ diamonds: { $type: 'string' } }),
    stringCoins: await users.countDocuments({ coins: { $type: 'string' } }),
    objectDiamonds: await users.countDocuments({ diamonds: { $type: 'object' } }),
    objectCoins: await users.countDocuments({ coins: { $type: 'object' } }),
    negativeDiamonds: await users.countDocuments({ diamonds: { $lt: 0 } }),
    negativeCoins: await users.countDocuments({ coins: { $lt: 0 } }),
    isMaxDoubleDiamonds: await users.countDocuments({ diamonds: Number.MAX_VALUE }),
    isMaxDoubleCoins: await users.countDocuments({ coins: Number.MAX_VALUE }),
    isInfinityDiamonds: await users.countDocuments({ diamonds: Infinity }),
    isInfinityCoins: await users.countDocuments({ coins: Infinity })
  };

  // Helper to mask userId
  const maskId = (id) => {
    if (!id) return 'UNKNOWN';
    const s = String(id);
    if (s.length <= 4) return s.charAt(0) + '***' + s.slice(-1);
    return s.slice(0, 4) + '****' + s.slice(-2);
  };

  // 4. Top 20 largest Diamonds and Coins
  const top20DiamondsRaw = await users.find(
    { diamonds: { $gt: 0 } },
    { projection: { userId: 1, role: 1, diamonds: 1, coins: 1, createdAt: 1, _id: 0 } }
  ).sort({ diamonds: -1 }).limit(20).toArray();

  const top20CoinsRaw = await users.find(
    { coins: { $gt: 0 } },
    { projection: { userId: 1, role: 1, diamonds: 1, coins: 1, createdAt: 1, _id: 0 } }
  ).sort({ coins: -1 }).limit(20).toArray();

  const formatList = (list) => list.map(u => ({
    maskedUserId: maskId(u.userId),
    role: u.role,
    diamonds: typeof u.diamonds === 'number' ? (u.diamonds > 1e15 ? u.diamonds.toExponential(6) : u.diamonds) : String(u.diamonds),
    coins: typeof u.coins === 'number' ? (u.coins > 1e15 ? u.coins.toExponential(6) : u.coins) : String(u.coins),
    rawDiamonds: u.diamonds,
    rawCoins: u.coins,
    createdAt: u.createdAt,
    exceedsMaxSafeInt: (u.diamonds > Number.MAX_SAFE_INTEGER) || (u.coins > Number.MAX_SAFE_INTEGER)
  }));

  // 5. Aggregate validation using 3 Independent Methods
  // Calculation 1: MongoDB Aggregation pipeline ($sum)
  const calc1 = await users.aggregate([
    {
      $group: {
        _id: null,
        totalDiamonds: { $sum: '$diamonds' },
        totalCoins: { $sum: '$coins' }
      }
    }
  ]).toArray();

  // Calculation 2: Node.js safe numeric validation with IEEE-754 Double accumulator & MAX_SAFE_INTEGER breakdown
  let calc2TotalDiamondsDouble = 0;
  let calc2TotalCoinsDouble = 0;
  let calc2SafeDiamondsSum = 0;
  let calc2SafeCoinsSum = 0;
  let usersExceedingSafeInt = [];

  // Calculation 3: Individual document cursor iteration with BigInt for safe integer range + separate outlier bucket
  let calc3SafeUserCount = 0;
  let calc3SafeDiamondsBigInt = 0n;
  let calc3SafeCoinsBigInt = 0n;
  let calc3Outliers = [];

  const cursor = users.find({}, { projection: { userId: 1, role: 1, diamonds: 1, coins: 1, createdAt: 1, updatedAt: 1 } });
  while (await cursor.hasNext()) {
    const doc = await cursor.next();
    const dNum = Number(doc.diamonds ?? 0);
    const cNum = Number(doc.coins ?? 0);

    calc2TotalDiamondsDouble += dNum;
    calc2TotalCoinsDouble += cNum;

    const dExceeds = dNum > Number.MAX_SAFE_INTEGER;
    const cExceeds = cNum > Number.MAX_SAFE_INTEGER;

    if (dExceeds || cExceeds) {
      usersExceedingSafeInt.push({
        maskedUserId: maskId(doc.userId),
        exactUserId: doc.userId,
        role: doc.role,
        diamonds: doc.diamonds,
        coins: doc.coins,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt
      });
      calc3Outliers.push({
        userId: doc.userId,
        diamonds: dNum,
        coins: cNum
      });
    } else {
      calc2SafeDiamondsSum += dNum;
      calc2SafeCoinsSum += cNum;

      calc3SafeUserCount++;
      calc3SafeDiamondsBigInt += BigInt(Math.floor(dNum));
      calc3SafeCoinsBigInt += BigInt(Math.floor(cNum));
    }
  }

  // Investigation of Outlier Account 1000000002
  const outlierDoc = await users.findOne({ userId: 1000000002 });
  const outlierRaw = outlierDoc ? {
    maskedUserId: maskId(outlierDoc.userId),
    exactUserId: outlierDoc.userId,
    name: outlierDoc.name,
    role: outlierDoc.role,
    status: outlierDoc.status,
    isBlocked: outlierDoc.isBlocked,
    isDeleted: outlierDoc.isDeleted,
    diamonds: outlierDoc.diamonds,
    coins: outlierDoc.coins,
    diamondsType: typeof outlierDoc.diamonds,
    coinsType: typeof outlierDoc.coins,
    diamondsString: String(outlierDoc.diamonds),
    coinsString: String(outlierDoc.coins),
    createdAt: outlierDoc.createdAt,
    updatedAt: outlierDoc.updatedAt
  } : null;

  // Comparison & Discrepancies
  const result = {
    totalUsers,
    maxSafeInteger: Number.MAX_SAFE_INTEGER,
    bsonDistribution: bsonDistribution.map(b => ({
      diamondsBsonType: b._id.diamondsBsonType,
      coinsBsonType: b._id.coinsBsonType,
      userCount: b.count
    })),
    minMax: {
      minDiamonds: minMaxAgg[0]?.minDiamonds,
      maxDiamonds: minMaxAgg[0]?.maxDiamonds,
      minCoins: minMaxAgg[0]?.minCoins,
      maxCoins: minMaxAgg[0]?.maxCoins
    },
    specialValueChecks: specialChecks,
    unsafeIntegerOutliers: usersExceedingSafeInt,
    outlierUserDeepDive: outlierRaw,
    top20Diamonds: formatList(top20DiamondsRaw),
    top20Coins: formatList(top20CoinsRaw),
    independentThreeWayAggregateValidation: {
      calculation1_mongoSumAggregation: {
        totalDiamonds: calc1[0]?.totalDiamonds,
        totalCoins: calc1[0]?.totalCoins,
        explanation: 'MongoDB $sum operator over all 334 documents using internal BSON numeric accumulator'
      },
      calculation2_nodeDoubleAccumulator: {
        totalDiamonds: calc2TotalDiamondsDouble,
        totalCoins: calc2TotalCoinsDouble,
        explanation: 'Node.js 64-bit IEEE-754 float accumulator summing doc.diamonds and doc.coins for all 334 documents'
      },
      calculation3_segregatedBigIntAndOutlier: {
        safeProductionUsersCount: calc3SafeUserCount,
        safeDiamondsBigIntTotal: calc3SafeDiamondsBigInt.toString(),
        safeCoinsBigIntTotal: calc3SafeCoinsBigInt.toString(),
        outliersCount: calc3Outliers.length,
        outlierDiamondsSum: calc3Outliers.reduce((s, o) => s + o.diamonds, 0),
        outlierCoinsSum: calc3Outliers.reduce((s, o) => s + o.coins, 0)
      },
      comparison: {
        mongoSum_vs_nodeDouble_diamondsDiff: Math.abs((calc1[0]?.totalDiamonds || 0) - calc2TotalDiamondsDouble),
        mongoSum_vs_nodeDouble_coinsDiff: Math.abs((calc1[0]?.totalCoins || 0) - calc2TotalCoinsDouble),
        precisionNote: 'When 1e+231 is added to 600,880 in IEEE-754 64-bit float, 600,880 is smaller than 2^-53 of 1e+231, so 1e+231 + 600880 === 1e+231 mathematically due to floating point mantissa limit (53 bits).',
        actualLegitimateProductionDiamonds: calc3SafeDiamondsBigInt.toString(),
        actualLegitimateProductionCoins: calc3SafeCoinsBigInt.toString()
      }
    }
  };

  console.log(JSON.stringify(result, null, 2));

  await mongoose.disconnect();
}

investigate().catch(err => {
  console.error(err);
  process.exit(1);
});
