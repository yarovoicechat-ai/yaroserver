import { Request, Response } from 'express';
import SystemConfig from '../models/systemConfig.model';
import sendResponse from '../utils/reponse';

export const getAppConfig = async (_req: Request, res: Response) => {
  try {
    let config: any = await SystemConfig.findOne({ key: 'global_config' }).lean();
    if (!config) {
      config = await SystemConfig.create({
        key: 'global_config',
        isFamilyEnabled: true,
        isCpEnabled: true,
        isInviteEarnEnabled: false,
      });
    }
    return sendResponse(res, 200, true, 'App configuration retrieved', config);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to fetch app configuration');
  }
};

export const getPublicAppConfig = async (_req: Request, res: Response) => {
  try {
    const config = await SystemConfig.findOne({ key: 'global_config' }).lean();
    return sendResponse(res, 200, true, 'App configuration retrieved', {
      isFamilyEnabled: config?.isFamilyEnabled ?? true,
      isCpEnabled: config?.isCpEnabled ?? true,
      relationshipSettings: config?.relationshipSettings || {
        penalties: { cp: 50000, bestfriend: 20000, brother_sister: 20000 },
        maxSlots: { cp: 1, bestfriend: 3, brother_sister: 5 },
      },
      isInviteEarnEnabled: config?.isInviteEarnEnabled ?? false,
      isDailyTaskEnabled: config?.isDailyTaskEnabled ?? true,
      isChangeAgencyEnabled: config?.isChangeAgencyEnabled ?? true,
      isBecomeAgencyEnabled: config?.isBecomeAgencyEnabled ?? true,
      isOfflineCoinEnabled: config?.isOfflineCoinEnabled ?? true,
      maintenanceMode: config?.maintenanceMode ?? false,
      maintenanceMessage:
        config?.maintenanceMessage ||
        'Yaro is currently undergoing scheduled maintenance. We will be back shortly!',
      maintenanceResumeAt: config?.maintenanceResumeAt || null,
      storeCategories: config?.storeCategories || [],
      defaultSeatMicImage: config?.defaultSeatMicImage || '',
      defaultSeatLockImage: config?.defaultSeatLockImage || '',
      defaultRoomThemeImage: config?.defaultRoomThemeImage || '',
      eventVolunteerThumbImage: config?.eventVolunteerThumbImage || '',
      eventVolunteerHeroBgImage: config?.eventVolunteerHeroBgImage || '',
      eventVolunteerBasicTaskBgImage: config?.eventVolunteerBasicTaskBgImage || '',
      seatMicOptions: config?.seatMicOptions || [],
      seatLockOptions: config?.seatLockOptions || [],
      roomThemeOptions: config?.roomThemeOptions || [],
      dailyCheckinRewards: config?.dailyCheckinRewards || [
        { day: 1, reward: 50, rewardType: 'coins', label: 'Day 1', icon: 'coin', isBig: false },
        { day: 2, reward: 100, rewardType: 'coins', label: 'Day 2', icon: 'coin', isBig: false },
        { day: 3, reward: 150, rewardType: 'coins', label: 'Day 3', icon: 'gift', isBig: false },
        { day: 4, reward: 200, rewardType: 'coins', label: 'Day 4', icon: 'coin', isBig: false },
        { day: 5, reward: 300, rewardType: 'coins', label: 'Day 5', icon: 'star', isBig: false },
        { day: 6, reward: 400, rewardType: 'coins', label: 'Day 6', icon: 'coin', isBig: false },
        { day: 7, reward: 1000, rewardType: 'coins', label: 'Day 7', icon: 'crown', isBig: true },
      ],
      dailyTasksList: config?.dailyTasksList || [],
    });
  } catch (err: any) { return sendResponse(res, 500, false, 'Failed to fetch app configuration'); }
};

