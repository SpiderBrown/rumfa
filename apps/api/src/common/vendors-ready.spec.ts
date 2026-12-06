import { isConfigured, missingEnv } from './vendors';

describe("which providers are used for what", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it("Africa's Talking sends SMS only once a sender ID is set (airtime needs just the key)", () => {
    process.env.AT_API_KEY = 'k'; delete process.env.AT_SENDER_ID;
    expect(isConfigured('africastalking', 'sms')).toBe(false);
    expect(missingEnv('africastalking', 'sms')).toEqual(['AT_SENDER_ID']);
    expect(isConfigured('africastalking', 'topups')).toBe(true);
    expect(isConfigured('africastalking')).toBe(true);
    process.env.AT_SENDER_ID = 'RUMFA';
    expect(isConfigured('africastalking', 'sms')).toBe(true);
  });
});
