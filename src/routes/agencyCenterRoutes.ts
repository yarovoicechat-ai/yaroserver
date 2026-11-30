import { Router } from 'express';
import { verifyToken } from '../middlewares/authorize.middleware';
import {
    getAgencyCenter,
    inviteHostByAgency,
    getMyHostInvitations,
    submitHostApplication,
    approveHostByAgency,
    rejectHostByAgency,
    getHostCenter,
    applyAgencyWithDocuments,
    banAgencyAdmin,
    deleteAgencyAdmin,
    banHostAdmin,
    removeHostFromAgencyAdmin
} from '../controllers/agencyCenterController';

const router = Router();

// Host Center (for host to see their agency number, name, logo)
router.get('/host-center', verifyToken, getHostCenter);

// Agency Center
router.get('/center', verifyToken, getAgencyCenter);
router.post('/invite-host', verifyToken, inviteHostByAgency);

// Host Invitations and Applications
router.get('/invitations/my', verifyToken, getMyHostInvitations);
router.post('/invitations/:id/apply', verifyToken, submitHostApplication);
router.post('/invitations/:id/approve', verifyToken, approveHostByAgency);
router.post('/invitations/:id/reject', verifyToken, rejectHostByAgency);

// BD / Agency Application with documents
router.post('/apply-bd', verifyToken, applyAgencyWithDocuments);

// Admin Management Actions
router.patch('/admin/agencies/:id/ban', verifyToken, banAgencyAdmin);
router.delete('/admin/agencies/:id', verifyToken, deleteAgencyAdmin);
router.post('/admin/hosts/:id/ban', verifyToken, banHostAdmin);
router.post('/admin/hosts/:id/remove', verifyToken, removeHostFromAgencyAdmin);

export default router;
