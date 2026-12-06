import { Logger } from '@nestjs/common';
import { OtpSender, maskPhone } from './otp-sender.service';

jest.mock('../common/vendors', () => ({ sendSmsVia: jest.fn(async () => ({ provider: 'bulksmsnigeria', ref: 'r1', cost: 4 })) }));
import { sendSmsVia } from '../common/vendors';

const db = { system: jest.fn(async (sql: string) => (sql.includes('insert into public.outbox') ? [{ id: 7 }] : [])) };
const sender = (auth: Record<string, unknown>) => new OtpSender({ get: () => ({ otpMode: 'sms', ...auth }) } as any, db as any);

describe('maskPhone', () => {
  it('keeps the country code and the last 4 digits', () => {
    expect(maskPhone('+2348031234567')).toBe('+234******4567');
    expect(maskPhone('08031234567')).toBe('*******4567');
    expect(maskPhone('123')).toBe('***');
  });
});

describe('OtpSender', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => { warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it('sends the code through the SMS providers set in the Console, kept in the outbox for its delivery report (never the code)', async () => {
    db.system.mockClear();
    await sender({}).send('+2348031234567', 'sms', '482913', 'Rumfa', 10);
    expect(sendSmsVia).toHaveBeenCalledWith(expect.any(Function), '+2348031234567', expect.stringContaining('482913'), 'ob-7', { code: true });
    const sql = db.system.mock.calls.map((c: any[]) => `${c[0]} ${JSON.stringify(c[1] ?? [])}`).join('\n');
    expect(sql).toContain("'sign_in_code'");
    expect(sql).toContain('bulksmsnigeria');
    expect(sql).not.toContain('482913');
  });

  it('writes the code to the log only with OTP_LOG_CODES', async () => {
    await sender({}).send('+2348031234567', 'sms', '482913', 'Rumfa', 10);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('482913');
    await sender({ otpLogCodes: true }).send('+2348031234567', 'sms', '482913', 'Rumfa', 10);
    expect(warn).toHaveBeenCalledWith('[OTP_LOG_CODES] sms code for +234******4567: 482913');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('8031234567');
  });
});
