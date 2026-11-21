import type { PrismaClient } from '../../generated/prisma/client.js';

// Stable identities; commercial edits are never overwritten by restarts/seeding.
export const initialPointPackages = [
  {
    id: '9b3a7000-0000-4000-8000-000000000001',
    code: 'points-basic',
    name: 'Básico',
    points: 100n,
    amountMinor: 100000n,
  },
  {
    id: '9b3a7000-0000-4000-8000-000000000002',
    code: 'points-popular',
    name: 'Popular',
    points: 550n,
    amountMinor: 500000n,
  },
  {
    id: '9b3a7000-0000-4000-8000-000000000003',
    code: 'points-large',
    name: 'Grande',
    points: 1200n,
    amountMinor: 1000000n,
  },
  {
    id: '9b3a7000-0000-4000-8000-000000000004',
    code: 'points-max',
    name: 'Máximo',
    points: 2600n,
    amountMinor: 2000000n,
  },
].map((pack) => ({ ...pack, currency: 'ARS', enabled: true }));

export const seedPointPackages = async (db: PrismaClient) => {
  // PostgreSQL ON CONFLICT DO NOTHING handles simultaneous app instances without
  // an update (including updatedAt) or a read-then-insert uniqueness race.
  await db.pointPackage.createMany({ data: initialPointPackages, skipDuplicates: true });
  return db.pointPackage.findMany({
    where: { code: { in: initialPointPackages.map((pack) => pack.code) } },
    orderBy: { code: 'asc' },
  });
};
