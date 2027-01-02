import { Response } from "express";
import { AuthRequest } from "../middlewares/authorize.middleware";
import { Gift } from "../models/gift.model";
import { User } from "../models/user.model";
import sendResponse from "../utils/reponse";
import { CoinsTransaction } from "../models/spentCoinModel";
import { CallStatus, TransactionType } from "../constants/user";
import mongoose from "mongoose";
import { getIO, getUserRoom } from "../sockets";
import { giftSettlement, GIFT_COMMISSION_PERCENT } from '../utils/giftSettlement';

// Get All Active Gifts (grouped by category for users)
export const getAllGifts = async (req: AuthRequest, res: Response) => {
    try {
        const gifts = await Gift.find({ isActive: true })
            .select({ __v: 0 })
            .sort({ cost: 1 })
            .lean();
        return sendResponse(res, 200, true, "Gifts fetched successfully", gifts);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

export const getGifts = getAllGifts;

// Send Gift (In-Call or Direct)
export const sendGift = async (req: AuthRequest, res: Response) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const { giftId, callId, count } = req.body;
        const senderId = req.user?.id;

        if (!giftId) {
            await session.abortTransaction();
            return sendResponse(res, 400, false, "giftId is required");
        }

        const qty = Math.max(1, Number(count) || 1);

        const giftDoc = await Gift.findById(giftId).session(session);
        if (!giftDoc || !giftDoc.isActive) {
            await session.abortTransaction();
            return sendResponse(res, 404, false, "Gift not found or inactive");
        }

        const totalCost = giftDoc.cost * qty;
        const sender = mongoose.Types.ObjectId.isValid(String(senderId))
            ? await User.findById(senderId).session(session)
            : await User.findOne({ $or: [{ userId: Number(senderId) || 0 }, { meethiId: String(senderId) }] }).session(session);

        if (!sender) {
            await session.abortTransaction();
            return sendResponse(res, 404, false, "Sender not found");
        }

        let receiverId: string | mongoose.Types.ObjectId | null = null;
        let callTransaction: any = null;
        let rawReceiverId = req.body.receiverId || req.body.receiver || req.body.recipientId || req.body.hostId;

        if (callId) {
            callTransaction = await CoinsTransaction.findById(callId).session(session);
            if (callTransaction) {
                receiverId = String(callTransaction.userId) === String(sender._id)
                    ? callTransaction.hostId
                    : callTransaction.userId;
            }
        }

        if (!receiverId && rawReceiverId) {
            receiverId = rawReceiverId;
        }

        if (!receiverId) {
            await session.abortTransaction();
            return sendResponse(res, 400, false, "Receiver not found for gift");
        }

        let receiver: any = null;
        if (mongoose.Types.ObjectId.isValid(String(receiverId))) {
            receiver = await User.findById(receiverId).session(session);
        }
        if (!receiver) {
            const numId = Number(receiverId);
            receiver = await User.findOne({
                $or: [
                    ...(isNaN(numId) ? [] : [{ userId: numId }]),
                    { meethiId: String(receiverId) }
                ]
            }).session(session);
        }

        if (!receiver) {
            await session.abortTransaction();
            return sendResponse(res, 404, false, "Gift recipient not found");
        }

        const realReceiverId = receiver._id;

        const giftCommissionPercent = GIFT_COMMISSION_PERCENT;
        const hostEarning = giftSettlement(totalCost).receiverBeans;
        const platformCommission = Math.max(0, totalCost - hostEarning);

        // Spend purchased Coins only; earned Beans cannot fund a gift.
        const debitedSender = await User.findOneAndUpdate(
            { _id: sender._id, diamonds: { $gte: totalCost } },
            { $inc: { diamonds: -totalCost } },
            { session, new: true }
        );
        if (!debitedSender) {
            await session.abortTransaction();
            return sendResponse(
                res,
                400,
                false,
                "INSUFFICIENT_DIAMONDS: Insufficient balance to send this gift",
                { code: 'INSUFFICIENT_DIAMONDS', errorCode: 'INSUFFICIENT_DIAMONDS' }
            );
        }

        const updatedSender = await User.findById(sender._id).session(session) as any;
        let updatedReceiver: any = null;
        if (hostEarning > 0) {
            updatedReceiver = await User.findByIdAndUpdate(
                realReceiverId,
                { $inc: { coins: hostEarning } },
                { session, new: true }
            );
        } else {
            updatedReceiver = await User.findById(realReceiverId).session(session);
        }

        // Record Transaction
        await CoinsTransaction.create([{
            userId: sender._id,
            hostId: realReceiverId,
            type: TransactionType.GIFT_SENT || 'gift_sent',
            coinsSpent: totalCost,
            hostEarning,
            status: CallStatus.ENDED,
            meta: { giftId: giftDoc._id, giftName: giftDoc.name, callId, count: qty, giftCommissionPercent, platformCommission }
        }], { session });

        await session.commitTransaction();

        const giftPayload = {
            callId: callId ? String(callId) : '',
            senderId: String(sender._id),
            senderUserId: sender.userId,
            receiverId: String(realReceiverId),
            receiverUserId: receiver.userId,
            giftId: String(giftDoc._id),
            name: giftDoc.name,
            icon: giftDoc.icon,
            animationUrl: giftDoc.animationUrl || '',
            mediaType: giftDoc.mediaType || 'image',
            count: qty,
            totalCost,
            hostEarning,
            giftCommissionPercent,
        };

        const io = getIO();
        const receiverRooms = [
            `user:${realReceiverId}`,
            ...(receiver.userId ? [`user:${receiver.userId}`] : []),
            ...(receiver.meethiId ? [`user:${receiver.meethiId}`] : [])
        ];
        const senderRooms = [
            `user:${sender._id}`,
            ...(sender.userId ? [`user:${sender.userId}`] : []),
            ...(sender.meethiId ? [`user:${sender.meethiId}`] : [])
        ];

        receiverRooms.forEach(room => io.to(room).emit('giftReceived', giftPayload));
        senderRooms.forEach(room => io.to(room).emit('giftReceived', giftPayload));
        if (callId) {
            io.to(`call:${callId}`).emit('giftReceived', giftPayload);
        }

        // Emit real-time updated balance to Sender
        const activeSender = updatedSender || sender;
        const senderBalPayload = {
            userId: String(sender._id),
            coins: Number(activeSender.coins || 0),
            diamonds: Number(activeSender.diamonds || 0),
            totalBalance: Number(activeSender.coins || 0) + Number(activeSender.diamonds || 0),
        };
        senderRooms.forEach(room => io.to(room).emit('balanceUpdated', senderBalPayload));

        // Emit real-time updated balance to Receiver (Host gets Coins)
        if (updatedReceiver) {
            const receiverBalPayload = {
                userId: String(realReceiverId),
                coins: Number(updatedReceiver.coins || 0),
                diamonds: Number(updatedReceiver.diamonds || 0),
                totalBalance: Number(updatedReceiver.coins || 0) + Number(updatedReceiver.diamonds || 0),
            };
            receiverRooms.forEach(room => io.to(room).emit('balanceUpdated', receiverBalPayload));
        }

        return sendResponse(res, 200, true, "Gift sent successfully", {
            newBalance: Number(activeSender.coins || 0) + Number(activeSender.diamonds || 0),
            diamonds: Number(activeSender.diamonds || 0),
            coins: Number(activeSender.coins || 0),
            hostEarnedCoins: hostEarning,
            totalBalance: Number(sender.coins || 0) + Number(sender.diamonds || 0),
            giftName: giftDoc.name,
            ...giftPayload,
        });
    } catch (error: any) {
        if (session.inTransaction()) {
            await session.abortTransaction();
        }
        return sendResponse(res, 500, false, error.message);
    } finally {
        session.endSession();
    }
};

