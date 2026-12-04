import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { clientRuntime } from '../common/runtime';

/** The timings and switches the apps follow (set in Rumfa Console → Load and health) */
@ApiTags('Context')
@ApiBearerAuth()
@Controller()
export class RuntimeController {
  @Get('runtime')
  @ApiOperation({ summary: 'How often to refresh, and which features are on (the apps re-read it when told it changed)' })
  get() { return clientRuntime(); }
}
