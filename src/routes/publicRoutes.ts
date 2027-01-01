import express, { Request, Response } from 'express';
import { getCachedSettings } from '../controllers/settingsController';
import sendResponse from '../utils/reponse';
import { Logger } from '../utils/logger';
import { Banner } from '../models/banner.model';
import { ActivityEvent } from '../models/activityEvent.model';
import {
    ensureSeasonalEventsExist,
    DEFAULT_WINTER_TOP_REWARDS,
    DEFAULT_CHRISTMAS_TOP_REWARDS,
} from '../controllers/managementController';
import { CoinsTransaction } from '../models/spentCoinModel';
import { createUserFromPublicForm } from '../controllers/formsController';
import { User } from '../models/user.model';
import { IdentityEntitlement } from '../models/identityEntitlement.model';
import { IdentityResolverService } from '../services/identityResolver.service';
import { generateSecureHash, } from '../utils/passwordHelper';
import { generateUniqueId } from '../utils/generator';
import { submitApplication } from '../controllers/recruitmentController';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import redis from '../configs/redisConfig';
import { sendOtpForEmailVerification } from '../utils/otp';

const router = express.Router();

router.get('/settings', async (req: Request, res: Response) => {
    try {
        const settings = await getCachedSettings();
        const publicSettings = {
            privacyPolicy: settings.privacyPolicy,
            termsAndConditions: settings.termsAndConditions,
            coinPrice: settings.coinPrice,
            withdrawalPlatformFeePercent: settings.withdrawalPlatformFeePercent,
            minimumSupportedVersion: settings.minimumSupportedVersion,
        };
        return sendResponse(res, 200, true, 'Settings fetched successfully', publicSettings);
    } catch (error) {
        await Logger('getPublicSettings', error);
        return sendResponse(res, 500, false, 'Error fetching settings');
    }
});

router.post('/forms/:type', async (req: Request, res: Response) => {
    try {
        const { type } = req.params;
        const payload = req.body || {};
        if (!type) {
            return sendResponse(res, 400, false, 'Form type is required');
        }

        if (['country-manager', 'state-manager', 'countryManager', 'stateManager'].includes(type) || (type === 'employee' && ['countryManager', 'stateManager', 'country-manager', 'state-manager'].includes(payload.role))) {
            (req.params as any).role = type === 'employee' ? payload.role : type;
            return submitApplication(req, res);
        }
        const user = await createUserFromPublicForm(payload, type);
        return sendResponse(res, 201, true, 'Form submitted successfully', {
            userId: user.userId,
            employeeCode: user.employeeCode,
            role: user.role,
            meethiId: user.meethiId,
        });
    } catch (error: any) {
        await Logger('submitPublicForm', error);
        return sendResponse(res, 400, false, error.message || 'Failed to submit form');
    }
});

router.get('/banners', async (req: Request, res: Response) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        const now = new Date();
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date(now);
        endOfToday.setHours(23, 59, 59, 999);

        const placement = String(req.query.placement || '').trim();
        const filters: any[] = [
                { $or: [{ isActive: true }, { isActive: { $exists: false } }] },
                { $or: [{ startDate: { $exists: false } }, { startDate: null }, { startDate: { $lte: endOfToday } }] },
                { $or: [{ endDate: { $exists: false } }, { endDate: null }, { endDate: { $gte: startOfToday } }] }
        ];
        if (['home', 'oneToOne', 'party', 'me'].includes(placement)) {
            const placementMatch: any[] = [{ placements: placement }, { placement }];
            if (placement === 'home') {
                placementMatch.push({
                    $and: [
                        { placements: { $exists: false } },
                        { $or: [{ placement: 'home' }, { placement: { $exists: false } }, { placement: null }] },
                    ],
                });
            }
            filters.push({ $or: placementMatch });
        }

        const rawBanners = await Banner.find({ $and: filters })
            .select('_id title imageUrl placements placement linkUrl targetType targetScreen priority startDate endDate isActive')
            .sort({ priority: -1, createdAt: -1 }).lean();

        const banners = rawBanners.map(b => ({
            ...b,
            placements: Array.isArray((b as any).placements) && (b as any).placements.length
                ? (b as any).placements
                : [(b as any).placement || 'home'],
            image: b.imageUrl || (b as any).image || ''
        }));

        return sendResponse(res, 200, true, 'Active banners fetched successfully', banners);
    } catch (error) {
        await Logger('getPublicBanners', error);
        return sendResponse(res, 500, false, 'Error fetching banners');
    }
});

