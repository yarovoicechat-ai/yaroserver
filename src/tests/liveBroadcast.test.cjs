const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const express = require("express");
const host = "507f1f77bcf86cd799439011";
const viewer = "507f1f77bcf86cd799439012";
const roomId = "507f1f77bcf86cd799439020";
let room, lastFilter, lastUpdate, tokenRole, createData;
let socketEnabled = false;
const broadcasts = [];
const giftAsset = { _id: '507f1f77bcf86cd799439030', name: 'Rose', icon: '🌹', price: 10,
  image: 'https://example.com/rose.png', animationUrl: 'https://example.com/rose.svga', mediaType: 'svga', duration: 5000 };
const socketServer = { to: channel => ({ emit: (event, payload) => broadcasts.push({ channel, event, payload }) }) };
const document = () => ({
  ...room,
  toObject() {
    return { ...room };
  },
});
const query = (value) => ({
  select() { return this; },
  lean() { return Promise.resolve(value); },
  populate() {
    return this;
  },
  sort() {
    return this;
  },
  limit() {
    return this;
  },
  then(resolve, reject) {
    return Promise.resolve(value).then(resolve, reject);
  },
});
const model = {
  findById: () => query(room ? document() : null),
  findByIdAndUpdate: (id, update) => {
    lastUpdate = update;
    return query({ ...document(), totalDiamonds: (room.totalDiamonds || 0) + (update.$inc?.totalDiamonds || 0) });
  },
  updateMany: async () => ({}),
  find: (filter) => {
    lastFilter = filter;
    return query(room ? [document()] : []);
  },
  findOne: (filter) => {
    lastFilter = filter;
    return query(room ? document() : null);
  },
  create: async (data) => {
    createData = data;
    return {
      ...data,
      _id: roomId,
      async populate() { return this; },
      toObject() {
        return { ...data, _id: roomId };
      },
    };
  },
  updateOne: async (filter, update) => {
    lastFilter = filter;
    lastUpdate = update;
    return {};
  },
  findOneAndUpdate: async (filter, update) => {
    lastFilter = filter;
    lastUpdate = update;
    return filter.host && String(filter.host) !== host ? null : document();
  },
};
const original = Module._load;
Module._load = function (name, parent, isMain) {
  if (name.endsWith("/models/liveBroadcast.model"))
    return { __esModule: true, default: model };
  if (name.endsWith("/models/user.model")) return { User: { findById: () => query({ name: 'Sender', level: 1 }) } };
  if (name.endsWith("/gift/gift.model")) return { GiftTransaction: {}, Gift: { findById: () => query(giftAsset) } };
  if (name.endsWith("/gift/gift.service")) return { GiftService: {
    sendGift: async () => ({ transaction: { _id: 'transaction-1' } }),
  } };
  if (name === '../sockets') return { getIOOptional: () => socketEnabled ? socketServer : null };
  if (name.endsWith('/sockets/liveBroadcastSocket')) return { getLiveBroadcastRoomChannel: id => `live:${id}` };
  if (name.endsWith("/middlewares/authorize.middleware"))
    return {
      verifyToken: (req, res, next) => {
        if (!req.headers["x-user"])
          return res.status(401).json({ success: false });
        req.user = {
          id: req.headers["x-user"],
          role: req.headers["x-role"] || "user",
        };
        next();
      },
      checkPermission: () => (req, res, next) =>
        req.user.role === "owner"
          ? next()
          : res.status(403).json({ success: false }),
    };
  if (name.endsWith("/services/yaroRtcSession.service"))
    return {
      RtcSessionService: {
        assertLiveStreamingProvider: async () => "AGORA",
      },
      YaroRtcSessionService: {
        assertLiveStreamingProvider: async () => "AGORA",
      },
    };
  if (name.endsWith("/services/agora/agoraToken.service"))
    return {
      AgoraTokenService: {
        resolveProject: async () => ({
          project: { _id: "project", appId: "app" },
          certificate: "secret",
        }),
      },
    };
  if (name === "agora-token")
    return {
      RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 },
      RtcTokenBuilder: {
        buildTokenWithUid: (...args) => {
          tokenRole = args[4];
          return "rtc-token";
        },
      },
    };
  return original.call(this, name, parent, isMain);
};
const router = require("../routes/liveBroadcastRoutes").default;
Module._load = original;
let server, base;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/live", router);
  app.use((error, req, res, next) =>
    res.status(500).json({ message: error.message })
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/live`;
});
test.after(() => new Promise((resolve) => server.close(resolve)));
test.beforeEach(() => {
  room = {
    _id: roomId,
    host,
    hostUid: 10,
    projectId: "project",
    title: "Live room",
    status: "live",
    heartbeatAt: new Date(),
    viewers: [
      { user: viewer, heartbeatAt: new Date() },
      { user: "stale", heartbeatAt: new Date(Date.now() - 120000) },
    ],
  };
  lastFilter = lastUpdate = createData = tokenRole = null;
  socketEnabled = false;
  broadcasts.length = 0;
});
const request = (
  path,
  user = viewer,
  body = {},
  role = "user",
  method = "POST"
) =>
  fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user ? { "x-user": user } : {}),
      "x-role": role,
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });

test("requires authentication for discovery and token issuance", async () => {
  assert.equal((await request("/rooms", "", {}, "user", "GET")).status, 401);
  assert.equal((await request(`/rooms/${roomId}/join`, "")).status, 401);
});
test("viewer cannot request broadcaster privileges via client data", async () => {
  const response = await request(`/rooms/${roomId}/join`, viewer, {
    isHost: true,
    hostUid: 999,
  });
  const { data } = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.rtc.isHost, false);
  assert.equal(tokenRole, 2);
  assert.equal(data.rtc.hostUid, 10);
  assert.equal(data.room.viewerCount, 1);
  assert.equal(data.room.projectId, undefined);
  assert.equal(data.room.viewers, undefined);
});
test("the actual room host receives a publisher token", async () => {
  const response = await request(`/rooms/${roomId}/join`, host);
  assert.equal((await response.json()).data.rtc.isHost, true);
  assert.equal(tokenRole, 1);
});

test("accepted co-hosts retain publisher privileges when renewing credentials", async () => {
  room.guests = [{ user: viewer, agoraUid: 20 }];
  const response = await request(`/rooms/${roomId}/join`, viewer);
  const { data } = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.rtc.isHost, false);
  assert.equal(data.rtc.isCoHost, true);
  assert.equal(tokenRole, 1);
});
test("rejects invalid IDs and ended rooms without issuing credentials", async () => {
  assert.equal((await request("/rooms/invalid/join")).status, 400);
  room = null;
  assert.equal((await request(`/rooms/${roomId}/join`)).status, 404);
  assert.equal(tokenRole, null);
});
test("host ownership is part of the atomic end query", async () => {
  assert.equal((await request(`/rooms/${roomId}/end`, viewer)).status, 404);
  assert.equal(lastFilter.host, viewer);
  assert.equal(lastFilter.status, "live");
  assert.equal((await request(`/rooms/${roomId}/end`, host)).status, 200);
  assert.equal(lastUpdate.$set.status, "ended");
});
test("moderation requires panel permission, including pin actions", async () => {
  assert.equal((await request(`/admin/rooms/${roomId}/end`)).status, 403);
  assert.equal(
    (await request(`/admin/rooms/${roomId}/pin`, viewer, { isPinned: true }))
      .status,
    403
  );
  assert.equal(
    (
      await request(
        `/admin/rooms/${roomId}/pin`,
        viewer,
        { isPinned: true },
        "owner"
      )
    ).status,
    200
  );
  assert.equal(lastUpdate.$set.isPinned, true);
});
test("validates metadata and takes host identity from authenticated account", async () => {
  assert.equal(
    (await request("/rooms", host, { title: "", category: "Live" })).status,
    400
  );
  assert.equal(
    (await request("/rooms", host, { title: "Hello", category: "fake" }))
      .status,
    400
  );
  assert.equal(
    (
      await request("/rooms", host, {
        title: "Hello",
        coverImage: "javascript:bad",
      })
    ).status,
    400
  );
  assert.equal(
    (
      await request("/rooms", host, {
        title: " Hello ",
        category: "Beauty",
        host: viewer,
        country: "India",
      })
    ).status,
    201
  );
  assert.equal(createData.host, host);
  assert.equal(createData.title, "Hello");
  assert.equal(createData.country, "India");
});
test("country filtering and backward compatibility", async () => {
  // 1. Without country param - backward compatibility returns all active rooms
  const resAll = await request("/rooms", viewer, {}, "user", "GET");
  assert.equal(resAll.status, 200);
  assert.equal(lastFilter.country, undefined);

  // 2. With country=India - applies case-insensitive country filter
  const resIndia = await request("/rooms?country=India", viewer, {}, "user", "GET");
  assert.equal(resIndia.status, 200);
  assert.ok(lastFilter.country instanceof RegExp);
  assert.ok(lastFilter.country.test("India"));
  assert.ok(lastFilter.country.test("india"));
  assert.ok(!lastFilter.country.test("Pakistan"));

  // 3. With country=Pakistan - applies case-insensitive country filter
  const resPak = await request("/rooms?country=Pakistan", viewer, {}, "user", "GET");
  assert.equal(resPak.status, 200);
  assert.ok(lastFilter.country.test("Pakistan"));

  // 4. With country=All - returns all rooms without country constraint
  const resAllParam = await request("/rooms?country=All", viewer, {}, "user", "GET");
  assert.equal(resAllParam.status, 200);
  assert.equal(lastFilter.country, undefined);
});
test("viewer heartbeat is atomic and cannot extend the host lease", async () => {
  assert.equal((await request(`/rooms/${roomId}/heartbeat`)).status, 200);
  assert.ok(Array.isArray(lastUpdate));
  assert.ok(lastUpdate[0].$set.viewers.$concatArrays);
  assert.equal(lastUpdate[0].$set.heartbeatAt, undefined);
  assert.ok(lastFilter.heartbeatAt.$gt instanceof Date);
});
test("host heartbeat extends only an active host lease", async () => {
  assert.equal((await request(`/rooms/${roomId}/heartbeat`, host)).status, 200);
  assert.ok(lastUpdate.$set.heartbeatAt instanceof Date);
  room = null;
  assert.equal((await request(`/rooms/${roomId}/heartbeat`, host)).status, 410);
});

test('four-box multi-live persists three guest places and ignores invalid layouts', async () => {
  assert.equal((await request('/rooms', host, { title: 'Four', mode: 'multi', seatCount: 4 })).status, 201);
  assert.equal(createData.seatCount, 4);
  assert.equal(createData.maxGuests, 3);
  assert.equal((await request('/rooms', host, { title: 'Invalid layout', mode: 'multi', seatCount: 100 })).status, 201);
  assert.equal(createData.seatCount, 4);
  assert.equal(createData.maxGuests, 3);
});

test('live gifts deliver matching animation assets to viewers and the REST sender', async () => {
  socketEnabled = true;
  const response = await request(`/rooms/${roomId}/gift`, viewer, { giftId: giftAsset._id, quantity: 2 });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const event = broadcasts.find(item => item.event === 'live:gift_received');
  assert.equal(event.channel, `live:${roomId}`);
  assert.equal(event.payload.roomId, roomId);
  assert.equal(event.payload.gift.animationUrl, giftAsset.animationUrl);
  assert.equal(event.payload.gift.mediaType, 'svga');
  assert.equal(event.payload.quantity, 2);
  assert.equal(event.payload.transactionId, 'transaction-1');
  assert.deepEqual(body.data.giftEvent, JSON.parse(JSON.stringify(event.payload)));
});
