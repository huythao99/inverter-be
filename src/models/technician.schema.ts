import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** What a technician may do on a device: read only, or also change settings. */
export const TECHNICIAN_LEVELS = ['view', 'control'] as const;
export type TechnicianLevel = (typeof TECHNICIAN_LEVELS)[number];

/**
 * "Kỹ thuật viên" role of an app account: the seller / installer who
 * monitors and services (bảo hành) the devices it sold. Given in the CMS,
 * together with the devices (by id): one way, the customers are not asked.
 */
@Schema({ timestamps: true, collection: 'technicians' })
export class Technician {
  /** Firebase uid of the technician's app account. */
  @Prop({ required: true, unique: true }) uid: string;
  @Prop({ type: String, default: null }) email: string | null;
  /** Shown to customers ("Đại lý Minh Phát"). */
  @Prop({ type: String, default: null }) name: string | null;
  /** Warranty contact shown to customers. */
  @Prop({ type: String, default: null }) phone: string | null;
  /** Most devices this technician may hold. */
  @Prop({ type: Number, default: 500 }) maxDevices: number;
  /** "view" = watch only; "control" = also settings, commands, firmware. */
  @Prop({ type: String, enum: TECHNICIAN_LEVELS, default: 'control' })
  level: TechnicianLevel;
  /** Off = suspended: none of its devices can be opened. */
  @Prop({ type: Boolean, default: true }) active: boolean;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) createdBy: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}
export type TechnicianDocument = Technician & Document;
export const TechnicianSchema = SchemaFactory.createForClass(Technician);

/**
 * One device (by id, whatever its kind and owner) a technician services.
 * Keyed by the device id, not the owner: it keeps working when the device
 * is added to an account later, or moves to another account. ownerUid set =
 * only that account's device with this id (two units can share an id).
 */
@Schema({ timestamps: true, collection: 'technician_devices' })
export class TechnicianDevice {
  @Prop({ required: true }) technicianUid: string;
  @Prop({ required: true }) deviceId: string;
  /** Firebase uid of the owner; null = any account that has this id. */
  @Prop({ type: String, default: null }) ownerUid: string | null;
  /** e.g. the sales invoice / batch. */
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) createdBy: string | null;
  @Prop({ type: Date, default: null }) lastSeenAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}
export type TechnicianDeviceDocument = TechnicianDevice & Document;
export const TechnicianDeviceSchema =
  SchemaFactory.createForClass(TechnicianDevice);
TechnicianDeviceSchema.index(
  { technicianUid: 1, deviceId: 1 },
  { unique: true },
);
TechnicianDeviceSchema.index({ deviceId: 1 });
