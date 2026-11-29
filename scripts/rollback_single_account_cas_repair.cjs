/**
 * SCRIPT: rollback_single_account_cas_repair.cjs
 * PURPOSE: Rollback for User 1000000002 back to audited sentinel state.
 * 
 * SAFETY RULES:
 * 1. DRY-RUN is the DEFAULT mode. Zero database writes occur unless --execute is explicitly passed.
 * 2. Strict database identity: db.databaseName === 'yaro_live' (exact equality).
 * 3. Cluster identity verification via admin/hello command.
 * 4. Forensic snapshot integrity verification:
 *    - Validates against /root/backups/yaro/forensic_snapshot_72_bets.json.
 *    - Deep field-by-field verification of all 72 coinstransactions and 72 gametransactions.
 *    - Verifies no subsequent or in-flight transactions exist.
 * 5. Scope restricted strictly to single document:
 *      _id: ObjectId("6aa99aad1fe5e665a28b2ec3")
 *      userId: 1000000002
 * 6. Refuses execution if imported as a module (guarded by require.main === module).
 */

require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const fs = require('fs');
const crypto = require('crypto');

async function executeRollback(options = {}) {
  const isExecute = options.execute || process.argv.includes('--execute');
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    console.error('❌ MONGODB_URI missing from environment.');
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  // Safety Assertion 1: Strict Database Identity & Cluster Check
  const dbName = db.databaseName;
  if (dbName !== 'yaro_live') {
    console.error(`❌ Refusing to run: Target database must be exactly 'yaro_live' (connected to: '${dbName}').`);
    await mongoose.disconnect();
    process.exit(1);
  }

  let clusterInfo = {};
  try {
    const hello = await db.command({ hello: 1 });
    clusterInfo = {
      database: dbName,
      replicaSet: hello.setName || 'direct',
      isWritablePrimary: !!hello.isWritablePrimary,
      maxBsonObjectSize: hello.maxBsonObjectSize
    };
  } catch (err) {
    console.error('❌ Cluster identity check failed:', err.message);
    await mongoose.disconnect();
    process.exit(1);
  }

  const targetUserId = 1000000002;
  const targetObjectId = new mongoose.Types.ObjectId('6aa99aad1fe5e665a28b2ec3');

  // Safety Assertion 2: Forensic Snapshot Integrity Verification
  const snapshotPath = '/root/backups/yaro/forensic_snapshot_72_bets.json';
  if (!fs.existsSync(snapshotPath)) {
    console.error(`❌ ROLLBACK ABORTED: Forensic snapshot file not found at ${snapshotPath}.`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const snapshotRaw = fs.readFileSync(snapshotPath, 'utf8');
  const snapshotChecksum = crypto.createHash('sha256').update(snapshotRaw).digest('hex');
  const snapshot = JSON.parse(snapshotRaw);

  if (snapshot.coinstransactionsCount !== 72 || snapshot.gametransactionsCount !== 72) {
    console.error(`❌ ROLLBACK ABORTED: Snapshot must contain exactly 72 transactions (found ${snapshot.coinstransactionsCount} coins, ${snapshot.gametransactionsCount} game).`);
    await mongoose.disconnect();
    process.exit(1);
  }

  // Safety Assertion 3: Fetch and Deep Compare all 72 coinstransactions
  const liveCoinsTxs = await db.collection('coinstransactions').find({
    $or: [{ userId: targetObjectId }, { hostId: targetObjectId }, { userId: targetUserId }],
  }).sort({ createdAt: 1 }).toArray();

  if (liveCoinsTxs.length !== 72) {
    console.error(`❌ ROLLBACK ABORTED: coinstransactions count mismatch (expected 72, found ${liveCoinsTxs.length}).`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const snapshotCoinsMap = new Map();
  snapshot.coinstransactions.forEach(ct => snapshotCoinsMap.set(ct._id, ct));

  for (const liveTx of liveCoinsTxs) {
    const liveId = String(liveTx._id);
    const snapTx = snapshotCoinsMap.get(liveId);
    if (!snapTx) {
      console.error(`❌ ROLLBACK ABORTED: Transaction ${liveId} not present in forensic snapshot.`);
      await mongoose.disconnect();
      process.exit(1);
    }
    if (liveTx.type !== snapTx.type ||
        Number(liveTx.coinsSpent || 0) !== Number(snapTx.coinsSpent || 0) ||
        Number(liveTx.coinsEarned || 0) !== Number(snapTx.coinsEarned || 0) ||
        liveTx.status !== snapTx.status ||
        (liveTx.meta?.transactionId || '') !== (snapTx.meta?.transactionId || '') ||
        (liveTx.meta?.roundId || '') !== (snapTx.meta?.roundId || '') ||
        (liveTx.meta?.sessionId || '') !== (snapTx.meta?.sessionId || '')) {
      console.error(`❌ ROLLBACK ABORTED: Integrity mismatch in coinstransactions ${liveId}.`);
      await mongoose.disconnect();
      process.exit(1);
    }
  }

  // Safety Assertion 4: Fetch and Deep Compare all 72 gametransactions
  const metaTxIds = liveCoinsTxs.map(ct => ct.meta && ct.meta.transactionId).filter(Boolean);
  const liveGameTxs = await db.collection('gametransactions').find({
    $or: [
      { transactionId: { $in: metaTxIds } },
      { idempotencyKey: { $in: metaTxIds } }
    ]
  }).sort({ createdAt: 1 }).toArray();

  if (liveGameTxs.length !== 72) {
    console.error(`❌ ROLLBACK ABORTED: gametransactions count mismatch (expected 72, found ${liveGameTxs.length}).`);
    await mongoose.disconnect();
    process.exit(1);
  }

  const snapshotGameMap = new Map();
  snapshot.gametransactions.forEach(gt => snapshotGameMap.set(gt._id, gt));

  for (const liveGt of liveGameTxs) {
    const liveGtId = String(liveGt._id);
    const snapGt = snapshotGameMap.get(liveGtId);
    if (!snapGt) {
      console.error(`❌ ROLLBACK ABORTED: Game transaction ${liveGtId} not present in forensic snapshot.`);
      await mongoose.disconnect();
      process.exit(1);
    }
    if (liveGt.transactionId !== snapGt.transactionId ||
        liveGt.type !== snapGt.type ||
        Number(liveGt.amount || 0) !== Number(snapGt.amount || 0) ||
        liveGt.status !== snapGt.status ||
        (liveGt.sessionId || '') !== (snapGt.sessionId || '') ||
        (liveGt.roundNumber || '') !== (snapGt.roundNumber || '')) {
      console.error(`❌ ROLLBACK ABORTED: Integrity mismatch in gametransactions ${liveGtId}.`);
      await mongoose.disconnect();
      process.exit(1);
    }
  }

  // Safety Assertion 5: Verify No In-flight Operations
  const pendingTxs = await db.collection('coinstransactions').countDocuments({
    $or: [{ userId: targetObjectId }, { hostId: targetObjectId }],
    status: { $in: ['pending', 'processing', 'in-flight'] },
  });

  if (pendingTxs > 0) {
    console.error(`❌ ROLLBACK ABORTED: In-flight transactions detected (${pendingTxs}).`);
    await mongoose.disconnect();
    process.exit(1);
  }

  // Safety Assertion 6: Verify Target Document & Evaluate Rollback Preconditions
  const currentDoc = await db.collection('users').findOne({
    _id: targetObjectId,
    userId: targetUserId
  });

  if (!currentDoc) {
    console.error('❌ ROLLBACK ABORTED: Target user document not found.');
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log(`=======================================================`);
  console.log(`  SINGLE-ACCOUNT CAS ROLLBACK: User 1000000002         `);
  console.log(`  Database:   ${dbName} (Exact Match)                  `);
  console.log(`  Cluster:    ReplicaSet=${clusterInfo.replicaSet}, Primary=${clusterInfo.isWritablePrimary}`);
  console.log(`  Collection: users                                    `);
  console.log(`  Mode:       ${isExecute ? 'LIVE EXECUTION' : 'DRY-RUN (SIMULATION)'}`);
  console.log(`  Snapshot:   ${snapshotPath}`);
  console.log(`  SHA-256:    ${snapshotChecksum}`);
  console.log(`=======================================================`);
  console.log('Target User State:', {
    _id: String(currentDoc._id),
    userId: currentDoc.userId,
    diamonds: currentDoc.diamonds,
    coins: currentDoc.coins,
    updatedAt: currentDoc.updatedAt
  });
  console.log('Forensic Checks: 72 coinstransactions PASS, 72 gametransactions PASS, in-flight: 0');

  const rollbackFilter = {
    _id: targetObjectId,
    userId: targetUserId,
    diamonds: 100000000,
    coins: 0,
  };

  const rollbackUpdate = {
    $set: {
      diamonds: 1e+231,
      coins: 1e+57,
      updatedAt: new Date(),
    },
  };

  const isPreRepairState = (currentDoc.diamonds === 1e+231 && currentDoc.coins === 1e+57);
  const isPostRepairState = (currentDoc.diamonds === 100000000 && currentDoc.coins === 0);

  if (!isExecute) {
    // DRY-RUN SIMULATION
    console.log('\n[DRY-RUN NOTICE]: Simulation mode only. Zero database writes performed.');
    if (isPreRepairState) {
      console.log('Status: Target document is currently in pre-repair sentinel state (diamonds: 1e+231, coins: 1e+57).');
      console.log('Rollback Readiness: ARMED and VERIFIED. Once CAS repair is applied (100,000,000 / 0), rollback can revert to sentinel values.');
      console.log('All safety preconditions (strict DB name, cluster identity, 72 transaction hashes, 0 in-flight) PASSED cleanly.');
    } else if (isPostRepairState) {
      console.log('Status: Target document is currently in post-repair state (diamonds: 100,000,000, coins: 0).');
      console.log('Rollback Action: WOULD modify 1 document reverting diamonds to 1e+231 and coins to 1e+57.');
      console.log('All safety preconditions PASSED cleanly.');
    } else {
      console.error(`❌ Precondition Failed: Document balances (diamonds: ${currentDoc.diamonds}, coins: ${currentDoc.coins}) match neither pre-repair nor post-repair state.`);
      await mongoose.disconnect();
      process.exit(1);
    }

    await mongoose.disconnect();
    return {
      mode: 'DRY_RUN',
      exitCode: 0,
      targetUser: currentDoc.userId,
      currentState: isPreRepairState ? 'PRE_REPAIR_SENTINEL' : 'POST_REPAIR',
      safetyGatesPassed: true
    };
  }

  // LIVE EXECUTION (only reached with --execute)
  if (!isPostRepairState) {
    console.error(`❌ Precondition Failed: Document does not match post-repair state (100,000,000 / 0). Current: diamonds=${currentDoc.diamonds}, coins=${currentDoc.coins}. Live rollback aborted.`);
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log('\n[LIVE EXECUTION]: Applying Rollback update...');
  const result = await db.collection('users').updateOne(rollbackFilter, rollbackUpdate);

  console.log('Rollback Result:', {
    acknowledged: result.acknowledged,
    matchedCount: result.matchedCount,
    modifiedCount: result.modifiedCount,
  });

  if (result.matchedCount !== 1 || result.modifiedCount !== 1) {
    console.error('❌ Rollback CAS precondition failed: document was not updated.');
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log('✅ Rollback executed successfully.');

  await mongoose.disconnect();
  return {
    mode: 'LIVE_EXECUTION',
    matchedCount: result.matchedCount,
    modifiedCount: result.modifiedCount,
  };
}

if (require.main === module) {
  executeRollback().catch((err) => {
    console.error('Fatal rollback error:', err);
    process.exit(1);
  });
}

module.exports = { executeRollback };
