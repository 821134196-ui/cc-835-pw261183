import { createServer } from './server.js';
import { createService } from './service.js';

export async function boot({
  dataDir,
  port = 0,
  host = '127.0.0.1',
  policy,
  attemptTtlMs,
  maxBlobBytes,
  logger = console,
} = {}) {
  const service = await createService({ dataDir, policy, maxBlobBytes });
  const server = createServer(service, { logger });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const baseUrl = `http://${host}:${address.port}`;
  return {
    service,
    server,
    port: address.port,
    baseUrl,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await service.close();
    },
  };
}
