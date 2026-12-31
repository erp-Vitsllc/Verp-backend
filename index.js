import express from "express";
import cors from "cors";
import compression from "compression";
import mongoose from "mongoose";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
// import { connectDB } from "./config/db.js"; // <-- Import DB connection
import loginRoute from "./routes/loginRoutes.js"; // <-- Add routes
import employeeRoute from "./routes/employeeRoutes.js"; // <-- Add employee routes
import documentAIRoute from "./routes/documentAIRoutes.js";
import userRoute from "./routes/userRoutes.js";
import rewardRoute from "./routes/rewardRoutes.js";
import fineRoute from "./routes/fineRoutes.js";
import paymentRoute from "./routes/paymentRoutes.js";
import utilityBillRoute from "./routes/utilityBillRoutes.js";
import expenseRoute from "./routes/expenseRoutes.js";
import departmentRoute from "./routes/departmentRoutes.js";
import outsideUaeDocumentTypeRoute from "./routes/outsideUaeDocumentTypeRoutes.js";
import designationRoute from "./routes/designationRoutes.js";
import companyRoute from "./routes/companyRoutes.js";
import assetTypeRoute from "./routes/assetTypeRoutes.js";
import assetItemRoute from "./routes/assetItemRoutes.js"; // <-- Add asset item routes
import assetAccessoryCatalogRoute from "./routes/assetAccessoryCatalogRoutes.js";
import flowchartRoute from "./routes/flowchartRoutes.js";
import adminDeletionArchiveRoute from "./routes/adminDeletionArchiveRoutes.js"; // <-- Add flowchart routes
import activityLogRoute from "./routes/activityLogRoutes.js";
import storageRoute from "./routes/storageRoutes.js";
import zohoRoute from "./routes/zohoRoutes.js";
import locatorRoute from "./routes/locatorRoutes.js";
import vehicleFuelRoute from "./routes/vehicleFuelRoutes.js";
import attendanceRoute from "./routes/attendanceRoutes.js";
import leaveRoute from "./routes/leaveRoutes.js";
import holidayRoute from "./routes/holidayRoutes.js";
import workingTimeRoute from "./routes/workingTimeRoutes.js";
import workLocationRoute from "./routes/workLocationRoutes.js";
import whatsappRoute from "./routes/whatsappRoutes.js";
import notificationEmailPermissionRoute from "./routes/notificationEmailPermissionRoutes.js";
import currencyRoute from "./routes/currencyRoutes.js";
import inventoryItemMasterRoute from "./routes/inventoryItemMasterRoutes.js";
import crmCustomerRoute from "./routes/crmCustomerRoutes.js";
import workOrderRoute from "./routes/workOrderRoutes.js";
import { startLocatorWebSocket } from "./services/locatorWebSocketService.js";
import { syncLocatorToErpDatabase } from "./services/locatorSnapshotService.js";
import { commonLimiter } from "./middleware/rateLimitMiddleware.js";
import { activityAuditMiddleware } from "./middleware/activityAuditMiddleware.js";
import { resolveFrontendBaseUrl, runWithRequestFrontendBaseUrl } from "./utils/resolveFrontendBaseUrl.js";
import dotenv from "dotenv";
import { connectDB } from "./config/db.js";
import http from "http";
import dns from "dns";
import { processParkingAssets } from "./utils/processParkingAssets.js";
import { processTemporaryAssignments } from "./utils/processTemporaryAssignments.js";
import { processAccidentAssets } from "./utils/processAccidentAssets.js";
import { processDocumentExpiryReminders } from "./utils/processDocumentExpiryReminders.js";
import { processUtilityBillPaymentDayReminders } from "./utils/processUtilityBillPaymentDayReminders.js";
import { processSalaryProcessReminders } from "./utils/processSalaryProcessReminders.js";
import { processVehicleAccessFuelReminders } from "./utils/processVehicleAccessFuelReminders.js";
import { processUtilityContractExpiryReminders } from "./utils/processUtilityContractExpiryReminders.js";
import { processVehicleServiceHoldReminders } from "./utils/processVehicleServiceHoldReminders.js";
import { processVehicleServiceScheduledPhase } from "./utils/processVehicleServiceScheduledPhase.js";
import { processOilServiceOverdue, processOilServiceStartDateActivation, processOilServiceDueAutoCreate, processOilServiceCompleteDueReminder } from "./utils/oilServiceWorkflow.js";
import { processShopServiceStartDateActivation } from "./utils/vehicleShopServiceScheduled.js";
import { processAssetServiceOverdue } from "./utils/processAssetServiceOverdue.js";
import { processFleetHandoverEscalation } from "./utils/processFleetHandoverEscalation.js";
import { processToolsAssignmentAckEscalation } from "./utils/toolsAssignmentAckEscalation.js";
import { processBirthdayWishes } from "./utils/processBirthdayWishes.js";
import { scheduleDailyAtMidnight, getScheduledEmailTimeZone } from "./utils/scheduleDailyAtMidnight.js";
import { scheduleDailyAtHour } from "./utils/scheduleDailyAtHour.js";
import { runScheduledDailyTaskSummary } from "./utils/processDailyTaskSummary.js";
import { setupEmailSubjectTag } from "./utils/setupEmailSubjectTag.js";
import { purgeExpiredAdminDeletionArchives } from "./services/adminDeletionArchiveService.js";
import { rerouteAllPendingAssetCreationApprovals } from "./utils/assetApprovalHelpers.js";
import { processAttendanceDailyRoutine } from "./utils/processAttendanceDailyRoutine.js";
import { processToolsMonthlyAssetReports } from "./utils/processToolsMonthlyAssetReports.js";
import { subscribeWhatsAppWaba } from "./services/whatsappService.js";

