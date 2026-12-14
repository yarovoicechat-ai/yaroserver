import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { RoomEvent } from '../models/roomEvent.model';
import { Room } from '../models/room.model';
import { User } from '../models/user.model';
import { createNotification } from './notificationController';
import sendResponse from '../utils/reponse';
import { getIO } from '../sockets';

const EVENT_CREATE_COIN_FEE = 50;

/**
 * Record real-time coins sent inside a voice room during active Room Events.
 * Called automatically from GiftService.sendGift whenever a user sends gifts in a room.
 */
export const recordRoomEventGiftSending = async (
    rawRoomId: string,
    senderId: string | mongoose.Types.ObjectId,
    coinsAmount: number
): Promise<void> => {
    try {
        const cleanRoom = String(rawRoomId || '').trim();
        const amount = Math.max(0, Number(coinsAmount) || 0);
        if (!cleanRoom || amount <= 0 || !senderId) return;

        const room = await findRoomFlexible(cleanRoom);
        if (!room) return;

        const senderObjId = mongoose.Types.ObjectId.isValid(String(senderId))
            ? new mongoose.Types.ObjectId(String(senderId))
            : null;
        const now = new Date();

        // Match any active/live/in_review/upcoming event for this room whose end time hasn't passed
        const activeEvents = await RoomEvent.find({
            roomId: room._id,
            status: { $in: ['in_review', 'upcoming', 'live'] },
            $or: [{ endAt: { $exists: false } }, { endAt: null }, { endAt: { $gte: now } }],
        }).select('_id channelName totalCoinsSent');

        if (!activeEvents.length) return;

        const updateOp: any = { $inc: { totalCoinsSent: amount } };
        if (senderObjId) {
            updateOp.$addToSet = { uniqueSenders: senderObjId };
        }

        await RoomEvent.updateMany(
            { _id: { $in: activeEvents.map((e) => e._id) } },
            updateOp
        );

        try {
            const io = getIO();
            for (const ev of activeEvents) {
                io.to(room.channelName).emit('room:event_coins_updated', {
                    eventId: String(ev._id),
                    roomId: String(room._id),
                    totalCoinsSent: (ev.totalCoinsSent || 0) + amount,
                    addedCoins: amount,
                });
            }
        } catch (_) {}
    } catch (err: any) {
        console.warn('[RoomEvent] recordRoomEventGiftSending warning:', err?.message || err);
    }
};

const findRoomFlexible = async (rawRoomId: string, fallbackOwnerId?: any) => {
    const clean = String(rawRoomId || '').trim();
    const stripped = clean.replace(/^room_/, '');

    if (clean) {
        if (mongoose.Types.ObjectId.isValid(clean)) {
            const byId = await Room.findById(clean);
            if (byId) return byId;
        }

        const candidates = Array.from(new Set([clean, stripped, `room_${stripped}`].filter(Boolean)));
        const byField = await Room.findOne({
            $or: [
                { channelName: { $in: candidates } },
                { uniqueId: { $in: candidates } },
                { customDisplayId: { $in: candidates } },
                { legacyId: { $in: candidates } },
            ],
        });
        if (byField) return byField;

        // Also match if client passed owner's numeric userId / meethiId
        const ownerOr: any[] = [{ meethiId: stripped }];
        if (/^\d+$/.test(stripped)) {
            ownerOr.push({ userId: Number(stripped) });
            ownerOr.push({ userId: stripped });
        }
        const ownerUser = await User.findOne({ $or: ownerOr }).select('_id').lean();
        if (ownerUser) {
            const byOwner = await Room.findOne({ ownerId: ownerUser._id, isArchived: { $ne: true } })
                .sort({ updatedAt: -1 });
            if (byOwner) return byOwner;
        }
    }

    if (fallbackOwnerId && mongoose.Types.ObjectId.isValid(String(fallbackOwnerId))) {
        const ownRoom = await Room.findOne({ ownerId: fallbackOwnerId, isArchived: { $ne: true } })
            .sort({ updatedAt: -1 });
        if (ownRoom) return ownRoom;
    }

    return null;
};

