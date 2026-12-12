import twilio from 'twilio';
import type { Config } from '../config.js';
import type { EventBus } from '../events/events.js';

export interface SmsSender {
  send(to: string, body: string, callSid?: string): Promise<{ sent: boolean }>;
}

/**
 * Text messages to callers and the owner. Off by default: with LIVE_SMS unset, every message is shown on the
 * dashboard and logged, and nothing leaves the server. Live texts need LIVE_SMS=true and Twilio credentials.
 */
export class TwilioSms implements SmsSender {
  private client: ReturnType<typeof twilio> | null;

  constructor(private config: Pick<Config, 'LIVE_SMS' | 'TWILIO_ACCOUNT_SID' | 'TWILIO_AUTH_TOKEN' | 'TWILIO_PHONE_NUMBER'>, private events: EventBus) {
    this.client = config.LIVE_SMS && config.TWILIO_ACCOUNT_SID && config.TWILIO_AUTH_TOKEN ? twilio(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN) : null;
  }

  async send(to: string, body: string, callSid?: string) {
    if (!/^\+\d{8,15}$/.test(to)) {
      this.events.publish({ kind: 'sms', callSid, to, body, sent: false });
      return { sent: false };
    }
    if (!this.client) {
      console.info(`[sms] (not sent, LIVE_SMS is off) to ${to}: ${body}`);
      this.events.publish({ kind: 'sms', callSid, to, body, sent: false });
      return { sent: false };
    }
    try {
      await this.client.messages.create({ to, from: this.config.TWILIO_PHONE_NUMBER, body });
      this.events.publish({ kind: 'sms', callSid, to, body, sent: true });
      return { sent: true };
    } catch (e) {
      console.warn('[sms] failed', e instanceof Error ? e.message : e);
      this.events.publish({ kind: 'sms', callSid, to, body, sent: false });
      return { sent: false };
    }
  }
}
