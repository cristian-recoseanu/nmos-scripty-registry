/**
 * Validation of `POST /subscriptions` request bodies.
 */

/** Largest accepted `max_update_rate_ms` (one hour). */
export const MAX_UPDATE_RATE_MS = 3_600_000;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Checks the shape and types of a subscription request.
 * Missing optional fields are allowed (the route applies defaults); present fields must be
 * correctly typed. Returns an error message, or null when the body is acceptable.
 */
export function validateSubscriptionRequest(body: unknown): string | null {
  if (!isPlainObject(body)) return "Request body must be a JSON object";
  if (typeof body.resource_path !== "string" || body.resource_path === "") {
    return "resource_path required";
  }
  const rate = body.max_update_rate_ms;
  if (rate !== undefined) {
    if (
      typeof rate !== "number" ||
      !Number.isInteger(rate) ||
      rate < 0 ||
      rate > MAX_UPDATE_RATE_MS
    ) {
      return `max_update_rate_ms must be an integer between 0 and ${MAX_UPDATE_RATE_MS}`;
    }
  }
  for (const k of ["persist", "secure", "authorization"] as const) {
    if (body[k] !== undefined && typeof body[k] !== "boolean") {
      return `${k} must be a boolean`;
    }
  }
  if (body.params !== undefined && !isPlainObject(body.params)) {
    return "params must be an object";
  }
  return null;
}
