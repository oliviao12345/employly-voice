import { z } from 'zod';

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const Env = z.object({
  PUBLIC_URL: z.string().url().default('http://localhost:8080'),
  PORT: z.coerce.number().int().positive().default(8080),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_VOICE_MODEL: z.string().default('gpt-5.4-mini'),
  OPENAI_REASONING_EFFORT: z.enum(['none', 'minimal', 'low', 'medium']).default('low'),
  OPENAI_SUMMARY_MODEL: z.string().default('gpt-5.4-mini'),
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_PHONE_NUMBER: z.string().default(''),
  OWNER_PHONE_NUMBER: z.string().default(''),
  LIVE_SMS: bool(false),
  DASHBOARD_TOKEN: z.string().default(''),
  VALIDATE_TWILIO_SIGNATURE: bool(true),
  RELAY_TURN_DETECTION: bool(true),
  RELAY_ECHO_FILTERING: bool(true),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Settings problem in .env: ${problems}`);
  }
  return parsed.data;
}

/** wss:// address Twilio connects to, derived from the public https address. */
export function relayUrl(config: Config): string {
  const u = new URL('/relay', config.PUBLIC_URL);
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
  return u.toString();
}
