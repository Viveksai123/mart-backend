import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { SupportController } from './support.controller';

@Module({ imports: [OrdersModule], controllers: [SupportController] })
export class SupportModule {}
