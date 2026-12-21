import 'dotenv/config';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { corsOrigins, validateEnv } from './config/env';

async function bootstrap() {
  validateEnv();
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule, { bodyParser: false });

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(json({ limit: '2mb' }));
  app.use(urlencoded({ extended: true, limit: '2mb' }));
  app.setGlobalPrefix('api');

  // CORS: FRONTEND_URL = comma-separated list, wildcards allowed (https://*.vercel.app)
  const allowed = corsOrigins();
  app.enableCors({
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      // no Origin header = server-to-server / curl / health checks
      if (!origin) return cb(null, true);
      const ok = allowed.some((a) => (typeof a === 'string' ? a === origin : a.test(origin)));
      if (!ok) logger.warn(`CORS blocked origin ${origin} – add it to FRONTEND_URL`);
      cb(null, ok);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
  });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.enableShutdownHooks();

  const port = Number(process.env.PORT) || 4000;
  await app.listen(port, '0.0.0.0');
  logger.log(`FAMILY MART API listening on port ${port} (prefix /api)`);
  logger.log(`CORS origins: ${allowed.map(String).join(', ')}`);
}

bootstrap().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(`\n❌ ${e.message}\n`);
  process.exit(1);
});
