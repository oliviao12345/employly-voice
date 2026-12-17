/**
 * Employly Voice as a library: the conversation engine any business's AI workforce can take calls through.
 * A business supplies a Workforce (its live employee registry, actions and the few ways the call reaches the
 * business); the engine does the rest. The synthetic demo (demo/) is built from the same pieces.
 */
export { CallSession, SessionRegistry, DEFAULT_TIMING, greetingFor, sanitiseCallerText, type SessionDeps, type SessionSnapshot, type Timing } from './realtime/session.js';
export { PhraseBuffer, cleanForSpeech, speakingMs } from './realtime/speech.js';
export { parseInbound, type InboundMessage, type OutboundMessage, type RelaySocket, type Setup } from './telephony/twilio/protocol.js';
export { conversationRelayTwiml, dialOwnerTwiml, hangupTwiml, emptyTwiml, type RelayOptions } from './telephony/twilio/twiml.js';
export { OpenAIVoiceModel, ModelUnavailable, RepeatGuard, summarise, type VoiceModel, type ModelRequest, type ModelResult, type HistoryItem, type ToolSpec, type FunctionCall } from './agents/model.js';
export { VOICE_RULES, standardInstructions, teamBrief, rulesFor, boundaries, type Channel } from './agents/instructions.js';
export { defineEmployee, type EmployeeSpec } from './agents/employee.js';
export { coreTools, CORE_TOOL_NAMES } from './orchestration/core-tools.js';
export * from './orchestration/types.js';
export { executeTool, newPolicyState, parametersFor, toolSpecsFor, type ApprovalPort, type PolicyState, type Executed, type Decision as GatewayDecision } from './actions/gateway.js';
export { ApprovalBroker, type Approval, type Decision } from './actions/approvals.js';
export { EventBus, type CallEvent, type StampedEvent } from './events/events.js';
export { TwilioSms, type SmsSender } from './lib/sms.js';
export { elevenLabsVoice, STEADY, type VoiceSettings } from './lib/voice.js';
export * from './lib/spoken.js';
