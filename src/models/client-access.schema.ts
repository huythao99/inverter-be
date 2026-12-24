import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** mqtt = broker connection of an app account, api = /api/user/... calls. */
export const CLIENT_CHANNELS = ['mqtt', 'api'] as const;
export type ClientChannel = (typeof CLIENT_CHANNELS)[number];

/** default = follows the global mode; block / allow = set in the CMS. */
export const CLIENT_DECISIONS = ['default', 'block', 'allow'] as const;
export type ClientDecision = (typeof CLIENT_DECISIONS)[number];

/** watch = only list unknown clients; block = refuse them (except "allow"). */
export const CLIENT_MODES = ['watch', 'block'] as const;
export type ClientMode = (typeof CLIENT_MODES)[number];

/**
 * A client that uses a customer's app account but is neither our app nor our
 * web (e.g. a third-party display). One row per (channel, name, account).
 */
@Schema({ timestamps: true, collection: 'unknown_clients' })
export class UnknownClient {
  @Prop({ required: true, enum: CLIENT_CHANNELS }) channel: ClientChannel;
  /** MQTT client id, or HTTP User-Agent. */
  @Prop({ required: true }) client: string;
  /** Firebase uid of the account it signed in with. */
  @Prop({ required: true }) userId: string;
  @Prop({ type: String, enum: CLIENT_DECISIONS, default: 'default' })
  decision: ClientDecision;
  /** Last device it asked for. */
  @Prop({ type: String, default: null }) lastDeviceId: string | null;
  @Prop({ type: Date, required: true }) firstSeenAt: Date;
  @Prop({ type: Date, required: true }) lastSeenAt: Date;
  @Prop({ type: String, default: null }) decidedBy: string | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
}
export type UnknownClientDocument = UnknownClient & Document;
export const UnknownClientSchema = SchemaFactory.createForClass(UnknownClient);
UnknownClientSchema.index(
  { channel: 1, client: 1, userId: 1 },
  { unique: true },
);
// Rows nobody decided on disappear 90 days after the client was last seen.
UnknownClientSchema.index(
  { lastSeenAt: 1 },
  {
    expireAfterSeconds: 90 * 24 * 3600,
    partialFilterExpression: { decision: 'default' },
  },
);

/** Global switch, one document (key "main"). */
@Schema({ timestamps: true, collection: 'client_access_settings' })
export class ClientAccessSettings {
  @Prop({ required: true, unique: true }) key: string;
  @Prop({ type: String, enum: CLIENT_MODES, default: 'watch' })
  mode: ClientMode;
  @Prop({ type: String, default: null }) modeBy: string | null;
  @Prop({ type: Date, default: null }) modeAt: Date | null;
  /** Last time the broker sent a client id (null: it doesn't -> no MQTT list). */
  @Prop({ type: Date, default: null }) mqttNamesSeenAt: Date | null;
}
export type ClientAccessSettingsDocument = ClientAccessSettings & Document;
export const ClientAccessSettingsSchema =
  SchemaFactory.createForClass(ClientAccessSettings);
