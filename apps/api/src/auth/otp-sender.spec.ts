import { Logger } from '@nestjs/common';
import { OtpSender } from './otp-sender.service';

jest.mock('../common/vendors', () => ({ sendSmsVia: jest.fn(async () => ({ provider: 'bulksmsnigeria', ref: 'r1', cost: 4 })) }));
import { sendSmsVia } from '../common/vendors';

const sender = (auth: Record<string, unknown>) =>
  new OtpSender({ get: () => ({ otpMode: 'sms', ...auth }) } as any, { system: jest.fn(async () => []) } as any);

describe('OtpSender', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => { warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it('sends the code through the SMS providers set in the Console', async () => {
    await sender({}).send('+2348031234567', 'sms', '482913', 'Rumfa', 10);
    expect(sendSmsVia).toHaveBeenCalledWith(expect.any(Function), '+2348031234567', expect.stringContaining('482913'));
  });

  it('writes the code to the log only with OTP_LOG_CODES', async () => {
    await sender({}).send('+2348031234567', 'sms', '482913', 'Rumfa', 10);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('482913');
    await sender({ otpLogCodes: true }).send('+2348031234567', 'sms', '482913', 'Rumfa', 10);
    expect(warn).toHaveBeenCalledWith('[OTP_LOG_CODES] sms code for +2348031234567: 482913');
  });
});
