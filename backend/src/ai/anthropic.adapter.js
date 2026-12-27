import { env } from '../config/env.js';
import { AI_ERROR_CODES, AiProviderError, registerAiProvider } from './aiProvider.interface.js';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2026-10-21';
// Includes the model's own reasoning, so it is much larger than the short reply needs.
const MAX_TOKENS = 4000;
// Looking everything up takes one round, so more than this is a model going in circles.
const MAX_TOOL_ROUNDS = 4;
const NO_ARGUMENTS = { type: 'object', properties: {}, required: [], additionalProperties: false };

function answerToolCalls(content, callTool) {
  return content
    .filter((block) => block.type === 'tool_use')
    .map(({ id, name }) => {
      const result = callTool(name);
      return {
        type: 'tool_result',
        tool_use_id: id,
        content: JSON.stringify(result ?? { error: 'There is no such tool.' }),
        ...(result === null && { is_error: true }),
      };
    });
}

function parseJsonReply(reply) {
  const text = reply.content?.findLast?.((block) => block.type === 'text')?.text;
  try {
    return JSON.parse(text);
  } catch {
    throw new AiProviderError(AI_ERROR_CODES.INVALID_RESPONSE);
  }
}

/** Anthropic Messages API over fetch, like the Google Routes adapter, so no SDK is needed. */
export class AnthropicAdapter {
  constructor({ fetchImpl = (...args) => fetch(...args), config = env } = {}) {
    this.fetchImpl = fetchImpl;
    this.config = config;
  }

  async completeJson({ system, input, schema, tools = [], callTool, signal }) {
    const messages = [{ role: 'user', content: JSON.stringify(input) }];
    const request = {
      model: this.config.aiSupportModel,
      max_tokens: MAX_TOKENS,
      system,
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      ...(tools.length > 0 && {
        tools: tools.map((tool) => ({ ...tool, strict: true, input_schema: NO_ARGUMENTS })),
      }),
    };
    for (let round = 0; ; round += 1) {
      const reply = await this.send({ ...request, messages }, signal);
      if (reply?.stop_reason === 'end_turn') {
        return parseJsonReply(reply);
      }
      // Anything else than a tool call is a refusal or an unfinished reply.
      if (reply?.stop_reason !== 'tool_use' || !callTool || round >= MAX_TOOL_ROUNDS) {
        throw new AiProviderError(AI_ERROR_CODES.INCOMPLETE);
      }
      // The reply goes back unchanged, with the results of all its calls in one message.
      messages.push(
        { role: 'assistant', content: reply.content },
        { role: 'user', content: answerToolCalls(reply.content, callTool) },
      );
    }
  }

  async send(payload, signal) {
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
        body: JSON.stringify(payload),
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
    return body;
  }
}

registerAiProvider('anthropic', new AnthropicAdapter());
