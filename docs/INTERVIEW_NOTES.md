# Interview notes

Study notes for this lab: the flow, the AWS pieces explained from the ground up, every
decision with its alternatives, and the questions I expect to be asked.

One thing to say early and plainly in any interview: **this ran on LocalStack, an emulator,
and has never been deployed to AWS.** Section 5 lists exactly what that does and does not
prove.

## 1. The flow, as I would draw it

```text
carrier ──POST /webhooks/acme──▶ API Gateway ──▶ ingest Lambda
                                                   │ 1. verify HMAC (secret from SSM, cached)
                                                   │ 2. validate payload
                                                   │ 3. PutItem EVENT#<id> if not exists   ──▶ DynamoDB
                                                   │ 4. PutEvents                          ──▶ EventBridge bus
                                                   │ 5. UpdateItem SET publishedAt         ──▶ DynamoDB
                                                   ▼
                                              202 accepted / 200 duplicate

EventBridge bus ──rule shipment.*──────────▶ SQS state queue ──batch──▶ worker Lambda
                └─rule shipment.exception──▶ SQS exception queue           │ UpdateItem STATE
                                                                           │ only if the event is newer
SQS state queue ──after 5 failed receives──▶ SQS dead letter queue         ▼
                ◀──────scripts/redrive.mjs──┘                           DynamoDB

client ──GET /shipments/acme/TRK-1──▶ API Gateway ──▶ query Lambda ──Query──▶ DynamoDB
```

In words: a carrier posts a signed event. The ingest function checks the signature, stores
the event exactly once, and publishes it to an event bus. The bus copies it to one or two
queues depending on its type. A worker function reads the state queue in batches and moves
the shipment's "current state" item forward, but only if the event is newer than what is
already there. Anything the worker cannot process is retried a few times and then parked in
a dead letter queue, from which a script can send it back.

Everything after the `202` is asynchronous. The carrier gets its answer after steps 1 to 5,
and the state catches up a moment later.

## 2. The AWS pieces from first principles

### Lambda: the execution model and cold starts

A Lambda function is code plus configuration. AWS runs it in an **execution environment**,
a small isolated sandbox with the runtime (here Node.js 22) and my code in it.

- **Cold start.** When an invocation arrives and no idle environment exists, Lambda creates
  one: it fetches the code, starts the runtime, and runs the module's top-level code (the
  _init phase_). Only then does it call the handler. That extra time is the cold start.
- **Warm invocation.** After the handler returns, the environment is frozen and kept for a
  while. The next invocation reuses it and skips the init phase. Module-level variables are
  still there.
- **One invocation at a time per environment.** If ten requests arrive at once, Lambda runs
  ten environments. Concurrency is the number of environments in use.
- **No guarantees about reuse.** An environment can be thrown away at any time. Module state
  is a cache, never a source of truth.

What I did because of this:

- The SDK clients are created at module scope in each handler file, once per environment,
  so their connections are reused on warm invocations.
- The signing secrets are fetched from SSM on the first request an environment handles and
  cached in a module-level variable for five minutes (`src/lib/secrets.mjs`). In the standard
  model one environment handles one request at a time, and JavaScript runs my code on one
  thread anyway, so the cache needs no locking.
- The deployment package is 14 KB of my own code. The AWS SDK comes with the runtime. A
  small package and few imports keep the init phase short.
- Nothing is kept in memory between invocations that matters. All state is in DynamoDB.

Ways to reduce cold starts that I did not need here: provisioned concurrency (keeps
environments initialised, costs money while idle), more memory (also gives more CPU, so
init runs faster), and smaller bundles.

### API Gateway (REST API) and the proxy integration

API Gateway is the HTTP front door. With the **Lambda proxy integration** it passes the
whole HTTP request to the function as a JSON event (`headers`, `pathParameters`,
`queryStringParameters`, `body` as a string, `isBase64Encoded`) and expects
`{ statusCode, headers, body }` back.

Two details matter for webhooks:

- The body arrives as the raw string the sender sent. That is what the signature covers, so
  I verify against that string and parse it only afterwards. Re-serialising parsed JSON
  would change whitespace or key order and break the signature.
- REST APIs keep the header casing the client used, so I lower-case the header names once.

### EventBridge

An **event bus** receives events. **Rules** on the bus hold a pattern, and every rule whose
pattern matches an event sends a copy to its **targets**. Publishers do not know who
listens. That is the fan-out: one `PutEvents` call from ingest, and two rules decide which
queues get a copy.

- An event has an envelope (`source`, `detail-type`, `time`, `id`) and a `detail` object.
  I publish with `source: webhook-pipeline.ingest` and `detail-type` set to the event type.
- The state rule matches `detail-type` with a prefix pattern (`shipment.`), the exception
  rule matches exactly `shipment.exception`.
