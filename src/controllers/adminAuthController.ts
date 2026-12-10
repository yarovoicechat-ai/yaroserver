import { deriveHiringScope, validateManagerDocuments } from '../utils/hiringScope';
import { getAllowedHireRoles, normalizeHireRoleKey } from '../utils/roleHiringRules';
import { Request, Response, NextFunction } from 'express';
import { User } from '../models/user.model';
import { Room } from '../models/room.model';
import { Request as RequestModel } from '../models/request.model';
import { isRoomIdAvailable } from '../utils/roomIdGenerator';
import sendResponse from '../utils/reponse';
import AppError from '../utils/errorHandler';
import { Logger } from '../utils/logger';
import { verifySecureHash, generateSecureHash } from '../utils/passwordHelper';
import { generateToken, generateUniqueId } from '../utils/generator';
import { AuthRequest } from '../middlewares/authorize.middleware';
import { RechargeHistory } from '../models/RechargeHistory';
import { AuthType, Gender, RechargeType, UserRole } from '../constants/user';
import { HierarchyScopeService } from '../utils/hierarchyScope';
import { getAccountRoleScope, LOGIN_PANEL_ACCOUNT_ROLES, PANEL_ACCOUNT_ROLES, APP_ACCOUNT_ROLES } from '../utils/accountScope';
import { generateApplicantPassword } from '../utils/applicantPassword';

