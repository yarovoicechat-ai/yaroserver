const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function loadTs(relPath, mocks = {}) {
  const module = { exports: {} };
  const absPath = path.resolve(__dirname, '..', relPath);
  const code = ts.transpileModule(fs.readFileSync(absPath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;

  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: (id) => mocks[id] || {},
    console,
    process: { env: {} },
    Buffer,
    Date,
    RegExp,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    Error,
  });
  return module.exports;
}

const scope = loadTs('utils/accountScope.ts');
const send = {
  __esModule: true,
  default: (res, status, success, message, data) => Object.assign(res, { status, success, message, data }),
};

function createDocMatcher(doc, q) {
  return Object.entries(q).every(([key, value]) => {
    if (key === '$or') return value.some((c) => createDocMatcher(doc, c));
    if (key === '$and') return value.every((c) => createDocMatcher(doc, c));
    if (value && typeof value === 'object' && !(value instanceof RegExp)) {
      if ('$in' in value) return value.$in.includes(doc[key]);
      if ('$ne' in value) return doc[key] !== value.$ne;
      if ('$exists' in value) return (doc[key] !== undefined) === value.$exists;
      if ('$regex' in value) {
        const re = value.$regex instanceof RegExp ? value.$regex : new RegExp(value.$regex, value.$options || '');
        return re.test(String(doc[key] || ''));
      }
    }
    if (value instanceof RegExp) return value.test(String(doc[key] || ''));
    return doc[key] === value;
  });
}

test('Google login reuses existing Gmail account across dot/case variants instead of creating a new ID', async () => {
  const existingUser = {
    _id: 'usr-old-1',
    userId: 1000000555,
    email: 'First.Last@gmail.com',
    role: 'user',
    gender: 'male',
    isDeleted: false,
    device: { createdDeviceId: 'dev1', currentDeviceId: 'dev1', loggedInDeviceIds: ['dev1'] },
    async save() {
      return this;
    },
  };
  const docs = [existingUser];

  class User {
    constructor(data) {
      Object.assign(this, { role: 'user', isDeleted: false }, data);
    }
    async save() {
      docs.push(this);
      return this;
    }
    static findOne(q) {
      const result = docs.find((d) => createDocMatcher(d, q)) || null;
      return {
        sort() { return this; },
        select() { return this; },
        lean() { return Promise.resolve(result); },
        then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
      };
    }
  }

  const auth = loadTs('controllers/authController.ts', {
    '../models/user.model': { User },
    '../utils/accountScope': scope,
    '../utils/reponse': send,
    '../utils/generator': { generateUniqueId: async () => 1000000999, generateToken: (id, kind) => `${kind}-${id}` },
    '../utils/googleIdToken': {
      verifyGoogleIdToken: async () => ({
        getPayload: () => ({
          email: 'firstlast@gmail.com',
          name: 'First Last',
          sub: 'google-sub-555',
          email_verified: true,
        }),
      }),
      GoogleIdTokenVerificationError: class extends Error {},
    },
    '../services/ban.service': {
      checkDeviceBanStatus: async () => ({ isBanned: false }),
      checkUserBanStatus: async () => ({ isBanned: false }),
      formatBanPayload: () => ({}),
      syncDeviceRecord: async () => {},
    },
    '../services/namePolicy.service': {
      getNamePolicy: async () => ({}),
      getDefaultNameForPolicy: (n) => n,
      validateNameAgainstPolicy: () => null,
    },
    '../services/deviceLimitService': { checkAndLockDeviceRegistration: async () => ({ allowed: true }) },
    '../utils/logger': { Logger: async () => {} },
    '../constants/user': { UserRole: { USER: 'user' }, Gender: {}, AuthType: {} },
  });

  const res = {};
  await auth.userGoogleAuth(
    {
      body: {
        googleIdToken: 'tok',
        userFrom: 'app',
        deviceId: 'dev2',
        gender: 'male',
        age: 25,
        country: { name: 'India' },
      },
    },
    res
  );

  assert.equal(res.status, 200);
  assert.equal(res.data.userId, 1000000555);
  assert.equal(res.data.accessToken, 'access-1000000555');
  assert.equal(docs.length, 1);
});

