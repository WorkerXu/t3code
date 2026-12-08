export type SidecarErrorStatus =
  | 400
  | 401
  | 403
  | 404
  | 405
  | 409
  | 413
  | 415
  | 422
  | 429
  | 500
  | 502
  | 503
  | 504;

export class SidecarError extends Error {
  readonly code: string;
  readonly status: SidecarErrorStatus;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: string,
    message: string,
    status: SidecarErrorStatus = 400,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "SidecarError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function unauthorized(message = "Sign in to T3 Code to use the workbench sidecar.") {
  return new SidecarError("unauthorized", message, 401);
}

export function badRequest(code: string, message: string) {
  return new SidecarError(code, message, 400);
}

export function notFound(message: string) {
  return new SidecarError("not_found", message, 404);
}

export function upstream(code: string, message: string) {
  return new SidecarError(code, message, 502);
}