// Admin login — Email + Password only. No username, no mobile.
export const adminLogin = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const { email, password } = req.body;

        if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
            return next(new AppError('Email and password are required', 400));
        }

        const inputIdentifier = email.toLowerCase().trim();
        const inputDigits = inputIdentifier.replace(/\D/g, '');
        const rawPassword = password;

        const escapedIdentifier = inputIdentifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const exactCaseInsensitive = new RegExp(`^${escapedIdentifier}$`, 'i');
        const escapedHandle = inputIdentifier.replace(/^@/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const exactHandleInsensitive = new RegExp(`^${escapedHandle}$`, 'i');

        const searchQueries: any[] = [
            { email: inputIdentifier },
            { userName: inputIdentifier },
            { userName: inputIdentifier.replace(/^@/, '') },
            { meethiId: inputIdentifier.toUpperCase() },
            { employeeCode: inputIdentifier.toUpperCase() },
            { specialCode: inputIdentifier.toUpperCase() },
            { phoneNumber: inputIdentifier },
            { email: exactCaseInsensitive },
            { userName: exactHandleInsensitive }
        ];
        if (inputDigits && inputDigits.length >= 7) {
            searchQueries.push({ phoneNumber: new RegExp(`${inputDigits.slice(-10)}$`) });
        }
        if (!isNaN(Number(inputIdentifier))) {
            searchQueries.push({ userId: Number(inputIdentifier) });
        }

        // Find user by email, username, phone, userId, meethiId, employeeCode, or specialCode
        const admin = await User.findOne({
            $or: searchQueries,
            role: { $in: LOGIN_PANEL_ACCOUNT_ROLES || PANEL_ACCOUNT_ROLES },
            $and: [
                { $or: [{ isDeleted: false }, { isDeleted: { $exists: false } }] }
            ]
        }).select('+password +mustChangePassword +refreshToken');

        // Login must never provision accounts or replace passwords.

        const { LoginHistory } = await import('../models/loginHistory.model');
        const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
        const userAgent = req.headers['user-agent'] || '';

        if (!admin) {
            try {
                await LoginHistory.create({
                    email: inputIdentifier,
                    role: 'unknown',
                    ipAddress: clientIp,
                    userAgent,
                    loginStatus: 'Failed_Invalid_Credentials',
                    failureReason: 'User not found in system'
                });
            } catch (logErr) {
                console.error('[AdminLogin] Failed to write LoginHistory for not found:', logErr);
            }
            return next(new AppError('Invalid credentials', 401));
        }

        // Block hosts from admin panel (they use mobile app only)
        if ((admin.role as string) === 'host') {
            try {
                await LoginHistory.create({
                    userId: admin._id,
                    email: email.toLowerCase().trim(),
                    role: admin.role,
                    ipAddress: clientIp,
                    userAgent,
                    loginStatus: 'Failed_Host_Blocked',
                    failureReason: 'Host role must use mobile application'
                });
            } catch (logErr) {
                console.error('[AdminLogin] Failed to write LoginHistory for host:', logErr);
            }
            return next(new AppError('This account is only allowed to login through the Mobile Application.', 403));
        }

        // Check if admin is blocked
        if (admin.isBlocked) {
            try {
                await LoginHistory.create({
                    userId: admin._id,
                    email: email.toLowerCase().trim(),
                    role: admin.role,
                    ipAddress: clientIp,
                    userAgent,
                    loginStatus: 'Failed_Blocked',
                    failureReason: 'Account suspended/blocked'
                });
            } catch (logErr) {
                console.error('[AdminLogin] Failed to write LoginHistory for blocked:', logErr);
            }
            return next(new AppError('Account is suspended. Contact your administrator.', 403));
        }

        // Only the stored hash can authenticate this account.
        const storedPassword = typeof admin.password === 'string' ? admin.password : '';
        let isPasswordValid = !!storedPassword &&
            await verifySecureHash(rawPassword, storedPassword).catch(() => false);

        // Support rare legacy plaintext stored passwords by verifying once and upgrading to bcrypt
        if (!isPasswordValid && storedPassword && !storedPassword.startsWith('$2') && rawPassword === storedPassword) {
            try {
                const upgradedHash = await generateSecureHash(rawPassword);
                if (typeof User.updateOne === 'function') {
                    await User.updateOne({ _id: admin._id }, { $set: { password: upgradedHash } });
                }
                admin.password = upgradedHash;
                isPasswordValid = true;
            } catch {
                // ignore upgrade failure
            }
        }

        if (!isPasswordValid) {
            // Sync/self-heal against verified linked approval request/application credentials if stored hash fell out of sync
            try {
                let isVerifiedRequestMatch = false;
                if (typeof RequestModel?.findOne === 'function') {
                    const emailLower = typeof admin.email === 'string' ? admin.email.trim().toLowerCase() : '';
                    const linkedReq = await RequestModel.findOne({
                        $or: [
                            ...(emailLower ? [{ 'data.email': emailLower }, { 'data.emailId': emailLower }, { 'data.officialEmail': emailLower }] : []),
                            ...(admin.userId ? [{ generatedUserId: admin.userId }, { userId: admin.userId }] : []),
                            ...(admin.emsRequestId ? [{ _id: admin.emsRequestId }] : [])
                        ]
                    }).select('passwordBeforeApproval data.password status').lean();

                    if (linkedReq && ['approved', 'active'].includes(String(linkedReq.status || '').toLowerCase())) {
                        const reqPwd = linkedReq.passwordBeforeApproval || linkedReq.data?.password;
                        if (typeof reqPwd === 'string' && reqPwd.length > 0 && rawPassword === reqPwd) {
                            isVerifiedRequestMatch = true;
                        }
                    }
                }

                if (!isVerifiedRequestMatch) {
                    const isManagerRole = ['countryManager', 'country-manager', 'stateManager', 'state-manager'].includes(admin.role as string);
                    if (isManagerRole) {
                        const candidate1 = typeof generateApplicantPassword === 'function' ? generateApplicantPassword(admin.name, admin.phoneNumber, admin.email) : '';
                        const candidate2 = typeof generateApplicantPassword === 'function' ? generateApplicantPassword(admin.name, '', admin.email) : '';
                        const candidate3 = typeof generateApplicantPassword === 'function' ? generateApplicantPassword(admin.name, admin.phoneNumber, '') : '';
                        if (
                            (Boolean(candidate1) && rawPassword === candidate1) ||
                            (Boolean(candidate2) && rawPassword === candidate2) ||
                            (Boolean(candidate3) && rawPassword === candidate3)
                        ) {
                            isVerifiedRequestMatch = true;
                        }
                    }
                }

                if (!isVerifiedRequestMatch) {
                    const { RecruitmentApplication } = await import('../models/recruitmentApplication.model').catch(() => ({ RecruitmentApplication: null as any }));
                    if (typeof RecruitmentApplication?.findOne === 'function') {
                        const linkedApp = await RecruitmentApplication.findOne({
                            $or: [
                                ...(admin.email ? [{ 'applicant.email': admin.email.toLowerCase() }] : []),
                                ...(admin.userId ? [{ 'applicant.yaroId': String(admin.userId) }, { 'applicant.userId': admin.userId }] : [])
                            ]
                        }).select('roleData status').lean();
                        if (linkedApp && ['approved', 'joined'].includes(String(linkedApp.status || '').toLowerCase()) && linkedApp?.roleData?.password && rawPassword === linkedApp.roleData.password) {
                            isVerifiedRequestMatch = true;
                        }
                    }
                }

                if (isVerifiedRequestMatch) {
                    const healedHash = await generateSecureHash(rawPassword);
                    if (typeof User.updateOne === 'function') {
                        await User.updateOne({ _id: admin._id }, { $set: { password: healedHash } });
                    }
                    admin.password = healedHash;
                    isPasswordValid = true;
                }
            } catch (healErr) {
                console.error('[AdminLogin] Linked credential verification failed:', healErr);
            }
        }

        if (!isPasswordValid) {
            try {
                await LoginHistory.create({
                    userId: admin._id,
                    email: email.toLowerCase().trim(),
                    role: admin.role,
                    ipAddress: clientIp,
                    userAgent,
                    loginStatus: 'Failed_Invalid_Credentials',
                    failureReason: 'Incorrect password'
                });
            } catch (logErr) {
                console.error('[AdminLogin] Failed to write LoginHistory for wrong password:', logErr);
            }
            return next(new AppError('Invalid credentials', 401));
        }

        // Log Successful Login (non-blocking)
        try {
            await LoginHistory.create({
                userId: admin._id,
                email: email.toLowerCase().trim(),
                role: admin.role,
                ipAddress: clientIp,
                userAgent,
                loginStatus: 'Success',
                failureReason: ''
            });
        } catch (logErr) {
            console.error('[AdminLogin] Failed to write LoginHistory for success:', logErr);
        }

        // Generate tokens
        const accessToken = generateToken(admin.userId.toString(), 'access');
        const refreshToken = generateToken(admin.userId.toString(), 'refresh');

        // Update active token, refresh token + last login timestamp safely via findByIdAndUpdate
        await User.findByIdAndUpdate(admin._id, {
            $set: {
                activeToken: accessToken,
                refreshToken: refreshToken,
                lastLogin: new Date()
            }
        });

        // Remove sensitive fields
        const adminData = admin.toObject();
        delete adminData.password;
        delete adminData.refreshToken;

        const data = {
            user: adminData,
            token: accessToken,
            refreshToken,
            mustChangePassword: (admin as any).mustChangePassword === true,
        };

        return sendResponse(res, 200, true, 'Login successful', data);
    } catch (error: any) {
        await Logger('adminLogin', error);
        next(new AppError(error?.message || 'Error during login', error?.statusCode || 500));
    }
};


