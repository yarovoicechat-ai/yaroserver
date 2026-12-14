import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import {
    EventVolunteerTask,
    EventVolunteerClaim,
    IVolunteerRewardItem,
    VolunteerRewardType,
} from '../models/eventVolunteerTask.model';
import { RoomEvent } from '../models/roomEvent.model';
import { User } from '../models/user.model';
import { StoreItem } from '../models/storeItem.model';
import SystemConfig from '../models/systemConfig.model';
import { createNotification } from './notificationController';
import {
    buildAutoEquipUpdateForAsset,
    applyAutoEquipRoomThemeForUsers,
    serializeGrantedAssetForNotification,
} from '../utils/assetEquipHelper';
import sendResponse from '../utils/reponse';

const EVENT_CREATE_COIN_FEE = 50;

const REWARD_TYPE_TO_STORE_CATEGORY: Record<VolunteerRewardType, string> = {
    frame: 'Frames',
    tag: 'Tag',
    entry: 'Entry',
    badge: 'Badge',
    chat_bubble: 'Chat Bubble',
    unique_id: 'Unique ID',
    coins: 'Coins',
};

const canManageVolunteerTasks = (req: Request) =>
    ['owner', 'operator', 'superAdmin', 'admin'].includes(String((req as any).user?.role || ''));

/**
 * Natural week key resetting every Monday at 4:00 AM IST (+05:30).
 */
export const getCurrentBasicWeekWindow = (now = new Date()): { periodKey: string; weekStart: Date } => {
    // Shift to IST (+5h30m) and subtract 4h so Monday 04:00 IST becomes Monday 00:00
    const offsetMs = (5 * 60 + 30 - 4 * 60) * 60 * 1000;
    const shifted = new Date(now.getTime() + offsetMs);
    const day = shifted.getUTCDay(); // 0=Sun..6=Sat
    const daysSinceMonday = (day + 6) % 7;
    const mondayUtc = new Date(
        Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() - daysSinceMonday, 0, 0, 0, 0)
    );
    const weekStart = new Date(mondayUtc.getTime() - offsetMs);
    const periodKey = `week:${mondayUtc.getUTCFullYear()}-${String(mondayUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(mondayUtc.getUTCDate()).padStart(2, '0')}`;
    return { periodKey, weekStart };
};

