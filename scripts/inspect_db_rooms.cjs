
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mongoose = require('mongoose');

const uri = process.env.MONGO_URI || process.env.MONGODB_URI;

mongoose.connect(uri).then(async () => {
  const rooms = await mongoose.connection.collection('rooms').find({}).toArray();
  console.log('Total rooms in DB:', rooms.length);
  for (const r of rooms) {
    console.log('channelName:', r.channelName, '| title:', r.title, '| ownerId:', r.ownerId, '| createdAt:', r.createdAt);
  }
  process.exit(0);
}).catch(e => { console.error(e); process.exit(1); });
