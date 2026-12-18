export interface OllamaToolSchemaProperty {
  type?: string;
}

export interface OllamaToolDefinition {
  type?: string;
  function?: {
    name?: string;
    parameters?: {
      type?: string;
      properties?: Record<string, OllamaToolSchemaProperty>;
      required?: readonly string[];
      additionalProperties?: boolean;
    };
  };
}

export interface OllamaToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesSchemaType(value: unknown, expectedType: string | undefined): boolean {
  if (!expectedType) return true;
  switch (expectedType) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function buildToolMap(tools: readonly unknown[] | undefined): Map<string, NonNullable<OllamaToolDefinition['function']>> {
  const map = new Map<string, NonNullable<OllamaToolDefinition['function']>>();
  if (!Array.isArray(tools)) return map;
  for (const entry of tools) {
    if (!isPlainObject(entry) || entry.type !== 'function' || !isPlainObject(entry.function)) continue;
    const fn = entry.function as NonNullable<OllamaToolDefinition['function']>;
    if (typeof fn.name === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(fn.name)) {
      map.set(fn.name, fn);
    }
  }
  return map;
}

function validateToolArguments(
  args: unknown,
  fn: NonNullable<OllamaToolDefinition['function']>
): Record<string, unknown> {
  if (!isPlainObject(args)) {
    throw new Error('Tool call arguments must be a JSON object');
  }
  const params = fn.parameters;
  if (!params) {
    return args;
  }
  if (params.type && params.type !== 'object') {
    throw new Error('Unsupported tool parameter schema');
  }
  const required = Array.isArray(params.required) ? params.required : [];
  for (const reqKey of required) {
    if (!Object.hasOwn(args, reqKey) || args[reqKey] === undefined) {
      throw new Error(`Missing required tool argument: ${reqKey}`);
    }
  }
  const props = isPlainObject(params.properties) ? params.properties : undefined;
  if (props) {
    for (const [key, val] of Object.entries(args)) {
      if (!Object.hasOwn(props, key)) {
        if (params.additionalProperties === false || params.additionalProperties === undefined) {
          throw new Error(`Unauthorized tool argument: ${key}`);
        }
        continue;
      }
      const propSchema = props[key];
      if (isPlainObject(propSchema) && typeof propSchema.type === 'string') {
        if (!matchesSchemaType(val, propSchema.type)) {
          throw new Error(`Invalid type for tool argument: ${key}`);
        }
      }
    }
  }
  return args;
}

function extractSingleToolJson(rawContent: string): { name: string; arguments: unknown } | null {
  let text = rawContent.trim();
  if (!text) return null;

  const hasOpenTag = text.includes('<tool_call>');
  const hasCloseTag = text.includes('</tool_call>');
  if (hasOpenTag || hasCloseTag) {
    if (!text.startsWith('<tool_call>') || !text.endsWith('</tool_call>')) {
      throw new Error('Ambiguous or malformed <tool_call> wrapper');
    }
    const inner = text.slice('<tool_call>'.length, -'</tool_call>'.length).trim();
    if (inner.includes('<tool_call>') || inner.includes('</tool_call>')) {
      throw new Error('Multiple <tool_call> blocks are not permitted');
    }
    text = inner;
  } else if (!text.startsWith('{')) {
    // Plain conversational response, not a tool call.
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Malformed JSON in tool call');
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Tool call must be a JSON object');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !Object.hasOwn(parsed, 'name') || !Object.hasOwn(parsed, 'arguments')) {
    throw new Error('Tool call object must contain exactly name and arguments');
  }
  if (typeof parsed.name !== 'string' || !parsed.name) {
    throw new Error('Tool call name must be a non-empty string');
  }
  return { name: parsed.name, arguments: parsed.arguments };
}

/**
 * Strictly validate and normalize Ollama /api/chat tool calls.
 *
 * Accepts only unambiguous single-object tool calls matching a registered tool
 * name and argument schema from the request's `tools` list. Rejects malformed,
 * ambiguous, or unauthorized tool calls without executing anything.
 */
export function adaptOllamaToolResponse(
  requestBody: Record<string, unknown>,
  responseBody: Record<string, unknown>
): Record<string, unknown> {
  const toolMap = buildToolMap(Array.isArray(requestBody.tools) ? requestBody.tools : undefined);
  if (toolMap.size === 0) {
    return responseBody;
  }

  const message = isPlainObject(responseBody.message) ? { ...responseBody.message } : undefined;
  if (!message) {
    return responseBody;
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const validated: OllamaToolCall[] = [];
    for (const call of message.tool_calls) {
      if (!isPlainObject(call) || !isPlainObject(call.function) || typeof call.function.name !== 'string') {
        throw new Error('Malformed native tool_call');
      }
      const fn = toolMap.get(call.function.name);
      if (!fn) {
        throw new Error(`Unauthorized tool call: ${call.function.name}`);
      }
      const args = validateToolArguments(call.function.arguments, fn);
      validated.push({ function: { name: call.function.name, arguments: args } });
    }
    message.tool_calls = validated;
    return { ...responseBody, message };
  }

  if (typeof message.content === 'string') {
    const candidate = extractSingleToolJson(message.content);
    if (candidate) {
      const fn = toolMap.get(candidate.name);
      if (!fn) {
        throw new Error(`Unauthorized tool call: ${candidate.name}`);
      }
      const args = validateToolArguments(candidate.arguments, fn);
      message.tool_calls = [{ function: { name: candidate.name, arguments: args } }];
      message.content = '';
      return { ...responseBody, message };
    }
  }

  return responseBody;
}
