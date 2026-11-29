require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function inspectGameTransactions() {
  const uri = process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const targetUserId = 1000000002;
  const user = await db.collection('users').findOne({ userId: targetUserId });
  const userObjectId = user._id;

  // Query all in gametransactions
  const gameTxs = await db.collection('gametransactions').find({
    $or: [
      { userId: targetUserId },
      { userId: String(targetUserId) },
      { userId: userObjectId },
      { userId: String(userObjectId) }
    ]
  }).sort({ createdAt: 1 }).toArray();

  // Summary by date and type
  const types = {};
  const statuses = {};
  let totalBetAmount = 0;
  let totalWinAmount = 0;

  gameTxs.forEach(gt => {
    types[gt.type] = (types[gt.type] || 0) + 1;
    statuses[gt.status] = (statuses[gt.status] || 0) + 1;
    if (gt.type === 'BET') totalBetAmount += (Number(gt.amount) || 0);
    if (gt.type === 'WIN') totalWinAmount += (Number(gt.amount) || 0);
  });

  const firstGt = gameTxs[0];
  const lastGt = gameTxs[gameTxs.length - 1];

  // Correlation with coinstransactions:
  // How many coinstransactions have transactionIds that match gametransactions?
  const coinsTxs = await db.collection('coinstransactions').find({
    $or: [{ userId: targetUserId }, { hostId: userObjectId }]
  }).toArray();

  const coinsMetaTxIds = new Set(coinsTxs.map(c => c.meta?.transactionId).filter(Boolean));
  const gameTxIds = new Set(gameTxs.map(g => g.transactionId).filter(Boolean));
  const gameIdempotencyKeys = new Set(gameTxs.map(g => g.idempotencyKey).filter(Boolean));

  let matchedTxIdCount = 0;
  for (const tid of coinsMetaTxIds) {
    if (gameTxIds.has(tid) || gameIdempotencyKeys.has(tid)) {
      matchedTxIdCount++;
    }
  }

  console.log(JSON.stringify({
    totalGameTransactions: gameTxs.length,
    types,
    statuses,
    totalBetAmount,
    totalWinAmount,
    earliest: {
      createdAt: firstGt?.createdAt,
      type: firstGt?.type,
      amount: firstGt?.amount,
      balanceBefore: firstGt?.balanceBefore,
      balanceAfter: firstGt?.balanceAfter,
      sessionId: firstGt?.sessionId
    },
    latest: {
      createdAt: lastGt?.createdAt,
      type: lastGt?.type,
      amount: lastGt?.amount,
      balanceBefore: lastGt?.balanceBefore,
      balanceAfter: lastGt?.balanceAfter,
      sessionId: lastGt?.sessionId
    },
    correlationWithCoinsTransactions: {
      totalCoinsTransactions: coinsTxs.length,
      coinsTransactionsWithMetaTxId: coinsMetaTxIds.size,
      matchedAcrossBothCollections: matchedTxIdCount
    },
    sampleGameTxs: gameTxs.slice(0, 3).map(g => ({
      id: g.transactionId,
      idempotencyKey: g.idempotencyKey,
      type: g.type,
      amount: g.amount,
      balanceBefore: g.balanceBefore,
      balanceAfter: g.balanceAfter,
      createdAt: g.createdAt
    })),
    last3GameTxs: gameTxs.slice(-3).map(g => ({
      id: g.transactionId,
      idempotencyKey: g.idempotencyKey,
      type: g.type,
      amount: g.amount,
      balanceBefore: g.balanceBefore,
      balanceAfter: g.balanceAfter,
      createdAt: g.createdAt
    }))
  }, null, 2));

  await mongoose.disconnect();
}

inspectGameTransactions().catch(err => {
  console.error(err);
  process.exit(1);
});
