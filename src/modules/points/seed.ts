import type { PrismaClient } from '../../generated/prisma/client.js';

// Provisional fixture, NOT approved commercial terms. Never enabled by the seed.
// Like Premium's seed, existing edits (including enabled) are preserved.
export const seedPointPackages = (db: PrismaClient) =>
  db.pointPackage.upsert({
    where: { code: 'points-example-100' },
    update: {},
    create: {
      code: 'points-example-100',
      name: 'Ejemplo deshabilitado: 100 puntos',
      points: 100n,
      amountMinor: 10000n,
      currency: 'ARS',
      enabled: false,
    },
  });
