import { Response } from "express";
import { User } from "../models/user.model";
import { getAccountRoleScope, isAppRole } from "../utils/accountScope";
import sendResponse from "../utils/reponse";
import admin from "firebase-admin";
import { AuthRequest } from "../middlewares/authorize.middleware";
import { Query } from "mongoose";
import { BlockedUser } from "../models/blockedUser.model";
import { RechargeHistory } from "../models/RechargeHistory"; // Import Model
import { DefaultBio } from '../models/defaultBio.model';
import { Agency } from "../models/agency.model";
import { CoinsTransaction } from "../models/spentCoinModel";
import HostLevel from "../models/hostLevel.model";
import { BeansPlan } from "../models/beansPlan.model";
import mongoose from "mongoose";
import { IdentityEntitlement } from "../models/identityEntitlement.model";
import { IdentityResolverService } from "../services/identityResolver.service";
import { Room } from "../models/room.model";
import { GiftTransaction } from "../gift/gift.model";
import { Family } from "../models/family.model";
import { Couple } from "../models/couple.model";
import { StoreItem } from "../models/storeItem.model";
import { EntryEffect } from "../models/entryEffect.model";
import SystemConfig from "../models/systemConfig.model";

// import { deleteFromS3, uploadToS3 } from "../utils/uploadS3";
import { generateOtp, sendCustomEmail, sendOtpForEmailVerification } from "../utils/otp";
import OtpModel from "../models/otp.model";
import { Logger } from "../utils/logger";
import { verifyFirebasePhoneToken } from "../utils/firebasePhoneVerification";
import { UserInterface } from "../interfaces/user.interface";
import { getAllHostsService, invalidateHostCache } from "../services/user.service";
import { getIO, getUserRoom } from "../sockets";
import { Gender, TransactionType, RechargeType } from "../constants/user";
import HelpRequest from "../models/help.model";
import DeletionRequest from "../models/deletionRequest.model";
import { deleteImageFromCloudinary } from "../utils/cloudinary";
import { getAccessibleUserFilter } from "./formsController";
import { generateSecureHash } from "../utils/passwordHelper";
import { PANEL_ACCOUNT_ROLES } from "../utils/accountScope";
import { HierarchyScopeService } from "../utils/hierarchyScope";
import { checkIdTaken } from './uniqueIdRequest.controller';
import Host from "../models/host.model";
import { validateAvatarSecurity } from "../utils/avatarSecurity";
import { getNamePolicy, validateNameAgainstPolicy } from "../services/namePolicy.service";

const escapeUserRegex = (val: string): string => val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const ACTIVE_USER_FILTER = {
  isDeleted: { $ne: true },
  status: { $ne: 'Deleted' },
};

export const findUserByAnyIdentifier = async (
  rawIdentifier: string,
  extraFilter: Record<string, any> = {},
  lean = false
): Promise<any> => {
  const trimmed = String(rawIdentifier || '').trim();
  if (!trimmed) return null;

  const cleanHandle = trimmed.replace(/^@+/, '');
  const escaped = escapeUserRegex(trimmed);
  const escapedHandle = escapeUserRegex(cleanHandle);
  const numVal = Number(trimmed);
  const orConditions: any[] = [
    { meethiId: trimmed },
    { customDisplayId: trimmed },
    { equippedCustomId: trimmed },
    { uniqueId: trimmed },
    { displayId: trimmed },
    { officialDisplayId: trimmed },
    { equippedVipId: trimmed },
    { employeeCode: trimmed },
    { specialCode: trimmed },
    { userName: trimmed },
    { userName: cleanHandle },
    { phoneNumber: trimmed },
    { email: trimmed.toLowerCase() },
    { email: { $regex: new RegExp(`^${escaped}$`, 'i') } },
    { userName: { $regex: new RegExp(`^${escapedHandle}$`, 'i') } },
  ];

  if (!isNaN(numVal) && Number.isFinite(numVal) && /^\d+$/.test(trimmed)) {
    orConditions.unshift({ userId: numVal });
  }
  if (mongoose.Types.ObjectId.isValid(trimmed)) {
    orConditions.unshift({ _id: new mongoose.Types.ObjectId(trimmed) });
  }

  const query = {
    ...ACTIVE_USER_FILTER,
    ...extraFilter,
    $or: orConditions,
  };

  let found = lean ? await User.findOne(query).lean() : await User.findOne(query);
  if (!found) {
    const entitlement = await IdentityEntitlement.findOne({
      type: { $in: ['unique_id', 'official_id'] },
      'config.displayId': trimmed,
      status: 'active',
    })
      .select('userId userObjectId')
      .lean();
    if (entitlement) {
      const fallbackOr: any[] = [];
      if (entitlement.userObjectId) fallbackOr.push({ _id: entitlement.userObjectId });
      if (entitlement.userId) fallbackOr.push({ userId: Number(entitlement.userId) });
      if (fallbackOr.length > 0) {
        const fbQuery = { ...ACTIVE_USER_FILTER, ...extraFilter, $or: fallbackOr };
        found = lean ? await User.findOne(fbQuery).lean() : await User.findOne(fbQuery);
      }
    }
  }
  return found;
};


