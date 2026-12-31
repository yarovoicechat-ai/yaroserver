import { arRouter, arAdminRouter } from './ar/arRoutes';
import teamRoutes from './team/routes';
import { getPublicShare } from './controllers/shareController';
import economyRoutes from './economy/routes';
import liveBroadcastRoutes from "./routes/liveBroadcastRoutes";
import express, { Application } from "express";
import cors from "cors";
import http from "http";
import { Server } from "socket.io";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import mongoSanitize from "express-mongo-sanitize";

import errorHandler from "./middlewares/errorHnadler.middleware";
import { disconnectDB, sanitizeMongoError } from "./utils/db";
import { initializeDatabase } from "./utils/initializeDatabase";
import { config } from "./configs/envConfig";
import { checkPortAvailable } from "./utils/getAvailablePort";
import { AuthRoutes, avatarRoute, chatRoutes, coinsPriceRoutes, beansPlanRoutes, frameRoute, hostRoutes, UserRoutes, adminRoutes, paymentRoutes, kycRoutes, withdrawalRoutes, giftRoutes, helpRoutes, UploadRoutes, notificationRoutes, upiRoutes, publicRoutes, emsRoutes, recruitmentRoutes, sellerRoutes, voiceClubRoutes, storeRoutes, familyRoutes, coupleRoutes, systemConfigRoutes, emojiRoutes } from "./routes";
import coinSellerPortalRoutes from "./routes/coinSellerPortalRoutes";
import officialPowersRoutes from "./routes/officialPowersRoutes";

import { approveStockRequest, rejectStockRequest, getAllStockRequestsAdmin, updateSellerPricingConfig, verifySellerForAdmin, adminCreditSellerDiamonds } from "./controllers/sellerAdminController";
import chatSocket from "./sockets";
import path from "path";
// Initialize Firebase Admin before routes are loaded
import "./utils/pushNotification";
import { verifyToken } from "./middlewares/authorize.middleware";
import { getSystemMessages } from "./controllers/notificationController";
import verificationRoutes from "./routes/verificationRoutes";
import adminVerificationRoutes from "./routes/adminVerificationRoutes";
import { giftRouter, adminGiftRouter } from "./gift/gift.routes";
import roomEventRoutes from "./routes/roomEventRoutes";
import agencyCenterRoutes from "./routes/agencyCenterRoutes";
import { entryEffectRouter } from "./routes/entryEffect.routes";
import { vipRouter } from "./routes/vip.routes";
import { svipPlanRouter } from "./routes/svipPlan.routes";
import { kingPlanRouter } from "./routes/kingPlan.routes";
import { identityStudioRouter } from "./routes/identityStudio.routes";
import levelRouter from "./routes/level.routes";
import gameRoutes from "./modules/games/game.routes";
import internalWalletRoutes from "./modules/internalWallet/internalWallet.routes";
import { GiftService } from "./gift/gift.service";
import { VipService } from "./services/vip.service";
import { assertAgoraSecurityConfig } from "./services/agora/agoraSecurity";
import { searchYouTubeController, renderYouTubeEmbedPlayer } from "./controllers/roomWatchController";

const app: Application = express();

app.set("trust proxy", 1);
app.disable("x-powered-by");

// 4. CORS Configuration - Restrict origins
const allowedOrigins = [
  process.env.CORS_ORIGIN || 'https://yaroapp.in',
  'http://localhost:3100',
  'http://localhost:3101',
  'http://localhost:3102',
  'http://localhost:3105',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5050',

  'https://games.yaroapp.in',
  'https://yaroapp.in',
  'https://www.yaroapp.in',
  'https://api.yaroapp.in',

  'https://admin.yaroapp.in',
  'http://admin.yaroapp.in',

  'https://agency.yaroapp.in',
  'https://operator.yaroapp.in',
  'https://host.yaroapp.in',
  'https://adminjoin.yaroapp.in',
  'https://support.yaroapp.in',
  'https://superadmin.yaroapp.in',

  'https://management.yaroapp.in',
  'http://management.yaroapp.in',

  // Production Domains (meethi.live)
  'https://meethi.live',
  'https://www.meethi.live',
  'https://admin.meethi.live',
  'https://management.meethi.live',
  'https://api.meethi.live',
  'http://admin.meethi.live',
  'http://management.meethi.live',
].filter(Boolean);