const DEFAULT_VOLUNTEER_TASKS: Array<any> = [
    // Basic Tasks Lv1 - Lv7 (matching Screenshot 1)
    {
        tab: 'basic',
        level: 1,
        title: 'Basic Task Lv1',
        description: '5 events kare 300000 coins sending ke',
        requiredEvents: 5,
        minCoinsPerEvent: 300000,
        minUniqueSenders: 0,
        sortOrder: 1,
        rewards: [
            { rewardType: 'frame', name: 'Golden Volunteer Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'tag', name: 'Event Host Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'badge', name: 'Volunteer Badge Lv1', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 250 },
        ],
    },
    {
        tab: 'basic',
        level: 2,
        title: 'Basic Task Lv2',
        description: '3 events kare 500000 coins sending ke',
        requiredEvents: 3,
        minCoinsPerEvent: 500000,
        minUniqueSenders: 0,
        sortOrder: 2,
        rewards: [
            { rewardType: 'frame', name: 'Royal Volunteer Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'tag', name: 'Star Event Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'badge', name: 'Volunteer Badge Lv2', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 250 },
        ],
    },
    {
        tab: 'basic',
        level: 3,
        title: 'Basic Task Lv3',
        description: '3 events kare 1500000 coins sending ke',
        requiredEvents: 3,
        minCoinsPerEvent: 1500000,
        minUniqueSenders: 0,
        sortOrder: 3,
        rewards: [
            { rewardType: 'tag', name: 'Emerald Event Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'frame', name: 'Emerald Crown Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'entry', name: 'VIP Sport Entry', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 800 },
        ],
    },
    {
        tab: 'basic',
        level: 4,
        title: 'Basic Task Lv4',
        description: '3 events kare 3000000 coins sending ke',
        requiredEvents: 3,
        minCoinsPerEvent: 3000000,
        minUniqueSenders: 0,
        sortOrder: 4,
        rewards: [
            { rewardType: 'frame', name: 'Crystal Angel Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'tag', name: 'Royal Spark Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'entry', name: 'Crimson Phoenix Entry', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 2000 },
        ],
    },
    {
        tab: 'basic',
        level: 5,
        title: 'Basic Task Lv5',
        description: '3 events kare 6000000 coins sending ke',
        requiredEvents: 3,
        minCoinsPerEvent: 6000000,
        minUniqueSenders: 0,
        sortOrder: 5,
        rewards: [
            { rewardType: 'tag', name: 'Sapphire Legend Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'frame', name: 'Sapphire Wings Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'entry', name: 'Shadow King Entry', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 3000 },
        ],
    },
    {
        tab: 'basic',
        level: 6,
        title: 'Basic Task Lv6',
        description: '3 events kare 10000000 coins sending ke',
        requiredEvents: 3,
        minCoinsPerEvent: 10000000,
        minUniqueSenders: 0,
        sortOrder: 6,
        rewards: [
            { rewardType: 'tag', name: 'Emperor Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'frame', name: 'Golden Flame Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'entry', name: 'Dragon Ride Entry', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 4000 },
        ],
    },
    {
        tab: 'basic',
        level: 7,
        title: 'Basic Task Lv7',
        description: '3 events kare 15000000 coins sending ke',
        requiredEvents: 3,
        minCoinsPerEvent: 15000000,
        minUniqueSenders: 0,
        sortOrder: 7,
        rewards: [
            { rewardType: 'frame', name: 'Supreme Ruby Frame', durationDays: 7, quantity: 1 },
            { rewardType: 'tag', name: 'Supreme Host Tag', durationDays: 7, quantity: 1 },
            { rewardType: 'entry', name: 'Celestial Palace Entry', durationDays: 3, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: 5000 },
        ],
    },

    // Advance Tasks Lv1 - Lv11 (matching Screenshot 2)
    ...[
        { level: 1, minCoins: 300000, minSenders: 5, coins: 4000, desc: '1 event mein 300000 coins sending se jyada kare and over 5 users send coins' },
        { level: 2, minCoins: 600001, minSenders: 0, coins: 10000, desc: '1 event mein 600001 coins sending se jyada kare' },
        { level: 3, minCoins: 1500001, minSenders: 0, coins: 24000, desc: '1 event mein 1500001 coins sending se jyada kare' },
        { level: 4, minCoins: 3000001, minSenders: 0, coins: 48000, desc: '1 event mein 3000001 coins sending se jyada kare' },
        { level: 5, minCoins: 6000001, minSenders: 0, coins: 100000, desc: '1 event mein 6000001 coins sending se jyada kare' },
        { level: 6, minCoins: 10000001, minSenders: 0, coins: 200000, desc: '1 event mein 10000001 coins sending se jyada kare' },
        { level: 7, minCoins: 15000001, minSenders: 0, coins: 400000, desc: '1 event mein 15000001 coins sending se jyada kare' },
        { level: 8, minCoins: 25000001, minSenders: 0, coins: 1000000, desc: '1 event mein 25000001 coins sending se jyada kare' },
        { level: 9, minCoins: 40000001, minSenders: 0, coins: 2000000, desc: '1 event mein 40000001 coins sending se jyada kare' },
        { level: 10, minCoins: 60000001, minSenders: 0, coins: 3000000, desc: '1 event mein 60000001 coins sending se jyada kare' },
        { level: 11, minCoins: 80000001, minSenders: 0, coins: 5000000, desc: '1 event mein 80000001 coins sending se jyada kare' },
    ].map((item) => ({
        tab: 'advance',
        level: item.level,
        title: `Advance Task Lv${item.level}`,
        description: item.desc,
        requiredEvents: 1,
        minCoinsPerEvent: item.minCoins,
        minUniqueSenders: item.minSenders,
        sortOrder: item.level,
        rewards: [
            { rewardType: 'chat_bubble', name: `Royal Event Bubble Lv${item.level}`, durationDays: 7, quantity: 1 },
            { rewardType: 'entry', name: `Grand Volunteer Entry Lv${item.level}`, durationDays: 7, quantity: 1 },
            { rewardType: 'frame', name: `Prestige Frame Lv${item.level}`, durationDays: 7, quantity: 1 },
            { rewardType: 'coins', name: 'Bonus Coins', durationDays: 0, quantity: item.coins },
        ],
    })),
];

