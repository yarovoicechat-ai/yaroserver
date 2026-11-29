require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function reconcileBets() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ error: 'MONGODB_URI missing' }));
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const targetUserId = 1000000002;
  const user = await db.collection('users').findOne({ userId: targetUserId });
  const userObjectId = user._id;

  // 1. List all collections in DB to see all game-related collections
  const allCollections = await db.listCollections().toArray();
  const collectionNames = allCollections.map(c => c.name);

  // Check any collection with 'game', 'greedy', 'bet', 'round', 'wallet', 'history'
  const gameRelatedColls = collectionNames.filter(n => /game|greedy|bet|round|wallet|recharge|coins/i.test(n));

  // 2. Query all transactions for user 1000000002 in coinstransactions
  const allUserTxs = await db.collection('coinstransactions').find({
    $or: [
      { userId: targetUserId },
      { userId: String(targetUserId) },
      { userId: userObjectId },
      { hostId: userObjectId },
      { callerId: userObjectId }
    ]
  }).sort({ createdAt: 1 }).toArray();

  // 3. Detailed classification of all 72 transactions
  let totalCoinsWagered = 0;
  let totalWinningPayouts = 0;
  let totalRefunds = 0;
  const statuses = {};
  const types = {};
  const roundIds = new Set();
  const transactionIds = new Set();
  const sessionIds = new Set();
  const duplicateTxIds = [];

  const detailedItems = allUserTxs.map((tx, idx) => {
    const type = tx.type || 'unknown';
    const status = tx.status || 'unknown';
    const coinsSpent = Number(tx.coinsSpent) || 0;
    const coinsEarned = Number(tx.coinsEarned) || 0;
    const meta = tx.meta || {};
    const txId = meta.transactionId || String(tx._id);
    const roundId = meta.roundId || null;
    const sessionId = meta.sessionId || null;

    types[type] = (types[type] || 0) + 1;
    statuses[status] = (statuses[status] || 0) + 1;

    if (type === 'game_bet') {
      totalCoinsWagered += coinsSpent;
    } else if (type === 'game_win') {
      totalWinningPayouts += coinsEarned;
    } else if (type === 'game_refund' || type === 'refund') {
      totalRefunds += (coinsEarned || coinsSpent);
    }

    if (roundId) roundIds.add(roundId);
    if (sessionId) sessionIds.add(sessionId);

    if (meta.transactionId) {
      if (transactionIds.has(meta.transactionId)) {
        duplicateTxIds.push(meta.transactionId);
      } else {
        transactionIds.add(meta.transactionId);
      }
    }

    return {
      index: idx + 1,
      id: String(tx._id),
      type,
      status,
      coinsSpent,
      coinsEarned,
      gameId: meta.gameId || null,
      roundId,
      sessionId,
      betTarget: meta.betTarget || null,
      transactionId: meta.transactionId || null,
      createdAt: tx.createdAt
    };
  });

  // 4. Check other potential game collections
  const otherGameData = {};
  for (const collName of gameRelatedColls) {
    if (collName === 'coinstransactions') continue;
    try {
      const count = await db.collection(collName).countDocuments({
        $or: [
          { userId: targetUserId },
          { userId: String(targetUserId) },
          { userId: userObjectId }
        ]
      });
      if (count > 0) {
        const samples = await db.collection(collName).find({
          $or: [
            { userId: targetUserId },
            { userId: String(targetUserId) },
            { userId: userObjectId }
          ]
        }).limit(5).toArray();
        otherGameData[collName] = { count, samples };
      }
    } catch (_) {}
  }

  // 5. Timeline Analysis
  const firstTxTime = allUserTxs[0]?.createdAt;
  const lastTxTime = allUserTxs[allUserTxs.length - 1]?.createdAt;
  const durationSeconds = firstTxTime && lastTxTime 
    ? Math.round((new Date(lastTxTime).getTime() - new Date(firstTxTime).getTime()) / 1000)
    : 0;

  const netGameImpact = totalWinningPayouts - totalCoinsWagered;

  const reconciliationReport = {
    user: {
      userId: targetUserId,
      userObjectId: String(userObjectId),
      role: user.role,
      name: user.name,
      currentDiamonds: user.diamonds,
      currentCoins: user.coins,
      currentDiamondsBsonType: typeof user.diamonds,
      currentCoinsBsonType: typeof user.coins,
      accountCreatedAt: user.createdAt,
      accountUpdatedAt: user.updatedAt
    },
    gameCollectionsFound: gameRelatedColls,
    otherGameDataMatches: otherGameData,
    betsReconciliation: {
      totalTransactionCount: allUserTxs.length,
      breakdownByType: types,
      breakdownByStatus: statuses,
      totalCoinsWagered,
      totalWinningPayouts,
      totalRefundsOrReversals: totalRefunds,
      netWalletBalanceImpact: netGameImpact,
      uniqueRoundsCount: roundIds.size,
      uniqueRoundsList: Array.from(roundIds),
      uniqueTransactionIdsCount: transactionIds.size,
      duplicateTransactionIdsCount: duplicateTxIds.length,
      duplicateTransactionIdsList: duplicateTxIds,
      uniqueSessionsCount: sessionIds.size,
      uniqueSessionsList: Array.from(sessionIds),
      timeline: {
        earliestBetTimestamp: firstTxTime,
        latestBetTimestamp: lastTxTime,
        elapsedDurationSeconds: durationSeconds,
        elapsedDurationMinutes: (durationSeconds / 60).toFixed(2)
      }
    },
    transactionLogSummary: {
      first3Transactions: detailedItems.slice(0, 3),
      last3Transactions: detailedItems.slice(-3)
    }
  };

  console.log(JSON.stringify(reconciliationReport, null, 2));

  await mongoose.disconnect();
}

reconcileBets().catch(err => {
  console.error(err);
  process.exit(1);
});
