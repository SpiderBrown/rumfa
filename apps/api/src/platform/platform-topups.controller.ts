import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Db } from '../database/db.service';
import { CurrentStaff, Platform } from '../auth/decorators';
import type { PlatformUser } from '../auth/auth.types';
import { normaliseNgPhone } from '../shared';
import { AN_NETWORKS, VENDORS, airtimeNigeriaBundles, guessNetwork, isConfigured, providerOrder } from '../common/vendors';
import { tryProviders, vtRequestId } from '../worker/topups/send';
import { audit } from './audit';

const BUNDLE_PROVIDERS = ['airtimenigeria', 'vtpass'];
const TOPUP_PROVIDERS = ['airtimenigeria', 'vtpass', 'africastalking'];
/** A Console send: at most this many numbers, and this much in all */
const MAX_NUMBERS = 20;
const MAX_TOTAL_NGN = 20_000;

class BundleDto {
  @ApiProperty({ enum: BUNDLE_PROVIDERS }) @IsIn(BUNDLE_PROVIDERS) provider: string;
  @ApiProperty({ enum: AN_NETWORKS }) @IsIn(AN_NETWORKS) network: string;
  @ApiProperty({ description: "The provider's code, e.g. mtn_sme_1gb" }) @Matches(/^[A-Za-z0-9_.-]{1,80}$/) code: string;
  @ApiProperty() @IsString() @MaxLength(120) name: string;
  @ApiProperty({ description: 'What Rumfa pays (naira); the most an order may cost' }) @IsNumber() @Min(1) @Max(1_000_000) priceNgn: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) validity?: string;
}
class BundleEditDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(1) @Max(1_000_000) priceNgn?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) validity?: string;
  @ApiPropertyOptional({ description: 'Shown to client admins' }) @IsOptional() @IsBoolean() active?: boolean;
}
class ImportDto { @ApiProperty({ enum: ['airtimenigeria'] }) @IsIn(['airtimenigeria']) provider: string; }
class PricesDto { @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) ids?: string[]; }

class NumberDto {
  @ApiProperty() @IsString() @MaxLength(20) phone: string;
  @ApiPropertyOptional({ enum: AN_NETWORKS, description: "Leave out to go by the number's prefix" }) @IsOptional() @IsIn(AN_NETWORKS) network?: string;
}
class TestTopupDto {
  @ApiProperty({ type: [NumberDto] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_NUMBERS) @ValidateNested({ each: true }) @Type(() => NumberDto) numbers: NumberDto[];
  @ApiProperty({ enum: ['airtime', 'data'] }) @IsIn(['airtime', 'data']) kind: 'airtime' | 'data';
  @ApiPropertyOptional({ description: 'Airtime: naira per number' }) @IsOptional() @IsInt() @Min(50) @Max(5000) amountNgn?: number;
  @ApiPropertyOptional({ description: 'Data: the bundle (from the list) for each network, e.g. {"mtn": "<bundle id>"}' }) @IsOptional() @IsObject() bundles?: Record<string, string>;
  @ApiPropertyOptional({ enum: TOPUP_PROVIDERS, description: 'Leave out to use the order chosen on this page (with its fallbacks)' })
  @IsOptional() @IsIn(TOPUP_PROVIDERS) provider?: string;
}

interface BundleRow { id: string; provider: string; network: string; code: string; name: string; price_ngn: string }

/**
 * Rumfa Console → Data plans: the data bundles client admins can pick (by network, with prices). Rumfa staff
 * import them from AirtimeNigeria, add codes by hand (VTpass) and change prices when a provider does.
 * Also: airtime or data to typed-in numbers, to test a provider (kept apart from clients' top-ups).
 */
@ApiTags('Rumfa Console: data plans and test top-ups')
@ApiBearerAuth()
@Controller('platform')
@Platform()
export class PlatformTopupsController {
  constructor(private readonly db: Db) {}
  private q = (sql: string, p?: unknown[]) => this.db.system(sql, p);

  @Get('data-bundles')
  @ApiOperation({ summary: 'Every data bundle in the list, and which providers are set up' })
  async bundles() {
    return {
      bundles: await this.q(
        `select b.*, s.full_name as updated_by_name from public.data_bundles b left join public.platform_staff s on s.id = b.updated_by
          order by b.provider, b.network, b.price_ngn, b.name`),
      providers: VENDORS.filter((v) => BUNDLE_PROVIDERS.includes(v.id)).map((v) => ({ id: v.id, name: v.name, configured: isConfigured(v.id), canImport: v.id === 'airtimenigeria' })),
    };
  }

