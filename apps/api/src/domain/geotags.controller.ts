// Where reports were made (the phone's location when the agent or coordinator made it) and what each photo says
// about itself (EXIF). Sent by the app after the report itself, so an old app or a phone without location still
// reports as before. Used to pin issues on the map, to learn where each unit really is, and to flag reports made
// from outside the person's LGA, for checking how reliable they are.
import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsNumber, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { metres, pointInGeometry } from '../shared';
import { ROOM } from './roles';
import { inScope, mapScope } from './map.controller';

const KINDS = ['incident', 'incident_details', 'result', 'figures', 'quick', 'live', 'callback', 'message', 'checklist'];
const FIELD = ['agent', 'volunteer', 'coordinator'] as const;

class GeotagDto {
  @ApiProperty({ enum: KINDS }) @IsIn(KINDS) kind: string;
  @ApiProperty() @IsUUID() clientId: string;
  @ApiPropertyOptional() @IsOptional() @Matches(/^\d{2}-\d{2}-\d{2}-\d{3}$/) pu?: string;
  @ApiProperty() @IsNumber() @Min(-90) @Max(90) lat: number;
  @ApiProperty() @IsNumber() @Min(-180) @Max(180) lng: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) accuracy?: number;
  @ApiProperty() @IsISO8601() at: string;
}

class MediaMetaDto {
  @ApiProperty() @IsString() @MaxLength(400) path: string;
  @ApiProperty() @IsString() @MaxLength(30) kind: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() clientId?: string;
  @ApiPropertyOptional({ enum: ['camera', 'gallery', 'live-camera'] }) @IsOptional() @IsIn(['camera', 'gallery', 'live-camera']) source?: string;
  @ApiPropertyOptional() @IsOptional() @IsISO8601() takenAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @ApiPropertyOptional({ enum: ['exif', 'phone'] }) @IsOptional() @IsIn(['exif', 'phone']) locationSource?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) make?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) model?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() width?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() height?: number;
  @ApiPropertyOptional() @IsOptional() @IsObject() exif?: Record<string, unknown>;
}

@ApiTags('Geotags')
@ApiBearerAuth()
@Controller()
export class GeotagsController {
  constructor(private readonly db: Db) {}

  @Post('geotags') @HttpCode(204) @Roles(...FIELD)
  @ApiOperation({ summary: 'Where I was when I made a report (sent after the report; the same report twice keeps the first)' })
  async add(@CurrentUser() u: AuthUser, @Body() d: GeotagDto) {
    const [me] = await this.db.system(`select area_code from public.volunteers where id = $1 and tenant_id = $2`, [u.mid, u.tid]);
    if (!me) throw new BadRequestException('Unknown person');
    const pu: string | null = d.pu ?? (me.area_code?.length === 12 ? me.area_code : null);
    // The LGA the person works in (a state coordinator has none: nothing to check)
    const lga: string | null = me.area_code?.length >= 5 ? me.area_code.slice(0, 5) : null;
    const [shape] = lga ? await this.db.system(`select geometry from public.area_shapes where code = $1`, [lga]) : [];
    const outside = shape?.geometry ? !pointInGeometry(d.lat, d.lng, shape.geometry) : null;
    const [unit] = pu ? await this.db.system(`select lat, lng from public.polling_units where code = $1 and lat is not null`, [pu]) : [];
    const distance = unit ? metres({ lat: d.lat, lng: d.lng }, { lat: Number(unit.lat), lng: Number(unit.lng) }) : null;
    await this.db.system(
      `insert into public.field_geotags (tenant_id, volunteer_id, kind, client_id, pu_code, lat, lng, accuracy_m, captured_at, lga_code, outside_lga, distance_m)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (tenant_id, client_id, kind) do nothing`,
      [u.tid, u.mid, d.kind, d.clientId, pu, d.lat, d.lng, d.accuracy ?? null, d.at, lga, outside, distance]);
  }

  @Post('media/meta') @HttpCode(204) @Roles(...FIELD, ...ROOM)
  @ApiOperation({ summary: "A photo's EXIF data (camera, time, GPS, every readable tag), sent after the photo itself" })
  async meta(@CurrentUser() u: AuthUser, @Body() d: MediaMetaDto) {
    // Only for files uploaded by this organisation (paths start with the organisation id)
    if (!d.path.startsWith(`${u.tid}/`)) throw new BadRequestException('Unknown file');
    await this.db.system(
      `insert into public.media_meta (path, tenant_id, volunteer_id, kind, client_id, taken_at, lat, lng, location_source, make, model, width, height, source, exif)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (path) do nothing`,
      [d.path, u.tid, u.mid, d.kind, d.clientId ?? null, d.takenAt ?? null, d.lat ?? null, d.lng ?? null,
       d.lat != null ? (d.locationSource ?? 'phone') : null, d.make ?? null, d.model ?? null,
       d.width != null ? Math.round(d.width) : null, d.height != null ? Math.round(d.height) : null, d.source ?? null, JSON.stringify(d.exif ?? {})]);
  }

  @Get('geotags/outside') @Roles(...ROOM)
  @ApiOperation({ summary: 'Reports made from outside the LGA the person works in (most recent first)' })
  outside(@CurrentUser() u: AuthUser, @Query('area') areaQ?: string, @Query('hours') hours?: string) {
    const scope = mapScope(u);
    const area = areaQ || scope;
    if (!inScope(scope, area)) throw new BadRequestException('That area is outside yours');
    return this.db.system(
      `select g.id, g.kind, g.client_id, g.pu_code, g.lat, g.lng, g.accuracy_m, g.captured_at, g.lga_code, g.distance_m,
              v.id as volunteer_id, v.full_name, v.role, v.phone, v.area_code, l.name as lga_name
         from public.field_geotags g join public.volunteers v on v.id = g.volunteer_id left join public.lgas l on l.code = g.lga_code
        where g.tenant_id = $1 and g.outside_lga and ($2 = 'NG' or g.lga_code = $2 or g.lga_code like $2 || '-%' or $2 like g.lga_code || '-%')
          and g.received_at > now() - make_interval(hours => $3)
        order by g.received_at desc limit 300`, [u.tid, area, Math.min(Number(hours) || 72, 24 * 30)]);
  }
}
