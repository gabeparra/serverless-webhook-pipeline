import { GetParameterCommand } from "@aws-sdk/client-ssm";

/**
 * Loads the signing secrets from one SSM SecureString parameter and keeps them in memory.
 *
 * The parameter holds `{"<source>": ["<current secret>", "<previous secret>"]}`. Call the
 * factory once at module scope: an execution environment then pays for one GetParameter at
 * cold start and reuses the result on warm invocations. The TTL bounds how long a warm
 * environment keeps using secrets that were rotated in the meantime.
 */
export function createSecretsLoader({ ssm, parameterName, ttlMs, now = Date.now }) {
  let cached;
  let expiresAt = 0;

  return async function getSecrets() {
    if (cached && now() < expiresAt) return cached;
    const { Parameter } = await ssm.send(
      new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
    );
    cached = parseSecrets(Parameter.Value);
    expiresAt = now() + ttlMs;
    return cached;
  };
}

/** Returns a Map so a source named "constructor" or "__proto__" cannot hit Object.prototype. */
export function parseSecrets(json) {
  const parsed = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("signing secrets must be a JSON object keyed by source");
  }
  const secrets = new Map();
  for (const [source, values] of Object.entries(parsed)) {
    const valid =
      Array.isArray(values) &&
      values.length > 0 &&
      values.every((value) => typeof value === "string" && value.length > 0);
    if (!valid) {
      throw new Error(`signing secrets for "${source}" must be a non-empty list of strings`);
    }
    secrets.set(source, values);
  }
  return secrets;
}
