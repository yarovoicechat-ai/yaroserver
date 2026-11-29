require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const fs = require('fs');
const crypto = require('crypto');

async function exportSnapshot() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI missing');
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  if (db.databaseName !== 'yaro_live') {
    console.error(`Refusing to run: Target database must be exactly 'yaro_live', connected to '${db.databaseName}'`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const targetObjectId = new mongoose.Types.ObjectId('6aa99aad1fe5e665a28b2ec3');
  const targetUserId = 1000000002;

  // 1. Fetch all 72 transactions from coinstransactions
  const coinsTxs = await db.collection('coinstransactions').find({
    $or: [{ userId: targetObjectId }, { hostId: targetObjectId }, { userId: targetUserId }]
  }).sort({ createdAt: 1 }).toArray();

  if (coinsTxs.length !== 72) {
    console.error(`Expected exactly 72 coinstransactions, found ${coinsTxs.length}`);
    await mongoose.disconnect();
    process.exit(1);
  }

  // 2. Extract transaction IDs from coinsTxs meta
  const metaTxIds = coinsTxs.map(ct => ct.meta && ct.meta.transactionId).filter(Boolean);
  if (metaTxIds.length !== 72) {
    console.error(`Expected 72 meta.transactionIds in coinstransactions, found ${metaTxIds.length}`);
    await mongoose.disconnect();
    process.exit(1);
  }

  // 3. Fetch corresponding 72 records from gametransactions
  const gameTxs = await db.collection('gametransactions').find({
    $or: [
      { transactionId: { $in: metaTxIds } },
      { idempotencyKey: { $in: metaTxIds } }
    ]
  }).sort({ createdAt: 1 }).toArray();

  if (gameTxs.length !== 72) {
    console.error(`Expected exactly 72 matching gametransactions, found ${gameTxs.length}`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const snapshot = {
    exportedAt: new Date().toISOString(),
    targetUserId,
    targetObjectId: String(targetObjectId),
    coinstransactionsCount: coinsTxs.length,
    gametransactionsCount: gameTxs.length,
    coinstransactions: coinsTxs.map(ct => ({
      _id: String(ct._id),
      userId: String(ct.userId),
      hostId: String(ct.hostId),
      type: ct.type,
      coinsSpent: ct.coinsSpent,
      coinsEarned: ct.coinsEarned,
      status: ct.status,
      meta: ct.meta,
      createdAt: ct.createdAt
    })),
    gametransactions: gameTxs.map(gt => ({
      _id: String(gt._id),
      transactionId: gt.transactionId,
      idempotencyKey: gt.idempotencyKey,
      sessionId: gt.sessionId,
      gameId: gt.gameId,
      userId: String(gt.userId),
      type: gt.type,
      amount: gt.amount,
      balanceBefore: gt.balanceBefore,
      balanceAfter: gt.balanceAfter,
      roundNumber: gt.roundNumber,
      betTarget: gt.betTarget,
      status: gt.status,
      createdAt: gt.createdAt
    }))
  };

  const snapshotJson = JSON.stringify(snapshot, null, 2);
  const outPath = '/root/backups/yaro/forensic_snapshot_72_bets.json';
  fs.writeFileSync(outPath, snapshotJson, { encoding: 'utf8' });

  const sha256 = crypto.createHash('sha256').update(snapshotJson).digest('hex');
  const stats = fs.statSync(outPath);

  console.log(JSON.stringify({
    status: 'SNAPSHOT_EXPORTED',
    outPath,
    fileSize_bytes: stats.size,
    sha256_checksum: sha256,
    coinsTxsCount: coinsTxs.length,
    gameTxsCount: gameTxs.length
  }, null, 2));

  await mongoose.disconnect();
}

exportSnapshot().catch(err => {
  console.error(err);
  process.exit(1);
});