// Admin logout
export const adminLogout = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const adminId = (req as any).user._id;

        // Clear refresh token
        await User.findByIdAndUpdate(adminId, {
            refreshToken: '',
        });

        return sendResponse(res, 200, true, 'Logout successful');
    } catch (error) {
        await Logger('adminLogout', error);
        next(new AppError('Error during logout', 500));
    }
};

// Change password (used for first-login forced change and voluntary changes)
export const changePassword = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const adminId = (req as any).user.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return next(new AppError('Current password and new password are required', 400));
        }

        // Password complexity validation
        const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*])[A-Za-z\d!@#$%^&*]{10,20}$/;
        if (!passwordRegex.test(newPassword)) {
            return next(new AppError(
                'New password must be 10-20 characters and contain at least one uppercase letter, one lowercase letter, one number, and one special character (!@#$%^&*)',
                400
            ));
        }

        const user = await User.findById(adminId).select('+password +mustChangePassword');
        if (!user) {
            return next(new AppError('User not found', 404));
        }

        // Verify current password
        const isValid = await verifySecureHash(currentPassword, user.password!);
        if (!isValid) {
            return next(new AppError('Current password is incorrect', 401));
        }

        // Prevent reusing the same password
        const isSamePassword = await verifySecureHash(newPassword, user.password!);
        if (isSamePassword) {
            return next(new AppError('New password cannot be the same as your current password', 400));
        }

        // Hash and save new password
        const cleanedNewPassword = String(newPassword).trim();
        const hashedNewPassword = await generateSecureHash(cleanedNewPassword);
        user.password = hashedNewPassword;
        (user as any).mustChangePassword = false;
        await user.save();

        return sendResponse(res, 200, true, 'Password changed successfully. Please login with your new password.');
    } catch (error) {
        await Logger('changePassword', error);
        next(new AppError('Error changing password', 500));
    }
};

// Get admin profile
export const getAdminProfile = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const adminId = (req as any).user.userId;
        const admin = await User.findOne({ userId: adminId }).select('-password -refreshToken');
        if (!admin) {
            return next(new AppError('Admin not found', 404));
        }

        return sendResponse(res, 200, true, 'Admin profile fetched successfully', admin);
    } catch (error) {
        await Logger('getAdminProfile', error);
        next(new AppError('Error fetching admin profile', 500));
    }
};

// Update admin profile
export const updateAdminProfile = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const adminId = (req as any).user._id;
        const { name, password } = req.body;

        const updates: any = { name };

        // If password is provided, hash it and add to updates
        if (password) {
            updates.password = await generateSecureHash(password);
        }

        const admin = await User.findByIdAndUpdate(
            adminId,
            updates,
            { new: true }
        ).select('-password -refreshToken');

        if (!admin) {
            return next(new AppError('Admin not found', 404));
        }

        return sendResponse(res, 200, true, 'Admin profile updated successfully', admin);
    } catch (error) {
        await Logger('updateAdminProfile', error);
        next(new AppError('Error updating admin profile', 500));
    }
};

// admin add coin in user account
export const addCoinsToUser = async (req: AuthRequest, res: Response) => {
    try {
        const { userId, coins } = req.body;
        const { role } = req.user || {};

        if (!['owner', 'superAdmin', 'admin'].includes(role || '')) {
            return sendResponse(res, 403, false, "Access Denied");
        }

        if (!userId || !coins) {
            return sendResponse(res, 400, false, "Coins and UserId are required");
        }

        const amountToAdd = Number(coins);
        if (isNaN(amountToAdd) || amountToAdd <= 0) {
            return sendResponse(res, 400, false, "Invalid coins amount");
        }

        const user = await User.findOne({
            $or: [
                ...(!isNaN(Number(userId)) && String(userId).trim() !== '' ? [{ userId: Number(userId) }] : []),
                { customDisplayId: String(userId).trim() },
                { equippedCustomId: String(userId).trim() },
                { meethiId: String(userId).trim() },
                { uniqueId: String(userId).trim() },
            ],
            isDeleted: { $ne: true },
        });

        if (!user) {
            return sendResponse(res, 404, false, "User not found");
        }

        user.diamonds = (user.diamonds || 0) + amountToAdd;
        await user.save();

        // Create recharge history
        await RechargeHistory.create({
            userId: user.userId,
            type: RechargeType.OFFLINE,
            coins: amountToAdd,
            diamonds: amountToAdd,
            date: new Date(),
            sellerId: req.user?.userId
        });

        const { emitUserBalanceUpdated } = await import('../utils/balanceEmitter');
        emitUserBalanceUpdated(user);

        const { VipService } = await import('../services/vip.service');
        void VipService.recordCoinRechargeAndSyncVip(user._id, amountToAdd, 'admin_recharge').catch(() => {});

        return sendResponse(res, 200, true, "Coins added successfully", {
            coins: user.diamonds,
            diamonds: user.diamonds,
            beans: (user as any).beans ?? user.coins ?? 0,
            currentCoins: user.diamonds,
            currentDiamonds: user.diamonds
        });

    } catch (error: any) {
        await Logger("addCoinsToUser", error);
        return sendResponse(res, 500, false, error.message);
    }
};

