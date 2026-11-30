/**
 * llm-deepseek.ts — direct DeepSeek chat API client for the audits pipeline.
 *
 * This powers the additive `deepseek` audit engine (as opposed to `inline`
 * regex, `sdk` (Claude Agent SDK), and `sandbox` (CodeWhale)). It also serves
 * the reviews and log-analyzer graphs, so every DeepSeek caller shares one
 * transport instead of re-implementing the fetch/auth/error handling.
 *
 * Variants:
 *   - callDeepSeekChat          — non-streaming, no tools
 *   - callDeepSeekWithTools     — non-streaming, tools, normalized tool calls
 *   - callDeepSeekWithRawTools  — non-streaming, tools, raw tool-call shape
 *   - callDeepSeekStreaming     — SSE streaming + token callback + raw tool calls
 */

export interface DeepSeekChatParams {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  userPrompt: string;
  signal?: AbortSignal;
}

export interface DeepSeekChatResult {
  content: string;
  promptTokens: number;
  completionTokens: number;
}

/** A single message in a tool-calling conversation. */
export interface DeepSeekMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
}

export interface DeepSeekToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface DeepSeekWithToolsResult {
  content: string;
  toolCalls: DeepSeekToolCall[];
  promptTokens: number;
  completionTokens: number;
}

/** Tool call exactly as DeepSeek returns it (function-calling wire format). */
export interface DeepSeekRawToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface DeepSeekRawToolsResult {
  content: string;
  toolCalls: DeepSeekRawToolCall[];
  promptTokens: number;
  completionTokens: number;
}

export interface DeepSeekStreamingParams {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  signal?: AbortSignal | null;
  onToken?: (token: string) => void;
}

export interface DeepSeekStreamingResult {
  content: string;
  toolCalls: DeepSeekRawToolCall[];
}

// ============================================================================
// Shared non-streaming transport
// ============================================================================

interface PostDeepSeekParams {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  signal?: AbortSignal;
}

interface PostDeepSeekResult {
  content: string;
  rawToolCalls: DeepSeekRawToolCall[];
  promptTokens: number;
  completionTokens: number;
}

async function postDeepSeek(params: PostDeepSeekParams): Promise<PostDeepSeekResult> {
  const { apiKey, model, temperature, maxTokens, messages, tools, signal } = params;

  const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      tools: tools ?? [],
      temperature,
      max_tokens: maxTokens,
    }),
    signal,
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`DeepSeek API error ${response.status}: ${err}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0]?.message;
  if (!choice) throw new Error('No response from DeepSeek');

  return {
    content: choice.content ?? '',
    rawToolCalls: (choice.tool_calls ?? []) as DeepSeekRawToolCall[],
    promptTokens: data.usage?.prompt_tokens ?? 0,
    completionTokens: data.usage?.completion_tokens ?? 0,
  };
}

// ============================================================================
// Public clients
// ============================================================================

export async function callDeepSeekChat(
  params: DeepSeekChatParams,
): Promise<DeepSeekChatResult> {
  const { apiKey, model, temperature, maxTokens, systemPrompt, userPrompt, signal } =
    params;

  const res = await postDeepSeek({
    apiKey,
    model,
    temperature,
    maxTokens,
    signal,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  });

  return {
    content: res.content,
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
  };
}

/**
 * Call DeepSeek with a full message array and a tool schema (function calling).
 * Non-streaming. Returns content + normalized tool calls + token usage so the
 * orchestrator loop can account for every LLM call.
 */
export async function callDeepSeekWithTools(params: {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  messages: DeepSeekMessage[];
  tools: Array<Record<string, unknown>>;
  signal?: AbortSignal;
}): Promise<DeepSeekWithToolsResult> {
  const { apiKey, model, temperature, maxTokens, messages, tools, signal } = params;

  const res = await postDeepSeek({
    apiKey,
    model,
    temperature,
    maxTokens,
    tools,
    signal,
    messages: messages as unknown as Array<Record<string, unknown>>,
  });

  return {
    content: res.content,
    toolCalls: res.rawToolCalls.map((tc) => ({
      id: tc.id,
      name: tc.function?.name ?? '',
      arguments: tc.function?.arguments ?? '',
    })),
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
  };
}

/**
 * Non-streaming tool call that returns the raw DeepSeek wire format. Used by
 * the reviews graph, which round-trips tool_calls through LangChain messages
 * and replays them verbatim on the next turn.
 */
export async function callDeepSeekWithRawTools(params: {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  signal?: AbortSignal;
}): Promise<DeepSeekRawToolsResult> {
  const { apiKey, model, temperature, maxTokens, messages, tools, signal } = params;

  const res = await postDeepSeek({
    apiKey,
    model,
    temperature,
    maxTokens,
    tools,
    messages,
    signal,
  });

  return {
    content: res.content,
    toolCalls: res.rawToolCalls,
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
  };
}

/**
 * Streaming DeepSeek call (SSE). Emits each content delta via `onToken` for
 * live UI updates and accumulates tool calls across chunks. Aborts cleanly via
 * the provided AbortSignal (fetch natively tears down the TCP connection).
 */
export async function callDeepSeekStreaming(
  params: DeepSeekStreamingParams,
): Promise<DeepSeekStreamingResult> {
  const { apiKey, model, temperature, maxTokens, messages, tools, signal, onToken } =
    params;

  const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      tools,
      temperature,
      max_tokens: maxTokens,
      stream: true,
    }),
    signal: signal ?? undefined,
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`DeepSeek API error ${response.status}: ${err}`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let fullContent = '';
  const toolCallAccumulator = new Map<number, DeepSeekRawToolCall>();

  while (true) {
    // Check for cancellation before each chunk read
    if (signal?.aborted) {
      reader.cancel();
      throw new DOMException('Analysis cancelled by user', 'AbortError');
    }

    const { done, value } = await reader.read();
    if (done) break;

    const chunk = decoder.decode(value, { stream: true });
    const lines = chunk.split('\n');

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') continue;

      try {
        const parsed = JSON.parse(data);
        const delta = parsed.choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.content) {
          fullContent += delta.content;
          if (onToken) onToken(delta.content);
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx: number = tc.index ?? 0;
            if (!toolCallAccumulator.has(idx)) {
              toolCallAccumulator.set(idx, {
                id: '',
                type: 'function',
                function: { name: '', arguments: '' },
              });
            }
            const entry = toolCallAccumulator.get(idx)!;
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.function.name += tc.function.name;
            if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
          }
        }
      } catch {
        // Skip unparseable SSE lines
      }
    }
  }

  return {
    content: fullContent,
    toolCalls: [...toolCallAccumulator.values()],
  };
}
