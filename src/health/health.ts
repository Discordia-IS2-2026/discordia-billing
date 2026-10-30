export interface DatabaseProbe {
  check(): Promise<void>;
}

export type HealthResponse = {
  service: 'discordia-billing';
  status: 'ok' | 'unavailable';
  checks: { database: 'up' | 'down' };
};

export const checkHealth = async (database: DatabaseProbe): Promise<HealthResponse> => {
  try {
    await database.check();
    return { service: 'discordia-billing', status: 'ok', checks: { database: 'up' } };
  } catch {
    return { service: 'discordia-billing', status: 'unavailable', checks: { database: 'down' } };
  }
};
