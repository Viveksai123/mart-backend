import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { DeliveriesController } from './deliveries.controller';

@Module({ imports: [OrdersModule], controllers: [DeliveriesController] })
export class DeliveriesModule {}
