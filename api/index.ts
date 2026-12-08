import { createApp } from '../src/app';

// Vercel serverless entry point (the Vercel project's Root Directory is
// `backend`, so this file is deployed as the /api/index function and the
// vercel.json rewrite sends every path to it).
// The Express app is exported directly — Vercel invokes it per request.
// It never calls listen() and never starts the retention interval; local
// development still uses src/index.ts.
const app = createApp();

export default app;