router.get('/events', async (req: Request, res: Response) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        await ensureSeasonalEventsExist();
        const now = new Date();
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);

        const rawEvents = await ActivityEvent.find({
            status: 'published',
            isActive: { $ne: false },
            isHidden: { $ne: true },
            $or: [
                { endAt: { $exists: false } },
                { endAt: null },
                { endAt: { $gte: startOfToday } },
            ],
        })
            .select('_id title description eventType audience rewardCoins imageUrl roomImageUrl actionUrl priority isActive isHidden topRewards startAt endAt status publishedAt createdAt')
            .sort({ priority: -1, createdAt: -1 })
            .limit(20)
            .lean();

        const events = rawEvents.map((ev: any) => ({
            ...ev,
            image: ev.imageUrl || '',
            roomImage: ev.roomImageUrl || ev.imageUrl || '',
        }));

        return sendResponse(res, 200, true, 'Active events fetched successfully', events);
    } catch (error) {
        await Logger('getPublicEvents', error);
        return sendResponse(res, 500, false, 'Error fetching events');
    }
});

router.get('/events/seasonal/:type', async (req: Request, res: Response) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        const rawType = String(req.params.type || '').toLowerCase();
        const eventType = rawType === 'christmas' ? 'christmas' : 'winter';
        await ensureSeasonalEventsExist();

        const event: any = await ActivityEvent.findOne({ eventType })
            .sort({ priority: -1, createdAt: -1 })
            .lean();

        if (!event || event.isHidden || event.isActive === false || event.status === 'closed') {
            return sendResponse(res, 200, true, 'Event is currently hidden', {
                hidden: true,
                event: null,
                leaderboard: [],
                topRewards: [],
            });
        }

        const defaultRewards = eventType === 'christmas' ? DEFAULT_CHRISTMAS_TOP_REWARDS : DEFAULT_WINTER_TOP_REWARDS;
        const topRewards = Array.isArray(event.topRewards) && event.topRewards.length > 0
            ? event.topRewards
            : defaultRewards;

        // Build real Top 1-10 leaderboard from CoinsTransaction during the event window, falling back to top active wealth users
        let leaderboard: any[] = [];
        try {
            const matchStage: any = { coinsSpent: { $gt: 0 } };
            if (event.startAt) matchStage.createdAt = { $gte: new Date(event.startAt) };
            const agg = await CoinsTransaction.aggregate([
                { $match: matchStage },
                { $group: { _id: '$userId', score: { $sum: '$coinsSpent' } } },
                { $sort: { score: -1 } },
                { $limit: 10 },
            ]);
            if (agg.length > 0) {
                const userIds = agg.map((a: any) => a._id).filter(Boolean);
                const users = await User.find({ _id: { $in: userIds } })
                    .select('_id userId name image avatar wealthLevel level')
                    .lean();
                const userMap = new Map(users.map((u: any) => [String(u._id), u]));
                leaderboard = agg
                    .map((row: any, idx: number) => {
                        const u: any = userMap.get(String(row._id));
                        if (!u) return null;
                        return {
                            rank: idx + 1,
                            _id: String(u._id),
                            userId: String(u.userId || u._id),
                            name: u.name || 'Player',
                            avatar: u.image || u.avatar || '',
                            wealthLevel: u.wealthLevel || u.level || 1,
                            score: Number(row.score || 0),
                        };
                    })
                    .filter(Boolean);
            }
        } catch (_) {}

        if (leaderboard.length === 0) {
            const topUsers = await User.find({ isBlocked: { $ne: true } })
                .select('_id userId name image avatar wealthLevel wealthExp level')
                .sort({ wealthExp: -1, wealthLevel: -1 })
                .limit(10)
                .lean();
            leaderboard = topUsers.map((u: any, idx: number) => ({
                rank: idx + 1,
                _id: String(u._id),
                userId: String(u.userId || u._id),
                name: u.name || 'Player',
                avatar: u.image || u.avatar || '',
                wealthLevel: u.wealthLevel || u.level || 1,
                score: Number(u.wealthExp || 0),
            }));
        }

        return sendResponse(res, 200, true, 'Seasonal event loaded', {
            hidden: false,
            event: {
                ...event,
                image: event.imageUrl || '',
                roomImage: event.roomImageUrl || event.imageUrl || '',
            },
            leaderboard,
            topRewards,
        });
    } catch (error) {
        await Logger('getSeasonalEvent', error);
        return sendResponse(res, 500, false, 'Error loading seasonal event');
    }
});

