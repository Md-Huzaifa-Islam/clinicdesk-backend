import { DecryptCommand, GenerateDataKeyCommand } from '@aws-sdk/client-kms';
import { randomBytes } from 'node:crypto';
import { loadEnv } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { blindIndex, normalizePhone } from './blind-index';
import { CryptoService, DecryptionError } from './crypto.service';
import { ENCRYPTED_FIELDS, sensitiveFieldNames } from './fields';
import { AwsKmsKeyProvider, LocalKeyProvider } from './key-provider';

const MASTER = randomBytes(32).toString('base64');

/** In-memory stand-in for the data_keys table. */
function fakePrisma() {
  const rows: {
    id: string;
    wrappedKey: string;
    wrappedBy: string;
    active: boolean;
    createdAt: Date;
  }[] = [];
  const dataKey = {
    findMany: async () => [...rows],
    create: async ({ data }: { data: (typeof rows)[number] }) => {
      rows.push({ ...data, createdAt: new Date() });
      return data;
    },
  };
  return { prisma: { dataKey } as unknown as PrismaService, rows };
}

function service(prisma: PrismaService, master = MASTER) {
  const env = loadEnv({
    ...process.env,
    MASTER_KEY: master,
    BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  });
  return new CryptoService(prisma, new LocalKeyProvider(master), env);
}

