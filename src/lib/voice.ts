/**
 * ElevenLabs voice strings for Conversation Relay: VOICE_ID-MODEL-STABILITY_SIMILARITY
 * (https://www.twilio.com/docs/voice/conversationrelay/voice-configuration#voice-string-format).
 *
 * Stability is pinned high by default. ElevenLabs' default lets a voice drift in pitch and emotion from sentence to
 * sentence, which sounds unsteady on a phone line. 0.75 keeps one consistent delivery; similarity 0.8 keeps it close
 * to the original voice. v4 is Twilio's recommended model (about 100 ms to first audio).
 */
export interface VoiceSettings {
  model?: 'v4' | 'v4_turbo' | 'v3' | 'v3_conversational';
  stability?: number;
  similarity?: number;
}

export const STEADY: Required<VoiceSettings> = { model: 'v4', stability: 0.75, similarity: 0.8 };

export function elevenLabsVoice(voiceId: string, settings: VoiceSettings = {}): string {
  const { model, stability, similarity } = { ...STEADY, ...settings };
  if (!/^[A-Za-z0-9]{20}$/.test(voiceId)) throw new Error(`Not an ElevenLabs voice id: ${voiceId}`);
  const clamp = (n: number) => Math.min(1, Math.max(0, n)).toFixed(2).replace(/0$/, '');
  return `${voiceId}-${model}-${clamp(stability)}_${clamp(similarity)}`;
}
