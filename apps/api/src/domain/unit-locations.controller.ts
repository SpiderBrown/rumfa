// Where a polling unit really is, for directions: pinned by its agent, confirmed (or set) by a coordinator above it.
// INEC's list has a position for few units; a map search by name often finds the wrong school. Used for directions
// only: the check-in area check never uses an agent's own pin.
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { metres } from '../shared';
import { ROOM } from './roles';
import { inScope, mapScope } from './map.controller';

/** A pin must be this precise (metres): a weak fix can be a street or two away */
export const PIN_ACCURACY_M = 50;
/** A coordinator's own pin this far from the agent's is shown as a disagreement */
const DIFFERS_M = 300;

class PinDto {
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) accuracy?: number;
  @ApiPropertyOptional({ description: 'What people can say on a call: "Agalawa Primary School, beside the central mosque"' })
  @IsOptional() @IsString() @MaxLength(200) landmark?: string;
}

export type UnitLocationStatus = 'none' | 'official' | 'agent' | 'confirmed';
export interface UnitLocation {
  status: UnitLocationStatus; lat: number | null; lng: number | null; accuracy_m: number | null; landmark: string | null;
  set_by: string | null; set_role: string | null; set_at: string | null; confirmed_by: string | null; confirmed_at: string | null; differs_m: number | null;
}

/** The SQL that gives a unit's location for directions (tenant $t, unit column pu): confirmed or pinned, else INEC's */
export const unitLocationSql = (t: string, pu: string) => `left join public.unit_locations ul on ul.tenant_id = ${t} and ul.pu_code = ${pu}`;
export const UNIT_LOC_COLS = `coalesce(ul.lat, pu.lat) as pu_lat, coalesce(ul.lng, pu.lng) as pu_lng, ul.landmark as pu_landmark,
  case when ul.lat is not null and ul.confirmed_at is not null then 'confirmed' when ul.lat is not null then 'agent'
       when pu.lat is not null then 'official' else 'none' end as pu_loc`;

/** The unit's location as the apps show it */
export async function readUnitLocation(db: Db, tid: string, pu: string): Promise<UnitLocation> {
  const [r] = await db.system(
    `select ${UNIT_LOC_COLS}, ul.accuracy_m, sb.full_name as set_by, ul.set_role, ul.set_at, cb.full_name as confirmed_by, ul.confirmed_at, ul.differs_m
       from public.polling_units pu ${unitLocationSql('$1', 'pu.code')}
       left join public.volunteers sb on sb.id = ul.set_by left join public.volunteers cb on cb.id = ul.confirmed_by
      where pu.code = $2`, [tid, pu]);
  if (!r) throw new NotFoundException('Unknown polling unit');
  return { status: r.pu_loc, lat: r.pu_lat, lng: r.pu_lng, accuracy_m: r.pu_loc === 'official' ? null : r.accuracy_m, landmark: r.pu_landmark,
    set_by: r.set_by ?? null, set_role: r.set_role ?? null, set_at: r.set_at ?? null, confirmed_by: r.confirmed_by ?? null, confirmed_at: r.confirmed_at ?? null,
    differs_m: r.differs_m ?? null };
}


@ApiTags('Polling units')
@ApiBearerAuth()
@Controller('units')
export class UnitLocationsController {
  constructor(private readonly db: Db) {}

  @Get(':pu/location') @Roles('agent', 'volunteer', 'coordinator', ...ROOM)
  @ApiOperation({ summary: "Where the unit is: confirmed, pinned by its agent, INEC's, or not known yet" })
  async get(@CurrentUser() u: AuthUser, @Param('pu') pu: string) {
    this.mayRead(u, pu);
    return this.read(u.tid, pu);
  }

