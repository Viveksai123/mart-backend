import { PickupPointType } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

export class ZoneDto {
  @IsString() @Length(2, 80) name!: string;
  @IsOptional() @IsString() @MaxLength(80) nameTe?: string;
  /** [[lat, lng], ...] – validated by parsePolygon */
  @IsArray() polygon!: number[][];
  @IsOptional() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) priority?: number;
  @IsOptional() @IsBoolean() doorstep?: boolean;
  @IsOptional() @IsString() villageId?: string;
  @IsOptional() @IsString() warehouseId?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

export class WarehouseDto {
  @IsString() @Length(2, 80) name!: string;
  /** Short code shown on orders, e.g. HYD1 */
  @Matches(/^[A-Za-z0-9-]{2,12}$/, { message: 'Code: 2–12 letters/numbers' }) code!: string;
  @Type(() => Number) @IsNumber() latitude!: number;
  @Type(() => Number) @IsNumber() longitude!: number;
  @IsOptional() @IsString() @MaxLength(200) address?: string;
  @IsOptional() @Matches(/^[6-9]\d{9}$/) phone?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class PickupPointDto {
  @IsString() @Length(2, 80) name!: string;
  @IsOptional() @IsString() @MaxLength(80) nameTe?: string;
  @IsEnum(PickupPointType) type!: PickupPointType;
  @Type(() => Number) @IsNumber() latitude!: number;
  @Type(() => Number) @IsNumber() longitude!: number;
  @IsOptional() @IsInt() @Min(100) @Max(50000) radiusMeters?: number;
  @IsOptional() @IsString() @MaxLength(200) address?: string;
  @IsOptional() @Matches(/^[6-9]\d{9}$/) phone?: string;
  @IsOptional() @IsString() @MaxLength(80) hours?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() zoneId?: string;
}

export class CheckDto {
  @Type(() => Number) @IsNumber() lat!: number;
  @Type(() => Number) @IsNumber() lng!: number;
}
