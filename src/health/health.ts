export interface DatabaseProbe {
  check(): Promise<void>;
}

export type HealthResponse = {
  service: 'discordia-billing';
  status: 'ok' | 'unavailable';
  checks: { database: 'up' | 'down' };
};

export const checkHealth = async (
  database: DatabaseProbe,
  timeoutMs = 3000,
): Promise<HealthResponse> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      database.check(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Readiness timed out')), timeoutMs);
      }),
    ]);
    return { service: 'discordia-billing', status: 'ok', checks: { database: 'up' } };
  } catch {
    return { service: 'discordia-billing', status: 'unavailable', checks: { database: 'down' } };
  } finally {
    clearTimeout(timer);
  }
};