// Admin: Add Gift
export const createGift = async (req: AuthRequest, res: Response) => {
    try {
        const {
            name,
            icon,
            animationUrl,
            mediaType,
            cost,
            price,
            diamond,
            diamonds,
            category,
            relationType,
            rarity,
            animationType,
            duration,
            sound,
            isHot,
            isNewItem,
            isVipOnly,
            comboEnabled,
            sortOrder,
            isActive
        } = req.body;
        const diamondVal = Number(price ?? cost ?? diamond ?? diamonds ?? 0);
        const giftDoc = await Gift.create({
            name,
            icon,
            animationUrl: animationUrl || '',
            mediaType: mediaType || 'image',
            cost: diamondVal,
            price: diamondVal,
            category: category || 'Popular',
            relationType: ['none', 'cp', 'bestfriend', 'brother_sister'].includes(String(relationType || ''))
                ? String(relationType)
                : 'none',
            rarity: rarity || 'common',
            animationType: animationType || 'NORMAL',
            duration: duration ? Number(duration) : 2500,
            sound: sound || '',
            isHot: Boolean(isHot),
            isNewItem: Boolean(isNewItem),
            isVipOnly: Boolean(isVipOnly),
            comboEnabled: comboEnabled !== undefined ? Boolean(comboEnabled) : true,
            sortOrder: sortOrder ? Number(sortOrder) : 0,
            isActive: isActive !== undefined ? Boolean(isActive) : true
        });
        try {
            getIO().emit("giftCatalogUpdated", { action: "create", gift: giftDoc });
        } catch (e) { }
        return sendResponse(res, 201, true, "Gift created successfully", giftDoc);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// Admin: Get All Gifts (including inactive) — supports optional safe pagination (?page=1&limit=50)
export const getAllGiftsAdmin = async (req: AuthRequest, res: Response) => {
    try {
        const rawLimit = Number(req.query.limit);
        const hasPagination = Number.isFinite(rawLimit) && rawLimit > 0;
        const limit = hasPagination ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 0;
        const page = Math.max(1, Math.floor(Number(req.query.page) || 1));

        let query = Gift.find().select({ __v: 0 }).sort({ createdAt: -1 });
        if (hasPagination) {
            query = query.skip((page - 1) * limit).limit(limit);
        }
        const gifts = await query.lean();
        return sendResponse(res, 200, true, "All gifts fetched", gifts);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// Admin: Toggle gift active/inactive
export const toggleGiftActive = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const { isActive } = req.body;
        const giftDoc = await Gift.findByIdAndUpdate(id, { isActive }, { new: true });
        if (!giftDoc) return sendResponse(res, 404, false, "Gift not found");
        try {
            getIO().emit("giftCatalogUpdated", { action: "toggle", giftId: id, isActive });
        } catch (e) { }
        return sendResponse(res, 200, true, `Gift ${isActive ? 'enabled' : 'disabled'}`, giftDoc);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// Admin: Update Gift details
export const updateGift = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const updateData: any = { ...req.body };
        if (req.body.price !== undefined || req.body.cost !== undefined || req.body.diamond !== undefined || req.body.diamonds !== undefined) {
            const diamondVal = Number(req.body.price ?? req.body.cost ?? req.body.diamond ?? req.body.diamonds);
            updateData.cost = diamondVal;
            updateData.price = diamondVal;
        }

        const updated = await Gift.findByIdAndUpdate(
            id,
            updateData,
            { new: true, runValidators: true }
        );

        if (!updated) return sendResponse(res, 404, false, "Gift not found");
        try {
            getIO().emit("giftCatalogUpdated", { action: "update", gift: updated });
        } catch (e) { }
        return sendResponse(res, 200, true, "Gift updated successfully", updated);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// Admin: Delete Gift (hard delete)
export const deleteGift = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const giftDoc = await Gift.findByIdAndDelete(id);
        if (!giftDoc) return sendResponse(res, 404, false, "Gift not found");
        try {
            getIO().emit("giftCatalogUpdated", { action: "delete", giftId: id });
        } catch (e) { }
        return sendResponse(res, 200, true, "Gift deleted successfully");
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};
