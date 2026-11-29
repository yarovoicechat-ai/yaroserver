require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const fs = require('fs');
const crypto = require('crypto');

async function runChecklist() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ error: 'MONGODB_URI missing' }));
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const targetUserId = 1000000002;
  const targetObjectId = '6aa99aad1fe5e665a28b2ec3';

  // 1. User Document Verification
  const user = await db.collection('users').findOne({ userId: targetUserId });
  if (!user) {
    console.error('Target user 1000000002 not found');
    process.exit(1);
  }

  const idMatch = String(user._id) === targetObjectId;
  const userIdMatch = user.userId === targetUserId;
  const diamondsSentinelMatch = user.diamonds === 1e+231;
  const coinsSentinelMatch = user.coins === 1e+57;
  const diamondsBsonType = typeof user.diamonds;
  const coinsBsonType = typeof user.coins;

  // 2. 72 Transactions in coinstransactions
  const coinsTxs = await db.collection('coinstransactions').find({
    $or: [
      { userId: user._id },
      { userId: String(user._id) },
      { hostId: user._id },
      { userId: targetUserId }
    ]
  }).sort({ createdAt: 1 }).toArray();

  // 3. 72 Transactions in gametransactions on Nov 22
  const gameTxsNov22 = await db.collection('gametransactions').find({
    $or: [
      { userId: user._id },
      { userId: String(user._id) }
    ],
    createdAt: { $gte: new Date('2026-11-22T00:00:00.000Z') }
  }).sort({ createdAt: 1 }).toArray();

  // 4. Cross-Verification of 72 Transactions (IDs and Amounts)
  let matchedCount = 0;
  let mismatchedAmountCount = 0;
  const gameTxMap = new Map();
  gameTxsNov22.forEach(gt => {
    if (gt.transactionId) gameTxMap.set(gt.transactionId, gt);
  });

  const verificationDetails = coinsTxs.map(ct => {
    const metaTxId = ct.meta?.transactionId;
    const gameMatch = metaTxId ? gameTxMap.get(metaTxId) : null;
    const hasMatch = Boolean(gameMatch);
    if (hasMatch) matchedCount++;

    const coinsAmount = ct.coinsSpent || ct.coinsEarned || 0;
    const gameAmount = gameMatch?.amount || 0;
    const amountMatches = coinsAmount === gameAmount;
    if (hasMatch && !amountMatches) mismatchedAmountCount++;

    return {
      coinsTxId: String(ct._id),
      metaTxId,
      hasGameMatch: hasMatch,
      amountMatches,
      status: ct.status,
      type: ct.type,
      createdAt: ct.createdAt
    };
  });

  // 5. In-flight / Pending wallet operations check
  const pendingCoinsTxs = await db.collection('coinstransactions').countDocuments({
    $or: [{ userId: user._id }, { hostId: user._id }],
    status: { $in: ['pending', 'processing', 'in-flight', 'locked'] }
  });

  const pendingGameTxs = await db.collection('gametransactions').countDocuments({
    userId: user._id,
    status: { $in: ['PENDING', 'PROCESSING', 'IN_FLIGHT'] }
  });

  const pendingRecharges = await db.collection('rechargehistories').countDocuments({
    userId: targetUserId,
    status: { $in: ['PENDING', 'PROCESSING'] }
  });

  const pendingWithdrawals = await db.collection('withdrawals').countDocuments({
    userId: targetUserId,
    status: { $in: ['PENDING', 'PROCESSING'] }
  });

  // 6. Check for any transactions created AFTER latest forensic snapshot (2026-11-22T07:54:27.353Z)
  const latestForensicTimestamp = new Date('2026-11-22T07:54:27.353Z');
  const newerCoinsTxs = await db.collection('coinstransactions').find({
    $or: [{ userId: user._id }, { hostId: user._id }],
    createdAt: { $gt: latestForensicTimestamp }
  }).toArray();

  const newerGameTxs = await db.collection('gametransactions').find({
    userId: user._id,
    createdAt: { $gt: latestForensicTimestamp }
  }).toArray();

  // 7. Backup Creation and Verification
  const backupPath = '/root/apps/Yaro/YaroServer/backup_user_1000000002_pre_cas.json';
  
  // Format clean backup JSON representation of the exact MongoDB document
  const backupData = JSON.stringify(user, null, 2);
  fs.writeFileSync(backupPath, backupData, { encoding: 'utf8' });

  // Read back independently from disk
  const readBackData = fs.readFileSync(backupPath, { encoding: 'utf8' });
  const parsedBackup = JSON.parse(readBackData);

  const stats = fs.statSync(backupPath);
  const sha256 = crypto.createHash('sha256').update(readBackData).digest('hex');

  // Verify fields in backup
  const backupVerifications = {
    _id: parsedBackup._id,
    _id_matches: String(parsedBackup._id) === targetObjectId,
    userId: parsedBackup.userId,
    userId_matches: parsedBackup.userId === targetUserId,
    diamonds: parsedBackup.diamonds,
    diamonds_sentinel_matches: parsedBackup.diamonds === 1e+231,
    coins: parsedBackup.coins,
    coins_sentinel_matches: parsedBackup.coins === 1e+57,
    createdAt: parsedBackup.createdAt,
    updatedAt: parsedBackup.updatedAt,
    fileSize_bytes: stats.size,
    sha256_checksum: sha256,
    backup_file_path: backupPath
  };

  const output = {
    checklist_status: 'PRE_EXECUTION_VERIFICATION_COMPLETE',
    targetUserIdentity: {
      _id: String(user._id),
      _id_matches_target: idMatch,
      userId: user.userId,
      userId_matches_target: userIdMatch,
      currentDiamonds: user.diamonds,
      diamonds_matches_sentinel: diamondsSentinelMatch,
      diamondsBsonType,
      currentCoins: user.coins,
      coins_matches_sentinel: coinsSentinelMatch,
      coinsBsonType,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    },
    seventyTwoBetPreservation: {
      totalInCoinsTransactions: coinsTxs.length,
      totalInGameTransactionsNov22: gameTxsNov22.length,
      matchedTransactionIdCount: matchedCount,
      allTransactionIdsMatch: matchedCount === 72,
      mismatchedAmountCount,
      allAmountsMatch: mismatchedAmountCount === 0
    },
    pendingAndInFlightVerification: {
      pendingCoinsTransactions: pendingCoinsTxs,
      pendingGameTransactions: pendingGameTxs,
      pendingRecharges,
      pendingWithdrawals,
      zeroPendingOperationsConfirmed: (pendingCoinsTxs + pendingGameTxs + pendingRecharges + pendingWithdrawals) === 0
    },
    newerTransactionsSinceSnapshot: {
      newerCoinsTransactionsCount: newerCoinsTxs.length,
      newerGameTransactionsCount: newerGameTxs.length,
      zeroNewerTransactionsConfirmed: (newerCoinsTxs.length + newerGameTxs.length) === 0
    },
    backupVerification: backupVerifications
  };

  console.log(JSON.stringify(output, null, 2));

  await mongoose.disconnect();
}

runChecklist().catch(err => {
  console.error(err);
  process.exit(1);
});
