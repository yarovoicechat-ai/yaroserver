require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

async function inspectDoc() {
  const uri = process.env.MONGODB_URI;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const user = await db.collection('users').findOne({ userId: 1000000002 });
  const sample = await db.collection('coinstransactions').findOne({ hostId: user._id });
  console.log(JSON.stringify(sample, null, 2));

  await mongoose.disconnect();
}

inspectDoc().catch(err => {
  console.error(err);
  process.exit(1);
});
