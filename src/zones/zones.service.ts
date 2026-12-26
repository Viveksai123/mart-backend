import { SettingsService } from '../settings/settings.service';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DeliveryMethod, PickupPointType } from '@prisma/client';
import { distanceMeters, isValidLatLng, LatLng, parsePolygon, pointInPolygon } from '../common/geo';
import { PrismaService } from '../prisma/prisma.service';
import { PickupPointDto, ZoneDto, WarehouseDto } from './zones.dto';

export type ServiceStatus = 'serviceable' | 'not_serviceable' | 'not_configured';
export type ServiceReason = 'no_zones' | 'outside_zones';

export interface PickupOption {
  id: string; name: string; nameTe: string | null; type: PickupPointType; latitude: number; longitude: number;
  address: string | null; hours: string | null; phone: string | null; distanceMeters: number;
}

export interface Serviceability {
  status: ServiceStatus;
  reason?: ServiceReason;
  zone: { id: string; name: string; nameTe: string | null } | null;
  methods: DeliveryMethod[];
  collectionPoints: PickupOption[];
  shops: PickupOption[];
}

@Injectable()
export class ZonesService {
  constructor(private prisma: PrismaService, private settings: SettingsService) {}

  // ---------- admin CRUD ----------
  listZones() {
    return this.prisma.zone.findMany({
      orderBy: [{ isActive: 'desc' }, { priority: 'desc' }, { name: 'asc' }],
      include: {
        village: { select: { id: true, name: true } },
        warehouse: { select: { id: true, name: true, code: true } },
        partners: { where: { isActive: true }, select: { id: true, name: true, phone: true } },
        _count: { select: { orders: true } },
      },
    });
  }

  async saveZone(dto: ZoneDto, id?: string) {
    const polygon = parsePolygon(dto.polygon);
    if (!polygon) throw new BadRequestException('Draw a zone with at least 3 points on the map');
    const data = {
      name: dto.name.trim(), nameTe: dto.nameTe || null, polygon, color: dto.color || '#2e7d57',
      isActive: dto.isActive ?? true, priority: dto.priority ?? 0, doorstep: dto.doorstep ?? true,
      villageId: dto.villageId || null, warehouseId: dto.warehouseId || null, notes: dto.notes || null,
    };
    if (data.warehouseId && !(await this.prisma.warehouse.findUnique({ where: { id: data.warehouseId } }))) throw new BadRequestException('Warehouse not found');
    if (id) {
      await this.ensureZone(id);
      return this.prisma.zone.update({ where: { id }, data });
    }
    return this.prisma.zone.create({ data });
  }

  async deleteZone(id: string) {
    const z = await this.prisma.zone.findUnique({ where: { id }, include: { _count: { select: { orders: true } } } });
    if (!z) throw new NotFoundException('Zone not found');
    // keep history: zones used by orders are deactivated instead of deleted
    if (z._count.orders > 0) return this.prisma.zone.update({ where: { id }, data: { isActive: false } });
    return this.prisma.zone.delete({ where: { id } });
  }

  // ---------- warehouses ----------
  listWarehouses() {
    return this.prisma.warehouse.findMany({
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      include: {
        zones: { select: { id: true, name: true, color: true, isActive: true } },
        staff: { where: { isActive: true }, select: { id: true, name: true, role: true } },
        _count: { select: { orders: true } },
      },
    });
  }

  async saveWarehouse(dto: WarehouseDto, id?: string) {
    if (!isValidLatLng(dto.latitude, dto.longitude)) throw new BadRequestException('Place the warehouse on the map');
    const data = {
      name: dto.name.trim(), code: dto.code.trim().toUpperCase(), latitude: dto.latitude, longitude: dto.longitude,
      address: dto.address || null, phone: dto.phone || null, isActive: dto.isActive ?? true,
    };
    const clash = await this.prisma.warehouse.findUnique({ where: { code: data.code } });
    if (clash && clash.id !== id) throw new BadRequestException(`Code ${data.code} is already used`);
    if (id) {
      if (!(await this.prisma.warehouse.findUnique({ where: { id } }))) throw new NotFoundException('Warehouse not found');
      return this.prisma.warehouse.update({ where: { id }, data });
    }
    return this.prisma.warehouse.create({ data });
  }

  async deleteWarehouse(id: string) {
    const w = await this.prisma.warehouse.findUnique({ where: { id }, include: { _count: { select: { orders: true } } } });
    if (!w) throw new NotFoundException('Warehouse not found');
    if (w._count.orders > 0) return this.prisma.warehouse.update({ where: { id }, data: { isActive: false } });
    return this.prisma.warehouse.delete({ where: { id } }); // zones / staff are unlinked (SET NULL)
  }

