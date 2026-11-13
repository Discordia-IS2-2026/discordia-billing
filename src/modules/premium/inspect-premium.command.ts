import type { PremiumInspector } from './premium-inspector.js';
import { PremiumProcessingError, processingFailure } from './premium.errors.js';
import { isUuid } from '../subscriptions/subscriptions.dto.js';

interface InspectionResources {
  inspector: Pick<PremiumInspector, 'inspect'>;
  close(): Promise<void>;
}

const messages: Record<string, string> = {
  INSPECTION_INVALID_ARGUMENTS: 'Use premium:inspect -- <UUID local de la suscripción>.',
  INSPECTION_SUBSCRIPTION_NOT_FOUND: 'No existe una suscripción local con ese UUID.',
  INSPECTION_PROVIDER_LINK_MISSING:
    'La suscripción local no tiene un contrato de Mercado Pago vinculado; no se realizó reconciliación.',
  INSPECTION_PROVIDER_UNSUPPORTED:
    'El proveedor de la suscripción no está soportado por este diagnóstico.',
  INSPECTION_CONFIGURATION_INVALID: 'Revisá la configuración de entorno de Billing.',
  INSPECTION_CONFIGURATION_REQUIRED:
    'Configurá las credenciales y la cuenta de verificación de Mercado Pago.',
  MP_AUTHORIZATION_FAILED: 'Mercado Pago rechazó las credenciales o el acceso al recurso.',
  MP_RESOURCE_NOT_FOUND: 'No se encontró uno de los recursos consultados en Mercado Pago.',
  MP_TIMEOUT: 'Se agotó el tiempo de consulta a Mercado Pago; la inspección no se completó.',
  MP_NETWORK_ERROR: 'No se pudo conectar con Mercado Pago; la inspección no se completó.',
  MP_RATE_LIMITED: 'Mercado Pago limitó las consultas. Volvé a intentar manualmente más tarde.',
  MP_UNAVAILABLE: 'Mercado Pago no está disponible; la inspección no se completó.',
  MP_INVALID_RESPONSE:
    'Mercado Pago devolvió un recurso o paginación incompatible; no se completó la comparación.',
};

export const inspectPremiumCommand = async (
  args: string[],
  createResources: () => InspectionResources,
) => {
  try {
    const [id, extra] = args;
    if (!id || !isUuid(id) || extra)
      throw new PremiumProcessingError('INSPECTION_INVALID_ARGUMENTS');
    const resources = createResources();
    let report: Awaited<ReturnType<PremiumInspector['inspect']>>;
    try {
      report = await resources.inspector.inspect(id);
    } finally {
      await resources.close();
    }
    return { ok: true as const, exitCode: 0, report };
  } catch (error) {
    const failure = processingFailure(error);
    return {
      ok: false as const,
      exitCode: 1,
      error: {
        operation: 'premium.inspect',
        complete: false,
        readOnly: true,
        error: {
          ...failure,
          message:
            messages[failure.code] ??
            'No se pudo completar la inspección. Revisá el código de error y la conectividad; no se confirmó la coincidencia de datos.',
        },
      },
    };
  }
};