  @Post('data-bundles') @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Add a bundle by its code (e.g. a VTpass variation code)' })
  async addBundle(@CurrentStaff() s: PlatformUser, @Body() d: BundleDto) {
    const [row] = await this.q(
      `insert into public.data_bundles (provider, network, code, name, price_ngn, validity, updated_by) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (provider, code) do nothing returning *`, [d.provider, d.network, d.code, d.name.trim(), d.priceNgn, d.validity?.trim() || null, s.sid]);
    if (!row) throw new BadRequestException(`${d.code} is already in the list`);
    await audit(this.q, s, 'data_bundles.add', 'data_bundle', row.id, { provider: d.provider, code: d.code, price: d.priceNgn });
    return row;
  }

  @Patch('data-bundles/:id') @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Change a bundle: its name, price or validity; show or hide it' })
  async editBundle(@CurrentStaff() s: PlatformUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: BundleEditDto) {
    const [before] = await this.q(`select * from public.data_bundles where id = $1`, [id]);
    if (!before) throw new NotFoundException();
    const [row] = await this.q(
      `update public.data_bundles set name = coalesce($2, name), price_ngn = coalesce($3, price_ngn), validity = coalesce($4, validity),
              active = coalesce($5, active), updated_at = now(), updated_by = $6 where id = $1 returning *`,
      [id, d.name?.trim() || null, d.priceNgn ?? null, d.validity?.trim() ?? null, d.active ?? null, s.sid]);
    await audit(this.q, s, 'data_bundles.edit', 'data_bundle', id, {
      code: before.code, ...(d.priceNgn != null ? { price: { before: Number(before.price_ngn), after: d.priceNgn } } : {}),
      ...(d.active != null ? { active: d.active } : {}), ...(d.name ? { name: d.name } : {}) });
    return row;
  }

  @Post('data-bundles/import') @HttpCode(200) @Platform('owner', 'staff')
  @ApiOperation({ summary: "Read the provider's current bundles: new ones are added; changed prices are shown (not applied)" })
  async import(@CurrentStaff() s: PlatformUser, @Body() d: ImportDto) {
    if (!isConfigured(d.provider)) throw new BadRequestException('AirtimeNigeria is not set up on the server');
    let live: Awaited<ReturnType<typeof airtimeNigeriaBundles>>;
    try { live = await airtimeNigeriaBundles(true); } catch (e) { throw new BadRequestException((e as Error).message); }
    let added = 0, changed = 0;
    const seen: string[] = [];
    for (const [network, list] of Object.entries(live)) {
      for (const b of list) {
        if (b.price == null || !/^[A-Za-z0-9_.-]{1,80}$/.test(b.code)) continue;
        seen.push(b.code);
        const [r] = await this.q(
          `insert into public.data_bundles (provider, network, code, name, price_ngn, validity, provider_price_ngn, listed, checked_at, updated_by)
           values ($1, $2, $3, $4, $5, $6, $5, true, now(), $7)
           on conflict (provider, code) do update set provider_price_ngn = excluded.provider_price_ngn, listed = true, checked_at = now()
           returning (xmax = 0) as inserted, price_ngn`, [d.provider, network, b.code, b.name.slice(0, 120), b.price, b.validity?.slice(0, 40) ?? null, s.sid]);
        if (r.inserted) added++; else if (Number(r.price_ngn) !== b.price) changed++;
      }
    }
    const gone = await this.q(
      `update public.data_bundles set listed = false, checked_at = now() where provider = $1 and not (code = any($2)) and listed is distinct from false returning id`,
      [d.provider, seen]);
    await audit(this.q, s, 'data_bundles.import', 'data_bundle', null, { provider: d.provider, added, priceChanged: changed, noLongerListed: gone.length });
    return { added, priceChanged: changed, noLongerListed: gone.length, ...(await this.bundles()) };
  }

  @Post('data-bundles/use-provider-prices') @HttpCode(200) @Platform('owner', 'staff')
  @ApiOperation({ summary: "Set prices to the provider's current ones (all that differ, or the ones given)" })
  async usePrices(@CurrentStaff() s: PlatformUser, @Body() d: PricesDto) {
    const rows = await this.q(
      `update public.data_bundles set price_ngn = provider_price_ngn, updated_at = now(), updated_by = $2
        where provider_price_ngn is not null and price_ngn <> provider_price_ngn and ($1::uuid[] is null or id = any($1::uuid[]))
        returning code, price_ngn`, [d.ids?.length ? d.ids : null, s.sid]);
    await audit(this.q, s, 'data_bundles.prices', 'data_bundle', null, { updated: rows.map((r: any) => `${r.code}=${r.price_ngn}`).slice(0, 100) });
    return { updated: rows.length, ...(await this.bundles()) };
  }

