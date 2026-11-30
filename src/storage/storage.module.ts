import { Module } from '@nestjs/common';
import { StorageService } from './storage.service';
import { StorageController } from './storage.controller';
import { AuthModule } from '../auth/auth.module';
import { SystemModule } from '../system/system.module';

@Module({ imports: [AuthModule, SystemModule], providers: [StorageService], controllers: [StorageController], exports: [StorageService] })
export class StorageModule {}