export const ensureDefaultVolunteerTasks = async () => {
    const count = await EventVolunteerTask.countDocuments();
    if (count === 0) {
        await EventVolunteerTask.insertMany(DEFAULT_VOLUNTEER_TASKS);
    }
};

/**
 * GET /api/room-events/volunteer
 * Returns Basic & Advance tasks with REAL progress strictly for events created by req.user._id!
 */
export const getEventVolunteerStatus = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) return sendResponse(res, 401, false, 'Unauthorized');

        await ensureDefaultVolunteerTasks();

        const { periodKey, weekStart } = getCurrentBasicWeekWindow();

        const [tasks, userEvents, userClaims, sysCfg]: any = await Promise.all([
            EventVolunteerTask.find({ isActive: true }).sort({ tab: 1, sortOrder: 1, level: 1 }).lean(),
            RoomEvent.find({
                createdBy: user._id,
                status: { $in: ['in_review', 'upcoming', 'live', 'ended'] },
            })
                .select('_id title tag roomId channelName totalCoinsSent uniqueSenders status startAt endAt createdAt imageUrl')
                .sort({ createdAt: -1 })
                .limit(200)
                .allowDiskUse(true)
                .lean(),
            EventVolunteerClaim.find({ userId: user._id }).lean(),
            SystemConfig.findOne({ key: 'global_config' })
                .select('eventVolunteerThumbImage eventVolunteerHeroBgImage eventVolunteerBasicTaskBgImage')
                .lean(),
        ]);

        const basicClaimedTaskIds = new Set(
            userClaims
                .filter((c: any) => c.tab === 'basic' && c.periodKey === periodKey)
                .map((c: any) => String(c.taskId))
        );

        // Map taskId -> Set of RoomEvent IDs already consumed by Advance claims
        const advanceConsumedByTask = new Map<string, Set<string>>();
        for (const claim of userClaims) {
            if (claim.tab !== 'advance') continue;
            const tId = String(claim.taskId);
            if (!advanceConsumedByTask.has(tId)) advanceConsumedByTask.set(tId, new Set());
            for (const evId of claim.usedEventIds || []) {
                advanceConsumedByTask.get(tId)!.add(String(evId));
            }
        }

        const weekEvents = userEvents.filter((ev: any) => new Date(ev.createdAt) >= weekStart);

        const enrichTask = (task: any) => {
            const taskId = String(task._id);
            const minCoins = Number(task.minCoinsPerEvent || 0);
            const minSenders = Number(task.minUniqueSenders || 0);
            const required = Math.max(1, Number(task.requiredEvents || 1));

            if (task.tab === 'basic') {
                const qualifying = weekEvents.filter(
                    (ev: any) =>
                        Number(ev.totalCoinsSent || 0) >= minCoins &&
                        (Array.isArray(ev.uniqueSenders) ? ev.uniqueSenders.length : 0) >= minSenders
                );
                const isClaimed = basicClaimedTaskIds.has(taskId);
                const progress = Math.min(required, qualifying.length);
                return {
                    ...task,
                    progress,
                    requiredEvents: required,
                    isClaimed,
                    canClaim: !isClaimed && qualifying.length >= required,
                    qualifyingEventIds: qualifying.slice(0, required).map((e: any) => String(e._id)),
                };
            }

            // Advance task: refreshes immediately after claiming (counts unclaimed qualifying events created by user)
            const consumed = advanceConsumedByTask.get(taskId) || new Set<string>();
            const availableQualifying = userEvents.filter(
                (ev: any) =>
                    !consumed.has(String(ev._id)) &&
                    Number(ev.totalCoinsSent || 0) >= minCoins &&
                    (Array.isArray(ev.uniqueSenders) ? ev.uniqueSenders.length : 0) >= minSenders
            );
            const claimCount = userClaims.filter((c: any) => String(c.taskId) === taskId).length;
            const progress = Math.min(required, availableQualifying.length);
            return {
                ...task,
                progress,
                requiredEvents: required,
                isClaimed: false,
                claimCount,
                canClaim: availableQualifying.length >= required,
                qualifyingEventIds: availableQualifying.slice(0, required).map((e: any) => String(e._id)),
            };
        };

        const basicTasks = tasks.filter((t: any) => t.tab === 'basic').map(enrichTask);
        const advanceTasks = tasks.filter((t: any) => t.tab === 'advance').map(enrichTask);

        const totalSendingAcrossMyEvents = userEvents.reduce(
            (sum: number, ev: any) => sum + Number(ev.totalCoinsSent || 0),
            0
        );

        return sendResponse(res, 200, true, 'Event Volunteer status retrieved', {
            periodKey,
            weekStart,
            eventCreateFee: EVENT_CREATE_COIN_FEE,
            visuals: {
                thumbImageUrl: sysCfg?.eventVolunteerThumbImage || '',
                heroBgImageUrl: sysCfg?.eventVolunteerHeroBgImage || '',
                basicTaskBgImageUrl: sysCfg?.eventVolunteerBasicTaskBgImage || '',
            },
            basicTasks,
            advanceTasks,
            myEventsSummary: {
                totalEventsCreated: userEvents.length,
                weekEventsCreated: weekEvents.length,
                totalCoinsSent: totalSendingAcrossMyEvents,
                recentEvents: userEvents.slice(0, 10).map((ev: any) => ({
                    _id: ev._id,
                    title: ev.title,
                    totalCoinsSent: Number(ev.totalCoinsSent || 0),
                    uniqueSendersCount: Array.isArray(ev.uniqueSenders) ? ev.uniqueSenders.length : 0,
                    status: ev.status,
                    createdAt: ev.createdAt,
                })),
            },
        });
    } catch (error: any) {
        console.error('Error getting Event Volunteer status:', error);
        return sendResponse(res, 500, false, error.message || 'Failed to load Event Volunteer status');
    }
};

