import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator';
import { Db } from '../database/db.service';
import { CurrentStaff, Platform } from '../auth/decorators';
import type { PlatformUser } from '../auth/auth.types';
import { audit } from './audit';
import { type Effort, type OcrModel, OCR_MODELS, estimateCost, isOcrModel } from '../worker/ocr/cost';

const AREA = /^(NG|\d{2}(-\d{2}){0,2})$/;
/** Staff can start bulk reads up to this (naira, top of the estimate); above it only the owner can */
export const STAFF_BATCH_LIMIT_NGN = 50_000;

class BatchDto {
  @ApiProperty() @IsUUID() electionId: string;
  @ApiProperty({ description: 'NG, a state, an LGA or a ward' }) @IsString() @Matches(AREA) areaCode: string;
  @ApiProperty({ enum: ['accuracy', 'baseline'], description: 'accuracy: report only; baseline: a past election, figures saved' }) @IsIn(['accuracy', 'baseline']) purpose: 'accuracy' | 'baseline';
  @ApiProperty({ enum: Object.keys(OCR_MODELS) }) @IsIn(Object.keys(OCR_MODELS)) model: OcrModel;
  @ApiPropertyOptional({ enum: ['low', 'medium', 'high'] }) @IsOptional() @IsIn(['low', 'medium', 'high']) effort?: Effort;
  @ApiPropertyOptional({ description: 'At most this many sheets (a sample, chosen at random)' }) @IsOptional() @IsInt() @Min(1) @Max(20000) maxSheets?: number;
  @ApiProperty({ description: 'The top of the estimate the person accepted, in naira: refused if the estimate is now higher' }) @IsInt() @Min(0) acceptNgn: number;
}

class JobDto {
  @ApiProperty() @IsUUID() electionId: string;
  @ApiProperty({ enum: ['baseline', 'live', 'ocr', 'recheck'] }) @IsIn(['baseline', 'live', 'ocr', 'recheck']) jobType: string;
  @ApiProperty({ description: 'NG, a state (19), an LGA (19-28) or a ward (19-28-02)' }) @IsString() @Matches(/^(NG|\d{2}(-\d{2}){0,2})$/) areaCode: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoRecheck?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(5) @Max(720) intervalMin?: number;
  @ApiPropertyOptional({ enum: ['file', 'link'] }) @IsOptional() @IsIn(['file', 'link']) keep?: 'file' | 'link';
}
class StatusDto { @ApiProperty({ enum: ['queued', 'paused', 'cancelled'] }) @IsIn(['queued', 'paused', 'cancelled']) status: string; }
class WatchDto {
  @ApiProperty() @IsUUID() electionId: string;
  @ApiProperty({ description: 'false stops the watcher' }) @IsBoolean() on: boolean;
  @ApiPropertyOptional({ description: 'Minutes between passes (each pass goes through every ward in the area at INEC\'s pace)' }) @IsOptional() @IsInt() @Min(10) @Max(720) intervalMin?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @Matches(/^(NG|\d{2}(-\d{2}){0,2})$/) areaCode?: string;
}
const effortOf = (e?: string): Effort => (e === 'low' || e === 'high' ? e : 'medium');
const levelOf = (code: string) => (code === 'NG' ? 'national' : code.length === 2 ? 'state' : code.length === 5 ? 'lga' : 'ward');

/**
 * Rumfa Console: IReV for every election. Fetch result sheets by area (keep the file, or only INEC's link), follow
 * the jobs, and keep one watcher per election that rechecks IReV at a gentle pace and saves links to new sheets.
 */
@ApiTags('Rumfa Console: IReV')
@ApiBearerAuth()
@Controller('platform/irev')
@Platform()
export class PlatformIrevController {
  constructor(private readonly db: Db) {}
  private q = (sql: string, p?: unknown[]) => this.db.system(sql, p);

  /** Elections with IReV progress and their watcher */
  @Get('elections')
  elections() {
    return this.db.system(
      `select e.id, e.name, e.election_type, to_char(e.election_date, 'YYYY-MM-DD') as election_date, e.irev_election_id, e.status, e.scope_state_code,
              (select count(*) from public.irev_availability a where a.election_id = e.id and a.status in ('on_irev','downloaded','replaced'))::int as on_irev,
              (select count(*) from public.irev_availability a where a.election_id = e.id and a.storage_path is not null)::int as stored,
              (select count(*) from public.irev_availability a where a.election_id = e.id and a.storage_path is null and a.sheet_url is not null)::int as linked,
              (select count(*) from public.irev_availability a where a.election_id = e.id and a.ocr_status = 'needs_review')::int as review,
              (select max(a.last_checked_at) from public.irev_availability a where a.election_id = e.id) as last_checked_at,
              (select row_to_json(j) from (select id, status, interval_min, area_code, next_run_at, error, counts from public.irev_fetch_jobs
                 where election_id = e.id and watcher and status in ('queued','running','paused') limit 1) j) as watcher
         from public.elections e order by e.election_date desc, e.name`);
  }

