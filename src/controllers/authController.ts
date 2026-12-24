import { Request, Response, NextFunction } from "express";
import admin from 'firebase-admin';
import sendResponse from "../utils/reponse";
import jwt from "jsonwebtoken";
import { AuthRequest } from "../middlewares/authorize.middleware";
import { User } from "../models/user.model";
import { RechargeHistory } from "../models/RechargeHistory";
import { config } from "../configs/envConfig";
import { generateRandomName, generateToken, generateUniqueId } from "../utils/generator";
import { Logger } from "../utils/logger";
import { generateSecureHash, verifySecureHash } from "../utils/passwordHelper";
import { verifyFirebasePhoneToken } from "../utils/firebasePhoneVerification";
import { GoogleIdTokenVerificationError, verifyGoogleIdToken } from "../utils/googleIdToken";
import { APP_ACCOUNT_ROLES } from "../utils/accountScope";
import { UserRole, Gender, AuthType } from "../constants/user";
import { DeviceLimit } from "../models/deviceLimit.model";
import { StoreItem } from "../models/storeItem.model";
import { getCachedSettings } from "./settingsController";
import { checkAndLockDeviceRegistration } from "../services/deviceLimitService";
import { getDefaultNameForPolicy, getNamePolicy, validateNameAgainstPolicy } from "../services/namePolicy.service";
import { checkUserBanStatus, checkDeviceBanStatus, formatBanPayload, syncDeviceRecord } from "../services/ban.service";

const escapeRegex = (val: string): string => val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const notDeletedFilter = {
  $or: [{ isDeleted: false }, { isDeleted: { $exists: false } }],
};

const buildEmailMatchConditions = (rawEmail?: string): Record<string, any>[] => {
  const clean = String(rawEmail || "").trim().toLowerCase();
  if (!clean) return [];
  const [localPart, domainPart] = clean.split("@");
  const conditions: Record<string, any>[] = [{ email: clean }];

  if (localPart && (domainPart === "gmail.com" || domainPart === "googlemail.com")) {
    const dotless = localPart.replace(/\./g, "");
    const dottedPattern = dotless.split("").map(escapeRegex).join("\\.?");
    conditions.push({
      email: {
        $regex: new RegExp(`^\\s*${dottedPattern}@(?:gmail|googlemail)\\.com\\s*$`, "i"),
      },
    });
  } else {
    conditions.push({
      email: { $regex: new RegExp(`^\\s*${escapeRegex(clean)}\\s*$`, "i") },
    });
  }
  return conditions;
};

/**
 * Newly registered users automatically receive 500 welcome coins and a 7-day
 * Welcome Frame equipped on their profile.
 */
export const getNewUserWelcomeCosmetics = async () => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const welcomeFrameName = 'Welcome Star Frame';
  const welcomeFrameAnim = 'asset://animations/vip_frame_1.svga';
  let frameItemId: any = undefined;

  try {
    const storeFrame: any = await StoreItem.findOne({
      category: { $in: ['Frames', 'Frame'] },
      isActive: true,
    })
      .sort({ price: 1, sortOrder: 1 })
      .lean();
    if (storeFrame) {
      frameItemId = storeFrame._id;
    }
  } catch (_) {}

  const equippedFrameAsset = {
    itemId: frameItemId,
    name: welcomeFrameName,
    category: 'Frames',
    imageUrl: 'asset://vip/frame/vip_frame_1.png',
    animationUrl: welcomeFrameAnim,
    previewColor: '#F59E0B',
    bgColors: ['#1E1B4B', '#F59E0B'],
    durationDays: 7,
    expiresAt,
    isActive: true,
  };

  return {
    equippedFrame: welcomeFrameName,
    equippedFrameAsset,
    equippedTag: null,
    equippedTagAsset: null,
    equippedEntryTag: "",
    storeInventory: [
      {
        ...equippedFrameAsset,
        grantedAt: now,
        metadata: { welcomeReward: true, durationDays: 7, animated: true },
      },
    ],
  };
};

// ==================== RESET PASSWORD ====================
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { phoneNumber, newPassword, firebaseIdToken } = req.body;

    if (!phoneNumber || !newPassword || !firebaseIdToken) {
      return sendResponse(res, 400, false, "Phone number, new password and Firebase verification are required");
    }

    const firebaseVerification = await verifyFirebasePhoneToken(firebaseIdToken, phoneNumber);
    if (!firebaseVerification.success) {
      return sendResponse(res, 401, false, firebaseVerification.message);
    }

    const user = await User.findOne({ phoneNumber, role: { $in: APP_ACCOUNT_ROLES }, isDeleted: false });
    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    if (user.isBlocked) {
      return sendResponse(res, 403, false, "Your account is currently blocked.");
    }

    const hashedPassword = await generateSecureHash(newPassword);
    user.password = hashedPassword;
    await user.save();

    return sendResponse(res, 200, true, "Password reset successfully");
  } catch (error: any) {
    console.error("resetPassword error:", error?.message);
    return sendResponse(
      res,
      500,
      false,
      error?.message || "Internal Server Error"
    );
  }
};