- A target that is an SQS queue receives the whole envelope as the message body. The queue
  needs a **resource policy** that lets `events.amazonaws.com` send to it. Mine limits that
  to the one rule's ARN.
- `PutEvents` can fail for individual entries while the HTTP call succeeds. The response
  carries `FailedEntryCount`. Code that does not check it loses events silently, which is
  why `src/lib/publisher.mjs` throws on it and a unit test covers that.
- Delivery is **at least once**. EventBridge retries a failing target for up to 24 hours by
  default and can deliver the same event more than once.

### SQS

A queue stores messages until a consumer deletes them.

- **Receive does not remove.** A consumer receives a message, processes it, then deletes it.
- **Visibility timeout.** After a receive, the message is hidden from other consumers for
  that long. If it is not deleted in time it becomes visible again and is received again.
  That is how SQS retries, and it is also why a slow consumer causes duplicates.
- **At least once.** A standard queue can deliver a message more than once even when
  nothing goes wrong, and does not promise order.
- **Receive count and the dead letter queue.** A redrive policy on the source queue says:
  after `maxReceiveCount` receives, move the message to this other queue. That keeps a
  message that can never succeed from being retried forever, and keeps it for a person to
  look at.
- **Retention.** A message that sits in a queue too long is deleted. A message moved to a
  dead letter queue keeps its original enqueue time on a standard queue, so I set the dead
  letter queues to the 14 day maximum.

### Why at-least-once delivery forces idempotency

Every hop in this pipeline can hand me the same thing twice:

- The carrier retries a webhook when it does not see my `2xx` in time, even if I processed
  the first attempt.
- EventBridge retries a target and may deliver an event to the queue more than once.
- SQS may deliver a message twice, and will deliver it again whenever it was not deleted
  before the visibility timeout ran out (a slow or crashed worker).

None of these can be configured away. "At least once" is the price of "never lost": a
sender that cannot tell whether its message arrived has to send again. So the receiver has
to make a second processing of the same message harmless. That property is idempotency, and
here it is two conditional writes: store the event only if its id is new, and move the
state only if the event is newer than the state.

### Lambda reading from SQS: the event source mapping

My function does not poll the queue. The Lambda service does, through an **event source
mapping**: it long-polls the queue, collects up to `BatchSize` messages (waiting up to
`MaximumBatchingWindowInSeconds` to fill a batch), and invokes the function with all of them
in `event.Records`.

- If the function returns normally, Lambda deletes the whole batch.
- If it throws or times out, Lambda deletes nothing. Every message in the batch becomes
  visible again after the visibility timeout, including the ones that were processed fine.

**Partial batch responses** fix that second case. With
`FunctionResponseTypes: [ReportBatchItemFailures]` on the mapping, the function returns

```json
{ "batchItemFailures": [{ "itemIdentifier": "<messageId of the failed record>" }] }
```

and Lambda deletes every message except the listed ones. The traps:

- Without the setting on the mapping, Lambda ignores the return value. A handler that
  catches its errors and returns the list then looks like a full success, and the failed
  messages are deleted. The setting and the code have to agree.
- An empty list means everything succeeded.
- An exception thrown out of the handler still fails the whole batch.

**Visibility timeout versus function timeout.** The function timeout is how long one
invocation may run. The visibility timeout is how long SQS waits before it hands a message
to someone else. If the visibility timeout is the shorter one, a batch that is still being
processed becomes visible and is processed a second time in parallel, and each extra receive
counts towards the dead letter queue. AWS recommends a visibility timeout of at least six
times the function timeout, to leave room for Lambda's own retries when a function is
throttled, and a `maxReceiveCount` of at least five. The template defaults follow that
(10 second timeout, 60 second visibility, five receives). The local deploy does not (five,
five, three) so that the tests finish quickly, and the README says so.

### DynamoDB

A table of **items**. Each item is found by its **primary key**: a partition key and,
optionally, a sort key.

- The partition key decides where the item is stored. All items with the same partition key
  form an **item collection**, stored together and ordered by sort key.
- A `Query` reads items from one partition, optionally a range of sort keys. A `Scan` reads
  the whole table and is what you design to avoid.
- There are no joins. Whatever you need together, you store together or in a way one
  `Query` can fetch.

**Conditional writes.** `PutItem`, `UpdateItem` and `DeleteItem` accept a
`ConditionExpression`. DynamoDB evaluates it against the current item and performs the
write only if it holds, as one atomic step on the server. If it does not hold, the call
fails with `ConditionalCheckFailedException`. This is how you get "create only if absent"
and "update only if newer" without a read-then-write race, and both of my guarantees rest
on it:

- `attribute_not_exists(PK)` on the event put: store once.
- `attribute_not_exists(PK) OR orderKey < :orderKey` on the state update: only move forward.

A condition can only see the one item the write addresses. That constraint shapes the key
design: the thing you want to be unique has to be the key.

