export class HttpError extends Error {
  status: number;
  body: { error: { message: string; type: string; code?: string } };

  constructor(status: number, message: string, type = "invalid_request_error", code?: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.body = { error: { message, type, ...(code ? { code } : {}) } };
  }
}

/** Pre-payment rejection of a model whose upstream stopped listing it. */
export function delistedError(modelId: string): HttpError {
  return new HttpError(404, `model ${modelId} is no longer offered by its provider`, "invalid_request_error", "model_not_found");
}
