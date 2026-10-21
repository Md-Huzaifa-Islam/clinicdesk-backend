import { createHmac } from 'node:crypto';

export type BlindIndexKind = 'email' | 'phone' | 'dob';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Digits only, with the US country code: "(555) 010-2030" and "+1 555 010 2030" match. */
export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length === 10 ? `1${digits}` : digits;
}

export function normalize(kind: BlindIndexKind, value: string): string {
  if (kind === 'email') return normalizeEmail(value);
  if (kind === 'phone') return normalizePhone(value);
  return value.trim();
}

/**
 * Deterministic HMAC-SHA256 over the normalised value, so exact-match search works on
 * encrypted columns without storing plaintext. The kind prefix keeps an email and a phone
 * that normalise to the same string from colliding.
 */
export function blindIndex(key: Buffer, kind: BlindIndexKind, value: string): string {
  return createHmac('sha256', key)
    .update(`${kind}:${normalize(kind, value)}`)
    .digest('hex');
}
