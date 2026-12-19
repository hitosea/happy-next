import {
  COMPUTER_ERROR_CODES,
  type ComputerControlError,
  type ComputerErrorCode,
} from 'happy-wire';

const ERROR_CODE_SET = new Set<string>(COMPUTER_ERROR_CODES);

export function isComputerErrorCode(value: unknown): value is ComputerErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value);
}

export class ComputerError extends Error {
  readonly code: ComputerErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ComputerErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ComputerError';
    this.code = code;
    this.details = options?.details;
  }
}

/** Alias kept for callers that expect manager-specific errors (mirrors EmulatorManagerError). */
export class ComputerManagerError extends ComputerError {
  constructor(
    code: ComputerErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(code, message, options);
    this.name = 'ComputerManagerError';
  }
}

export class ComputerSafetyError extends ComputerError {
  constructor(
    code: ComputerErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(code, message, options);
    this.name = 'ComputerSafetyError';
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toComputerControlError(error: unknown): ComputerControlError {
  if (error instanceof ComputerError) {
    return {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown };
    if (isComputerErrorCode(candidate.code)) {
      return {
        ok: false,
        code: candidate.code,
        error:
          typeof candidate.message === 'string' && candidate.message
            ? candidate.message
            : String(candidate.code),
      };
    }
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return {
        ok: false,
        code: 'action_timeout',
        error: error.message || 'Action timed out',
      };
    }
  }
  return {
    ok: false,
    code: 'internal_error',
    error: errorMessage(error),
  };
}
