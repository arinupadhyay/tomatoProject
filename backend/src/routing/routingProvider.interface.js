import { AppError } from '../utils/AppError.js';

export const ALLOWED_TRAVEL_MODES = Object.freeze(['TWO_WHEELER', 'DRIVE']);
export const ALLOWED_ROUTING_PREFERENCES = Object.freeze(['TRAFFIC_AWARE', 'TRAFFIC_UNAWARE']);

/**
 * Provider-independent routing result contract.
 *
 * `isApproximate` semantics:
 * - `true`: fallback or simulated route (e.g., mock_routing or Haversine fallback).
 * - `false`: provider-derived road route (e.g., Google Routes API).
 * Note: even when `isApproximate` is `false`, any ETA derived from a road route
 * is still an estimate, not a guaranteed arrival time.
 */
export const ROUTING_ERROR_CODES = Object.freeze({
  PROVIDER_UNAVAILABLE: 'ROUTING_PROVIDER_UNAVAILABLE',
  PROVIDER_TIMEOUT: 'ROUTING_PROVIDER_TIMEOUT',
  PROVIDER_RATE_LIMITED: 'ROUTING_PROVIDER_RATE_LIMITED',
  PROVIDER_NETWORK_ERROR: 'ROUTING_PROVIDER_NETWORK_ERROR',
  PROVIDER_SERVER_ERROR: 'ROUTING_PROVIDER_SERVER_ERROR',
  INVALID_REQUEST: 'ROUTING_INVALID_REQUEST',
  AUTH_ERROR: 'ROUTING_AUTH_ERROR',
  NO_ROUTE_FOUND: 'ROUTING_NO_ROUTE_FOUND',
  INVALID_RESPONSE: 'ROUTING_INVALID_RESPONSE',
  UNSUPPORTED_PROVIDER: 'UNSUPPORTED_ROUTING_PROVIDER',
  MOCK_FORBIDDEN_IN_PRODUCTION: 'MOCK_ROUTING_FORBIDDEN_IN_PRODUCTION',
  CONFIG_ERROR: 'ROUTING_CONFIG_ERROR',
});

/**
 * Typed error emitted by routing providers so Stage 4C workers/ETA services
 * can distinguish retryable transient failures from permanent errors without
 * leaking credentials.
 */
export class RoutingError extends AppError {
  constructor(
    message,
    {
      statusCode = 502,
      code = ROUTING_ERROR_CODES.PROVIDER_UNAVAILABLE,
      isTransient = false,
      provider = 'unknown',
      httpStatus = null,
    } = {},
  ) {
    super(message, statusCode, code);
    this.name = 'RoutingError';
    this.isTransient = Boolean(isTransient);
    this.provider = provider;
    this.httpStatus = httpStatus;
  }
}

export function normalizeTravelMode(travelMode = 'TWO_WHEELER') {
  const mode = typeof travelMode === 'string' ? travelMode.trim().toUpperCase() : '';
  if (!ALLOWED_TRAVEL_MODES.includes(mode)) {
    throw new RoutingError(
      `Unsupported travelMode "${travelMode}". Allowed values: ${ALLOWED_TRAVEL_MODES.join(', ')}.`,
      {
        statusCode: 400,
        code: ROUTING_ERROR_CODES.INVALID_REQUEST,
        isTransient: false,
      },
    );
  }
  return mode;
}

export function normalizeRoutingPreference(routingPreference = 'TRAFFIC_AWARE') {
  const pref = typeof routingPreference === 'string' ? routingPreference.trim().toUpperCase() : '';
  if (!ALLOWED_ROUTING_PREFERENCES.includes(pref)) {
    throw new RoutingError(
      `Unsupported routingPreference "${routingPreference}". Allowed values: ${ALLOWED_ROUTING_PREFERENCES.join(', ')}.`,
      {
        statusCode: 400,
        code: ROUTING_ERROR_CODES.INVALID_REQUEST,
        isTransient: false,
      },
    );
  }
  return pref;
}

const providerRegistry = new Map();

export function registerRoutingProvider(providerName, providerImpl) {
  if (!providerName || typeof providerImpl?.computeRoute !== 'function') {
    throw new Error(`Invalid routing provider registration for "${providerName}".`);
  }
  providerRegistry.set(providerName, providerImpl);
}

export function getRoutingProvider(providerName, { nodeEnv = process.env.NODE_ENV } = {}) {
  if (nodeEnv === 'production' && providerName === 'mock_routing') {
    throw new RoutingError(
      'mock_routing provider is forbidden in production.',
      {
        statusCode: 500,
        code: ROUTING_ERROR_CODES.MOCK_FORBIDDEN_IN_PRODUCTION,
        isTransient: false,
        provider: providerName,
      },
    );
  }

  const provider = providerRegistry.get(providerName);
  if (!provider) {
    throw new RoutingError(
      `Unsupported routing provider: ${providerName}.`,
      {
        statusCode: 400,
        code: ROUTING_ERROR_CODES.UNSUPPORTED_PROVIDER,
        isTransient: false,
        provider: String(providerName),
      },
    );
  }

  return provider;
}

export function listRegisteredRoutingProviders() {
  return [...providerRegistry.keys()];
}