// set user name by authorized users
export const setUserName = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, isUserName } = req.user || {};
    const userName = String(req.body?.userName || '').trim();

    if (isUserName) {
      return sendResponse(res, 400, false, "UserName update only one time");
    }
    if (!userId || !userName) {
      return sendResponse(res, 400, false, "UserName is required");
    }
    if (userName.length < 3 || userName.length > 20) {
      return sendResponse(res, 400, false, "Username must be between 3 and 20 characters");
    }
    const nameError = validateNameAgainstPolicy(userName, await getNamePolicy(), false);
    if (nameError) return sendResponse(res, 400, false, nameError);
    const targetId = Number(userId)
    const checkAvailable = await User.findOne({ userName: new RegExp(`^${userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    if (!checkAvailable) {
      await User.findOneAndUpdate({ userId: targetId }, { userName, isUserName: true }, { new: true });
      return sendResponse(res, 200, true, "UserName updated successfully");
    }
    // BUG-04 FIX: success must be false when username is taken
    return sendResponse(res, 400, false, "Not Available");

  } catch (error: any) {
    await Logger("Set Name Error", error)
    return sendResponse(res, 500, false, "Please try after some time");
  }
};

export const checkUsernameAvailability = async (req: AuthRequest, res: Response) => {
  try {
    const rawUsername = String(req.query.username || '').trim();
    if (!rawUsername) {
      return sendResponse(res, 400, false, "Username is required");
    }
    const nameError = validateNameAgainstPolicy(rawUsername, await getNamePolicy(), false);
    if (nameError) {
      return sendResponse(res, 200, true, "Username check complete", { available: false, message: nameError });
    }
    const currentUserId = req.user?.userId;
    const escapedUsername = rawUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const existing = await User.findOne({
      userName: new RegExp(`^${escapedUsername}$`, 'i'),
      userId: { $ne: Number(currentUserId) || -1 },
    });
    if (existing) {
      return sendResponse(res, 200, true, "Username check complete", { available: false, message: "Username is already taken" });
    }
    return sendResponse(res, 200, true, "Username check complete", { available: true, message: "Username is available" });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || "Failed to check username availability");
  }
};

// email verification by authorized users
export const emailVerification = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { email } = req.body;

    if (!userId || !email) {
      return sendResponse(res, 400, false, "Email is required");
    }
    const targetId = Number(userId)
    let user = await User.findOne({ email });

    if (!user) {
      // If email doesn't exist, create a new user
      user = await User.findOneAndUpdate({ userId: targetId }, { email }, { new: true });
    }

    const otp = generateOtp();
    await OtpModel.create({ userId: targetId, otp }); // Saving OTP in the DB properly
    await sendOtpForEmailVerification(email, otp);

    return sendResponse(res, 200, true, "OTP sent successfully to email");
  } catch (error: any) {
    await Logger("emailVerification", error)
    return sendResponse(res, 500, false, error.message);
  }
};

// verify otp from email by authorized users
export const otpVerification = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { otp } = req.body;
    const targetId = Number(userId)
    if (!userId || !otp) {
      return sendResponse(res, 400, false, "otp is required")
    }

    const user = await OtpModel.findOne({ userId: targetId })

    if (!user) {
      return sendResponse(res, 404, false, "user not Found")
    }
    if (Number(user.otp) == otp) {
      await User.findOneAndUpdate({ userId }, { isEmailVerified: true }, { new: true })
      return sendResponse(res, 200, true, "email verified successfully")
    }

    return sendResponse(res, 200, true, "Invalid Otp")
  } catch (error: any) {
    await Logger("otpVerification", error)
    return sendResponse(res, 500, false, error.message)
  }
};

export const setVerifiedPhone = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { phoneNumber, firebaseIdToken } = req.body;

    if (!userId || !phoneNumber || !firebaseIdToken) {
      return sendResponse(res, 400, false, "Phone number and Firebase verification are required");
    }

    const verification = await verifyFirebasePhoneToken(firebaseIdToken, phoneNumber);
    if (!verification.success) {
      return sendResponse(res, 401, false, verification.message);
    }

    const digits = String(phoneNumber).replace(/\D/g, "");
    const lastTenDigits = digits.slice(-10);
    const existingUser = await User.findOne({
      userId: { $ne: Number(userId) },
      isDeleted: false,
      phoneNumber: { $regex: new RegExp(`${lastTenDigits}$`) },
    }).lean();

    if (existingUser) {
      return sendResponse(res, 409, false, "This phone number is already linked to another account");
    }

    const updatedUser = await User.findOneAndUpdate(
      { userId: Number(userId), isDeleted: false },
      { phoneNumber: String(phoneNumber).trim(), phoneVerified: true },
      { new: true }
    );

    if (!updatedUser) {
      return sendResponse(res, 404, false, "User not found");
    }

    return sendResponse(res, 200, true, "Phone verified successfully", updatedUser);
  } catch (error: any) {
    await Logger("Set Verified Phone Error", error);
    return sendResponse(res, 500, false, error.message || "Please try again later");
  }
};
// get users with role based access
export const getUsers = async (req: AuthRequest, res: Response) => {
  try {
    const { role, userId } = req.user || {};
    const { page = 1, limit = 10, role: targetRole, search, startDate, endDate } = req.query;

    const pageNumber = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNumber = Math.max(1, parseInt(limit as string, 10) || 10);
    const skip = (pageNumber - 1) * limitNumber;

    const requesterRoleNorm = String(role || '').toLowerCase().replace(/[-_\s]/g, '');
    const isAdminRequester = ['owner', 'superadmin', 'admin', 'operator', 'customersupport', 'countrymanager', 'statemanager', 'bdleader', 'bd', 'agency'].includes(requesterRoleNorm);
    const { status, appOnly } = req.query;

    // Public / App user search support across all user roles (only for non-admin requests)
    if (search && !isAdminRequester) {
      const searchStr = String(search).trim();
      const escapedSearch = searchStr.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');
      const orConditions: any[] = [
        { name: searchRegex },
        { userName: searchRegex },
        { meethiId: searchRegex },
        { phoneNumber: searchRegex },
        { equippedVipId: searchRegex },
        { customDisplayId: searchRegex },
        { equippedCustomId: searchRegex },
        { displayId: searchRegex },
        { uniqueId: searchRegex },
        { officialDisplayId: searchRegex },
        {
          $expr: {
            $regexMatch: {
              input: { $toString: { $ifNull: ["$userId", ""] } },
              regex: escapedSearch,
              options: "i",
            },
          },
        },
      ];
      if (!isNaN(Number(searchStr))) {
        orConditions.push({ userId: Number(searchStr) });
      }
      const searchFilter: any = {
        isDeleted: { $ne: true },
        isBlocked: { $ne: true },
        $or: orConditions,
      };
      const totalUsers = await User.countDocuments(searchFilter);
      const users = await User.find(searchFilter)
        .select("country age userId meethiId name userName image gender level isOnline role isVerified isActive bio languages equippedVipId customDisplayId equippedCustomId displayId uniqueId isBanned banType")
        .sort({ isOnline: -1, createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean();

      return sendResponse(res, 200, true, "Users fetched successfully", {
        users,
        usersData: {
          users,
          totalUsers,
          currentPage: pageNumber,
          totalPages: Math.ceil(totalUsers / limitNumber),
          limit: limitNumber,
        }
      });
    }

    if (['owner', 'operator', 'superadmin', 'admin', 'customersupport', 'countrymanager', 'statemanager', 'bdleader', 'bd', 'agency'].includes(requesterRoleNorm)) {
      const filter: any = {
        ...ACTIVE_USER_FILTER,
      };

      if (['countrymanager', 'statemanager', 'bdleader', 'bd', 'agency'].includes(requesterRoleNorm) && req.user?.id) {
        Object.assign(filter, HierarchyScopeService.buildUserScope({ id: String(req.user.id), role: role || '' }));
      }

      if (status === 'suspended' || status === 'banned') {
        filter.$or = [{ isBanned: true }, { isBlocked: true }];
      }

      if (targetRole && targetRole !== 'all') {
        filter.role = targetRole;
      } else if (appOnly === 'true' && !status && !String(search || '').trim()) {
        filter.role = { $nin: PANEL_ACCOUNT_ROLES };
      }

      if (startDate || endDate) {
        const createdAtFilter: any = {};
        if (startDate) {
          const start = new Date(startDate as string);
          if (!isNaN(start.getTime())) {
            createdAtFilter.$gte = start;
          }
        }
        if (endDate) {
          const end = new Date(endDate as string);
          if (!isNaN(end.getTime())) {
            if (typeof endDate === 'string' && endDate.length <= 10) {
              end.setHours(23, 59, 59, 999);
            }
            createdAtFilter.$lte = end;
          }
        }
        if (Object.keys(createdAtFilter).length > 0) {
          filter.createdAt = createdAtFilter;
        }
      }

      if (search) {
        const searchStr = String(search).trim();
        const escapedSearch = searchStr.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        const searchRegex = new RegExp(escapedSearch, 'i');
        const orConditions: any[] = [
          { name: searchRegex },
          { email: searchRegex },
          { userName: searchRegex },
          { phoneNumber: searchRegex },
          { meethiId: searchRegex },
          { employeeCode: searchRegex },
          { specialCode: searchRegex },
          { referralCode: searchRegex },
          { equippedVipId: searchRegex },
          { customDisplayId: searchRegex },
          { equippedCustomId: searchRegex },
          { displayId: searchRegex },
          { uniqueId: searchRegex },
          { officialDisplayId: searchRegex },
          {
            $expr: {
              $regexMatch: {
                input: { $toString: { $ifNull: ["$userId", ""] } },
                regex: escapedSearch,
                options: "i",
              },
            },
          },
        ];
        if (!isNaN(Number(searchStr))) {
          orConditions.push({ userId: Number(searchStr) });
        }
        if (mongoose.Types.ObjectId.isValid(searchStr)) {
          orConditions.push({ _id: new mongoose.Types.ObjectId(searchStr) });
        }
        if (filter.$or) {
          filter.$and = [...(filter.$and || []), { $or: filter.$or }, { $or: orConditions }];
          delete filter.$or;
        } else {
          filter.$or = orConditions;
        }
      }

      const totalUsers = await User.countDocuments(filter);
      const users = await User.find(filter)
        .select("country age userId meethiId name userName coins diamonds isBlocked isBanned banType banReason bannedAt bannedUntil bannedByName hasVideoAccess canWatchTogether createdAt role email phoneNumber image avatar gender level isVIP employeeCode specialCode equippedVipId customDisplayId equippedCustomId displayId uniqueId")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean();

      return sendResponse(res, 200, true, "Users fetched successfully", {
        users,
        usersData: {
          users,
          totalUsers,
          currentPage: pageNumber,
          totalPages: Math.ceil(totalUsers / limitNumber),
          limit: limitNumber,
        }
      });
    }

    switch (role) {
      case "host": {
        const host = await User.findOne({ userId, ...ACTIVE_USER_FILTER })
          .select("country age userId name email phoneNumber gender role bio image audio coins diamonds isBlocked emailVerified phoneVerified language frameId isUserName userName isActive level faceVerificationStatus kycVerificationStatus profileCompleted welcomeRewardClaimed referralClaimed referralCode equippedFrame equippedFrameAsset equippedMicWave equippedChatBubble equippedChatBubbleAsset equippedEntry equippedEntryAsset equippedTassel equippedTasselAsset equippedEntrance equippedEntranceAsset storeInventory")
          .lean();
        if (host && host.level === undefined) host.level = 6;
        return sendResponse(res, 200, true, "User fetched successfully", { user: host });
      }

      case "user": {
        const user = await User.findOne({ userId, ...ACTIVE_USER_FILTER })
          .select("country age userId name email gender phoneNumber role bio image coins diamonds isBlocked emailVerified phoneVerified language isUserName userName isActive level faceVerificationStatus kycVerificationStatus profileCompleted welcomeRewardClaimed referralClaimed referralCode equippedFrame equippedFrameAsset equippedMicWave equippedChatBubble equippedChatBubbleAsset equippedEntry equippedEntryAsset equippedTassel equippedTasselAsset equippedEntrance equippedEntranceAsset storeInventory")
          .lean();
        if (user && user.level === undefined) user.level = 6;
        return sendResponse(res, 200, true, "User fetched successfully", { user });
      }

      default:
        return sendResponse(res, 403, false, "Access Denied");
    }
  } catch (error: any) {
    await Logger("getUsers", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// get user by query with role based access
export const getUserById = async (req: AuthRequest, res: Response) => {
  try {
    const { role } = req.user || {};
    const { userId } = req.params;
    const { name, email, phoneNumber } = req.query;

    const requesterRoleNorm = String(role || '').toLowerCase().replace(/[-_\s]/g, '');
    const allowedPanelLookupRoles = ['owner', 'operator', 'superadmin', 'admin', 'countrymanager', 'statemanager', 'customersupport'];

    if (!allowedPanelLookupRoles.includes(requesterRoleNorm)) {
      if (['user', 'host'].includes(requesterRoleNorm)) {
        return sendResponse(res, 403, false, "Access Denied - Users cannot fetch details");
      }
      return sendResponse(res, 403, false, "Access Denied");
    }

    let user: any = null;
    if (userId) {
      user = await findUserByAnyIdentifier(String(userId));
    }

    if (!user && (name || email || phoneNumber)) {
      const query: any = { ...ACTIVE_USER_FILTER };
      if (name) query.name = String(name).trim();
      if (email) query.email = String(email).trim().toLowerCase();
      if (phoneNumber) query.phoneNumber = String(phoneNumber).trim();
      user = await User.findOne(query);
    }

    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    return sendResponse(res, 200, true, "User fetched successfully", { user });
  } catch (error: any) {
    await Logger("getUserById", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// update user by userID with role based update 
export const updateUser = async (req: AuthRequest, res: Response) => {
  try {
    const { name, phoneNumber, bio, role, coins, diamonds, language, gender, phoneVerified, image, profilePic, country, age, password, level, hostTypes, hostingTypes, canVoiceCall, canVideoCall, canRoomHost, isActive } = req.body;
    const { role: requesterRole, userId: requesterId } = req.user || {};

    let targetUserId: string;

    // Determine the target user ID based on the requester's role
    if (requesterRole === "user" || requesterRole === "host") {
      // A regular user can only update their own profile
      if (!requesterId) {
        return sendResponse(res, 400, false, "Requester ID missing");
      }
      targetUserId = String(requesterId);
    } else if (["owner", "operator", "superAdmin", "admin"].includes(requesterRole || '')) {
      // superAdmin, owner, operator, and admin can update any user by providing userId in params
      if (!req.params.userId) {
        return sendResponse(res, 400, false, "User ID is required in URL");
      }
      targetUserId = req.params.userId;
    } else {
      // For any other unexpected role
      return sendResponse(res, 403, false, "Access Denied: Invalid requester role");
    }

    // 🔍 Find the user to update
    const userToUpdate: UserInterface | null = await User.findOne({ userId: targetUserId, isDeleted: false });
    if (!userToUpdate) {
      return sendResponse(res, 404, false, "User not found");
    }

    if (userToUpdate.isBlocked) {
      return sendResponse(res, 403, false, "User is blocked and cannot be updated");
    }

    if (role !== undefined && isAppRole(role) !== isAppRole(userToUpdate.role || '')) {
      return sendResponse(res, 409, false, "App and panel accounts are separate. Create or update the account in the correct portal.");
    }

    if (userToUpdate.role === 'host' && bio !== undefined && String(bio).trim() !== '') {
      const isUnchangedBio = String(bio).trim() === String(userToUpdate.bio || '').trim();
      if (!isUnchangedBio) {
        const approvedBio = await DefaultBio.exists({ text: String(bio).trim(), audience: 'host', isActive: true });
        if (!approvedBio) {
          return sendResponse(res, 400, false, 'Host bio must be selected from the approved App Management list');
        }
      }
    }

    // Initialize with the specific interface for type safety
    const updatedFields: Partial<UserInterface> = {};

    // 👑 STRICT RESTRICTION: Only Platform Owner panel can edit or assign custom User IDs!
    const customIdAttempt = req.body.customDisplayId || req.body.customUserId || req.body.newUserId || req.body.equippedCustomId;
    if (customIdAttempt !== undefined && String(customIdAttempt).trim() !== '') {
      if (requesterRole !== 'owner') {
        return sendResponse(res, 403, false, 'Permission Denied: Only Platform Owner panel can create or edit custom User IDs.');
      }
      const cleanCustomId = String(customIdAttempt).trim();
      const { isTaken, existingUser } = await checkIdTaken(cleanCustomId, String(userToUpdate._id));
      if (isTaken && existingUser && String(existingUser.id) !== String(userToUpdate._id)) {
        return sendResponse(res, 409, false, `ID "${cleanCustomId}" is already taken by user "${existingUser.name}" (ID: ${existingUser.userId})`);
      }
      updatedFields.customDisplayId = cleanCustomId;
      updatedFields.equippedCustomId = cleanCustomId;
      updatedFields.uniqueId = cleanCustomId;
      updatedFields.displayId = cleanCustomId;
      updatedFields.meethiId = cleanCustomId;

      await IdentityEntitlement.findOneAndUpdate(
        { userObjectId: userToUpdate._id, type: 'unique_id' },
        {
          $set: {
            userId: userToUpdate.userId,
            userObjectId: userToUpdate._id,
            type: 'unique_id',
            config: { displayId: cleanCustomId, badgeName: 'Owner Custom VIP ID', badgeIconUrl: '' },
            status: 'active',
            grantSource: 'owner_custom_id',
            grantReason: 'Custom ID assigned by Owner Panel',
            startsAt: new Date(),
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000 * 50),
          },
        },
        { upsert: true, new: true }
      );
    }

    // 📞 Check for duplicate phoneNumber
    if (phoneNumber && phoneNumber !== userToUpdate.phoneNumber) {
      const existingPhone = await User.findOne({ phoneNumber, role: { $in: getAccountRoleScope(userToUpdate.role || '') }, isDeleted: false });
      if (existingPhone && existingPhone.userId !== userToUpdate.userId) { // Ensure it's not the same user
        return sendResponse(res, 400, false, "Phone number already in use by another user");
      }
      updatedFields.phoneNumber = phoneNumber;
    }

    if (name !== undefined) {
      const trimmedName = String(name).trim();
      if (!trimmedName) {
        return sendResponse(res, 400, false, "Name cannot be empty");
      }
      if (trimmedName.length > 20) {
        return sendResponse(res, 400, false, "Name cannot exceed 20 characters");
      }
      if (trimmedName !== String(userToUpdate.name || '').trim()) {
        const nameError = validateNameAgainstPolicy(trimmedName, await getNamePolicy());
        if (nameError) return sendResponse(res, 400, false, nameError);
      }
    }

    if (age !== undefined) {
      const numAge = Number(age);
      if (!Number.isInteger(numAge) || numAge < 18 || numAge > 120) {
        return sendResponse(
          res,
          400,
          false,
          "You must be at least 18 years old to use Yaro.",
          undefined,
          undefined,
          "AGE_RESTRICTED"
        );
      }
    }

    // Image security check: support both image and profilePic fields safely
    const rawImage = image !== undefined ? image : profilePic;
    let cleanImage: string | undefined;
    if (rawImage !== undefined && rawImage !== null && String(rawImage).trim() !== "") {
      const validation = validateAvatarSecurity(rawImage);
      if (!validation.valid || !validation.cleanAvatar) {
        return sendResponse(res, 400, false, validation.error || "Invalid avatar image format");
      }
      cleanImage = validation.cleanAvatar;
    }

    // 🛡️ Role-based permissions for what fields can be updated
    switch (requesterRole) {
      case "owner":
      case "operator":
      case "superAdmin":
      case "admin":
        // Admin staff can update all fields for any user
        if (name !== undefined) updatedFields.name = String(name).trim();
        if (bio !== undefined) updatedFields.bio = bio;
        if (coins !== undefined) updatedFields.coins = coins;
        if (diamonds !== undefined) updatedFields.diamonds = diamonds;
        if (role !== undefined) {
          updatedFields.role = role;
          if (role === 'host') {
            updatedFields.gender = Gender.FEMALE;
          }
        }
        if (gender !== undefined) updatedFields.gender = gender;
        if (language && Array.isArray(language)) updatedFields.language = language;
        if (phoneVerified !== undefined) updatedFields.phoneVerified = phoneVerified;
        if (country !== undefined) updatedFields.country = typeof country === "string" ? { name: country.trim(), code: "", flag: "" } : country;
        if (age !== undefined) updatedFields.age = Number(age);
        if (level !== undefined) updatedFields.level = level;
        if (cleanImage !== undefined) updatedFields.image = cleanImage;
        if (req.body.faceVerificationStatus !== undefined) updatedFields.faceVerificationStatus = req.body.faceVerificationStatus;
        if (req.body.kycVerificationStatus !== undefined) updatedFields.kycVerificationStatus = req.body.kycVerificationStatus;
        if (req.body.isProfileVerified !== undefined) updatedFields.isProfileVerified = Boolean(req.body.isProfileVerified);
        if (req.body.verifiedTitle !== undefined) {
          const verifiedTitle = String(req.body.verifiedTitle || '').trim();
          if (verifiedTitle.length > 60) {
            return sendResponse(res, 400, false, 'Verified title cannot exceed 60 characters');
          }
          updatedFields.verifiedTitle = verifiedTitle;
        }
        if (password !== undefined && password.trim() !== "") {
          updatedFields.password = await generateSecureHash(password);
        }
        break;

      case "host":
        // Host can update specific fields for any user (including themselves if targetUserId is their own)
        if (name !== undefined) updatedFields.name = String(name).trim();
        if (bio !== undefined) updatedFields.bio = bio;
        if (gender !== undefined) updatedFields.gender = gender;
        if (language && Array.isArray(language)) updatedFields.language = language;
        if (phoneVerified !== undefined) updatedFields.phoneVerified = phoneVerified;
        if (country !== undefined) updatedFields.country = typeof country === "string" ? { name: country.trim(), code: "", flag: "" } : country;
        if (age !== undefined) updatedFields.age = Number(age);
        if (cleanImage !== undefined) updatedFields.image = cleanImage;
        break;

      case "user":
        // A regular user can only update their own specific fields
        if (name !== undefined) updatedFields.name = String(name).trim();
        if (bio !== undefined) updatedFields.bio = bio;
        if (gender !== undefined) updatedFields.gender = gender;
        if (language && Array.isArray(language)) updatedFields.language = language;
        if (country !== undefined) updatedFields.country = typeof country === "string" ? { name: country.trim(), code: "", flag: "" } : country;
        if (age !== undefined) updatedFields.age = Number(age);
        if (cleanImage !== undefined) updatedFields.image = cleanImage;
        break;

      default:
        return sendResponse(res, 403, false, "Access Denied: Unknown role");
    }

    // 💾 Apply and save updates
    if (Object.keys(updatedFields).length > 0) {
      Object.assign(userToUpdate, updatedFields);
      await userToUpdate.save();

      if (coins !== undefined || diamonds !== undefined) {
        const { emitUserBalanceUpdated } = await import('../utils/balanceEmitter');
        emitUserBalanceUpdated(userToUpdate);
      }

      // If user is a host and avatar changed, update Host model too
      if (cleanImage !== undefined && userToUpdate.role === 'host') {
        await Host.updateOne(
          { hostId: userToUpdate.userId },
          { $set: { profilePhoto: cleanImage } }
        ).catch(() => { });
      }

      return sendResponse(res, 200, true, "User updated successfully", {
        user: userToUpdate,
        image: userToUpdate.image,
        profilePic: userToUpdate.image,
        avatarUrl: userToUpdate.image,
      });
    }

    return sendResponse(res, 400, false, "No valid fields to update");

  } catch (error: any) {
    await Logger("updateUser", error);
    return sendResponse(res, 500, false, error.message || "Internal server error");
  }
};

// user delete by userID with administrative roles
export const deleteUser = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.params;
    const { role, userId: requesterId } = req.user || {};

    // Allow if admin staff OR if user is deleting themselves
    if (!["owner", "operator", "superAdmin", "admin"].includes(role || "") && String(requesterId) !== String(userId)) {
      return sendResponse(res, 403, false, "Access Denied - Insufficient permissions to delete user");
    }

    const userToDelete = await User.findOne({ userId });
    if (!userToDelete) {
      return sendResponse(res, 404, false, "User not found");
    }

    // Firebase belongs to the app identity; deleting a panel account must not
    // remove the independent app login sharing its email or phone.
    const deletingAppAccount = isAppRole(userToDelete.role || '');
    if (deletingAppAccount && !admin.apps.length) {
      try {
        await import("../utils/pushNotification");
      } catch (e) {
        console.warn("Firebase was not initialized at user delete, doing lazy initialize:", e);
        admin.initializeApp();
      }
    }

    // 1. Delete Firebase Auth user if present
    if (deletingAppAccount && userToDelete.phoneNumber) {
      try {
        const firebaseUser = await admin.auth().getUserByPhoneNumber(userToDelete.phoneNumber);
        if (firebaseUser) {
          await admin.auth().deleteUser(firebaseUser.uid);
          console.log(`Successfully deleted Firebase user for phone: ${userToDelete.phoneNumber}`);
        }
      } catch (err: any) {
        if (err.code !== 'auth/user-not-found') {
          console.error(`Firebase delete phone error: ${err.message}`);
        }
      }
    }

    if (deletingAppAccount && userToDelete.email) {
      try {
        const firebaseUser = await admin.auth().getUserByEmail(userToDelete.email);
        if (firebaseUser) {
          await admin.auth().deleteUser(firebaseUser.uid);
          console.log(`Successfully deleted Firebase user for email: ${userToDelete.email}`);
        }
      } catch (err: any) {
        if (err.code !== 'auth/user-not-found') {
          console.error(`Firebase delete email error: ${err.message}`);
        }
      }
    }

    // 2. Remove associated Kyc documents
    try {
      const { Kyc } = await import("../models/kyc.model");
      await Kyc.deleteMany({ userId: userToDelete.userId });
    } catch (e: any) {
      console.warn("Could not clear KYC data:", e.message);
    }

    // 3. Remove associated Host records
    try {
      const HostModel = (await import("../models/host.model")).default;
      await HostModel.deleteMany({ hostId: userToDelete.userId });
    } catch (e: any) {
      console.warn("Could not clear Host data:", e.message);
    }

    // 4. Remove associated TempHost records
    try {
      const TempHostModel = (await import("../models/temp.host.model")).default;
      await TempHostModel.deleteMany({ userId: userToDelete.userId });
    } catch (e: any) {
      console.warn("Could not clear TempHost data:", e.message);
    }

    // 5. Remove associated BlockedUser records
    try {
      await BlockedUser.deleteMany({
        $or: [
          { userId: String(userToDelete.userId) },
          { blockedBy: String(userToDelete.userId) }
        ]
      });
    } catch (e: any) {
      console.warn("Could not clear BlockedUser records:", e.message);
    }

    // 6. Remove associated Agency records
    try {
      const { Agency } = await import("../models/agency.model");
      await Agency.deleteMany({ ownerId: userToDelete._id });
    } catch (e: any) {
      console.warn("Could not clear Agency records:", e.message);
    }

    // 7. Remove associated DeletionRequest records
    try {
      await DeletionRequest.deleteMany({ userId: userToDelete._id });
    } catch (e: any) {
      console.warn("Could not clear DeletionRequest records:", e.message);
    }

    // 8. Remove associated HelpRequest records
    try {
      await HelpRequest.deleteMany({ userId: userToDelete.userId });
    } catch (e: any) {
      console.warn("Could not clear HelpRequest records:", e.message);
    }

    // 9. Pull deleted user _id from all other users' blocked list
    try {
      await User.updateMany(
        { blockedUsers: userToDelete._id },
        { $pull: { blockedUsers: userToDelete._id } }
      );
    } catch (e: any) {
      console.warn("Could not update other users' blocked lists:", e.message);
    }

    // 10. Clear Redis online state
    try {
      const redis = (await import("../configs/redisConfig")).default;
      await redis.srem("online_users", String(userToDelete.userId));
    } catch (e: any) {
      console.warn("Could not srem from online_users:", e.message);
    }

    // 11. Broadcast force logout on Socket.IO
    try {
      const io = getIO();
      const userRoom = getUserRoom(String(userToDelete.userId));
      io.to(userRoom).emit("force_logout", { reason: "Account permanently deleted" });
      io.in(userRoom).disconnectSockets(true);
    } catch (e: any) {
      console.warn("Socket force logout warning:", e.message);
    }

    // 12. Hard delete User document itself from MongoDB
    await User.deleteOne({ _id: userToDelete._id });

    return sendResponse(res, 200, true, "User and all associated records permanently deleted successfully");
  } catch (error: any) {
    await Logger("deleteUser", error)
    return sendResponse(res, 500, false, error.message);
  }
};

// user block by userID with role only role superAdmin and admin with reason
export const blockUser = async (req: AuthRequest, res: Response) => {
  try {
    const { role = "", userId: adminId = "" } = req.user || {}; // Ensure role & adminId are strings
    const { userId } = req.params;
    const { reason } = req.body; // Block reason

    if (!role || !["owner", "operator", "superAdmin", "admin"].includes(role)) {
      return sendResponse(res, 403, false, "Permission denied");
    }

    // Check if user is already blocked
    const existingUser = await User.findOne({ userId, isDeleted: false });
    if (!existingUser) {
      return sendResponse(res, 404, false, "User not found");
    }

    if (existingUser.isBlocked) {
      return sendResponse(res, 400, false, "User is already blocked");
    }

    // Update user (Set isBlocked: true and clear active session)
    existingUser.isBlocked = true;
    existingUser.activeToken = "";
    existingUser.refreshToken = "";
    await existingUser.save();

    // Store block details in BlockedUser model
    await BlockedUser.create({
      userId,
      blockedBy: adminId,
      reason: reason || "Blocked by admin",
    });

    // Force disconnect active sockets for blocked user
    try {
      const io = getIO();
      const userRoom = getUserRoom(String(existingUser.userId));
      io.to(userRoom).emit("force_logout", {
        message: "Aapka account admin dwara block kar diya gaya hai.",
        code: "ACCOUNT_BLOCKED",
        reason: reason || "Account blocked by admin",
      });
      io.in(userRoom).disconnectSockets(true);
    } catch (e: any) {
      console.warn("Socket force logout error on block:", e.message);
    }

    return sendResponse(res, 200, true, "User blocked successfully");
  } catch (error: any) {
    await Logger("blockUser", error)
    return sendResponse(res, 500, false, error.message);
  }
};

// user unblock by userID
export const unblockUser = async (req: AuthRequest, res: Response) => {
  try {
    const { role } = req.user || {}; // Authenticated user
    const { userId } = req.params;

    if (!role || !["owner", "operator", "superAdmin", "admin"].includes(role)) {
      return sendResponse(res, 403, false, "Permission denied");
    }

    // Find the user
    const user = await User.findOne({ userId, isDeleted: false });

    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    // Check if the user is already unblocked
    if (!user.isBlocked) {
      return sendResponse(res, 400, false, "User is not blocked");
    }

    // Unblock the user (Set isBlocked: false)
    user.isBlocked = false;
    await user.save();

    // Remove from BlockedUser model
    await BlockedUser.deleteOne({ userId });

    return sendResponse(res, 200, true, "User unblocked successfully");
  } catch (error: any) {
    await Logger("unblockUser", error)
    return sendResponse(res, 500, false, error.message);
  }
};

// profile upload by only user and superAdmin
export const uploadImage = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { role = "", userId = "" } = req.user || {};
    const folderName = "profileImages"
    const targetUserId = parseInt(id)
    // Check user permission

    if (userId !== targetUserId && role !== 'superAdmin') {
      return sendResponse(res, 403, false, 'Permission denied')
    }

    if (!targetUserId) {
      return sendResponse(res, 400, false, 'User ID is required')
    }

    const { image } = req.body; // Expecting Cloudinary URL

    if (!image) {
      return sendResponse(res, 400, false, 'Image URL is required')
    }

    // Update User's image field in MongoDB
    const updatedUser = await User.findOneAndUpdate({ userId: targetUserId }, { image: image }, { new: true });

    if (!updatedUser) {
      // If user not updated, delete the image from Cloudinary
      await deleteImageFromCloudinary(image);
      return sendResponse(res, 404, false, 'User not found, image removed')
    }
    return sendResponse(res, 201, true, "image updated successfully")

  } catch (error: any) {
    await Logger("uploadImage", error)
    // Cleanup on error
    if (req.body.image) {
      await deleteImageFromCloudinary(req.body.image);
    }
    return sendResponse(res, 500, false, error.message)
  }
};

// get all hosts with role based access 
export const getAllHosts = async (req: AuthRequest, res: Response) => {
  try {
    const { role, userId } = req.user || {} as any;
    const page = parseInt((req.query.page as string) || "1", 10);
    const limit = parseInt((req.query.limit as string) || "10", 10);
    const search = req.query.search as string | undefined;
    const tab = (req.query.tab as string) || "All";
    const language = req.query.language as string | undefined;

    const hostsData = await getAllHostsService({ role, page, limit, userId, search, tab, language });

    return sendResponse(res, 200, true, "Hosts fetched successfully", { hostsData });
  } catch (error: any) {
    await Logger("getAllHosts", error);
    return sendResponse(res, error.message === "Access Denied" ? 403 : 500, false, error.message);
  }
};

// ============ Admin: Get all host-role users ============
export const getAdminHostUsers = async (req: AuthRequest, res: Response) => {
  try {
    const { role } = req.user || {};
    if (!["owner", "operator", "superAdmin", "admin"].includes(role || "")) {
      return sendResponse(res, 403, false, "Unauthorized access");
    }

    const page = parseInt((req.query.page as string) || "1", 10);
    const limit = parseInt((req.query.limit as string) || "20", 10);
    const search = (req.query.search as string) || "";
    const skip = (page - 1) * limit;

    const filter: Record<string, any> = { role: "host", isDeleted: false };
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: "i" } },
        { phoneNumber: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
      ];
    }

    const [hosts, total, maxLevelDoc] = await Promise.all([
      User.find(filter)
        .select("country age userId name image phoneNumber email gender level coins diamonds isBlocked isOnline isActive country language agencyId createdAt")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean() as any,
      User.countDocuments(filter),
      HostLevel.findOne().sort({ level: -1 }).lean(),
    ]);

    const maxLevel: number = (maxLevelDoc as any)?.level || 8;

    // Enrich each host with agency name + call/gift coin stats
    const enriched = await Promise.all(hosts.map(async (host: any) => {
      // Agency name lookup
      let agencyName: string | null = null;
      if (host.agencyId) {
        const agency = await Agency.findById(host.agencyId).select("name").lean() as any;
        agencyName = agency?.name || null;
      }

      // Aggregate: coins received by host (coinsSpent by users on this host)
      const hostObjectId = host._id;
      const coinStats = await CoinsTransaction.aggregate([
        { $match: { hostId: hostObjectId } },
        {
          $group: {
            _id: "$type",
            totalCoinsReceived: { $sum: "$coinsSpent" },
            totalDiamondEarned: { $sum: "$hostEarning" },
          },
        },
      ]);

      let callCoinsReceived = 0;
      let giftCoinsReceived = 0;
      let callDiamondsEarned = 0;
      let giftDiamondsEarned = 0;

      for (const stat of coinStats) {
        if (stat._id === "voice_call") {
          callCoinsReceived = stat.totalCoinsReceived || 0;
          callDiamondsEarned = stat.totalDiamondEarned || 0;
        } else if (stat._id === "gift" || stat._id === "gift_sent") {
          giftCoinsReceived += stat.totalCoinsReceived || 0;
          giftDiamondsEarned += stat.totalDiamondEarned || 0;
        }
      }

      return {
        ...host,
        coins: host.diamonds ?? 0,
        beans: host.coins ?? 0,
        diamonds: host.diamonds ?? 0,
        agencyName,
        callCoinsReceived,
        giftCoinsReceived,
        totalCoinsReceived: callCoinsReceived + giftCoinsReceived,
        callDiamondsEarned,
        giftDiamondsEarned,
        totalDiamondsEarned: callDiamondsEarned + giftDiamondsEarned,
      };
    }));

    return sendResponse(res, 200, true, "Host users fetched successfully", {
      total,
      page,
      limit,
      maxLevel,
      data: enriched,
    });
  } catch (error: any) {
    await Logger("getAdminHostUsers", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// save fcm token
export const saveFcmToken = async (req: AuthRequest, res: Response) => {
  try {
    const { fcmToken } = req.body;
    const { userId } = req.user || {};

    if (!fcmToken) {
      return sendResponse(res, 400, false, "FCM token is required");
    }

    if (!userId) {
      return sendResponse(res, 401, false, "Unauthorized - User not found");
    }

    const user = await User.findOne({ userId, isDeleted: false });
    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    user.fcmToken = fcmToken;
    await user.save();

    return sendResponse(res, 200, true, "FCM token saved successfully");
  } catch (error: any) {
    await Logger("saveFcmToken", error)
    return sendResponse(res, 500, false, error.message);
  }
};
// get user recharge history
export const getRechargeHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, role } = req.user || {};
    const { page = 1, limit = 10, targetUserId } = req.query;

    let finalUserId = userId;
    if (["owner", "operator", "superAdmin", "admin"].includes(role || "") && targetUserId) {
      finalUserId = Number(targetUserId);
    }

    if (!finalUserId) {
      return sendResponse(res, 400, false, "User ID is required");
    }

    const pageNumber = parseInt(page as string, 10);
    const limitNumber = parseInt(limit as string, 10);
    const skip = (pageNumber - 1) * limitNumber;

    const totalRecords = await RechargeHistory.countDocuments({ userId: Number(finalUserId) });

    const history = await RechargeHistory.find({ userId: Number(finalUserId) })
      .select(["owner", "operator", "superAdmin", "admin"].includes(role || "") ? '' : '_id type coins diamonds date amount currency status createdAt')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNumber);

    return sendResponse(res, 200, true, "Recharge history fetched successfully", {
      history,
      totalRecords,
      currentPage: pageNumber,
      totalPages: Math.ceil(totalRecords / limitNumber),
    });
  } catch (error: any) {
    await Logger("getRechargeHistory", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// get coin transaction history (calls, gifts, messages)
export const getCoinHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, role } = req.user || {};
    const { page = 1, limit = 50, targetUserId } = req.query;

    let finalUserId = userId;
    if (["owner", "operator", "superAdmin", "admin"].includes(role || "") && targetUserId) {
      finalUserId = Number(targetUserId);
    }

    if (!finalUserId) {
      return sendResponse(res, 400, false, "User ID is required");
    }

    const user = await User.findOne({ userId: finalUserId, isDeleted: false });
    if (!user) return sendResponse(res, 404, false, "User not found");

    const { CoinsTransaction } = await import("../models/spentCoinModel");

    const pageNumber = parseInt(page as string, 10);
    const limitNumber = parseInt(limit as string, 10);
    const skip = (pageNumber - 1) * limitNumber;

    const transactions = await CoinsTransaction.find({
      $or: [{ userId: user._id }, { hostId: user._id }]
    })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNumber)
      .lean();

    const userIdStr = (user as any)._id.toString();
    const history = transactions.map(tx => {
      const isHost = tx.hostId && tx.hostId.toString() === userIdStr;
      const amount = isHost ? (tx.hostEarning || 0) : (tx.coinsSpent || 0);
      const isEarning = isHost || (tx.type as string) === "recharge";

      let displayType = tx.type as string;
      if (tx.type === TransactionType.VOICE_CALL) {
        displayType = isHost ? "call_earning" : "call";
      } else if (tx.type === TransactionType.GIFT || tx.type === TransactionType.GIFT_SENT) {
        displayType = isHost ? "gift_received" : "gift_sent";
      }

      return {
        type: displayType,
        coinsSpent: amount,
        coins: amount,
        isEarning,
        createdAt: tx.createdAt,
        meta: tx.meta,
      };
    });

    return sendResponse(res, 200, true, "Coin history fetched", { history });
  } catch (error: any) {
    await Logger("getCoinHistory", error);
    return sendResponse(res, 500, false, error.message);
  }
};

// Help & Support


export const submitHelpRequest = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { reason, message } = req.body;

    if (!reason || !message) {
      return sendResponse(res, 400, false, "Reason and message are required");
    }

    // Direct Upload Refactor: Image comes as URL in body
    const { image } = req.body;
    const imagePath = image || "";

    const helpRequest = await HelpRequest.create({
      userId,
      reason,
      message,
      image: imagePath,
    });

    return sendResponse(res, 201, true, "Help request submitted successfully", helpRequest);
  } catch (error: any) {
    if (req.body.image) {
      // Cleanup if DB logic failed
      // Need to import deleteImageFromCloudinary first
      // await deleteImageFromCloudinary(req.body.image);
    }
    console.error("Help Submit Error:", error);
    return sendResponse(res, 500, false, error.message || "Failed to submit help request");
  }
};

export const submitSupportRequest = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { reason, message } = req.body;

    if (!reason || !message) {
      return sendResponse(res, 400, false, "Reason and message are required");
    }

    // Direct Upload Refactor
    const { image } = req.body;
    const imagePath = image || "";

    const helpRequest = await HelpRequest.create({
      userId,
      reason,
      message,
      image: imagePath,
      type: 'support',
    });

    return sendResponse(res, 201, true, "Support request submitted successfully", helpRequest);
  } catch (error: any) {
    console.error("Support Submit Error:", error);
    return sendResponse(res, 500, false, error.message || "Failed to submit support request");
  }
};


// Toggle Active Status
import LiveHistory from "../models/liveHistory.model";

export const toggleActiveStatus = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { status } = req.body; // true = ON (Live), false = OFF (Offline)

    if (typeof status !== 'boolean') {
      return sendResponse(res, 400, false, "Status (boolean) is required");
    }

    if (!userId) {
      return sendResponse(res, 401, false, "Unauthorized");
    }

    const user = await User.findOne({ userId, isDeleted: false });
    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    // Role check: Only hosts? Or users too? User said "host active status".
    // Let's allow users too if they want, but primarily for hosts.
    // if (user.role !== 'host') { ... } // Optional constraint

    // 1. If Turning ON
    if (status) {
      if (user.isActive) {
        return sendResponse(res, 200, true, "User is already active", { isActive: true });
      }

      await User.findByIdAndUpdate(user._id, { isActive: true });

      // Create new active session
      await LiveHistory.create({
        userId: user._id,
        startTime: new Date(),
        status: 'active'
      });

      // Emit to all users that host list has updated
      invalidateHostCache();
      const hostsData = await getAllHostsService({ role: "user", page: 1, limit: 50 });
      getIO().emit("hostsUpdated", hostsData);

      return sendResponse(res, 200, true, "You are now Live", { isActive: true });
    }

    // 2. If Turning OFF
    else {
      if (!user.isActive) {
        return sendResponse(res, 200, true, "User is already offline", { isActive: false });
      }

      await User.findByIdAndUpdate(user._id, { isActive: false });

      // Find active session and close it
      const activeSession = await LiveHistory.findOne({
        userId: user._id,
        status: 'active'
      }).sort({ startTime: -1 });

      if (activeSession) {
        const endTime = new Date();
        const duration = Math.floor((endTime.getTime() - activeSession.startTime.getTime()) / 1000); // seconds

        activeSession.endTime = endTime;
        activeSession.duration = duration;
        activeSession.status = 'completed';
        await activeSession.save();
      }

      // Emit to all users that host list has updated
      invalidateHostCache();
      const hostsData = await getAllHostsService({ role: "user", page: 1, limit: 50 });
      getIO().emit("hostsUpdated", hostsData);

      return sendResponse(res, 200, true, "You are now Offline", { isActive: false });
    }

  } catch (error: any) {
    console.error("Toggle Status Error:", error);
    return sendResponse(res, 500, false, error.message || "Failed to update status");
  }
};



// 🛑 Add user to personal blocklist
export const blockContact = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { id: targetUserId } = req.params;

    if (!userId) return sendResponse(res, 401, false, "Unauthorized");

    const user = await User.findOne({ userId, isDeleted: false });
    let targetUser = null;
    if (!isNaN(Number(targetUserId))) {
      targetUser = await User.findOne({ userId: Number(targetUserId), isDeleted: false });
    }
    if (!targetUser && mongoose.Types.ObjectId.isValid(targetUserId)) {
      targetUser = await User.findOne({ _id: targetUserId, isDeleted: false });
    }

    if (!user || !targetUser) {
      return sendResponse(res, 404, false, "User not found");
    }

    if ((user as any)._id.toString() === (targetUser as any)._id.toString()) {
      return sendResponse(res, 400, false, "You cannot block yourself");
    }

    if (user.blockedUsers && user.blockedUsers.some(id => id.toString() === (targetUser as any)._id.toString())) {
      return sendResponse(res, 400, false, "User already blocked");
    }

    await User.findByIdAndUpdate(user._id, {
      $addToSet: { blockedUsers: (targetUser as any)._id }
    });

    return sendResponse(res, 200, true, "User blocked successfully");
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// 🟢 Remove user from personal blocklist
export const unblockContact = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    const { id: targetUserId } = req.params;

    if (!userId) return sendResponse(res, 401, false, "Unauthorized");

    const user = await User.findOne({ userId, isDeleted: false });
    let targetUser = null;
    if (!isNaN(Number(targetUserId))) {
      targetUser = await User.findOne({ userId: Number(targetUserId), isDeleted: false });
    }
    if (!targetUser && mongoose.Types.ObjectId.isValid(targetUserId)) {
      targetUser = await User.findOne({ _id: targetUserId, isDeleted: false });
    }

    if (!user || !targetUser) {
      return sendResponse(res, 404, false, "User not found");
    }

    await User.findByIdAndUpdate(user._id, {
      $pull: { blockedUsers: (targetUser as any)._id }
    });

    return sendResponse(res, 200, true, "User unblocked successfully");
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// ðŸ“‹ Get blocked contacts list
export const getBlockedContacts = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};

    if (!userId) return sendResponse(res, 401, false, "Unauthorized");

    const user = await User.findOne({ userId, isDeleted: false })
      .populate("blockedUsers", "userId name image");

    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    return sendResponse(res, 200, true, "Blocked contacts fetched", {
      blockedUsers: user.blockedUsers || []
    });
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message);
  }
};

// 🔄 Exchange Beans to Coins (Rate: 200 Beans = 100 Coins, 2:1 ratio)
const EXCHANGE_PACKAGES: Record<number, number> = {
  2000: 1000,
  4000: 2000,
  10000: 5000,
  20000: 10000,
  40000: 20000,
  100000: 50000,
  200000: 100000,
  400000: 200000,
  1000000: 500000,
};

export const exchangeCoinsToDiamonds = async (req: AuthRequest, res: Response) => {
  try {

    console.log("===== EXCHANGE REQUEST =====");
    console.log("req.user =", req.user);
    console.log("req.body =", req.body);


    const { userId } = req.user || {};
    const rawAmount = req.body.beans ?? req.body.coins;

    if (!userId) return sendResponse(res, 401, false, "Unauthorized");

    const coinsNum = Number(rawAmount);
    if (isNaN(coinsNum) || coinsNum <= 0) {
      return sendResponse(res, 400, false, "Invalid beans amount");
    }

    let coinYield = EXCHANGE_PACKAGES[coinsNum];
    const dbPlan = await BeansPlan.findOne({ beans: coinsNum, isActive: true });
    if (dbPlan) {
      coinYield = (dbPlan.diamonds || (dbPlan as any).coins || 0) + (dbPlan.bonusDiamonds || 0);
    }
    if (!coinYield && coinsNum >= 200) {
      coinYield = Math.floor(coinsNum / 2); // 200 Beans = 100 Coins (2:1 standard)
    }
    if (!coinYield) {
      return sendResponse(res, 400, false, "Invalid exchange package");
    }

    const userDoc = await User.findOne({ userId, isDeleted: false }).lean();
    if (!userDoc) {
      return sendResponse(res, 404, false, "User not found");
    }

    const availableBeans = Number((userDoc as any).beans ?? userDoc.coins ?? 0);
    if (availableBeans < coinsNum) {
      return sendResponse(res, 400, false, "Insufficient Beans balance");
    }

    // Idempotency / Duplicate transaction check
    const refKey = req.body.idempotencyKey || req.body.referenceId;
    const txRef = String(refKey || `EXC-${userId}-${Date.now()}`);

    const session = await mongoose.startSession().catch(() => null);
    if (session) {
      session.startTransaction();
    }

    try {
      if (refKey) {
        const existingTx = await RechargeHistory.findOne({ transactionId: String(refKey) }).session(session || null);
        if (existingTx) {
          if (session) await session.abortTransaction();
          return sendResponse(res, 200, true, "Exchange already processed", {
            beans: Number((userDoc as any).beans ?? userDoc.coins ?? 0),
            coins: Number(userDoc.diamonds || 0),
            diamonds: Number(userDoc.diamonds || 0),
            referenceId: refKey,
          });
        }
      }

      const updateFilter: any = { userId, isDeleted: false, coins: { $gte: coinsNum } };
      const updateInc: any = {
        coins: -coinsNum, // Debiting Creator Beans (authoritative DB field: coins)
        diamonds: coinYield, // Crediting Spending Coins (authoritative DB field: diamonds)
      };

      const updatedUser = await User.findOneAndUpdate(updateFilter, { $inc: updateInc }, { new: true, session: session || undefined });

      if (!updatedUser) {
        if (session) await session.abortTransaction();
        return sendResponse(res, 400, false, "Insufficient Beans balance");
      }

      // Record immutable ledger entry for conversion
      await RechargeHistory.create([{
        userId: updatedUser.userId,
        type: RechargeType.OFFLINE,
        coins: coinYield,
        diamonds: coinYield,
        amount: 0,
        transactionId: txRef,
        status: 'COMPLETED',
        settlementStatus: 'SETTLED',
        date: new Date(),
      }], { session: session || undefined });

      if (session) {
        await session.commitTransaction();
      }

      return sendResponse(res, 200, true, "Exchange successful", {
        beans: Number((updatedUser as any).beans ?? updatedUser.coins ?? 0),
        coins: Number(updatedUser.diamonds || 0),
        diamonds: Number(updatedUser.diamonds || 0),
        referenceId: txRef,
      });
    } catch (txError: any) {
      if (session) {
        await session.abortTransaction().catch(() => {});
      }
      throw txError;
    } finally {
      if (session) {
        session.endSession();
      }
    }
  } catch (error: any) {
    console.error("âŒ Exchange coins backend error:", error);
    return sendResponse(res, 500, false, error.message);
  }
};

export const getMyHelpRequests = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    if (!userId) {
      return sendResponse(res, 401, false, "Unauthorized");
    }

    const helpRequests = await HelpRequest.find({ userId })
      .sort({ createdAt: -1 })
      .lean();

    return sendResponse(res, 200, true, "Help requests fetched successfully", helpRequests);
  } catch (error: any) {
    console.error("âŒ Get my help requests backend error:", error);
    return sendResponse(res, 500, false, error.message || "Failed to fetch help requests");
  }
};

// User replies to or reopens a ticket
export const replyToHelpTicket = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.user || {};
    if (!userId) return sendResponse(res, 401, false, "Unauthorized");

    const { id } = req.params;
    const { message, reopen } = req.body;

    if (!message?.trim()) {
      return sendResponse(res, 400, false, "Message is required");
    }

    const ticket = await HelpRequest.findOne({ _id: id, userId });
    if (!ticket) return sendResponse(res, 404, false, "Ticket not found");

    // Push user reply to thread
    ticket.replies.push({ sender: 'user', message: message.trim(), createdAt: new Date() } as any);

    // If reopening
    if (reopen && ticket.status === 'resolved') {
      ticket.status = 'reopened';
      ticket.reopenCount = (ticket.reopenCount || 0) + 1;
    } else if (ticket.status === 'resolved' || ticket.status === 'rejected') {
      // Any reply on resolved = reopen
      ticket.status = 'reopened';
      ticket.reopenCount = (ticket.reopenCount || 0) + 1;
    }

    await ticket.save();
    return sendResponse(res, 200, true, "Reply submitted successfully", ticket);
  } catch (error: any) {
    console.error("âŒ Reply to ticket error:", error);
    return sendResponse(res, 500, false, error.message || "Failed to submit reply");
  }
};

export const requestDeletion = async (req: AuthRequest, res: Response) => {
  try {
    const { id: requesterObjectId } = req.user || {};
    const { reason } = req.body;

    if (!requesterObjectId) {
      return sendResponse(res, 401, false, "Unauthorized");
    }

    const userDoc = await User.findById(requesterObjectId);
    if (!userDoc) {
      return sendResponse(res, 404, false, "User not found");
    }

    if (userDoc.isDeleted) {
      return sendResponse(res, 400, false, "Account is already deleted");
    }

    const existingPending = await DeletionRequest.findOne({
      userId: requesterObjectId,
      status: "pending",
    });
    if (existingPending) {
      return sendResponse(res, 200, true, "Your account deletion request is already pending review on the admin panel.", {
        deletionId: existingPending._id,
        status: "pending",
      });
    }

    // Create a PENDING deletion request — the account is only deleted after panel approval.
    const request = await DeletionRequest.create({
      userId: requesterObjectId,
      yaroId: String(userDoc.userId),
      meethiId: String(userDoc.meethiId || userDoc.userId),
      name: userDoc.name || "User",
      role: userDoc.role || "user",
      phoneNumber: userDoc.phoneNumber || "",
      originalEmail: userDoc.email || "",
      originalPhoneNumber: userDoc.phoneNumber || "",
      originalGoogleId: userDoc.googleId || "",
      originalUserName: userDoc.userName || "",
      originalImage: userDoc.image || "",
      reason: reason ? reason.trim() : "User requested account deletion from settings",
      status: "pending",
    });

    return sendResponse(res, 200, true, "Your account deletion request has been sent to the admin panel for approval.", {
      deletionId: request._id,
      status: "pending",
    });
  } catch (error: any) {
    await Logger("requestDeletion", error);
    return sendResponse(res, 500, false, error.message || "Failed to submit account deletion request");
  }
};

export const buildFullUserProfileData = async (userDocOrLean: any, requesterId?: any) => {
  const user = typeof userDocOrLean?.toObject === 'function'
    ? userDocOrLean.toObject({ virtuals: true })
    : { ...userDocOrLean };

  const spendingCoins = Number(userDocOrLean?.diamonds ?? user?.diamonds ?? 0);
  const creatorBeans = Number(user?.beans ?? userDocOrLean?.coins ?? user?.coins ?? 0);
  user.coins = spendingCoins;
  user.beans = creatorBeans;
  user.diamonds = spendingCoins;

  const userMongoId = user._id;

  // 1. Identity & Custom ID
  const effective = await IdentityResolverService.resolveEffectiveIdentity(user);
  const resolvedCustomId =
    effective?.customDisplayId ||
    user.customDisplayId ||
    user.equippedCustomId ||
    user.uniqueId ||
    null;

  // 2. Active Voice Room
  let activeRoom = await Room.findOne({
    $or: [
      { ownerId: userMongoId, isActive: true },
      { members: userMongoId, isActive: true },
    ],
    isActive: true,
  }).select('_id title').lean();

  if (!activeRoom && (user as any).currentRoomId) {
    activeRoom = await Room.findOne({
      _id: (user as any).currentRoomId,
      isActive: true,
    }).select('_id title').lean();
  }

  // Feature config check (hide CP and Family when disabled)
  let isFamilyGloballyEnabled = false;
  let isCpGloballyEnabled = false;
  try {
    const sysConfig = await SystemConfig.findOne({ key: 'global_config' }).lean();
    isFamilyGloballyEnabled = sysConfig?.isFamilyEnabled ?? false;
    isCpGloballyEnabled = sysConfig?.isCpEnabled ?? false;
  } catch (err: any) {
    console.log('[UserProfile] SystemConfig lookup notice:', err.message);
  }

  // 3. Family lookup from Family collection (only if globally enabled)
  let familyData: any = null;
  if (isFamilyGloballyEnabled) {
    try {
      const familyDoc = await Family.findOne({
        $or: [{ leader: userMongoId }, { coLeaders: userMongoId }, { members: userMongoId }],
        isActive: { $ne: false },
        approvalStatus: { $in: ['approved', null] },
      }).select('_id name avatar badgeText badgeColor level memberCount diamondsEarned ranking').lean();

      if (familyDoc) {
        familyData = {
          _id: familyDoc._id,
          id: familyDoc._id,
          name: familyDoc.name,
          avatar: familyDoc.avatar,
          badgeText: familyDoc.badgeText || familyDoc.name,
          badgeColor: familyDoc.badgeColor || '#8B5CF6',
          level: familyDoc.level || 1,
          memberCount: familyDoc.memberCount || 1,
          ranking: familyDoc.ranking || 1,
        };
      }
    } catch (err: any) {
      console.log('[UserProfile] Family lookup notice:', err.message);
    }
  }

  // 4. CP (Couple) Partner lookup from Couple collection (only if globally enabled)
  let cpData: any = null;
  if (isCpGloballyEnabled) {
    try {
      const coupleDoc = await Couple.findOne({
        $or: [{ user1: userMongoId }, { user2: userMongoId }],
      })
        .populate('user1', '_id userId name avatar image')
        .populate('user2', '_id userId name avatar image')
        .lean();

      if (coupleDoc) {
        const isUser1 = String((coupleDoc.user1 as any)?._id) === String(userMongoId);
        const partner = isUser1 ? coupleDoc.user2 : coupleDoc.user1;
        if (partner) {
          cpData = {
            _id: (partner as any)._id,
            id: (partner as any)._id,
            userId: (partner as any).userId,
            name: (partner as any).name || 'Partner',
            avatar: (partner as any).avatar || (partner as any).image,
            ringName: coupleDoc.ringName || 'Diamond Promise Ring',
            ringImage: coupleDoc.ringImage || '',
            cpLevel: (coupleDoc as any).level || 1,
            points: (coupleDoc as any).points || 0,
          };
        }
      }
    } catch (err: any) {
      console.log('[UserProfile] Couple lookup notice:', err.message);
    }
  }

  // 5. Mutual Followers (Friends)
  const userFollowers = Array.isArray(user.followers) ? user.followers.map(String) : [];
  const userFollowing = Array.isArray(user.following) ? user.following.map(String) : [];
  const friendsCount = userFollowers.filter((id: string) => userFollowing.includes(id)).length;

  // 6. Supporters Count (Unique gifters who gifted this user)
  let supportersCount = 0;
  try {
    const uniqueGifters = await GiftTransaction.distinct('senderId', {
      $or: [{ receiverId: userMongoId }, { receiverIds: userMongoId }],
      status: { $in: ['SUCCESS', 'COMPLETED'] },
    });
    supportersCount = uniqueGifters?.length || 0;
  } catch (err: any) {
    console.log('[UserProfile] Supporters lookup notice:', err.message);
  }

  // 7. Dynamic Tags based on user profile & activity
  const isHost = Boolean(user.role === 'host' || (user as any).isHost === true || ((user as any).callRate && (user as any).callRate > 0));
  const isVip = Boolean(user.vipLevel > 0 || user.isSvip || user.svipLevel > 0);
  const isTopGifter = Boolean((user.spentDiamonds && user.spentDiamonds > 1000) || (user.wealthLevel && user.wealthLevel >= 5));
  const isActiveRecently = Boolean(user.isOnline || (user.lastActiveAt && (Date.now() - new Date(user.lastActiveAt).getTime()) < 86400000));

  const tags: string[] = [];
  if (isHost) tags.push('🎙️ Voice Host');
  if (isActiveRecently) tags.push('🔥 Active');
  if (isVip) tags.push('💎 VIP');
  if (isTopGifter) tags.push('⭐ Top Gifter');
  if (tags.length === 0) tags.push('Active');

  // 8. Showcase: Badges, Vehicles, Frames, Gifts
  // Badges (Real badges owned or equipped):
  const badgesList: any[] = [];
  if (user.svipLevel > 0) {
    badgesList.push({ id: 'svip', name: `SVIP ${user.svipLevel}`, icon: 'crown', colors: ['#F59E0B', '#B45309'] });
  }
  if (user.isOfficial) {
    badgesList.push({ id: 'official', name: 'Official Moderator', icon: 'shield-check', colors: ['#38BDF8', '#0284C7'] });
  }
  if (isHost) {
    badgesList.push({ id: 'host', name: 'Voice Host', icon: 'microphone-variant', colors: ['#8B5CF6', '#6D28D9'] });
  }
  if (user.equippedBadgeAsset) {
    badgesList.push({
      id: String(user.equippedBadgeAsset._id || 'equipped_badge'),
      name: user.equippedBadgeAsset.name || 'Badge',
      icon: user.equippedBadgeAsset.icon || 'shield-star',
      imageUrl: user.equippedBadgeAsset.imageUrl || user.equippedBadgeAsset.image,
      colors: ['#7C3AED', '#A855F7'],
    });
  }
  if (Array.isArray(user.equippedBadges)) {
    user.equippedBadges.forEach((b: any, bIdx: number) => {
      if (b && typeof b === 'object' && b.name && !badgesList.some((existing: any) => existing.name === b.name)) {
        badgesList.push({
          id: String(b._id || b.id || `badge_${bIdx}`),
          name: b.name,
          icon: b.icon || 'medal',
          imageUrl: b.imageUrl || b.image,
          colors: ['#7C3AED', '#A855F7'],
        });
      }
    });
  }

  // Vehicles / Entry Effects (real effects owned by user):
  let vehiclesList: any[] = [];
  try {
    if (Array.isArray(user.ownedEntryEffects) && user.ownedEntryEffects.length > 0) {
      const ownedEffects = await EntryEffect.find({ _id: { $in: user.ownedEntryEffects }, isActive: true })
        .select('_id name icon image bannerColors')
        .lean();

      vehiclesList = ownedEffects.map((v: any) => ({
        id: String(v._id),
        name: v.name,
        icon: v.icon || 'car-sports',
        image: v.image || '',
        colors: Array.isArray(v.bannerColors) && v.bannerColors.length >= 2 ? v.bannerColors : ['#8B5CF6', '#3B82F6'],
      }));
    }
    if (user.equippedVehicleAsset && !vehiclesList.some((v: any) => v.name === user.equippedVehicleAsset.name)) {
      vehiclesList.unshift({
        id: String(user.equippedVehicleAsset._id || 'equipped_vehicle'),
        name: user.equippedVehicleAsset.name || 'Vehicle',
        icon: user.equippedVehicleAsset.icon || 'car-sports',
        image: user.equippedVehicleAsset.imageUrl || user.equippedVehicleAsset.image || '',
        colors: ['#F59E0B', '#D97706'],
        isEquipped: true,
      });
    }
  } catch (err: any) {
    console.log('[UserProfile] Vehicles lookup notice:', err.message);
  }

  // Frames (real frames owned by user in inventory):
  let framesList: any[] = [];
  try {
    const inventory = Array.isArray(user.storeInventory) ? user.storeInventory : [];
    inventory.forEach((it: any) => {
      const cat = String(it.category || '').toLowerCase();
      if (['avatar_frame', 'frame', 'profile_frame', 'frames'].includes(cat)) {
        const notExpired = !it.expiresAt || new Date(it.expiresAt) > new Date();
        if (notExpired) {
          framesList.push({
            id: String(it._id || it.itemId || it.name),
            name: it.name,
            image: it.imageUrl || it.animationUrl || '',
            colors: ['#F59E0B', '#D97706'],
            isEquipped: it.name === user.equippedFrame || it.imageUrl === user.equippedFrame,
          });
        }
      }
    });
    if (user.equippedFrameAsset && !framesList.some((f: any) => f.name === user.equippedFrameAsset.name)) {
      framesList.unshift({
        id: String(user.equippedFrameAsset._id || 'equipped_frame'),
        name: user.equippedFrameAsset.name || 'Frame',
        image: user.equippedFrameAsset.imageUrl || user.equippedFrameAsset.image || '',
        colors: ['#F59E0B', '#D97706'],
        isEquipped: true,
      });
    }
  } catch (err: any) {
    console.log('[UserProfile] Frames lookup notice:', err.message);
  }

  // Gifts (aggregated from GiftTransaction received):
  let giftsList: any[] = [];
  try {
    const receivedAgg = await GiftTransaction.aggregate([
      {
        $match: {
          $or: [{ receiverId: userMongoId }, { receiverIds: userMongoId }],
          status: { $in: ['SUCCESS', 'COMPLETED'] },
        },
      },
      {
        $group: {
          _id: '$giftId',
          count: { $sum: '$quantity' },
          totalDiamonds: { $sum: '$totalPrice' },
        },
      },
      {
        $lookup: {
          from: 'gifts',
          localField: '_id',
          foreignField: '_id',
          as: 'giftDoc',
        },
      },
      { $unwind: { path: '$giftDoc', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          giftId: '$_id',
          name: { $ifNull: ['$giftDoc.name', 'Gift'] },
          icon: { $ifNull: ['$giftDoc.icon', ''] },
          image: { $ifNull: ['$giftDoc.image', ''] },
          count: 1,
          totalDiamonds: 1,
        },
      },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]);

    giftsList = receivedAgg || [];
  } catch (err: any) {
    console.log('[UserProfile] Gifts lookup notice:', err.message);
  }

  // 9. Top Supporters (Top 3 Gifters)
  let topSupporters: any[] = [];
  try {
    const topGiftersAgg = await GiftTransaction.aggregate([
      {
        $match: {
          $or: [{ receiverId: userMongoId }, { receiverIds: userMongoId }],
          status: { $in: ['SUCCESS', 'COMPLETED'] },
        },
      },
      {
        $group: {
          _id: '$senderId',
          totalAmount: { $sum: '$totalPrice' },
        },
      },
      { $sort: { totalAmount: -1 } },
      { $limit: 3 },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'senderUser',
        },
      },
      { $unwind: { path: '$senderUser', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          userId: '$senderUser.userId',
          name: '$senderUser.name',
          avatar: { $ifNull: ['$senderUser.avatar', '$senderUser.image'] },
          totalAmount: 1,
        },
      },
    ]);
    topSupporters = topGiftersAgg || [];
  } catch (err: any) {
    console.log('[UserProfile] Top supporters error:', err.message);
  }

  // 10. Featured Mutual Friends (Top Gifting Friends)
  let featuredFriends: any[] = [];
  try {
    const mutualIds = userFollowers.filter((fid: string) => userFollowing.includes(fid));
    if (mutualIds.length > 0) {
      // Find mutual friends sorted by gifts sent / spent diamonds
      const foundFriends = await User.find({ _id: { $in: mutualIds } })
        .select('userId name avatar image currentRoomId currentRoomTitle isInRoom spentDiamonds createdAt')
        .sort({ spentDiamonds: -1, createdAt: 1 })
        .limit(3)
        .lean();

      featuredFriends = foundFriends.map((ff: any) => {
        const friendDays = Math.max(1, Math.floor((Date.now() - new Date(ff.createdAt || Date.now()).getTime()) / (1000 * 60 * 60 * 24)));
        const diamonds = Number(ff.spentDiamonds || 0);
        return {
          _id: String(ff._id),
          userId: ff.userId,
          name: ff.name,
          avatar: ff.avatar || ff.image,
          diamonds: diamonds >= 1000 ? `${(diamonds / 1000).toFixed(1)}k` : `${diamonds}`,
          targetDiamonds: '50k',
          days: friendDays,
          inRoom: Boolean(ff.currentRoomId || ff.isInRoom),
          roomId: ff.currentRoomId ? String(ff.currentRoomId) : null,
          roomTitle: ff.currentRoomTitle || `${ff.name}'s Room`,
        };
      });
    }
  } catch (err: any) {
    console.log('[UserProfile] Friends lookup notice:', err.message);
  }

  const isFollowing = requesterId && Array.isArray(user.followers)
    ? user.followers.map(String).includes(String(requesterId))
    : false;

  const resolvedWealthLevel = user.wealthLevel || (user.spentDiamonds ? Math.min(50, Math.floor(Math.sqrt(user.spentDiamonds / 1000)) + 1) : 1);
  const resolvedCharmLevel = user.charmLevel || (user.receivedDiamonds ? Math.min(50, Math.floor(Math.sqrt(user.receivedDiamonds / 1000)) + 1) : 1);
  const resolvedRoleBadge = user.roleBadge || (user.role === 'admin' ? 'Official Admin' : user.role === 'owner' ? 'Platform Owner' : user.isOfficial ? 'Official' : '');

  const nowMs = Date.now();
  let activeLockExpMs = user.roomLockExpiresAt ? new Date(user.roomLockExpiresAt).getTime() : 0;
  if (Array.isArray(user.storeInventory)) {
    user.storeInventory.forEach((inv: any) => {
      const cat = String(inv?.category || '').trim().toLowerCase();
      if (cat === 'room lock' || cat === 'room_lock') {
        const expMs = inv?.expiresAt ? new Date(inv.expiresAt).getTime() : 0;
        if (expMs > activeLockExpMs) activeLockExpMs = expMs;
      }
    });
  }
  const hasRoomLock = activeLockExpMs > nowMs;
  const resolvedRoomLockExpiresAt = hasRoomLock ? new Date(activeLockExpMs) : null;

  let ownedAgency: any = null;
  try {
    ownedAgency = await Agency.findOne({
      $or: [{ ownerId: user._id }, { ownerUserId: user.userId }],
      isDeleted: { $ne: true },
    })
      .select('_id agencyCode name status')
      .lean();
  } catch (err: any) {
    console.log('[UserProfile] Agency lookup notice:', err.message);
  }
  const hasAgencyFlag = Boolean(
    user.isAgency ||
    user.isAgencyOwner ||
    user.hasAgency ||
    user.agencyId ||
    ownedAgency ||
    user.role === 'agency'
  );

  return {
    ...user,
    isAgency: hasAgencyFlag,
    isAgencyOwner: Boolean(user.isAgencyOwner || ownedAgency || user.role === 'agency'),
    hasAgency: hasAgencyFlag,
    agencyId: user.agencyId || (ownedAgency ? String(ownedAgency._id) : null),
    agencyCode: user.agencyCode || ownedAgency?.agencyCode || null,
    appFeatures: {
      ...(user.appFeatures || {}),
      agencyPortal: Boolean(user.appFeatures?.agencyPortal || hasAgencyFlag),
    },
    roomLockExpiresAt: resolvedRoomLockExpiresAt,
    hasRoomLock,
    isFollowing,
    displayId: effective?.displayId || resolvedCustomId || String(user.userId),
    customDisplayId: resolvedCustomId,
    uniqueId: resolvedCustomId,
    equippedCustomId: resolvedCustomId,
    isOfficial: effective?.isOfficial || false,
    officialBadge: effective?.officialBadge || null,
    uniqueIdBadge: effective?.uniqueIdBadge || null,
    vipBadgeUrl: effective?.vipBadgeUrl || '',
    vipBadgeAnimationUrl: effective?.vipBadgeAnimationUrl || '',
    svipLevel: effective?.svipLevel || 0,
    vipBadge: effective?.vipBadge || '',
    equippedFrame: effective?.avatarFrame || user.equippedFrame || null,
    nameEffect: effective?.nameEffect || null,
    effectiveIdentity: effective,
    followersCount: user.followersCount ?? userFollowers.length,
    followingCount: user.followingCount ?? userFollowing.length,
    visitorsCount: user.visitorsCount ?? 0,
    friendsCount,
    supportersCount,
    topSupporters,
    featuredFriends,
    wealthLevel: resolvedWealthLevel,
    charmLevel: resolvedCharmLevel,
    roleBadgeText: resolvedRoleBadge,
    family: familyData,
    familyTag: familyData ? (familyData.badgeText || familyData.name || null) : null,
    clubName: familyData ? (familyData.badgeText || familyData.name || null) : null,
    cpPartner: cpData,
    showFamily: Boolean(isFamilyGloballyEnabled && (familyData || (requesterId && String(requesterId) === String(userMongoId)))),
    showCp: Boolean(isCpGloballyEnabled && (cpData || (requesterId && String(requesterId) === String(userMongoId)))),
    isFamilyGloballyEnabled,
    isCpGloballyEnabled,
    tags,
    showcase: {
      badges: badgesList,
      badgesCount: badgesList.length,
      vehicles: vehiclesList,
      vehiclesCount: vehiclesList.length,
      frames: framesList,
      framesCount: framesList.length,
      gifts: giftsList,
      giftsCount: giftsList.length,
    },
    currentRoomId: activeRoom ? String(activeRoom._id) : null,
    currentRoomTitle: activeRoom?.title || null,
    isInRoom: Boolean(activeRoom),
    isHost,
    callRate: (user as any).callRate || 20,
    videoCallRate: (user as any).videoCallRate || 35,
    coins: spendingCoins,
    beans: creatorBeans,
    beanBalance: creatorBeans,
    diamonds: spendingCoins,
  };
};

