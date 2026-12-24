import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FirebaseConfig } from '../config/firebase.config';
import { ClientAccessController } from '../controllers/client-access.controller';
import {
  ClientAccessSettings,
  ClientAccessSettingsSchema,
  UnknownClient,
  UnknownClientSchema,
} from '../models/client-access.schema';
import { ClientAccessService } from '../services/client-access.service';
import { UserEmailService } from '../services/user-email.service';

// Global: FirebaseAuthGuard (every user controller) and the MQTT ACL ask it.
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: UnknownClient.name, schema: UnknownClientSchema },
      { name: ClientAccessSettings.name, schema: ClientAccessSettingsSchema },
    ]),
  ],
  controllers: [ClientAccessController],
  providers: [ClientAccessService, FirebaseConfig, UserEmailService],
  exports: [ClientAccessService],
})
export class ClientAccessModule {}