const isOriginAllowed = (origin?: string): boolean => {
  if (!origin) return true; // Mobile apps (React Native), curl, server-to-server requests without Origin header
  if (allowedOrigins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    // Allow local development origins strictly in non-production
    if (process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname)) {
      return true;
    }
    // Allow production domains and subdomains
    if (
      url.hostname === 'yaroapp.in' ||
      url.hostname.endsWith('.yaroapp.in') ||
      url.hostname === 'meethi.live' ||
      url.hostname.endsWith('.meethi.live')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
};

app.use(cors({
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      callback(null, true);
    } else {
      callback(new Error(`Origin '${origin}' not allowed by CORS policy`));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-simulation-user-id'],
}));

app.use((req, res, next) => {
  console.log(`📡 Incoming Request: ${req.method} ${req.url}`);
  next();
});

// Security Middleware
// 1. Helmet - Secure HTTP headers
app.use(helmet({
  contentSecurityPolicy: false, // Disable CSP for API
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// 3. Rate Limiting - Prevent DDoS
// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 100, // Limit each IP to 100 requests per windowMs
//   message: 'Too many requests from this IP, please try again later.',
//   standardHeaders: true,
//   legacyHeaders: false,
// });
// app.use('/api/', limiter);

app.use("/uploads", express.static(path.join(__dirname, "../uploads"), {
  maxAge: '1d', etag: true, lastModified: true,
}));
app.use("/api/uploads", express.static(path.join(__dirname, "../uploads"), {
  maxAge: '1d', etag: true, lastModified: true,
}));
app.use("/games", express.static(path.join(__dirname, "../public/games"), {
  maxAge: '1h', etag: true, lastModified: true,
}));
app.use("/public/games", express.static(path.join(__dirname, "../public/games"), {
  maxAge: '1h', etag: true, lastModified: true,
}));
app.use('/api/vip-assets', express.static(path.join(__dirname, '../assets/vip'), {
  maxAge: '1d', etag: true, dotfiles: 'deny', index: false,
}));
const emojiStaticRewrite = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  if (req.url && req.url.startsWith('/emoji_') && req.url.endsWith('.gif')) {
    req.url = req.url.replace(/^\/emoji_/, '/anim_emoji_');
  }
  next();
};
app.use('/api/emoji-assets', emojiStaticRewrite, express.static(path.join(__dirname, '../assets/emojis'), {
  maxAge: '7d', etag: true, dotfiles: 'deny', index: false,
}));
app.use('/api/v1/emoji-assets', emojiStaticRewrite, express.static(path.join(__dirname, '../assets/emojis'), {
  maxAge: '7d', etag: true, dotfiles: 'deny', index: false,
}));
app.use("/policies", express.static(path.join(__dirname, "../policies")));
app.get('/api/share/:kind/:id', getPublicShare);

// Android App Links / Digital Asset Links
app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: "yaro.vc.app",
        sha256_cert_fingerprints: [
          "13:F2:6D:95:D3:11:B7:1C:2B:C3:0A:A6:B9:7B:0C:23:86:9B:48:B2:2B:F3:44:AB:2E:F9:04:BA:B5:D3:29:C4",
          "AE:60:BA:0C:7C:19:F6:91:22:66:2C:26:EF:0D:FF:CF:5D:E6:B3:DD:71:72:04:AD:04:AD:87:9D:07:8A:A3:1E"
        ]
      }
    }
  ]);
});

// Body parsing with size limits
app.use(express.json({ limit: '50mb' })); // Increased for document base64 payloads
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Routes
app.use("/api/user", UserRoutes);
app.use("/api/v1/user", UserRoutes);
app.use("/api/auth", AuthRoutes);
app.use("/api/v1/auth", AuthRoutes);
app.use("/api/host", hostRoutes);
app.use("/api/v1/host", hostRoutes);
app.use("/api/coinsPrice", coinsPriceRoutes);
app.use("/api/v1/coinsPrice", coinsPriceRoutes);
app.use("/api/recharge-plans", coinsPriceRoutes);
app.use("/api/v1/recharge-plans", coinsPriceRoutes);
app.use("/api/beans-plans", beansPlanRoutes);
app.use("/api/v1/beans-plans", beansPlanRoutes);