// ============ Public Application Form ============
// Anyone can submit an application using a referral/employee code link.
const PUBLIC_ALLOWED_ROLES = ['host', 'agency', 'admin', 'superAdmin', 'operator', 'coinSeller'];
const ROLE_CODE_PREFIX: Record<string, string> = {
    host: 'HST',
    agency: 'AGN',
    admin: 'ADM',
    superAdmin: 'SA',
    operator: 'OPR',
    coinSeller: 'CS',
};

router.post('/apply', async (req: Request, res: Response) => {
    const roleAliases: Record<string, string> = {
        superAdmin: 'super-admin',
        coinSeller: 'seller',
        customerSupport: 'customer-service',
    };
    req.body = {
        ...req.body,
        phone: req.body?.phone || req.body?.phoneNumber,
        role: roleAliases[req.body?.role] || req.body?.role,
    };
    return submitApplication(req, res);
});

// ============ Team Leader Application Endpoint ============
router.post('/teamleader/apply', async (req: Request, res: Response) => {
    const body = req.body || {};
    req.body = {
        ...body,
        name: body.fullName || body.name,
        email: body.emailAddress || body.email,
        phone: body.mobileNumber || body.phoneNumber || body.phone,
        role: 'operator',
        documents: [
            body.resumeUrl,
            body.portfolioPdfUrl,
            body.experienceLetterUrl,
            body.addressProofUrl,
            body.governmentIdUrl,
            body.profilePhotoUrl,
        ].filter(Boolean),
    };
    return submitApplication(req, res);
});

