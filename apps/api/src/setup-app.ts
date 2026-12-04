import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import compression from 'compression';
import { DataSource } from 'typeorm';
import { loadGuard } from './common/load';

/** Shared by main.ts and the e2e tests so both run the same pipeline. */
export function setupApp(app: INestApplication): void {
  const config = app.get(ConfigService);
  (app as NestExpressApplication).set('trust proxy', 1);
  // Party logos (up to 2 MB) and voter CSVs from Rumfa Console are bigger than the default 100 KB
  (app as NestExpressApplication).useBodyParser('json', { limit: '10mb' });
  app.use(helmet({ contentSecurityPolicy: false }));
  // Smaller answers on weak connections (lists and summaries shrink 5-10x); tiny answers aren't worth it
  app.use(compression({ threshold: 1024 }));
  // Counts requests for the health screen; while this copy is overloaded, only urgent requests get through (common/load)
  const ds = app.get(DataSource);
  app.use(loadGuard(() => {
    const pool = (ds.driver as any)?.master;
    return pool ? { total: pool.totalCount ?? 0, idle: pool.idleCount ?? 0, waiting: pool.waitingCount ?? 0 } : undefined;
  }));
  const origins = config.get<string[]>('corsOrigins')!;
  app.enableCors({ origin: origins.includes('*') ? true : origins, credentials: false, exposedHeaders: ['Retry-After'] });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  if (config.get('env') !== 'production') {
    const doc = new DocumentBuilder().setTitle('Rumfa API').setVersion('1').addBearerAuth().build();
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, doc));
  }
}
