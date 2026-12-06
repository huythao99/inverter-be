import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type InverterScheduleDocument = InverterSchedule & Document;

@Schema({ timestamps: true, collection: 'inverterschedules' })
export class InverterSchedule {
  _id: Types.ObjectId;

  @Prop({ required: true })
  userId: string;

  @Prop({ required: true })
  deviceId: string;

  @Prop({ required: true })
  schedule: string;

  // Schedule on / off (user switch). Off: the device gets an empty schedule
  // and runs on its setting; the slots stay stored for when it is turned on.
  // Absent on older records = on.
  @Prop({ default: true })
  enabled: boolean;

  @Prop({ default: Date.now })
  updatedAt: Date;
}

export const InverterScheduleSchema =
  SchemaFactory.createForClass(InverterSchedule);

// Tạo compound unique index cho userId và deviceId
InverterScheduleSchema.index({ userId: 1, deviceId: 1 }, { unique: true });
