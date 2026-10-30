export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly title: string,
    public readonly code: string,
    detail: string,
    public readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(detail);
  }
}

export class BadRequestError extends HttpError {
  constructor(detail: string) {
    super(400, 'Bad Request', 'INVALID_REQUEST', detail);
  }
}

export class UnauthorizedError extends HttpError {
  constructor() {
    super(401, 'Unauthorized', 'IDENTITY_REQUIRED', 'A valid authenticated identity is required');
  }
}

export class ConflictError extends HttpError {
  constructor(detail: string, code: string) {
    super(409, 'Conflict', code, detail);
  }
}
