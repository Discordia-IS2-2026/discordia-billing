import 'dotenv/config';
import { bootstrap } from './bootstrap.js';
import { loadConfig } from './config/index.js';

const main = async (): Promise<void> => {
  const runtime = bootstrap(loadConfig(process.env));
  const onSignal = () => {
    void runtime.stop().catch(() => {
      runtime.logger.error('Failed to shut down billing');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await runtime.start();
  } catch (error) {
    await runtime.stop();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    throw error;
  }
};

void main().catch(() => {
  // Config errors and driver errors can contain secrets; never dump raw startup errors.
  console.error(
    'Billing failed to start. Check environment configuration and resource availability.',
  );
  process.exitCode = 1;
});
