import assert from 'node:assert/strict';
import test from 'node:test';
import { User } from '../models/user.model';
import { Counter } from '../models/counter.model';
import { Permission } from '../models/permission.model';
import { AuditLog } from '../models/auditLog.model';
import {
  anonymizeSoftDeletedUser,
  buildScopedIdentityQuery,
  PANEL_ACCOUNT_ROLES,
} from '../utils/accountScope';
import { finalizeUserApproval } from '../controllers/emsController';
import { createUserFromPublicForm } from '../controllers/formsController';

test('anonymizeSoftDeletedUser frees email/phone and buildScopedIdentityQuery spans all panel roles', () => {
  const user: any = { _id: 'u1', email: 'vishalgpr90@gmail.com', phoneNumber: '+919999999999' };
  anonymizeSoftDeletedUser(user, 12345);
  assert.ok(user.email.startsWith('deleted_u1_12345_'));
  assert.ok(user.phoneNumber.startsWith('deleted_u1_12345_'));

  const q = buildScopedIdentityQuery('bd', ' VISHALGPR90@gmail.com ', ' +919999999999 ');
  assert.deepEqual(q?.role?.$in, [...PANEL_ACCOUNT_ROLES]);
  assert.deepEqual(q?.$or, [{ email: 'vishalgpr90@gmail.com' }, { phoneNumber: '+919999999999' }]);
});

test('finalizeUserApproval reuses/reactivates cross-role or soft-deleted panel user without E11000 duplicate User.create', async () => {
  const orig = {
    findOne: User.findOne,
    findById: User.findById,
    create: User.create,
    counterFindOneAndUpdate: Counter.findOneAndUpdate,
    permFindOne: Permission.findOne,
    permFindOneAndUpdate: Permission.findOneAndUpdate,
    auditCreate: AuditLog.create,
  };

  let createdCalled = false;
  const appUser: any = {
    _id: 'app-id-1',
    userId: 1000000443,
    role: 'user',
    email: 'vishalgpr90@gmail.com',
    async save() {
      return this;
    },
  };
  const deletedPanelUser: any = {
    _id: 'panel-id-1',
    userId: 2000000111,
    role: 'agency',
    email: 'vishalgpr90@gmail.com',
    isDeleted: true,
    status: 'Deleted',
    isBlocked: true,
    isActive: false,
    async save() {
      return this;
    },
  };

  const makeQuery = (result: any) => {
    const p = Promise.resolve(result) as any;
    p.lean = () => Promise.resolve(result);
    p.select = () => p;
    p.sort = () => p;
    return p;
  };

  try {
    (Counter as any).findOneAndUpdate = () => makeQuery({ seq: 888888 });
    (Permission as any).findOne = () => makeQuery(null);
    (Permission as any).findOneAndUpdate = () => makeQuery(null);
    (AuditLog as any).create = async () => ({ _id: 'audit-1' });
    (User as any).findById = () => makeQuery(null);
    (User as any).findOne = (filter: any) => {
      let result: any = null;
      if (filter?.userId === 1000000443) result = appUser;
      else if (
        filter?.email === 'vishalgpr90@gmail.com' &&
        Array.isArray(filter?.role?.$in) &&
        filter.role.$in.includes('bd')
      ) {
        result = deletedPanelUser;
      }
      return makeQuery(result);
    };
    (User as any).create = async () => {
      createdCalled = true;
      throw new Error('E11000 duplicate key error collection: yaro_live.users index: email_panel_unique');
    };

    const requestObj: any = {
      _id: 'req-1',
      role: 'bd',
      type: 'BD',
      timeline: [],
      approvalHistory: [],
      data: {
        name: 'Vishal',
        email: 'vishalgpr90@gmail.com',
        userId: 1000000443,
      },
      async save() {
        return this;
      },
    };

    const credentials = await finalizeUserApproval(requestObj, { _id: 'owner-1', role: 'owner' } as any);
    assert.equal(createdCalled, false);
    assert.equal(credentials.email, 'vishalgpr90@gmail.com');
    assert.equal(deletedPanelUser.role, 'bd');
    assert.equal(deletedPanelUser.isDeleted, false);
    assert.equal(deletedPanelUser.isActive, true);
    assert.equal(deletedPanelUser.status, 'Active');
    assert.equal(deletedPanelUser.yaroId, '1000000443');
  } finally {
    User.findOne = orig.findOne;
    User.findById = orig.findById;
    User.create = orig.create;
    Counter.findOneAndUpdate = orig.counterFindOneAndUpdate;
    Permission.findOne = orig.permFindOne;
    Permission.findOneAndUpdate = orig.permFindOneAndUpdate;
    AuditLog.create = orig.auditCreate;
  }
});

test('createUserFromPublicForm anonymizes soft-deleted email conflict and blocks active panel duplicates', async () => {
  const orig = {
    findOne: User.findOne,
    create: User.create,
    exists: User.exists,
    counter: Counter.findOneAndUpdate,
  };
  const deletedUser: any = {
    _id: 'del-1',
    email: 'vishalgpr90@gmail.com',
    role: 'agency',
    isDeleted: true,
    async save() {
      return this;
    },
  };
  let mode: 'deleted' | 'active' = 'deleted';

  try {
    (Counter as any).findOneAndUpdate = async () => ({ seq: 888999 });
    (User as any).exists = async () => null;
    (User as any).findOne = (filter: any) => {
      let result: any = null;
      if (filter?.email === 'vishalgpr90@gmail.com') {
        result = mode === 'deleted'
          ? deletedUser
          : { _id: 'act-1', email: 'vishalgpr90@gmail.com', role: 'admin', isDeleted: false };
      }
      const p = Promise.resolve(result) as any;
      p.select = () => p;
      p.lean = () => Promise.resolve(result);
      return p;
    };
    (User as any).create = async (payload: any) => ({ ...payload, _id: 'created-1' });

    const created = await createUserFromPublicForm(
      { name: 'Vishal', email: 'vishalgpr90@gmail.com' },
      'bd'
    );
    assert.equal(created.email, 'vishalgpr90@gmail.com');
    assert.ok(deletedUser.email.startsWith('deleted_del-1_'));

    mode = 'active';
    await assert.rejects(
      () => createUserFromPublicForm({ name: 'Vishal', email: 'vishalgpr90@gmail.com' }, 'bd'),
      /already registered/i
    );
  } finally {
    User.findOne = orig.findOne;
    User.create = orig.create;
    User.exists = orig.exists;
    Counter.findOneAndUpdate = orig.counter;
  }
});