  /** Progress by area for one election, one level down from `parent` */
  @Get('summary')
  summary(@Query('election', ParseUUIDPipe) e: string, @Query('parent') parent = 'NG') {
    if (!/^(NG|\d{2}(-\d{2}){0,2})$/.test(parent)) throw new BadRequestException('Give NG, a state, an LGA or a ward');
    return this.db.system(`select * from public.svc_irev_area_summary($1, $2)`, [e, parent]);
  }

  @Get('jobs')
  jobs(@Query('election', ParseUUIDPipe) e: string) {
    return this.db.system(
      `select j.*, coalesce(ps.full_name, v.full_name) as requested_by_name, t.name as client_name
         from public.irev_fetch_jobs j left join public.platform_staff ps on ps.id = j.requested_by_staff
         left join public.volunteers v on v.id = j.requested_by left join public.tenants t on t.id = j.tenant_id
        where j.election_id = $1 order by j.created_at desc limit 300`, [e]);
  }

  @Post('jobs') @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Fetch sheets for an area (keep the file, or only the link)' })
  async addJob(@CurrentStaff() s: PlatformUser, @Body() d: JobDto) {
    await this.withIrevId(d.electionId);
    const [row] = await this.db.system(
      `insert into public.irev_fetch_jobs (election_id, job_type, area_level, area_code, auto_recheck, interval_min, keep, requested_by_staff)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
      [d.electionId, d.jobType, levelOf(d.areaCode), d.areaCode, d.autoRecheck ?? false, d.intervalMin ?? 10, d.keep ?? 'link', s.sid]);
    await audit(this.q, s, 'irev.job', 'election', d.electionId, d as any);
    return row;
  }

  @Patch('jobs/:id') @Platform('owner', 'staff')
  async jobStatus(@CurrentStaff() s: PlatformUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: StatusDto) {
    const [row] = await this.db.system(
      `update public.irev_fetch_jobs set status = $2, error = case when $2 = 'queued' then null else error end,
              finished_at = case when $2 = 'cancelled' then now() else finished_at end where id = $1 returning *`, [id, d.status]);
    if (!row) throw new NotFoundException('Job not found');
    await audit(this.q, s, `irev.job.${d.status}`, 'irev_job', id);
    return row;
  }

  /** Starts, changes or stops the election's watcher: a links-only live job that rechecks by itself */
  @Post('watch') @Platform('owner', 'staff')
  @ApiOperation({ summary: "Keep checking IReV for an election at a gentle interval, saving links to new or replaced sheets" })
  async watch(@CurrentStaff() s: PlatformUser, @Body() d: WatchDto) {
    const e = await this.withIrevId(d.electionId);
    const area = d.areaCode ?? e.scope_state_code ?? 'NG';
    const result = await this.db.systemTx(async (q) => {
      await q(`update public.irev_fetch_jobs set status = 'cancelled', finished_at = now()
                where election_id = $1 and watcher and status in ('queued','running','paused')`, [d.electionId]);
      if (!d.on) return null;
      const [row] = await q(
        `insert into public.irev_fetch_jobs (election_id, job_type, area_level, area_code, auto_recheck, interval_min, keep, watcher, requested_by_staff)
         values ($1, 'live', $2, $3, true, $4, 'link', true, $5) returning *`,
        [d.electionId, levelOf(area), area, d.intervalMin ?? 20, s.sid]);
      return row;
    });
    await audit(this.q, s, d.on ? 'irev.watch' : 'irev.unwatch', 'election', d.electionId, { area, intervalMin: d.intervalMin ?? 20 });
    return result ?? { status: 'stopped' };
  }

  // ---- Bulk reading at half price (Anthropic's Batch API) -------------------------------------------------------
  /** What a bulk read of an area would take and cost, before anything is spent */
  @Get('batch/estimate')
  @ApiOperation({ summary: 'Sheets a bulk read would take in an area, and its estimated cost in naira' })
  async batchEstimate(@Query('election', ParseUUIDPipe) e: string, @Query('area') area: string, @Query('purpose') purpose: string,
                      @Query('model') model: string, @Query('effort') effort?: string, @Query('max') max?: string) {
    return this.estimate(e, area, purpose, model, effortOf(effort), max ? Number(max) : undefined);
  }

  private async estimate(e: string, area: string, purpose: string, model: string, effort: Effort, max?: number) {
    if (!AREA.test(area ?? '')) throw new BadRequestException('Give NG, a state, an LGA or a ward');
    if (purpose !== 'accuracy' && purpose !== 'baseline') throw new BadRequestException('Purpose is accuracy or baseline');
    if (!isOcrModel(model)) throw new BadRequestException('Unknown model');
    const [el] = await this.db.system(`select id, name, status from public.elections where id = $1`, [e]);
    if (!el) throw new NotFoundException('Election not found');
    const [c] = await this.db.system(
      `select (select count(*) from public.polling_units p where $2 = 'NG' or p.code = $2 or p.code like $2 || '-%')::int as units,
              (select count(*) from public.irev_availability a where a.election_id = $1 and a.status in ('on_irev','downloaded','replaced')
                  and (a.storage_path is not null or a.sheet_url is not null) and ($2 = 'NG' or a.pu_code = $2 or a.pu_code like $2 || '-%'))::int as available,
              (select count(*) from app.batch_sheets($1, $2, $3))::int as to_read,
              (select count(*) from app.batch_sheets($1, $2, $3) b join public.irev_sheet_results r
                  on r.election_id = $1 and r.pu_code = b.pu_code and r.ocr_status = 'confirmed')::int as with_truth,
              coalesce((select name from public.wards where code = $2), (select name from public.lgas where code = $2),
                       (select name from public.states where code = $2), case when $2 = 'NG' then 'Nigeria' end) as area_name`,
      [e, area, purpose]);
    const sheets = Math.min(c.to_read, max ?? c.to_read);
    return {
      election: { id: el.id, name: el.name, status: el.status }, area, area_name: c.area_name, purpose, units: c.units,
      available: c.available, already_read: purpose === 'baseline' ? c.available - c.to_read : 0,
      not_fetched: Math.max(0, c.units - c.available), sheets, with_truth: c.with_truth,
      estimate: estimateCost(sheets, model, effort, true),
      // what the same reads would cost one at a time, for comparison
      live_estimate: estimateCost(sheets, model, effort, false),
      staff_limit_ngn: STAFF_BATCH_LIMIT_NGN,
      in_progress: ['live', 'collation'].includes(el.status),
    };
  }

  /** A ward or LGA picked at random among those with sheets, for an accuracy test */
  @Get('batch/random-area')
  async randomArea(@Query('election', ParseUUIDPipe) e: string, @Query('level') level: string, @Query('within') within = 'NG') {
    const len = level === 'lga' ? 5 : 8;
    if (!AREA.test(within)) throw new BadRequestException('Give NG, a state or an LGA');
    const [r] = await this.db.system(
      `select left(a.pu_code, $2) as code, count(*)::int as sheets from public.irev_availability a
        where a.election_id = $1 and a.status in ('on_irev','downloaded','replaced') and (a.storage_path is not null or a.sheet_url is not null)
          and ($3 = 'NG' or a.pu_code like $3 || '-%')
        group by 1 having count(*) >= 5 order by random() limit 1`, [e, len, within]);
    if (!r) throw new BadRequestException('No ward or LGA here has 5 or more sheets from IReV yet. Fetch sheets first.');
    const [n] = await this.db.system(`select coalesce((select name from public.wards where code = $1), (select name from public.lgas where code = $1)) as name`, [r.code]);
    return { area_code: r.code, name: n?.name ?? r.code, sheets: r.sheets };
  }

  @Get('batches')
  batches(@Query('election', ParseUUIDPipe) e: string) {
    return this.db.system(
      `select b.id, b.area_code, coalesce(w.name, l.name, s.name, b.area_code) as area_name, b.purpose, b.model, b.effort, b.status, b.sheets,
              b.estimate, b.counts, b.usage, b.cost_usd, b.error, b.created_at, b.submitted_at, b.finished_at, ps.full_name as requested_by_name
         from public.ocr_batch_runs b left join public.platform_staff ps on ps.id = b.requested_by_staff
         left join public.wards w on w.code = b.area_code left join public.lgas l on l.code = b.area_code left join public.states s on s.code = b.area_code
        where b.election_id = $1 order by b.created_at desc limit 100`, [e]);
  }

  /** The sheets of a run: what each reading found, and how it compares with figures a person confirmed */
  @Get('batches/:id/items')
  batchItems(@Param('id', ParseUUIDPipe) id: string) {
    return this.db.system(
      `select i.pu_code, p.name as pu_name, i.status, i.reading->>'reason' as reason, i.reading->'figures' as figures, i.truth, i.truth_diff, i.issues, i.error
         from public.ocr_batch_items i left join public.polling_units p on p.code = i.pu_code
        where i.run_id = $1 order by (i.status = 'read' and cardinality(i.truth_diff) > 0) desc, i.status, i.pu_code`, [id]);
  }

  @Post('batches') @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Read the sheets of an area at half price (answers within 24 hours). Costs money: needs the accepted estimate.' })
  async startBatch(@CurrentStaff() s: PlatformUser, @Body() d: BatchDto) {
    const est = await this.estimate(d.electionId, d.areaCode, d.purpose, d.model, effortOf(d.effort), d.maxSheets);
    if (est.in_progress) throw new BadRequestException('Bulk reads take up to 24 hours, so they are not for an election in progress. Live reading handles it.');
    if (!est.sheets) throw new BadRequestException(est.available ? 'Every sheet here has been read already.' : 'No sheets from IReV here yet. Fetch them first.');
    const top = est.estimate.totalNgn[1];
    if (d.acceptNgn < top) throw new BadRequestException(`The estimate is now up to ₦${top.toLocaleString('en-NG')}. Look at it again before starting.`);
    if (top > STAFF_BATCH_LIMIT_NGN && s.role !== 'owner') {
      throw new BadRequestException(`Over ₦${STAFF_BATCH_LIMIT_NGN.toLocaleString('en-NG')}: only the owner can start this. Choose a smaller area or fewer sheets.`);
    }
    const run = await this.db.systemTx(async (q) => {
      const [r] = await q(
        `insert into public.ocr_batch_runs (election_id, area_code, purpose, model, effort, max_sheets, sheets, estimate, requested_by_staff)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
        [d.electionId, d.areaCode, d.purpose, d.model, effortOf(d.effort), d.maxSheets ?? null, est.sheets, JSON.stringify(est.estimate), s.sid]);
      // The sheets, a random sample when capped; with the figures a person confirmed (the accuracy test compares)
      await q(
        `insert into public.ocr_batch_items (run_id, pu_code, truth)
         select $1, b.pu_code, (select jsonb_build_object('registered', r.registered, 'accredited', r.accredited, 'rejected', r.rejected,
                                   'totalValid', r.total_valid, 'votes', r.votes)
                                  from public.irev_sheet_results r where r.election_id = $2 and r.pu_code = b.pu_code and r.ocr_status = 'confirmed'
                                  order by r.sheet_version desc limit 1)
           from app.batch_sheets($2, $3, $4) b order by random() limit $5`,
        [r.id, d.electionId, d.areaCode, d.purpose, est.sheets]);
      return r;
    });
    await audit(this.q, s, 'irev.batch', 'election', d.electionId,
      { run: run.id, area: d.areaCode, purpose: d.purpose, model: d.model, sheets: est.sheets, estimateNgn: est.estimate.totalNgn });
    return run;
  }

  @Post('batches/:id/cancel') @Platform('owner', 'staff') @HttpCode(200)
  async cancelBatch(@CurrentStaff() s: PlatformUser, @Param('id', ParseUUIDPipe) id: string) {
    const [r] = await this.db.system(
      `update public.ocr_batch_runs set status = 'cancelled', finished_at = now() where id = $1 and status in ('queued', 'preparing', 'submitted') returning id`, [id]);
    if (!r) throw new BadRequestException('This run has already finished');
    await audit(this.q, s, 'irev.batch.cancel', 'ocr_batch_run', id);
    return { cancelled: true };
  }

  private async withIrevId(id: string) {
    const [e] = await this.db.system(`select id, irev_election_id, scope_state_code from public.elections where id = $1`, [id]);
    if (!e) throw new NotFoundException('Election not found');
    if (!e.irev_election_id) throw new BadRequestException("This election has no IReV id yet. Set it under Elections first.");
    return e;
  }
}