  listPoints() {
    return this.prisma.pickupPoint.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: { zone: { select: { id: true, name: true } } } });
  }

  async savePoint(dto: PickupPointDto, id?: string) {
    if (!isValidLatLng(dto.latitude, dto.longitude)) throw new BadRequestException('Place the point on the map');
    const data = {
      name: dto.name.trim(), nameTe: dto.nameTe || null, type: dto.type, latitude: dto.latitude, longitude: dto.longitude,
      radiusMeters: dto.radiusMeters ?? 5000, address: dto.address || null, phone: dto.phone || null, hours: dto.hours || null,
      isActive: dto.isActive ?? true, zoneId: dto.zoneId || null,
    };
    if (id) {
      if (!(await this.prisma.pickupPoint.findUnique({ where: { id } }))) throw new NotFoundException('Pickup point not found');
      return this.prisma.pickupPoint.update({ where: { id }, data });
    }
    return this.prisma.pickupPoint.create({ data });
  }

  async deletePoint(id: string) {
    const p = await this.prisma.pickupPoint.findUnique({ where: { id }, include: { _count: { select: { orders: true } } } });
    if (!p) throw new NotFoundException('Pickup point not found');
    if (p._count.orders > 0) return this.prisma.pickupPoint.update({ where: { id }, data: { isActive: false } });
    return this.prisma.pickupPoint.delete({ where: { id } });
  }

  /** Public map data: active zones and points (no internal notes) */
  async publicMap() {
    const [zones, points] = await Promise.all([
      this.prisma.zone.findMany({ where: { isActive: true }, select: { id: true, name: true, nameTe: true, polygon: true, color: true, doorstep: true } }),
      this.prisma.pickupPoint.findMany({ where: { isActive: true }, select: { id: true, name: true, nameTe: true, type: true, latitude: true, longitude: true, radiusMeters: true, address: true, hours: true } }),
    ]);
    return { zones, points };
  }

  // ---------- serviceability ----------
  async check(lat: number, lng: number): Promise<Serviceability> {
    if (!isValidLatLng(lat, lng)) throw new BadRequestException('Invalid location');
    const [zones, points] = await Promise.all([
      this.prisma.zone.findMany({ where: { isActive: true }, orderBy: { priority: 'desc' } }),
      this.prisma.pickupPoint.findMany({ where: { isActive: true } }),
    ]);

    const nearby = (type: PickupPointType) => points
      .filter((p) => p.type === type)
      .map((p) => ({ p, d: Math.round(distanceMeters(lat, lng, p.latitude, p.longitude)) }))
      .filter(({ p, d }) => d <= p.radiusMeters)
      .sort((a, b) => a.d - b.d)
      .slice(0, 5)
      .map(({ p, d }): PickupOption => ({ id: p.id, name: p.name, nameTe: p.nameTe, type: p.type, latitude: p.latitude, longitude: p.longitude, address: p.address, hours: p.hours, phone: p.phone, distanceMeters: d }));

    const collectionPoints = nearby(PickupPointType.COLLECTION);
    const shops = nearby(PickupPointType.SHOP);

    // Default: we serve ONLY inside the zones drawn by the admin (setting delivery_zones_only)
    const zonesOnly = (await this.settings.getAll()).delivery_zones_only !== 'false';
    if (zones.length === 0 && (zonesOnly || points.length === 0)) {
      if (zonesOnly) return { status: 'not_serviceable', reason: 'no_zones', zone: null, methods: [], collectionPoints: [], shops: [] };
      return { status: 'not_configured', zone: null, methods: [DeliveryMethod.DOORSTEP, DeliveryMethod.COLLECTION, DeliveryMethod.SHOP_PICKUP], collectionPoints, shops };
    }

    const zone = zones.find((z) => pointInPolygon(lat, lng, z.polygon as unknown as LatLng[])) ?? null;
    if (zonesOnly && !zone) return { status: 'not_serviceable', reason: 'outside_zones', zone: null, methods: [], collectionPoints: [], shops: [] };
    const methods: DeliveryMethod[] = [];
    if (zone?.doorstep) methods.push(DeliveryMethod.DOORSTEP);
    if (collectionPoints.length) methods.push(DeliveryMethod.COLLECTION);
    if (shops.length) methods.push(DeliveryMethod.SHOP_PICKUP);

    return {
      status: methods.length ? 'serviceable' : 'not_serviceable',
      zone: zone ? { id: zone.id, name: zone.name, nameTe: zone.nameTe } : null,
      methods, collectionPoints, shops,
    };
  }

  private async ensureZone(id: string) {
    if (!(await this.prisma.zone.findUnique({ where: { id } }))) throw new NotFoundException('Zone not found');
  }
}