export const getUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    const requesterId = req.user?.id || (req.user as any)?.userId;
    if (!requesterId) {
      return sendResponse(res, 401, false, "Authentication required");
    }

    let user: any = null;
    if (mongoose.Types.ObjectId.isValid(String(requesterId))) {
      user = await User.findById(requesterId)
        .select('-password -refreshToken -activeToken')
        .populate('equippedEntryEffect')
        .populate('ownedEntryEffects')
        .lean();
    }
    if (!user) {
      user = await User.findOne({ userId: Number(requesterId) })
        .select('-password -refreshToken -activeToken')
        .populate('equippedEntryEffect')
        .populate('ownedEntryEffects')
        .lean();
    }

    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    // Default test diamonds if enabled and balance is low
    if (
      process.env.ENABLE_TEST_DIAMONDS === 'true' &&
      process.env.NODE_ENV !== 'production'
    ) {
      if (user.userId === 1000000002 || user.name === 'Web Duniya') {
        if (user.diamonds !== 100000000) {
          await User.updateOne({ _id: user._id }, { $set: { diamonds: 100000000 } });
          user.diamonds = 100000000;
          console.log(`💎 [Test Seed] Set Web Duniya (1000000002) balance to 100,000,000 Diamonds.`);
        }
      } else if (user.diamonds === undefined || user.diamonds === null || user.diamonds < 1000000) {
        await User.updateOne({ _id: user._id }, { $set: { diamonds: 1000000 } });
        user.diamonds = 1000000;
      }
    }

    const enrichedUser = await buildFullUserProfileData(user, requesterId);
    return sendResponse(res, 200, true, "Profile fetched successfully", enrichedUser);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || "Failed to fetch profile");
  }
};