/**
 * POST /api/room-events/volunteer/:taskId/claim
 * STRICTLY delivers rewards ONLY to the Event Creator who completed the task!
 */
export const claimEventVolunteerTask = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) return sendResponse(res, 401, false, 'Unauthorized');

        const { taskId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(taskId)) {
            return sendResponse(res, 400, false, 'Invalid task ID');
        }

        const task = await EventVolunteerTask.findById(taskId).lean();
        if (!task || !task.isActive) {
            return sendResponse(res, 404, false, 'Event Volunteer task not found');
        }

        const { periodKey: weekPeriodKey, weekStart } = getCurrentBasicWeekWindow();
        const minCoins = Number(task.minCoinsPerEvent || 0);
        const minSenders = Number(task.minUniqueSenders || 0);
        const required = Math.max(1, Number(task.requiredEvents || 1));

        let claimPeriodKey = weekPeriodKey;
        let usedEventIds: mongoose.Types.ObjectId[] = [];

        if (task.tab === 'basic') {
            const existing = await EventVolunteerClaim.findOne({
                userId: user._id,
                taskId: task._id,
                periodKey: weekPeriodKey,
            }).lean();
            if (existing) {
                return sendResponse(res, 409, false, 'You have already claimed this Basic Task this week.');
            }

            // ONLY events strictly createdBy THIS user qualify!
            const qualifying = await RoomEvent.find({
                createdBy: user._id,
                createdAt: { $gte: weekStart },
                totalCoinsSent: { $gte: minCoins },
                status: { $in: ['in_review', 'upcoming', 'live', 'ended'] },
            })
                .select('_id totalCoinsSent uniqueSenders')
                .sort({ createdAt: 1 })
                .allowDiskUse(true)
                .lean();

            const valid = qualifying.filter(
                (ev: any) => (Array.isArray(ev.uniqueSenders) ? ev.uniqueSenders.length : 0) >= minSenders
            );

            if (valid.length < required) {
                return sendResponse(
                    res,
                    400,
                    false,
                    `Task not completed yet (${valid.length}/${required} qualifying events created by you). Only the event creator receives rewards.`
                );
            }
            usedEventIds = valid.slice(0, required).map((ev: any) => new mongoose.Types.ObjectId(ev._id));
        } else {
            // Advance task: find qualifying events createdBy THIS user not yet claimed for this task
            const priorClaims = await EventVolunteerClaim.find({
                userId: user._id,
                taskId: task._id,
                tab: 'advance',
            })
                .select('usedEventIds')
                .lean();
            const consumedIds = new Set<string>();
            for (const c of priorClaims) {
                for (const id of c.usedEventIds || []) consumedIds.add(String(id));
            }

            const qualifying = await RoomEvent.find({
                createdBy: user._id,
                totalCoinsSent: { $gte: minCoins },
                status: { $in: ['in_review', 'upcoming', 'live', 'ended'] },
            })
                .select('_id totalCoinsSent uniqueSenders')
                .sort({ createdAt: 1 })
                .allowDiskUse(true)
                .lean();

            const valid = qualifying.filter(
                (ev: any) =>
                    !consumedIds.has(String(ev._id)) &&
                    (Array.isArray(ev.uniqueSenders) ? ev.uniqueSenders.length : 0) >= minSenders
            );

            if (valid.length < required) {
                return sendResponse(
                    res,
                    400,
                    false,
                    `Advance task not completed yet (${valid.length}/${required} qualifying events). Create an event & reach ${minCoins.toLocaleString()} coins sending!`
                );
            }
            usedEventIds = valid.slice(0, required).map((ev: any) => new mongoose.Types.ObjectId(ev._id));
            claimPeriodKey = `advance:${usedEventIds.map((id) => String(id)).join(',')}`;
        }

        // Record claim first (unique index prevents double-claim race conditions!)
        await EventVolunteerClaim.create({
            userId: user._id,
            taskId: task._id,
            tab: task.tab,
            periodKey: claimPeriodKey,
            usedEventIds,
            rewardsDelivered: task.rewards || [],
            claimedAt: new Date(),
        });

        // Deliver EVERY configured reward to the Event Creator!
        const targetUser: any = await User.findById(user._id);
        if (!targetUser) return sendResponse(res, 404, false, 'User not found');

        targetUser.storeInventory = Array.isArray(targetUser.storeInventory) ? targetUser.storeInventory : [];
        let totalCoinsAwarded = 0;
        const grantedNotificationAssets: any[] = [];
        const deliveredSummary: string[] = [];

        for (const reward of task.rewards || []) {
            if (reward.rewardType === 'coins') {
                const amt = Math.max(0, Number(reward.quantity || 0));
                if (amt > 0) {
                    targetUser.diamonds = (Number(targetUser.diamonds) || 0) + amt;
                    totalCoinsAwarded += amt;
                    deliveredSummary.push(`+${amt.toLocaleString()} Coins`);
                }
                continue;
            }

            // Cosmetic / Unique ID reward
            let storeDoc: any = null;
            if (reward.storeItemId && mongoose.Types.ObjectId.isValid(String(reward.storeItemId))) {
                storeDoc = await StoreItem.findById(reward.storeItemId).lean();
            }

            const canonicalCategory =
                storeDoc?.category || REWARD_TYPE_TO_STORE_CATEGORY[reward.rewardType] || 'Frames';
            const isUniqueId = reward.rewardType === 'unique_id' || canonicalCategory === 'Unique ID';
            const days = Math.max(0, Number(reward.durationDays || 0));
            const qty = Math.max(1, Number(reward.quantity || 1));
            const totalDays = days > 0 ? days * qty : 0;
            const now = new Date();
            const expiresAt =
                !isUniqueId && totalDays > 0
                    ? new Date(now.getTime() + totalDays * 24 * 60 * 60 * 1000)
                    : null;

            const imageUrl = reward.previewUrl || storeDoc?.imageUrl || reward.mediaUrl || '';
            const animationUrl =
                reward.mediaUrl ||
                storeDoc?.animationUrl ||
                (/\.(svga|gif|webp)(?:[?#]|$)/i.test(imageUrl) ? imageUrl : '');

            const pseudoAsset: any = {
                _id: storeDoc?._id || new mongoose.Types.ObjectId(),
                name: reward.name || storeDoc?.name || canonicalCategory,
                category: canonicalCategory,
                imageUrl,
                animationUrl,
                uniqueId: reward.uniqueIdValue || storeDoc?.uniqueId || '',
                metadata: {
                    ...(storeDoc?.metadata || {}),
                    mediaFormat: reward.mediaFormat || '',
                    source: 'event_volunteer_reward',
                    taskTitle: task.title,
                    activationDurationDays: isUniqueId ? Math.max(1, totalDays || 30) : undefined,
                },
            };

            targetUser.storeInventory.push({
                itemId: pseudoAsset._id,
                name: pseudoAsset.name,
                category: canonicalCategory,
                durationDays: totalDays,
                purchasedAt: now,
                expiresAt,
                imageUrl,
                animationUrl,
                metadata: pseudoAsset.metadata,
                source: 'event_reward',
                grantKey: `event-volunteer:${task._id}:${claimPeriodKey}:${reward.rewardType}:${pseudoAsset._id}`,
                uniqueId: pseudoAsset.uniqueId || '',
                message: `Event Volunteer Reward (${task.title})`,
            });

            if (reward.autoEquip && !isUniqueId) {
                const equipResult = await buildAutoEquipUpdateForAsset(pseudoAsset, expiresAt, true);
                for (const [field, val] of Object.entries(equipResult.setFields)) {
                    targetUser[field] = val;
                }
                if (equipResult.isRoomTheme && equipResult.roomThemeAssetPayload) {
                    await applyAutoEquipRoomThemeForUsers(
                        [targetUser._id],
                        String(pseudoAsset._id),
                        equipResult.roomThemeAssetPayload
                    );
                }
            }

            grantedNotificationAssets.push(
                serializeGrantedAssetForNotification(pseudoAsset, totalDays, expiresAt, Boolean(reward.autoEquip && !isUniqueId))
            );
            deliveredSummary.push(
                `${pseudoAsset.name} (${totalDays > 0 ? `${totalDays}d` : 'Permanent'})`
            );
        }

        await targetUser.save();

        // Send rich System Notification to the Event Creator
        await createNotification(
            String(targetUser._id),
            `🎉 Event Volunteer Reward Claimed (${task.title})`,
            `Congratulations! You completed ${task.title} and received: ${deliveredSummary.join(', ')}.`,
            'system',
            {
                action: 'MyItems',
                screen: 'MyItems',
                eventVolunteerTaskId: String(task._id),
                coinsAwarded: totalCoinsAwarded,
                grantedAssets: grantedNotificationAssets,
            }
        );

        return sendResponse(res, 200, true, `Rewards claimed successfully! ${deliveredSummary.join(', ')}`, {
            taskId: String(task._id),
            coinsAwarded: totalCoinsAwarded,
            remainingCoins: targetUser.diamonds,
            deliveredSummary,
            grantedAssets: grantedNotificationAssets,
        });
    } catch (error: any) {
        if (error?.code === 11000) {
            return sendResponse(res, 409, false, 'This reward has already been claimed.');
        }
        console.error('Error claiming Event Volunteer reward:', error);
        return sendResponse(res, 500, false, error.message || 'Failed to claim reward');
    }
};

// ============================================================================
// MANAGEMENT PANEL ADMIN CRUD ENDPOINTS
// ============================================================================

export const adminListEventVolunteerTasks = async (req: Request, res: Response) => {
    try {
        if (!canManageVolunteerTasks(req)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        await ensureDefaultVolunteerTasks();

        const [tasks, storeItems, totalClaims, sysCfg]: any = await Promise.all([
            EventVolunteerTask.find().sort({ tab: 1, sortOrder: 1, level: 1 }).lean(),
            StoreItem.find({ isActive: true })
                .select('_id name category imageUrl animationUrl uniqueId validity')
                .sort({ category: 1, name: 1 })
                .limit(300)
                .lean(),
            EventVolunteerClaim.countDocuments(),
            SystemConfig.findOne({ key: 'global_config' })
                .select('eventVolunteerThumbImage eventVolunteerHeroBgImage eventVolunteerBasicTaskBgImage')
                .lean(),
        ]);

        return sendResponse(res, 200, true, 'Event Volunteer tasks loaded', {
            tasks,
            storeItems,
            totalClaims,
            eventCreateFee: EVENT_CREATE_COIN_FEE,
            visuals: {
                thumbImageUrl: sysCfg?.eventVolunteerThumbImage || '',
                heroBgImageUrl: sysCfg?.eventVolunteerHeroBgImage || '',
                basicTaskBgImageUrl: sysCfg?.eventVolunteerBasicTaskBgImage || '',
            },
        });
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to load Event Volunteer tasks');
    }
};

const sanitizeRewards = (rewards: any[]): IVolunteerRewardItem[] => {
    if (!Array.isArray(rewards)) return [];
    const allowedTypes = new Set(['frame', 'tag', 'entry', 'badge', 'chat_bubble', 'unique_id', 'coins']);
    return rewards
        .filter((r) => r && allowedTypes.has(String(r.rewardType)))
        .map((r) => {
            const mediaUrl = String(r.mediaUrl || '').trim();
            const previewUrl = String(r.previewUrl || '').trim();
            const detectedFormat = (String(r.mediaFormat || '').toLowerCase() ||
                (mediaUrl.match(/\.(svga|gif|webp|png|jpg|jpeg)(?:[?#]|$)/i)?.[1]?.toLowerCase() ||
                    previewUrl.match(/\.(svga|gif|webp|png|jpg|jpeg)(?:[?#]|$)/i)?.[1]?.toLowerCase() ||
                    ''))
                .replace('jpeg', 'jpg') as any;

            return {
                rewardType: r.rewardType,
                name: String(r.name || REWARD_TYPE_TO_STORE_CATEGORY[r.rewardType as VolunteerRewardType] || 'Reward').trim(),
                storeItemId:
                    r.storeItemId && mongoose.Types.ObjectId.isValid(String(r.storeItemId))
                        ? new mongoose.Types.ObjectId(String(r.storeItemId))
                        : undefined,
                previewUrl,
                mediaUrl,
                mediaFormat: ['png', 'gif', 'svga', 'webp', 'jpg', ''].includes(detectedFormat) ? detectedFormat : '',
                uniqueIdValue: String(r.uniqueIdValue || '').trim(),
                durationDays: Math.max(0, Number(r.durationDays) || 0),
                quantity: Math.max(1, Number(r.quantity) || 1),
                autoEquip: Boolean(r.autoEquip),
            };
        });
};

export const adminCreateEventVolunteerTask = async (req: Request, res: Response) => {
    try {
        if (!canManageVolunteerTasks(req)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const {
            tab = 'basic',
            level = 1,
            title,
            description,
            requiredEvents = 1,
            minCoinsPerEvent = 300000,
            minUniqueSenders = 0,
            rewards = [],
            isActive = true,
            sortOrder,
        } = req.body;

        if (!['basic', 'advance'].includes(tab)) {
            return sendResponse(res, 400, false, 'Tab must be basic or advance');
        }
        const resolvedTitle = String(title || `${tab === 'basic' ? 'Basic' : 'Advance'} Task Lv${level}`).trim();
        const resolvedDesc =
            String(description || '').trim() ||
            `${requiredEvents} event(s) with ${Number(minCoinsPerEvent).toLocaleString()} coins sending`;

        const created = await EventVolunteerTask.create({
            tab,
            level: Math.max(1, Number(level) || 1),
            title: resolvedTitle,
            description: resolvedDesc,
            requiredEvents: Math.max(1, Number(requiredEvents) || 1),
            minCoinsPerEvent: Math.max(0, Number(minCoinsPerEvent) || 0),
            minUniqueSenders: Math.max(0, Number(minUniqueSenders) || 0),
            rewards: sanitizeRewards(rewards),
            isActive: isActive !== false,
            sortOrder: sortOrder !== undefined ? Number(sortOrder) : Number(level) || 1,
        });

        return sendResponse(res, 201, true, 'Event Volunteer task created', created);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to create Event Volunteer task');
    }
};

export const adminUpdateEventVolunteerTask = async (req: Request, res: Response) => {
    try {
        if (!canManageVolunteerTasks(req)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const task = await EventVolunteerTask.findById(req.params.id);
        if (!task) return sendResponse(res, 404, false, 'Task not found');

        const {
            tab,
            level,
            title,
            description,
            requiredEvents,
            minCoinsPerEvent,
            minUniqueSenders,
            rewards,
            isActive,
            sortOrder,
        } = req.body;

        if (tab && ['basic', 'advance'].includes(tab)) task.tab = tab;
        if (level !== undefined) task.level = Math.max(1, Number(level) || 1);
        if (title !== undefined) task.title = String(title).trim() || task.title;
        if (description !== undefined) task.description = String(description).trim() || task.description;
        if (requiredEvents !== undefined) task.requiredEvents = Math.max(1, Number(requiredEvents) || 1);
        if (minCoinsPerEvent !== undefined) task.minCoinsPerEvent = Math.max(0, Number(minCoinsPerEvent) || 0);
        if (minUniqueSenders !== undefined) task.minUniqueSenders = Math.max(0, Number(minUniqueSenders) || 0);
        if (rewards !== undefined) task.rewards = sanitizeRewards(rewards);
        if (isActive !== undefined) task.isActive = Boolean(isActive);
        if (sortOrder !== undefined) task.sortOrder = Number(sortOrder) || 0;

        await task.save();
        return sendResponse(res, 200, true, 'Event Volunteer task updated', task);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to update Event Volunteer task');
    }
};

export const adminDeleteEventVolunteerTask = async (req: Request, res: Response) => {
    try {
        if (!canManageVolunteerTasks(req)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const deleted = await EventVolunteerTask.findByIdAndDelete(req.params.id);
        if (!deleted) return sendResponse(res, 404, false, 'Task not found');
        return sendResponse(res, 200, true, 'Event Volunteer task deleted', { _id: deleted._id });
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to delete task');
    }
};

export const adminSeedEventVolunteerDefaults = async (req: Request, res: Response) => {
    try {
        if (!canManageVolunteerTasks(req)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const existingCount = await EventVolunteerTask.countDocuments();
        if (existingCount === 0) {
            await EventVolunteerTask.insertMany(DEFAULT_VOLUNTEER_TASKS);
        }
        const tasks = await EventVolunteerTask.find().sort({ tab: 1, sortOrder: 1, level: 1 }).lean();
        return sendResponse(res, 200, true, 'Default Event Volunteer tasks ready', { tasks });
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to seed defaults');
    }
};
