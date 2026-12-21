import { PartialType } from '@nestjs/mapped-types';
import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { DiscountType, Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsEnum, IsInt, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { PrismaService } from '../prisma/prisma.service';
import { CouponsService } from './coupons.service';

class CouponDto {
  @IsString() @Length(3, 20) code!: string;
  @IsOptional() @IsString() description?: string;
  @IsEnum(DiscountType) discountType!: DiscountType;
  @Type(() => Number) @IsNumber() @Min(0) value!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) minOrder?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) maxDiscount?: number;
  @IsOptional() @IsInt() @Min(1) maxUses?: number;
  @IsOptional() @IsDateString() expiresAt?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class UpdateCouponDto extends PartialType(CouponDto) {}

class ValidateDto {
  @IsString() code!: string;
  @Type(() => Number) @IsNumber() subtotal!: number;
}

@Controller('coupons')
export class CouponsController {
  constructor(private prisma: PrismaService, private coupons: CouponsService, private audit: AuditService) {}

  @Post('validate')
  async validate(@Body() dto: ValidateDto) {
    const { coupon, discount } = await this.coupons.evaluate(dto.code, dto.subtotal);
    return { code: coupon.code, description: coupon.description, discount };
  }

  @Roles(Role.SUPER_ADMIN, Role.ACCOUNTS_MANAGER)
  @Get()
  list() {
    return this.prisma.coupon.findMany({ orderBy: { createdAt: 'desc' } });
  }

  @Roles(Role.SUPER_ADMIN)
  @Post()
  async create(@Body() dto: CouponDto, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.coupon.create({ data: { ...dto, code: dto.code.toUpperCase() } });
    await this.audit.log(u.id, 'CREATE', 'Coupon', c.id, dto);
    return c;
  }

  @Roles(Role.SUPER_ADMIN)
  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateCouponDto, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.coupon.update({ where: { id }, data: { ...dto, code: dto.code?.toUpperCase() } });
    await this.audit.log(u.id, 'UPDATE', 'Coupon', id, dto);
    return c;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete(':id')
  async remove(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    await this.prisma.coupon.update({ where: { id }, data: { isActive: false } });
    await this.audit.log(u.id, 'DEACTIVATE', 'Coupon', id);
    return { ok: true };
  }
}
