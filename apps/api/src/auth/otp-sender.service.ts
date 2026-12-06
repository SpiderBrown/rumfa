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
/** +2348031234567 → +234******4567: enough to tell your own number, not enough to read anyone's from the log */
export function maskPhone(phone: string): string {
  const p = String(phone ?? '');
  const cc = p.startsWith('+234') ? '+234' : p.startsWith('+') ? p.slice(0, 2) : '';
  const rest = p.slice(cc.length);
  return rest.length <= 4 ? '*'.repeat(rest.length) : cc + '*'.repeat(rest.length - 4) + rest.slice(-4);
}

@Injectable()
export class OtpSender {
  private readonly log = new Logger('OtpSender');
  constructor(private readonly config: ConfigService, private readonly db: Db) {}

  async send(phone: string, channel: 'sms' | 'whatsapp', code: string, brand: string, minutes: number): Promise<void> {
    const mode = this.config.get<AppConfig['auth']>('auth')!.otpMode;
    const text = `${brand}: your sign-in code is ${code}. It expires in ${minutes} minutes. Do not share it.`;
    if (mode === 'console') { this.log.warn(`[OTP_MODE=console] ${channel} to ${maskPhone(phone)}: ${text}`); return; }
    if (mode === 'fixed') return;
    // Testing while SMS is slow (OTP_LOG_CODES): the code in the log too, before it is sent
    if (this.config.get<AppConfig['auth']>('auth')!.otpLogCodes) this.log.warn(`[OTP_LOG_CODES] ${channel} code for ${maskPhone(phone)}: ${code}`);
    try {
      if (channel === 'sms') await this.sms(phone, text);
      else await this.whatsapp(phone, code);
    } catch (e) {
      this.log.error(`Could not send ${channel} code to ${maskPhone(phone)}: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Could not send the code. Try again, or ask your coordinator for an activation code.');
    }
  }

  /**
   * Kept in the outbox like every other SMS (never the code: template sign_in_code, no data), so the provider's
   * delivery report says whether it reached the phone (Rumfa Console → Background → messages). Written as sent at
   * once, so the worker never sends it again.
   */
  private async sms(to: string, message: string): Promise<void> {
    const q = (sql: string, p?: unknown[]) => this.db.system(sql, p);
    const [row] = await q(`insert into public.outbox (channel, to_phone, template, data, status, attempts) values ('sms', $1, 'sign_in_code', '{}', 'sent', 1) returning id`, [to])
      .catch(() => [] as any[]);
    try {
      // A one-time code: BulkSMSNigeria's OTP route (the default route may accept it and never deliver it)
      const sent = await sendSmsVia(q, to, message, row ? `ob-${row.id}` : undefined, { code: true });
      if (row) await q(`update public.outbox set sent_at = now(), provider = $2, provider_ref = $3, cost_ngn = $4, last_error = $5 where id = $1`,
        [row.id, sent.provider, sent.ref, sent.cost, sent.notice ?? null]).catch(() => undefined);
      this.log.log(`Sign-in code to ${maskPhone(to)} sent by ${sent.provider}${sent.ref ? ` (${sent.ref})` : ''}`);
      if (sent.notice) this.log.warn(`Sign-in code to ${maskPhone(to)}: ${sent.notice}`);
    } catch (e) {
      if (row) await q(`update public.outbox set status = 'failed', last_error = $2 where id = $1`, [row.id, (e as Error).message.slice(0, 500)]).catch(() => undefined);
      throw e;
    }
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