test('deleteRequest never permanently deletes an existing App user whose Yaro ID was submitted', async () => {
  const permanentlyDeleted = [];
  const reqId = '64f100000000000000000001';
  const appUser = {
    _id: 'app-user-1',
    userId: 1000000777,
    role: 'user',
    emsRequestId: reqId,
    device: { createdDeviceId: 'DEVICE_123' },
  };
  const panelUserCreatedForRequest = {
    _id: 'panel-user-1',
    userId: 1000000778,
    role: 'agency',
    emsRequestId: reqId,
    device: { createdDeviceId: 'EMS_PORTAL' },
  };

  const requestObj = {
    _id: reqId,
    userId: 1000000777,
    generatedUserId: 1000000778,
    role: 'agency',
    requestType: 'Agency Request',
    data: { email: 'test@example.com', applicationId: 'APP-1' },
  };

  const ems = loadTs('controllers/emsController.ts', {
    '../utils/accountScope': scope,
    '../utils/reponse': send,
    '../models/request.model': {
      Request: {
        findById: () => ({ lean: async () => requestObj }),
        find: () => ({ select: () => ({ lean: async () => [{ _id: reqId }] }) }),
        deleteMany: async () => ({ deletedCount: 1 }),
      },
      RequestStatus: {},
    },
    '../models/recruitmentApplication.model': {
      RecruitmentApplication: {
        find: () => ({ select: () => ({ lean: async () => [] }) }),
        deleteMany: async () => ({ deletedCount: 0 }),
      },
    },
    '../models/user.model': {
      User: {
        find: async () => [appUser, panelUserCreatedForRequest],
      },
    },
    '../models/auditLog.model': { AuditLog: { deleteMany: async () => ({ deletedCount: 0 }) } },
    '../services/permanentUserDeletion.service': {
      permanentlyDeleteUserRecord: async (u) => {
        permanentlyDeleted.push(u.userId);
        return { deletedUserId: u.userId };
      },
    },
    '../utils/hiringScope': {},
    '../utils/roleHiringRules': { canActorHireRole: () => true },
    '../utils/applicantPassword': {},
    '../team/approval': {},
    '../models/permission.model': {},
    '../models/workflow.model': {},
    '../models/counter.model': {},
    '../models/pageRegistry.model': {},
    '../models/role.model': {},
    '../utils/passwordHelper': {},
    '../utils/generator': {},
    '../configs/rbacMatrix': { ROLE_PERMISSION_MATRIX: {}, normalizeRbacRole: (r) => r },
    '../configs/permissionRegistry': {},
    '../utils/hierarchyScope': {},
    mongoose: { Types: { ObjectId: { isValid: (v) => String(v) === reqId } } },
    '../models/temp.host.model': {},
    '../utils/voiceMedia': {},
    '../utils/requestResponseSanitizer': {},
    '../utils/roleHierarchyRank': {},
    '../configs/redisConfig': {},
    '../utils/distributedLock': {},
  });

  const res = {};
  await ems.deleteRequest({ params: { id: reqId }, user: { role: 'owner', id: 'owner-1' } }, res);

  assert.equal(res.status, 200);
  assert.deepEqual(permanentlyDeleted, [1000000778]);
  assert.ok(!permanentlyDeleted.includes(1000000777));
});

test('getUserById resolves newly created user by numeric ID or custom ID for admin role', async () => {
  const createdUser = {
    _id: '64f100000000000000000099',
    userId: 1000000888,
    customDisplayId: 'VIP888',
    name: 'Brand New User',
    role: 'user',
  };

  const userCtrl = loadTs('controllers/userController.ts', {
    '../models/user.model': {
      User: {
        findOne: async (q) => (createDocMatcher(createdUser, q) ? createdUser : null),
      },
    },
    '../models/identityEntitlement.model': { IdentityEntitlement: { findOne: () => ({ select: () => ({ lean: async () => null }) }) } },
    '../utils/accountScope': scope,
    '../utils/reponse': send,
    '../utils/logger': { Logger: async () => {} },
    mongoose: { Types: { ObjectId: Object.assign(function (v) { return v; }, { isValid: (v) => /^[0-9a-fA-F]{24}$/.test(String(v)) }) } },
    '../utils/hierarchyScope': {},
    '../utils/passwordHelper': {},
    '../constants/user': { Gender: {}, TransactionType: {}, RechargeType: {} },
  });

  const resByAdmin = {};
  await userCtrl.getUserById(
    { user: { role: 'admin', userId: 1000000001 }, params: { userId: 'VIP888' }, query: {} },
    resByAdmin
  );
  assert.equal(resByAdmin.status, 200);
  assert.equal(resByAdmin.data.user.userId, 1000000888);

  const resByNum = {};
  await userCtrl.getUserById(
    { user: { role: 'superAdmin', userId: 1000000001 }, params: { userId: '1000000888' }, query: {} },
    resByNum
  );
  assert.equal(resByNum.status, 200);
  assert.equal(resByNum.data.user.customDisplayId, 'VIP888');
});

