import type { BusinessProfile } from '../business/types.js';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const attrs = (o: Record<string, string | number | boolean | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}="${esc(String(v))}"`)
    .join(' ');

export interface RelayOptions {
  relayUrl: string;
  actionUrl: string;
  business: BusinessProfile;
  /** Spoken by Twilio the moment the call connects. Omitted when resuming a call. */
  greeting?: string;
  parameters?: Record<string, string>;
  turnDetection: boolean;
  echoFiltering: boolean;
}

/**
 * <Connect><ConversationRelay>: Twilio handles speech recognition, the voice, interruptions and turn-taking;
 * our WebSocket handles the conversation. Every attribute is documented at
 * https://www.twilio.com/docs/voice/twiml/connect/conversationrelay.
 */
export function conversationRelayTwiml(o: RelayOptions): string {
  const relay = attrs({
    url: o.relayUrl,
    welcomeGreeting: o.greeting,
    // The caller can talk over the greeting, as they would with a person.
    welcomeGreetingInterruptible: o.greeting ? 'speech' : undefined,
    language: 'en-GB',
    ttsProvider: 'ElevenLabs',
    voice: o.business.voices.receptionist,
    // Let ElevenLabs normalise anything the text shaping missed (numbers, abbreviations).
    elevenlabsTextNormalization: 'on',
    transcriptionProvider: 'Deepgram',
    speechModel: 'nova-3-general',
    hints: o.business.speechHints.join(','),
    // Speech or keypad can interrupt, but not a cough: medium needs a confident, real utterance.
    interruptible: 'any',
    interruptSensitivity: 'medium',
    // Semantic end-of-turn: don't answer while the caller is pausing mid-thought ("my postcode is... B S 3").
    turnDetection: o.turnDetection ? 'true' : undefined,
    // Don't let the agent's own voice, echoing on a speakerphone, count as the caller speaking.
    echoPromptFiltering: o.echoFiltering ? 'true' : undefined,
    dtmfDetection: 'true',
    // Keep the call alive through a dropped WebSocket (redeploys, network blips).
    applicationReconnect: 'true',
  });
  const params = Object.entries(o.parameters ?? {})
    .map(([name, value]) => `<Parameter ${attrs({ name, value })}/>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect ${attrs({ action: o.actionUrl })}><ConversationRelay ${relay}>${params}</ConversationRelay></Connect></Response>`;
}

export function dialOwnerTwiml(o: { ownerPhone: string; callerId: string; actionUrl: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial ${attrs({ callerId: o.callerId, timeout: 20, action: o.actionUrl, answerOnBridge: 'true' })}><Number>${esc(o.ownerPhone)}</Number></Dial></Response>`;
}

export const hangupTwiml = () => `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`;
export const emptyTwiml = () => `<?xml version="1.0" encoding="UTF-8"?><Response/>`;