// Always load VERP_backend/.env (not process.cwd()), so Zoho/Locator keys work
// whether the server is started from repo root or from VERP_backend.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env") });
setupEmailSubjectTag();

// Atlas SRV resolution on Windows can fail with system DNS; Google DNS is more reliable.
dns.setServers(["8.8.8.8", "8.8.4.4"]);

const crashLogPath = path.join(__dirname, "data", "server-crash.log");
function appendCrashLog(kind, err) {
    const text = `[${new Date().toISOString()}] ${kind}: ${err?.stack || err?.message || err}\n`;
    console.error(text.trim());
    try {
        fs.mkdirSync(path.dirname(crashLogPath), { recursive: true });
        fs.appendFileSync(crashLogPath, text);
    } catch {
        // Logging must never throw.
    }
}

// Node 18+ treats unhandled rejections as crashes. Background jobs / Atlas blips
// were taking down port 5000 (ERR_CONNECTION_RESET → ERR_CONNECTION_REFUSED).
process.on("unhandledRejection", (reason) => {
    appendCrashLog("unhandledRejection", reason);
});
process.on("uncaughtException", (err) => {
    appendCrashLog("uncaughtException", err);
});

const app = express();
app.disable("x-powered-by");

/**
 * When the API sits behind nginx / a load balancer / Cloudflare, the TCP peer is the proxy.
 * Without `trust proxy`, `req.ip` is often the same for every user → one shared rate-limit bucket
 * (see `commonLimiter`) and legitimate traffic gets 429 quickly.
 * Set TRUST_PROXY=1 on the server (and TRUST_PROXY_HOPS if you have multiple proxy layers).
 */
if (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true') {
    const hops = Number(process.env.TRUST_PROXY_HOPS);
    app.set('trust proxy', Number.isFinite(hops) && hops > 0 ? hops : 1);
}

// Background jobs start after Mongo is connected (see startScheduledJobs).

// CORS Configuration - MUST BE FIRST
const staticAllowedOrigins = [
    "http://localhost:3000",
    "http://localhost:5173",
    process.env.FRONTEND_URL,
].filter(Boolean);

