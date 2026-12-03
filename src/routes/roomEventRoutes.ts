import { Router } from 'express';
import { verifyToken } from '../middlewares/authorize.middleware';
import {
    createRoomEvent,
    getRoomEvents,
    toggleSubscribeEvent,
    getUserSubscribedEvents,
    getAllUpcomingEvents,
    getMyManagedRooms,
} from '../controllers/roomEventController';

const router = Router();

// Public/authenticated view of events
router.get('/all', verifyToken, getAllUpcomingEvents);
router.get('/my-rooms', verifyToken, getMyManagedRooms);
router.get('/room/:roomId', verifyToken, getRoomEvents);
router.get('/subscribed', verifyToken, getUserSubscribedEvents);

// Event actions
router.post('/', verifyToken, createRoomEvent);
router.post('/:eventId/subscribe', verifyToken, toggleSubscribeEvent);

export default router;