describe('CryptoService (AES-256-GCM envelope encryption)', () => {
  it('round-trips and never stores the plaintext', async () => {
    const { prisma, rows } = fakePrisma();
    const c = service(prisma);
    await c.loadKeys();
    expect(rows).toHaveLength(1);
    const sealed = c.encrypt('Patient', 'dob', 'row-1', '1980-04-12');
    expect(sealed).toMatch(/^v1\.dk_[a-z0-9]+\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sealed).not.toContain('1980');
    expect(await c.decrypt('Patient', 'dob', 'row-1', sealed)).toBe('1980-04-12');
    // Fresh IV every time: equal plaintexts don't produce equal ciphertexts.
    expect(c.encrypt('Patient', 'dob', 'row-1', '1980-04-12')).not.toBe(sealed);
  });

  it('binds ciphertext to its row and column (AAD)', async () => {
    const { prisma } = fakePrisma();
    const c = service(prisma);
    await c.loadKeys();
    const sealed = c.encrypt('Patient', 'phone', 'row-1', '5550102030');
    await expect(c.decrypt('Patient', 'phone', 'row-2', sealed)).rejects.toBeInstanceOf(
      DecryptionError,
    );
    await expect(c.decrypt('Patient', 'address', 'row-1', sealed)).rejects.toBeInstanceOf(
      DecryptionError,
    );
    await expect(c.decrypt('User', 'email', 'row-1', sealed)).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  it('detects a tampered ciphertext', async () => {
    const { prisma } = fakePrisma();
    const c = service(prisma);
    await c.loadKeys();
    const parts = c.encrypt('Encounter', 'soap', 'e1', 'Assessment: stable').split('.');
    const ct = Buffer.from(parts[4], 'base64url');
    ct[0] ^= 0xff;
    parts[4] = ct.toString('base64url');
    await expect(c.decrypt('Encounter', 'soap', 'e1', parts.join('.'))).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  it('keeps decrypting old values after a key rotation', async () => {
    const { prisma, rows } = fakePrisma();
    const c = service(prisma);
    await c.loadKeys();
    const old = c.encrypt('MessageItem', 'body', 'm1', 'hello');
    const firstKey = c.currentKeyId;
    // Rotation by another process: old key inactive, new key active.
    const provider = new LocalKeyProvider(MASTER);
    const { wrapped } = await provider.generateDataKey();
    rows[0].active = false;
    rows.push({
      id: 'dk_rotated',
      wrappedKey: wrapped,
      wrappedBy: provider.label,
      active: true,
      createdAt: new Date(),
    });
    await c.loadKeys();
    expect(c.currentKeyId).toBe('dk_rotated');
    const fresh = c.encrypt('MessageItem', 'body', 'm2', 'world');
    expect(fresh.split('.')[1]).toBe('dk_rotated');
    expect(old.split('.')[1]).toBe(firstKey);
    expect(await c.decrypt('MessageItem', 'body', 'm1', old)).toBe('hello');
    // A second process that never saw the rotation picks the new key up on demand.
    const other = service(prisma);
    expect(await other.decrypt('MessageItem', 'body', 'm2', fresh)).toBe('world');
  });

  it('refuses data keys wrapped under a different master key', async () => {
    const { prisma } = fakePrisma();
    await service(prisma).loadKeys();
    await expect(service(prisma, randomBytes(32).toString('base64')).loadKeys()).rejects.toThrow();
  });
});

describe('AwsKmsKeyProvider', () => {
  it('generates and unwraps data keys through KMS with an encryption context', async () => {
    const plaintext = randomBytes(32);
    const sent: unknown[] = [];
    const client = {
      send: async (cmd: unknown) => {
        sent.push(cmd);
        if (cmd instanceof GenerateDataKeyCommand)
          return { Plaintext: plaintext, CiphertextBlob: Buffer.from('wrapped-by-kms') };
        if (cmd instanceof DecryptCommand) return { Plaintext: plaintext };
        throw new Error('unexpected command');
      },
    };
    const kms = new AwsKmsKeyProvider('arn:aws:kms:us-east-1:111:key/abc', client as never);
    const key = await kms.generateDataKey();
    expect(key.plaintext.equals(plaintext)).toBe(true);
    expect(await kms.unwrap(key.wrapped)).toEqual(plaintext);
    const gen = sent[0] as GenerateDataKeyCommand;
    expect(gen.input).toMatchObject({
      KeyId: 'arn:aws:kms:us-east-1:111:key/abc',
      KeySpec: 'AES_256',
      EncryptionContext: { app: 'clinicdesk' },
    });
    expect((sent[1] as DecryptCommand).input.EncryptionContext).toEqual({
      app: 'clinicdesk',
      purpose: 'field-encryption',
    });
    expect(kms.label).toBe('kms:arn:aws:kms:us-east-1:111:key/abc');
  });
});

describe('blind index', () => {
  const key = randomBytes(32);
  it('matches normalised values and nothing else', () => {
    expect(blindIndex(key, 'email', ' Ana@Example.COM ')).toBe(
      blindIndex(key, 'email', 'ana@example.com'),
    );
    expect(blindIndex(key, 'phone', '(555) 010-2030')).toBe(
      blindIndex(key, 'phone', '+1 555 010 2030'),
    );
    expect(blindIndex(key, 'phone', '555-010-2031')).not.toBe(
      blindIndex(key, 'phone', '555-010-2030'),
    );
    expect(normalizePhone('555.010.2030')).toBe('15550102030');
  });
  it('depends on the key and the kind', () => {
    expect(blindIndex(key, 'email', 'a@b.co')).not.toBe(
      blindIndex(randomBytes(32), 'email', 'a@b.co'),
    );
    expect(blindIndex(key, 'dob', '15550102030')).not.toBe(blindIndex(key, 'phone', '15550102030'));
  });
});

describe('encrypted field registry', () => {
  it('covers every sensitive field named in spec §2', () => {
    expect(ENCRYPTED_FIELDS.Patient.fields).toMatchObject({
      dob: 'dob_enc',
      phone: 'phone_enc',
      address: 'address_enc',
      insurance: 'insurance_enc',
    });
    expect(ENCRYPTED_FIELDS.Encounter.fields).toHaveProperty('soap');
    expect(ENCRYPTED_FIELDS.MessageItem.fields).toHaveProperty('body');
  });
  it('feeds the log redaction list', () => {
    const names = sensitiveFieldNames();
    for (const f of [
      'dob',
      'phone',
      'address',
      'insurance',
      'soap',
      'body',
      'answers',
      'email',
      'password',
      'code',
    ]) {
      expect(names).toContain(f);
    }
  });
});