const isLocalDevOrigin = (origin) => {
    if (!origin || typeof origin !== "string") return false;
    try {
        const { hostname, protocol } = new URL(origin);
        if (protocol !== "http:" && protocol !== "https:") return false;
        if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
        // LAN / private network (frontend on 0.0.0.0 — open via machine IP, e.g. 192.168.x.x:3000)
        if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
        if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
        if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
        return false;
    } catch {
        return false;
    }
};

app.use(
    cors({
        origin: (origin, callback) => {
            if (!origin) {
                return callback(null, true);
            }
            if (staticAllowedOrigins.includes(origin) || isLocalDevOrigin(origin)) {
                return callback(null, true);
            }
            console.warn("CORS blocked origin:", origin);
            return callback(null, false);
        },
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "x-no-compression", "x-verp-device-id", "x-verp-public-ip"],
    })
);

app.use(
    compression({
        filter: (req, res) => {
            if (req.headers["x-no-compression"]) return false;
            const pathOnly = String(req.originalUrl || req.url || "").split("?")[0];
            if (pathOnly === "/api/storage/file") return false;
            return compression.filter(req, res);
        },
    }),
);

// Global Rate Limiting
app.use(commonLimiter);
app.use(express.json({
    limit: "50mb",
    verify(req, _res, buf) {
        const pathOnly = String(req.originalUrl || req.url || "").split("?")[0];
        if (pathOnly === "/api/whatsapp/webhook") req.rawBody = buf;
    },
}));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

app.use((req, _res, next) => {
    const base = resolveFrontendBaseUrl(req);
    req.frontendBaseUrl = base;
    runWithRequestFrontendBaseUrl(base, next);
});

// Reject API traffic until MongoDB is connected (avoids hung requests during startup/reconnect).
app.use((req, res, next) => {
    if (mongoose.connection.readyState === 1) {
        return next();
    }
    return res.status(503).json({
        message: "Database not ready. Wait a moment and retry.",
    });
});

// Request timeout middleware - catch hanging requests
// Zoho purchase syncs (expenses/bills/payments/vendors) can exceed 60s on first load.
app.use((req, res, next) => {
    const path = String(req.originalUrl || req.url || '');
    const isZohoSyncRoute = /^\/api\/zoho\/(expenses|bills|vendorpayments|vendors|customers|sync)/i.test(
        path.split('?')[0],
    );
    const isWhatsAppBroadcastRoute = /^\/api\/whatsapp\/test-employees/i.test(path.split('?')[0]);
    const isStorageFileRoute = /^\/api\/storage\/file$/i.test(path.split('?')[0]);
    const timeoutMs = isZohoSyncRoute || isWhatsAppBroadcastRoute ? 300000 : isStorageFileRoute ? 180000 : 60000;

    req.setTimeout(timeoutMs, () => {
        if (!res.headersSent) {
            res.status(504).json({ message: 'Request timeout' });
        }
    });
    next();
});

// Test API Endpoint
app.get("/", (req, res) => {
    res.send("Backend running successfully!");
});

app.get("/api/health", (req, res) => {
    const dbReady = mongoose.connection.readyState === 1;
    res.status(dbReady ? 200 : 503).json({
        ok: dbReady,
        database: dbReady ? "connected" : "disconnected",
    });
});

// Log successful mutating API calls (create / update / delete / approve) across the ERP.
app.use(activityAuditMiddleware);