// ==================== FORGOT PASSWORD ====================
export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const rawPhone = req.body?.phoneNumber;

    if (!rawPhone) {
      return sendResponse(res, 400, false, "Phone number is required");
    }

    const phoneNumber = String(rawPhone).trim().replace(/\s+/g, "");
    const digitsOnly = phoneNumber.replace(/\D/g, "");
    const tenDigits = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : digitsOnly;
    const phoneRegex = new RegExp(`${tenDigits}$`);

    console.log(`[forgotPassword] Looking up phone: "${phoneNumber}" (last 10: "${tenDigits}")`);

    const user = await User.findOne({
      $or: [
        { phoneNumber },
        { phoneNumber: { $regex: phoneRegex } },
      ],
      role: { $in: APP_ACCOUNT_ROLES },
      $and: [
        { $or: [{ isDeleted: false }, { isDeleted: { $exists: false } }] }
      ]
    });

    console.log(`[forgotPassword] User found: ${user ? `userId=${user.userId}` : "NOT FOUND"}`);

    if (!user) {
      return sendResponse(res, 404, false, "No account found with this phone number. Please check and try again.");
    }

    if (user.isBlocked) {
      return sendResponse(res, 403, false, "Your account is currently blocked. Please contact support.");
    }

    return sendResponse(res, 200, true, "Phone number is eligible for Firebase verification.");
  } catch (error: any) {
    await Logger("forgotPassword", error);
    return sendResponse(res, 500, false, error.message || "Internal Server Error");
  }
};

// ==================== CHECK PHONE AVAILABILITY ====================
export const checkPhoneAvailability = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const phone = req.body?.phoneNumber?.trim();
    const deviceId = req.body?.deviceId?.trim();

    if (!phone) return sendResponse(res, 400, false, "Phone number is required.");
    if (!deviceId) return sendResponse(res, 400, false, "Device ID is required.");

    const rawClean = (phone || "").replace(/\D/g, "");
    if (deviceId) {
      const deviceBan = await checkDeviceBanStatus(deviceId);
      if (deviceBan.isBanned) {
        return sendResponse(
          res,
          403,
          false,
          deviceBan.banInfo?.banReason || "This device has been restricted by administration.",
          formatBanPayload(deviceBan.banInfo, 'DEVICE'),
          undefined,
          "DEVICE_BANNED"
        );
      }
    }
    const last10 = rawClean.length >= 10 ? rawClean.slice(-10) : rawClean;
    if (last10 === '9999999999') {
      return sendResponse(res, 200, true, "Review account registered. Please sign in.", {
        canRegister: false,
        userExists: true,
      });
    }

    const existingUser = await User.findOne({
      phoneNumber: phone,
      role: { $in: APP_ACCOUNT_ROLES },
      $and: [notDeletedFilter],
    }).lean();

    if (existingUser) {
      if (existingUser.isBlocked) {
        return sendResponse(res, 403, false, "Your account is currently blocked.");
      }

      return sendResponse(res, 400, false, "Phone number already registered.");
    }

    if (deviceId) {
      const check = await checkAndLockDeviceRegistration(deviceId, undefined, false);
      if (!check.allowed) {
        return sendResponse(
          res,
          400,
          false,
          check.message || `Registration limit reached for this device (Limit: ${check.maxAllowed || 1}). Contact Admin to increase your device registration limit.`,
          undefined,
          undefined,
          check.code || "DEVICE_REGISTRATION_LIMIT_REACHED"
        );
      }
    }

    return sendResponse(res, 200, true, "New device & phone. Send OTP for registration.");
  } catch (err) {
    await Logger("checkPhoneAvailability", err);
    return sendResponse(res, 500, false, "Something went wrong while verifying the phone number.");
  }
};

