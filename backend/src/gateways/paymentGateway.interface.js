import { AppError } from '../utils/AppError.js';

const gatewayRegistry = new Map();

export function registerPaymentGateway(providerName, gatewayImpl) {
  gatewayRegistry.set(providerName, gatewayImpl);
}

export function getPaymentGateway(providerName) {
  const gateway = gatewayRegistry.get(providerName);
  if (!gateway) {
    throw new AppError(
      `Unsupported payment gateway provider: ${providerName}.`,
      400,
      'UNSUPPORTED_PAYMENT_PROVIDER',
    );
  }
  return gateway;
}

export function listRegisteredPaymentGateways() {
  return [...gatewayRegistry.keys()];
}