// Routes
app.use("/api/Login", loginRoute);
app.use("/api/Employee", employeeRoute);
app.use("/api/document-ai", documentAIRoute);
app.use("/api/User", userRoute);
app.use("/api/Reward", rewardRoute);
app.use("/api/Fine", fineRoute);
app.use("/api/Payment", paymentRoute);
app.use("/api/UtilityBill", utilityBillRoute);
app.use("/api/Expense", expenseRoute);
app.use("/api/Department", departmentRoute);
app.use("/api/OutsideUaeDocumentType", outsideUaeDocumentTypeRoute);
app.use("/api/Designation", designationRoute);
app.use("/api/Company", companyRoute);
app.use("/api/company", companyRoute);
app.use("/api/AssetType", assetTypeRoute);
app.use("/api/AssetItem", assetItemRoute);
app.use("/api/AssetAccessoryCatalog", assetAccessoryCatalogRoute);
app.use("/api/Flowchart", flowchartRoute);
app.use("/api/AdminDeletionArchive", adminDeletionArchiveRoute);
app.use("/api/ActivityLog", activityLogRoute);
app.use("/api/storage", storageRoute);
app.use("/api/zoho", zohoRoute);
app.use("/api/locator", locatorRoute);
app.use("/api/VehicleFuel", vehicleFuelRoute);
app.use("/api/Attendance", attendanceRoute);
app.use("/api/Leave", leaveRoute);
app.use("/api/Holiday", holidayRoute);
app.use("/api/WorkingTime", workingTimeRoute);
app.use("/api/WorkLocation", workLocationRoute);
app.use("/api/whatsapp", whatsappRoute);
app.use("/api/NotificationEmailPermission", notificationEmailPermissionRoute);
app.use("/api/Currency", currencyRoute);
app.use("/api/Inventory", inventoryItemMasterRoute);
app.use("/api/CRM", crmCustomerRoute);
app.use("/api/WorkOrder", workOrderRoute);

app.use((err, req, res, next) => {
    console.error("Express error:", err?.stack || err?.message || err);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ message: err.message || "Server error" });
});

const PORT = process.env.PORT || 5000;

function listenHttp(host, port) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        const onError = (err) => {
            server.off("listening", onListening);
            reject(err);
        };
        const onListening = () => {
            server.off("error", onError);
            resolve(server);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
    });
}

async function listenHttpRetry(host, port, { retries = 20, delayMs = 500 } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await listenHttp(host, port);
        } catch (err) {
            lastErr = err;
            if (err?.code !== "EADDRINUSE" || attempt === retries) throw err;
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
    throw lastErr;
}

function runJob(name, fn) {
    Promise.resolve()
        .then(() => fn())
        .catch((err) => {
            console.error(`[${name}] failed:`, err?.stack || err?.message || err);
        });
}

