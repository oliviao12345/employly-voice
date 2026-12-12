import { z } from 'zod';

/**
 * Twilio Conversation Relay WebSocket messages
 * (https://www.twilio.com/docs/voice/conversationrelay/websocket-messages). Unknown fields are allowed through:
 * Twilio can add fields, and we read only what we need.
 */
export const SetupMessage = z.looseObject({
  type: z.literal('setup'),
  sessionId: z.string(),
  callSid: z.string(),
  from: z.string().optional().default(''),
  to: z.string().optional().default(''),
  forwardedFrom: z.string().optional(),
  callerName: z.string().optional(),
  direction: z.string().optional(),
  customParameters: z.record(z.string(), z.string()).optional().default({}),
  connectionType: z.enum(['initial', 'reconnect']).optional(),
  reconnectAttempt: z.number().optional(),
});

export const PromptMessage = z.looseObject({
  type: z.literal('prompt'),
  voicePrompt: z.string(),
  lang: z.string().optional(),
  last: z.boolean().optional().default(true),
  turnState: z.enum(['start', 'interim', 'end']).optional(),
});

export const InterruptMessage = z.looseObject({
  type: z.literal('interrupt'),
  utteranceUntilInterrupt: z.string().optional().default(''),
  durationUntilInterruptMs: z.number().optional().default(0),
});

export const DtmfMessage = z.looseObject({ type: z.literal('dtmf'), digit: z.string() });
export const InfoMessage = z.looseObject({ type: z.literal('info'), name: z.string().optional(), value: z.unknown().optional() });
export const ErrorMessage = z.looseObject({ type: z.literal('error'), description: z.string().optional().default('') });

export const InboundMessage = z.discriminatedUnion('type', [SetupMessage, PromptMessage, InterruptMessage, DtmfMessage, InfoMessage, ErrorMessage]);
export type InboundMessage = z.infer<typeof InboundMessage>;
export type Setup = z.infer<typeof SetupMessage>;

/** Messages we send. Only the fields Twilio documents: unknown fields are rejected with error 64107. */
export type OutboundMessage =
  | { type: 'text'; token: string; last: boolean; interruptible?: boolean; preemptible?: boolean; lang?: string }
  | { type: 'play'; source: string; loop?: number; interruptible?: boolean; preemptible?: boolean }
  | { type: 'config'; language?: Record<string, unknown>; session?: Record<string, unknown> }
  | { type: 'end'; handoffData?: string };

/** What the session needs from a socket: lets tests and the simulator stand in for Twilio. */
export interface RelaySocket {
  send(message: OutboundMessage): void;
  close(): void;
}

export function parseInbound(raw: string): InboundMessage | null {
  try {
    const r = InboundMessage.safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}
