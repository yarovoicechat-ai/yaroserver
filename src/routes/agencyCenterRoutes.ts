import { Router } from 'express';
import { verifyToken } from '../middlewares/authorize.middleware';
import {
    getAgencyCenter,
    updateAgencyName,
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
    removeHostFromAgencyAdmin,
    getJoinAgencyInfo,
    searchAgencyByUserId,
    requestJoinAgency,
    acceptAgencyInvitation,
    declineAgencyInvitation,
    requestChangeAgency,
    applyBecomeAgency
} from '../controllers/agencyCenterController';

const router = Router();

// Join Agency (for ALL users - Method 1 search/apply + Method 2 unique Host Code & invitations)
router.get('/join-info', verifyToken, getJoinAgencyInfo);
router.get('/search', verifyToken, searchAgencyByUserId);
router.post('/join-request', verifyToken, requestJoinAgency);
router.post('/change-request', verifyToken, requestChangeAgency);
router.post('/apply-become', verifyToken, applyBecomeAgency);

// Host Center (for host to see their agency number, name, logo)
router.get('/host-center', verifyToken, getHostCenter);

// Agency Center
router.get('/center', verifyToken, getAgencyCenter);
router.patch('/name', verifyToken, updateAgencyName);
router.post('/invite-host', verifyToken, inviteHostByAgency);

// Host Invitations and Applications
router.get('/invitations/my', verifyToken, getMyHostInvitations);
router.post('/invitations/:id/apply', verifyToken, submitHostApplication);
router.post('/invitations/:id/accept', verifyToken, acceptAgencyInvitation);
router.post('/invitations/:id/decline', verifyToken, declineAgencyInvitation);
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
