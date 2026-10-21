import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Envelope encryption: data keys (DEKs) encrypt fields; the KeyProvider wraps DEKs with a
 * key-encryption key it never reveals (an env key in dev, AWS KMS in production).
 */
export abstract class KeyProvider {
  /** Recorded on each data key so it's clear which KEK can unwrap it. */
  abstract readonly label: string;
  abstract generateDataKey(): Promise<{ plaintext: Buffer; wrapped: string }>;
  abstract unwrap(wrapped: string): Promise<Buffer>;
}

const WRAP_AAD = Buffer.from('clinicdesk:data-key');

/** Wraps data keys with AES-256-GCM under MASTER_KEY. */
export class LocalKeyProvider extends KeyProvider {
  readonly label: string;
  private readonly kek: Buffer;

  constructor(masterKeyBase64: string) {
    super();
    this.kek = Buffer.from(masterKeyBase64, 'base64');
    if (this.kek.length !== 32) throw new Error('MASTER_KEY must be 32 bytes');
    this.label = `local:${createHash('sha256').update(this.kek).digest('hex').slice(0, 12)}`;
  }

  async generateDataKey() {
    const plaintext = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.kek, iv).setAAD(WRAP_AAD);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const wrapped = [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64url')).join('.');
    return { plaintext, wrapped };
  }

  async unwrap(wrapped: string) {
    const [iv, tag, ct] = wrapped.split('.').map((p) => Buffer.from(p, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', this.kek, iv).setAAD(WRAP_AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

type KmsLike = Pick<KMSClient, 'send'>;

/** AWS KMS: GenerateDataKey / Decrypt with an encryption context binding keys to this app. */
export class AwsKmsKeyProvider extends KeyProvider {
  readonly label: string;
  private static readonly CONTEXT = { app: 'clinicdesk', purpose: 'field-encryption' };

  constructor(
    private readonly keyId: string,
    private readonly client: KmsLike = new KMSClient({}),
  ) {
    super();
    this.label = `kms:${keyId}`;
  }

  async generateDataKey() {
    const out = await this.client.send(
      new GenerateDataKeyCommand({
        KeyId: this.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: AwsKmsKeyProvider.CONTEXT,
      }),
    );
    if (!out.Plaintext || !out.CiphertextBlob) throw new Error('KMS returned no data key');
    return {
      plaintext: Buffer.from(out.Plaintext),
      wrapped: Buffer.from(out.CiphertextBlob).toString('base64url'),
    };
  }

  async unwrap(wrapped: string) {
    const out = await this.client.send(
      new DecryptCommand({
        KeyId: this.keyId,
        CiphertextBlob: Buffer.from(wrapped, 'base64url'),
        EncryptionContext: AwsKmsKeyProvider.CONTEXT,
      }),
    );
    if (!out.Plaintext) throw new Error('KMS could not unwrap the data key');
    return Buffer.from(out.Plaintext);
  }
}
