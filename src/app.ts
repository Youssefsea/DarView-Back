import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from './config';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { requestLogger } from './middleware/requestLogger';
import { UPLOAD_DIR } from './middleware/upload';
import { authRouter } from './modules/auth/auth.routes';
import { usersRouter } from './modules/users/users.routes';
import { propertiesRouter } from './modules/properties/properties.routes';
import { ownerStatsRouter } from './modules/properties/ownerStats.routes';
import { toursRouter } from './modules/tours/tours.routes';
import { favoritesRouter } from './modules/favorites/favorites.routes';
import { compareRouter } from './modules/compare/compare.routes';
import { reviewsRouter } from './modules/reviews/reviews.routes';
import { notificationsRouter } from './modules/notifications/notifications.routes';
import { uploadsRouter } from './modules/uploads/uploads.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { aiRouter } from './modules/ai/ai.routes';
import { healthRouter } from './modules/health/health.routes';
import { docsRouter } from './docs/docs.routes';

export function createApp() {
  const app = express();

  // Required behind Vercel/reverse proxies so secure cookies are handled correctly.
  app.set('trust proxy', 1);

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression());

  app.use(
    cors({
      origin(origin, cb) {
        // Never use '*' with credentials. FRONTEND_URL must be the exact origin.
        // Allow requests without Origin (curl/mobile/server-to-server) as before.
        if (!origin || config.corsOrigins.includes(origin)) return cb(null, true);
        cb(null, false);
      },
      credentials: true,
      optionsSuccessStatus: 204,
    }),
  );

  app.use(express.json({ limit: '1mb' }));
  // cookieParser must run before the auth routes.
  app.use(cookieParser());
  app.use(requestLogger);

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    limit: config.rateLimit.apiMaxPerMin,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => config.env === 'test',
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down' } },
  });

  const authLimiter = rateLimit({
    windowMs: 60_000,
    limit: config.rateLimit.authMaxPerMin,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => config.env === 'test',
    message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts, try again later' } },
  });

  app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d' }));

  app.use('/api/v1', apiLimiter);
  app.use('/api/v1/health', healthRouter);
  app.use('/api/v1/docs', docsRouter);
  app.use('/api/v1/auth', authLimiter, authRouter);
  app.use('/api/v1/users', usersRouter);
  app.use('/api/v1/properties', propertiesRouter);
  app.use('/api/v1/owner', ownerStatsRouter);
  app.use('/api/v1', toursRouter);
  app.use('/api/v1/favorites', favoritesRouter);
  app.use('/api/v1', compareRouter);
  app.use('/api/v1', reviewsRouter);
  app.use('/api/v1/notifications', notificationsRouter);
  app.use('/api/v1/uploads', uploadsRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use('/api/v1/ai', aiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
