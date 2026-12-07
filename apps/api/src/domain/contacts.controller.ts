import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { normaliseNgPhone } from '../shared';
import { callFn } from '../common/fn';
import { ROOM } from './roles';
import { withCasePlaces } from './case-places';
import { childLength, inScope, mapScope } from './map.controller';

class ContactDto {
  @ApiProperty() @IsString() @MaxLength(120) agency: string;
  @ApiProperty() @IsString() @MaxLength(120) title: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) person?: string;
  @ApiProperty() @IsString() @MaxLength(20) phone: string;
  @ApiProperty({ enum: ['national', 'state', 'lga', 'ward'] }) @IsIn(['national', 'state', 'lga', 'ward']) level: string;
  @ApiProperty() @IsString() @MaxLength(20) areaCode: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}
class ApproveDto { @ApiProperty() @IsBoolean() approve: boolean; }
class CallResultDto { @ApiProperty() @IsBoolean() ok: boolean; }

@ApiTags('Authority contacts')
@ApiBearerAuth()
@Controller('contacts')
@Roles('coordinator', ...ROOM)
export class ContactsController {
  constructor(private readonly db: Db) {}

  @Get()
  async list(@CurrentUser() u: AuthUser, @Query('area') area?: string, @Query('status') status?: string) {
    // With each one's place by name
    return (await withCasePlaces(this.db, await this.db.asUser(u, (q) => q(
      `select * from public.authority_contacts
        where (tenant_id = $1 or tenant_id is null) -- with the official ones Rumfa keeps for every client
          and ($2::text is null or area_code = $2 or area_code like $2 || '-%')
          and (case when $3::text is null then status <> 'deleted' else status = any(string_to_array($3, ',')) end)
        order by area_code, agency limit 2000`, [u.tid, area || null, status || null])))).map(({ what, ...k }) => k);
  }

  /**
   * Which places have which authority contacts: the sub-areas of an area (states, LGAs or wards) with how many
   * contacts each agency has there (at that level or below), so the places with none stand out.
   */
  @Get('coverage')
  async coverage(@CurrentUser() u: AuthUser, @Query('area') areaQ?: string) {
    const scope = mapScope(u);
    const area = (areaQ || scope).trim();
    if (!/^(NG|\d{2}(-\d{2}){0,2})$/.test(area)) throw new BadRequestException('Unknown area');
    if (!inScope(scope, area)) throw new ForbiddenException('That area is outside yours');
    const len = childLength(area);
    // ($2 is typed in every branch: the states list doesn't use it, and an untyped unused parameter is an error)
    const kids = len === 2 ? `select code, name from public.states where $2::text = 'NG'`
      : len === 5 ? `select code, name from public.lgas where state_code = $2::text`
      : len === 8 ? `select code, name from public.wards where lga_code = $2::text` : null;
    const rows = kids ? await this.db.system(
      `with kids as (${kids})
       select k.code, k.name, coalesce(jsonb_object_agg(c.agency, c.n) filter (where c.agency is not null), '{}'::jsonb) as by_agency,
              coalesce(sum(c.n), 0)::int as total
         from kids k left join (
           select left(area_code, $3) as code, agency, count(*)::int as n from public.authority_contacts
            where (tenant_id = $1 or tenant_id is null) and status not in ('rejected', 'deleted') and length(area_code) >= $3
            group by 1, 2) c on c.code = k.code
        group by k.code, k.name order by k.name`, [u.tid, area, len]) : [];
    // Contacts for the area itself (e.g. the state police command, the LGA's INEC office)
    const [here] = await this.db.system(
      `select coalesce(jsonb_object_agg(agency, n), '{}'::jsonb) as by_agency from (
         select agency, count(*)::int as n from public.authority_contacts
          where (tenant_id = $1 or tenant_id is null) and status not in ('rejected', 'deleted') and area_code = $2 group by 1) x`, [u.tid, area]);
    const childLevel = ({ 2: 'state', 5: 'lga', 8: 'ward' } as Record<number, string>)[len ?? 0] ?? null;
    const [named] = area === 'NG' ? [{ name: 'Nigeria' }] : await this.db.system(
      `select name from public.states where code = $1 union all select name from public.lgas where code = $1 union all select name from public.wards where code = $1`, [area]);
    return { area, name: named?.name ?? area, childLevel, here: here?.by_agency ?? {}, children: rows };
  }

  @Delete(':id') @HttpCode(204)
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.db.asUser(u, (q) => callFn(q, 'delete_authority_contact', { p_contact: id }));
  }

  @Post()
  async add(@CurrentUser() u: AuthUser, @Body() d: ContactDto) {
    const phone = normaliseNgPhone(d.phone) ?? (/^\+?\d{7,15}$/.test(d.phone) ? d.phone : null);
    if (!phone) throw new BadRequestException('Check the phone number');
    return { id: await this.db.asUser(u, (q) => callFn(q, 'add_authority_contact', {
      p_agency: d.agency, p_title: d.title, p_person: d.person ?? null, p_phone: phone, p_level: d.level, p_area: d.areaCode, p_notes: d.notes ?? null,
    })) };
  }

  @Post(':id/approve') @HttpCode(204)
  async approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: ApproveDto) {
    await this.db.asUser(u, (q) => callFn(q, 'approve_contact', { p_contact: id, p_approve: d.approve }));
  }

  @Post(':id/call-result') @HttpCode(204)
  async callResult(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: CallResultDto) {
    await this.db.asUser(u, (q) => callFn(q, 'mark_contact_call', { p_contact: id, p_ok: d.ok }));
  }
}
