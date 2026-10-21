import { HttpException, HttpStatus } from '@nestjs/common';
import { ERROR_CODES, type ErrorCode } from '../shared';

/** An HTTP error that carries a stable machine-readable code. */
export class AppException extends HttpException {
  constructor(
    readonly code: ErrorCode,
    message: string,
    status: HttpStatus,
    readonly details?: unknown,
  ) {
    super({ code, message, details }, status);
  }

  static notFound(what = 'Resource') {
    return new AppException(ERROR_CODES.NOT_FOUND, `${what} not found`, HttpStatus.NOT_FOUND);
  }

  static forbidden(
    message = 'You do not have permission to do this',
    code: ErrorCode = ERROR_CODES.FORBIDDEN,
  ) {
    return new AppException(code, message, HttpStatus.FORBIDDEN);
  }

  static unauthenticated(
    message = 'Authentication required',
    code: ErrorCode = ERROR_CODES.UNAUTHENTICATED,
  ) {
    return new AppException(code, message, HttpStatus.UNAUTHORIZED);
  }

  static conflict(message: string, details?: unknown, code: ErrorCode = ERROR_CODES.CONFLICT) {
    return new AppException(code, message, HttpStatus.CONFLICT, details);
  }

  static badRequest(
    message: string,
    details?: unknown,
    code: ErrorCode = ERROR_CODES.VALIDATION_FAILED,
  ) {
    return new AppException(code, message, HttpStatus.BAD_REQUEST, details);
  }

  static policy(message: string, details?: unknown) {
    return new AppException(
      ERROR_CODES.POLICY_VIOLATION,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static tokenInvalid(message = 'This link is invalid or has expired') {
    return new AppException(ERROR_CODES.TOKEN_INVALID, message, HttpStatus.BAD_REQUEST);
  }
}
