import { Response } from 'express';
import mongoose from 'mongoose';
import { User } from '../models/user.model';
import { StoreItem } from '../models/storeItem.model';
import { VipId } from '../models/vipId.model';
import Notification from '../models/notification.model';
import { AuditLog } from '../models/auditLog.model';
import { SystemBroadcast } from '../models/systemBroadcast.model';
import sendResponse from '../utils/reponse';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { getIO, getUserRoom } from '../sockets';
import { sendPushNotification } from '../utils/pushNotification';
import {
  ALL_PLATFORM_ROLES,
  AudienceSelection,
  buildAudienceQuery,
} from '../utils/audienceResolver';
import {
  buildCanonicalAsset,
  normalizeStoreCategory,
  syncStoreVipPackage,
} from './storeController';

const MESSAGE_BATCH_SIZE = 500;
const ASSET_BATCH_SIZE = 200;

interface BulkAssetRequestItem {
  assetId?: string;
  assetQuery?: string;
  durationDays?: number;
  autoEquip?: boolean;
}

/**
 * POST /api/admin/broadcast/preview
 * Preview exact audience size, role breakdown, FCM-ready count, and sample recipients
 */
export const previewBroadcastAudience = async (req: AuthRequest, res: Response) => {
  try {
    const selection: AudienceSelection = {
      targetType: req.body?.targetType,
      roles: req.body?.roles,
      userIds: req.body?.userIds,
      filters: req.body?.filters,
    };

    const resolved = buildAudienceQuery(selection);

    const [totalCount, fcmReadyCount, onlineCount, roleAgg, sampleUsers] = await Promise.all([
      User.countDocuments(resolved.query),
      User.countDocuments({
        $and: [resolved.query, { fcmToken: { $exists: true, $nin: ['', null] } }],
      }),
      User.countDocuments({
        $and: [resolved.query, { isOnline: true }],
      }),
      User.aggregate([
        { $match: resolved.query },
        { $group: { _id: '$role', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      User.find(resolved.query)
        .select('_id userId name role image isOnline')
        .sort({ lastActiveAt: -1 })
        .limit(6)
        .lean(),
    ]);

    const roleBreakdown = roleAgg.map((row: any) => {
      const roleKey = String(row._id || 'user');
      const roleMeta = ALL_PLATFORM_ROLES.find((r) => r.value === roleKey);
      return {
        role: roleKey,
        label: roleMeta?.label || roleKey,
        count: Number(row.count || 0),
      };
    });

    return sendResponse(res, 200, true, 'Audience preview computed', {
      targetType: resolved.targetType,
      targetRoles: resolved.normalizedRoles,
      targetLabel: resolved.label,
      totalCount,
      fcmReadyCount,
      onlineCount,
      roleBreakdown,
      sampleUsers,
      availableRoles: ALL_PLATFORM_ROLES,
    });
  } catch (error: any) {
    console.error('previewBroadcastAudience error:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to preview audience');
  }
};

/**
 * POST /api/admin/broadcast/send-message
 * Bulk send System Message / Announcement + FCM Push Notification to any audience/roles
 */
export const sendBulkSystemMessage = async (req: AuthRequest, res: Response) => {
  try {
    const adminUser = req.user;
    const {
      title,
      message,
      content,
      notificationType = 'system',
      targetType = 'all_everyone',
      roles = [],
      userIds = [],
      filters = {},
      sendInApp = true,
      sendPush = true,
    } = req.body || {};

    const cleanTitle = String(title || '').trim();
    const cleanMessage = String(message || content || '').trim();
    if (!cleanTitle || !cleanMessage) {
      return sendResponse(res, 400, false, 'Title and message content are required');
    }

    if (!sendInApp && !sendPush) {
      return sendResponse(res, 400, false, 'Select at least one delivery channel (In-App or Push)');
    }

    const allowedNotifTypes = ['system', 'promo', 'event'];
    const safeNotifType = (allowedNotifTypes.includes(String(notificationType).toLowerCase())
      ? String(notificationType).toLowerCase()
      : 'system') as 'system' | 'promo' | 'event';

    const resolved = buildAudienceQuery({ targetType, roles, userIds, filters });

    const totalTargeted = await User.countDocuments(resolved.query);
    if (totalTargeted === 0) {
      return sendResponse(res, 404, false, `No matching recipients found for "${resolved.label}"`);
    }

    const broadcast = await SystemBroadcast.create({
      kind: 'message',
      title: cleanTitle,
      message: cleanMessage,
      notificationType: safeNotifType,
      targetType: resolved.targetType,
      targetRoles: resolved.normalizedRoles,
      targetLabel: resolved.label,
      filters: {
        excludeBanned: filters?.excludeBanned !== false,
        excludeFake: filters?.excludeFake !== false,
        onlineOnly: Boolean(filters?.onlineOnly),
      },
      sendInApp: Boolean(sendInApp),
      sendPush: Boolean(sendPush),
      assets: [],
      stats: {
        totalTargeted,
        deliveredInApp: 0,
        pushAttempted: 0,
        pushSuccess: 0,
        pushFailed: 0,
        assetsGranted: 0,
        failedCount: 0,
      },
      status: 'processing',
      sentBy: adminUser?.id && mongoose.Types.ObjectId.isValid(String(adminUser.id))
        ? new mongoose.Types.ObjectId(String(adminUser.id))
        : undefined,
      sentByName: adminUser?.name || 'Admin',
      sentByRole: adminUser?.role || 'owner',
    });

    let io: ReturnType<typeof getIO> | undefined;
    try {
      io = getIO();
    } catch {
      io = undefined;
    }

    let deliveredInApp = 0;
    let pushAttempted = 0;
    let pushSuccess = 0;
    let pushFailed = 0;
    let failedCount = 0;

    const cursor = User.find(resolved.query)
      .select('_id fcmToken')
      .lean()
      .cursor({ batchSize: MESSAGE_BATCH_SIZE });

    let batch: Array<{ _id: any; fcmToken?: string }> = [];

    const flushMessageBatch = async (usersBatch: Array<{ _id: any; fcmToken?: string }>) => {
      if (!usersBatch.length) return;
      const sentAtIso = new Date().toISOString();

      if (sendInApp) {
        const docs = usersBatch.map((u) => ({
          userId: u._id,
          title: cleanTitle,
          message: cleanMessage,
          type: safeNotifType,
          data: {
            broadcastId: String(broadcast._id),
            targetType: resolved.targetType,
            targetRoles: resolved.normalizedRoles,
            action: 'open_system_messages',
            sentAt: sentAtIso,
          },
          isRead: false,
        }));

        try {
          await Notification.insertMany(docs, { ordered: false });
          deliveredInApp += docs.length;
        } catch (err: any) {
          console.error('Bulk notification insertMany batch error:', err?.message || err);
          failedCount += usersBatch.length;
        }

        if (io) {
          for (const u of usersBatch) {
            try {
              io.to(getUserRoom(String(u._id))).emit('notification:new', {
                title: cleanTitle,
                message: cleanMessage,
                type: safeNotifType,
                data: {
                  broadcastId: String(broadcast._id),
                  action: 'open_system_messages',
                },
                createdAt: sentAtIso,
              });
            } catch {
              // Ignore socket emit error for individual rooms
            }
          }
        }
      }

      if (sendPush) {
        const tokens = usersBatch
          .map((u) => String(u.fcmToken || '').trim())
          .filter(Boolean);
        if (tokens.length > 0) {
          pushAttempted += tokens.length;
          try {
            const pushRes = await sendPushNotification(tokens, {
              title: cleanTitle,
              body: cleanMessage,
              data: {
                type: safeNotifType,
                action: 'open_system_messages',
                broadcastId: String(broadcast._id),
              },
            });
            pushSuccess += Number(pushRes.successCount || 0);
            pushFailed += Number(pushRes.failureCount || 0);
          } catch (err: any) {
            console.warn('Bulk FCM batch error:', err?.message || err);
            pushFailed += tokens.length;
          }
        }
      }
    };

    try {
      for await (const userDoc of cursor) {
        batch.push(userDoc as any);
        if (batch.length >= MESSAGE_BATCH_SIZE) {
          await flushMessageBatch(batch);
          batch = [];
        }
      }
      if (batch.length > 0) {
        await flushMessageBatch(batch);
      }

      broadcast.stats = {
        totalTargeted,
        deliveredInApp,
        pushAttempted,
        pushSuccess,
        pushFailed,
        assetsGranted: 0,
        failedCount,
      };
      broadcast.status = 'completed';
      broadcast.completedAt = new Date();
      await broadcast.save();
    } catch (processingError: any) {
      broadcast.status = 'failed';
      broadcast.errorMessage = processingError?.message || 'Broadcast processing failed';
      broadcast.stats = {
        totalTargeted,
        deliveredInApp,
        pushAttempted,
        pushSuccess,
        pushFailed,
        assetsGranted: 0,
        failedCount: failedCount || totalTargeted,
      };
      await broadcast.save();
      throw processingError;
    }

    if (adminUser?.id && mongoose.Types.ObjectId.isValid(String(adminUser.id))) {
      await AuditLog.create({
        adminId: adminUser.id,
        action: 'BULK_SYSTEM_MESSAGE',
        target: resolved.targetType,
        details: `Dispatched "${cleanTitle}" (${safeNotifType}) to ${totalTargeted} recipients (${resolved.label}). In-App: ${deliveredInApp}, Push OK: ${pushSuccess}/${pushAttempted}`,
        newValue: {
          broadcastId: broadcast._id,
          title: cleanTitle,
          message: cleanMessage,
          targetType: resolved.targetType,
          targetRoles: resolved.normalizedRoles,
          stats: broadcast.stats,
        },
        ipAddress: req.ip || '127.0.0.1',
      }).catch((err) => console.warn('AuditLog BULK_SYSTEM_MESSAGE notice:', err.message));
    }

    return sendResponse(
      res,
      200,
      true,
      `Successfully sent "${cleanTitle}" to ${totalTargeted} recipients (${resolved.label})!`,
      {
        broadcast,
        stats: broadcast.stats,
      }
    );
  } catch (error: any) {
    console.error('sendBulkSystemMessage error:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to dispatch bulk message');
  }
};

/**
 * Helper to resolve a StoreItem document by _id, uniqueId, or name
 */
async function resolveStoreAsset(item: BulkAssetRequestItem): Promise<any | null> {
  const queryVal = String(item.assetId || item.assetQuery || '').trim();
  if (!queryVal) return null;

  const conditions: any[] = [
    { uniqueId: queryVal },
    { name: new RegExp(`^${queryVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
  ];
  if (mongoose.Types.ObjectId.isValid(queryVal)) {
    conditions.unshift({ _id: new mongoose.Types.ObjectId(queryVal) });
  }

  let asset: any = await StoreItem.findOne({ $or: conditions });
  if (!asset) {
    const vipAsset: any = await VipId.findOne({
      $or: [
        { slug: queryVal.toLowerCase() },
        { name: new RegExp(`^${queryVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      ],
    });
    if (vipAsset) {
      asset = await StoreItem.findOne({ name: vipAsset.name });
    }
  }
  return asset;
}

/**
 * POST /api/admin/broadcast/send-assets
 * Bulk grant 1 or multiple Store Assets (Frames, Entries, Badges, Bubbles, Themes, VIP, etc.)
 * to All Users, All Hosts, All Staff, or Any Selected Roles in one shot!
 */
export const sendBulkAssets = async (req: AuthRequest, res: Response) => {
  try {
    const adminUser = req.user;
    const {
      assets: rawAssets,
      assetId,
      assetQuery,
      durationDays = 30,
      autoEquip = true,
      title,
      message = '',
      targetType = 'all_everyone',
      roles = [],
      userIds = [],
      filters = {},
      sendInApp = true,
      sendPush = true,
    } = req.body || {};

    const requestedItems: BulkAssetRequestItem[] = Array.isArray(rawAssets) && rawAssets.length > 0
      ? rawAssets
      : assetId || assetQuery
        ? [{ assetId, assetQuery, durationDays, autoEquip }]
        : [];

    if (requestedItems.length === 0) {
      return sendResponse(res, 400, false, 'At least one asset must be selected');
    }

    if (requestedItems.length > 10) {
      return sendResponse(res, 400, false, 'You can grant up to 10 assets per bulk dispatch');
    }

    // 1. Resolve and validate all requested assets
    const resolvedAssets: Array<{
      asset: any;
      days: number;
      autoEquip: boolean;
      expiresAt: Date | null;
      vipPackage: any | null;
    }> = [];

    const purchasedAt = new Date();

    for (const item of requestedItems) {
      const asset = await resolveStoreAsset(item);
      if (!asset) {
        return sendResponse(
          res,
          404,
          false,
          `Asset "${item.assetId || item.assetQuery}" not found in store catalog`
        );
      }
      if (String(asset.category || '').trim() === 'Unique ID') {
        return sendResponse(
          res,
          400,
          false,
          `Unique ID "${asset.name}" cannot be bulk-granted because Unique IDs are exclusive 1-to-1 items.`
        );
      }

      const days = Math.max(0, Math.min(3650, Number(item.durationDays ?? durationDays ?? 30) || 0));
      const expiresAt = days > 0 ? new Date(purchasedAt.getTime() + days * 24 * 60 * 60 * 1000) : null;
      const vipPackage = ['VIP', 'King of Kings'].includes(String(asset.category || ''))
        ? await syncStoreVipPackage(asset)
        : null;

      resolvedAssets.push({
        asset,
        days,
        autoEquip: item.autoEquip !== undefined ? Boolean(item.autoEquip) : Boolean(autoEquip),
        expiresAt,
        vipPackage,
      });
    }

    // 2. Resolve audience
    const resolvedAudience = buildAudienceQuery({ targetType, roles, userIds, filters });
    const totalTargeted = await User.countDocuments(resolvedAudience.query);

    if (totalTargeted === 0) {
      return sendResponse(
        res,
        404,
        false,
        `No matching recipients found for "${resolvedAudience.label}"`
      );
    }

    // 3. Build notification copy
    const primaryAsset = resolvedAssets[0];
    const assetNamesSummary = resolvedAssets.map((r) => r.asset.name).join(', ');
    const validitySummary = primaryAsset.days > 0 ? `${primaryAsset.days} Days` : 'Permanent Lifetime';

    const notifTitle = String(title || '').trim()
      || (resolvedAssets.length === 1
        ? `🎁 New ${primaryAsset.asset.category} Received: ${primaryAsset.asset.name}`
        : `🎁 ${resolvedAssets.length} Special Rewards Received from Yaro!`);

    const notifMessage = String(message || '').trim()
      || (resolvedAssets.length === 1
        ? `🎁 Congratulations! You have received ${primaryAsset.asset.name} (${validitySummary}) from Admin. Tap View to equip in My Items.`
        : `🎁 Congratulations! Admin has sent you ${resolvedAssets.length} assets (${assetNamesSummary}). Open My Items to check them out!`);

    // 4. Create broadcast tracking record
    const broadcast = await SystemBroadcast.create({
      kind: 'asset',
      title: notifTitle,
      message: notifMessage,
      notificationType: 'system',
      targetType: resolvedAudience.targetType,
      targetRoles: resolvedAudience.normalizedRoles,
      targetLabel: resolvedAudience.label,
      filters: {
        excludeBanned: filters?.excludeBanned !== false,
        excludeFake: filters?.excludeFake !== false,
        onlineOnly: Boolean(filters?.onlineOnly),
      },
      sendInApp: Boolean(sendInApp),
      sendPush: Boolean(sendPush),
      assets: resolvedAssets.map((r) => ({
        assetId: r.asset._id,
        uniqueId: r.asset.uniqueId || '',
        assetName: r.asset.name,
        category: r.asset.category,
        imageUrl: r.asset.imageUrl || r.asset.image || '',
        durationDays: r.days,
        autoEquip: r.autoEquip,
      })),
      stats: {
        totalTargeted,
        deliveredInApp: 0,
        pushAttempted: 0,
        pushSuccess: 0,
        pushFailed: 0,
        assetsGranted: 0,
        failedCount: 0,
      },
      status: 'processing',
      sentBy: adminUser?.id && mongoose.Types.ObjectId.isValid(String(adminUser.id))
        ? new mongoose.Types.ObjectId(String(adminUser.id))
        : undefined,
      sentByName: adminUser?.name || 'Admin',
      sentByRole: adminUser?.role || 'owner',
    });

    // 5. Build reusable MongoDB update operations (inventory $push + optional $set equipped fields + $addToSet VIP)
    const grantedById = adminUser?.id && mongoose.Types.ObjectId.isValid(String(adminUser.id))
      ? new mongoose.Types.ObjectId(String(adminUser.id))
      : undefined;

    const grantKeyBase = `bulk-grant:${String(broadcast._id)}`;
    const inventoryEntries = resolvedAssets.map((r, idx) => ({
      itemId: r.asset._id,
      name: r.asset.name,
      category: r.asset.category,
      durationDays: r.days,
      purchasedAt,
      expiresAt: r.expiresAt,
      imageUrl: r.asset.imageUrl || r.asset.image || '',
      animationUrl: r.asset.animationUrl || '',
      metadata: r.asset.metadata || {},
      source: 'admin_grant',
      grantKey: `${grantKeyBase}:${idx}`,
      uniqueId: r.asset.uniqueId || '',
      message: notifMessage,
      grantedBy: grantedById,
    }));

    const setFields: Record<string, any> = {};
    const vipSlugsToAdd: string[] = [];

    for (const r of resolvedAssets) {
      const { asset, expiresAt, vipPackage } = r;

      if (vipPackage) {
        setFields.equippedVipId = vipPackage.slug;
        setFields.equippedVipExpiresAt = expiresAt;
        vipSlugsToAdd.push(vipPackage.slug);
      }

      if (r.autoEquip) {
        const cat = normalizeStoreCategory(asset.category);
        if (cat === 'Frames') {
          setFields.equippedFrame = asset.name;
          setFields.equippedFrameAsset = {
            name: asset.name,
            imageUrl: asset.imageUrl || asset.image || '',
            animationUrl: asset.animationUrl || '',
            previewColor: asset.previewColor || '#8B5CF6',
            expiresAt,
          };
        } else if (cat === 'Entrance') {
          setFields.equippedEntrance = asset.name;
          setFields.equippedEntranceAsset = buildCanonicalAsset(asset, expiresAt);
        } else if (cat === 'Entry') {
          setFields.equippedEntry = asset.name;
          setFields.equippedEntryAsset = {
            name: asset.name,
            imageUrl: asset.imageUrl || asset.image || '',
            animationUrl: asset.animationUrl || '',
            metadata: asset.metadata || {},
            expiresAt,
          };
        } else if (cat === 'Chat Bubble') {
          setFields.equippedChatBubble = asset.name;
          setFields.equippedChatBubbleAsset = {
            name: asset.name,
            textColor: asset.metadata?.textColor || '#FEF3C7',
            borderColor: asset.metadata?.borderColor || asset.previewColor || '#F59E0B',
            bgColors: asset.bgColors || ['#78350F', '#B45309', '#D97706'],
            previewColor: asset.previewColor || '#F59E0B',
            imageUrl: asset.imageUrl || asset.image || '',
            expiresAt,
          };
        } else if (cat === 'Badge') {
          const canonical = buildCanonicalAsset(asset, expiresAt);
          setFields.equippedBadge = asset.name;
          setFields.equippedBadgeAsset = canonical;
          setFields.equippedBadges = [canonical];
        } else if (cat === 'Tag') {
          setFields.equippedTag = asset.name;
          setFields.equippedTagAsset = buildCanonicalAsset(asset, expiresAt);
          setFields.equippedEntryTag = asset.metadata?.tagText || asset.badgeText || asset.name;
        } else if (cat === 'Mic Wave') {
          setFields.equippedMicWave = asset.name;
        } else if (cat === 'Tassel') {
          setFields.equippedTassel = asset.name;
          setFields.equippedTasselAsset = {
            name: asset.name,
            imageUrl: asset.imageUrl || asset.image || '',
            animationUrl: asset.animationUrl || '',
            expiresAt,
          };
        } else if (cat === 'Theme') {
          setFields.equippedRoomTheme = asset.name;
        }
      }
    }

    const userUpdateDoc: Record<string, any> = {
      $push: {
        storeInventory: { $each: inventoryEntries },
      },
    };
    if (Object.keys(setFields).length > 0) {
      userUpdateDoc.$set = setFields;
    }
    if (vipSlugsToAdd.length > 0) {
      userUpdateDoc.$addToSet = {
        ownedVipIds: { $each: vipSlugsToAdd },
      };
    }

    // 6. Execute batched updates + notifications + push
    let io: ReturnType<typeof getIO> | undefined;
    try {
      io = getIO();
    } catch {
      io = undefined;
    }

    let assetsGranted = 0;
    let deliveredInApp = 0;
    let pushAttempted = 0;
    let pushSuccess = 0;
    let pushFailed = 0;
    let failedCount = 0;

    const cursor = User.find(resolvedAudience.query)
      .select('_id fcmToken')
      .lean()
      .cursor({ batchSize: ASSET_BATCH_SIZE });

    let batch: Array<{ _id: any; fcmToken?: string }> = [];

    const flushAssetBatch = async (usersBatch: Array<{ _id: any; fcmToken?: string }>) => {
      if (!usersBatch.length) return;
      const ids = usersBatch.map((u) => u._id);

      try {
        const updateRes = await User.updateMany({ _id: { $in: ids } }, userUpdateDoc);
        const modifiedUsers = Number(updateRes.modifiedCount || updateRes.matchedCount || 0);
        assetsGranted += modifiedUsers * resolvedAssets.length;
      } catch (err: any) {
        console.error('Bulk asset User.updateMany batch error:', err?.message || err);
        failedCount += usersBatch.length;
        return;
      }

      const sentAtIso = new Date().toISOString();

      if (sendInApp) {
        const notifDocs = usersBatch.map((u) => ({
          userId: u._id,
          title: notifTitle,
          message: notifMessage,
          type: 'system' as const,
          data: {
            broadcastId: String(broadcast._id),
            action: 'MyItems',
            screen: 'MyItems',
            category: primaryAsset.asset.category,
            uniqueId: primaryAsset.asset.uniqueId || '',
            assetName: assetNamesSummary,
            assetImage: primaryAsset.asset.imageUrl || primaryAsset.asset.image || '',
            durationDays: primaryAsset.days,
            expiresAt: primaryAsset.expiresAt,
            assetCount: resolvedAssets.length,
            sentAt: sentAtIso,
          },
          isRead: false,
        }));

        try {
          await Notification.insertMany(notifDocs, { ordered: false });
          deliveredInApp += notifDocs.length;
        } catch (err: any) {
          console.warn('Bulk asset Notification.insertMany error:', err?.message || err);
        }

        if (io) {
          for (const u of usersBatch) {
            try {
              io.to(getUserRoom(String(u._id))).emit('notification:new', {
                title: notifTitle,
                message: notifMessage,
                type: 'system',
                data: {
                  action: 'MyItems',
                  screen: 'MyItems',
                  broadcastId: String(broadcast._id),
                },
                createdAt: sentAtIso,
              });
            } catch {
              // Ignore socket emit error
            }
          }
        }
      }

      if (sendPush) {
        const tokens = usersBatch
          .map((u) => String(u.fcmToken || '').trim())
          .filter(Boolean);
        if (tokens.length > 0) {
          pushAttempted += tokens.length;
          try {
            const pushRes = await sendPushNotification(tokens, {
              title: notifTitle,
              body: notifMessage,
              data: {
                type: 'system',
                action: 'open_system_messages',
                screen: 'MyItems',
                broadcastId: String(broadcast._id),
              },
            });
            pushSuccess += Number(pushRes.successCount || 0);
            pushFailed += Number(pushRes.failureCount || 0);
          } catch (err: any) {
            console.warn('Bulk asset FCM batch error:', err?.message || err);
            pushFailed += tokens.length;
          }
        }
      }
    };

    try {
      for await (const userDoc of cursor) {
        batch.push(userDoc as any);
        if (batch.length >= ASSET_BATCH_SIZE) {
          await flushAssetBatch(batch);
          batch = [];
        }
      }
      if (batch.length > 0) {
        await flushAssetBatch(batch);
      }

      broadcast.stats = {
        totalTargeted,
        deliveredInApp,
        pushAttempted,
        pushSuccess,
        pushFailed,
        assetsGranted,
        failedCount,
      };
      broadcast.status = 'completed';
      broadcast.completedAt = new Date();
      await broadcast.save();
    } catch (processingError: any) {
      broadcast.status = 'failed';
      broadcast.errorMessage = processingError?.message || 'Bulk asset grant failed';
      broadcast.stats = {
        totalTargeted,
        deliveredInApp,
        pushAttempted,
        pushSuccess,
        pushFailed,
        assetsGranted,
        failedCount: failedCount || totalTargeted,
      };
      await broadcast.save();
      throw processingError;
    }

    // 7. Audit Log
    if (adminUser?.id && mongoose.Types.ObjectId.isValid(String(adminUser.id))) {
      await AuditLog.create({
        adminId: adminUser.id,
        action: 'BULK_GRANT_ASSET',
        target: resolvedAudience.targetType,
        details: `Bulk granted [${assetNamesSummary}] to ${totalTargeted} users (${resolvedAudience.label}). Total items granted: ${assetsGranted}`,
        newValue: {
          broadcastId: broadcast._id,
          assets: broadcast.assets,
          targetType: resolvedAudience.targetType,
          targetRoles: resolvedAudience.normalizedRoles,
          targetLabel: resolvedAudience.label,
          stats: broadcast.stats,
          message: notifMessage,
        },
        ipAddress: req.ip || '127.0.0.1',
      }).catch((err) => console.warn('AuditLog BULK_GRANT_ASSET notice:', err.message));
    }

    return sendResponse(
      res,
      200,
      true,
      `Successfully granted ${resolvedAssets.length} asset(s) to ${totalTargeted} recipients (${resolvedAudience.label})!`,
      {
        broadcast,
        stats: broadcast.stats,
      }
    );
  } catch (error: any) {
    console.error('sendBulkAssets error:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to dispatch bulk assets');
  }
};

/**
 * GET /api/admin/broadcast/history
 * Paginated real history of all bulk messages & bulk asset grants
 */
export const getBulkBroadcastHistory = async (req: AuthRequest, res: Response) => {
  try {
    const kind = String(req.query.kind || 'all').toLowerCase();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const skip = (page - 1) * limit;

    const filter: Record<string, any> = {};
    if (kind === 'message' || kind === 'asset') {
      filter.kind = kind;
    }

    const [items, total, summaryAgg] = await Promise.all([
      SystemBroadcast.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      SystemBroadcast.countDocuments(filter),
      SystemBroadcast.aggregate([
        {
          $group: {
            _id: '$kind',
            count: { $sum: 1 },
            totalTargeted: { $sum: '$stats.totalTargeted' },
            deliveredInApp: { $sum: '$stats.deliveredInApp' },
            pushSuccess: { $sum: '$stats.pushSuccess' },
            assetsGranted: { $sum: '$stats.assetsGranted' },
          },
        },
      ]),
    ]);

    const summary = {
      totalBroadcasts: 0,
      messageBroadcasts: 0,
      assetBroadcasts: 0,
      totalNotificationsDelivered: 0,
      totalPushSuccess: 0,
      totalAssetsGranted: 0,
    };

    for (const row of summaryAgg) {
      summary.totalBroadcasts += Number(row.count || 0);
      summary.totalNotificationsDelivered += Number(row.deliveredInApp || 0);
      summary.totalPushSuccess += Number(row.pushSuccess || 0);
      summary.totalAssetsGranted += Number(row.assetsGranted || 0);
      if (row._id === 'message') summary.messageBroadcasts = Number(row.count || 0);
      if (row._id === 'asset') summary.assetBroadcasts = Number(row.count || 0);
    }

    return sendResponse(res, 200, true, 'Broadcast history fetched', {
      items,
      summary,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    console.error('getBulkBroadcastHistory error:', error);
    return sendResponse(res, 500, false, error.message || 'Failed to load broadcast history');
  }
};
