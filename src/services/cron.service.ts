
import cron from 'node-cron';
import { User } from '../models/user.model';
import { ChatQueueService } from './chatQueue.service';

/**
 * Chat Persistent Worker (Runs every 1s)
 */
export const startChatWorker = () => {
    setInterval(async () => {
        await ChatQueueService.flushQueue();
    }, 1000); // 1 second interval
};

export const startStaleHostCleanupJob = () => {
    cron.schedule('*/2 * * * *', async () => {
        try {
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
            const staleFilter = {
                role: 'host',
                isActive: true,
                $and: [
                    { $or: [{ lastActiveAt: { $lt: twoHoursAgo } }, { lastActiveAt: { $exists: false } }] },
                    { $or: [{ lastOnline: { $lt: twoHoursAgo } }, { lastOnline: { $exists: false } }] },
                    { updatedAt: { $lt: twoHoursAgo } }
                ]
            };

            const result = await User.updateMany(staleFilter, { $set: { isActive: false, isOnline: false } });
            if (result.modifiedCount > 0) {
                console.log(`🧹 [HOST_CLEANUP] Deactivated ${result.modifiedCount} hosts due to 2 hours of app inactivity.`);
            }

            const { sweepExpiredRoomLocks } = await import('../controllers/voiceClubController');
            const unlockedRooms = await sweepExpiredRoomLocks();
            if (unlockedRooms > 0) {
                console.log(`🔓 [ROOM_LOCK_SWEEP] Auto-unlocked ${unlockedRooms} room(s) whose Room Lock pass expired.`);
            }

            const { sweepExpiredRoleCosmetics } = await import('../utils/roleApprovalRewards');
            const expiredCosmetics = await sweepExpiredRoleCosmetics();
            if (expiredCosmetics > 0) {
                console.log(`🧹 [ROLE_COSMETIC_SWEEP] Cleared ${expiredCosmetics} expired role Frame/Tag grant(s).`);
            }
        } catch (error) {
            console.error('Stale Host Cleanup Error:', error);
        }
    });
};

/**
 * Greedy King 24-Hour IST Financial Accounting Rollover & Monitoring Job
 * Runs at 00:00 IST (18:30 UTC) and periodic 15-min monitor checks without altering game outcomes.
 */
export const startGreedyKingFinancialJobs = () => {
    // 1. Exact midnight IST daily report rollover (12:00 AM Asia/Kolkata = 18:30 UTC)
    cron.schedule(
        '0 0 * * *',
        async () => {
            try {
                const { DailyFinancialMonitorService } = await import(
                    '../modules/games/greedyKingFinancial/dailyFinancialMonitor.service'
                );
                await DailyFinancialMonitorService.rolloverIstDay();
                await DailyFinancialMonitorService.evaluateDailyMonitor();
            } catch (error) {
                console.error('[GreedyKingFinancial] Midnight IST rollover error:', error);
            }
        },
        { timezone: 'Asia/Kolkata' } as any
    );

    // 2. Periodic 24h monitor snapshot & rollover safeguard every 15 minutes
    cron.schedule('*/15 * * * *', async () => {
        try {
            const { DailyFinancialMonitorService } = await import(
                '../modules/games/greedyKingFinancial/dailyFinancialMonitor.service'
            );
            await DailyFinancialMonitorService.rolloverIstDay();
            await DailyFinancialMonitorService.evaluateDailyMonitor();
        } catch (error) {
            console.error('[GreedyKingFinancial] Monitor schedule error:', error);
        }
    });
};
