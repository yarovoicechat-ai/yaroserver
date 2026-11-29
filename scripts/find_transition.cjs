require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function findTransition() {
  const uri = process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const targetUserId = 1000000002;
  const user = await db.collection('users').findOne({ userId: targetUserId });
  const userObjectId = user._id;

  const gameTxs = await db.collection('gametransactions').find({
    $or: [{ userId: userObjectId }, { userId: String(userObjectId) }]
  }).sort({ createdAt: 1 }).toArray();

  let first1e231Index = -1;
  for (let i = 0; i < gameTxs.length; i++) {
    const b = gameTxs[i].balanceBefore;
    if (b > 1e100 || b === 1e231 || String(b).includes('e+')) {
      first1e231Index = i;
      break;
    }
  }

  const prevTx = first1e231Index > 0 ? gameTxs[first1e231Index - 1] : null;
  const currTx = first1e231Index >= 0 ? gameTxs[first1e231Index] : null;

  console.log(JSON.stringify({
    totalGameTxs: gameTxs.length,
    first1e231Index,
    lastNormalTx: prevTx ? {
      createdAt: prevTx.createdAt,
      type: prevTx.type,
      amount: prevTx.amount,
      balanceBefore: prevTx.balanceBefore,
      balanceAfter: prevTx.balanceAfter,
      idempotencyKey: prevTx.idempotencyKey
    } : null,
    first1e231Tx: currTx ? {
      createdAt: currTx.createdAt,
      type: currTx.type,
      amount: currTx.amount,
      balanceBefore: currTx.balanceBefore,
      balanceAfter: currTx.balanceAfter,
      idempotencyKey: currTx.idempotencyKey
    } : null
  }, null, 2));

  await mongoose.disconnect();
}

findTransition().catch(err => {
  console.error(err);
  process.exit(1);
});
