import { Role } from '@prisma/client';
import { IsArray, IsBoolean, IsEmail, IsEnum, IsNumber, IsOptional, IsString, Length, Matches, Min } from 'class-validator';

export class AdminUpdateUserDto {
  @IsOptional() @IsEnum(Role) role?: Role;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() districtId?: string | null;
  @IsOptional() @IsString() mandalId?: string | null;
  @IsOptional() @IsString() villageId?: string | null;
  @IsOptional() @IsNumber() @Min(0) monthlyTarget?: number | null;
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @Matches(/^[6-9]\d{9}$/) phone?: string;
  /** Warehouse managers: their warehouse (null = head office) */
  @IsOptional() @IsString() warehouseId?: string | null;
  /** Delivery partners: zones they deliver in (replaces the list) */
  @IsOptional() @IsArray() @IsString({ each: true }) zoneIds?: string[];
}

/** Sales associate / coordinator registers a customer (who can later log in with this Google email) */
export class RegisterCustomerDto {
  @IsEmail() email!: string;
  @IsString() @Length(2, 80) name!: string;
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' }) phone!: string;
  @IsOptional() @IsString() addressLine?: string;
  @IsOptional() @Matches(/^\d{6}$/) pincode?: string;
  @IsOptional() @IsString() villageId?: string;
}