app.use("/api/live", liveBroadcastRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/frames", frameRoute);
app.use("/api/avatar", avatarRoute);
app.use("/api/admin", adminRoutes);
app.use("/api/v1/admin", adminRoutes);
app.use("/api/official-powers", officialPowersRoutes);
app.use("/api/v1/official-powers", officialPowersRoutes);
app.use("/api/ems", emsRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/kyc", kycRoutes);
app.use("/api/withdrawal", withdrawalRoutes);
app.use("/api/gifts", giftRouter);
app.use("/api/entry-effects", entryEffectRouter);
app.use("/api/gift", giftRouter);
app.use("/api/admin/gifts", adminGiftRouter);
app.use("/api/help", helpRoutes);
app.use("/api/upload", UploadRoutes);
app.use("/api/uploads", UploadRoutes);
app.use("/api/v1/upload", UploadRoutes);
app.use("/api/v1/uploads", UploadRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/voiceclub", voiceClubRoutes);
app.use("/api/v1/voiceclub", voiceClubRoutes);
app.use("/api/voice-club", voiceClubRoutes);
app.use("/api/v1/voice-club", voiceClubRoutes);
app.use("/api/voice-room", voiceClubRoutes);
app.use("/api/v1/voice-room", voiceClubRoutes);
app.use("/api/rooms", voiceClubRoutes);
app.use("/api/v1/rooms", voiceClubRoutes);

// Direct YouTube Watch Together search & embed routes (without nested prefixes)
app.get("/api/youtube/embed-player", renderYouTubeEmbedPlayer);
app.get("/api/v1/youtube/embed-player", renderYouTubeEmbedPlayer);
app.get("/api/youtube/search", searchYouTubeController);
app.get("/api/v1/youtube/search", searchYouTubeController);
app.get("/api/voice-club/youtube/search", searchYouTubeController);
app.get("/api/v1/voice-club/youtube/search", searchYouTubeController);

app.use("/api/youtube", voiceClubRoutes);
app.use("/api/v1/youtube", voiceClubRoutes);
app.use("/api/seller", sellerRoutes);
app.use("/api/v1/seller", sellerRoutes);
app.use("/api/coin-seller", coinSellerPortalRoutes);
app.use("/api/v1/coin-seller", coinSellerPortalRoutes);
app.use("/api/room-events", roomEventRoutes);
app.use("/api/v1/room-events", roomEventRoutes);
app.use("/api/agency", agencyCenterRoutes);
app.use("/api/v1/agency", agencyCenterRoutes);
app.use("/api/verifications", verificationRoutes);
app.use("/api/v1/verifications", verificationRoutes);
app.use("/api/store", storeRoutes);
app.use("/api/v1/store", storeRoutes);
app.use("/api/user/buy-store-item", storeRoutes);
app.use("/api/family", familyRoutes);
app.use("/api/v1/family", familyRoutes);
app.use("/api/couple", coupleRoutes);
app.use("/api/v1/couple", coupleRoutes);
app.use("/api/team", teamRoutes);
app.use("/api/economy", economyRoutes);
app.use("/api/system-config", systemConfigRoutes);
app.use("/api/v1/system-config", systemConfigRoutes);
app.use("/api/public/app-config", systemConfigRoutes);
app.use("/api/emojis", emojiRoutes);
app.use("/api/games", gameRoutes);
app.use("/api/v1/games", gameRoutes);
app.use("/api/v1/internal/wallet", internalWalletRoutes);
app.use("/api/internal/wallet", internalWalletRoutes);
app.use("/api/v1/emojis", emojiRoutes);
app.use("/api/vip", vipRouter);
app.use("/api/v1/vip", vipRouter);
app.use("/api/svip", vipRouter);
app.use("/api/v1/svip", vipRouter);
app.use("/api/svip-plans", svipPlanRouter);
app.use("/api/v1/svip-plans", svipPlanRouter);
app.use("/api/king-plans", kingPlanRouter);
app.use("/api/v1/king-plans", kingPlanRouter);
app.use("/api/king-of-kings", kingPlanRouter);
app.use("/api/v1/king-of-kings", kingPlanRouter);
app.use("/api/identity", identityStudioRouter);
app.use("/api/v1/identity", identityStudioRouter);
app.use("/api/level", levelRouter);
app.use("/api/v1/level", levelRouter);
app.use("/api/levels", levelRouter);
app.use("/api/v1/levels", levelRouter);
app.use("/api/v1/admin/verifications", adminVerificationRoutes);
app.get("/api/admin/sellers/stock-requests", verifyToken, getAllStockRequestsAdmin);
app.post("/api/admin/sellers/stock-requests/:id/approve", verifyToken, approveStockRequest);
app.post("/api/admin/sellers/stock-requests/:id/reject", verifyToken, rejectStockRequest);
app.put("/api/admin/sellers/config", verifyToken, updateSellerPricingConfig);
app.get("/api/admin/sellers/verify/:sellerId", verifyToken, verifySellerForAdmin);
app.post("/api/admin/sellers/add-diamonds", verifyToken, adminCreditSellerDiamonds);
app.post("/api/admin/sellers/recharge", verifyToken, adminCreditSellerDiamonds);
import avatarRequestRoutes from "./routes/avatarRequestRoutes";
import defaultBioRoutes from "./routes/defaultBioRoutes";
app.use("/api/avatar-request", avatarRequestRoutes);
app.use("/api/avatar-requests", avatarRequestRoutes);
app.use("/api/v1/avatar-requests", avatarRequestRoutes);
app.use("/api/default-bios", defaultBioRoutes);
app.use("/api/v1/default-bios", defaultBioRoutes);
app.use("/api/upi", upiRoutes);
app.use("/public", publicRoutes);
app.use("/api/public", publicRoutes);
app.use("/api/teamleader", publicRoutes);
import referralRoutes from "./routes/referral.routes";
app.use("/api", referralRoutes);
app.use("/", referralRoutes);
import moderationRiskRoutes from "./routes/moderationRiskRoutes";
app.use("/api", moderationRiskRoutes);
import appReleaseRoutes from "./routes/appReleaseRoutes";
app.use("/api/v1/app-releases", appReleaseRoutes);
app.use("/api/app-releases", appReleaseRoutes);
import appScreenRoutes from "./routes/appScreenRoutes";
app.use("/api/v1/app-screens", appScreenRoutes);
app.use("/api/app-screens", appScreenRoutes);
import agoraManagementRoutes from "./routes/agoraManagementRoutes";
app.use("/api/management/agora", agoraManagementRoutes);
app.use("/api/admin/agora", agoraManagementRoutes);
app.use("/api/agora", agoraManagementRoutes);
import rtcProviderRoutes from "./routes/rtcProviderRoutes";
app.use("/api/management/rtc", rtcProviderRoutes);
app.use("/api/admin/rtc", rtcProviderRoutes);
import rtcSessionRoutes from "./routes/rtcSessionRoutes";
app.use("/api/rtc", rtcSessionRoutes);
import { globalSearch } from "./controllers/searchController";
import { getSystemHealth } from "./controllers/monitoringController";
import { getActivityFeed } from "./controllers/activityFeedController";
import { generateCustomReport } from "./controllers/reportBuilderController";
import { getAllPlugins, togglePluginStatus } from "./controllers/pluginController";
import { getTasks, createTask, updateTaskStatus } from "./controllers/taskController";
import { generateAIPlatformInsights } from "./services/aiInsightsService";

// Enterprise V6.0 High Availability & Prometheus Health Checks
app.get('/healthz', (_req, res) => res.status(200).json({ status: 'OK', timestamp: new Date() }));
app.get('/livez', (_req, res) => res.status(200).json({ status: 'ALIVE', uptime: process.uptime() }));
app.get('/readyz', (_req, res) => res.status(200).json({ status: 'READY', db: 'CONNECTED' }));
app.get('/metrics', (_req, res) => res.type('text/plain').send(`# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds.\n# TYPE process_cpu_seconds_total counter\nprocess_cpu_seconds_total ${process.cpuUsage().user / 1000000}\n# HELP process_resident_memory_bytes Resident memory size in bytes.\n# TYPE process_resident_memory_bytes gauge\nprocess_resident_memory_bytes ${process.memoryUsage().rss}\n`));

app.use("/api/recruitment", recruitmentRoutes);
app.use("/api/v1/recruitment", recruitmentRoutes);
import chatViolationRoutes from "./routes/chatViolationRoutes";
app.use("/api/moderation", chatViolationRoutes);
app.use("/api/v1/moderation", chatViolationRoutes);
import assetQuotaRoutes from "./routes/assetQuotaRoutes";
app.use("/api/admin/asset-quota", assetQuotaRoutes);
app.use("/api/v1/admin/asset-quota", assetQuotaRoutes);
app.use("/api/asset-quota", assetQuotaRoutes);
app.get("/api/v1/search", globalSearch);
app.get("/api/v1/monitoring/health", getSystemHealth);
app.get("/api/v1/activity-feed", getActivityFeed);
app.get("/api/v1/reports", generateCustomReport);
app.get("/api/v1/plugins", getAllPlugins);
app.patch("/api/v1/plugins/:pluginId", togglePluginStatus);
app.get("/api/v1/tasks", getTasks);
app.post("/api/v1/tasks", createTask);
app.patch("/api/v1/tasks/:id/status", updateTaskStatus);
import { getBIDrilldownOverview } from "./controllers/biController";
import { analyzeProcessMiningBottlenecks } from "./services/processMiningService";

app.get("/api/v1/bi/overview", getBIDrilldownOverview);
app.get("/api/v1/process-mining/bottlenecks", async (_req, res) => {
    const data = await analyzeProcessMiningBottlenecks();
    res.status(200).json(data);
});
app.get("/api/v1/analytics/ai-insights", async (_req, res) => {
    const data = await generateAIPlatformInsights();
    res.status(200).json(data);
});
app.get("/api/system-messages", verifyToken, getSystemMessages);

// Enterprise Feature Flag Client Evaluation & Telemetry Ingestion
import { evaluateClientFlags } from "./controllers/featureFlagController";
app.post("/api/v1/config/flags/evaluate", evaluateClientFlags);
app.get("/api/v1/config/flags", evaluateClientFlags);

// Root Route
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    service: "Yaro API",
    message: "API is running successfully",
    version: "1.0.0",
    timestamp: new Date().toISOString()
  });
});

