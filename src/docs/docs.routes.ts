import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import path from 'path';
import fs from 'fs';

export const docsRouter = Router();

// The spec lives at the project root (backend/openapi.yaml). On Vercel it is
// bundled into the function via vercel.json `includeFiles`, where the
// function's working directory is the bundle root; locally (and in dist)
// it sits two levels above this file. Try both.
const specCandidates = [
  path.resolve(process.cwd(), 'openapi.yaml'),
  path.resolve(__dirname, '../../openapi.yaml'),
];
const specPath = specCandidates.find((p) => fs.existsSync(p)) ?? specCandidates[0];
let spec: Record<string, unknown> | null = null;
try {
  spec = YAML.load(specPath) as Record<string, unknown>;
} catch {
  spec = null;
}

docsRouter.get('/openapi.json', (_req, res) => {
  if (!spec) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'OpenAPI spec not bundled' } });
  res.json(spec);
});

docsRouter.get('/openapi.yaml', (_req, res) => {
  if (!spec || !fs.existsSync(specPath)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'OpenAPI spec not bundled' } });
  res.type('text/yaml').send(fs.readFileSync(specPath, 'utf8'));
});

docsRouter.use('/', swaggerUi.serve, swaggerUi.setup(spec ?? undefined, { customSiteTitle: 'DarView API' }));
