require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function checkWins() {
  const uri = process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const user = await db.collection('users').findOne({ userId: 1000000002 });
  const userObjectId = user._id;

  const winsInGame = await db.collection('gametransactions').find({
    userId: userObjectId,
    type: 'WIN'
  }).toArray();

  const winsInCoins = await db.collection('coinstransactions').find({
    hostId: userObjectId,
    type: 'game_win'
  }).toArray();

  console.log(JSON.stringify({
    winsInGameTransactions: winsInGame.map(w => ({
      txId: w.transactionId,
      amount: w.amount,
      balanceBefore: w.balanceBefore,
      balanceAfter: w.balanceAfter,
      roundNumber: w.roundNumber,
      createdAt: w.createdAt
    })),
    winsInCoinsTransactions: winsInCoins.map(w => ({
      coinsSpent: w.coinsSpent,
      coinsEarned: w.coinsEarned,
      meta: w.meta,
      createdAt: w.createdAt
    }))
  }, null, 2));

  await mongoose.disconnect();
}

checkWins().catch(err => {
  console.error(err);
  process.exit(1);
});