function startScheduledJobs() {
    const scheduledEmailTz = getScheduledEmailTimeZone();
    console.log(`[ScheduledEmail] daily jobs armed for ${scheduledEmailTz} midnight`);

    // Local testing should stay responsive. Catch-up scans wait until the first
    // pages have loaded, then the normal interval/midnight jobs continue.
    const localDev = process.env.NODE_ENV !== "production";
    const later = (ms, name, fn) =>
        setTimeout(() => runJob(name, fn), localDev ? ms + 10 * 60 * 1000 : ms);
    const every = (ms, name, fn) => setInterval(() => runJob(name, fn), ms);

    // Parking lifecycle checks (reminders + auto-unassign).
    later(30 * 1000, "ParkingAssets", processParkingAssets);
    every(6 * 60 * 60 * 1000, "ParkingAssets", processParkingAssets);

    later(45 * 1000, "TemporaryAssignments", processTemporaryAssignments);
    every(60 * 60 * 1000, "TemporaryAssignments", processTemporaryAssignments);

    later(75 * 1000, "FleetHandoverEscalation", processFleetHandoverEscalation);
    every(24 * 60 * 60 * 1000, "FleetHandoverEscalation", processFleetHandoverEscalation);

    later(80 * 1000, "ToolsAssignmentAckEscalation", processToolsAssignmentAckEscalation);
    every(15 * 60 * 1000, "ToolsAssignmentAckEscalation", processToolsAssignmentAckEscalation);

    later(60 * 1000, "AccidentAssets", processAccidentAssets);
    scheduleDailyAtMidnight(() => processAccidentAssets(), { name: "AccidentAssets" });

    // Date-based auto emails at 12:00 AM (Asia/Dubai by default).
    // Startup catch-up still runs shortly after boot so overnight downtime does not skip the day;
    // reminder logs keep sends idempotent (no duplicate emails).
    later(90 * 1000, "DocumentExpiryReminders", processDocumentExpiryReminders);
    scheduleDailyAtMidnight(() => processDocumentExpiryReminders(), { name: "DocumentExpiryReminders" });

    later(110 * 1000, "UtilityBillPaymentDayReminders", processUtilityBillPaymentDayReminders);
    scheduleDailyAtMidnight(() => processUtilityBillPaymentDayReminders(), {
        name: "UtilityBillPaymentDayReminders",
    });

    later(118 * 1000, "SalaryProcessReminders", processSalaryProcessReminders);
    scheduleDailyAtMidnight(() => processSalaryProcessReminders(), { name: "SalaryProcessReminders" });

    later(128 * 1000, "VehicleAccessFuelReminders", processVehicleAccessFuelReminders);
    scheduleDailyAtMidnight(() => processVehicleAccessFuelReminders(), {
        name: "VehicleAccessFuelReminders",
    });

    later(125 * 1000, "UtilityContractExpiryReminders", processUtilityContractExpiryReminders);
    scheduleDailyAtMidnight(() => processUtilityContractExpiryReminders(), {
        name: "UtilityContractExpiryReminders",
    });

    later(100 * 1000, "BirthdayWish", processBirthdayWishes);
    scheduleDailyAtMidnight(() => processBirthdayWishes(), { name: "BirthdayWish" });

    later(120 * 1000, "VehicleServiceHoldReminders", processVehicleServiceHoldReminders);
    every(24 * 60 * 60 * 1000, "VehicleServiceHoldReminders", processVehicleServiceHoldReminders);

    later(150 * 1000, "VehicleServiceScheduledPhase", processVehicleServiceScheduledPhase);
    every(2 * 60 * 60 * 1000, "VehicleServiceScheduledPhase", processVehicleServiceScheduledPhase);
    later(180 * 1000, "OilServiceOverdue", processOilServiceOverdue);
    every(2 * 60 * 60 * 1000, "OilServiceOverdue", processOilServiceOverdue);
    later(185 * 1000, "OilServiceCompleteDueReminder", processOilServiceCompleteDueReminder);
    every(2 * 60 * 60 * 1000, "OilServiceCompleteDueReminder", processOilServiceCompleteDueReminder);
    later(165 * 1000, "OilServiceStartDateActivation", processOilServiceStartDateActivation);
    every(2 * 60 * 60 * 1000, "OilServiceStartDateActivation", processOilServiceStartDateActivation);
    later(170 * 1000, "ShopServiceStartDateActivation", processShopServiceStartDateActivation);
    every(2 * 60 * 60 * 1000, "ShopServiceStartDateActivation", processShopServiceStartDateActivation);
    later(195 * 1000, "OilServiceDueAutoCreate", processOilServiceDueAutoCreate);
    every(2 * 60 * 60 * 1000, "OilServiceDueAutoCreate", processOilServiceDueAutoCreate);

    later(210 * 1000, "AssetServiceOverdue", processAssetServiceOverdue);
    every(2 * 60 * 60 * 1000, "AssetServiceOverdue", processAssetServiceOverdue);

    later(180 * 1000, "AdminDeletionArchive", purgeExpiredAdminDeletionArchives);
    scheduleDailyAtMidnight(() => purgeExpiredAdminDeletionArchives(), { name: "AdminDeletionArchive" });

    later(140 * 1000, "AttendanceDailyRoutine", processAttendanceDailyRoutine);
    scheduleDailyAtMidnight(() => processAttendanceDailyRoutine(), { name: "AttendanceDailyRoutine" });

    later(155 * 1000, "ToolsMonthlyAssetReports", processToolsMonthlyAssetReports);
    scheduleDailyAtMidnight(() => processToolsMonthlyAssetReports(), { name: "ToolsMonthlyAssetReports" });

    scheduleDailyAtHour(() => runScheduledDailyTaskSummary(), { name: "DailyTaskSummary", hour: 7, minute: 0 });
    later(240 * 1000, "DailyTaskSummaryCatchUp", async () => {
        const { getZonedParts } = await import("./utils/scheduleDailyAtMidnight.js");
        const { dailyTaskSummarySendEnabled } = await import("./utils/processDailyTaskSummary.js");
        if (!dailyTaskSummarySendEnabled()) return;
        const clock = getZonedParts(new Date(), scheduledEmailTz);
        if (clock.hour < 7) return;
        await runScheduledDailyTaskSummary();
    });

    later(20 * 1000, "AssetApprovalReroute", async () => {
        const counts = await rerouteAllPendingAssetCreationApprovals();
        console.log(
            `[AssetApproval] startup re-route: fleet=${counts.fleetUpdated} tools=${counts.toolsUpdated}`,
        );
    });
}

