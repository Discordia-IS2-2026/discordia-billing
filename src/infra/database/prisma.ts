import { PrismaPg } from '@prisma/adapter-pg';
import type { AppConfig } from '../../config/index.js';
import { PrismaClient } from '../../generated/prisma/client.js';

export const createDatabase = (config: AppConfig['database']) => {
  const adapter = new PrismaPg({
    connectionString: config.url,
    connectionTimeoutMillis: config.timeoutMs,
    query_timeout: config.timeoutMs,
    statement_timeout: config.timeoutMs,
  });
  const client = new PrismaClient({ adapter });
  return {
    client,
    check: async (): Promise<void> => {
      await client.$queryRaw`SELECT 1`;
    },
    close: (): Promise<void> => client.$disconnect(),
  };
};
