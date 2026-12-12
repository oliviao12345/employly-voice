import OpenAI from 'openai';
import type { Config } from '../config.js';

export type HistoryItem = OpenAI.Responses.ResponseInputItem;

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema, strict: every property required, no extras (nullable for optional values). */
  parameters: Record<string, unknown>;
}

export interface FunctionCall {
  callId: string;
  name: string;
  arguments: string;
}

export interface ModelRequest {
  instructions: string;
  tools: ToolSpec[];
  input: HistoryItem[];
  /** Keeps each employee's stable prefix on the same cache. */
  cacheKey: string;
  signal: AbortSignal;
  onText: (delta: string) => void;
}

export interface ModelResult {
  /** Items to append to the conversation exactly as produced (reasoning, messages, function calls). */
  outputItems: HistoryItem[];
  calls: FunctionCall[];
  text: string;
  usage?: { input: number; cachedInput: number; output: number };
}

/** The one thing the conversation engine needs from a language model. Tests use a scripted stand-in. */
export interface VoiceModel {
  respond(req: ModelRequest): Promise<ModelResult>;
}

export class ModelUnavailable extends Error {}

/**
 * Some models occasionally send a reply twice in one response (a preamble message, then a final message with the same
 * words). Spoken aloud, that's a person repeating themselves. A later message is held back while it's still a copy of
 * an earlier one, released as soon as it says something new, and dropped if it turns out to be a full repeat.
 */
export class RepeatGuard {
  private said: string[] = [];
  private current = '';
  private holding = false;

  constructor(private emit: (text: string) => void) {}

  startMessage() {
    if (this.current) this.said.push(this.current);
    this.current = '';
    this.holding = this.said.length > 0;
  }

  delta(text: string) {
    this.current += text;
    if (!this.holding) return this.emit(text);
    if (this.said.some((s) => s.startsWith(this.current))) return;
    this.holding = false;
    this.emit(this.current);
  }

  /** True if the message that just finished was a full repeat (and was never spoken). */
  endMessage(): boolean {
    const repeat = this.holding && this.said.includes(this.current);
    if (this.holding && !repeat && this.current) this.emit(this.current);
    if (repeat) this.current = '';
    this.holding = false;
    return repeat;
  }
}

/**
 * OpenAI Responses API, streamed. Nothing is stored on OpenAI's side (store: false); reasoning is carried between
 * turns as encrypted content so tool-using turns keep their train of thought.
 */
export class OpenAIVoiceModel implements VoiceModel {
  private client: OpenAI;

  constructor(private config: Pick<Config, 'OPENAI_API_KEY' | 'OPENAI_VOICE_MODEL' | 'OPENAI_REASONING_EFFORT'>) {
    // A voice caller can't wait for long retries: one quick retry, then the engine's own fallback takes over.
    this.client = new OpenAI({ apiKey: config.OPENAI_API_KEY, maxRetries: 1, timeout: 15_000 });
  }

  async respond(req: ModelRequest): Promise<ModelResult> {
    const outputItems: HistoryItem[] = [];
    const calls: FunctionCall[] = [];
    let text = '';
    let usage: ModelResult['usage'];
    const guard = new RepeatGuard((t) => {
      text += t;
      req.onText(t);
    });
    let stream;
    try {
      stream = await this.client.responses.create(
        {
          model: this.config.OPENAI_VOICE_MODEL,
          instructions: req.instructions,
          input: req.input,
          tools: req.tools.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, parameters: t.parameters, strict: true })),
          parallel_tool_calls: false,
          reasoning: { effort: this.config.OPENAI_REASONING_EFFORT },
          // Spoken replies are short; this bounds cost and stops a runaway answer.
          max_output_tokens: 2_000,
          store: false,
          include: ['reasoning.encrypted_content'],
          prompt_cache_key: req.cacheKey,
          stream: true,
        },
        { signal: req.signal },
      );
    } catch (e) {
      if (req.signal.aborted) throw e;
      throw new ModelUnavailable(e instanceof Error ? e.message : String(e));
    }
    for await (const event of stream) {
      switch (event.type) {
        case 'response.output_item.added':
          if (event.item.type === 'message') guard.startMessage();
          break;
        case 'response.output_text.delta':
          guard.delta(event.delta);
          break;
        case 'response.output_item.done': {
          const item = event.item;
          if (item.type === 'message' && guard.endMessage()) break;
          outputItems.push(item as HistoryItem);
          if (item.type === 'function_call') calls.push({ callId: item.call_id, name: item.name, arguments: item.arguments });
          break;
        }
        case 'response.completed':
          if (event.response.usage) {
            usage = {
              input: event.response.usage.input_tokens,
              cachedInput: event.response.usage.input_tokens_details?.cached_tokens ?? 0,
              output: event.response.usage.output_tokens,
            };
          }
          break;
        case 'response.failed':
          throw new ModelUnavailable(event.response.error?.message ?? 'The model failed.');
        case 'response.incomplete':
          // Cut off (length): keep what was said; any half-written tool call is dropped below.
          break;
        case 'error':
          throw new ModelUnavailable(event.message);
      }
    }
    return { outputItems, calls, text, usage };
  }
}

/** Plain, non-streamed call for background work (the after-call summary). */
export async function summarise(config: Pick<Config, 'OPENAI_API_KEY' | 'OPENAI_SUMMARY_MODEL'>, instructions: string, input: string): Promise<string> {
  const client = new OpenAI({ apiKey: config.OPENAI_API_KEY, maxRetries: 2, timeout: 60_000 });
  const r = await client.responses.create({ model: config.OPENAI_SUMMARY_MODEL, instructions, input, reasoning: { effort: 'low' }, max_output_tokens: 1_500, store: false });
  return r.output_text.trim();
}
