import { createZodDto } from 'nestjs-zod';
import {
  acceptInviteSchema,
  forgotPasswordSchema,
  loginSchema,
  mfaDisableSchema,
  mfaEnableSchema,
  mfaSetupSchema,
  mfaVerifySchema,
  resetPasswordSchema,
  signupSchema,
  verifyEmailSchema,
} from '../shared';

export class SignupDto extends createZodDto(signupSchema) {}
export class LoginDto extends createZodDto(loginSchema) {}
export class MfaVerifyDto extends createZodDto(mfaVerifySchema) {}
export class MfaSetupDto extends createZodDto(mfaSetupSchema) {}
export class MfaEnableDto extends createZodDto(mfaEnableSchema) {}
export class MfaDisableDto extends createZodDto(mfaDisableSchema) {}
export class ForgotPasswordDto extends createZodDto(forgotPasswordSchema) {}
export class ResetPasswordDto extends createZodDto(resetPasswordSchema) {}
export class VerifyEmailDto extends createZodDto(verifyEmailSchema) {}
export class AcceptInviteDto extends createZodDto(acceptInviteSchema) {}
