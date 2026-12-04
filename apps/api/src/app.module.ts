import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ApiTags } from '@nestjs/swagger';
import { ThrottlerModule } from '@nestjs/throttler';
import { runtime } from './common/runtime';
import { personOrAddress } from './auth/guards';
import { HttpThrottlerGuard } from './auth/guards';
import { DataSource } from 'typeorm';
import { AuthModule } from './auth/auth.module';
import { Public } from './auth/decorators';
import { CommonModule } from './common/common.module';
import configuration from './config/configuration';
import { DatabaseModule } from './database/database.module';
import { DomainModule } from './domain/domain.module';
import { PlatformModule } from './platform/platform.module';
import { LiveGateway } from './live/live.gateway';

@ApiTags('Health')
@Controller('health')
class HealthController {
  constructor(private readonly ds: DataSource) {}

  @Public() @Get()
  async health() {
    await this.ds.query('select 1');
    return { status: 'ok', time: new Date().toISOString() };
  }
}

@Module({
  imports: [
    // Tests never read .env: it may point at a real database (see test/setup.ts)
    ConfigModule.forRoot({ isGlobal: true, load: [configuration], ignoreEnvFile: process.env.NODE_ENV === 'test' }),
    // Requests per minute per signed-in person (Nigerian networks put thousands of phones behind one internet
    // address, so counting by address would block real agents), plus a much higher ceiling per address. Sign-in and
    // other requests without a token count by address. Both are set in Rumfa Console → Load and health.
    ThrottlerModule.forRoot([
      { name: 'default', ttl: 60_000, limit: () => runtime().personPerMinute, getTracker: personOrAddress },
      { name: 'address', ttl: 60_000, limit: () => runtime().addressPerMinute, getTracker: (req: any) => String(req.ip ?? 'unknown') },
    ]),
    DatabaseModule,
    CommonModule,
    AuthModule,
    DomainModule,
    PlatformModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: HttpThrottlerGuard }, LiveGateway],
})
export class AppModule {}
