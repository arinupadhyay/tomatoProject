import crypto from 'node:crypto';
import { computeDistanceMeters, validateCoordinates } from '../utils/orderPricing.js';
import {
  ROUTING_ERROR_CODES,
  RoutingError,
  normalizeRoutingPreference,
  normalizeTravelMode,
  registerRoutingProvider,
} from './routingProvider.interface.js';

const ROAD_TORTUOSITY_FACTOR = 1.3;
const AVG_SPEED_MPS = Object.freeze({
  TWO_WHEELER: 22 / 3.6, // ~6.11 m/s (~22 km/h)
  DRIVE: 26 / 3.6, // ~7.22 m/s (~26 km/h)
});
const TRAFFIC_AWARE_MULTIPLIER = 1.15;

/**
 * Deterministic simulated routing provider for development and tests.
 * Forbidden in production. Does NOT call any external API.
 */
export class MockRoutingAdapter {
  constructor() {
    this.provider = 'mock_routing';
    this.routeSource = 'MOCK_ROUTING';
    this.isSimulated = true;
    this.isApproximate = true;
  }

  async computeRoute({
    origin,
    destination,
    travelMode = 'TWO_WHEELER',
    routingPreference = 'TRAFFIC_AWARE',
  }) {
    if (process.env.NODE_ENV === 'production') {
      throw new RoutingError('mock_routing adapter is forbidden in production.', {
        statusCode: 500,
        code: ROUTING_ERROR_CODES.MOCK_FORBIDDEN_IN_PRODUCTION,
        isTransient: false,
        provider: this.provider,
      });
    }

    const validOrigin = validateCoordinates(origin?.lat, origin?.lng, 'origin');
    const validDest = validateCoordinates(destination?.lat, destination?.lng, 'destination');
    const mode = normalizeTravelMode(travelMode);
    const preference = normalizeRoutingPreference(routingPreference);

    const straightLineMeters = computeDistanceMeters(
      validOrigin.lat,
      validOrigin.lng,
      validDest.lat,
      validDest.lng,
    );

    const distanceMeters = Math.max(0, Math.round(straightLineMeters * ROAD_TORTUOSITY_FACTOR));
    const speedMps = AVG_SPEED_MPS[mode];
    const staticDurationSeconds = distanceMeters === 0 ? 0 : Math.max(1, Math.round(distanceMeters / speedMps));
    const durationSeconds =
      preference === 'TRAFFIC_AWARE'
        ? Math.round(staticDurationSeconds * TRAFFIC_AWARE_MULTIPLIER)
        : staticDurationSeconds;

    const polySeed = `${validOrigin.lat.toFixed(4)},${validOrigin.lng.toFixed(4)}:${validDest.lat.toFixed(4)},${validDest.lng.toFixed(4)}:${mode}`;
    const encodedPolyline = `mock_poly_${crypto.createHash('sha256').update(polySeed).digest('hex').slice(0, 16)}`;

    return {
      provider: this.provider,
      routeSource: this.routeSource,
      isApproximate: this.isApproximate,
      isSimulated: this.isSimulated,
      travelMode: mode,
      routingPreference: preference,
      distanceMeters,
      durationSeconds,
      staticDurationSeconds,
      encodedPolyline,
      fetchedAt: new Date().toISOString(),
    };
  }
}

export const mockRoutingAdapter = new MockRoutingAdapter();
registerRoutingProvider('mock_routing', mockRoutingAdapter);