// admin add diamonds in user account
export const addDiamondsToUser = async (req: AuthRequest, res: Response) => {
    try {
        const { userId, diamonds, coins } = req.body;
        const { role } = req.user || {};

        if (!['owner', 'superAdmin', 'admin'].includes(role || '')) {
            return sendResponse(res, 403, false, "Access Denied");
        }

        const effectiveAmount = diamonds ?? coins;
        if (!userId || !effectiveAmount) {
            return sendResponse(res, 400, false, "Coins and UserId are required");
        }

        const amountToAdd = Number(effectiveAmount);
        if (isNaN(amountToAdd) || amountToAdd <= 0) {
            return sendResponse(res, 400, false, "Invalid coins amount");
        }

        const user = await User.findOne({
            $or: [
                ...(!isNaN(Number(userId)) && String(userId).trim() !== '' ? [{ userId: Number(userId) }] : []),
                { customDisplayId: String(userId).trim() },
                { equippedCustomId: String(userId).trim() },
                { meethiId: String(userId).trim() },
                { uniqueId: String(userId).trim() },
            ],
            isDeleted: { $ne: true },
        });

        if (!user) {
            return sendResponse(res, 404, false, "User not found");
        }

        user.diamonds = (user.diamonds || 0) + amountToAdd;
        await user.save();

        // Create recharge history
        await RechargeHistory.create({
            userId: user.userId,
            type: RechargeType.OFFLINE,
            coins: amountToAdd,
            diamonds: amountToAdd,
            date: new Date(),
            sellerId: req.user?.userId
        });

        const { emitUserBalanceUpdated } = await import('../utils/balanceEmitter');
        emitUserBalanceUpdated(user);

        const { VipService } = await import('../services/vip.service');
        void VipService.recordCoinRechargeAndSyncVip(user._id, amountToAdd, 'admin_recharge').catch(() => {});

        return sendResponse(res, 200, true, "Coins added successfully", {
            coins: user.diamonds,
            diamonds: user.diamonds,
            beans: (user as any).beans ?? user.coins ?? 0,
            currentCoins: user.diamonds,
            currentDiamonds: user.diamonds
        });

    } catch (error: any) {
        await Logger("addDiamondsToUser", error);
        return sendResponse(res, 500, false, error.message);
    }
};

// Verify user by ID/Username for Recharge
export const verifyUserForRecharge = async (req: AuthRequest, res: Response) => {
    try {
        const { identifier } = req.params;
        if (!identifier) {
            return sendResponse(res, 400, false, "User ID or Username is required");
        }

        const trimmed = String(identifier).trim();
        const numId = Number(trimmed);

        const cleanHandle = trimmed.replace(/^@/, '');
        const query: any = { isDeleted: { $ne: true } };
        const lookupOr: any[] = [
            { meethiId: trimmed },
            { customDisplayId: trimmed },
            { equippedCustomId: trimmed },
            { uniqueId: trimmed },
            { displayId: trimmed },
            { employeeCode: trimmed },
            { specialCode: trimmed },
            { userName: trimmed },
            { userName: cleanHandle },
        ];
        if (!isNaN(numId) && numId > 0) {
            lookupOr.unshift({ userId: numId });
        }
        query.$or = lookupOr;

        const user = await User.findOne(query).select("userId name userName meethiId customDisplayId equippedCustomId uniqueId displayId image coins diamonds role isBlocked");

        if (!user) {
            return sendResponse(res, 404, false, "User not found with this ID or Username");
        }

        return sendResponse(res, 200, true, "User verified successfully", {
            user: {
                userId: user.userId,
                name: user.name || "N/A",
                userName: user.userName ? (user.userName.startsWith('@') ? user.userName : `@${user.userName}`) : `@user${user.userId}`,
                meethiId: user.meethiId || String(user.userId),
                image: user.image || "",
                coins: user.diamonds || 0,
                beans: user.coins || 0,
                diamonds: user.diamonds || 0,
                role: user.role,
                isBlocked: user.isBlocked
            }
        });
    } catch (error: any) {
        await Logger("verifyUserForRecharge", error);
        return sendResponse(res, 500, false, error.message || "Failed to verify user");
    }
};


// ============ Role Hierarchy: Employee Code Generator ============

const generateEmployeeCode = (prefix: string, userId: number): string => {
    const random = Math.random().toString(36).substring(2, 6).toUpperCase();
    return `${prefix}${userId}${random}`;
};

// ============ Role Hierarchy: Who Can Create Whom ============
// owner          -> operator, superAdmin, admin, agency, coinSeller, host, user
// operator       -> superAdmin, admin, agency, coinSeller, host, user
// superAdmin     -> admin, agency, coinSeller, host, user
// admin          -> agency, coinSeller, host, user
// agency         -> host, user
const buildCanCreateMap = () => {
    const roles = ['owner', 'operator', 'countryManager', 'stateManager', 'superAdmin', 'admin', 'bdLeader', 'bd', 'agency', 'coinSeller', 'customerSupport', 'host'];
    const map: Record<string, string[]> = {};
    for (const r of roles) {
        const list = getAllowedHireRoles(r);
        map[r] = list;
        map[r.toLowerCase()] = list;
    }
    map['country-manager'] = map.countryManager;
    map['state-manager'] = map.stateManager;
    map['super-admin'] = map.superAdmin;
    map['bd-leader'] = map.bdLeader;
    return map;
};
const canCreate: Record<string, string[]> = buildCanCreateMap();