  @Get('topup-tests')
  @ApiOperation({ summary: 'The last top-ups sent from the Console to typed-in numbers' })
  tests() {
    return this.q(`select t.*, s.full_name as sent_by from public.topup_tests t left join public.platform_staff s on s.id = t.staff_id
                    order by t.created_at desc limit 50`);
  }

  @Post('topup-tests') @HttpCode(200) @Platform('owner', 'staff')
  @ApiOperation({ summary: `Send airtime or data to up to ${MAX_NUMBERS} typed-in numbers (real money; logged)` })
  async sendTest(@CurrentStaff() s: PlatformUser, @Body() d: TestTopupDto) {
    // Every number, its network and what it gets, checked before anything is sent
    const items: { phone: string; network: string; amount: number; bundle: BundleRow | null }[] = [];
    const bundleIds = d.kind === 'data' ? Object.values(d.bundles ?? {}).filter(Boolean) : [];
    if (bundleIds.some((x) => !/^[0-9a-f-]{36}$/i.test(x))) throw new BadRequestException('Unknown bundle');
    const bundles = bundleIds.length ? await this.q(`select * from public.data_bundles where id = any($1::uuid[])`, [bundleIds]) as BundleRow[] : [];
    for (const n of d.numbers) {
      const phone = normaliseNgPhone(n.phone);
      if (!phone) throw new BadRequestException(`${n.phone} is not a Nigerian mobile number`);
      if (items.some((i) => i.phone === phone)) continue;
      const network = n.network ?? guessNetwork(phone);
      if (!network) throw new BadRequestException(`Choose the network for ${n.phone}`);
      if (d.kind === 'airtime') {
        if (!d.amountNgn) throw new BadRequestException('Enter the airtime amount');
        items.push({ phone, network, amount: d.amountNgn, bundle: null });
      } else {
        const b = bundles.find((x) => x.id === d.bundles?.[network] && x.network === network);
        if (!b) throw new BadRequestException(`Choose a ${network.toUpperCase()} bundle for ${n.phone}`);
        items.push({ phone, network, amount: Math.ceil(Number(b.price_ngn)), bundle: b });
      }
    }
    const total = items.reduce((t, i) => t + i.amount, 0);
    if (total > MAX_TOTAL_NGN) throw new BadRequestException(`That is ₦${total.toLocaleString()}; a test send is at most ₦${MAX_TOTAL_NGN.toLocaleString()}`);
    const order = d.provider ? [d.provider] : await providerOrder(this.q, 'topups');
    if (!order.length || !order.every((id) => isConfigured(id, 'topups'))) throw new BadRequestException(d.provider ? 'That provider is not set up on the server' : 'No airtime provider is set up');

    const out = [];
    for (const i of items) {
      const [row] = await this.q(
        `insert into public.topup_tests (staff_id, phone, network, kind, amount_ngn, bundle_code, bundle_name, request_id)
         values ($1, $2, $3, $4, $5, $6, $7, '') returning id`, [s.sid, i.phone, i.network, d.kind, i.amount, i.bundle?.code ?? null, i.bundle?.name ?? null]);
      const ref = vtRequestId(`tt${row.id}`);
      await this.q(`update public.topup_tests set request_id = $2 where id = $1`, [row.id, ref]);
      const r = await tryProviders(order, { id: row.id, kind: d.kind, network: i.network, phone: i.phone, amount_ngn: i.amount }, ref,
        async (provider) => i.bundle && i.bundle.provider === provider ? { code: i.bundle.code, price: Number(i.bundle.price_ngn) } : null);
      const [done] = await this.q(
        `update public.topup_tests set status = $2, provider = $3, provider_ref = $4, cost_ngn = $5, last_error = $6, updated_at = now() where id = $1 returning *`,
        [row.id, r.status, r.provider, r.ref, r.cost, r.error]);
      out.push(done);
    }
    await audit(this.q, s, 'providers.test_topup', 'topup_test', null, {
      kind: d.kind, total, provider: d.provider ?? 'order', results: out.map((r: any) => `${r.phone} ${r.status}${r.provider ? ' ' + r.provider : ''}`) });
    return out;
  }
}
