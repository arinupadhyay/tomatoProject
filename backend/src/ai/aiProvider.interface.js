/**
 * Provider-independent contract for text AI. A provider has one method:
 *
 *   completeJson({ system, input, schema, tools, callTool, signal }) -> Promise<object>
 *
 * `tools` lists { name, description } of tools without arguments. Whenever the model asks for one,
 * the provider passes the result of `callTool(name)` back to it; null means there is no such tool.
 *
 * It returns the parsed JSON reply or throws AiProviderError. Callers must still check the reply:
 * a provider's output is untrusted, whatever schema was requested.
 */
export const AI_ERROR_CODES = Object.freeze({
  TIMEOUT: 'AI_TIMEOUT',
  NETWORK_ERROR: 'AI_NETWORK_ERROR',
  HTTP_ERROR: 'AI_HTTP_ERROR',
  INCOMPLETE: 'AI_INCOMPLETE',
  INVALID_RESPONSE: 'AI_INVALID_RESPONSE',
});

/** Carries a code and HTTP status only, so prompts, replies and credentials never reach a log. */
export class AiProviderError extends Error {
  constructor(code, { httpStatus = null } = {}) {
    super(httpStatus ? `${code} (HTTP ${httpStatus})` : code);
    this.name = 'AiProviderError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const providerRegistry = new Map();

export function registerAiProvider(providerName, providerImpl) {
  if (!providerName || typeof providerImpl?.completeJson !== 'function') {
    throw new Error(`Invalid AI provider registration for "${providerName}".`);
  }
  providerRegistry.set(providerName, providerImpl);
}

export function getAiProvider(providerName) {
  return providerRegistry.get(providerName) ?? null;
}