const roleCodePrefix: Record<string, string> = {
    countryManager: 'CM',
    'country-manager': 'CM',
    countrymanager: 'CM',
    stateManager: 'SM',
    'state-manager': 'SM',
    statemanager: 'SM',
    operator:   'OPR',
    superAdmin: 'SA',
    'super-admin': 'SA',
    superadmin: 'SA',
    admin:      'ADM',
    bdLeader:   'BDL',
    'bd-leader': 'BDL',
    bdleader:   'BDL',
    bd:         'BD',
    agency:     'AGN',
    coinSeller: 'CS',
    customerSupport: 'SUP',
    host:       'HST',
    user:       'USR',
};

// ============ Create any sub-role employee / user ============
export const createEmployee = async (req: AuthRequest, res: Response) => {
    try {
        const { role: creatorRole, userId: creatorUserId, id: creatorId } = req.user || {};

        const { name, email, password, phoneNumber, targetRole, documents } = req.body;
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const normalizedPhone = phoneNumber ? String(phoneNumber).trim() : '';

        const allowedRoles = getAllowedHireRoles(creatorRole);
        const roleToCreate = normalizeHireRoleKey(targetRole || 'user');
        const accountRoleScope = getAccountRoleScope(roleToCreate);
        if (!creatorRole || !allowedRoles.includes(roleToCreate)) {
            return sendResponse(res, 403, false, `Access Denied: A "${creatorRole || 'user'}" cannot create a "${roleToCreate}" (same or higher post is prohibited).`);
        }

        if (!name || !normalizedEmail || !password) {
            return sendResponse(res, 400, false, 'Name, Email, and Password are required.');
        }

        const rawDocs = Array.isArray(documents) ? documents.filter(Boolean) : (documents ? [documents] : []);
        const docList = rawDocs.map((d: any) => (typeof d === 'string' ? d : (d?.url || d?.uri || JSON.stringify(d)))).filter(Boolean);

        const existingEmail = await User.findOne({
            email: normalizedEmail,
            role: { $in: accountRoleScope },
        })
            .select('userId role isDeleted status')
            .lean();
        if (existingEmail) {
            const accountState = existingEmail.isDeleted || existingEmail.status === 'Deleted'
                ? 'a deleted account'
                : `an existing ${existingEmail.role || 'user'} account`;
            return sendResponse(
                res,
                409,
                false,
                `This email is already registered to ${accountState} (User ID: ${existingEmail.userId}). Use another email or update the existing account.`
            );
        }

        if (normalizedPhone) {
            const existingPhone = await User.findOne({
                phoneNumber: normalizedPhone,
                role: { $in: accountRoleScope },
            })
                .select('userId role isDeleted status')
                .lean();
            if (existingPhone) {
                return sendResponse(
                    res,
                    409,
                    false,
                    `This phone number is already registered (User ID: ${existingPhone.userId}).`
                );
            }
        }

        const hashedPassword = await generateSecureHash(String(password).trim());
        const newUserId = await generateUniqueId();
        const employeeCode = generateEmployeeCode(roleCodePrefix[roleToCreate] || 'EMP', newUserId);
        const creator = await User.findById(creatorId).lean();
        if (!creator) {
            return sendResponse(res, 401, false, 'Creator account not found');
        }
        let hiringScope;
        try {
            hiringScope = deriveHiringScope(creator, roleToCreate, req.body);
            validateManagerDocuments(roleToCreate, rawDocs);
        } catch (error: any) { return sendResponse(res, 400, false, error.message); }
        const creatorPath = creator.hierarchyPath
            ? `${creator.hierarchyPath}/${creator._id}`
            : String(creator._id);

        const newEmployee = await User.create({
            name,
            email: normalizedEmail,
            password: hashedPassword,
            phoneNumber: normalizedPhone || undefined,
            role: roleToCreate,
            userId: newUserId,
            gender: 'other',
            emailVerified: true,
            isActive: true,
            employeeCode,
            referredBy: creatorId,
            parentId: creatorId,
            parentRole: creatorRole,
            createdBy: creatorId,
            createdByRole: creatorRole,
            ownerId: creator.ownerId || (creatorRole === 'owner' ? creator._id : undefined),
            operatorId: creator.operatorId || (creatorRole === 'operator' ? creator._id : undefined),
            countryManagerId: (creator as any).countryManagerId || (['countryManager', 'country-manager'].includes(creatorRole) ? creator._id : undefined),
            stateManagerId: (creator as any).stateManagerId || (['stateManager', 'state-manager'].includes(creatorRole) ? creator._id : undefined),
            superAdminId: creator.superAdminId || (creatorRole === 'superAdmin' ? creator._id : undefined),
            adminId: creator.adminId || (creatorRole === 'admin' ? creator._id : undefined),
            agencyId: (creator as any).agencyId || (creatorRole === 'agency' ? creator._id : undefined),
            referrerId: String(creator._id),
            referrerRole: creatorRole,
            hierarchyPath: creatorPath,
            hiringScope,
            country: typeof req.body.country === "string" ? { name: req.body.country } : req.body.country,
            state: req.body.state,
            documents: docList,
            device: {
                createdDeviceId: 'ADMIN_PANEL',
                currentDeviceId: 'ADMIN_PANEL'
            }
        });

        const empData = newEmployee.toObject();
        delete empData.password;

        return sendResponse(res, 201, true, `${roleToCreate} created successfully`, {
            ...empData,
            employeeCode,
        });
    } catch (error: any) {
        await Logger('createEmployee', error);
        if (error?.code === 11000) {
            const field = Object.keys(error.keyPattern || error.keyValue || {})[0] || 'value';
            return sendResponse(
                res,
                409,
                false,
                `An account with this ${field} already exists. Search all users, including deleted accounts, or use a different ${field}.`
            );
        }
        return sendResponse(res, 500, false, error.message);
    }
};

