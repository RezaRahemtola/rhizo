export class HttpError extends Error {
  status: number;
  body: { error: { message: string; type: string } };

  constructor(status: number, message: string, type = "invalid_request_error") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.body = { error: { message, type } };
  }
}
