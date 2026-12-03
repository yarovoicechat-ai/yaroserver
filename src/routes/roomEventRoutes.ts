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
import {
    getEventVolunteerStatus,
    claimEventVolunteerTask,
} from '../controllers/eventVolunteerController';

const router = Router();

// Become the Event Volunteer (Creator-only task progress & reward claim)
router.get('/volunteer', verifyToken, getEventVolunteerStatus);
router.post('/volunteer/:taskId/claim', verifyToken, claimEventVolunteerTask);

// Public/authenticated view of events
router.get('/all', verifyToken, getAllUpcomingEvents);
router.get('/my-rooms', verifyToken, getMyManagedRooms);
router.get('/room/:roomId', verifyToken, getRoomEvents);
router.get('/subscribed', verifyToken, getUserSubscribedEvents);

// Event actions (Owner & Room Admin only — 50 Coins)
router.post('/', verifyToken, createRoomEvent);
router.post('/:eventId/subscribe', verifyToken, toggleSubscribeEvent);

export default router;