// ==================== REGISTER ====================
export const userRegister = async (req: AuthRequest, res: Response) => {
  try {
    const { phoneNumber, password, gender, deviceId, userFrom, language, country, age, firebaseIdToken } = req.body;

    if (!phoneNumber || !password || !gender || !firebaseIdToken) {
      return sendResponse(res, 400, false, "Phone number, password, gender and Firebase verification are required");
    }

    const userAge = Number(age);
    if (!userAge || isNaN(userAge) || userAge < 18 || userAge > 120) {
      return sendResponse(
        res,
        400,
        false,
        "You must be at least 18 years old to register on Yaro.",
        undefined,
        undefined,
        "AGE_RESTRICTED"
      );
    }

    const firebaseVerification = await verifyFirebasePhoneToken(firebaseIdToken, phoneNumber);
    if (!firebaseVerification.success) {
      return sendResponse(res, 401, false, firebaseVerification.message);
    }

    const duplicatePhoneUser = await User.findOne({
      phoneNumber,
      role: { $in: APP_ACCOUNT_ROLES },
      $and: [notDeletedFilter],
    });
    if (duplicatePhoneUser) {
      return sendResponse(res, 400, false, "Phone number already registered");
    }

    if (userFrom === "app") {
      if (!deviceId) {
        return sendResponse(res, 400, false, "deviceId is required for app users");
      }

      const check = await checkAndLockDeviceRegistration(deviceId, undefined, true);
      if (!check.allowed) {
        return sendResponse(
          res,
          400,
          false,
          check.message || `Registration limit reached for this device (Limit: ${check.maxAllowed || 1}). Contact Admin to increase your device registration limit.`,
          undefined,
          undefined,
          check.code || "DEVICE_REGISTRATION_LIMIT_REACHED"
        );
      }
    }

    const requestedUserId = req.body?.customUserId || req.body?.userId;
    const userId = requestedUserId ? Number(requestedUserId) : await generateUniqueId();
    const customMeethiId = req.body?.meethiId || req.body?.customId || String(userId);

    const requestedName = String(req.body?.name || '').trim().slice(0, 20);
    if (!requestedName) {
      return sendResponse(res, 400, false, "Name is required to create your Yaro ID.");
    }
    const namePolicy = await getNamePolicy();
    let approvedName = '';
    const nameError = validateNameAgainstPolicy(requestedName, namePolicy);
    if (!nameError) {
      approvedName = requestedName;
    } else {
      return sendResponse(res, 400, false, nameError);
    }
    const name = approvedName;
    const hashedPassword = await generateSecureHash(password);
    let image = "";
    switch (gender) {
      case "male": {
        image = "https://api.yaroapp.in/uploads/avatars/male_default.webp";
        break;
      }
      case "female": {
        image = "https://api.yaroapp.in/uploads/avatars/female_default.webp";
        break;
      }
      default: {
        image = "";
      }
    }
    const finalImage = (req.body?.avatar || req.body?.image)
      ? String(req.body.avatar || req.body.image)
      : image;

    const countryObj = (typeof country === 'object' && country !== null)
      ? country
      : { name: typeof country === 'string' ? country : '', code: '', flag: '' };

    const welcomeCosmetics = await getNewUserWelcomeCosmetics();

    const newUser = new User({
      phoneNumber,
      password: hashedPassword,
      gender,
      userId,
      meethiId: customMeethiId,
      phoneVerified: true,
      name,
      image: finalImage,
      language,
      country: countryObj,
      authType: "phone",
      age: userAge,
      profileCompleted: true,
      welcomeRewardClaimed: true,
      diamonds: (process.env.ENABLE_TEST_DIAMONDS === 'true' && process.env.NODE_ENV !== 'production') ? 1000000 : 500,
      equippedFrame: welcomeCosmetics.equippedFrame,
      equippedFrameAsset: welcomeCosmetics.equippedFrameAsset,
      equippedTag: welcomeCosmetics.equippedTag,
      equippedTagAsset: welcomeCosmetics.equippedTagAsset,
      equippedEntryTag: welcomeCosmetics.equippedEntryTag,
      storeInventory: welcomeCosmetics.storeInventory,
      device: {
        createdDeviceId: deviceId || "",
        currentDeviceId: deviceId || "",
        loggedInDeviceIds: deviceId ? [deviceId] : [],
      },
    });

    await newUser.save();

    const accessToken = await generateToken(newUser.userId.toString(), "access");
    const refreshToken = await generateToken(newUser.userId.toString(), "refresh");

    newUser.refreshToken = refreshToken;
    await newUser.save();

    try {
      if (RechargeHistory && typeof RechargeHistory.create === 'function') {
        await RechargeHistory.create({
          userId: newUser.userId,
          type: 'online' as any,
          diamonds: 500,
          coins: 0,
          amount: 0,
          currency: 'INR',
          status: 'COMPLETED',
          settlementStatus: 'SETTLED',
          date: new Date(),
          processedAt: new Date(),
          productId: 'WELCOME_BONUS',
          rawGoogleData: { note: '500 Coins Welcome Bonus on Registration' },
        });
      }
    } catch (rechargeLogErr) {
      console.warn('Failed to record welcome bonus recharge history:', rechargeLogErr);
    }

    return sendResponse(res, 201, true, "Registration successful", {
      accessToken,
      refreshToken,
      role: newUser.role,
      gender: newUser.gender
    });
  } catch (error: any) {
    await Logger("userRegister", error);
    if (error?.code === 11000) return sendResponse(res, 409, false, "An app account with this email or phone number already exists.");
    return sendResponse(res, 500, false, error.message);
  }
};