/**
 * Get rooms managed/owned by the current user for Step 2 "Select room"
 * GET /api/room-events/my-rooms
 */
export const getMyManagedRooms = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) return sendResponse(res, 401, false, "Unauthorized");

        const rooms = await Room.find({
            $or: [
                { ownerId: user._id },
                { admins: user._id },
            ],
        })
            .select('_id title channelName coverImage ownerId')
            .sort({ updatedAt: -1 })
            .limit(20)
            .lean();

        return sendResponse(res, 200, true, "Managed rooms retrieved", { rooms });
    } catch (error: any) {
        console.error("Error fetching managed rooms:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch managed rooms");
    }
};

/**
 * Create a new Room Event (Owner or Room Admin only — 15 Diamonds fee)
 * POST /api/room-events
 */
export const createRoomEvent = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { roomId, title, description, tag, imageUrl, startAt, endAt } = req.body;
        if (!title || !startAt) {
            return sendResponse(res, 400, false, "Title and start time are required");
        }

        const actorObjectId = user._id || (user as any).id;
        const room = await findRoomFlexible(String(roomId || ''), actorObjectId);
        if (!room) {
            return sendResponse(res, 404, false, "Room not found");
        }

        const userIds = [
            String(user._id || ''),
            String((user as any).id || ''),
            String((user as any).userId || ''),
        ].filter(Boolean);

        const isOwner = userIds.includes(String(room.ownerId));
        const isListedRoomAdmin = Array.isArray((room as any).admins)
            && (room as any).admins.some((a: any) => userIds.includes(String(a?._id || a?.userId || a)));
        const isSystemAdmin = ['owner', 'operator', 'superadmin', 'super_admin', 'admin'].includes(
            String(user.role || '').toLowerCase()
        );

        // Also check dynamic room admins stored in Redis VoiceRoom state
        let isRedisRoomAdmin = false;
        if (!isOwner && !isListedRoomAdmin && !isSystemAdmin && !user.isGlobalRoomManager) {
            try {
                const { getVoiceRoomState } = await import('../sockets/voiceRoomSocket');
                const canonicalRoomKey = String(room.channelName || room._id).replace(/^room_/, '');
                const state = await getVoiceRoomState(canonicalRoomKey);
                if (state && Array.isArray(state.admins)) {
                    const stateAdmins = state.admins.map(String);
                    isRedisRoomAdmin = userIds.some((uid) => stateAdmins.includes(uid));
                }
            } catch (_) {}
        }

        const isRoomAdmin = isOwner || isListedRoomAdmin || isRedisRoomAdmin || isSystemAdmin || (user.isGlobalRoomManager === true);

        if (!isRoomAdmin) {
            return sendResponse(res, 403, false, "Only room owner or room admin can create events");
        }

        // Atomic 50 Coins deduction (spending wallet is User.diamonds)
        const updatedUser = await User.findOneAndUpdate(
            { _id: actorObjectId, diamonds: { $gte: EVENT_CREATE_COIN_FEE } },
            { $inc: { diamonds: -EVENT_CREATE_COIN_FEE } },
            { new: true }
        ).select('diamonds coins name userName image gender age');

        if (!updatedUser) {
            return sendResponse(
                res,
                400,
                false,
                `Insufficient balance. Creating an event requires ${EVENT_CREATE_COIN_FEE} Coins.`
            );
        }

        const parsedStart = new Date(startAt);
        const parsedEnd = endAt
            ? new Date(endAt)
            : new Date(parsedStart.getTime() + 2 * 3600000);

        const created = await RoomEvent.create({
            roomId: room._id,
            channelName: room.channelName || '',
            title: String(title).trim(),
            description: String(description || '').trim(),
            tag: String(tag || '').trim(),
            imageUrl: imageUrl || room.coverImage || '',
            coinFee: EVENT_CREATE_COIN_FEE,
            diamondFee: EVENT_CREATE_COIN_FEE,
            totalCoinsSent: 0,
            uniqueSenders: [],
            startAt: parsedStart,
            endAt: parsedEnd,
            createdBy: user._id,
            subscribers: [user._id],
            status: 'in_review',
        });

        const populated = await RoomEvent.findById(created._id)
            .populate('roomId', 'title channelName coverImage')
            .populate('createdBy', 'userId name userName image gender age')
            .populate('subscribers', 'userId name userName image gender age')
            .lean();

        const formattedEvent = {
            ...populated,
            subscribersCount: populated?.subscribers?.length || 1,
            isSubscribed: true,
        };

        // Broadcast to the voice room via socket
        try {
            getIO().to(room.channelName).emit('room:event_created', {
                event: formattedEvent,
            });
        } catch (e) {
            console.warn("Socket broadcast error for room event", e);
        }

        return sendResponse(res, 201, true, "Event created and submitted for review!", {
            event: formattedEvent,
            remainingDiamonds: updatedUser.diamonds,
        });
    } catch (error: any) {
        console.error("Error creating room event:", error);
        return sendResponse(res, 500, false, error.message || "Failed to create room event");
    }
};

