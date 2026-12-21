import { PartialType } from '@nestjs/mapped-types';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator';

export class CategoryDto {
  @IsString() @Length(2, 60) name!: string;
  @IsOptional() @IsString() nameTe?: string;
  @IsOptional() @IsString() icon?: string;
  @IsOptional() @IsInt() sortOrder?: number;
}

export class ProductDto {
  @IsString() @Length(2, 120) name!: string;
  @IsOptional() @IsString() nameTe?: string;
  @IsOptional() @IsString() description?: string;
  @IsString() categoryId!: string;
  @IsString() @Length(1, 30) unit!: string;
  @Type(() => Number) @IsNumber() @Min(0) mrp!: number;
  @Type(() => Number) @IsNumber() @Min(0) price!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) groupPrice?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) purchasePrice?: number;
  @IsOptional() @IsInt() @Min(0) lowStockThreshold?: number;
  @IsOptional() @IsString() sku?: string;
  @IsOptional() @IsString() barcode?: string;
  @IsOptional() @IsString() imageUrl?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsBoolean() commissionEligible?: boolean;
}

export class UpdateProductDto extends PartialType(ProductDto) {}