export const getPublicUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!id) {
      return sendResponse(res, 400, false, "Target user ID is required");
    }

    let user: any = null;
    if (mongoose.Types.ObjectId.isValid(String(id))) {
      user = await User.findById(id)
        .select('-password -refreshToken -activeToken')
        .populate('equippedEntryEffect')
        .lean();
    }
    if (!user) {
      const now = new Date();
      const entitlement = await IdentityEntitlement.findOne({
        type: { $in: ['official_id', 'custom_display_id', 'unique_id_badge'] },
        $expr: { $eq: [{ $toUpper: '$config.displayId' }, String(id).toUpperCase()] },
        status: 'active',
        startsAt: { $lte: now },
        expiresAt: { $gt: now },
      }).lean();
      if (entitlement) {
        user = await User.findOne({ userId: entitlement.userId })
          .select('-password -refreshToken -activeToken')
          .populate('equippedEntryEffect')
          .lean();
      }
    }
    if (!user && !isNaN(Number(id))) {
      user = await User.findOne({ userId: Number(id) })
        .select('-password -refreshToken -activeToken')
        .populate('equippedEntryEffect')
        .lean();
    }

    if (!user) {
      // 4. Exact name, userName, meethiId, customId, or equippedCustomId (case-insensitive)
      const trimmedId = String(id).trim();
      const escapedId = trimmedId.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const regexExact = new RegExp(`^${escapedId}$`, 'i');

      user = await User.findOne({
        $or: [
          { name: regexExact },
          { userName: regexExact },
          { meethiId: regexExact },
          { customId: trimmedId },
          { equippedCustomId: trimmedId },
        ],
        isDeleted: false,
      })
        .select('-password -refreshToken -activeToken')
        .populate('equippedEntryEffect')
        .lean();

      // 5. Partial / contains name match
      if (!user) {
        user = await User.findOne({
          name: { $regex: escapedId, $options: 'i' },
          isDeleted: false,
        })
          .select('-password -refreshToken -activeToken')
          .populate('equippedEntryEffect')
          .lean();
      }

      // 6. Fallback for "official" or "yaro" query to prevent missing official profile
      if (!user && (String(id).toLowerCase().includes('official') || String(id).toLowerCase().includes('yaro'))) {
        user = await User.findOne({
          $or: [
            { isOfficial: true },
            { role: { $in: ['superAdmin', 'owner', 'admin'] } },
          ],
          isDeleted: false,
        })
          .select('-password -refreshToken -activeToken')
          .populate('equippedEntryEffect')
          .lean();

        if (!user) {
          user = {
            _id: new mongoose.Types.ObjectId(),
            userId: 100001,
            name: 'Yaro Official',
            userName: 'yaro_official',
            displayId: 'OFFICIAL',
            isOfficial: true,
            isProfileVerified: true,
            verifiedTitle: 'Official Platform Notice & Support',
            gender: 'female',
            age: 25,
            level: 100,
            wealthLevel: 100,
            charmLevel: 100,
            bio: 'Official Yaro Platform Account. Welcome to Yaro Club!',
            image: 'https://api.yaroapp.in/uploads/branding/yaro_official_logo.png',
            avatar: 'https://api.yaroapp.in/uploads/branding/yaro_official_logo.png',
            officialBadge: {
              badgeUrl: 'https://api.yaroapp.in/uploads/branding/official_badge.png',
              badgeText: 'OFFICIAL',
            },
            role: 'admin',
            isOnline: true,
          };
        }
      }

      if (!user) {
        return sendResponse(res, 404, false, "User not found");
      }
    }

    const requesterId = req.user?.id || (req.user as any)?._id;
    const enrichedUser = await buildFullUserProfileData(user, requesterId);
    return sendResponse(res, 200, true, "Public user profile fetched successfully", enrichedUser);
  } catch (error: any) {
    return sendResponse(res, 500, false, error.message || "Failed to fetch user profile");
  }
};



