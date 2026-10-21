import { generateSecret, generateSync, generateURI, verifySync } from 'otplib';

const ISSUER = 'ClinicDesk';
/** Accept the previous and next 30-second step for clock drift. */
const TOLERANCE_SECONDS = 30;

export function newTotpSecret(): string {
  return generateSecret();
}

export function totpUri(secret: string, label: string): string {
  return generateURI({ secret, label, issuer: ISSUER });
}

export function totpNow(secret: string, epochSeconds?: number): string {
  return generateSync({ secret, ...(epochSeconds !== undefined ? { epoch: epochSeconds } : {}) });
}

/**
 * Returns the matched time step, or null. `afterStep` rejects a code from a step that was
 * already used (replay protection inside the tolerance window).
 */
export function verifyTotp(
  secret: string,
  code: string,
  afterStep?: number | null,
  epochSeconds?: number,
): number | null {
  const result = verifySync({
    secret,
    token: code,
    epochTolerance: TOLERANCE_SECONDS,
    ...(afterStep !== null && afterStep !== undefined ? { afterTimeStep: afterStep } : {}),
    ...(epochSeconds !== undefined ? { epoch: epochSeconds } : {}),
  });
  return result.valid && 'timeStep' in result ? result.timeStep : null;
}
