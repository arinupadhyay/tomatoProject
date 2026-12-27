import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import docsRoutes from './routes/docs.routes.js';
import apiRoutes from './routes/index.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { apiRateLimiter } from './middleware/rateLimiter.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', env.trustProxy);
app.use(helmet());

// Allow requests from the configured frontend origin.
app.use(
  cors({
    origin: env.clientUrl,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  }),
);

// Parse incoming JSON request bodies with a safe size limit and preserve raw bytes for webhook verification.
app.use(
  express.json({
    limit: '100kb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// Apply general API rate limiting and mount all API routes under /api.
app.use('/api', apiRateLimiter, apiRoutes);

// The API reference: a page, and the OpenAPI document at /docs/openapi.json.
app.use('/docs', docsRoutes);

// Handle unknown routes and forward errors to centralised handler.
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