test('userRegister and new Google signup require a non-empty name', async () => {
  const docs = [];
  class User {
    constructor(data) { Object.assign(this, data); }
    async save() { docs.push(this); return this; }
    static findOne() {
      return {
        sort() { return this; },
        select() { return this; },
        lean() { return Promise.resolve(null); },
        then(resolve, reject) { return Promise.resolve(null).then(resolve, reject); },
      };
    }
  }
  const auth = loadTs('controllers/authController.ts', {
    '../models/user.model': { User },
    '../utils/accountScope': scope,
    '../utils/reponse': send,
    '../utils/generator': { generateUniqueId: async () => 1000000998, generateToken: (id, kind) => `${kind}-${id}` },
    '../utils/googleIdToken': {
      verifyGoogleIdToken: async () => ({
        getPayload: () => ({ email: 'noname@gmail.com', name: '', sub: 'sub-no-name', email_verified: true }),
      }),
      GoogleIdTokenVerificationError: class extends Error {},
    },
    '../utils/firebasePhoneVerification': { verifyFirebasePhoneToken: async () => ({ success: true }) },
    '../utils/passwordHelper': { generateSecureHash: async () => 'hash' },
    '../services/ban.service': { checkDeviceBanStatus: async () => ({ isBanned: false }), checkUserBanStatus: async () => ({ isBanned: false }) },
    '../services/namePolicy.service': { getNamePolicy: async () => ({}), getDefaultNameForPolicy: (n) => n, validateNameAgainstPolicy: () => null },
    '../services/deviceLimitService': { checkAndLockDeviceRegistration: async () => ({ allowed: true }) },
    '../utils/logger': { Logger: async () => {} },
    '../constants/user': { UserRole: { USER: 'user' }, Gender: {}, AuthType: {} },
  });

  const regRes = {};
  await auth.userRegister(
    { body: { phoneNumber: '+919876500001', password: 'Password@1', gender: 'male', age: 25, firebaseIdToken: 'fb-ok', name: '   ' } },
    regRes
  );
  assert.equal(regRes.status, 400);
  assert.match(regRes.message, /Name is required/i);

  const googleRes = {};
  await auth.userGoogleAuth(
    { body: { googleIdToken: 'tok', userFrom: 'app', deviceId: 'dev', gender: 'female', age: 25, country: { name: 'India' }, name: '' } },
    googleRes
  );
  assert.equal(googleRes.status, 400);
  assert.match(googleRes.message, /Name is required/i);
  assert.equal(docs.length, 0);
});

test('isRoomIdAvailable allows 1-digit, 2-digit, and multi-digit custom room IDs up to 15 digits', async () => {
  const roomGen = loadTs('utils/roomIdGenerator.ts', {
    '../models/room.model': {
      Room: {
        findOne: () => ({ select: () => ({ lean: async () => null }) }),
      },
    },
    '../models/counter.model': { Counter: {} },
  });

  assert.equal(roomGen.isValidCustomRoomId('7'), true);
  assert.equal(roomGen.isValidCustomRoomId('12'), true);
  assert.equal(roomGen.isValidCustomRoomId('123456789'), true);
  assert.equal(roomGen.isValidCustomRoomId('abc'), false);
  assert.equal(roomGen.isValidCustomRoomId(''), false);

  for (const id of ['1', '42', '777', '123456789']) {
    const res = await roomGen.isRoomIdAvailable(id);
    assert.equal(res.available, true);
  }
});