export const updateAppConfig = async (req: Request, res: Response) => {
  try {
    const {
      isFamilyEnabled, isCpEnabled, relationshipSettings, isInviteEarnEnabled, isDailyTaskEnabled,
      isChangeAgencyEnabled, isBecomeAgencyEnabled, isOfflineCoinEnabled,
      maintenanceMode, maintenanceMessage, maintenanceResumeAt,
      metadata, feature, enabled,
      defaultSeatMicImage, defaultSeatLockImage, defaultRoomThemeImage,
      eventVolunteerThumbImage, eventVolunteerHeroBgImage, eventVolunteerBasicTaskBgImage,
      seatMicOptions, seatLockOptions, roomThemeOptions,
      dailyCheckinRewards, dailyTasksList,
    } = req.body;
    const update: any = {};
    if (feature === 'family' || feature === 'isFamilyEnabled') update.isFamilyEnabled = Boolean(enabled);
    if (feature === 'cp' || feature === 'isCpEnabled') update.isCpEnabled = Boolean(enabled);
    if (feature === 'inviteEarn' || feature === 'invite' || feature === 'isInviteEarnEnabled') {
      update.isInviteEarnEnabled = Boolean(enabled);
    }
    if (feature === 'dailyTask' || feature === 'dailyTasks' || feature === 'isDailyTaskEnabled') {
      update.isDailyTaskEnabled = Boolean(enabled);
    }
    if (feature === 'changeAgency' || feature === 'isChangeAgencyEnabled') {
      update.isChangeAgencyEnabled = Boolean(enabled);
    }
    if (feature === 'becomeAgency' || feature === 'isBecomeAgencyEnabled') {
      update.isBecomeAgencyEnabled = Boolean(enabled);
    }
    if (feature === 'offlineCoin' || feature === 'offlineCoins' || feature === 'isOfflineCoinEnabled') {
      update.isOfflineCoinEnabled = Boolean(enabled);
    }
    if (isFamilyEnabled !== undefined) update.isFamilyEnabled = Boolean(isFamilyEnabled);
    if (isCpEnabled !== undefined) update.isCpEnabled = Boolean(isCpEnabled);
    if (relationshipSettings && typeof relationshipSettings === 'object') {
      update.relationshipSettings = {
        penalties: {
          cp: Math.max(0, Number(relationshipSettings?.penalties?.cp ?? 50000)),
          bestfriend: Math.max(0, Number(relationshipSettings?.penalties?.bestfriend ?? 20000)),
          brother_sister: Math.max(0, Number(relationshipSettings?.penalties?.brother_sister ?? 20000)),
        },
        maxSlots: {
          cp: Math.max(1, Number(relationshipSettings?.maxSlots?.cp ?? 1)),
          bestfriend: Math.max(1, Number(relationshipSettings?.maxSlots?.bestfriend ?? 3)),
          brother_sister: Math.max(1, Number(relationshipSettings?.maxSlots?.brother_sister ?? 5)),
        },
      };
    }
    if (isInviteEarnEnabled !== undefined) update.isInviteEarnEnabled = Boolean(isInviteEarnEnabled);
    if (isDailyTaskEnabled !== undefined) update.isDailyTaskEnabled = Boolean(isDailyTaskEnabled);
    if (isChangeAgencyEnabled !== undefined) update.isChangeAgencyEnabled = Boolean(isChangeAgencyEnabled);
    if (isBecomeAgencyEnabled !== undefined) update.isBecomeAgencyEnabled = Boolean(isBecomeAgencyEnabled);
    if (isOfflineCoinEnabled !== undefined) update.isOfflineCoinEnabled = Boolean(isOfflineCoinEnabled);
    if (maintenanceMode !== undefined) update.maintenanceMode = Boolean(maintenanceMode);
    if (maintenanceMessage !== undefined) update.maintenanceMessage = String(maintenanceMessage || '').trim();
    if (maintenanceResumeAt !== undefined) {
      update.maintenanceResumeAt = maintenanceResumeAt ? String(maintenanceResumeAt).trim() : null;
    }
    if (defaultSeatMicImage !== undefined) update.defaultSeatMicImage = String(defaultSeatMicImage);
    if (defaultSeatLockImage !== undefined) update.defaultSeatLockImage = String(defaultSeatLockImage);
    if (defaultRoomThemeImage !== undefined) update.defaultRoomThemeImage = String(defaultRoomThemeImage);
    if (eventVolunteerThumbImage !== undefined) update.eventVolunteerThumbImage = String(eventVolunteerThumbImage);
    if (eventVolunteerHeroBgImage !== undefined) update.eventVolunteerHeroBgImage = String(eventVolunteerHeroBgImage);
    if (eventVolunteerBasicTaskBgImage !== undefined) update.eventVolunteerBasicTaskBgImage = String(eventVolunteerBasicTaskBgImage);
    if (Array.isArray(seatMicOptions)) update.seatMicOptions = seatMicOptions;
    if (Array.isArray(seatLockOptions)) update.seatLockOptions = seatLockOptions;
    if (Array.isArray(roomThemeOptions)) update.roomThemeOptions = roomThemeOptions;
    if (Array.isArray(dailyCheckinRewards)) update.dailyCheckinRewards = dailyCheckinRewards;
    if (Array.isArray(dailyTasksList)) update.dailyTasksList = dailyTasksList;
    if (metadata !== undefined) update.metadata = metadata;

    const config = await SystemConfig.findOneAndUpdate(
      { key: 'global_config' },
      { $set: update },
      { upsert: true, new: true }
    );

    return sendResponse(res, 200, true, 'App configuration updated successfully', config);
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || 'Failed to update app configuration');
  }
};