// ============ Unified Public Search Endpoint ============
router.get('/search', async (req: Request, res: Response) => {
    try {
        const queryStr = String(req.query.q || req.query.search || '').trim();
        const limitNum = Math.min(50, Math.max(1, parseInt(String(req.query.limit || 30), 10)));
        const searchType = String(req.query.type || 'all').trim().toLowerCase();
        const includeUsers = searchType !== 'room' && searchType !== 'rooms';
        const includeRooms = searchType !== 'user' && searchType !== 'users';

        if (!queryStr) {
            return sendResponse(res, 200, true, 'Search query empty', {
                users: [],
                hosts: [],
                rooms: [],
            });
        }

        const escaped = queryStr.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        const regex = new RegExp(escaped, 'i');

        const orConditions: any[] = [
            { name: regex },
            { userName: regex },
            { meethiId: regex },
            { phoneNumber: regex },
            { equippedVipId: regex },
            { customDisplayId: regex },
            { equippedCustomId: regex },
            { displayId: regex },
            { uniqueId: regex },
            { officialDisplayId: regex },
            {
                $expr: {
                    $regexMatch: {
                        input: { $toString: { $ifNull: ['$userId', ''] } },
                        regex: escaped,
                        options: 'i',
                    },
                },
            },
        ];
        if (!isNaN(Number(queryStr)) && queryStr !== '') {
            orConditions.push({ userId: Number(queryStr) });
        }

        const now = new Date();
        const activeVanityEntitlements = await IdentityEntitlement.find({
            type: { $in: ['official_id', 'custom_display_id', 'unique_id_badge'] },
            'config.displayId': regex,
            status: 'active',
            startsAt: { $lte: now },
            expiresAt: { $gt: now },
        }).select('userId').lean();

        if (activeVanityEntitlements.length > 0) {
            orConditions.push({ userId: { $in: activeVanityEntitlements.map(e => e.userId) } });
        }
        orConditions.push({ equippedCustomId: regex });

        const userFilter: any = {
            isDeleted: { $ne: true },
            isBlocked: { $ne: true },
            $or: orConditions,
        };

        const matchingUsers = await User.find(userFilter)
            .select(
                includeUsers
                    ? 'userId meethiId customDisplayId equippedCustomId equippedVipId displayId uniqueId name userName image avatar gender level isOnline role isVerified isActive bio languages audioPrice videoPrice'
                    : '_id'
            )
            .sort({ isOnline: -1, role: 1, createdAt: -1 })
            .limit(limitNum)
            .lean();

        const usersList: any[] = [];
        const hostsList: any[] = [];

        if (includeUsers) {
            for (const u of matchingUsers) {
                const effective = await IdentityResolverService.resolveEffectiveIdentity(u);
                const formatted = {
                    ...u,
                    isHost: u.role === 'host',
                    displayId: effective?.displayId || String(u.userId),
                    isOfficial: effective?.isOfficial || false,
                    officialBadge: effective?.officialBadge || null,
                    uniqueIdBadge: effective?.uniqueIdBadge || null,
                    svipLevel: effective?.svipLevel || 0,
                    vipBadge: effective?.vipBadge || '',
                    equippedFrame: effective?.avatarFrame || u.equippedFrame || null,
                };
                if (u.role === 'host') {
                    hostsList.push(formatted);
                }
                usersList.push(formatted);
            }
        }

        let roomsList: any[] = [];
        if (includeRooms) {
            // Search active voice rooms
            const matchingOwnerIds = matchingUsers.map(u => u._id);
            const roomFilter: any = {
                isActive: { $ne: false },
                isArchived: { $ne: true },
                $or: [
                    { title: regex },
                    { channelName: regex },
                    { customDisplayId: regex },
                    { uniqueId: regex },
                    { legacyId: regex },
                    { category: regex },
                    { about: regex },
                    ...(matchingOwnerIds.length ? [{ ownerId: { $in: matchingOwnerIds } }] : []),
                ],
            };

            const { Room } = await import('../models/room.model');
            const rawRooms = await Room.find(roomFilter)
                .populate('ownerId', 'userId name image avatar gender meethiId')
                .sort({ updatedAt: -1 })
                .limit(limitNum)
                .lean();

            const redis = (await import('../configs/redisConfig')).default;
            const redisKeys = rawRooms.map((r: any) => `voice_room:${r.channelName}`);
            const redisStates = redisKeys.length > 0 ? await redis.mget(...redisKeys).catch(() => []) : [];

            roomsList = rawRooms
                .map((r: any, idx: number) => {
                    const owner = r.ownerId || {};
                    const hostId = String(owner.userId || owner.meethiId || owner._id || r.channelName);
                    let liveOnlineCount = 0;
                    const rawState = redisStates[idx];
                    if (rawState) {
                        try {
                            const parsed = JSON.parse(rawState);
                            if (parsed?.onlineUsers && typeof parsed.onlineUsers === 'object') {
                                liveOnlineCount = Object.keys(parsed.onlineUsers).length;
                            }
                        } catch (_) {}
                    }
                    const displayRoomId = r.customDisplayId || r.uniqueId || r.channelName;
                    return {
                        id: r.channelName,
                        roomId: r.channelName,
                        channelName: r.channelName,
                        customDisplayId: r.customDisplayId || null,
                        uniqueId: r.uniqueId || null,
                        displayRoomId,
                        title: r.title,
                        about: r.about || '',
                        hostName: owner.name || 'Host',
                        hostId,
                        ownerId: owner._id,
                        coverImage: r.coverImage || owner.image || owner.avatar || '',
                        onlineCount: String(liveOnlineCount),
                        category: r.category || 'Chat 💬',
                        mode: r.mode || 'Public',
                        seatCount: r.seatCount || 8,
                        isActive: r.isActive,
                    };
                })
                .sort((a: any, b: any) => {
                    const aExact = a.channelName === queryStr || a.customDisplayId === queryStr || a.uniqueId === queryStr;
                    const bExact = b.channelName === queryStr || b.customDisplayId === queryStr || b.uniqueId === queryStr;
                    if (aExact && !bExact) return -1;
                    if (!aExact && bExact) return 1;
                    return 0;
                });
        }

        return sendResponse(res, 200, true, 'Search results fetched successfully', {
            users: usersList,
            hosts: hostsList,
            rooms: roomsList,
        });
    } catch (error: any) {
        await Logger('publicSearch', error);
        return sendResponse(res, 500, false, error.message || 'Error executing search');
    }
});

