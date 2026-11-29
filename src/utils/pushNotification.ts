import admin from "firebase-admin";
import path from "path";
import fs from "fs";

export const EXPECTED_FIREBASE_PROJECT_ID = 'yaro-voice-chat';

// ✅ initialize once
if (!admin.apps.length) {
  try {
    let serviceAccount = null;

    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      try {
        const raw = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
        const jsonStr = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
        serviceAccount = JSON.parse(jsonStr);
      } catch (err: any) {
        console.error('[Firebase] Failed to parse FIREBASE_SERVICE_ACCOUNT env var:', err?.message || err);
      }
    }

    if (!serviceAccount) {
      const candidatePaths = [
        process.env.GOOGLE_APPLICATION_CREDENTIALS,
        path.resolve(process.cwd(), 'src/configs/serviceAccountKey.json'),
        path.resolve(process.cwd(), 'configs/serviceAccountKey.json'),
        path.resolve(__dirname, '../configs/serviceAccountKey.json'),
      ].filter((p): p is string => Boolean(p));

      const foundPath = candidatePaths.find(p => fs.existsSync(p));
      if (foundPath) {
        try {
          const fileText = fs.readFileSync(foundPath, 'utf8');
          serviceAccount = JSON.parse(fileText);
        } catch (err: any) {
          console.warn('[Firebase] Failed to read service account key from file:', foundPath, err?.message || err);
        }
      }
    }

    if (serviceAccount) {
      const detectedProjectId = serviceAccount.project_id;
      if (detectedProjectId && detectedProjectId !== EXPECTED_FIREBASE_PROJECT_ID) {
        console.error(
          `❌ [Firebase] Project ID mismatch! Configured service account belongs to '${detectedProjectId}', ` +
          `but production requires '${EXPECTED_FIREBASE_PROJECT_ID}'. Refusing legacy credentials.`
        );
        admin.initializeApp({
          projectId: EXPECTED_FIREBASE_PROJECT_ID,
        });
      } else {
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
          projectId: EXPECTED_FIREBASE_PROJECT_ID,
        });
        console.log(`✅ [Firebase] Admin SDK initialized successfully for project: ${EXPECTED_FIREBASE_PROJECT_ID}`);
      }
    } else {
      console.warn(`[Firebase] No service account key found. Initializing with default project: ${EXPECTED_FIREBASE_PROJECT_ID}`);
      admin.initializeApp({
        projectId: EXPECTED_FIREBASE_PROJECT_ID,
      });
    }
  } catch (error: any) {
    console.warn('[Firebase] Initialization error:', error?.message || error);
    if (!admin.apps.length) {
      admin.initializeApp({
        projectId: EXPECTED_FIREBASE_PROJECT_ID,
      });
    }
  }
}

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, string>; // extra custom data
}

export const sendPushNotification = async (
  deviceTokens: string[], // multiple FCM tokens
  payload: PushPayload
): Promise<{ success: boolean; message?: string; successCount?: number; failureCount?: number; responses?: admin.messaging.SendResponse[] }> => {
  if (!deviceTokens || deviceTokens.length === 0) {
    return { success: false, message: "No device tokens provided" };
  }

  const tokens = [...new Set(deviceTokens.filter(token => typeof token === 'string' && token.trim()))];
  if (!tokens.length) return { success: false, message: 'No valid device tokens provided' };
  if (tokens.length > 500) {
    const results = [];
    for (let offset = 0; offset < tokens.length; offset += 500) {
      results.push(await sendPushNotification(tokens.slice(offset, offset + 500), payload));
    }
    return {
      success: results.every(result => result.success),
      successCount: results.reduce((sum, result) => sum + (result.successCount || 0), 0),
      failureCount: results.reduce((sum, result) => sum + (result.failureCount || 0), 0)
    };
  }
  deviceTokens = tokens;
  try {
    const message: admin.messaging.MulticastMessage = {
      tokens: deviceTokens,
      // The requirement "Adjust push notification flow to show login page before notifications"
      // Can be met by passing a specific action flag in data for the client to handle
      data: {
        ...payload.data,
        action: payload.data?.action || (payload.data?.type === 'room_open' ? 'open_room' : payload.data?.type === 'message' ? 'open_chat' : 'open_activity'),
        title: payload.title,
        body: payload.body,
      },
      notification: {
        title: payload.title,
        body: payload.body,
      },
      android: {
        priority: "high",
        notification: {
          channelId: payload.data?.type === 'message' ? 'chat_messages_v2' : 'activity_notifications_v1',
          sound: 'default',
          ...(payload.data?.notificationId ? { tag: payload.data.notificationId } : {}),
        },
      },
      ...(payload.data?.type === 'room_open' ? { apns: { payload: { aps: { sound: 'default' } } } } : {}),
    };

    if (payload.data?.type === 'message') {
      // Android must let the headless handler display Reply/Mark as read actions.
      delete message.notification;
      delete message.android!.notification;
      message.apns = { headers: { 'apns-priority': '10' }, payload: { aps: {
        alert: { title: payload.title, body: payload.body }, sound: 'default', contentAvailable: true,
      } } };
    }

    const response = await admin.messaging().sendEachForMulticast(message);

    if (response.failureCount > 0) {
      const tokensToRemove: string[] = [];
      response.responses.forEach((res, index) => {
        if (!res.success && res.error) {
          const code = res.error.code;
          const msg = res.error.message || "";
          if (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token' ||
            msg.includes('registration-token-not-registered') ||
            msg.includes('invalid-registration-token')) {
            tokensToRemove.push(deviceTokens[index]);
          }
        }
      });
      if (tokensToRemove.length > 0) {
        console.log(`🧹 Removing invalid multicast FCM tokens from DB:`, tokensToRemove);
        const { User } = require("../models/user.model");
        await User.updateMany({ fcmToken: { $in: tokensToRemove } }, { $set: { fcmToken: "" } });
      }
    }

    return {
      success: true,
      successCount: response.successCount,
      failureCount: response.failureCount,
      responses: response.responses,
    };
  } catch (error: any) {
    return { success: false, message: error.message || "Push send failed" };
  }
};

