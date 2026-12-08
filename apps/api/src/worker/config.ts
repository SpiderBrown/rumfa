// Worker settings from the environment (the API's .env; see .env.example).
const opt = (k: string, d = ''): string => process.env[k] ?? d;
const num = (k: string, d: number): number => (process.env[k] ? Number(process.env[k]) : d);

export const workerConfig = {
  irev: {
    baseUrl: opt('IREV_BASE_URL', 'https://dolphin-app-sleqh.ondigitalocean.app/api/v1'),
    requestsPerSecond: num('IREV_RPS', 1),
    downloadsPerSecond: num('IREV_DOWNLOAD_RPS', 5),
    userAgent: opt('IREV_USER_AGENT', 'Rumfa-situation-room/1.0'),
    // Sheets are read by OCR at this width: 2000 px keeps handwritten digits sharp for the reader
    maxImageWidth: num('IREV_MAX_WIDTH', 2000),
  },
  ocr: {
    provider: opt('OCR_PROVIDER', 'manual') as 'manual' | 'google' | 'azure' | 'claude',
    googleApiKey: opt('GOOGLE_VISION_API_KEY'),
    azureEndpoint: opt('AZURE_DI_ENDPOINT'),
    azureKey: opt('AZURE_DI_KEY'),
    minConfidence: num('OCR_MIN_CONFIDENCE', 0.85),
    // Claude: a first read on every sheet, and a second, stronger read only when the first fails the checks
    anthropicApiKey: opt('ANTHROPIC_API_KEY'),
    claudeModel: opt('OCR_CLAUDE_MODEL', 'claude-sonnet-5-5'),
    claudeEffort: opt('OCR_CLAUDE_EFFORT', 'medium') as 'low' | 'medium' | 'high',
    claudeRereadModel: opt('OCR_CLAUDE_REREAD_MODEL', 'claude-opus-5-5'),   // empty: no second read
    parallel: num('OCR_PARALLEL', 4),   // sheets read at the same time
    claudeRereadEffort: opt('OCR_CLAUDE_REREAD_EFFORT', 'high') as 'low' | 'medium' | 'high',
  },
  at: {
    username: opt('AT_USERNAME', 'sandbox'),
    apiKey: opt('AT_API_KEY'),
    senderId: opt('AT_SENDER_ID'),
    voiceNumber: opt('AT_VOICE_NUMBER'),
  },
  fcm: {
    projectId: opt('FCM_PROJECT_ID'),
    clientEmail: opt('FCM_CLIENT_EMAIL'),
    privateKey: opt('FCM_PRIVATE_KEY').replace(/\\n/g, '\n'),
  },
  whatsapp: { token: opt('WHATSAPP_TOKEN'), phoneNumberId: opt('WHATSAPP_PHONE_ID') },
  vtpass: {
    baseUrl: opt('VTPASS_BASE_URL', 'https://sandbox.vtpass.com/api'),
    apiKey: opt('VTPASS_API_KEY'),
    secretKey: opt('VTPASS_SECRET_KEY'),
  },
  tickSeconds: num('TICK_SECONDS', 20),
};
