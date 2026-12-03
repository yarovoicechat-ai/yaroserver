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

const findRoomFlexible = async (rawRoomId: string) => {
    const clean = String(rawRoomId || '').trim();
    if (!clean) return null;
    if (mongoose.Types.ObjectId.isValid(clean)) {
        const byId = await Room.findById(clean);
        if (byId) return byId;
    }
    const byChannel = await Room.findOne({
        $or: [
            { channelName: clean },
            { channelName: `room_${clean}` },
        ],
    });
    return byChannel;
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
        if (!roomId || !title || !startAt) {
            return sendResponse(res, 400, false, "Room ID, title, and start time are required");
        }

        const room = await findRoomFlexible(String(roomId));
        if (!room) {
            return sendResponse(res, 404, false, "Room not found");
        }

        const isOwner = String(room.ownerId) === String(user._id);
        const isListedRoomAdmin = Array.isArray((room as any).admins)
            && (room as any).admins.some((a: any) => String(a) === String(user._id));
        const isAdmin = ['owner', 'operator', 'superAdmin', 'admin'].includes(user.role);
        const isRoomAdmin = isOwner || isListedRoomAdmin || isAdmin || (user.isGlobalRoomManager === true);

        if (!isRoomAdmin) {
            return sendResponse(res, 403, false, "Only room owner or admin can create events");
        }

        // Atomic 50 Coins deduction (spending wallet is User.diamonds)
        const updatedUser = await User.findOneAndUpdate(
            { _id: user._id, diamonds: { $gte: EVENT_CREATE_COIN_FEE } },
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
            status: { $in: ['in_review', 'upcoming', 'live'] },
        })
            .populate('roomId', 'title channelName coverImage')
            .populate('createdBy', 'userId name userName image gender age')
            .populate('subscribers', 'userId name userName image gender age')
            .sort({ createdAt: -1 })
            .limit(20)
            .lean();

        const formatted = events.map((ev: any) => ({
            ...ev,
            subscribersCount: ev.subscribers?.length || 0,
            isSubscribed: currentUserId
                ? ev.subscribers?.some((sub: any) => String(sub?._id || sub) === String(currentUserId))
                : false,
        }));

        return sendResponse(res, 200, true, "Room events retrieved", { events: formatted });
    } catch (error: any) {
        console.error("Error fetching room events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch room events");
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
            .lean();

        return sendResponse(res, 200, true, "Subscribed events retrieved", { events });
    } catch (error: any) {
        console.error("Error fetching subscribed events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch subscribed events");
    }
};

/**
 * Global Upcoming Events for inbox / banner
 * GET /api/room-events/all
 */
export const getAllUpcomingEvents = async (req: AuthRequest, res: Response) => {
    try {
        const currentUserId = req.user?._id;
        const events = await RoomEvent.find({
            status: { $in: ['in_review', 'upcoming', 'live'] },
        })
            .populate('roomId', 'title channelName coverImage')
            .populate('createdBy', 'userId name userName image gender age')
            .populate('subscribers', 'userId name userName image gender age')
            .sort({ startAt: 1 })
            .limit(30)
            .lean();

        const formatted = events.map((ev: any) => ({
            ...ev,
            subscribersCount: ev.subscribers?.length || 0,
            isSubscribed: currentUserId
                ? ev.subscribers?.some((sub: any) => String(sub?._id || sub) === String(currentUserId))
                : false,
        }));

        return sendResponse(res, 200, true, "Events retrieved", { events: formatted });
    } catch (error: any) {
        console.error("Error fetching all events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch events");
    }
};
