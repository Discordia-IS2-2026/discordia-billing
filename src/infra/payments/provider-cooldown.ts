import type { PrismaClient } from '../../generated/prisma/client.js';

export interface ProviderThrottle {
  remaining(): Promise<number>;
  defer(delayMs: number): Promise<void>;
}

// Same Premium seller/application lane across replicas; no tokens in keys or logs.
export class DatabaseProviderCooldown implements ProviderThrottle {
  constructor(
    private readonly db: PrismaClient,
    private readonly key: string,
  ) {}
  async remaining() {
    const row = await this.db.providerCooldown.findUnique({ where: { key: this.key } });
    return Math.max(0, (row?.until.getTime() ?? 0) - Date.now());
  }
  async defer(delayMs: number) {
    const until = new Date(Date.now() + delayMs);
    await this.db
      .$executeRaw`INSERT INTO "ProviderCooldown" ("key", "until") VALUES (${this.key}, ${until})
      ON CONFLICT ("key") DO UPDATE SET "until" = GREATEST("ProviderCooldown"."until", EXCLUDED."until")`;
  }
}

export function retryAfterMilliseconds(value: string | null, now = Date.now()): number {
  if (value !== null && /^\d+$/.test(value)) {
    const seconds = Number(value);
    if (Number.isSafeInteger(seconds) && seconds <= 2147483647)
      return Math.max(1000, seconds * 1000);
  }
  const at =
    value !== null &&
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)
      ? Date.parse(value)
      : NaN;
  return Number.isFinite(at) ? Math.max(1000, at - now) : 60000;
}
