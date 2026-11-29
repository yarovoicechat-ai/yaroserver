require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function verifyPostRepair() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI missing');
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  if (db.databaseName !== 'yaro_live') {
    console.error(`Target database must be exactly 'yaro_live', connected to '${db.databaseName}'`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const targetUserId = 1000000002;
  const targetObjectId = new mongoose.Types.ObjectId('6aa99aad1fe5e665a28b2ec3');

  // 1. Direct findOne
  const doc = await db.collection('users').findOne({ _id: targetObjectId, userId: targetUserId });
  if (!doc) {
    console.error('User document not found!');
    await mongoose.disconnect();
    process.exit(1);
  }

  // 2. BSON type check via aggregation $type
  const [typeDoc] = await db.collection('users').aggregate([
    { $match: { _id: targetObjectId } },
    {
      $project: {
        userId: 1,
        diamonds: 1,
        coins: 1,
        diamondsBsonType: { $type: '$diamonds' },
        coinsBsonType: { $type: '$coins' },
        updatedAt: 1
      }
    }
  ]).toArray();

  // 3. Collection-wide user count and aggregate balances
  const totalUsers = await db.collection('users').countDocuments();

  const [aggregateBalances] = await db.collection('users').aggregate([
    {
      $group: {
        _id: null,
        totalDiamonds: { $sum: '$diamonds' },
        totalCoins: { $sum: '$coins' },
        countDiamondsNumeric: {
          $sum: {
            $cond: [{ $in: [{ $type: '$diamonds' }, ['int', 'long', 'double', 'decimal']] }, 1, 0]
          }
        },
        countCoinsNumeric: {
          $sum: {
            $cond: [{ $in: [{ $type: '$coins' }, ['int', 'long', 'double', 'decimal']] }, 1, 0]
          }
        }
      }
    }
  ]).toArray();

  const report = {
    targetUserVerification: {
      _id: String(doc._id),
      userId: doc.userId,
      name: doc.name,
      role: doc.role,
      diamonds: doc.diamonds,
      diamondsJsType: typeof doc.diamonds,
      diamondsBsonType: typeDoc.diamondsBsonType,
      diamondsIsSafeInteger: Number.isSafeInteger(doc.diamonds),
      coins: doc.coins,
      coinsJsType: typeof doc.coins,
      coinsBsonType: typeDoc.coinsBsonType,
      coinsIsSafeInteger: Number.isSafeInteger(doc.coins),
      updatedAt: doc.updatedAt
    },
    collectionWideVerification: {
      totalUsers,
      totalDiamonds: aggregateBalances.totalDiamonds,
      totalCoins: aggregateBalances.totalCoins,
      countDiamondsNumeric: aggregateBalances.countDiamondsNumeric,
      countCoinsNumeric: aggregateBalances.countCoinsNumeric,
      expectedTotalDiamonds: 100016211,
      expectedTotalCoins: 1000,
      diamondsMatchExpected: aggregateBalances.totalDiamonds === 100016211,
      coinsMatchExpected: aggregateBalances.totalCoins === 1000
    }
  };

  console.log(JSON.stringify(report, null, 2));

  await mongoose.disconnect();
}

verifyPostRepair().catch(err => {
  console.error(err);
  process.exit(1);
});
