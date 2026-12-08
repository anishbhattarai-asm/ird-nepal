// The example POS over HTTP: the shared service (pos-shared) behind /api, the shared page as
// static files, and /health for a load balancer.

import express from 'express';
import { createPosService, publicDir } from 'pos-shared/service';

export { billView } from 'pos-shared/service';

/**
 * @param {Parameters<typeof createPosService>[0]} options  see pos-shared/service
 */
export function createApp(options) {
  const service = createPosService(options);
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(publicDir));

  app.use('/api', async (req, res) => {
    const result = await service.handle(req.method, req.originalUrl.split('?')[0], req.body);
    res.status(result.status).json(result.body);
  });

  app.get('/health', async (_req, res) => {
    const health = await service.health();
    res.status(health === 'down' ? 503 : 200).json({ health });
  });

  app.use((error, _req, res, _next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Body is not valid JSON', code: 'BAD_JSON' });
    console.error(error);
    res.status(500).json({ error: 'Something went wrong', code: 'INTERNAL' });
  });

  return app;
}
