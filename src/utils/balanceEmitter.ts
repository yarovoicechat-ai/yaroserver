import { getIO, getUserRoom } from '../sockets';

/**
 * Emits a real-time Socket.IO balanceUpdated event to both Mongo _id and numeric userId rooms
 * whenever an admin or system operation modifies a user's Coins/Diamonds or Beans wallet.
 */
export const emitUserBalanceUpdated = (user: {
  _id?: any;
  userId?: any;
  diamonds?: number;
  coins?: number;
  beans?: number;
}) => {
  try {
    const io = getIO();
    if (!io || !user) return;
    const coinsBal = Number(user.diamonds ?? 0);
    const beansBal = Number(user.beans ?? user.coins ?? 0);
    const payload = {
      diamonds: coinsBal,
      coins: coinsBal,
      beans: beansBal,
      updatedAt: Date.now(),
    };
    if (user._id) {
      io.to(getUserRoom(String(user._id))).emit('balanceUpdated', payload);
    }
    if (user.userId) {
      io.to(getUserRoom(String(user.userId))).emit('balanceUpdated', payload);
    }
  } catch {
    // Non-blocking fallback
  }
};