export const getUserHonorSummary = async (req: AuthRequest, res: Response) => {
  try {
    const targetId = req.params.userId || req.user?.id || (req.user as any)?.userId;
    if (!targetId) return sendResponse(res, 401, false, "Unauthorized");

    let user: any = null;
    if (mongoose.Types.ObjectId.isValid(String(targetId))) {
      user = await User.findById(targetId).lean();
    }
    if (!user) {
      user = await User.findOne({ userId: Number(targetId) }).lean();
    }
    if (!user) {
      return sendResponse(res, 404, false, "User not found");
    }

    const now = new Date();
    const inventory = Array.isArray(user.storeInventory) ? user.storeInventory : [];

    // 1. Frames: filter from inventory + equipped
    const framesMap = new Map<string, any>();
    inventory.forEach((it: any) => {
      const cat = String(it.category || '').toLowerCase();
      if (['avatar_frame', 'frame', 'profile_frame'].includes(cat)) {
        const notExpired = !it.expiresAt || new Date(it.expiresAt) > now;
        if (notExpired) {
          framesMap.set(String(it.name || it._id), {
            id: String(it._id || it.itemId || it.name),
            name: it.name,
            imageUrl: it.imageUrl || it.animationUrl || '',
            animationUrl: it.animationUrl || '',
            isEquipped: it.name === user.equippedFrame || it.imageUrl === user.equippedFrame,
            expiresAt: it.expiresAt,
          });
        }
      }
    });
    if (user.equippedFrame && !framesMap.has(user.equippedFrame)) {
      const frameAsset = user.equippedFrameAsset || {};
      framesMap.set(user.equippedFrame, {
        id: 'equipped_frame',
        name: typeof user.equippedFrame === 'string' ? user.equippedFrame : (frameAsset.name || 'Equipped Frame'),
        imageUrl: frameAsset.imageUrl || frameAsset.image || (typeof user.equippedFrame === 'string' && user.equippedFrame.startsWith('http') ? user.equippedFrame : ''),
        animationUrl: frameAsset.animationUrl || '',
        isEquipped: true,
      });
    }

    // 2. Entries: filter from inventory + equipped
    const entriesMap = new Map<string, any>();
    inventory.forEach((it: any) => {
      const cat = String(it.category || '').toLowerCase();
      if (['entry_effect', 'entry', 'vehicle', 'entrance'].includes(cat)) {
        const notExpired = !it.expiresAt || new Date(it.expiresAt) > now;
        if (notExpired) {
          entriesMap.set(String(it.name || it._id), {
            id: String(it._id || it.itemId || it.name),
            name: it.name,
            imageUrl: it.imageUrl || it.animationUrl || '',
            animationUrl: it.animationUrl || '',
            isEquipped: it.name === user.equippedEntry || it.imageUrl === user.equippedEntry,
            expiresAt: it.expiresAt,
          });
        }
      }
    });
    if (user.equippedEntry && !entriesMap.has(user.equippedEntry)) {
      const entryAsset = user.equippedEntryAsset || {};
      entriesMap.set(user.equippedEntry, {
        id: 'equipped_entry',
        name: typeof user.equippedEntry === 'string' ? user.equippedEntry : (entryAsset.name || 'Equipped Entry'),
        imageUrl: entryAsset.imageUrl || entryAsset.image || (typeof user.equippedEntry === 'string' && user.equippedEntry.startsWith('http') ? user.equippedEntry : ''),
        animationUrl: entryAsset.animationUrl || '',
        isEquipped: true,
      });
    }

    // 3. Badges
    const badges: any[] = [];
    if (user.svipLevel > 0) {
      badges.push({ id: 'svip', name: 'SVIP Level ' + user.svipLevel, iconUrl: 'https://api.yaroapp.in/uploads/badges/svip.png', description: 'SVIP Elite Status' });
    }
    if (user.isOfficial || user.officialPowers?.isGlobalRoomManager) {
      badges.push({ id: 'official', name: 'Official Moderator', iconUrl: 'https://api.yaroapp.in/uploads/branding/official_badge.png', description: 'Official Staff' });
    }
    if (user.uniqueId) {
      badges.push({ id: 'unique_id', name: 'Unique ID #' + user.uniqueId, iconUrl: 'https://api.yaroapp.in/uploads/badges/unique_id.png', description: 'Exclusive VIP ID' });
    }
    if (Array.isArray(user.equippedBadges)) {
      user.equippedBadges.forEach((b: any, idx: number) => {
        if (b) {
          badges.push({
            id: b.id || b._id || 'badge_' + idx,
            name: b.name || b.title || 'Special Badge',
            iconUrl: b.iconUrl || b.imageUrl || b.icon || '',
            description: b.description || 'Honor Badge',
          });
        }
      });
    }

    // 4. Gifts: Received and Sent aggregation from GiftTransaction
    const userMongoId = user._id;
    const [receivedAgg, sentAgg] = await Promise.all([
      GiftTransaction.aggregate([
        {
          $match: {
            $or: [{ receiverId: userMongoId }, { receiverIds: userMongoId }],
            status: { $in: ['SUCCESS', 'COMPLETED'] },
          },
        },
        {
          $group: {
            _id: '$giftId',
            count: { $sum: '$quantity' },
            totalDiamonds: { $sum: '$totalPrice' },
          },
        },
        {
          $lookup: {
            from: 'gifts',
            localField: '_id',
            foreignField: '_id',
            as: 'giftDoc',
          },
        },
        { $unwind: { path: '$giftDoc', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            giftId: '$_id',
            name: { $ifNull: ['$giftDoc.name', 'Gift'] },
            icon: { $ifNull: ['$giftDoc.icon', ''] },
            count: 1,
            totalDiamonds: 1,
          },
        },
        { $sort: { count: -1 } },
        { $limit: 50 },
      ]),
      GiftTransaction.aggregate([
        {
          $match: {
            senderId: userMongoId,
            status: { $in: ['SUCCESS', 'COMPLETED'] },
          },
        },
        {
          $group: {
            _id: '$giftId',
            count: { $sum: '$quantity' },
            totalDiamonds: { $sum: '$totalPrice' },
          },
        },
        {
          $lookup: {
            from: 'gifts',
            localField: '_id',
            foreignField: '_id',
            as: 'giftDoc',
          },
        },
        { $unwind: { path: '$giftDoc', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            giftId: '$_id',
            name: { $ifNull: ['$giftDoc.name', 'Gift'] },
            icon: { $ifNull: ['$giftDoc.icon', ''] },
            count: 1,
            totalDiamonds: 1,
          },
        },
        { $sort: { count: -1 } },
        { $limit: 50 },
      ]),
    ]);

    return sendResponse(res, 200, true, "Honor summary fetched", {
      frames: Array.from(framesMap.values()),
      entries: Array.from(entriesMap.values()),
      badges,
      gifts: {
        received: receivedAgg || [],
        sent: sentAgg || [],
      },
    });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || "Failed to fetch honor summary");
  }
};

/**
 * GET /api/admin/users/:identifier
 * Detailed lookup for Admin Panel by User ID, Mongo ID, Username, Email, or Phone
 */
export const getAdminUserDetail = async (req: AuthRequest, res: Response) => {
  try {
    const { identifier } = req.params;
    if (!identifier) return sendResponse(res, 400, false, "Identifier required");
    const user = await findUserByAnyIdentifier(String(identifier), {}, true);

    if (!user) return sendResponse(res, 404, false, "User not found");
    return sendResponse(res, 200, true, "User fetched successfully", { user });
  } catch (err: any) {
    return sendResponse(res, 500, false, err.message || "Failed to fetch user");
  }
};