// ============ Verify Employee Referral Code ============
router.get('/verify-code/:code', async (req: Request, res: Response) => {
    try {
        const { code } = req.params;
        const senior = await User.findOne({ employeeCode: code, isDeleted: false })
            .select('name role employeeCode');
        if (!senior) {
            return sendResponse(res, 404, false, 'Invalid referral code.');
        }
        return sendResponse(res, 200, true, 'Valid referral code', {
            seniorName: senior.name,
            seniorRole: senior.role,
            employeeCode: senior.employeeCode,
        });
    } catch (error) {
        await Logger('verifyReferralCode', error);
        return sendResponse(res, 500, false, 'Error verifying code');
    }
});

// ============ Public Account Deletion Request (Google Play Compliance) ============
const deletionOtpRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 6,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many verification code requests. Please try again in 15 minutes.' },
});

const deletionSubmitRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 12,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many deletion requests. Please wait and try again later.' },
});

const deletionStatusRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many status lookup attempts. Please try again later.' },
});

const hashDeletionOtp = (otp: string, email: string, userId: string): string =>
    crypto.createHash('sha256').update(`${otp}:${email.toLowerCase()}:${userId}`).digest('hex');

const findUserForDeletion = async (identifier: string, idType?: string) => {
    const cleanId = String(identifier || '').trim();
    if (!cleanId) return null;
    if (idType === 'email' || cleanId.includes('@')) {
        return User.findOne({
            email: new RegExp(`^${cleanId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
            isDeleted: { $ne: true },
        });
    }
    if (idType === 'phone' || cleanId.startsWith('+') || (/^\d{10,13}$/.test(cleanId) && cleanId.length >= 10)) {
        const phoneDigits = cleanId.replace(/\D/g, '');
        if (phoneDigits.length < 10) return null;
        return User.findOne({
            isDeleted: { $ne: true },
            $or: [
                { phoneNumber: cleanId },
                { phoneNumber: { $regex: `${phoneDigits.slice(-10)}$` } },
            ],
        });
    }
    return User.findOne({
        isDeleted: { $ne: true },
        $or: [{ userId: cleanId }, { meethiId: cleanId }],
    });
};

const generateDeletionTicketId = (): string => {
    const year = new Date().getFullYear();
    const randomPart = crypto.randomInt(100000, 999999);
    return `YARO-DEL-${year}-${randomPart}`;
};

const maskIdentifier = (val?: string): string => {
    const clean = String(val || '').trim();
    if (!clean) return '—';
    if (clean.length <= 4) return '****';
    return `${clean.slice(0, 2)}${'*'.repeat(Math.max(2, clean.length - 4))}${clean.slice(-2)}`;
};

// Step 1: Send 6-digit OTP to the account's registered email address.
// Uses constant generic response to prevent account enumeration.
router.post('/delete-account-request/send-otp', deletionOtpRateLimiter, async (req: Request, res: Response) => {
    try {
        const { identifier, idType, email } = req.body || {};
        const cleanId = String(identifier || '').trim();
        const cleanEmail = String(email || '').trim().toLowerCase();

        if (!cleanId || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return sendResponse(res, 400, false, 'Please provide your Yaro User ID (or registered mobile number) and a valid registered email address.');
        }

        const user: any = await findUserForDeletion(cleanId, idType);
        const userEmail = String(user?.email || '').trim().toLowerCase();

        // Only send OTP if the account exists AND the submitted email exactly matches the account's registered email.
        if (user && userEmail && userEmail === cleanEmail) {
            const otp = String(crypto.randomInt(100000, 999999));
            const otpHash = hashDeletionOtp(otp, cleanEmail, String(user._id));
            const redisKey = `del_otp:${String(user._id)}`;
            await redis.set(redisKey, JSON.stringify({ hash: otpHash, email: cleanEmail, attempts: 0 }), 'EX', 600);
            await sendOtpForEmailVerification(cleanEmail, otp);
        }

        return sendResponse(
            res,
            200,
            true,
            'If an active Yaro account matches these details, a 6-digit verification code has been sent to the registered email address (valid for 10 minutes).'
        );
    } catch (error: any) {
        await Logger('publicDeleteAccountSendOtp', error);
        return sendResponse(res, 500, false, 'Unable to process verification request right now. Please try again later.');
    }
});

// Step 2: Verify OTP & submit genuine account deletion request to admin review queue.
router.post('/delete-account-request', deletionSubmitRateLimiter, async (req: Request, res: Response) => {
    try {
        const { identifier, idType, email, otp, userRole, reason, detailedNotes, consent } = req.body || {};
        const cleanId = String(identifier || '').trim();
        const cleanEmail = String(email || '').trim().toLowerCase();
        const cleanOtp = String(otp || '').trim();

        if (!cleanId || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return sendResponse(res, 400, false, 'Account identifier and registered email address are required.');
        }
        if (!/^\d{6}$/.test(cleanOtp)) {
            return sendResponse(res, 400, false, 'Please enter the 6-digit verification code sent to your registered email.');
        }
        if (!consent) {
            return sendResponse(res, 400, false, 'Please confirm that you understand account deletion is permanent and irreversible.');
        }

        const user: any = await findUserForDeletion(cleanId, idType);
        if (!user) {
            return sendResponse(res, 400, false, 'Invalid verification code or account details. Please check your information and try again.');
        }

        const userEmail = String(user.email || '').trim().toLowerCase();
        if (!userEmail || userEmail !== cleanEmail) {
            return sendResponse(res, 400, false, 'Invalid verification code or account details. Please check your information and try again.');
        }

        const redisKey = `del_otp:${String(user._id)}`;
        const storedRaw = await redis.get(redisKey);
        if (!storedRaw) {
            return sendResponse(res, 400, false, 'Verification code has expired or was not requested. Please request a new code.');
        }

        const stored = JSON.parse(storedRaw) as { hash: string; email: string; attempts: number };
        if (stored.attempts >= 5) {
            await redis.del(redisKey);
            return sendResponse(res, 429, false, 'Too many invalid verification attempts. Please request a new code.');
        }

        const expectedHash = hashDeletionOtp(cleanOtp, cleanEmail, String(user._id));
        const matches =
            stored.email === cleanEmail &&
            expectedHash.length === String(stored.hash || '').length &&
            crypto.timingSafeEqual(Buffer.from(expectedHash, 'hex'), Buffer.from(String(stored.hash), 'hex'));

        if (!matches) {
            stored.attempts += 1;
            const ttl = await redis.ttl(redisKey);
            await redis.set(redisKey, JSON.stringify(stored), 'EX', ttl > 0 ? ttl : 300);
            return sendResponse(res, 400, false, 'Invalid verification code. Please check your email and try again.');
        }

        // Single-use OTP: consume immediately after successful verification.
        await redis.del(redisKey);

        const DeletionRequest = (await import('../models/deletionRequest.model')).default;
        const existingPending: any = await DeletionRequest.findOne({
            userId: user._id,
            status: 'pending',
        });

        if (existingPending) {
            if (!existingPending.ticketId) {
                existingPending.ticketId = generateDeletionTicketId();
                await existingPending.save();
            }
            return sendResponse(res, 200, true, 'An account deletion request for this account is already pending review.', {
                ticketId: existingPending.ticketId,
                status: existingPending.status,
                alreadyPending: true,
                timestamp: existingPending.createdAt?.toISOString?.() || new Date().toISOString(),
                verificationMethod: existingPending.verificationMethod || 'email_otp',
            });
        }

        const fullReason = [String(reason || '').trim(), String(detailedNotes || '').trim()].filter(Boolean).join(' - ');
        const generatedTicket = generateDeletionTicketId();

        const created = await DeletionRequest.create({
            userId: user._id,
            ticketId: generatedTicket,
            source: 'web',
            verificationMethod: 'email_otp',
            contactEmail: cleanEmail,
            yaroId: String(user.userId || cleanId),
            meethiId: String(user.meethiId || user.userId || cleanId),
            name: user.name || 'Yaro User',
            role: user.role || userRole || 'user',
            phoneNumber: user.phoneNumber || '',
            originalEmail: user.email || '',
            originalPhoneNumber: user.phoneNumber || '',
            originalGoogleId: user.googleId || '',
            originalUserName: user.userName || '',
            originalImage: user.image || '',
            reason: fullReason || 'Website self-service deletion request (email OTP verified)',
            status: 'pending',
        });

        return sendResponse(res, 200, true, 'Account deletion request verified and submitted successfully.', {
            ticketId: created.ticketId,
            status: created.status,
            alreadyPending: false,
            timestamp: created.createdAt?.toISOString?.() || new Date().toISOString(),
            verificationMethod: 'email_otp',
        });
    } catch (error: any) {
        await Logger('publicDeleteAccountRequest', error);
        return sendResponse(res, 500, false, 'Unable to submit deletion request right now. Please try again later.');
    }
});

// Step 3: Public status lookup by exact Ticket ID (non-sensitive fields only).
router.get('/delete-account-request/status/:ticketId', deletionStatusRateLimiter, async (req: Request, res: Response) => {
    try {
        const ticketId = String(req.params.ticketId || '').trim().toUpperCase();
        if (!/^YARO-DEL-\d{4}-\d{6}$/.test(ticketId)) {
            return sendResponse(res, 400, false, 'Invalid reference ticket ID format. Expected YARO-DEL-YYYY-XXXXXX.');
        }

        const DeletionRequest = (await import('../models/deletionRequest.model')).default;
        const record: any = await DeletionRequest.findOne({ ticketId })
            .select('ticketId status source verificationMethod yaroId createdAt updatedAt')
            .lean();

        if (!record) {
            return sendResponse(res, 404, false, 'No account deletion request found for this reference ticket ID.');
        }

        return sendResponse(res, 200, true, 'Deletion request status fetched successfully.', {
            ticketId: record.ticketId,
            status: record.status,
            source: record.source || 'web',
            verificationMethod: record.verificationMethod || 'email_otp',
            maskedUserId: maskIdentifier(record.yaroId),
            submittedAt: record.createdAt,
            updatedAt: record.updatedAt,
        });
    } catch (error: any) {
        await Logger('publicDeleteAccountStatus', error);
        return sendResponse(res, 500, false, 'Unable to check deletion request status right now.');
    }
});

export default router;
