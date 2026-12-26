import { Module } from '@nestjs/common';
import { ZonesModule } from '../zones/zones.module';
import { InvoiceService } from './invoice.service';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({ imports: [ZonesModule], controllers: [OrdersController], providers: [OrdersService, InvoiceService], exports: [OrdersService] })
export class OrdersModule {}
