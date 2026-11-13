import type { BillingInterval } from '../../generated/prisma/client.js';

// Coverage belongs to the invoice's scheduled cycle, not webhook arrival order.
// Month ends clamp (Jan 31 -> Feb 28/29), instead of overflowing into March.
export const periodEnd = (start: Date, frequency: number, interval: BillingInterval): Date => {
  if (
    !Number.isSafeInteger(frequency) ||
    frequency < 1 ||
    frequency > 1200 ||
    !Number.isFinite(start.getTime())
  )
    throw new Error('INVALID_PREMIUM_PERIOD');
  const end = new Date(start);
  if (interval === 'DAYS') end.setUTCDate(end.getUTCDate() + frequency);
  else {
    const day = end.getUTCDate();
    end.setUTCDate(1);
    end.setUTCMonth(end.getUTCMonth() + frequency);
    const last = new Date(end);
    last.setUTCMonth(last.getUTCMonth() + 1);
    last.setUTCDate(0);
    end.setUTCDate(Math.min(day, last.getUTCDate()));
  }
  if (!Number.isFinite(end.getTime()) || end <= start) throw new Error('INVALID_PREMIUM_PERIOD');
  return end;
};

export const currentCoverage = (periods: { startsAt: Date; endsAt: Date }[], now: Date) => {
  let until: Date | null = null;
  for (const period of [...periods].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())) {
    if (period.endsAt <= now) continue;
    if (period.startsAt <= (until ?? now)) {
      if (!until || period.endsAt > until) until = period.endsAt;
    } else break;
  }
  return { active: until !== null, validUntil: until?.toISOString() ?? null };
};
