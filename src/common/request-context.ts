import type { Request } from 'express';
import type { Role } from '../shared';

/** The authenticated caller, resolved by the auth guard from the access token + session row. */
export interface AuthUser {
  id: string;
  role: Role;
  name: string;
  sessionId: string;
  /** Set for PATIENT users. */
  patientId?: string;
  /** Set for PROVIDER users. */
  providerId?: string;
}

export interface AppRequest extends Request {
  user?: AuthUser;
}
