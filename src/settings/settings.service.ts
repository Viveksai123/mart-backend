import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Defaults – admin can override any of these from the dashboard (stored in Setting table) */
export const DEFAULT_SETTINGS: Record<string, string> = {
  upi_id: process.env.UPI_ID || 'familymart@upi',
  upi_payee_name: process.env.UPI_PAYEE_NAME || 'FAMILY MART',
  upi_qr_image: '', // admin-uploaded QR (data:image/...;base64) from their bank / UPI business app
  upi_qr_mode: 'generated', // 'generated' = QR built from UPI ID with amount pre-filled, 'uploaded' = admin's QR image
  delivery_fee: '30',
  free_delivery_above: '500',
  loyalty_points_per_100: '1', // points earned per ₹100 of delivered order
  loyalty_point_value: '1', // ₹ value of 1 point when redeemed
  loyalty_max_redeem_percent: '10', // max % of subtotal payable by points
  support_phone: '',
  store_address: '',
};

const PUBLIC_KEYS = Object.keys(DEFAULT_SETTINGS);

@Injectable()
export class SettingsService {
  constructor(private prisma: PrismaService) {}

  async getAll(): Promise<Record<string, string>> {
    const rows = await this.prisma.setting.findMany();
    const out = { ...DEFAULT_SETTINGS };
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  async getPublic() {
    const all = await this.getAll();
    return Object.fromEntries(PUBLIC_KEYS.map((k) => [k, all[k]]));
  }

  async num(key: string): Promise<number> {
    const all = await this.getAll();
    return Number(all[key] ?? 0);
  }

  private validate(values: Record<string, string>) {
    const img = values.upi_qr_image;
    if (img) {
      if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(img))
        throw new BadRequestException('QR must be a PNG, JPG or WEBP image');
      if (img.length > 1_500_000) throw new BadRequestException('QR image is too large (max ~1 MB)');
    }
    if (values.upi_qr_mode && !['generated', 'uploaded'].includes(values.upi_qr_mode))
      throw new BadRequestException('Invalid QR mode');
    if (values.upi_id && !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(values.upi_id.trim()))
      throw new BadRequestException('Enter a valid UPI ID, e.g. familymart@okaxis');
  }

  async update(values: Record<string, string>) {
    this.validate(values);
    if (values.upi_id) values.upi_id = values.upi_id.trim();
    const entries = Object.entries(values).filter(([k]) => k in DEFAULT_SETTINGS);
    await this.prisma.$transaction(
      entries.map(([key, value]) =>
        this.prisma.setting.upsert({ where: { key }, create: { key, value: String(value) }, update: { value: String(value) } }),
      ),
    );
    return this.getAll();
  }
}