// ============ Admin fetch all recharge history logs ============
export const getAdminRechargeHistory = async (req: AuthRequest, res: Response) => {
    try {
        const { role } = req.user || {};
        if (!['owner', 'operator', 'superAdmin', 'admin'].includes(role || '')) {
            return sendResponse(res, 403, false, "Access Denied");
        }

        const { page = 1, limit = 50, type, userId, status, search, startDate, endDate } = req.query;
        const pageNumber = Math.max(1, parseInt(page as string, 10) || 1);
        const limitNumber = Math.max(1, parseInt(limit as string, 10) || 50);
        const skip = (pageNumber - 1) * limitNumber;

        const query: any = {};
        if (userId) {
            query.userId = Number(userId);
        }
        if (type && type !== 'all') {
            query.type = String(type).toLowerCase();
        }
        if (status && status !== 'all') {
            query.status = String(status).toUpperCase();
        }
        if (startDate || endDate) {
            query.date = {};
            if (startDate) query.date.$gte = new Date(startDate as string);
            if (endDate) query.date.$lte = new Date(endDate as string);
        }

        if (search) {
            const s = String(search).trim();
            const escapedS = s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
            const numSearch = !isNaN(Number(s)) ? Number(s) : null;
            const searchRegex = new RegExp(escapedS, 'i');

            const matchingUsers = await User.find({
                $or: [
                    ...(numSearch ? [{ userId: numSearch }] : []),
                    { name: searchRegex },
                    { email: searchRegex },
                    { phoneNumber: searchRegex },
                    { meethiId: searchRegex }
                ]
            }).select('userId').lean();
            const matchingUserIds = matchingUsers.map(u => u.userId);

            query.$or = [
                ...(matchingUserIds.length > 0 ? [{ userId: { $in: matchingUserIds } }] : []),
                ...(numSearch ? [{ sellerId: numSearch }] : []),
                { transactionId: searchRegex },
                { orderId: searchRegex },
                { productId: searchRegex }
            ];
        }

        const totalRecords = await RechargeHistory.countDocuments(query);
        const records = await RechargeHistory.find(query)
            .sort({ date: -1, createdAt: -1 })
            .skip(skip)
            .limit(limitNumber)
            .lean();

        const userIds = [...new Set(records.map(r => r.userId).filter(Boolean))];
        const sellerIds = [...new Set(records.map(r => r.sellerId).filter(Boolean))];
        const allIds = [...new Set([...userIds, ...sellerIds])];

        const users = await User.find({ userId: { $in: allIds } })
            .select('userId name email phoneNumber meethiId role image gender specialCode employeeCode')
            .lean();
        const userMap = new Map(users.map(u => [u.userId, u]));

        const formattedHistory = records.map(rec => {
            const targetUser = userMap.get(rec.userId) || { name: `User #${rec.userId}`, email: '', meethiId: '', userId: rec.userId };
            const performerUser = rec.sellerId ? userMap.get(rec.sellerId) : null;

            return {
                ...rec,
                user: targetUser,
                rechargedBy: performerUser || (rec.sellerId ? { name: `Staff #${rec.sellerId}`, role: 'admin' } : (rec.type === 'offline' ? { name: 'Admin / Staff', role: 'admin' } : { name: 'Automated Gateway', role: 'system' }))
            };
        });

        const [offlineStats, onlineStats] = await Promise.all([
            RechargeHistory.aggregate([
                { $match: { type: 'offline' } },
                { $group: { _id: null, totalAmount: { $sum: '$amount' }, totalDiamonds: { $sum: '$diamonds' }, count: { $sum: 1 } } }
            ]),
            RechargeHistory.aggregate([
                { $match: { type: 'online' } },
                { $group: { _id: null, totalAmount: { $sum: '$amount' }, totalDiamonds: { $sum: '$diamonds' }, count: { $sum: 1 } } }
            ])
        ]);

        return sendResponse(res, 200, true, "Recharge history fetched successfully", {
            history: formattedHistory,
            totalRecords,
            currentPage: pageNumber,
            totalPages: Math.ceil(totalRecords / limitNumber),
            stats: {
                offline: offlineStats[0] || { totalAmount: 0, totalDiamonds: 0, count: 0 },
                online: onlineStats[0] || { totalAmount: 0, totalDiamonds: 0, count: 0 }
            }
        });
    } catch (error: any) {
        await Logger("getAdminRechargeHistory", error);
        return sendResponse(res, 500, false, error.message);
    }
};