  @Put(':pu/location') @Roles('agent', 'volunteer', 'coordinator', ...ROOM)
  @ApiOperation({ summary: "Pin the unit from where I stand (its agent; a coordinator above it, which confirms it), or change the landmark" })
  async pin(@CurrentUser() u: AuthUser, @Param('pu') pu: string, @Body() d: PinDto) {
    const role = this.writer(u, pu);
    const [cur] = await this.db.system(`select * from public.unit_locations where tenant_id = $1 and pu_code = $2`, [u.tid, pu]);
    const landmark = d.landmark === undefined ? undefined : d.landmark.trim() || null;
    const hasPoint = d.lat != null && d.lng != null;
    if ((d.lat == null) !== (d.lng == null)) throw new BadRequestException('Send both lat and lng');
    if (!hasPoint && landmark === undefined) throw new BadRequestException('Nothing to save');
    if (role === 'agent' && cur?.confirmed_at && hasPoint) throw new ConflictException('Your coordinator has confirmed where the unit is. Ask them to change it.');
    if (hasPoint && (d.accuracy == null || d.accuracy > PIN_ACCURACY_M)) {
      throw new BadRequestException(`Location not precise enough (${d.accuracy == null ? 'unknown' : Math.round(d.accuracy) + ' m'}). Stand outside, wait a moment, and try again.`);
    }
    if (!hasPoint) {
      // landmark only: the agent until it is confirmed, a coordinator any time
      if (role === 'agent' && cur?.confirmed_at) throw new ConflictException('Your coordinator has confirmed where the unit is. Ask them to change it.');
      await this.db.system(
        `insert into public.unit_locations (tenant_id, pu_code, landmark) values ($1, $2, $3)
         on conflict (tenant_id, pu_code) do update set landmark = excluded.landmark, updated_at = now()`, [u.tid, pu, landmark]);
      return this.read(u.tid, pu);
    }
    const byCoordinator = role !== 'agent';
    // A coordinator's own pin far from the agent's: kept as a disagreement to look at
    const differs = byCoordinator && cur?.lat != null && cur.set_role === 'agent'
      ? (() => { const m = Math.round(metres({ lat: cur.lat, lng: cur.lng }, { lat: d.lat!, lng: d.lng! })); return m > DIFFERS_M ? m : null; })() : null;
    await this.db.system(
      `insert into public.unit_locations as l (tenant_id, pu_code, lat, lng, accuracy_m, landmark, set_by, set_role, set_at, confirmed_by, confirmed_at, differs_m)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, case when $9::uuid is null then null else now() end, $10)
       on conflict (tenant_id, pu_code) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m,
         landmark = coalesce($6, l.landmark), set_by = excluded.set_by, set_role = excluded.set_role, set_at = now(),
         confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at, differs_m = excluded.differs_m, updated_at = now()`,
      [u.tid, pu, d.lat, d.lng, Math.round(d.accuracy!), landmark ?? null, u.mid, role, byCoordinator ? u.mid : null, differs]);
    return this.read(u.tid, pu);
  }

  @Post(':pu/location/confirm') @HttpCode(200) @Roles('coordinator', ...ROOM)
  @ApiOperation({ summary: "A coordinator above the unit confirms the agent's pin (the agent can no longer move it)" })
  async confirm(@CurrentUser() u: AuthUser, @Param('pu') pu: string) {
    if (this.writer(u, pu) === 'agent') throw new ForbiddenException('Only a coordinator above the unit can confirm it');
    const [r] = await this.db.system(
      `update public.unit_locations set confirmed_by = $3, confirmed_at = now(), updated_at = now()
        where tenant_id = $1 and pu_code = $2 and lat is not null returning pu_code`, [u.tid, pu, u.mid]);
    if (!r) throw new BadRequestException('Nobody has pinned this unit yet');
    return this.read(u.tid, pu);
  }

  read(tid: string, pu: string) { return readUnitLocation(this.db, tid, pu); }

  private valid(pu: string) { if (!/^\d{2}-\d{2}-\d{2}-\d{3}$/.test(pu)) throw new BadRequestException('Unknown polling unit'); }
  private mayRead(u: AuthUser, pu: string) {
    this.valid(pu);
    if (!inScope(mapScope(u), pu)) throw new ForbiddenException('That unit is outside your area');
  }
  /** Who may pin: the unit's own people, or a coordinator / the room above it (which confirms) */
  private writer(u: AuthUser, pu: string): 'agent' | 'coordinator' | 'room' {
    this.valid(pu);
    if (u.level === 'pu') { if (u.area !== pu) throw new ForbiddenException('You can only pin your own polling unit'); return 'agent'; }
    if (!inScope(mapScope(u), pu)) throw new ForbiddenException('That unit is outside your area');
    return ROOM.includes(u.role as never) ? 'room' : 'coordinator';
  }
}
