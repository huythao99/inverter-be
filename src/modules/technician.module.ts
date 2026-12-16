import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { PassportModule } from '@nestjs/passport';
import { FirebaseConfig } from '../config/firebase.config';
import {
  Technician,
  TechnicianDevice,
  TechnicianDeviceSchema,
  TechnicianSchema,
} from '../models/technician.schema';
import { TechnicianService } from '../services/technician.service';
import {
  InverterData,
  InverterDataSchema,
} from '../models/inverter-data.schema';
import { ChargerData, ChargerDataSchema } from '../models/charger-data.schema';
import { HybridData, HybridDataSchema } from '../models/hybrid-data.schema';
import { UserEmailService } from '../services/user-email.service';
import {
  CmsTechnicianController,
  TechnicianController,
} from '../controllers/technician.controller';

// Global: FirebaseAuthGuard (every user controller) and the MQTT ACL check
// technician assignments.
@Global()
@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'firebase' }),
    MongooseModule.forFeature([
      { name: Technician.name, schema: TechnicianSchema },
      { name: TechnicianDevice.name, schema: TechnicianDeviceSchema },
      // Read only: online / fault of each device in the technician's list.
      { name: InverterData.name, schema: InverterDataSchema },
      { name: ChargerData.name, schema: ChargerDataSchema },
      { name: HybridData.name, schema: HybridDataSchema },
    ]),
  ],
  controllers: [TechnicianController, CmsTechnicianController],
  providers: [TechnicianService, FirebaseConfig, UserEmailService],
  exports: [TechnicianService],
})
export class TechnicianModule {}
