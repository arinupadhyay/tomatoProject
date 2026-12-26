import { env } from '../config/env.js';
import { AI_ERROR_CODES, AiProviderError, registerAiProvider } from './aiProvider.interface.js';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2026-10-21';
// Includes the model's own reasoning, so it is much larger than the short reply needs.
const MAX_TOKENS = 4000;

/** Claude Messages API over fetch, like the Google Routes adapter, so no SDK is needed. */
export class AnthropicAdapter {
  constructor({ fetchImpl = (...args) => fetch(...args), config = env } = {}) {
    this.fetchImpl = fetchImpl;
    this.config = config;
  }

  async completeJson({ system, input, schema, signal }) {
    let response;
    let body;
    try {
      response = await this.fetchImpl(ANTHROPIC_MESSAGES_ENDPOINT, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.config.anthropicApiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model: this.config.aiSupportModel,
          max_tokens: MAX_TOKENS,
          system,
          output_config: { effort: 'low', format: { type: 'json_schema', schema } },
          messages: [{ role: 'user', content: JSON.stringify(input) }],
        }),
      });
      if (response.ok) body = await response.json();
    } catch (err) {
      if (signal?.aborted) throw new AiProviderError(AI_ERROR_CODES.TIMEOUT);
      throw new AiProviderError(
        err instanceof SyntaxError ? AI_ERROR_CODES.INVALID_RESPONSE : AI_ERROR_CODES.NETWORK_ERROR,
      );
    }
    if (!response.ok) {
      throw new AiProviderError(AI_ERROR_CODES.HTTP_ERROR, { httpStatus: response.status });
    }
    // Anything else is a refusal or an unfinished reply.
    if (body?.stop_reason !== 'end_turn') {
      throw new AiProviderError(AI_ERROR_CODES.INCOMPLETE);
    }
    const text = body.content?.findLast?.((block) => block.type === 'text')?.text;
    try {
      return JSON.parse(text);
    } catch {
      throw new AiProviderError(AI_ERROR_CODES.INVALID_RESPONSE);
    }
  }
}

registerAiProvider('anthropic', new AnthropicAdapter());
