import { DeliveryMethod, OrderStatus, PaymentMethod } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMinSize, IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

export class OrderItemInput {
  @IsString() productId!: string;
  @IsInt() @Min(1) @Max(100) qty!: number;
}

export class CreateOrderDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => OrderItemInput) items!: OrderItemInput[];
  @IsEnum(PaymentMethod) paymentMethod!: PaymentMethod;
  @IsString() @Length(2, 80) customerName!: string;
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' }) phone!: string;
  @IsString() @Length(5, 300) addressLine!: string;
  @IsOptional() @Matches(/^\d{6}$/, { message: 'Pincode must be 6 digits' }) pincode?: string;
  @IsOptional() @IsString() villageId?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
  @IsOptional() @IsString() couponCode?: string;
  @IsOptional() @IsInt() @Min(0) pointsToUse?: number;
  /** Sales associate / coordinator placing the order on behalf of a customer */
  @IsOptional() @IsString() customerId?: string;
  @IsOptional() @IsString() groupOrderId?: string;
  @IsOptional() @IsEnum(DeliveryMethod) deliveryMethod?: DeliveryMethod;
  /** Required for collection point / shop pickup */
  @IsOptional() @IsString() pickupPointId?: string;
  /** Delivery location pinned on the map – mandatory */
  @Type(() => Number) @IsNumber({}, { message: 'Please set your delivery location on the map' }) @Min(-90) @Max(90) latitude!: number;
  @Type(() => Number) @IsNumber({}, { message: 'Please set your delivery location on the map' }) @Min(-180) @Max(180) longitude!: number;
}

/** Admin adds an extra item to an order that is not yet paid / packed */
export class AddOrderItemDto {
  @IsString() productId!: string;
  @IsInt() @Min(1) @Max(100) qty!: number;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}

export class SubmitPaymentDto {
  @Matches(/^[A-Za-z0-9]{8,30}$/, { message: 'Enter the 12-digit UPI reference (UTR) number from your payment app' }) utr!: string;
}

export class VerifyPaymentDto {
  @IsBoolean() approve!: boolean;
  @IsOptional() @IsString() note?: string;
}

export class UpdateStatusDto {
  @IsEnum(OrderStatus) status!: OrderStatus;
  @IsOptional() @IsString() note?: string;
}
