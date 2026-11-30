import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { StorageModule } from './storage/storage.module';
import { BackupModule } from './backup/backup.module';
import { AppController } from './app.controller';
import { SystemModule } from './system/system.module';
import { CommonModule } from './common/common.module';
import { RequestContextMiddleware } from './common/request-context.middleware';
import { HealthController } from './system/health.controller';
import { TerminusModule } from '@nestjs/terminus';
import { VaultbackHealthIndicator } from './system/health.controller';
import { RecoveryModule } from './recovery/recovery.module';
import { AuditInterceptor } from './common/audit.interceptor';
import { MetricsController } from './system/metrics.controller';
import { MetricsService } from './system/metrics.service';

@Module({ imports: [ConfigModule.forRoot({ isGlobal: true, cache: true }), TerminusModule, CommonModule, DatabaseModule, AuthModule, StorageModule, BackupModule, SystemModule, RecoveryModule], controllers: [AppController, HealthController, MetricsController], providers: [VaultbackHealthIndicator, MetricsService, { provide: APP_INTERCEPTOR, useClass: AuditInterceptor }] })
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
