import { Global, Module } from '@nestjs/common';
import { CommissionEngine } from './commission-engine.service';
import { CommissionsController } from './commissions.controller';

@Global()
@Module({ controllers: [CommissionsController], providers: [CommissionEngine], exports: [CommissionEngine] })
export class CommissionsModule {}
