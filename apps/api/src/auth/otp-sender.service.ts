import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/configuration';
import { Db } from '../database/db.service';
import { sendSmsVia } from '../common/vendors';

/**
 * Delivers one-time codes. OTP_MODE=console prints them; fixed sends nothing (the code is FIXED_OTP).
 * By SMS through the providers chosen in Rumfa Console → Providers, in that order (the next one when one refuses),
 * the same as every other SMS; sent at once, never queued, and the code is never stored with the message.
 */
@Injectable()
export class OtpSender {
  private readonly log = new Logger('OtpSender');
  constructor(private readonly config: ConfigService, private readonly db: Db) {}

  async send(phone: string, channel: 'sms' | 'whatsapp', code: string, brand: string, minutes: number): Promise<void> {
    const mode = this.config.get<AppConfig['auth']>('auth')!.otpMode;
    const text = `${brand}: your sign-in code is ${code}. It expires in ${minutes} minutes. Do not share it.`;
    if (mode === 'console') { this.log.warn(`[OTP_MODE=console] ${channel} to ${phone}: ${text}`); return; }
    if (mode === 'fixed') return;
    // Testing while SMS is slow (OTP_LOG_CODES): the code in the log too, before it is sent
    if (this.config.get<AppConfig['auth']>('auth')!.otpLogCodes) this.log.warn(`[OTP_LOG_CODES] ${channel} code for ${phone}: ${code}`);
    try {
      if (channel === 'sms') await this.sms(phone, text);
      else await this.whatsapp(phone, code);
    } catch (e) {
      this.log.error(`Could not send ${channel} code to ${phone}: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Could not send the code. Try again, or ask your coordinator for an activation code.');
    }
  }

  private async sms(to: string, message: string): Promise<void> {
    const sent = await sendSmsVia((sql, p) => this.db.system(sql, p), to, message);
    this.log.log(`Sign-in code to ${to.slice(0, -4)}**** sent by ${sent.provider}`);
  }

  private async whatsapp(to: string, code: string): Promise<void> {
    const wa = this.config.get<AppConfig['whatsapp']>('whatsapp')!;
    const res = await fetch(`https://graph.facebook.com/v21.0/${wa.phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wa.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', to: to.replace('+', ''), type: 'template',
        template: { name: wa.codeTemplate, language: { code: 'en' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: code }] }, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }] },
      }),
    });
    if (!res.ok) throw new Error(`WhatsApp ${res.status}`);
  }
}
