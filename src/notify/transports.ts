import { randomUUID } from 'node:crypto';
import { createTransport, type Transporter } from 'nodemailer';
import type { Env } from '../config/env';
import type { CryptoService } from '../crypto/crypto.service';
import type { PrismaService } from '../prisma/prisma.service';
import { EmailTransport, SmsTransport, type OutgoingMessage } from './notify.provider';

/** Mock transport: stores the message in the dev outbox (recipient encrypted, body PHI-free). */
async function storeInOutbox(prisma: PrismaService, crypto: CryptoService, msg: OutgoingMessage) {
  const id = randomUUID();
  await prisma.outboxMessage.create({
    data: {
      id,
      channel: msg.channel,
      toEnc: crypto.encrypt('OutboxMessage', 'to', id, msg.to),
      toBlindIdx: crypto.blindIndex(msg.channel === 'EMAIL' ? 'email' : 'phone', msg.to),
      kind: msg.kind,
      subject: msg.subject,
      body: msg.body,
      link: msg.link ?? null,
    },
  });
}

export class MockEmailTransport extends EmailTransport {
  readonly name = 'mock';
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {
    super();
  }
  deliver(msg: OutgoingMessage) {
    return storeInOutbox(this.prisma, this.crypto, msg);
  }
}

export class MockSmsTransport extends SmsTransport {
  readonly name = 'mock';
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {
    super();
  }
  deliver(msg: OutgoingMessage) {
    return storeInOutbox(this.prisma, this.crypto, msg);
  }
}

export class SmtpEmailTransport extends EmailTransport {
  readonly name = 'smtp';
  private readonly transporter: Transporter;
  constructor(private readonly env: Env) {
    super();
    this.transporter = createTransport(env.SMTP_URL!);
  }
  async deliver(msg: OutgoingMessage) {
    const text = msg.link ? `${msg.body}\n\n${msg.link}` : msg.body;
    await this.transporter.sendMail({
      from: this.env.EMAIL_FROM,
      to: msg.to,
      subject: msg.subject,
      text,
    });
  }
}

/** Twilio Messages REST API (no SDK needed). */
export class TwilioSmsTransport extends SmsTransport {
  readonly name = 'twilio';
  constructor(
    private readonly env: Env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super();
  }
  async deliver(msg: OutgoingMessage) {
    const sid = this.env.TWILIO_ACCOUNT_SID!;
    const auth = Buffer.from(`${sid}:${this.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const res = await this.fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${auth}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ To: msg.to, From: this.env.TWILIO_FROM!, Body: msg.body }),
      },
    );
    if (!res.ok) throw new Error(`Twilio responded ${res.status}`);
  }
}
