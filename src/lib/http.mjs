export function json(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** REST API proxy events keep the header casing the client sent, so normalise it once. */
export function lowerCaseHeaders(headers) {
  const result = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    result[name.toLowerCase()] = value;
  }
  return result;
}

export function rawBodyOf(event) {
  if (event.body === null || event.body === undefined) return "";
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
}

const CORRELATION_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Uses the caller's correlation id when it is well formed, otherwise the request id. */
export function correlationIdOf(headers, fallback) {
  const supplied = headers["x-correlation-id"];
  return typeof supplied === "string" && CORRELATION_ID.test(supplied) ? supplied : fallback;
}