**Single-table design.** Instead of one table per entity, put related entities in one table
and choose keys so each access pattern is a single `Query` or key lookup. Here the state
item and the event items of a shipment share a partition key, so "a shipment with its
history" is one `Query`. The generic attribute names (`PK`, `SK`, `GSI1PK`) are the usual
convention because different item types put different things in them.

The honest trade-off: single-table design is fast and cheap for the access patterns you
planned and awkward for the ones you did not. Analytics-style questions ("events per carrier
per day") are not answerable from this table without a scan or an export.

**Global secondary index.** A second copy of chosen items under a different key, kept up
to date by DynamoDB asynchronously. Reads from it are eventually consistent. An item
appears in the index only if it has the index's key attributes, which makes it a **sparse
index** when only some items carry them. Mine holds only the state items.

### What SAM adds over plain CloudFormation

CloudFormation takes a template that lists resources and creates, updates and deletes them
as one stack. SAM is two separate things:

1. **A template transform.** The line `Transform: AWS::Serverless-2016-10-31` tells
   CloudFormation to run the template through a macro first. The macro expands a few
   compact resource types into the plain resources they imply.
2. **The SAM CLI**, a separate tool for building, local invocation and deploying. I do not
   use it. The transform runs server-side, so the plain `aws cloudformation package` and
   `deploy` commands are enough.

What the transform did for this template: 20 declared resources became 26. From three
`AWS::Serverless::Function` and one `AWS::Serverless::Api` it generated

- the Lambda functions,
- the REST API with an OpenAPI definition built from the functions' `Events`,
- an API deployment and a stage,
- three `AWS::Lambda::Permission` resources that let API Gateway invoke the functions,
- the `AWS::Lambda::EventSourceMapping` that connects the queue to the worker.

It also gives `Globals`, shared defaults for all functions.

What it would also have done, and I turned off by supplying `Role`: create an IAM role per
function. See decision 4.13 for why.

Two things I learned the hard way while building this:

- `aws cloudformation package` does not read `CodeUri` from `Globals`. With `CodeUri` only
  in `Globals` it zipped the whole project directory, 12 MB with `node_modules`, and the
  handler paths were wrong. `CodeUri` is now on each function and the zip is 14 KB.
- A template with a transform needs `CAPABILITY_AUTO_EXPAND` on deploy, next to
  `CAPABILITY_IAM` for the roles.

### SSM Parameter Store

A key-value store for configuration. A `SecureString` parameter is encrypted with a KMS key
and decrypted on read when the caller asks for it (`WithDecryption: true`). Standard
parameters are free and hold up to 4 KB.

### LocalStack

A container that implements the AWS APIs locally. The CLI and the SDKs talk to it when
their endpoint is pointed at it (`AWS_ENDPOINT_URL`). Some parts are AWS's own software:
the SAM transform is AWS's `aws-sam-translator` library, DynamoDB is Amazon's DynamoDB
Local, and each Lambda function runs in a container made from AWS's public Lambda base
image. API Gateway, EventBridge, SQS, IAM, CloudFormation and the SQS poller for Lambda are
LocalStack's own implementations of the AWS behaviour.

## 3. What LocalStack proves and what it does not

**It does give evidence for:**

- The template is deployable as written: the transform expands, the references resolve,
  the resources are created in a workable order.
- The wiring: API Gateway invokes the right function with the event shape my code expects,
  the rules match the detail-types I think they match, the queue feeds the worker.
- The DynamoDB expressions are valid and do what I claim. This part runs on Amazon's own
  DynamoDB Local, so I trust it more than the rest.
- My own logic end to end: signatures, idempotency, ordering, partial batch failures as the
  emulator implements them, the redrive script.

**It does not prove:**

- **IAM.** The community edition does not enforce IAM policies. Every call succeeds
  regardless of the role. My roles could be missing a permission and no test would notice.
  The same goes for the SQS queue policies that allow EventBridge to send.
- **Scaling and concurrency.** No concurrent environments under load, no throttling, no
  account limits, no hot partitions.
- **Real cold starts.** A function container on my machine starts in one to three seconds
  and has nothing to do with Lambda's real init times.
- **Timing behaviour.** How fast the poller picks up messages, how batches form, how long
  redelivery takes: all LocalStack's imitation.
- **Cost.** Nothing is metered.
- **Durability and encryption.** Everything lives in one container's memory and is gone on
  `make down`.
- **Emulation gaps.** Where LocalStack's behaviour differs from AWS's, my tests pass against
  the wrong behaviour and I would not know.

What I would do first with a real account: deploy to a sandbox and run the integration
tests against it, and expect the first failures to be permissions. The tests would need
small changes first: they refuse to run without the LocalStack endpoint, they build the API
URL in LocalStack's format, and the dead letter queue tests assume the short local timeouts.

## 4. Decisions

Each one: what I chose, what else I could have done, why, and what changes at scale.

Four places where the result differs from my first sketch, and why:

- **`GET /shipments/{source}/{shipmentId}` instead of `GET /shipments/{id}`.** Two carriers
  can issue the same tracking number, so a shipment is identified by source and id, in the
  URL and in the partition key.
- **An order key instead of a bare timestamp comparison** (4.10), because equal timestamps
  made the result depend on arrival order.
- **A `publishedAt` marker on the stored event** (4.7), because "store, then publish" alone
  loses an event when the function stops between the two calls.
- **One worker and a second queue without a consumer.** The exception queue shows routing
  by `detail-type` and fan-out to more than one queue. A second consumer would have been a
  function that only logs, which adds a resource and proves nothing new. A test reads the
  queue instead.

### 4.1 Plain JavaScript (ES modules) on Node.js 22, nothing bundled

- **Chosen:** `.mjs` files, no TypeScript, no bundler, no runtime dependencies. The functions
  import AWS SDK v3 from the `nodejs22.x` runtime.
- **Alternatives:** TypeScript with esbuild, bundling the SDK into each function.
- **Why:** no build step means `aws cloudformation package` can zip `src/` as it is, and
  every file in the deployment is a file I wrote. `.mjs` makes the files ES modules without
  needing a `package.json` inside the zip.
- **At scale:** I would bundle. Relying on the runtime's SDK means AWS decides when the SDK
  version changes. A bundle pins it, and tree-shaking keeps cold starts low. I pinned the
  dev dependencies to 3.1105.0, the version inside the Lambda base image I tested with, so
  the unit tests at least run against what the functions got. TypeScript would also catch
  shape mistakes in the event objects that I currently catch with tests.
- **The `overrides` entry in `package.json`:** `@aws-sdk/util-dynamodb`, the library that
  converts between plain JavaScript values and DynamoDB's typed attribute format, has its
  own version line (3.996.x). `lib-dynamodb` asks for it with a caret range, so npm would
  install the newest 3.996 release, while the Lambda image has 3.996.7. The override holds
  it at 3.996.7 so the host and the functions convert items the same way.

### 4.2 SAM template, deployed with plain CloudFormation commands

- **Chosen:** one `template.yaml` with the SAM transform, `aws cloudformation package` and
  `deploy`.
- **Alternatives:** SAM CLI, CDK, Terraform, Serverless Framework.
- **Why:** the transform removes the API Gateway and permission boilerplate while the
  template stays readable top to bottom. Skipping the SAM CLI keeps the host requirements
  to the AWS CLI and shows there is no magic in `sam deploy`.
- **At scale:** multiple environments need parameter files and a pipeline that deploys
  through change sets with review. Bigger systems split into several stacks.

### 4.3 REST API, not HTTP API

- **Chosen:** API Gateway REST API (v1).
- **Alternatives:** HTTP API (v2), which is cheaper and simpler, or a Lambda function URL.
- **Why:** the LocalStack community image does not emulate HTTP APIs, and I wanted every
  line to have run. REST APIs also have the features a public webhook endpoint tends to
  need later (usage plans, request validation, WAF).
- **Regional endpoint:** the default for a REST API is edge-optimized, which puts a
  CloudFront distribution in front so that browsers around the world reach a nearby edge.
  Webhook senders are servers, so I chose the simpler regional endpoint.
- **At scale:** stage-level throttling so one carrier cannot use the whole account's
  request quota, WAF, a custom domain, access logs.

### 4.4 Signature check in the function: scheme and details

- **Chosen:** HMAC-SHA256 over `<timestamp>.<rawBody>`, sent as
  `X-Webhook-Signature: sha256=<hex>` with `X-Webhook-Timestamp`. Compared with
  `crypto.timingSafeEqual`. Timestamps more than 300 seconds from now are refused.
- **Alternatives:** a Lambda authorizer, mutual TLS, asymmetric signatures, an API key.
- **Why this scheme:** it is what most webhook senders use (Stripe, Slack and GitHub are
  variations of it), so it is the one I need to be able to implement correctly.
- **Why not an authorizer:** a Lambda authorizer on a REST API receives headers, path and
  query string, but not the body. An HMAC over the body cannot be checked there.
- **Why the timestamp is inside the signed string:** otherwise an attacker could replay an
  old request with a fresh timestamp header. The unit test
  `rejects a valid signature presented with a different timestamp` covers exactly this.
- **Why constant time:** a normal comparison stops at the first differing byte. Timing many
  guesses can then reveal the correct signature byte by byte. `timingSafeEqual` takes the
  same time wherever the difference is. It throws on unequal lengths, so I check the length
  first. The length of a SHA-256 digest is not a secret.
- **Order of checks:** the signature first, freshness last. Only a caller who holds a valid
  signature is told `stale_timestamp`. Everyone else, including a request for a source that
  does not exist, gets the same `invalid_signature`. The specific reason goes to the log.
- **What the replay window does not cover:** a captured request replayed within five
  minutes passes the signature check. It is then stopped by the event id: the conditional
  put sees it as a duplicate. The two mechanisms cover each other.
- **At scale:** per-carrier differences (header names, signed string format, encodings)
  would live in a small adapter per source instead of one fixed scheme.

### 4.5 Where the secrets live

- **Chosen:** one SSM `SecureString` parameter, `/<stack>/webhook-secrets`, holding
  `{"<source>": ["<current>", "<previous>"]}`. Read at cold start, cached five minutes.
  Created by the deploy script, not by the template.
- **Alternatives:** a plain environment variable, Secrets Manager, one parameter per source.
- **Why not an environment variable:** it is visible to anyone who can read the function's
  configuration, it ends up in the template or the deploy command, and changing it means
  a deployment.
- **Why SSM over Secrets Manager:** both work on LocalStack. Secrets Manager adds managed
  rotation and costs per secret. A webhook secret is issued by or agreed with the carrier,
  so AWS cannot rotate it for me, and SSM standard parameters are free.
- **Why one parameter with a map:** the function reads it once and can reject an unknown
  source from memory. With a parameter per source, every request for a made-up source name
  would be an SSM call, and an attacker could burn through the SSM request quota. It also
  lets the IAM statement name one exact parameter ARN with no wildcard.
- **Why a list per source:** rotation needs an overlap. The carrier starts signing with the
  new secret at some point I do not control, so both must verify for a while.
- **Why not in the template:** CloudFormation cannot create `SecureString` parameters, and
  a secret in a template is a secret in version control.
- **KMS:** the parameter uses the account's default `aws/ssm` key. As I understand the key
  policy of that AWS managed key, it allows use through SSM for principals of the account,
  so `ssm:GetParameter` is enough. With a customer managed key the role would also need
  `kms:Decrypt` on that key. LocalStack cannot confirm either statement.
- **At scale:** many sources outgrow 4 KB, and I would want per-source audit and access.
  Then it is one secret per source in Secrets Manager, with a negative cache for unknown
  sources.

### 4.6 Idempotent ingest: conditional put, keyed by event id

- **Chosen:** the event item's key is `SHIPMENT#<source>#<shipmentId>` / `EVENT#<eventId>`,
  written with `attribute_not_exists(PK)`.
- **Alternatives:** read first then write (a race: two concurrent deliveries both see
  "absent"), a separate idempotency table with TTL, or no check at ingest at all.
- **Why:** one atomic write, no race, no extra table. The stored event doubles as the
  history.
- **The scope of the key:** the idempotency key is (source, shipment, event id). Event ids
  are unique per carrier in practice, so that is the same as (source, event id) unless a
  carrier reuses an id across shipments.
- **A duplicate is a success.** The carrier retried because it did not see my first answer.
  Answering `200 duplicate` stops the retries. An error would cause more.
- **At scale:** unchanged. A conditional put is the cheapest correct option.

### 4.7 Store, then publish, then mark (the dual write)

The DynamoDB write and the EventBridge publish are two calls to two services. No
transaction spans them. Whatever order I choose, the function can die in between.

- **Chosen:** store, publish, then set `publishedAt` on the stored event. On a duplicate,
  read the stored copy: if it has `publishedAt`, acknowledge. If not, publish the stored
  copy and mark it.
- **Failure cases:**
  - Dies after the store, before the publish: the carrier got no `2xx` and retries. The
    retry is a duplicate without `publishedAt`, so it publishes. Recovered.
  - Publish succeeds, the mark fails: the retry publishes a second time. The worker ignores
    the duplicate. At least once, never lost.
  - Two deliveries race: both may publish. Same outcome.
  - The carrier gives up before a retry succeeds: the event stays stored and unpublished.
    **This is the gap that remains.** The event is findable, but nothing republishes it.
- **Alternatives:**
  - Publish first, then store: a failure after the publish means downstream state with no
    stored event, and the retry publishes again anyway. Worse.
  - Always republish on a duplicate: simpler, but a carrier that sends everything three
    times triples the load on every consumer.
  - **Transactional outbox with DynamoDB Streams:** ingest only writes to DynamoDB. A stream
    consumer (or EventBridge Pipes) publishes every new event item. There is no dual write
    because the stream is derived from the committed write. This is the right design and
    what I would build next. I kept the direct publish because it is one moving part fewer
    and the marker makes its weakness visible instead of hiding it.

### 4.8 EventBridge between ingest and the queues

- **Chosen:** ingest publishes to a custom bus. Rules route to queues.
- **Alternatives:** ingest sends straight to SQS, or SNS fan-out to SQS.
- **Why:** ingest does not know its consumers. Adding one is a new rule and queue, with no
  change to ingest. Content-based routing lives in the rule patterns.
- **Why a queue behind each rule instead of invoking the Lambda from the rule:** the queue
  buffers bursts, gives batching, a visibility-timeout retry cycle I control and a dead
  letter queue I can redrive.
- **Why a custom bus:** the default bus also carries AWS service events.
- **Cost of the choice:** another hop with its own at-least-once delivery, and some added
  latency.
- **At scale:** dead letter queues on the rule targets, an archive on the bus for replay,
  and a schema for the events.

### 4.9 Standard queues and an order check, not FIFO queues

- **Chosen:** standard queues. The worker tolerates any order.
- **Alternative:** a FIFO queue with the shipment as message group.
- **Why:** FIFO preserves the order in which messages entered the queue. That is the order
  the webhooks reached me, not the order things happened. A carrier that sends `delivered`
  before a delayed `in_transit` would be preserved faithfully in the wrong order. I need the
  check on the carrier's timestamp either way, and once I have it, FIFO adds cost and a
  throughput ceiling for nothing. FIFO also blocks a message group behind a failing message.

### 4.10 The order key

- **Chosen:** the state item stores `orderKey = <occurredAt>#<rank>#<eventId>`. An event is
  applied only if its key is greater than the stored one.
- **Why not just the timestamp:** carriers often send whole seconds, so two different
  events can share a timestamp. With a plain `<` the first to arrive would win, and the
  result would depend on delivery order.
- **Why a total order matters:** if any two different events compare as strictly greater or
  smaller, then the state after any set of events is the event with the largest key. That
  holds for every arrival order and any number of repeats. The unit test
  `any delivery order, with duplicates, ends in the same state` shuffles a set of events
  200 ways and checks it.
- **The parts:** `occurredAt` is normalised to a fixed-width UTC string at validation, so
  comparing strings compares times. The rank is the status's position in the lifecycle
  (created 1 to delivered 5), one digit, used only when timestamps tie. The event id breaks
  what is left.
- **Why not a strict state machine** (refuse `delivered` to `in_transit`): the carrier is
  the source of truth. Exceptions resolve, scans get corrected. I project what they said
  last, I do not judge it.
- **The weakness:** it trusts the carrier's clock. A wrong timestamp in the past loses the
  event's effect, and a wrong one in the future would outrank real events until time
  catches up. Validation refuses events more than five minutes ahead for that reason.
- **`version`:** a counter the same update increments. It is not used for locking. It makes
  "the state was written exactly once" something a test can assert.

### 4.11 Failure handling in the worker

- **Chosen:** each record is processed on its own. A `ConditionalCheckFailedException` is a
  normal outcome and the message is done. Any other error (bad message, DynamoDB failure)
  puts the message id in `batchItemFailures`. After `maxReceiveCount` receives SQS moves it
  to the dead letter queue.
- **Alternative for bad messages:** send a message that can never succeed straight to the
  dead letter queue and delete it, instead of retrying it. That saves pointless retries but
  means the function must tell permanent from transient errors, and a wrong guess loses
  retries that would have worked. One uniform path is easier to reason about.
- **Records are processed one after another.** A batch is ten small writes. In parallel it
  would be faster, and two events for the same shipment in one batch would race, which the
  condition would still resolve correctly.
- **At scale:** alarms on the dead letter queue's depth and the age of the oldest message
  in the main queue, a maximum concurrency on the event source mapping so the worker cannot
  overwhelm what is behind it.

### 4.12 Redrive with a script

- **Chosen:** `scripts/redrive.mjs` receives from the dead letter queue, sends to the
  worker queue, then deletes. `--list` shows messages without consuming them.
- **Alternative:** the native SQS redrive (`StartMessageMoveTask`, the "Start DLQ redrive"
  button). In production I would use that.
- **Why a script here:** it shows the mechanics. Send before delete means a crash in
  between leaves the message in both places: a duplicate, not a loss, and the worker is
  idempotent. The redriven message is a new message with a receive count of zero.
- **The test scenario:** a state item with `version` stored as a string makes the worker's
  `version + 1` fail in DynamoDB. That is a failure caused by data, not by a test hook in
  the code. The test waits for the message in the dead letter queue, deletes the bad item,
  runs the script and checks the state.

### 4.13 IAM roles written by hand

- **Chosen:** an explicit `AWS::IAM::Role` per function with inline statements on exact
  ARNs, and explicit log groups.
- **Alternative:** the SAM `Policies` property with policy templates such as
  `DynamoDBCrudPolicy`.
- **Why:** when SAM creates the role it attaches `AWSLambdaBasicExecutionRole`, which
  allows log actions on every log group, and for an SQS event it attaches
  `AWSLambdaSQSQueueExecutionRole`, which allows receiving from and deleting on every queue
  in the account. Supplying `Role` turns that off.
- **What each function may do:**
  - ingest: `PutItem`, `GetItem`, `UpdateItem` on the table, `PutEvents` on the bus,
    `GetParameter` on the one parameter, write to its own log group.
  - worker: `ReceiveMessage`, `DeleteMessage`, `GetQueueAttributes` on the state queue,
    `UpdateItem` on the table, its own log group.
  - query: `Query` on the table and on `GSI1`, its own log group.
- **The one `*`:** a log group ARN from `GetAtt` ends in `:*`, which stands for the log
  streams inside that one group.
- **The caveat:** LocalStack does not enforce any of it. The test
  `every function role has only inline statements scoped to this stack's resources` reads
  the deployed roles and checks they are narrow. Whether they are sufficient, only AWS can
  say.

### 4.14 Structured logs and the correlation id

- **Chosen:** one JSON object per line on stdout, with `time`, `level`, `message`,
  `function`, `requestId` and `correlationId`. The correlation id comes from
  `X-Correlation-Id` when it is well formed, otherwise it is the Lambda request id. It is
  stored on the event item, travels in the EventBridge `detail`, and the worker logs it.
- **Why `process.stdout.write`, not `console.log`:** the Node.js runtime prefixes
  `console.log` output with a timestamp, the request id and the level, and the line is no
  longer plain JSON.
- **Alternatives:** Lambda's own JSON log format setting, Powertools for AWS Lambda, X-Ray.
- **At scale:** Powertools for logging, metrics and tracing, and a rule that no request
  body or secret is ever logged (true today, but only by habit).

### 4.15 Tests

- **Unit (77):** the modules take their clients as arguments, so tests pass an object with a
  `send` method that records commands and returns canned answers. No mocking library, no
  network. The signature test uses a digest computed with `openssl`, so the code is not
  checked against itself.
- **Integration (23):** against the deployed stack. They sign and post real HTTP requests
  and poll for the outcome, since the pipeline is asynchronous. Where the outcome is
  "nothing changed" (a late event is ignored), the test waits for the worker's log line for
  that event first, so it does not pass by looking too early.
- **They run one file at a time** because the dead letter queue tests share a queue.
- **The partial batch test** invokes the deployed worker with a deliberately mixed batch and
  checks both its per-record response and the mapping on the queue. The queue test follows
  actual deliveries through the worker log and DLQ. SQS can split a batch sent by a producer
  across several invocations.
- **The delivery order test** shuffles its events by sorting them on a SHA-256 hash of the
  seed and each position. `Math.random` cannot be seeded, so a failure it found could not
  be reproduced. With the hash, a failing seed gives the same order every time.
- **Template validation:** `cfn-lint`, AWS's linter for CloudFormation templates, which also
  understands the SAM transform. It runs in a pinned Python image with a pinned version, so
  the host needs no Python.

### 4.16 Running LocalStack with rootless podman

LocalStack starts function containers through a container socket. Three things made that
work without root:

1. LocalStack runs on a named network and `LAMBDA_DOCKER_NETWORK` names it, so the function
   containers can reach LocalStack. Without it every invocation timed out.
2. The user's podman socket is mounted at `/var/run/docker.sock`, with SELinux labelling
   disabled for the container.
3. `DOCKER_HOST` points at that socket.

The Makefile picks Docker when its daemon answers and podman otherwise, and finds the right
socket. LocalStack is pinned to 4.14.0 (February 2026), the last release that starts
without an account. From 2026.03.0 the image is versioned by date and needs an auth token,
and the open-source repository was archived in March 2026. So the pin is also a limit:
4.14.0 will not get fixes, and the lab depends on that image staying available.

Also worth knowing: LocalStack returns queue URLs with its internal port. The SDK by
default sends SQS requests to the host in the queue URL, so the host-side tools create
their SQS client with `useQueueUrlAsEndpoint: false`.

### 4.17 The smaller settings in the template

None of these needed much debate, but each is a line I should be able to explain.

- **On-demand capacity (`PAY_PER_REQUEST`).** No read and write capacity to plan, and it
  costs nothing while idle. At steady high volume, provisioned capacity with auto scaling is
  cheaper.
- **Point-in-time recovery on.** Continuous backups that can restore the table to any second
  of the last 35 days. The table is the only copy of the event history, so I want it. It is
  billed by stored size. LocalStack accepts the setting, but I have never tried a restore.
- **256 MB of memory.** Lambda gives CPU in proportion to memory. These functions parse a
  little JSON and make a few SDK calls, so 256 MB is plenty. On AWS I would measure with
  Lambda Power Tuning instead of guessing.
- **`x86_64`.** arm64 (Graviton) is about 20% cheaper per GB-second, and with no native
  dependencies my code would run there unchanged. I kept x86_64 because my machine is x86
  and LocalStack runs the function containers natively on it. On AWS I would switch.
- **10 second timeout for ingest and query.** They normally finish well under a second. Ten
  seconds leaves room for SDK retries and stays below API Gateway's 29 second limit on a
  REST integration.
- **Batch size 10, batching window 1 second.** Ten is the default for SQS. The window lets
  Lambda wait up to a second to fill a batch, so a burst becomes a few invocations instead
  of one per message, at the cost of up to a second of latency.
- **Log groups declared with 14 day retention.** Without them Lambda creates its log groups
  on first use, with no expiry and outside the stack, so deleting the stack would leave them
  behind. Declaring them also lets each role point at its own group with `GetAtt`.

## 5. Questions I expect, with honest answers

**Have you run this on AWS?**
No. Only on LocalStack. I know the services' concepts and I have administered AWS accounts,
but this stack has not been deployed to one. The first thing I would check on AWS is IAM.

**Walk me through a webhook.**
Section 1. Then mention the two conditional writes, because they are the point.

**What if the function dies between the DynamoDB write and the publish?**
The carrier sees a timeout or a 5xx and retries. The retry hits the conditional put, reads
the stored event, sees no `publishedAt` and publishes it. The gap that remains is a carrier
that stops retrying. I would close that with an outbox on DynamoDB Streams.

**Why idempotency in two places?**
Different duplicates. Ingest sees the carrier's retries. The worker sees EventBridge's and
SQS's redeliveries, and my own double publishes. Each needs its own check where it happens.

**Is this exactly-once?**
No. Delivery is at least once at every hop. The effects are idempotent, so processing a
message twice gives the same result as once.

**How do you handle out-of-order events? Equal timestamps? A wrong carrier clock?**
Decision 4.10.

**Why not a FIFO queue?**
Decision 4.9. FIFO orders by arrival, I need order by event time.

**Visibility timeout versus function timeout?**
Section 2. Visibility must be the longer one, by a factor of about six.

**What is a partial batch response and what can go wrong with it?**
Section 2. The main trap is returning the list without enabling it on the mapping.

**What happens to a message that can never be processed?**
It fails, becomes visible again, fails again, and after `maxReceiveCount` receives SQS moves
it to the dead letter queue, where it stays up to 14 days. Someone looks at it, fixes the
cause and redrives.

**Explain the key design. Why one table?**
The README's data model section. Start from the access patterns, not from the entities.

**Why is the event id in the sort key and not the timestamp?**
The conditional put can only see the item with the same key. To be unique per event id, the
event id must be the key. Time-ordered keys would need a second item and a transaction, or
a local secondary index.

**What is wrong with your index at scale?**
One partition per status. `STATUS#delivered` grows without bound and takes every write for
delivered shipments. I would add a shard suffix (`STATUS#delivered#0` to `#9`, from a hash
of the shipment id) and query the shards in parallel, or a time bucket in the key if the
listing is always "recent".

**What is a cold start and what did you do about it?**
Section 2. Clients and secrets at module scope, a 14 KB package.

**How do you rotate a signing secret?**
Add the new secret in front of the old one in the parameter. Within five minutes every warm
environment accepts both. Tell the carrier to switch. Remove the old one later.

**Why not check the signature in an authorizer?**
It does not get the body.

**What does least privilege mean here?**
Decision 4.13. Each function's actions and exact resources, and no managed policies.

**How would you monitor it?**
Alarms on: dead letter queue depth above zero, age of the oldest message in the state
queue, Lambda errors and throttles, API Gateway 5xx rate, and a metric for events stored
but not published. A dashboard for the rate of accepted, duplicate and rejected webhooks
per source, built from the structured logs.

**What breaks first under load?**
Probably the status index partition, then the SSM cache if it were per request (it is not),
then DynamoDB write throttling on one hot shipment partition, which is unlikely for
shipments. Lambda concurrency limits would throttle ingest, and carriers would retry.

**How did you test it?**
Decision 4.15.

**What would you do differently?**

- Build the outbox on DynamoDB Streams instead of the direct publish.
- Deploy to a real sandbox account before calling the IAM done.
- Bundle the SDK and use TypeScript.
- Give the read API authentication.
- Put a dead letter queue on the EventBridge targets and alarms on all dead letter queues.
- Use the native SQS redrive.
- Add a TTL or an archive for old events.

## 6. Facts to have ready

- Runtime `nodejs22.x`, ES modules, 14 KB deployment package, no bundled dependencies.
- 20 resources in the template, 26 after the SAM transform.
- 3 functions, 4 queues (2 work, 2 dead letter), 2 rules, 1 bus, 1 table with 1 index.
- 77 unit tests, 23 integration tests. `make test` takes a little over two minutes once the
  images are pulled.
- LocalStack 4.14.0 community, AWS SDK for JavaScript 3.1105.0, `cfn-lint` 1.61.0.
- Replay window 300 seconds. Secrets cache 5 minutes.
- Template defaults: worker timeout 10 s, visibility timeout 60 s, `maxReceiveCount` 5,
  batch size 10, batching window 1 s, log retention 14 days.
- Local deploy: worker timeout 5 s, visibility timeout 5 s, `maxReceiveCount` 3. A poison
  message reaches the dead letter queue in about 20 seconds.
