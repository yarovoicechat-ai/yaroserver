import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Gift } from '../models/gift.model';
import Conversation from '../models/conversation.model';
import { getAllGifts, getAllGiftsAdmin } from '../controllers/giftController';

function mockGiftFind(docs: any[]) {
  const calls: {
    filter: any;
    select: any;
    sort: any;
    skip: number | null;
    limit: number | null;
    lean: boolean;
  } = {
    filter: null,
    select: null,
    sort: null,
    skip: null,
    limit: null,
    lean: false,
  };

  const chain: any = {
    select(proj: any) {
      calls.select = proj;
      return chain;
    },
    sort(sortSpec: any) {
      calls.sort = sortSpec;
      return chain;
    },
    skip(n: number) {
      calls.skip = n;
      return chain;
    },
    limit(n: number) {
      calls.limit = n;
      return chain;
    },
    lean() {
      calls.lean = true;
      const start = calls.skip ?? 0;
      const end = calls.limit ? start + calls.limit : docs.length;
      return Promise.resolve(docs.slice(start, end));
    },
  };

  const originalFind = Gift.find;
  (Gift as any).find = (filter: any) => {
    calls.filter = filter;
    return chain;
  };

  return {
    calls,
    restore() {
      (Gift as any).find = originalFind;
    },
  };
}

function mockResponse() {
  return {
    statusCode: 0,
    body: null as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
}

function makeSyntheticGifts(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    _id: `gift_${i}`,
    name: `Gift ${i}`,
    icon: `https://api.yaroapp.in/uploads/gifts/g_${i}.png`,
    cost: (i % 50) * 10 + 10,
    isActive: i % 5 !== 0,
    createdAt: new Date(1700000000000 + i * 1000),
  }));
}

describe('Gift API & Schema Index Performance Regression Tests', () => {
  test('1. Gift schema defines compound { isActive: 1, cost: 1 } and { createdAt: -1 } indexes', () => {
    const specs = Gift.schema.indexes().map(([spec]) => JSON.stringify(spec));
    assert.ok(specs.includes('{"isActive":1,"cost":1}'), 'Missing {isActive:1,cost:1} index');
    assert.ok(specs.includes('{"createdAt":-1}'), 'Missing {createdAt:-1} index');
  });

  test('2. Conversation schema defines exactly one isArchived index (no duplicate)', () => {
    const isArchivedCount = Conversation.schema
      .indexes()
      .map(([spec]) => spec as Record<string, unknown>)
      .filter((spec) => spec.isArchived !== undefined).length;
    assert.equal(isArchivedCount, 1);
  });

  test('3. getAllGifts uses active filter, __v projection, cost sort, and .lean()', async () => {
    const dataset = makeSyntheticGifts(20);
    const mock = mockGiftFind(dataset);
    const res = mockResponse();
    try {
      await getAllGifts({} as any, res as any);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(mock.calls.filter, { isActive: true });
      assert.deepEqual(mock.calls.select, { __v: 0 });
      assert.deepEqual(mock.calls.sort, { cost: 1 });
      assert.equal(mock.calls.lean, true);
      assert.equal(res.body.success, true);
      assert.equal(Array.isArray(res.body.data), true);
    } finally {
      mock.restore();
    }
  });

  test('4. getAllGiftsAdmin preserves unpaginated array shape when page/limit omitted', async () => {
    const dataset = makeSyntheticGifts(100);
    const mock = mockGiftFind(dataset);
    const res = mockResponse();
    try {
      await getAllGiftsAdmin({ query: {} } as any, res as any);
      assert.equal(res.statusCode, 200);
      assert.equal(mock.calls.skip, null);
      assert.equal(mock.calls.limit, null);
      assert.equal(mock.calls.lean, true);
      assert.deepEqual(mock.calls.sort, { createdAt: -1 });
      assert.equal(res.body.data.length, 100);
    } finally {
      mock.restore();
    }
  });

  test('5. getAllGiftsAdmin applies bounded pagination for page=1&limit=20 and page=2&limit=50', async () => {
    const dataset = makeSyntheticGifts(1000);
    const mock1 = mockGiftFind(dataset);
    const res1 = mockResponse();
    try {
      await getAllGiftsAdmin({ query: { page: '1', limit: '20' } } as any, res1 as any);
      assert.equal(mock1.calls.skip, 0);
      assert.equal(mock1.calls.limit, 20);
      assert.equal(res1.body.data.length, 20);
    } finally {
      mock1.restore();
    }

    const mock2 = mockGiftFind(dataset);
    const res2 = mockResponse();
    try {
      await getAllGiftsAdmin({ query: { page: '2', limit: '50' } } as any, res2 as any);
      assert.equal(mock2.calls.skip, 50);
      assert.equal(mock2.calls.limit, 50);
      assert.equal(res2.body.data.length, 50);
    } finally {
      mock2.restore();
    }
  });

  test('6. getAllGiftsAdmin clamps oversized limits to 500 and ignores invalid limits safely', async () => {
    const dataset = makeSyntheticGifts(1000);
    const mockOver = mockGiftFind(dataset);
    const resOver = mockResponse();
    try {
      await getAllGiftsAdmin({ query: { page: '-3', limit: '99999' } } as any, resOver as any);
      assert.equal(mockOver.calls.skip, 0);
      assert.equal(mockOver.calls.limit, 500);
      assert.equal(resOver.body.data.length, 500);
    } finally {
      mockOver.restore();
    }

    for (const badLimit of ['abc', '-5', '0', 'NaN']) {
      const mockBad = mockGiftFind(dataset);
      const resBad = mockResponse();
      try {
        await getAllGiftsAdmin({ query: { limit: badLimit } } as any, resBad as any);
        assert.equal(mockBad.calls.skip, null);
        assert.equal(mockBad.calls.limit, null);
      } finally {
        mockBad.restore();
      }
    }
  });
});