// ============ List sub-employees (with data isolation) ============
export const listEmployees = async (req: AuthRequest, res: Response) => {
    try {
        const { role, id: myId } = req.user || {};
        const { targetRole } = req.query;

        if (!role || !canCreate[role]) {
            return sendResponse(res, 403, false, 'Access Denied');
        }

        const allowedRoles = canCreate[role];

        // owners/operators/superAdmins see ALL staff members by default
        // admins and agencies only see their own sub-employees
        const roleFilter = targetRole && allowedRoles.includes(targetRole as string)
            ? [targetRole as string]
            : allowedRoles.filter(r => PANEL_ACCOUNT_ROLES.includes(r as any));


        if (roleFilter.includes('user') && !['owner', 'operator'].includes(role)) {
            return sendResponse(res, 403, false, 'Only owner and operator can view users');
        }
        const hierarchyScope = HierarchyScopeService.buildUserScope({
            id: String(myId),
            role,
        });
        const query: any = {
            $and: [
                hierarchyScope,
                { role: { $in: roleFilter, $ne: 'owner' }, isDeleted: false },
            ],
        };

        if (role === 'operator') {
            const ownerInfo = await HierarchyScopeService.getOwnerReferralInfo();
            const exclusionFilter = HierarchyScopeService.buildOwnerReferralExclusionFilter('operator', 'user', ownerInfo);
            if (Object.keys(exclusionFilter).length > 0) {
                query.$and.push(exclusionFilter);
            }
        }

        const employees = await User.find(query)
            .select('-password -refreshToken')
            .sort({ createdAt: -1 });

        return sendResponse(res, 200, true, 'Employees fetched', employees);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// ============ Block/Unblock sub-employee ============
export const toggleBlockEmployee = async (req: AuthRequest, res: Response) => {
    try {
        const { role, id: myId } = req.user || {};

        if (!role || !canCreate[role]) {
            return sendResponse(res, 403, false, 'Access Denied');
        }

        const { id } = req.params;
        const employee = await User.findById(id);

        if (!employee || employee.isDeleted) {
            return sendResponse(res, 404, false, 'Employee not found');
        }

        const visibleEmployee = await User.exists({
            $and: [
                HierarchyScopeService.buildUserScope({ id: String(myId), role }),
                { _id: employee._id },
            ],
        });
        if (!visibleEmployee || !canCreate[role].includes(String(employee.role))) {
            return sendResponse(res, 403, false, 'Access Denied: Not your subordinate');
        }

        employee.isBlocked = !employee.isBlocked;
        await employee.save();

        return sendResponse(res, 200, true, `Employee ${employee.isBlocked ? 'blocked' : 'unblocked'} successfully`);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// ============ Owner Override: Linkage ============
export const overrideEmployeeLinkage = async (req: AuthRequest, res: Response) => {
    try {
        const { role } = req.user || {};
        if (role !== 'owner') {
            return sendResponse(res, 403, false, 'Access Denied: Only owners can override linkages');
        }

        const { id } = req.params;
        const { referredBy, employeeCode } = req.body;

        const employee = await User.findById(id);
        if (!employee) {
            return sendResponse(res, 404, false, 'Employee not found');
        }

        if (referredBy !== undefined) {
            // Check if referring user exists
            if (referredBy) {
                const referringUser = await User.findById(referredBy);
                if (!referringUser) {
                    return sendResponse(res, 404, false, 'Referring user not found');
                }
            }
            employee.referredBy = referredBy || undefined;
        }
        
        if (employeeCode !== undefined) {
            if (employeeCode) {
                const existingCode = await User.findOne({ employeeCode, _id: { $ne: employee._id } });
                if (existingCode) {
                    return sendResponse(res, 400, false, 'Employee code already in use by another user');
                }
            }
            employee.employeeCode = employeeCode;
        }

        await employee.save();
        return sendResponse(res, 200, true, 'Employee linkage updated successfully');
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message);
    }
};

// ============ Legacy: Keep createAgencyAdmin for backward compat ============
export const createAgencyAdmin = createEmployee;
export const getAllAdmins = listEmployees;
export const toggleBlockAdmin = toggleBlockEmployee;

// ============ Admin Create Fake / Test User (Can Login via Phone & Password in Mobile App) ============
export const createMockUser = async (req: AuthRequest, res: Response) => {
    try {
        const { role: creatorRole, userId: creatorUserId, id: creatorId } = req.user || {};

        if (!['owner', 'operator', 'superAdmin', 'admin', 'super-admin'].includes(creatorRole || '')) {
            return sendResponse(res, 403, false, 'Access Denied: Only Admin, Super Admin, Operator, or Owner can create test users.');
        }

        const isTestAccount = Boolean(req.body.isTestAccount || req.body.accountType === 'test');
        if (isTestAccount && creatorRole !== 'owner') {
            return sendResponse(res, 403, false, 'Permission Denied: Only Owner can create Test IDs.');
        }

        const {
            name,
            phoneNumber,
            password,
            gender = 'male',
            diamonds = 1000,
            coins = 10000,
            email,
            customUserId,
            customRoomId,
            roomId,
            image,
            country = { name: 'India', code: 'IN', flag: '🇮🇳' },
        } = req.body;

        if (!name || !String(name).trim()) {
            return sendResponse(res, 400, false, 'Name is required.');
        }

        if (!phoneNumber || !String(phoneNumber).trim()) {
            return sendResponse(res, 400, false, 'Phone number is required.');
        }

        if (!password || String(password).trim().length < 4) {
            return sendResponse(res, 400, false, 'Password must be at least 4 characters long.');
        }

        const rawPhone = String(phoneNumber).trim();
        const cleanDigits = rawPhone.replace(/\D/g, '');
        if (cleanDigits.length < 6) {
            return sendResponse(res, 400, false, 'Phone number must contain at least 6 digits.');
        }

        // Standardize phone format: ensure +91 if 10 digits without code, or use rawPhone if already has '+'
        const normalizedPhone = rawPhone.startsWith('+')
            ? `+${cleanDigits}`
            : (cleanDigits.length === 10 ? `+91${cleanDigits}` : `+${cleanDigits}`);

        const last10 = cleanDigits.slice(-10);

        // Check if phone number already exists in APP_ACCOUNT_ROLES
        const existingUser = await User.findOne({
            $or: [
                { phoneNumber: normalizedPhone },
                { phoneNumber: rawPhone },
                ...(last10.length >= 7 ? [{ phoneNumber: new RegExp(`${last10}$`) }] : [])
            ],
            role: { $in: APP_ACCOUNT_ROLES },
            isDeleted: false,
        }).select('userId name phoneNumber').lean();

        if (existingUser) {
            return sendResponse(
                res,
                409,
                false,
                `Phone number ${normalizedPhone} is already in use by User ID: ${existingUser.userId} (${existingUser.name}).`
            );
        }

        // Check email if provided
        const normalizedEmail = email ? String(email).trim().toLowerCase() : undefined;
        if (normalizedEmail) {
            const existingEmail = await User.findOne({
                email: normalizedEmail,
                role: { $in: APP_ACCOUNT_ROLES },
                isDeleted: false,
            }).select('userId name').lean();
            if (existingEmail) {
                return sendResponse(
                    res,
                    409,
                    false,
                    `Email ${normalizedEmail} is already in use by User ID: ${existingEmail.userId}.`
                );
            }
        }

        // Determine User ID
        let assignedUserId: number;
        if (customUserId) {
            const reqId = Number(customUserId);
            if (isNaN(reqId) || reqId <= 0) {
                return sendResponse(res, 400, false, 'Custom User ID must be a valid positive integer.');
            }
            const exists = await User.findOne({ userId: reqId }).select('userId').lean();
            if (exists) {
                return sendResponse(res, 409, false, `User ID ${reqId} is already taken. Please choose another.`);
            }
            assignedUserId = reqId;
        } else {
            assignedUserId = await generateUniqueId();
        }

        const cleanRoomId = String(customRoomId || roomId || '').trim();
        if (cleanRoomId) {
            const roomCheck = await isRoomIdAvailable(cleanRoomId);
            if (!roomCheck.available) {
                return sendResponse(res, 409, false, roomCheck.reason || `Room ID ${cleanRoomId} is not available.`);
            }
        }

        const hashedPassword = await generateSecureHash(String(password).trim());
        const validGender = ['male', 'female', 'other'].includes(String(gender).toLowerCase())
            ? (String(gender).toLowerCase() as any)
            : 'male';

        const defaultAvatar = validGender === 'female'
            ? 'https://api.yaroapp.in/uploads/avatars/female_default.webp'
            : 'https://api.yaroapp.in/uploads/avatars/male_default.webp';

        const newUser = new User({
            userId: assignedUserId,
            name: String(name).trim(),
            phoneNumber: normalizedPhone,
            password: hashedPassword,
            email: normalizedEmail || `${assignedUserId}@yaro.test`,
            gender: validGender,
            role: UserRole.USER,
            authType: AuthType.PHONE,
            image: image || defaultAvatar,
            diamonds: Number(diamonds) >= 0 ? Number(diamonds) : 1000,
            coins: Number(coins) >= 0 ? Number(coins) : 10000,
            isActive: true,
            isBlocked: false,
            isDeleted: false,
            phoneVerified: true,
            emailVerified: true,
            profileCompleted: true,
            welcomeRewardClaimed: true,
            isFake: !isTestAccount,
            isMockUser: true,
            isTestAccount: Boolean(isTestAccount),
            country: typeof country === 'string' ? { name: country, code: 'IN', flag: '🇮🇳' } : country,
            createdBy: creatorId,
            createdByRole: creatorRole,
            device: {
                createdDeviceId: isTestAccount ? 'OWNER_TEST_USER' : 'ADMIN_MOCK_USER',
                currentDeviceId: isTestAccount ? 'OWNER_TEST_USER' : 'ADMIN_MOCK_USER',
                loggedInDeviceIds: [isTestAccount ? 'OWNER_TEST_USER' : 'ADMIN_MOCK_USER'],
            },
        });

        await newUser.save();

        if (cleanRoomId) {
            await Room.create({
                title: `${newUser.name}'s Room`,
                channelName: cleanRoomId,
                customDisplayId: cleanRoomId,
                uniqueId: cleanRoomId,
                ownerId: newUser._id,
                category: 'Chat 💬',
                seatCount: 8,
                coverImage: newUser.image,
                isCustomId: true,
                isActive: true,
                isArchived: false,
            });
        }

        const userObj = newUser.toObject();
        delete userObj.password;

        return sendResponse(res, 201, true, `${isTestAccount ? 'Test ID' : 'Fake ID'} created successfully. Can login directly with phone and password.`, {
            ...userObj,
            ...(cleanRoomId ? { roomId: cleanRoomId } : {}),
            loginCredentials: {
                phoneNumber: normalizedPhone,
                rawPhoneNumber: rawPhone,
                userId: assignedUserId,
                ...(cleanRoomId ? { roomId: cleanRoomId } : {}),
                password: String(password).trim(),
            }
        });
    } catch (error: any) {
        await Logger('createMockUser', error);
        return sendResponse(res, 500, false, error.message || 'Failed to create fake user');
    }
};
