import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { blindIndex, type BlindIndexKind } from './blind-index';
import type { EncryptedField, EncryptedModel } from './fields';
import { KeyProvider } from './key-provider';

const VERSION = 'v1';

export class DecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecryptionError';
  }
}

/**
 * Field-level AES-256-GCM with envelope keys.
 *
 * Ciphertext: `v1.<dataKeyId>.<iv>.<tag>.<ciphertext>` (base64url parts). The AAD is
 * `<model>.<field>.<rowId>`, so a value copied into another row or column won't decrypt.
 */
@Injectable()
export class CryptoService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CryptoService.name);
  private refreshTimer?: NodeJS.Timeout;
  private readonly keys = new Map<string, Buffer>();
  private activeKeyId?: string;
  private readonly blindKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly keyProvider: KeyProvider,
    @Inject(ENV) env: Env,
  ) {
    this.blindKey = Buffer.from(env.BLIND_INDEX_KEY, 'base64');
    if (env.usingDevKeys && env.NODE_ENV !== 'test') {
      this.logger.warn(
        'Using the published DEV-ONLY MASTER_KEY / BLIND_INDEX_KEY. Set your own before storing real data.',
      );
    }
  }

  async onModuleInit() {
    await this.loadKeys();
    // Picks up a key rotated by another process (pnpm keys:rotate) within a minute.
    this.refreshTimer = setInterval(() => {
      this.loadKeys().catch((err) =>
        this.logger.error({ err: String(err) }, 'Data key refresh failed'),
      );
    }, 60_000);
    this.refreshTimer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.refreshTimer);
  }

  /** Loads (and unwraps) every data key; creates the first one on a fresh database. */
  async loadKeys() {
    let rows = await this.prisma.dataKey.findMany({ orderBy: { createdAt: 'asc' } });
    if (!rows.some((r) => r.active)) {
      const { plaintext, wrapped } = await this.keyProvider.generateDataKey();
      const id = `dk_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
      try {
        await this.prisma.dataKey.create({
          data: { id, wrappedKey: wrapped, wrappedBy: this.keyProvider.label, active: true },
        });
        this.keys.set(id, plaintext);
      } catch {
        // Another process created the first key at the same time (unique active index).
      }
      rows = await this.prisma.dataKey.findMany({ orderBy: { createdAt: 'asc' } });
    }
    for (const row of rows) {
      if (!this.keys.has(row.id))
        this.keys.set(row.id, await this.keyProvider.unwrap(row.wrappedKey));
    }
    this.activeKeyId = rows.find((r) => r.active)?.id ?? this.activeKeyId;
  }

  get currentKeyId(): string {
    if (!this.activeKeyId) throw new Error('CryptoService used before its keys were loaded');
    return this.activeKeyId;
  }

  encrypt<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    plaintext: string,
  ): string {
    const keyId = this.currentKeyId;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(keyId)!, iv).setAAD(
      aad(model, field, rowId),
    );
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return [
      VERSION,
      keyId,
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      ct.toString('base64url'),
    ].join('.');
  }

  encryptJson<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    value: unknown,
  ): string {
    return this.encrypt(model, field, rowId, JSON.stringify(value));
  }

  /** `null`/`undefined` pass through, so optional columns stay optional. */
  encryptOptional<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    value: unknown,
  ): string | null {
    if (value === null || value === undefined) return null;
    return typeof value === 'string'
      ? this.encrypt(model, field, rowId, value)
      : this.encryptJson(model, field, rowId, value);
  }

  async decrypt<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    sealed: string,
  ): Promise<string> {
    const parts = sealed.split('.');
    if (parts.length !== 5 || parts[0] !== VERSION)
      throw new DecryptionError(`Not a ${VERSION} ciphertext`);
    const [, keyId, iv, tag, ct] = parts;
    // A key created by another process (rotation) since this one started.
    if (!this.keys.has(keyId)) await this.loadKeys();
    const key = this.keys.get(keyId);
    if (!key) throw new DecryptionError(`Unknown data key ${keyId}`);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url')).setAAD(
        aad(model, field, rowId),
      );
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(ct, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new DecryptionError(`Ciphertext for ${model}.${field} failed authentication`);
    }
  }

  /** Parsed JSON; callers narrow the type (`as Address`). */
  async decryptJson<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    sealed: string,
  ): Promise<unknown> {
    return JSON.parse(await this.decrypt(model, field, rowId, sealed));
  }

  async decryptOptional<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    sealed: string | null | undefined,
  ): Promise<string | null> {
    return sealed ? this.decrypt(model, field, rowId, sealed) : null;
  }

  async decryptJsonOptional<M extends EncryptedModel>(
    model: M,
    field: EncryptedField<M>,
    rowId: string,
    sealed: string | null | undefined,
  ): Promise<unknown> {
    return sealed ? this.decryptJson(model, field, rowId, sealed) : null;
  }

  blindIndex(kind: BlindIndexKind, value: string): string {
    return blindIndex(this.blindKey, kind, value);
  }
}

function aad(model: string, field: string, rowId: string): Buffer {
  return Buffer.from(`${model}.${field}.${rowId}`);
}
