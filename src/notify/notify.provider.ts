import type { NotifyChannel } from '@prisma/client';

export interface OutgoingMessage {
  channel: NotifyChannel;
  /** Email address or E.164 phone number. */
  to: string;
  kind: string;
  subject: string;
  body: string;
  link?: string;
}

export abstract class EmailTransport {
  abstract readonly name: string;
  abstract deliver(msg: OutgoingMessage): Promise<void>;
}

export abstract class SmsTransport {
  abstract readonly name: string;
  abstract deliver(msg: OutgoingMessage): Promise<void>;
}
