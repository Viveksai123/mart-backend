import { Body, Controller, Get, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { OrderStatus, PaymentStatus, Role } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { AddOrderItemDto, CreateOrderDto, SubmitPaymentDto, UpdateStatusDto, VerifyPaymentDto } from './orders.dto';
import { OrdersService } from './orders.service';

@Controller('orders')
export class OrdersController {
  constructor(private orders: OrdersService) {}

  @Post()
  create(@CurrentUser() u: AuthUser, @Body() dto: CreateOrderDto) {
    return this.orders.create(u, dto);
  }

  /** Exact amount to pay (validates cart, stock, zone, coupon) – shown before the customer pays */
  @Post('quote')
  quote(@CurrentUser() u: AuthUser, @Body() dto: CreateOrderDto) {
    return this.orders.quote(u, dto);
  }

  /** Payment screenshot (private) */
  @Get(':id/payment-proof')
  async proof(@CurrentUser() u: AuthUser, @Param('id') id: string, @Res() res: Response) {
    const p = await this.orders.proof(u, id);
    res.set({ 'Content-Type': p.mime, 'Content-Length': String(p.size), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' });
    res.end(p.data);
  }

  /** My own orders as a customer */
  @Get('mine')
  mine(@CurrentUser() u: AuthUser) {
    return this.orders.list(u, { mine: true });
  }

  /** Orders visible to my role (admin: all, coordinators: region, associate: created/referred) */
  @Get()
  list(
    @CurrentUser() u: AuthUser,
    @Query('status') status?: OrderStatus,
    @Query('paymentStatus') paymentStatus?: PaymentStatus,
    @Query('q') q?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.orders.list(u, { status, paymentStatus, q, warehouseId, page, pageSize });
  }

  @Get(':id')
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.orders.get(u, id);
  }

  @Post(':id/payment')
  submitPayment(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: SubmitPaymentDto) {
    return this.orders.submitPayment(u, id, dto.utr, dto.screenshot);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.orders.cancelByCustomer(u, id);
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Post(':id/verify-payment')
  verify(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: VerifyPaymentDto) {
    return this.orders.verifyPayment(u, id, dto.approve, dto.note);
  }

  @Roles(Role.WAREHOUSE_MANAGER, Role.ACCOUNTS_MANAGER)
  @Post(':id/items')
  addItem(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: AddOrderItemDto) {
    return this.orders.addItem(u, id, dto.productId, dto.qty, dto.note);
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Post(':id/invoice')
  resendInvoice(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.orders.resendInvoice(u, id);
  }

  @Roles(Role.WAREHOUSE_MANAGER, Role.ACCOUNTS_MANAGER)
  @Patch(':id/status')
  status(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: UpdateStatusDto) {
    return this.orders.updateStatus(u, id, dto.status, dto.note);
  }
}
