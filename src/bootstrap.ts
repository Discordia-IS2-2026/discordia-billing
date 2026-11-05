import type { Logger } from 'pino';
import { createApp } from './app.js';
import type { AppConfig } from './config/index.js';
import type { DatabaseProbe } from './health/health.js';
import { createDatabase } from './infra/database/prisma.js';
import { createLogger } from './logging/logger.js';

interface DatabaseResource extends DatabaseProbe {
  close(): Promise<void>;
}

export interface BootstrapDependencies {
  database?: DatabaseResource;
  logger?: Logger;
}

// Composition root: owns concrete resources; app.ts knows only injected ports.
export const bootstrap = (config: AppConfig, dependencies: BootstrapDependencies = {}) => {
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const database = dependencies.database ?? createDatabase(config.database);
  const server = createApp({ database, logger, readinessTimeoutMs: config.database.timeoutMs });
  let stopping: Promise<void> | undefined;
  return {
    server,
    logger,
    start: (): Promise<void> =>
      new Promise((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once('error', onError);
        server.listen(config.port, config.host, () => {
          server.off('error', onError);
          logger.info({ port: config.port }, 'Billing HTTP server listening');
          resolve();
        });
      }),
    stop: (): Promise<void> => {
      stopping ??= (async () => {
        try {
          if (server.listening)
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(
                () => server.closeAllConnections(),
                config.shutdownTimeoutMs,
              );
              timer.unref();
              server.close((error) => {
                clearTimeout(timer);
                if (error) reject(error);
                else resolve();
              });
            });
        } finally {
          await database.close();
        }
      })();
      return stopping;
    },
  };
};
