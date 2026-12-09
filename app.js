// ── Boot-time validation (must be first) ─────────────────────────────────────
require('dotenv').config();
const validateEnv = require('./config/validateEnv');
validateEnv();
// ──────────────────────────────────────────────────────────────────────────────

const http = require('http');
const express = require('express');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const pinoHttp = require('pino-http');
const mongoose = require('mongoose');

const { connectDB } = require('./config/dataBase');
const { closeRedisClients } = require('./config/redis');
const routes = require('./config/allRoutes');
const { initializeSocket, closeSocket } = require('./config/socket');
const { seedRootAdmin } = require('./config/seedAdmin');
const { requestContextMiddleware } = require('./middlewares/requestContext');
const errorHandler = require('./middlewares/errorHandler');
const AppError = require('./utils/AppError');
const { initializeWorker, sweepStaleOccasions, closeQueuesAndWorkers } = require('./jobs/bullQueue');
const logger = require('./utils/logger');

const app = express();

// Trust proxy (required when behind ngrok, nginx, Render, or any reverse proxy)
const trustProxyHops =
    process.env.TRUST_PROXY !== undefined && Number.isInteger(Number(process.env.TRUST_PROXY)) && Number(process.env.TRUST_PROXY) >= 0
        ? Number(process.env.TRUST_PROXY)
        : 1;
app.set('trust proxy', trustProxyHops);

// Initialize Request Context (AsyncLocalStorage)
app.use(requestContextMiddleware);

const PROBE_PATHS = new Set(['/', '/api/v1/health', '/api/v1/health/liveness']);

// Initialize HTTP request logging
app.use(pinoHttp({
    logger,
    autoLogging: {
        ignore: (req) => PROBE_PATHS.has(req.url),
    },
    customLogLevel: function (req, res, err) {
        if (res.statusCode >= 500 || err) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
    },
    customSuccessMessage: function (req, res) {
        return `${req.method} ${req.url} completed with status ${res.statusCode}`;
    },
}));

// Disable ETags to prevent React Native 304 empty body bug
app.set('etag', false);

// Security Headers
app.use(helmet());

// Compress response bodies
app.use(compression());

// CORS configuration
const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : ['http://localhost:3000', 'http://localhost:3001'];

app.use(cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Tenant-Id',
        'ngrok-skip-browser-warning',
        'Cache-Control',
        'Pragma',
    ],
    credentials: true,
}));

// Body parsers with explicit payload caps
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'assets')));

// Rate limiting configuration
const limiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => PROBE_PATHS.has(req.path),
    message: { success: false, error: 'Too many requests from this IP, please try again after 5 minutes' },
});

const loginLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 15,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many failed login attempts from this IP, please try again after 5 minutes' },
});

app.use('/api/v1/users/authentication/login', loginLimiter);
app.use(limiter);

// Application routes
app.use(routes);

// Structured JSON 404 for unknown routes
app.use((req, res, next) => {
    next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404));
});

// Global Error Handler
app.use(errorHandler);

const port = process.env.PORT || 8080;
const server = http.createServer(app);
initializeSocket(server);

let isShuttingDown = false;

async function gracefulShutdown(signal, exitCode = 0) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info({ signal }, 'Graceful shutdown initiated');
    const forceTimer = setTimeout(() => {
        logger.error('Graceful shutdown timed out; forcing exit');
        process.exit(1);
    }, 10000);
    forceTimer.unref();

    try {
        await new Promise((resolve) => {
            if (!server.listening) return resolve();
            server.close(() => resolve());
            if (typeof server.closeIdleConnections === 'function') {
                server.closeIdleConnections();
            }
        });
        await closeQueuesAndWorkers();
        await closeSocket();
        if (mongoose.connection.readyState !== 0) {
            await mongoose.connection.close();
        }
        await closeRedisClients();
        logger.info('Graceful shutdown complete');
        process.exit(exitCode);
    } catch (err) {
        logger.error({ err }, 'Error during graceful shutdown');
        process.exit(1);
    }
}

async function bootstrap() {
    try {
        await connectDB();

        await new Promise((resolve) => {
            server.listen(port, resolve);
        });
        logger.info(`Server is running on : ${port}`);

        await seedRootAdmin();

        try {
            const { reconcileAllAnnouncementGroups } = require('./services/announcementSyncService');
            const syncReport = await reconcileAllAnnouncementGroups();
            logger.info({ globalGroup: syncReport.globalGroup, tenantGroupsCount: syncReport.tenantGroups.length }, 'Announcement groups reconciled');
        } catch (syncErr) {
            logger.warn({ err: syncErr.message }, 'Announcement group reconciliation warning during bootstrap');
        }

        initializeWorker();
        logger.info('BullMQ Worker initialized successfully');

        await sweepStaleOccasions();
    } catch (err) {
        logger.fatal({ err }, 'Server failed to bootstrap');
        await gracefulShutdown('BOOTSTRAP_ERROR', 1);
    }
}

if (require.main === module) {
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM', 0));
    process.on('SIGINT', () => gracefulShutdown('SIGINT', 0));
    process.on('unhandledRejection', (reason) => {
        logger.error({ err: reason }, 'Unhandled Promise Rejection');
    });
    process.on('uncaughtException', (err) => {
        logger.fatal({ err }, 'Uncaught Exception — shutting down');
        gracefulShutdown('uncaughtException', 1);
    });

    bootstrap();
}

module.exports = { app, server, bootstrap, gracefulShutdown };
