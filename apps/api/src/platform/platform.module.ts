import { PlatformContactsController } from './platform-contacts.controller';
import { PlatformIrevController } from './platform-irev.controller';
import { PlatformJobsController } from './platform-jobs.controller';
import { PlatformProvidersController } from './platform-providers.controller';
import { PlatformLoadController } from './platform-load.controller';
import { PlatformTopupsController } from './platform-topups.controller';
import { Module } from '@nestjs/common';
import { PlatformDayController } from './platform-day.controller';
import { AuthModule } from '../auth/auth.module';
import { PlatformAuthController } from './platform-auth.controller';
import { PlatformClientsController } from './platform-clients.controller';
import { PartyLogoController, PlatformDataController } from './platform-data.controller';
import { PlatformJobs, PlatformPlacesController } from './platform-places.controller';

/** The Rumfa Console's API (/platform/...): Rumfa staff only, separate from every client's data access. */
@Module({
  imports: [AuthModule],
  controllers: [PlatformDayController, PlatformAuthController, PlatformClientsController, PlatformDataController, PartyLogoController, PlatformPlacesController, PlatformContactsController, PlatformIrevController, PlatformJobsController, PlatformProvidersController, PlatformTopupsController, PlatformLoadController],
  providers: [PlatformJobs],
})
export class PlatformModule {}
