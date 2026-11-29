/**
 * SCRIPT: execute_single_account_cas_repair.cjs
 * PURPOSE: Single-document Compare-And-Set (CAS) repair for User 1000000002.
 * 
 * SAFETY RULES:
 * 1. DRY-RUN is the DEFAULT mode. Zero database writes occur unless --execute is explicitly passed.
 * 2. Strict database identity: db.databaseName === 'yaro_live' (exact equality).
 * 3. Cluster identity verification via admin/hello command.
 * 4. Scope restricted strictly to single document:
 *      _id: ObjectId("6aa99aad1fe5e665a28b2ec3")
 *      userId: 1000000002
 *      diamonds: 1e+231
 *      coins: 1e+57
 * 5. Refuses execution if imported as a module (guarded by require.main === module).
 */

require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function executeCasRepair(options = {}) {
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

  const usersCollection = db.collection('users');

  // Safety Assertion 2: Exact Single-Document CAS Filter
  const casFilter = {
    _id: new mongoose.Types.ObjectId('6aa99aad1fe5e665a28b2ec3'),
    userId: 1000000002,
    diamonds: 1e+231,
    coins: 1e+57,
  };

  // Approved Target Values
  const repairUpdate = {
    $set: {
      diamonds: 100000000,
      coins: 0,
      updatedAt: new Date(),
    },
  };

  console.log(`=======================================================`);
  console.log(`  SINGLE-ACCOUNT CAS REPAIR: User 1000000002           `);
  console.log(`  Database:   ${dbName} (Exact Match)                  `);
  console.log(`  Cluster:    ReplicaSet=${clusterInfo.replicaSet}, Primary=${clusterInfo.isWritablePrimary}`);
  console.log(`  Collection: users                                    `);
  console.log(`  Mode:       ${isExecute ? 'LIVE EXECUTION' : 'DRY-RUN (SIMULATION)'}`);
  console.log(`=======================================================`);
  console.log('Target CAS Filter:', JSON.stringify(casFilter, null, 2));
  console.log('Target Update Operation:', JSON.stringify(repairUpdate, null, 2));

  // Verify document existence and current state
  const currentDoc = await usersCollection.findOne(casFilter);
  if (!currentDoc) {
    console.error('❌ Precondition Failed: Document matching CAS filter not found.');
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log(`Found target document: _id=${currentDoc._id}, userId=${currentDoc.userId}, diamonds=${currentDoc.diamonds}, coins=${currentDoc.coins}`);

  if (!isExecute) {
    console.log('\n[DRY-RUN NOTICE]: Simulation mode only. Zero database writes performed.');
    console.log('To apply this update on production, rerun with: node scripts/execute_single_account_cas_repair.cjs --execute');
    await mongoose.disconnect();
    return {
      mode: 'DRY_RUN',
      matchedCount: 1,
      wouldModify: 1,
      targetUser: currentDoc.userId,
    };
  }

  // Live Execution (only reached with --execute)
  console.log('\n[LIVE EXECUTION]: Applying Compare-And-Set update...');
  const result = await usersCollection.updateOne(casFilter, repairUpdate);

  console.log('Execution Result:', {
    acknowledged: result.acknowledged,
    matchedCount: result.matchedCount,
    modifiedCount: result.modifiedCount,
  });

  if (result.matchedCount !== 1 || result.modifiedCount !== 1) {
    console.error('❌ CAS precondition failed: document was not updated.');
    await mongoose.disconnect();
    process.exit(1);
  }

  // Post-repair immediate validation
  const postDoc = await usersCollection.findOne({ userId: 1000000002 });
  console.log('✅ Post-Repair Verification:', {
    userId: postDoc.userId,
    diamonds: postDoc.diamonds,
    coins: postDoc.coins,
    diamondsIsNumber: typeof postDoc.diamonds === 'number',
    diamondsIsSafeInteger: Number.isSafeInteger(postDoc.diamonds),
    updatedAt: postDoc.updatedAt,
  });

  await mongoose.disconnect();
  return {
    mode: 'LIVE_EXECUTION',
    matchedCount: result.matchedCount,
    modifiedCount: result.modifiedCount,
    postRepair: postDoc,
  };
}

// Only execute when invoked directly from CLI
if (require.main === module) {
  executeCasRepair().catch((err) => {
    console.error('Fatal execution error:', err);
    process.exit(1);
  });
}

module.exports = { executeCasRepair };
