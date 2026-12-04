import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ProvidersService } from './providers.service';
import { StorageService } from './storage.service';
import { RuntimeService } from './runtime';

@Global()
@Module({
  imports: [JwtModule.register({})],
  providers: [StorageService, ProvidersService, RuntimeService],
  exports: [StorageService, ProvidersService, RuntimeService],
})
export class CommonModule {}