// ==================== LOGIN ====================
export const userLogin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phoneNumber, userId, password, deviceId, userFrom } = req.body;

    const rawInput = (phoneNumber || userId || "").toString().trim();
    const cleanDigits = rawInput.replace(/\D/g, "");
    const last10Digits = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;

    const findConditions: any[] = [];
    if (rawInput) {
      findConditions.push({ phoneNumber: rawInput });
      findConditions.push({ email: rawInput.toLowerCase() });
      findConditions.push({ meethiId: rawInput });
      findConditions.push({ userName: rawInput });
      if (!isNaN(Number(rawInput))) {
        findConditions.push({ userId: Number(rawInput) });
      }
    }
    if (last10Digits && last10Digits.length >= 7) {
      findConditions.push({ phoneNumber: new RegExp(`${last10Digits}$`) });
      if (!isNaN(Number(last10Digits))) {
        findConditions.push({ userId: Number(last10Digits) });
      }
    }

    if (findConditions.length === 0) {
      return sendResponse(res, 400, false, "Phone number or User ID is required.");
    }

    const isReviewAccount = last10Digits === '9999999999';
    const activeDeviceId = String(deviceId || req.headers?.['x-device-id'] || '').trim();

    if (activeDeviceId && !isReviewAccount) {
      const deviceBan = await checkDeviceBanStatus(activeDeviceId);
      if (deviceBan.isBanned) {
        return sendResponse(
          res,
          403,
          false,
          deviceBan.banInfo?.banReason || "This device has been restricted by administration.",
          formatBanPayload(deviceBan.banInfo, 'DEVICE'),
          undefined,
          "DEVICE_BANNED"
        );
      }
    }

    let user = await User.findOne({
      $or: findConditions,
      role: { $in: APP_ACCOUNT_ROLES },
      $and: [
        { $or: [{ isDeleted: false }, { isDeleted: { $exists: false } }] }
      ]
    }).sort({ createdAt: 1, userId: 1 }).select("+password");

    if (!user && isReviewAccount && password === 'password123') {
      const hashedPassword = await generateSecureHash('password123');
      const newUserId = await generateUniqueId();
      user = new User({
        userId: newUserId,
        name: "Yaro Official Review",
        phoneNumber: "+919999999999",
        password: hashedPassword,
        role: UserRole.USER,
        gender: Gender.MALE,
        authType: AuthType.PHONE,
        image: "https://api.yaroapp.in/uploads/avatars/male_default.webp",
        isActive: true,
        isBlocked: false,
        isDeleted: false,
        phoneVerified: true,
        profileCompleted: true,
        welcomeRewardClaimed: true,
        diamonds: 100000,
        coins: 100000,
        device: {
          createdDeviceId: deviceId || "official_review_device",
          currentDeviceId: deviceId || "official_review_device",
          loggedInDeviceIds: deviceId ? [deviceId] : ["official_review_device"],
        },
      });
      await user.save();
    }

    if (!user) {
      return sendResponse(res, 400, false, "Account not found, please sign up.");
    }

    // Ban status check (handles permanent, temporary & dynamic auto-expiry)
    if (!isReviewAccount) {
      const userBan = await checkUserBanStatus(user);
      if (userBan.isBanned) {
        return sendResponse(
          res,
          403,
          false,
          userBan.banInfo?.banReason || "Your account has been restricted by administration.",
          formatBanPayload(userBan.banInfo, 'USER'),
          undefined,
          "ACCOUNT_BANNED"
        );
      }
    }

    if (userFrom === "app") {
      const activeDeviceId = deviceId || "APP_DEFAULT_DEVICE";

      user.device = user.device || {
        createdDeviceId: activeDeviceId,
        currentDeviceId: activeDeviceId,
        loggedInDeviceIds: [activeDeviceId],
      };

      user.device.currentDeviceId = activeDeviceId;
      if (!user.device.loggedInDeviceIds.includes(activeDeviceId)) {
        user.device.loggedInDeviceIds.push(activeDeviceId);
      }
    }

    let isMatch = await verifySecureHash(password, user.password as string);
    if (!isMatch && isReviewAccount && password === 'password123') {
      user.password = await generateSecureHash('password123');
      if (user.role === 'owner') {
        user.role = UserRole.USER;
      }
      user.isBlocked = false;
      user.isDeleted = false;
      user.isActive = true;
      isMatch = true;
    }
    if (!isMatch) {
      return sendResponse(res, 400, false, "Invalid credentials.");
    }

    if (!user.userId) {
      user.userId = await generateUniqueId();
    }

    const [accessToken, refreshToken] = await Promise.all([
      generateToken(user.userId.toString(), "access"),
      generateToken(user.userId.toString(), "refresh"),
    ]);

    user.refreshToken = refreshToken;
    user.activeToken = accessToken;
    await user.save();

    if (activeDeviceId) {
      syncDeviceRecord(activeDeviceId, user.userId).catch(() => {});
    }

    return sendResponse(res, 200, true, "Login successful", {
      accessToken,
      refreshToken,
      role: user.role,
      gender: user.gender
    });
  } catch (error: any) {
    await Logger("login", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// ==================== LOGOUT ====================
export const userLogout = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { userId } = req.user || {};
    const { deviceId, userFrom } = req.body;

    const user = await User.findOne({ userId, isDeleted: false });
    if (!user) {
      return sendResponse(res, 400, false, "User not found.");
    }

    if (userFrom === "app") {
      if (!deviceId) {
        return sendResponse(res, 400, false, "deviceId is required for app users.");
      }

      user.device = user.device || {
        createdDeviceId: "",
        currentDeviceId: "",
        loggedInDeviceIds: [],
      };

      const isLoggedInFromDevice = user.device.loggedInDeviceIds.includes(deviceId);
      if (!isLoggedInFromDevice) {
        return sendResponse(res, 400, false, "This device is not currently logged in.");
      }

      user.device.loggedInDeviceIds = user.device.loggedInDeviceIds.filter(
        (id) => id !== deviceId
      );

      if (user.device.currentDeviceId === deviceId) {
        user.device.currentDeviceId = "";
      }

      await user.save();
    }

    user.isOnline = false;
    user.isActive = false;
    user.isBusy = false;
    user.fcmToken = "";
    user.refreshToken = "";
    user.activeToken = "";
    await user.save();

    try {
      const { invalidateHostCache } = await import('../services/user.service');
      invalidateHostCache();
    } catch (err: any) {
      console.warn('Failed to invalidate host cache on logout:', err?.message);
    }

    return sendResponse(res, 200, true, "Logout successful.");
  } catch (error: any) {
    await Logger("logout", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// ==================== GOOGLE AUTH ====================
export const userGoogleAuth = async (req: Request, res: Response) => {
  try {
    const { googleIdToken, deviceId, userFrom, gender, language, country, age } = req.body;
    const activeDeviceId = String(deviceId || req.headers?.['x-device-id'] || '').trim();

    if (activeDeviceId) {
      const deviceBan = await checkDeviceBanStatus(activeDeviceId);
      if (deviceBan.isBanned) {
        return sendResponse(
          res,
          403,
          false,
          deviceBan.banInfo?.banReason || "This device has been restricted by administration.",
          formatBanPayload(deviceBan.banInfo, 'DEVICE'),
          undefined,
          "DEVICE_BANNED"
        );
      }
    }

    if (!googleIdToken) return sendResponse(res, 400, false, "Google token required");

    const ticket = await verifyGoogleIdToken(googleIdToken);

    const payload = ticket.getPayload();
    if (!payload) return sendResponse(res, 400, false, "Invalid credentials");

    const normalizedEmail = (payload.email || '').toLowerCase().trim();
    const googleUserInfo = {
      email: normalizedEmail,
      name: payload.name,
      googleId: payload.sub,
    };

    // First check: Find existing App User by googleId OR email (oldest account first)
    const existingSearch: any[] = [{ googleId: googleUserInfo.googleId }];
    if (normalizedEmail) {
      existingSearch.push({ email: normalizedEmail });
    }

    let user = await User.findOne({
      $or: existingSearch,
      role: { $in: APP_ACCOUNT_ROLES },
      $and: [
        { $or: [{ isDeleted: false }, { isDeleted: { $exists: false } }] }
      ]
    }).sort({ createdAt: 1, userId: 1 });

    // Fallback 1: match case-insensitive / trimmed / Gmail dot-equivalent email within app roles
    if (!user && normalizedEmail) {
      const emailConditions = buildEmailMatchConditions(normalizedEmail);
      if (emailConditions.length > 0) {
        user = await User.findOne({
          $or: emailConditions,
          role: { $in: [...APP_ACCOUNT_ROLES, "User", "Host"] },
          $and: [notDeletedFilter],
        }).sort({ createdAt: 1, userId: 1 });
      }
    }

    // Fallback 2: if an existing Google-linked account later had its role promoted (not panel-created),
    // still sign into that Google account by exact googleId instead of creating a duplicate ID.
    if (!user && googleUserInfo.googleId) {
      user = await User.findOne({
        googleId: googleUserInfo.googleId,
        $and: [notDeletedFilter],
      }).sort({ createdAt: 1, userId: 1 });
    }

    // A panel identity with this email is independent. Never issue an app session
    // for it: continue through app signup when no app account exists.

    if (user) {
      const userBan = await checkUserBanStatus(user);
      if (userBan.isBanned) {
        return sendResponse(
          res,
          403,
          false,
          userBan.banInfo?.banReason || "Your account has been restricted by administration.",
          formatBanPayload(userBan.banInfo, 'USER'),
          undefined,
          "ACCOUNT_BANNED"
        );
      }

      if (!user.userId) {
        user.userId = await generateUniqueId();
      }
      if (!user.googleId || user.googleId !== googleUserInfo.googleId) {
        user.googleId = googleUserInfo.googleId;
      }
      if (!user.emailVerified && payload.email_verified) {
        user.emailVerified = true;
      }
      if (normalizedEmail && (!user.email || user.email.toLowerCase() !== normalizedEmail)) {
        user.email = normalizedEmail;
      }

      if (userFrom === "app") {
        user.device = user.device || { createdDeviceId: "", currentDeviceId: "", loggedInDeviceIds: [] };
        if (!user.device.createdDeviceId) user.device.createdDeviceId = deviceId || '';
        if (deviceId && !user.device.loggedInDeviceIds.includes(deviceId)) user.device.loggedInDeviceIds.push(deviceId);
        user.device.currentDeviceId = deviceId || user.device.currentDeviceId;
      }

      const accessToken = await generateToken(user.userId.toString(), "access");
      const refreshToken = await generateToken(user.userId.toString(), "refresh");
      user.refreshToken = refreshToken;
      user.activeToken = accessToken;
      await user.save();

      return sendResponse(res, 200, true, "Google login successful", {
        accessToken,
        refreshToken,
        userId: user.userId,
        role: user.role,
        gender: user.gender,
        isAccount: true,
      });
    }

    let normalizedLanguage: string[] = [];
    if (Array.isArray(language)) {
      normalizedLanguage = language.map(String).filter(Boolean);
    } else if (typeof language === 'string' && language.trim()) {
      normalizedLanguage = [language.trim()];
    }
    if (normalizedLanguage.length === 0) {
      normalizedLanguage = ['English', 'Hindi'];
    } else if (normalizedLanguage.length === 1) {
      normalizedLanguage.push('Hindi');
    }

    const countryObj = (typeof country === 'object' && country !== null)
      ? country
      : { name: typeof country === 'string' && country.trim() ? country.trim() : 'India', code: '+91', flag: '🇮🇳' };
    const userCountry = countryObj?.name ? countryObj : { name: 'India', code: '+91', flag: '🇮🇳' };

    if (!gender || !userCountry?.name) {
      return sendResponse(res, 428, false, "Complete gender and country to create your account");
    }

    const userAge = Number(age);
    if (!userAge || isNaN(userAge) || userAge < 18 || userAge > 120) {
      return sendResponse(
        res,
        400,
        false,
        "You must be at least 18 years old to register on Yaro.",
        undefined,
        undefined,
        "AGE_RESTRICTED"
      );
    }

    const namePolicy = await getNamePolicy();
    const hasExplicitNameField = req.body?.name !== undefined;
    const requestedName = String(req.body?.name || '').trim().slice(0, 20);
    if (hasExplicitNameField && !requestedName) {
      return sendResponse(res, 400, false, "Name is required to create your Yaro ID.");
    }
    const googleName = String(googleUserInfo.name || '').trim().slice(0, 20);
    if (!requestedName && !googleName) {
      return sendResponse(res, 400, false, "Name is required to create your Yaro ID.");
    }
    let approvedGoogleName = '';

    if (requestedName) {
      const nameError = validateNameAgainstPolicy(requestedName, namePolicy);
      if (!nameError) {
        approvedGoogleName = requestedName;
      } else {
        return sendResponse(res, 400, false, nameError);
      }
    }
    if (!approvedGoogleName && googleName) {
      const nameError = validateNameAgainstPolicy(googleName, namePolicy);
      if (!nameError) {
        approvedGoogleName = googleName;
      } else {
        approvedGoogleName = getDefaultNameForPolicy(googleName, namePolicy);
      }
    }
    if (!approvedGoogleName) {
      return sendResponse(res, 400, false, "Name is required to create your Yaro ID.");
    }

    const emailMatchList = buildEmailMatchConditions(normalizedEmail);
    const existingEmailUser = normalizedEmail
      ? await User.findOne({
          $or: emailMatchList,
          role: { $in: [...APP_ACCOUNT_ROLES, "User", "Host"] },
          $and: [notDeletedFilter],
        }).sort({ createdAt: 1, userId: 1 })
      : null;
    if (existingEmailUser) {
      const userBan = await checkUserBanStatus(existingEmailUser);
      if (userBan.isBanned) {
        return sendResponse(
          res,
          403,
          false,
          userBan.banInfo?.banReason || "Your account has been restricted by administration.",
          formatBanPayload(userBan.banInfo, 'USER'),
          undefined,
          "ACCOUNT_BANNED"
        );
      }

      if (!payload.email_verified) {
        return sendResponse(res, 403, false, "Google email must be verified");
      }
      if (!existingEmailUser.userId) {
        existingEmailUser.userId = await generateUniqueId();
      }
      existingEmailUser.googleId = googleUserInfo.googleId;
      if (normalizedEmail && (!existingEmailUser.email || existingEmailUser.email.toLowerCase() !== normalizedEmail)) {
        existingEmailUser.email = normalizedEmail;
      }
      existingEmailUser.emailVerified = true;
      existingEmailUser.device = existingEmailUser.device || { createdDeviceId: "", currentDeviceId: "", loggedInDeviceIds: [] };
      if (!existingEmailUser.device.createdDeviceId) existingEmailUser.device.createdDeviceId = deviceId || '';
      if (deviceId && !existingEmailUser.device.loggedInDeviceIds.includes(deviceId)) {
        existingEmailUser.device.loggedInDeviceIds.push(deviceId);
      }
      existingEmailUser.device.currentDeviceId = deviceId || existingEmailUser.device.currentDeviceId;
      const accessToken = await generateToken(existingEmailUser.userId.toString(), "access");
      const refreshToken = await generateToken(existingEmailUser.userId.toString(), "refresh");
      existingEmailUser.refreshToken = refreshToken;
      existingEmailUser.activeToken = accessToken;
      await existingEmailUser.save();
      return sendResponse(res, 200, true, "Google account linked successfully", {
        accessToken,
        refreshToken,
        userId: existingEmailUser.userId,
        role: existingEmailUser.role,
        gender: existingEmailUser.gender,
        isAccount: true,
      });
    }

    if (userFrom === "app" && deviceId) {
      const check = await checkAndLockDeviceRegistration(deviceId, undefined, true);
      if (!check.allowed) {
        return sendResponse(
          res,
          400,
          false,
          check.message || `Registration limit reached for this device (Limit: ${check.maxAllowed || 1}). Contact Admin to increase your device registration limit.`,
          undefined,
          undefined,
          check.code || "DEVICE_REGISTRATION_LIMIT_REACHED"
        );
      }
    }

    let image;
    switch (gender) {
      case "male": {
        image = "https://api.yaroapp.in/uploads/avatars/male_default.webp";
        break;
      }
      case "female": {
        image = "https://api.yaroapp.in/uploads/avatars/female_default.webp";
        break;
      }
      default: {
        image = "";
      }
    }

    const userId = await generateUniqueId();
    const finalGoogleImage = (req.body?.avatar || req.body?.image)
      ? String(req.body.avatar || req.body.image)
      : image;

    const welcomeCosmetics = await getNewUserWelcomeCosmetics();

    const newUser = new User({
      userId,
      name: approvedGoogleName,
      email: googleUserInfo.email,
      role: UserRole.USER,
      googleId: googleUserInfo.googleId,
      gender,
      image: finalGoogleImage,
      authType: "google",
      emailVerified: payload.email_verified || false,
      language: normalizedLanguage,
      country: userCountry,
      age: userAge,
      profileCompleted: true,
      welcomeRewardClaimed: true,
      diamonds: (process.env.ENABLE_TEST_DIAMONDS === 'true' && process.env.NODE_ENV !== 'production') ? 1000000 : 500,
      equippedFrame: welcomeCosmetics.equippedFrame,
      equippedFrameAsset: welcomeCosmetics.equippedFrameAsset,
      equippedTag: welcomeCosmetics.equippedTag,
      equippedTagAsset: welcomeCosmetics.equippedTagAsset,
      equippedEntryTag: welcomeCosmetics.equippedEntryTag,
      storeInventory: welcomeCosmetics.storeInventory,
      device: {
        createdDeviceId: String(deviceId || `google_${userId}`).trim(),
        currentDeviceId: String(deviceId || `google_${userId}`).trim(),
        loggedInDeviceIds: deviceId ? [deviceId] : [`google_${userId}`],
      },
    });

    const accessToken = await generateToken(newUser.userId.toString(), "access");
    const refreshToken = await generateToken(newUser.userId.toString(), "refresh");
    newUser.refreshToken = refreshToken;
    newUser.activeToken = accessToken;
    const userCreated = await newUser.save();

    try {
      if (RechargeHistory && typeof RechargeHistory.create === 'function') {
        await RechargeHistory.create({
          userId: userCreated.userId,
          type: 'online' as any,
          diamonds: 500,
          coins: 0,
          amount: 0,
          currency: 'INR',
          status: 'COMPLETED',
          settlementStatus: 'SETTLED',
          date: new Date(),
          processedAt: new Date(),
          productId: 'WELCOME_BONUS',
          rawGoogleData: { note: '500 Coins Welcome Bonus on Registration' },
        });
      }
    } catch (rechargeLogErr) {
      console.warn('Failed to record welcome bonus recharge history:', rechargeLogErr);
    }

    return sendResponse(res, 201, true, "Google signup successful", { accessToken, refreshToken, userId: userCreated.userId, role: userCreated.role, gender: userCreated.gender, isAccount: true });

  } catch (error: any) {
    if (error?.code === 11000) return sendResponse(res, 409, false, "An app account with this email or phone number already exists. Please sign in.");
    if (error instanceof GoogleIdTokenVerificationError) {
      console.warn("[GOOGLE AUTH] Token rejected: " + error.reason + "; allowed audience count=" + config.GOOGLE_CLIENT_IDS.length);
      await Logger("googleAuth", error.originalError);
      return sendResponse(
        res,
        401,
        false,
        "Google sign-in could not be verified. Please try again.",
        undefined,
        undefined,
        "INVALID_GOOGLE_TOKEN"
      );
    }
    await Logger("googleAuth", error);
    return sendResponse(res, 500, false, error.message || "Internal Server Error");
  }
};

// ==================== REFRESH TOKEN ====================
export const userRefreshToken = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { token } = req.body;
    if (!token) {
      return sendResponse(res as any, 400, false, "Refresh token is required");
    }

    jwt.verify(token, config.JWT_REFRESH_SECRET as string, async (err: any, decoded: any) => {
      if (err) {
        return sendResponse(res as any, 401, false, "Invalid refresh token");
      }

      const user = await User.findOne({
        userId: decoded.userId,
        $or: [{ isDeleted: false }, { isDeleted: { $exists: false } }],
      });
      if (!user) {
        return sendResponse(res as any, 404, false, "Account deleted or not found");
      }

      // Check device ban
      const reqDeviceId = String(req.headers?.['x-device-id'] || req.body?.deviceId || '').trim();
      if (reqDeviceId) {
        const deviceBan = await checkDeviceBanStatus(reqDeviceId);
        if (deviceBan.isBanned) {
          return sendResponse(
            res as any,
            403,
            false,
            deviceBan.banInfo?.banReason || "This device has been restricted by administration.",
            formatBanPayload(deviceBan.banInfo, 'DEVICE'),
            undefined,
            "DEVICE_BANNED"
          );
        }
      }

      // Check user ban
      const userBan = await checkUserBanStatus(user);
      if (userBan.isBanned) {
        return sendResponse(
          res as any,
          403,
          false,
          userBan.banInfo?.banReason || "Your account has been restricted by administration.",
          formatBanPayload(userBan.banInfo, 'USER'),
          undefined,
          "ACCOUNT_BANNED"
        );
      }

      const accessToken = generateToken(decoded.userId, "access");

      return sendResponse(res, 200, true, "New access token generated", { accessToken });
    });
  } catch (error) {
    await Logger("refreshToken", error);
    return sendResponse(res, 500, false, "Internal Server Error");
  }
};

// ==================== LINK ACCOUNT ====================
export const linkAccount = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { googleIdToken, phoneToken, phoneNumber } = req.body;

    if (!userId) return sendResponse(res, 401, false, "Unauthorized");

    const user = await User.findOne({ userId: Number(userId), role: { $in: APP_ACCOUNT_ROLES }, isDeleted: false });
    if (!user) return sendResponse(res, 404, false, "User not found");

    if (googleIdToken) {
      const ticket = await verifyGoogleIdToken(googleIdToken);
      const payload = ticket.getPayload();

      if (!payload) return sendResponse(res, 400, false, "Invalid Google credentials");

      const existingGoogle = await User.findOne({ googleId: payload.sub, role: { $in: APP_ACCOUNT_ROLES }, isDeleted: false });
      if (existingGoogle && existingGoogle.userId !== user.userId) {
        return sendResponse(res, 409, false, "This Google account is already linked to another user");
      }

      user.googleId = payload.sub;
      user.email = payload.email;
      user.emailVerified = payload.email_verified || false;
      await user.save();

      return sendResponse(res, 200, true, "Google account linked successfully", user);
    }

    if (phoneToken && phoneNumber) {
      const decodedToken = await admin.auth().verifyIdToken(phoneToken);
      if (!decodedToken?.phone_number) {
        return sendResponse(res, 400, false, "Invalid Firebase token");
      }

      const existingPhone = await User.findOne({ phoneNumber, role: { $in: APP_ACCOUNT_ROLES }, isDeleted: false });
      if (existingPhone && existingPhone.userId !== user.userId) {
        return sendResponse(res, 409, false, "This Phone number is already linked to another user");
      }

      user.phoneNumber = phoneNumber;
      user.phoneVerified = true;
      await user.save();

      return sendResponse(res, 200, true, "Phone number linked successfully", user);
    }

    return sendResponse(res, 400, false, "Provide either googleIdToken or phoneToken with phoneNumber");
  } catch (error: any) {
    if (error instanceof GoogleIdTokenVerificationError) {
      console.warn("[GOOGLE LINK] Token rejected: " + error.reason + "; allowed audience count=" + config.GOOGLE_CLIENT_IDS.length);
      await Logger("linkAccount", error.originalError);
      return sendResponse(
        res,
        401,
        false,
        "Google account could not be verified. Please try again.",
        undefined,
        undefined,
        "INVALID_GOOGLE_TOKEN"
      );
    }
    await Logger("linkAccount", error);
    return sendResponse(res, 500, false, error.message);
  }
};
