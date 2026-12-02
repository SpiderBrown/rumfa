import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsArray, IsIn, IsOptional, IsString } from 'class-validator';
import { Db } from '../database/db.service';
import { CurrentStaff, Platform } from '../auth/decorators';
import type { PlatformUser } from '../auth/auth.types';
import { normaliseNgPhone } from '../shared';
import {
  VENDORS, africasTalkingBalance, africasTalkingSms, airtimeNigeriaBalance, bulkSmsNigeriaBalance, bulkSmsNigeriaSend, callbackUrl,
  checkOrder, forgetProviderOrder, isConfigured, missingEnv, savedOrder,
} from '../common/vendors';
import { audit } from './audit';

class OrderDto {
  @ApiProperty({ type: [String], description: 'SMS providers in order: the first is used, the next ones when it refuses' }) @IsArray() sms: string[];
  @ApiProperty({ type: [String], description: 'Airtime and data providers in order' }) @IsArray() topups: string[];
}
class TestSmsDto {
  @ApiProperty() @IsString() phone: string;
  @ApiPropertyOptional({ enum: ['bulksmsnigeria', 'africastalking'] }) @IsOptional() @IsIn(['bulksmsnigeria', 'africastalking']) provider?: string;
}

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
    const [row] = await this.q(`select p.updated_at, s.full_name as updated_by from public.platform_settings p
                                  left join public.platform_staff s on s.id = p.updated_by where p.key = 'providers'`);
    return {
      order: await savedOrder(this.q),
      updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null,
      providers: VENDORS.map((v) => ({ id: v.id, name: v.name, services: v.services, does: v.does,
        configured: isConfigured(v.id), missing: missingEnv(v.id), hasBalance: !!BALANCE[v.id] })),
      deliveryReports: !!callbackUrl('x'),
    };
  }

  @Put() @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Save the order for SMS and top-ups (applies within a minute, no restart)' })
  async save(@CurrentStaff() s: PlatformUser, @Body() d: OrderDto) {
    let value: { sms: string[]; topups: string[] };
    try { value = { sms: checkOrder('sms', d.sms), topups: checkOrder('topups', d.topups) }; }
    catch (e) { throw new BadRequestException((e as Error).message); }
    const before = await savedOrder(this.q);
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
    const provider = d.provider ?? (await savedOrder(this.q)).sms.find(isConfigured);
    if (!provider || !isConfigured(provider)) throw new BadRequestException('That provider is not set up on the server');
    const text = 'Rumfa: test SMS from the Rumfa Console. No reply needed.';
    try {
      const r = provider === 'bulksmsnigeria' ? await bulkSmsNigeriaSend(phone, text, `test-${Date.now()}`) : await africasTalkingSms(phone, text);
      await audit(this.q, s, 'providers.test_sms', 'provider', null, { provider, phone });
      return { ok: true, provider, ref: r.ref, cost: r.cost };
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
}
