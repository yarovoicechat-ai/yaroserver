import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { RoomEvent } from '../models/roomEvent.model';
import { Room } from '../models/room.model';
import { createNotification } from './notificationController';
import sendResponse from '../utils/reponse';
import { getIO } from '../sockets';

/**
 * Create a new Room Event (Owner or Room Admin only)
 * POST /api/room-events
 */
export const createRoomEvent = async (req: AuthRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) {
            return sendResponse(res, 401, false, "Unauthorized");
        }

        const { roomId, title, description, imageUrl, startAt, endAt } = req.body;
        if (!roomId || !title || !startAt) {
            return sendResponse(res, 400, false, "Room ID, title, and start time are required");
        }

        // Verify room and permission
        const room = await Room.findById(roomId);
        if (!room) {
            return sendResponse(res, 404, false, "Room not found");
        }

        const isOwner = String(room.ownerId) === String(user._id);
        const isAdmin = ['owner', 'operator', 'superAdmin', 'admin'].includes(user.role);
        // Also check if user is room admin/manager
        const isRoomAdmin = isOwner || isAdmin || (user.isGlobalRoomManager === true);

        if (!isRoomAdmin) {
            return sendResponse(res, 403, false, "Only room owner or admin can create events");
        }

        const event = await RoomEvent.create({
            roomId: room._id,
            channelName: room.channelName || '',
            title: title.trim(),
            description: (description || '').trim(),
            imageUrl: imageUrl || room.coverImage || '',
            startAt: new Date(startAt),
            endAt: endAt ? new Date(endAt) : new Date(new Date(startAt).getTime() + 2 * 3600000), // Default 2 hours
            createdBy: user._id,
            subscribers: [user._id],
            status: 'upcoming'
        });

        // Broadcast to the voice room via socket
        try {
            getIO().to(room.channelName).emit('room:event_created', {
                event: {
                    _id: event._id,
                    title: event.title,
                    description: event.description,
                    imageUrl: event.imageUrl,
                    startAt: event.startAt,
                    endAt: event.endAt,
                    subscribersCount: event.subscribers.length,
                    status: event.status
                }
            });
        } catch (e) {
            console.warn("Socket broadcast error for room event", e);
        }

        return sendResponse(res, 201, true, "Event created successfully", { event });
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

        const events = await RoomEvent.find({
            roomId,
            status: { $in: ['upcoming', 'live'] }
        })
        .populate('createdBy', 'userId name userName image')
        .sort({ startAt: 1 })
        .limit(20)
        .lean();

        const formatted = events.map(ev => ({
            ...ev,
            subscribersCount: ev.subscribers?.length || 0,
            isSubscribed: currentUserId ? ev.subscribers?.some(id => String(id) === String(currentUserId)) : false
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
        const index = event.subscribers.findIndex(id => String(id) === String(user._id));
        let isSubscribed = false;

        if (index > -1) {
            // Unsubscribe
            event.subscribers.splice(index, 1);
            isSubscribed = false;
        } else {
            // Subscribe
            event.subscribers.push(userObjId);
            isSubscribed = true;

            // Send instant confirmation notification
            await createNotification(
                String(user._id),
                `Subscribed: ${event.title}`,
                `You will receive a reminder when ${event.title} starts!`,
                'event',
                { eventId: event._id, roomId: event.roomId, startAt: event.startAt }
            );
        }

        await event.save();

        return sendResponse(res, 200, true, isSubscribed ? "Subscribed to event" : "Unsubscribed from event", {
            isSubscribed,
            subscribersCount: event.subscribers.length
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
            status: { $in: ['upcoming', 'live'] }
        })
        .populate('roomId', 'title channelName coverImage')
        .populate('createdBy', 'userId name userName image')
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
            status: { $in: ['upcoming', 'live'] }
        })
        .populate('roomId', 'title channelName coverImage')
        .populate('createdBy', 'userId name userName image')
        .sort({ startAt: 1 })
        .limit(30)
        .lean();

        const formatted = events.map(ev => ({
            ...ev,
            subscribersCount: ev.subscribers?.length || 0,
            isSubscribed: currentUserId ? ev.subscribers?.some(id => String(id) === String(currentUserId)) : false
        }));

        return sendResponse(res, 200, true, "Events retrieved", { events: formatted });
    } catch (error: any) {
        console.error("Error fetching all events:", error);
        return sendResponse(res, 500, false, error.message || "Failed to fetch events");
    }
};
