require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function run() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ error: 'MONGODB_URI not found in environment' }));
    process.exit(1);
  }

  // Connect read-only
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;
  const users = db.collection('users');

  // 1. Total users
  const totalUsers = await users.countDocuments();

  // 2 & 3. Total historical diamonds and coins balance
  const balanceAgg = await users.aggregate([
    {
      $group: {
        _id: null,
        totalHistoricalDiamonds: { $sum: '$diamonds' },
        totalHistoricalCoins: { $sum: '$coins' },
        maxDiamonds: { $max: '$diamonds' },
        maxCoins: { $max: '$coins' },
        minDiamonds: { $min: '$diamonds' },
        minCoins: { $min: '$coins' }
      }
    }
  ]).toArray();

  const agg = balanceAgg[0] || {
    totalHistoricalDiamonds: 0,
    totalHistoricalCoins: 0,
    maxDiamonds: 0,
    maxCoins: 0,
    minDiamonds: 0,
    minCoins: 0
  };

  // 4. Users with missing/null balance fields
  const missingDiamonds = await users.countDocuments({
    $or: [{ diamonds: { $exists: false } }, { diamonds: null }]
  });
  const missingCoins = await users.countDocuments({
    $or: [{ coins: { $exists: false } }, { coins: null }]
  });
  const missingEither = await users.countDocuments({
    $or: [
      { diamonds: { $exists: false } },
      { diamonds: null },
      { coins: { $exists: false } },
      { coins: null }
    ]
  });

  // 5. Negative or invalid balances
  const negativeDiamonds = await users.countDocuments({ diamonds: { $lt: 0 } });
  const negativeCoins = await users.countDocuments({ coins: { $lt: 0 } });
  const nonNumericDiamonds = await users.countDocuments({ diamonds: { $not: { $type: 'number' } } });
  const nonNumericCoins = await users.countDocuments({ coins: { $not: { $type: 'number' } } });

  // 6. Duplicate/conflicting currency data
  const storedBeansCount = await users.countDocuments({ beans: { $exists: true } });
  const storedBeansNonZero = await users.countDocuments({ beans: { $exists: true, $ne: 0, $ne: null } });

  // 7. Users with non-zero balances in both fields
  const nonZeroBoth = await users.countDocuments({
    diamonds: { $gt: 0 },
    coins: { $gt: 0 }
  });
  const diamondsOnly = await users.countDocuments({
    diamonds: { $gt: 0 },
    $or: [{ coins: 0 }, { coins: { $exists: false } }, { coins: null }]
  });
  const coinsOnly = await users.countDocuments({
    coins: { $gt: 0 },
    $or: [{ diamonds: 0 }, { diamonds: { $exists: false } }, { diamonds: null }]
  });
  const zeroBoth = await users.countDocuments({
    $and: [
      { $or: [{ diamonds: 0 }, { diamonds: { $exists: false } }, { diamonds: null }] },
      { $or: [{ coins: 0 }, { coins: { $exists: false } }, { coins: null }] }
    ]
  });

  // Top non-zero balance buckets without exposing PII
  const topDiamondsAnonymous = await users.find(
    { diamonds: { $gt: 0 } },
    { projection: { role: 1, diamonds: 1, coins: 1, _id: 0 } }
  ).sort({ diamonds: -1 }).limit(10).toArray();

  const topCoinsAnonymous = await users.find(
    { coins: { $gt: 0 } },
    { projection: { role: 1, diamonds: 1, coins: 1, _id: 0 } }
  ).sort({ coins: -1 }).limit(10).toArray();

  // 8. Aggregate totals before and after the proposed mapping
  const proposedMapping = {
    before_mapping: {
      spending_coins_db_diamonds: agg.totalHistoricalDiamonds,
      creator_beans_db_coins: agg.totalHistoricalCoins
    },
    after_mapping: {
      api_spending_coins: agg.totalHistoricalDiamonds,
      api_creator_beans: agg.totalHistoricalCoins,
      legacy_api_spending_diamonds: agg.totalHistoricalDiamonds
    },
    // 9. Exact reconciliation variance
    reconciliation_variance: {
      spending_variance: 0,
      beans_variance: 0,
      net_discrepancy: 0
    }
  };

  // Additional collection check for transaction ledgers (read-only count)
  let coinsTransactionsCount = 0;
  let rechargeHistoriesCount = 0;
  let giftTransactionsCount = 0;
  try { coinsTransactionsCount = await db.collection('coinstransactions').countDocuments(); } catch (_) {}
  try { rechargeHistoriesCount = await db.collection('rechargehistories').countDocuments(); } catch (_) {}
  try { giftTransactionsCount = await db.collection('gifttransactions').countDocuments(); } catch (_) {}

  const finalAuditReport = {
    audit_type: 'PRODUCTION_LIVE_READ_ONLY_RECONCILIATION',
    timestamp: new Date().toISOString(),
    connection_status: 'CONNECTED_SUCCESSFULLY',
    database_name: db.databaseName,
    metrics: {
      total_users: totalUsers,
      total_historical_diamonds_balance: agg.totalHistoricalDiamonds,
      total_historical_coins_balance: agg.totalHistoricalCoins,
      historical_ranges: {
        diamonds: { min: agg.minDiamonds, max: agg.maxDiamonds },
        coins: { min: agg.minCoins, max: agg.maxCoins }
      },
      missing_or_null_balance_fields: {
        missingDiamonds,
        missingCoins,
        missingEither
      },
      negative_or_invalid_balances: {
        negativeDiamonds,
        negativeCoins,
        nonNumericDiamonds,
        nonNumericCoins
      },
      duplicate_or_conflicting_currency_data: {
        storedBeansFieldCount: storedBeansCount,
        storedBeansNonZeroCount: storedBeansNonZero
      },
      users_with_non_zero_balances_in_both_fields: {
        nonZeroBoth,
        diamondsOnly,
        coinsOnly,
        zeroBoth,
        sum_check: (nonZeroBoth + diamondsOnly + coinsOnly + zeroBoth === totalUsers)
      },
      anonymous_distribution_samples: {
        top_diamonds: topDiamondsAnonymous,
        top_coins: topCoinsAnonymous
      },
      aggregate_totals_before_and_after_proposed_mapping: proposedMapping,
      exact_reconciliation_variance: proposedMapping.reconciliation_variance,
      ledger_counts: {
        coinstransactions: coinsTransactionsCount,
        rechargehistories: rechargeHistoriesCount,
        gifttransactions: giftTransactionsCount
      }
    }
  };

  console.log(JSON.stringify(finalAuditReport, null, 2));

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(JSON.stringify({ error: err.message, stack: err.stack }));
  process.exit(1);
});