// Health Route
app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "healthy",
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// API Info
app.get("/api", (req, res) => {
  res.status(200).json({
    success: true,
    service: "Yaro API",
    version: "1.0.0"
  });
});

// Error handler
app.use('/api/ar', arRouter);
app.use('/api/admin/ar', arAdminRouter);

app.use(errorHandler);

// Create HTTP server
const httpServer = http.createServer(app);

// Attach socket.io with secure CORS
const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST']
  },
  pingTimeout: 30000,
  pingInterval: 25000,
});

// Init chat socket
chatSocket(io);

const startServer = async (): Promise<void> => {
  try {
    assertAgoraSecurityConfig();
    console.info('[SECURITY] Agora credential encryption configuration verified.');
  } catch (secError: any) {
    if (process.env.NODE_ENV === 'production') {
      console.error(`[FATAL SECURITY ERROR] ${secError?.message || secError}`);
      process.exit(1);
    } else {
      console.warn(`[DEV SECURITY NOTICE] ${secError?.message || secError}`);
    }
  }

  const port = Number(config.PORT || 3101);

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      console.error(`[Server] Failed to bind to port ${port}:`, error);
      reject(error);
    };
    httpServer.once("error", onError);
    httpServer.listen(port, "0.0.0.0", () => {
      httpServer.off("error", onError);
      console.log(`Server running at http://localhost:${port}`);
      if (typeof process.send === 'function') {
        process.send('ready');
      }
      resolve();
    });
  });

  try {
    await initializeDatabase();
    const isPrimaryWorker = !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';
    if (isPrimaryWorker) {
      GiftService.seedInitialCatalog().catch((e: any) => console.warn('[Gift] Seed warning:', e?.message));
      VipService.seedInitialCatalog().catch((e: any) => console.warn('[VIP] Seed warning:', e?.message));
      startChatWorker();
      startStaleHostCleanupJob();
      startGreedyKingFinancialJobs();
      const { startBanScheduler } = await import("./services/banScheduler");
      startBanScheduler();
      const { RtcCapacityMonitorService } = await import("./services/rtcCapacityMonitor.service");
      const rtcMonitorInterval = setInterval(() => {
        RtcCapacityMonitorService.evaluateAndPersist("production").catch(() => {});
      }, 60_000);
      rtcMonitorInterval.unref?.();
    } else {
      console.info(`[INFO] Worker ${process.env.NODE_APP_INSTANCE} running in HTTP/Socket-only mode (background jobs on worker 0).`);
    }
  } catch (error) {
    console.warn(`[WARN] Initial database connection failed: ${sanitizeMongoError(error)}. Retrying in background...`);
    const retryInterval = setInterval(async () => {
      try {
        await initializeDatabase();
        clearInterval(retryInterval);
        const isPrimaryWorker = !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';
        if (isPrimaryWorker) {
          startChatWorker();
          startStaleHostCleanupJob();
          startGreedyKingFinancialJobs();
        }
        console.info("[INFO] Database connected on retry!");
      } catch (_) {}
    }, 10000);
  }
};

let isShuttingDown = false;

const shutdown = async (signal: "SIGINT" | "SIGTERM"): Promise<void> => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.info(`${signal} received; shutting down`);

  try {
    await new Promise<void>((resolve, reject) => {
      if (!httpServer.listening) return resolve();
      httpServer.close((error) => error ? reject(error) : resolve());
    });
    await disconnectDB();
    process.exit(0);
  } catch (error) {
    console.error(`Graceful shutdown failed: ${sanitizeMongoError(error)}`);
    process.exit(1);
  }
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

import { startChatWorker, startStaleHostCleanupJob, startGreedyKingFinancialJobs } from "./services/cron.service";

startServer().catch(async (error) => {
  console.error(`Error starting the server: ${sanitizeMongoError(error)}`);
  await disconnectDB().catch(() => undefined);
  process.exit(1);
});
