import assert from "node:assert/strict";
import { test } from "node:test";
import { createSecretsLoader, parseSecrets } from "../../src/lib/secrets.mjs";
import { fakeClient } from "./fakes.mjs";

const VALUE = JSON.stringify({ acme: ["current"], globex: ["current", "previous"] });
const ssmWith = (value = VALUE) => fakeClient(() => ({ Parameter: { Value: value } }));

test("reads the parameter decrypted, once, and serves later calls from memory", async () => {
  const ssm = ssmWith();
  const getSecrets = createSecretsLoader({ ssm, parameterName: "/stack/secrets", ttlMs: 60_000 });

  const first = await getSecrets();
  const second = await getSecrets();

  assert.deepEqual(first.get("globex"), ["current", "previous"]);
  assert.equal(second, first);
  assert.deepEqual(ssm.calls, [
    { name: "GetParameterCommand", input: { Name: "/stack/secrets", WithDecryption: true } },
  ]);
});

test("reads the parameter again once the cache is older than its TTL", async () => {
  const ssm = ssmWith();
  let clock = 1_000;
  const getSecrets = createSecretsLoader({
    ssm,
    parameterName: "/stack/secrets",
    ttlMs: 60_000,
    now: () => clock,
  });

  await getSecrets();
  clock += 59_999;
  await getSecrets();
  assert.equal(ssm.calls.length, 1);
  clock += 1;
  await getSecrets();
  assert.equal(ssm.calls.length, 2);
});

test("a failed read is not cached", async () => {
  let attempts = 0;
  const ssm = fakeClient(() => {
    attempts += 1;
    if (attempts === 1) throw new Error("ssm unavailable");
    return { Parameter: { Value: VALUE } };
  });
  const getSecrets = createSecretsLoader({ ssm, parameterName: "/stack/secrets", ttlMs: 60_000 });

  await assert.rejects(getSecrets(), /ssm unavailable/);
  assert.deepEqual((await getSecrets()).get("acme"), ["current"]);
});

test("names that exist on Object.prototype are not sources", () => {
  const secrets = parseSecrets(VALUE);
  assert.equal(secrets.get("constructor"), undefined);
  assert.equal(secrets.get("__proto__"), undefined);
  assert.equal(secrets.get("toString"), undefined);
});

test("rejects a parameter that is not a map of source to a non-empty list of strings", () => {
  for (const value of ['"text"', "[]", "null", '{"acme":"bare-string"}', '{"acme":[]}']) {
    assert.throws(() => parseSecrets(value), /signing secrets/, value);
  }
  assert.throws(() => parseSecrets('{"acme":[""]}'), /signing secrets for "acme"/);
  assert.throws(() => parseSecrets("{not json"), SyntaxError);
});
