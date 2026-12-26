import { Module } from '@nestjs/common';
import { WarehousesController, ZonesController } from './zones.controller';
import { ZonesService } from './zones.service';

@Module({
  controllers: [ZonesController, WarehousesController],
  providers: [ZonesService],
  exports: [ZonesService],
})
export class ZonesModule {}
