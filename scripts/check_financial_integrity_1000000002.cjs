require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function checkFinancialIntegrity() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ error: 'MONGODB_URI missing' }));
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const targetUserId = 1000000002;
  const user = await db.collection('users').findOne({ userId: targetUserId });
  if (!user) {
    console.error('User 1000000002 not found in DB');
    process.exit(1);
  }

  const userObjectId = user._id;

  // 1. Recharge History
  const recharges = await db.collection('rechargehistories').find({
    $or: [{ userId: targetUserId }, { userObjectId }]
  }).toArray();

  // 2. Call Billing Transactions (CoinsTransaction)
  const callTransactions = await db.collection('coinstransactions').find({
    $or: [{ userId: targetUserId }, { hostId: userObjectId }, { callerId: userObjectId }]
  }).toArray();

  // 3. Gift Transactions
  const giftTransactions = await db.collection('gifttransactions').find({
    $or: [{ senderId: userObjectId }, { receiverId: userObjectId }, { receiverIds: userObjectId }]
  }).toArray();

  // 4. Withdrawals
  const withdrawals = await db.collection('withdrawals').find({
    $or: [{ userId: targetUserId }, { userObjectId }]
  }).toArray();

  // 5. Spent Coins Ledger
  let spentCoins = [];
  try {
    spentCoins = await db.collection('spentcoins').find({
      $or: [{ userId: targetUserId }, { userObjectId }]
    }).toArray();
  } catch (_) {}

  // 6. Room Contributions
  let roomContributions = [];
  try {
    roomContributions = await db.collection('roomcontributions').find({
      $or: [{ userId: targetUserId }, { userObjectId }]
    }).toArray();
  } catch (_) {}

  // 7. Game Transactions / Game Bets
  let gameTransactions = [];
  try {
    gameTransactions = await db.collection('gametransactions').find({
      $or: [{ userId: targetUserId }, { userObjectId }]
    }).toArray();
  } catch (_) {}

  let gameBets = [];
  try {
    gameBets = await db.collection('gamebets').find({
      $or: [{ userId: targetUserId }, { userObjectId }]
    }).toArray();
  } catch (_) {}

  // 8. Payment Logs / Orders
  let paymentOrders = [];
  try {
    paymentOrders = await db.collection('payments').find({
      $or: [{ userId: targetUserId }, { userObjectId }]
    }).toArray();
  } catch (_) {}

  // 9. Seller Transactions
  let sellerTransactions = [];
  try {
    sellerTransactions = await db.collection('sellertransactions').find({
      $or: [{ userId: targetUserId }, { sellerId: targetUserId }]
    }).toArray();
  } catch (_) {}

  // 10. Store purchases / Inventory
  const inventory = Array.isArray(user.storeInventory) ? user.storeInventory : [];

  // Summary of Financial Impact
  const report = {
    userDocument: {
      _id: String(user._id),
      userId: user.userId,
      role: user.role,
      name: user.name,
      phoneNumberMasked: user.phoneNumber ? user.phoneNumber.slice(0, 3) + '****' + user.phoneNumber.slice(-2) : 'NONE',
      diamonds: user.diamonds,
      coins: user.coins,
      diamondsBsonType: typeof user.diamonds,
      coinsBsonType: typeof user.coins,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      isBlocked: user.isBlocked,
      isDeleted: user.isDeleted
    },
    ledgers: {
      rechargesCount: recharges.length,
      rechargesDetails: recharges.map(r => ({
        type: r.type,
        amount: r.amount,
        coins: r.coins,
        diamonds: r.diamonds,
        status: r.status,
        date: r.date || r.createdAt
      })),
      callTransactionsCount: callTransactions.length,
      giftTransactionsCount: giftTransactions.length,
      withdrawalsCount: withdrawals.length,
      spentCoinsCount: spentCoins.length,
      roomContributionsCount: roomContributions.length,
      gameTransactionsCount: gameTransactions.length,
      gameBetsCount: gameBets.length,
      paymentOrdersCount: paymentOrders.length,
      sellerTransactionsCount: sellerTransactions.length,
      storeInventoryItemsCount: inventory.length
    },
    hasRealFinancialActivity: (
      recharges.some(r => r.amount > 0) ||
      withdrawals.length > 0 ||
      callTransactions.length > 0 ||
      giftTransactions.length > 0 ||
      paymentOrders.length > 0
    )
  };

  console.log(JSON.stringify(report, null, 2));

  await mongoose.disconnect();
}

checkFinancialIntegrity().catch(err => {
  console.error(err);
  process.exit(1);
});
