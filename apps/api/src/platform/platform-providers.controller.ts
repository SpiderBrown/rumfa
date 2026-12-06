import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { Db } from '../database/db.service';
import { CurrentStaff, Platform } from '../auth/decorators';
import type { PlatformUser } from '../auth/auth.types';
import { normaliseNgPhone } from '../shared';
import {
  VENDORS, africasTalkingBalance, africasTalkingSms, airtimeNigeriaBalance, bulkSmsNigeriaBalance, bulkSmsNigeriaSend, callbackUrl,
  bsnOtpGateway, checkNight, checkOrder, forgetProviderOrder, isConfigured, isNight, missingEnv, savedNight, savedOrder, smsRoute,
} from '../common/vendors';
import { audit } from './audit';

class OrderDto {
  @ApiProperty({ type: [String], description: 'SMS providers in order: the first is used, the next ones when it refuses' }) @IsArray() sms: string[];
  @ApiProperty({ type: [String], description: 'Airtime and data providers in order' }) @IsArray() topups: string[];
  @ApiPropertyOptional({ description: 'SMS at night: {mode: off|next|gateway, gateway, from: "19:45", to: "08:00", mtnOnly}' })
  @IsOptional() @IsObject() smsNight?: Record<string, unknown>;
}
class TestSmsDto {
  @ApiProperty() @IsString() phone: string;
  @ApiPropertyOptional({ enum: ['bulksmsnigeria', 'africastalking'] }) @IsOptional() @IsIn(['bulksmsnigeria', 'africastalking']) provider?: string;
  @ApiPropertyOptional({ description: 'The text to send (up to 3 SMS pages); empty: the standard test text' }) @IsOptional() @IsString() @MaxLength(459) message?: string;
  @ApiPropertyOptional({ description: 'Send it the way sign-in codes go (BulkSMSNigeria: its OTP route)' }) @IsOptional() @IsBoolean() asCode?: boolean;
}

export const TEST_SMS_TEXT = 'Rumfa: test SMS from the Rumfa Console. No reply needed.';

const BALANCE: Record<string, () => Promise<number | null>> = {
  bulksmsnigeria: bulkSmsNigeriaBalance, airtimenigeria: airtimeNigeriaBalance, africastalking: africasTalkingBalance,
};

/**
 * Rumfa Console → Providers: which company sends SMS and airtime/data, in order (the next one is used when the
 * first refuses). API keys stay in the server's environment; this shows which are set up and their balances.
 */
@ApiTags('Rumfa Console: providers')
@ApiBearerAuth()
@Controller('platform/providers')
@Platform()
export class PlatformProvidersController {
  constructor(private readonly db: Db) {}
  private q = (sql: string, p?: unknown[]) => this.db.system(sql, p);

  @Get()
  @ApiOperation({ summary: 'The order chosen for SMS and top-ups, and every provider: what it does and whether its keys are set' })
  async get() {
    const night = await savedNight(this.q);
    const [row] = await this.q(`select p.updated_at, s.full_name as updated_by from public.platform_settings p
                                  left join public.platform_staff s on s.id = p.updated_by where p.key = 'providers'`);
    return {
      order: await savedOrder(this.q),
      smsNight: night, nightNow: isNight(night),
      updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null,
      providers: VENDORS.map((v) => ({ id: v.id, name: v.name, services: v.services, does: v.does,
        configured: isConfigured(v.id), missing: missingEnv(v.id), hasBalance: !!BALANCE[v.id],
        // per service, where one needs more (Africa's Talking SMS: an approved sender ID)
        missingFor: Object.fromEntries(v.services.map((s) => [s, missingEnv(v.id, s)])) })),
      deliveryReports: !!callbackUrl('x'),
    };
  }

  @Put() @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Save the order for SMS and top-ups (applies within a minute, no restart)' })
  async save(@CurrentStaff() s: PlatformUser, @Body() d: OrderDto) {
    const before = { ...(await savedOrder(this.q)), smsNight: await savedNight(this.q) };
    let value: { sms: string[]; topups: string[]; smsNight: ReturnType<typeof checkNight> };
    try { value = { sms: checkOrder('sms', d.sms), topups: checkOrder('topups', d.topups), smsNight: d.smsNight ? checkNight(d.smsNight) : before.smsNight }; }
    catch (e) { throw new BadRequestException((e as Error).message); }
    await this.q(
      `insert into public.platform_settings (key, value, updated_at, updated_by) values ('providers', $1, now(), $2)
       on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(value), s.sid]);
    forgetProviderOrder();
    await audit(this.q, s, 'providers.order', 'platform_settings', null, { before, after: value });
    return this.get();
  }

  @Get('balances')
  @ApiOperation({ summary: "Each set-up provider's wallet balance in naira (null when it can't be read)" })
  async balances() {
    const out: Record<string, { balance: number | null; error?: string }> = {};
    await Promise.all(Object.entries(BALANCE).filter(([id]) => isConfigured(id)).map(async ([id, fn]) => {
      try { out[id] = { balance: await fn() }; } catch (e) { out[id] = { balance: null, error: (e as Error).message }; }
    }));
    return out;
  }

  @Post('test-sms') @HttpCode(200) @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Send one test SMS through a provider (it costs one SMS)' })
  async testSms(@CurrentStaff() s: PlatformUser, @Body() d: TestSmsDto) {
    const phone = normaliseNgPhone(d.phone);
    if (!phone) throw new BadRequestException('Enter a Nigerian mobile number');
    const provider = d.provider ?? (await savedOrder(this.q)).sms.find((id) => isConfigured(id, 'sms'));
    if (!provider || !isConfigured(provider, 'sms')) throw new BadRequestException('That provider is not set up on the server');
    const text = d.message?.trim() || TEST_SMS_TEXT;
    try {
      // The route it would take now: a code always on the OTP route; otherwise BulkSMSNigeria's night route at night
      const gateway = d.asCode && provider === 'bulksmsnigeria' ? bsnOtpGateway()
        : smsRoute([provider], await savedNight(this.q), phone).find((x) => x.provider === provider)?.gateway;
      const r = provider === 'bulksmsnigeria' ? await bulkSmsNigeriaSend(phone, text, `test-${Date.now()}`, gateway) : await africasTalkingSms(phone, text);
      await audit(this.q, s, 'providers.test_sms', 'provider', null, { provider, phone, message: text, asCode: !!d.asCode });
      return { ok: true, provider, ref: r.ref, cost: r.cost, gateway: gateway ?? null, notice: (r as { notice?: string }).notice ?? null };
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
}