/**
 * Get events for a room
 * GET /api/room-events/room/:roomId
 */
export const getRoomEvents = async (req: AuthRequest, res: Response) => {
    try {
        const { roomId } = req.params;
        const currentUserId = req.user?._id;

        const room = await findRoomFlexible(String(roomId));
        if (!room) {
            return sendResponse(res, 200, true, "Room events retrieved", { events: [] });
        }

        const events = await RoomEvent.find({
            roomId: room._id,
            status: { $in: ['in_review', 'upcoming', 'live', 'ended'] },
        })
            .populate('roomId', 'title channelName coverImage')
            .populate('createdBy', 'userId name userName image gender age')
            .populate('subscribers', 'userId name userName image gender age')
            .sort({ createdAt: -1 })
            .limit(20)
            .allowDiskUse(true)
            .lean();

        const visibleEvents = events.filter((ev: any) => {
            if (ev.status !== 'in_review') return true;
            if (!currentUserId) return false;
            return String(ev.createdBy?._id || ev.createdBy) === String(currentUserId);
        });

        const nowMs = Date.now();
        const formatted = visibleEvents.map((ev: any) => {
            const startMs = ev.startAt ? new Date(ev.startAt).getTime() : 0;
            const endMs = ev.endAt ? new Date(ev.endAt).getTime() : 0;
            let effectiveStatus = ev.status;
            if (ev.status === 'upcoming' || ev.status === 'live') {
                if (endMs && nowMs > endMs) {
                    effectiveStatus = 'ended';
                } else if (startMs && nowMs >= startMs) {
                    effectiveStatus = 'live';
                }
            }
            return {
                ...ev,
                status: effectiveStatus,
                subscribersCount: ev.subscribers?.length || 0,
                isSubscribed: currentUserId
                    ? ev.subscribers?.some((sub: any) => String(sub?._id || sub) === String(currentUserId))
                    : false,
            };
        });

        return sendResponse(res, 200, true, "Room events retrieved", { events: formatted });
    } catch (error: any) {
        console.error("Error fetching room events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch room events");
    }
};

// ============================================================================
// ADMIN PANEL: REVIEW ROOM EVENTS (ACCEPT / REJECT + YARO OFFICIAL NOTICE)
// ============================================================================

const canReviewRoomEvents = (user: any) =>
    ['owner', 'operator', 'superadmin', 'super_admin', 'admin'].includes(String(user?.role || '').toLowerCase());

/**
 * List all user-created Room Events for Admin / Management Panel review
 * GET /api/admin/room-events
 */