async function startServer() {
    if (!process.env.MONGO_URI) {
        console.error("❌ MONGO_URI is missing. Add it to VERP_backend/.env");
        process.exit(1);
    }

    console.log("Connecting to MongoDB…");
    await connectDB();

    const startBackgroundJobs = () => {
        startLocatorWebSocket();
        // Locator → ERP Mongo sync every 1 hour (snapshots + AssetItem GPS cache).
        // Vehicle list/details must NOT call live Locator — they read ERP DB only.
        // The vehicle list Refresh GPS button calls the same sync on demand.
        const LOCATOR_ERP_SYNC_MS = 60 * 60 * 1000;
        const locatorStartupDelayMs = process.env.NODE_ENV === "production" ? 45 * 1000 : 10 * 60 * 1000;
        setTimeout(() => {
            syncLocatorToErpDatabase().catch((e) =>
                console.error('[LocatorSync] startup sync failed:', e?.message || e),
            );
        }, locatorStartupDelayMs);
        setInterval(() => {
            syncLocatorToErpDatabase().catch((e) =>
                console.error('[LocatorSync] scheduled sync failed:', e?.message || e),
            );
        }, LOCATOR_ERP_SYNC_MS);

        // Zoho Books is not pulled on a timer. A full download runs only when someone clicks Refresh.
        subscribeWhatsAppWaba()
            .then((result) => {
                console.log('[WhatsApp] WABA subscribed_apps', {
                    subscribed: Boolean(result?.subscribed),
                    appCount: result?.appCount || 0,
                    overrideCallback: Boolean(result?.overrideCallback),
                    error: result?.error || null,
                });
            })
            .catch((error) => {
                console.warn('[WhatsApp] WABA subscribe failed:', error?.message || error);
            });
    };

    // IPv4 (LAN + 127.0.0.1). Windows IPV6_V6ONLY is on, so this does not cover ::1.
    // Do not use app.listen(cb): Express 5 also invokes that callback on bind errors.
    let ipv4Server;
    try {
        ipv4Server = await listenHttpRetry("0.0.0.0", PORT);
    } catch (err) {
        console.error(`❌ Failed to bind 0.0.0.0:${PORT}:`, err?.message || err);
        process.exit(1);
    }
    console.log(`Server running at http://127.0.0.1:${PORT}`);
    console.log(`Health check: http://127.0.0.1:${PORT}/api/health`);
    startBackgroundJobs();
    startScheduledJobs();

    // IPv6 (::1). Edge/Chrome often resolve "localhost" here first; without this bind, login is ERR_CONNECTION_REFUSED.
    let ipv6Server;
    try {
        ipv6Server = await listenHttp("::", PORT);
        console.log(`Server also listening on http://[::1]:${PORT} (localhost over IPv6)`);
    } catch (err) {
        console.warn(
            `IPv6 [::]:${PORT} bind skipped (${err.code || err.message}). If login fails in Edge, use http://127.0.0.1:3000`,
        );
    }

    ipv4Server.on("error", (err) => appendCrashLog("ipv4Server", err));
    ipv6Server?.on("error", (err) => appendCrashLog("ipv6Server", err));

    const closeServers = () => {
        ipv4Server?.close();
        ipv6Server?.close();
    };
    process.once("SIGTERM", closeServers);
    process.once("SIGINT", closeServers);
}

startServer().catch((err) => {
    console.error("❌ Failed to start server:", err?.message || err);
    process.exit(1);
});
