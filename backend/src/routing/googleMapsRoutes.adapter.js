import { env } from '../config/env.js';
import { validateCoordinates } from '../utils/orderPricing.js';
import {
  ROUTING_ERROR_CODES,
  RoutingError,
  normalizeRoutingPreference,
  normalizeTravelMode,
  registerRoutingProvider,
} from './routingProvider.interface.js';

export const GOOGLE_ROUTES_ENDPOINT = 'https://routes.googleapis.com/directions/v2:computeRoutes';
export const GOOGLE_ROUTES_FIELD_MASK =
  'routes.distanceMeters,routes.duration,routes.staticDuration,routes.polyline.encodedPolyline';

/**
 * Strips any occurrence of the configured API key from diagnostic strings so
 * credentials can never leak into logs, errors, or API responses.
 */
function sanitizeMessage(rawMessage, apiKey) {
  let msg = typeof rawMessage === 'string' ? rawMessage : 'Routing request failed.';
  if (apiKey && msg.includes(apiKey)) {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  return msg.slice(0, 240);
}

/**
 * Parses Google Routes duration string (e.g. "542s" or "542.4s") into a
 * non-negative integer number of seconds.
 */
export function parseGoogleDurationSeconds(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = value.trim().match(/^(\d+(?:\.\d+)?)s$/);
  if (!match) {
    return null;
  }
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  return Math.round(seconds);
}

function classifyHttpError(status, provider) {
  if (status === 429) {
    return new RoutingError('Google Routes API rate limit exceeded.', {
      statusCode: 503,
      code: ROUTING_ERROR_CODES.PROVIDER_RATE_LIMITED,
      isTransient: true,
      provider,
      httpStatus: status,
    });
  }
  if (status >= 500) {
    return new RoutingError(`Google Routes API server error (HTTP ${status}).`, {
      statusCode: 502,
      code: ROUTING_ERROR_CODES.PROVIDER_SERVER_ERROR,
      isTransient: true,
      provider,
      httpStatus: status,
    });
  }
  if (status === 401 || status === 403) {
    return new RoutingError(`Google Routes API authentication failed (HTTP ${status}).`, {
      statusCode: 502,
      code: ROUTING_ERROR_CODES.AUTH_ERROR,
      isTransient: false,
      provider,
      httpStatus: status,
    });
  }
  if (status === 400) {
    return new RoutingError('Google Routes API rejected the route request (HTTP 400).', {
      statusCode: 400,
      code: ROUTING_ERROR_CODES.INVALID_REQUEST,
      isTransient: false,
      provider,
      httpStatus: status,
    });
  }
  if (status === 404) {
    return new RoutingError('No route found from Google Routes API (HTTP 404).', {
      statusCode: 404,
      code: ROUTING_ERROR_CODES.NO_ROUTE_FOUND,
      isTransient: false,
      provider,
      httpStatus: status,
    });
  }
  return new RoutingError(`Google Routes API request failed (HTTP ${status}).`, {
    statusCode: 502,
    code: ROUTING_ERROR_CODES.PROVIDER_UNAVAILABLE,
    isTransient: false,
    provider,
    httpStatus: status,
  });
}

function isAbortOrTimeoutError(err) {
  return err?.name === 'AbortError' || err?.name === 'TimeoutError';
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Google Maps Platform Routes API (v2) adapter.
 *
 * Uses a minimal field mask, server-side API key header, per-attempt timeout,
 * and bounded retries exclusively for transient failures (network, timeout,
 * HTTP 429, HTTP 5xx). Never computes Haversine fallback internally.
 */
export class GoogleMapsRoutesAdapter {
  constructor({
    apiKey,
    timeoutMs,
    maxRetries,
    baseBackoffMs = 200,
    fetchImpl,
    sleepImpl = defaultSleep,
  } = {}) {
    this.provider = 'google_routes';
    this.routeSource = 'GOOGLE_ROUTES';
    this.isSimulated = false;
    this.isApproximate = false;
    this._apiKey = apiKey;
    this._timeoutMs = timeoutMs;
    this._maxRetries = maxRetries;
    this._baseBackoffMs = baseBackoffMs;
    this._fetchImpl = fetchImpl;
    this._sleepImpl = sleepImpl;
  }

  _getApiKey() {
    const key = (this._apiKey !== undefined ? this._apiKey : env.googleMapsApiKey)?.trim() || '';
    return key;
  }

  _getTimeoutMs() {
    return this._timeoutMs ?? env.routingAttemptTimeoutMs;
  }

  _getMaxRetries() {
    return this._maxRetries ?? env.routingMaxInAttemptRetries;
  }

  _getFetch() {
    return this._fetchImpl || globalThis.fetch;
  }

  buildRequest({ origin, destination, travelMode, routingPreference, apiKey }) {
    return {
      url: GOOGLE_ROUTES_ENDPOINT,
      options: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': GOOGLE_ROUTES_FIELD_MASK,
        },
        body: JSON.stringify({
          origin: {
            location: {
              latLng: { latitude: origin.lat, longitude: origin.lng },
            },
          },
          destination: {
            location: {
              latLng: { latitude: destination.lat, longitude: destination.lng },
            },
          },
          travelMode,
          routingPreference,
          computeAlternativeRoutes: false,
          units: 'METRIC',
        }),
      },
    };
  }

  async computeRoute({
    origin,
    destination,
    travelMode = 'TWO_WHEELER',
    routingPreference = 'TRAFFIC_AWARE',
  }) {
    const validOrigin = validateCoordinates(origin?.lat, origin?.lng, 'origin');
    const validDest = validateCoordinates(destination?.lat, destination?.lng, 'destination');
    const mode = normalizeTravelMode(travelMode);
    const preference = normalizeRoutingPreference(routingPreference);

    const apiKey = this._getApiKey();
    if (!apiKey) {
      throw new RoutingError('Google Maps API key is not configured.', {
        statusCode: 503,
        code: ROUTING_ERROR_CODES.CONFIG_ERROR,
        isTransient: false,
        provider: this.provider,
      });
    }

    const fetchFn = this._getFetch();
    const timeoutMs = this._getTimeoutMs();
    const maxRetries = Math.max(0, this._getMaxRetries());
    const maxAttempts = maxRetries + 1;

    const { url, options } = this.buildRequest({
      origin: validOrigin,
      destination: validDest,
      travelMode: mode,
      routingPreference: preference,
      apiKey,
    });

    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const signal = AbortSignal.timeout(timeoutMs);
        const response = await fetchFn(url, { ...options, signal });

        if (!response.ok) {
          throw classifyHttpError(response.status, this.provider);
        }

        let payload;
        try {
          payload = await response.json();
        } catch {
          throw new RoutingError('Invalid JSON response from Google Routes API.', {
            statusCode: 502,
            code: ROUTING_ERROR_CODES.INVALID_RESPONSE,
            isTransient: false,
            provider: this.provider,
            httpStatus: response.status,
          });
        }

        const route = Array.isArray(payload?.routes) ? payload.routes[0] : null;
        if (!route) {
          throw new RoutingError('No route returned by Google Routes API.', {
            statusCode: 404,
            code: ROUTING_ERROR_CODES.NO_ROUTE_FOUND,
            isTransient: false,
            provider: this.provider,
            httpStatus: response.status,
          });
        }

        const distanceMeters = route.distanceMeters;
        const durationSeconds = parseGoogleDurationSeconds(route.duration);
        const staticDurationSeconds =
          parseGoogleDurationSeconds(route.staticDuration) ?? durationSeconds;

        if (
          typeof distanceMeters !== 'number' ||
          !Number.isFinite(distanceMeters) ||
          distanceMeters < 0 ||
          durationSeconds === null
        ) {
          throw new RoutingError('Google Routes API returned incomplete route metrics.', {
            statusCode: 502,
            code: ROUTING_ERROR_CODES.INVALID_RESPONSE,
            isTransient: false,
            provider: this.provider,
            httpStatus: response.status,
          });
        }

        return {
          provider: this.provider,
          routeSource: this.routeSource,
          isApproximate: this.isApproximate,
          isSimulated: this.isSimulated,
          travelMode: mode,
          routingPreference: preference,
          distanceMeters: Math.round(distanceMeters),
          durationSeconds,
          staticDurationSeconds,
          encodedPolyline:
            typeof route.polyline?.encodedPolyline === 'string'
              ? route.polyline.encodedPolyline
              : null,
          fetchedAt: new Date().toISOString(),
        };
      } catch (err) {
        if (err instanceof RoutingError) {
          lastError = err;
        } else if (isAbortOrTimeoutError(err)) {
          lastError = new RoutingError(`Google Routes API request timed out after ${timeoutMs}ms.`, {
            statusCode: 504,
            code: ROUTING_ERROR_CODES.PROVIDER_TIMEOUT,
            isTransient: true,
            provider: this.provider,
          });
        } else {
          lastError = new RoutingError(
            sanitizeMessage(`Google Routes API network error: ${err?.message || 'unknown'}`, apiKey),
            {
              statusCode: 502,
              code: ROUTING_ERROR_CODES.PROVIDER_NETWORK_ERROR,
              isTransient: true,
              provider: this.provider,
            },
          );
        }

        if (!lastError.isTransient || attempt >= maxAttempts) {
          throw lastError;
        }

        const backoffMs = this._baseBackoffMs * 2 ** (attempt - 1);
        await this._sleepImpl(backoffMs);
      }
    }

    throw lastError;
  }
}

export const googleMapsRoutesAdapter = new GoogleMapsRoutesAdapter();
registerRoutingProvider('google_routes', googleMapsRoutesAdapter);
