import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { ExportsController } from './exports.controller';
import { ReportsController } from './reports.controller';

@Module({ imports: [OrdersModule], controllers: [ReportsController, ExportsController] })
export class ReportsModule {}
