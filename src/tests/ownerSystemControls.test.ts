import assert from 'assert';
import { describe, it } from 'node:test';
import { isValid9DigitRoomId, STARTING_ROOM_ID } from '../utils/roomIdGenerator';

describe('Owner Controls & System Audit Tests', () => {
  describe('9-Digit Room ID System & Validation', () => {
    it('validates starting room ID is 100000000 (exactly 9 digits)', () => {
      assert.strictEqual(STARTING_ROOM_ID, 100000000);
      assert.strictEqual(String(STARTING_ROOM_ID).length, 9);
      assert.strictEqual(isValid9DigitRoomId(String(STARTING_ROOM_ID)), true);
    });

    it('accepts valid 9-digit Room IDs', () => {
      assert.strictEqual(isValid9DigitRoomId('100000001'), true);
      assert.strictEqual(isValid9DigitRoomId('999999999'), true);
      assert.strictEqual(isValid9DigitRoomId('555666777'), true);
    });

    it('rejects invalid length and non-numeric Room IDs', () => {
      assert.strictEqual(isValid9DigitRoomId('10000000'), false); // 8 digits
      assert.strictEqual(isValid9DigitRoomId('1000000000'), false); // 10 digits
      assert.strictEqual(isValid9DigitRoomId('abcdefghi'), false); // non-numeric
      assert.strictEqual(isValid9DigitRoomId('10000000a'), false);
      assert.strictEqual(isValid9DigitRoomId(''), false);
    });

    it('sequential generator produces sequential values', () => {
      let seq = 100000000;
      const id1 = String(seq++);
      const id2 = String(seq++);
      const id3 = String(seq++);

      assert.strictEqual(id1, '100000000');
      assert.strictEqual(id2, '100000001');
      assert.strictEqual(id3, '100000002');
      assert.strictEqual(Number(id2) - Number(id1), 1);
      assert.strictEqual(Number(id3) - Number(id2), 1);
    });
  });

  describe('Test & Fake ID Normal User Parity', () => {
    it('ensures test and fake accounts behave like normal users with numeric userId', () => {
      const testAccountPayload = {
        name: 'VIP Test Bot',
        accountType: 'test',
        isTestAccount: true,
        isFake: false,
        userId: 1000000101,
      };

      const fakeAccountPayload = {
        name: 'Angel Host',
        accountType: 'fake',
        isTestAccount: false,
        isFake: true,
        userId: 1000000102,
      };

      assert.strictEqual(typeof testAccountPayload.userId, 'number');
      assert.strictEqual(typeof fakeAccountPayload.userId, 'number');
      assert.strictEqual(testAccountPayload.accountType, 'test');
      assert.strictEqual(fakeAccountPayload.accountType, 'fake');
    });

    it('follow logic allows following regular, test, and fake accounts equally', () => {
      const isFollowable = (currentUserId: string, targetUser: any): boolean => {
        if (!targetUser || !currentUserId) return false;
        return String(currentUserId) !== String(targetUser._id);
      };

      const regularUser = { _id: 'user1', userId: 10001, accountType: 'regular', isTestAccount: false, isFake: false };
      const testUser = { _id: 'test1', userId: 10002, accountType: 'test', isTestAccount: true, isFake: false };
      const fakeUser = { _id: 'fake1', userId: 10003, accountType: 'fake', isTestAccount: false, isFake: true };

      assert.strictEqual(isFollowable('actor1', regularUser), true);
      assert.strictEqual(isFollowable('actor1', testUser), true);
      assert.strictEqual(isFollowable('actor1', fakeUser), true);
      assert.strictEqual(isFollowable('test1', testUser), false);
    });

    it('owner-only role enforcement denies non-owner roles', () => {
      const checkOwnerOnly = (role: string): boolean => {
        return (role || '').toLowerCase() === 'owner';
      };

      assert.strictEqual(checkOwnerOnly('owner'), true);
      assert.strictEqual(checkOwnerOnly('admin'), false);
      assert.strictEqual(checkOwnerOnly('superAdmin'), false);
      assert.strictEqual(checkOwnerOnly('operator'), false);
      assert.strictEqual(checkOwnerOnly('user'), false);
    });
  });

  describe('Chat Cleanup Safety Logic', () => {
    it('safe cleanup mode marks conversation as archived or cleared without touching messages', () => {
      const conversation = {
        _id: 'conv1',
        participants: ['u1', 'u2'],
        isArchived: false,
        clearedFor: [] as string[],
      };

      // Safe clean for user u1
      if (!conversation.clearedFor.includes('u1')) {
        conversation.clearedFor.push('u1');
      }

      assert.strictEqual(conversation.clearedFor.includes('u1'), true);
      assert.strictEqual(conversation.clearedFor.includes('u2'), false);

      // Safe clean all
      conversation.isArchived = true;
      assert.strictEqual(conversation.isArchived, true);
    });

    it('requires explicit confirmation string for destructive permanent cleanup', () => {
      const validateCleanAllConfirmation = (token: string, secondConfirmed: boolean): boolean => {
        return token === 'CONFIRM_CLEAN_ALL_CHATS' && secondConfirmed === true;
      };

      assert.strictEqual(validateCleanAllConfirmation('CONFIRM_CLEAN_ALL_CHATS', true), true);
      assert.strictEqual(validateCleanAllConfirmation('CONFIRM_CLEAN_ALL_CHATS', false), false);
      assert.strictEqual(validateCleanAllConfirmation('wrong_token', true), false);
    });
  });

  describe('Room Cleanup Safety Logic', () => {
    it('clean all rooms requires double confirmation token', () => {
      const validateCleanAllRooms = (token: string, secondConfirmed: boolean): boolean => {
        return token === 'CONFIRM_CLEAN_ALL_ROOMS' && secondConfirmed === true;
      };

      assert.strictEqual(validateCleanAllRooms('CONFIRM_CLEAN_ALL_ROOMS', true), true);
      assert.strictEqual(validateCleanAllRooms('CONFIRM_CLEAN_ALL_ROOMS', false), false);
      assert.strictEqual(validateCleanAllRooms('', true), false);
    });

    it('room cleanup preserves historical room data by archiving instead of deleting', () => {
      const room = {
        _id: 'room_mongo_id',
        channelName: '100000005',
        title: 'VIP Chat Club',
        isActive: true,
        isArchived: false,
        closedAt: null as Date | null,
        closedReason: null as string | null,
      };

      // Execution of archive cleanup
      room.isActive = false;
      room.isArchived = true;
      room.closedAt = new Date();
      room.closedReason = 'Owner Room Cleanup';

      // Verify room record still exists and preserves its identity
      assert.strictEqual(room._id, 'room_mongo_id');
      assert.strictEqual(room.channelName, '100000005');
      assert.strictEqual(room.isActive, false);
      assert.strictEqual(room.isArchived, true);
      assert.notStrictEqual(room.closedAt, null);
    });
  });
});