// Send Silent Login Redirect Notification
export const sendLoginRedirectNotification = async (
  deviceTokens: string[],
  title: string = "Session Expired",
  body: string = "Please log in again."
) => {
  if (!deviceTokens || deviceTokens.length === 0) {
    return { success: false, message: "No device tokens provided" };
  }

  try {
    const message: admin.messaging.MulticastMessage = {
      tokens: deviceTokens,
      data: {
        action: "login_redirect", // This is the trigger
      },
      // We omit the `notification` block to keep it silent visually if desired
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    if (response.failureCount > 0) {
      const tokensToRemove: string[] = [];
      response.responses.forEach((res, index) => {
        if (!res.success && res.error) {
          const code = res.error.code;
          const msg = res.error.message || "";
          if (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token' ||
            msg.includes('registration-token-not-registered') ||
            msg.includes('invalid-registration-token')) {
            tokensToRemove.push(deviceTokens[index]);
          }
        }
      });
      if (tokensToRemove.length > 0) {
        console.log(`🧹 Removing invalid multicast FCM tokens from DB (Login Redirect):`, tokensToRemove);
        const { User } = require("../models/user.model");
        await User.updateMany({ fcmToken: { $in: tokensToRemove } }, { $set: { fcmToken: "" } });
      }
    }

    return {
      success: true,
      successCount: response.successCount,
      failureCount: response.failureCount,
    };
  } catch (error: any) {
    console.error("sendLoginRedirectNotification error:", error);
    return { success: false, message: error.message || "Push send failed" };
  }
};

// Send VOIP Call Notification (High Priority)
export const sendCallNotification = async (
  token: string,
  callerName: string,
  callerImage: string,
  callId: string,
  isVideo: boolean,
  extraData?: Record<string, string>
) => {
  try {
    if (!token) return { success: false, error: "missing-token" };

    const message = {
      token: token,
      data: {
        type: "call",
        callId: callId,
        callerName: callerName,
        callerImage: callerImage,
        isVideo: String(isVideo),
        uuid: callId,
        ...(extraData || {})
      },
      android: {
        priority: "high" as const,
        ttl: 50000, // Deliver immediately, discard after the 45-second answer window.
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            contentAvailable: true,
            sound: "calltune.wav", // iOS needs .wav or .caf
          },
        },
      },
    };

    const messageId = await admin.messaging().send(message as any);
    console.log(`Call notification sent successfully: ${messageId}`);
    return { success: true, messageId };
  } catch (error: any) {
    console.error("sendCallNotification error:", error);
    if (error.code === 'messaging/registration-token-not-registered' ||
      error.code === 'messaging/invalid-registration-token' ||
      error.message?.includes('registration-token-not-registered') ||
      error.message?.includes('invalid-registration-token')) {
      console.log(`🧹 FCM token is not registered or invalid. Removing from DB: ${token}`);
      const { User } = require("../models/user.model");
      await User.updateOne({ fcmToken: token }, { $set: { fcmToken: "" } });
    }
    return { success: false, error: error.code || error.message || "push-send-failed" };
  }
};

export const sendMissedCallNotification = async (
  token: string,
  callerName: string,
  callerImage: string,
  targetUserId: string = '',
  transactionId: string = ''
) => sendPushNotification([token], {
  title: 'Missed call',
  body: `You missed a call from ${callerName}`,
  data: {
    type: 'missed_call',
    transactionId,
    action: 'open_activity',
    callerName,
    callerImage,
    targetUserId,
  },
});
export const sendCallStateNotification = async (
  token: string,
  transactionId: string,
  state: 'ended' | 'cancelled' | 'rejected' | 'expired',
  eventAt: Date
) => {
  if (!token) return { success: false, error: 'missing-token' };
  try {
    const messageId = await admin.messaging().send({
      token,
      data: {
        type: 'call_state',
        transactionId,
        callId: transactionId,
        state,
        eventAt: eventAt.toISOString(),
      },
      android: { priority: 'high', ttl: 50_000 },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: { aps: { contentAvailable: true } },
      },
    });
    return { success: true, messageId };
  } catch (error: any) {
    console.error(`[CALL] Failed to push ${state} state for ${transactionId}:`, error?.code || error?.message);
    return { success: false, error: error?.code || error?.message || 'push-send-failed' };
  }
};