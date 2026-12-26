import { Injectable, Logger } from '@nestjs/common';
import { DeliveryMethod } from '@prisma/client';
import { randomCode, toNum } from '../common/utils';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const inr = (v: unknown) => '₹' + toNum(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const METHOD: Record<DeliveryMethod, string> = { DOORSTEP: 'Doorstep delivery', COLLECTION: 'Collection point pickup', SHOP_PICKUP: 'Shop pickup' };

export interface InvoiceResult { sent: boolean; invoiceNo: string | null; to?: string; reason?: string }

/**
 * Emails the customer an invoice / receipt. Issued after the UPI payment is verified
 * (or when a cash-on-delivery order is delivered), as the business plan describes.
 */
@Injectable()
export class InvoiceService {
  private log = new Logger('Invoice');

  constructor(private prisma: PrismaService, private mail: MailService, private settings: SettingsService) {}

  private async ensureInvoiceNo(orderId: string): Promise<string> {
    const o = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { invoiceNo: true } });
    if (o.invoiceNo) return o.invoiceNo;
    const d = new Date();
    for (let i = 0; i < 5; i++) {
      const no = `INV-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}-${randomCode(6)}`;
      try {
        await this.prisma.order.update({ where: { id: orderId }, data: { invoiceNo: no } });
        return no;
      } catch {
        /* unique clash – retry */
      }
    }
    throw new Error('Could not allocate invoice number');
  }

  /** Never throws: invoice email problems must not block payment verification or delivery */
  async issueAndSend(orderId: string): Promise<InvoiceResult> {
    try {
      const invoiceNo = await this.ensureInvoiceNo(orderId);
      const o = await this.prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        include: { items: true, user: { select: { email: true, name: true } }, pickupPoint: true, payments: { orderBy: { createdAt: 'desc' }, take: 1 } },
      });
      const to = o.user.email;
      if (!this.mail.configured) return { sent: false, invoiceNo, to, reason: 'Email (SMTP) is not configured on the server' };
      const s = await this.settings.getAll();
      const sent = await this.mail.send(to, `Invoice ${invoiceNo} – Mana Family Mart order ${o.orderNo}`, this.html(o, invoiceNo, s), this.text(o, invoiceNo));
      if (sent) await this.prisma.order.update({ where: { id: orderId }, data: { invoiceSentAt: new Date() } });
      return { sent, invoiceNo, to, reason: sent ? undefined : 'The mail server rejected the message – check SMTP settings' };
    } catch (e) {
      this.log.error(`Invoice for ${orderId} failed: ${(e as Error).message}`);
      return { sent: false, invoiceNo: null, reason: 'Could not create the invoice' };
    }
  }

  /** Short "we received your order" email with payment instructions */
  async sendOrderReceived(orderId: string) {
    if (!this.mail.configured) return;
    try {
      const o = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { user: { select: { email: true } } } });
      const site = process.env.FRONTEND_URL || '';
      const review = o.status === 'PAYMENT_REVIEW';
      await this.mail.send(o.user.email, review ? `Payment received for ${o.orderNo} – under review` : `Order ${o.orderNo} received – Mana Family Mart`, `
        <div style="font-family:Arial,sans-serif;color:#18291f;max-width:560px">
          <h2 style="color:#124d3a;margin:0 0 8px">Thank you, ${esc(o.customerName)}!</h2>
          <p>${review ? 'Payment request' : 'Order'} <b>${esc(o.orderNo)}</b> for <b>${inr(o.total)}</b>.</p>
          ${review ? '<p>We received your UPI payment details (UTR and screenshot). Our accounts team checks every payment. Once it is approved your order is confirmed and we email your invoice.</p>' : o.paymentMethod === 'UPI' ? '<p>Please pay by UPI and send the UTR number and screenshot on the order page.</p>' : '<p>You will receive your invoice after delivery.</p>'}
          ${site ? `<p><a href="${esc(site)}/orders/${esc(o.id)}" style="background:#124d3a;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;display:inline-block">View your order</a></p>` : ''}
          <p style="color:#6b7280;font-size:12px">Mana Family Mart · Together we buy. Together we save.</p>
        </div>`);
    } catch (e) {
      this.log.warn(`Order-received email for ${orderId} failed: ${(e as Error).message}`);
    }
  }

  private text(o: { orderNo: string; total: unknown; items: { name: string; qty: number; total: unknown }[] }, invoiceNo: string) {
    return [`Invoice ${invoiceNo} for order ${o.orderNo}`, ...o.items.map((i) => `${i.name} x ${i.qty}: ${inr(i.total)}`), `Total: ${inr(o.total)}`].join('\n');
  }

  private html(
    o: {
      id: string; orderNo: string; createdAt: Date; customerName: string; phone: string; addressLine: string; pincode: string | null;
      subtotal: unknown; discount: unknown; deliveryFee: unknown; total: unknown; paymentMethod: string; deliveryMethod: DeliveryMethod;
      items: { name: string; unit: string; qty: number; price: unknown; total: unknown }[];
      pickupPoint: { name: string; address: string | null } | null; payments: { utr: string | null; verifiedAt: Date | null }[];
    },
    invoiceNo: string,
    s: Record<string, string>,
  ) {
    const pay = o.payments[0];
    const rows = o.items.map((i) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid #eee">${esc(i.name)}<br><span style="color:#6b7280;font-size:12px">${esc(i.unit)}</span></td>
        <td style="padding:8px;border-bottom:1px solid #eee;text-align:center">${i.qty}</td>
        <td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${inr(i.price)}</td>
        <td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${inr(i.total)}</td>
      </tr>`).join('');
    const line = (label: string, v: string, bold = false) =>
      `<tr><td colspan="3" style="padding:6px 8px;text-align:right;${bold ? 'font-weight:bold;font-size:16px' : ''}">${label}</td><td style="padding:6px 8px;text-align:right;${bold ? 'font-weight:bold;font-size:16px' : ''}">${v}</td></tr>`;
    const site = process.env.FRONTEND_URL || '';
    return `
<div style="font-family:Arial,sans-serif;color:#18291f;max-width:640px;margin:auto;border:1px solid #e3efe6;border-radius:14px;overflow:hidden">
  <div style="background:#124d3a;color:#fff;padding:18px 22px">
    <div style="font-size:11px;letter-spacing:3px;color:#ecc77c;font-weight:bold">MANA</div>
    <div style="font-size:22px;font-weight:bold">Family Mart</div>
    <div style="font-size:12px;color:#c5dccc">Together we buy. Together we save.</div>
  </div>
  <div style="padding:20px 22px">
    <h2 style="margin:0 0 4px;color:#124d3a">Invoice / Receipt</h2>
    <table style="width:100%;font-size:13px;margin-bottom:14px"><tr>
      <td style="vertical-align:top">
        <b>Invoice no:</b> ${esc(invoiceNo)}<br><b>Order no:</b> ${esc(o.orderNo)}<br>
        <b>Order date:</b> ${o.createdAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}<br>
        <b>Payment:</b> ${o.paymentMethod === 'UPI' ? `UPI${pay?.utr ? ` (UTR ${esc(pay.utr)})` : ''}` : 'Cash on delivery'}
      </td>
      <td style="vertical-align:top;text-align:right">
        <b>${esc(o.customerName)}</b><br>${esc(o.phone)}<br>${esc(o.addressLine)}${o.pincode ? ` – ${esc(o.pincode)}` : ''}<br>
        <span style="color:#1a5e40">${METHOD[o.deliveryMethod]}${o.pickupPoint ? `: ${esc(o.pickupPoint.name)}` : ''}</span>
      </td>
    </tr></table>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr style="background:#eef5f0;color:#124d3a">
        <th style="padding:8px;text-align:left">Item</th><th style="padding:8px">Qty</th><th style="padding:8px;text-align:right">Price</th><th style="padding:8px;text-align:right">Amount</th>
      </tr></thead>
      <tbody>${rows}</tbody>
      <tfoot>
        ${line('Subtotal', inr(o.subtotal))}
        ${toNum(o.discount) > 0 ? line('Discount', '−' + inr(o.discount)) : ''}
        ${line('Delivery', toNum(o.deliveryFee) > 0 ? inr(o.deliveryFee) : 'Free')}
        ${line('Total paid', inr(o.total), true)}
      </tfoot>
    </table>
    ${site ? `<p style="margin-top:18px"><a href="${esc(site)}/orders/${esc(o.id)}" style="background:#124d3a;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;display:inline-block">View / print this invoice</a></p>` : ''}
    <p style="font-size:12px;color:#6b7280;margin-top:18px">
      Seller: ${esc(s.seller_name || 'Mana Family Mart')}${s.store_address ? ` · ${esc(s.store_address)}` : ''}${s.fssai_number ? ` · FSSAI ${esc(s.fssai_number)}` : ''}<br>
      ${s.support_phone ? `Support: ${esc(s.support_phone)}` : ''}${s.support_email ? ` · ${esc(s.support_email)}` : ''}<br>
      Shopping credits are added after delivery and can be used on future orders only.
    </p>
  </div>
</div>`;
  }
}