export const adminGetRoomEvents = async (req: AuthRequest, res: Response) => {
    try {
        if (!canReviewRoomEvents(req.user)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const statusFilter = String(req.query.status || '').trim();
        const query: any = {};
        if (statusFilter && statusFilter !== 'all') {
            query.status = statusFilter;
        }

        const events = await RoomEvent.find(query)
            .populate('roomId', 'title channelName coverImage uniqueId')
            .populate('createdBy', 'userId name userName image')
            .populate('reviewedBy', 'name userId role')
            .sort({ createdAt: -1 })
            .limit(100)
            .allowDiskUse(true)
            .lean();

        const nowMs = Date.now();
        const formatted = events.map((ev: any) => {
            const startMs = ev.startAt ? new Date(ev.startAt).getTime() : 0;
            const endMs = ev.endAt ? new Date(ev.endAt).getTime() : 0;
            let liveStatus = ev.status;
            if (ev.status === 'upcoming' || ev.status === 'live') {
                if (endMs && nowMs > endMs) liveStatus = 'ended';
                else if (startMs && nowMs >= startMs) liveStatus = 'live';
            }
            return {
                ...ev,
                effectiveStatus: liveStatus,
                subscribersCount: Array.isArray(ev.subscribers) ? ev.subscribers.length : 0,
            };
        });

        return sendResponse(res, 200, true, 'Room events fetched for review', formatted);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to load room events');
    }
};

/**
 * Approve a Room Event -> becomes Live / Upcoming and sends notification to Yaro Official
 * POST /api/admin/room-events/:id/approve
 */
export const adminApproveRoomEvent = async (req: AuthRequest, res: Response) => {
    try {
        if (!canReviewRoomEvents(req.user)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const event = await RoomEvent.findById(req.params.id);
        if (!event) return sendResponse(res, 404, false, 'Room event not found');

        const now = new Date();
        const goLiveNow = req.body?.goLiveNow !== false;
        const startMs = event.startAt ? new Date(event.startAt).getTime() : now.getTime();
        const newStatus: 'live' | 'upcoming' = goLiveNow || now.getTime() >= startMs ? 'live' : 'upcoming';

        event.status = newStatus;
        event.rejectionReason = '';
        event.reviewedBy = (req.user?._id || (req.user as any)?.id) as any;
        event.reviewedAt = now;
        await event.save();

        // Notify event creator in "Yaro Official"
        const roomChannel = String(event.channelName || event.roomId || '');
        await createNotification(
            String(event.createdBy),
            `🎉 Event Approved: ${event.title}`,
            `Congratulations! Your room event "${event.title}" has been approved by Yaro Official and is now ${newStatus === 'live' ? 'LIVE!' : 'scheduled & visible.'}`,
            'official',
            {
                action: 'open_room',
                roomId: roomChannel,
                eventId: String(event._id),
                eventStatus: newStatus,
                imageUrl: event.imageUrl || '',
            }
        );

        try {
            if (event.channelName) {
                getIO().to(event.channelName).emit('room:event_updated', {
                    eventId: String(event._id),
                    status: newStatus,
                });
            }
        } catch (_) {}

        return sendResponse(res, 200, true, `Event approved (${newStatus}) and Yaro Official notification sent!`, event);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to approve room event');
    }
};

/**
 * Update Room Event cover image / details from Management Panel
 * PATCH /api/admin/room-events/:id
 */
export const adminUpdateRoomEvent = async (req: AuthRequest, res: Response) => {
    try {
        if (!canReviewRoomEvents(req.user)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const event = await RoomEvent.findById(req.params.id);
        if (!event) return sendResponse(res, 404, false, 'Room event not found');

        const { imageUrl, title, description, tag } = req.body || {};
        if (imageUrl !== undefined) event.imageUrl = String(imageUrl || '').trim();
        if (title !== undefined && String(title).trim()) event.title = String(title).trim();
        if (description !== undefined) event.description = String(description || '').trim();
        if (tag !== undefined) event.tag = String(tag || '').trim();

        await event.save();
        try {
            if (event.channelName) {
                getIO().to(event.channelName).emit('room:event_updated', {
                    eventId: String(event._id),
                    imageUrl: event.imageUrl,
                    status: event.status,
                });
            }
        } catch (_) {}

        return sendResponse(res, 200, true, 'Room event updated successfully', event);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to update room event');
    }
};

/**
 * Reject a Room Event -> marks rejected and sends notification to Yaro Official
 * POST /api/admin/room-events/:id/reject
 */
export const adminRejectRoomEvent = async (req: AuthRequest, res: Response) => {
    try {
        if (!canReviewRoomEvents(req.user)) {
            return sendResponse(res, 403, false, 'Admin access required');
        }
        const event = await RoomEvent.findById(req.params.id);
        if (!event) return sendResponse(res, 404, false, 'Room event not found');

        const reason = String(req.body?.reason || 'Did not meet official event guidelines').trim();
        event.status = 'rejected';
        event.rejectionReason = reason;
        event.reviewedBy = (req.user?._id || (req.user as any)?.id) as any;
        event.reviewedAt = new Date();
        await event.save();

        // Notify event creator in "Yaro Official"
        await createNotification(
            String(event.createdBy),
            `❌ Event Rejected: ${event.title}`,
            `Your room event "${event.title}" was rejected by Yaro Official. Reason: ${reason}`,
            'official',
            {
                action: 'open_event',
                roomId: String(event.channelName || event.roomId || ''),
                eventId: String(event._id),
                eventStatus: 'rejected',
                reason,
                imageUrl: event.imageUrl || '',
            }
        );

        try {
            if (event.channelName) {
                getIO().to(event.channelName).emit('room:event_updated', {
                    eventId: String(event._id),
                    status: 'rejected',
                });
            }
        } catch (_) {}

        return sendResponse(res, 200, true, 'Event rejected and Yaro Official notification sent!', event);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to reject room event');
    }
};

/**
 * Toggle Subscribe to an Event
 * POST /api/room-events/:eventId/subscribe
 */
export const toggleSubscribeEvent = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { eventId } = req.params;
        const event = await RoomEvent.findById(eventId);
        if (!event) {
            return sendResponse(res, 404, false, "Event not found");
        }

        const userObjId = new mongoose.Types.ObjectId(user._id);
        const index = event.subscribers.findIndex((id) => String(id) === String(user._id));
        let isSubscribed = false;

        if (index > -1) {
            event.subscribers.splice(index, 1);
            isSubscribed = false;
        } else {
            event.subscribers.push(userObjId);
            isSubscribed = true;

            await createNotification(
                String(user._id),
                `Subscribed: ${event.title}`,
                `You will receive a reminder when ${event.title} starts!`,
                'event',
                { eventId: event._id, roomId: event.roomId, startAt: event.startAt }
            );
        }

        await event.save();

        const populated = await RoomEvent.findById(event._id)
            .populate('subscribers', 'userId name userName image gender age')
            .lean();

        return sendResponse(res, 200, true, isSubscribed ? "Subscribed to event" : "Unsubscribed from event", {
            isSubscribed,
            subscribersCount: event.subscribers.length,
            subscribers: populated?.subscribers || [],
        });
    } catch (error: any) {
        console.error("Error subscribing to event:", error);
        return sendResponse(res, 500, false, error.message || "Failed to update subscription");
    }
};

/**
 * Get Subscribed Events for the current user (Inbox / Event screen)
 * GET /api/room-events/subscribed
 */
export const getUserSubscribedEvents = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const events = await RoomEvent.find({
            subscribers: user._id,
            status: { $in: ['in_review', 'upcoming', 'live'] },
        })
            .populate('roomId', 'title channelName coverImage')
            .populate('createdBy', 'userId name userName image gender age')
            .populate('subscribers', 'userId name userName image gender age')
            .sort({ startAt: 1 })
            .allowDiskUse(true)
            .lean();

        return sendResponse(res, 200, true, "Subscribed events retrieved", { events });
    } catch (error: any) {
        console.error("Error fetching subscribed events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch subscribed events");
    }
};

/**
 * Global Upcoming Events for inbox / banner
 * Note: User-created RoomEvents belong ONLY in that room's Fan Club Event sheet,
 * not broadcast globally across other rooms or global lists.
 * GET /api/room-events/all
 */
export const getAllUpcomingEvents = async (req: AuthRequest, res: Response) => {
    try {
        return sendResponse(res, 200, true, "Events retrieved", { events: [] });
    } catch (error: any) {
        console.error("Error fetching all events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch events");
    }
};
