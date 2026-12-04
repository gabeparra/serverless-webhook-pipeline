# serverless-webhook-pipeline

A personal lab: an event-driven pipeline on the AWS serverless stack that takes signed
shipment-tracking webhooks from carriers, stores each event once, fans it out through
EventBridge to SQS-backed Lambda workers, and keeps a current-state view per shipment that
duplicate and out-of-order deliveries cannot corrupt.

**It has only ever run on [LocalStack](https://github.com/localstack/localstack), an AWS
emulator. I have not deployed it to an AWS account.** The template is written
for AWS and passes `cfn-lint`, but everything this README says "is proven" is proven against
the emulator. [Limitations](#limitations) lists what that leaves open.

I built it because my integration work is mostly this problem (webhooks, retries, keeping
two systems in sync without double-applying anything), and I wanted to work it through on
Lambda, API Gateway, DynamoDB, SQS and EventBridge, defined in one SAM template.

## What it does

- `POST /webhooks/{source}` accepts a shipment event (`created`, `picked_up`, `in_transit`,
  `exception`, `delivered`) signed with HMAC-SHA256 over `timestamp.rawBody`, using a secret
  per source. Bad signatures and timestamps outside a five minute window are rejected.
- The event is written to DynamoDB with a conditional put. A redelivery of the same event id
  gets `200 {"status":"duplicate"}`, not an error and not a second copy.
- The event is published to a custom EventBridge bus. Rules route by `detail-type` to SQS
  queues, each with a dead letter queue.
- A worker Lambda consumes the queue in batches and updates the shipment's state item with a
  conditional update, so an older event that arrives late is ignored. It reports failures
  per message, so one bad message does not send its whole batch back to the queue.
- `GET /shipments/{source}/{shipmentId}` returns the state and the event history.
  `GET /shipments?status=in_transit` lists shipments by status from a secondary index.
- A small script moves messages from the dead letter queue back to the worker queue.

## What it does not do

It is not deployed anywhere, has no users and has seen no real load. The read API has no
authentication. The second queue has no consumer. There are no alarms or dashboards. See
[Limitations](#limitations).

## Architecture

```mermaid
flowchart LR
    carrier([Carrier]) -- "POST /webhooks/{source}<br/>HMAC-SHA256 signature" --> api[API Gateway<br/>REST API]
    client([API client]) -- "GET /shipments/..." --> api
    api --> ingest[ingest<br/>Lambda]
    api --> query[query<br/>Lambda]
    ssm[(SSM Parameter Store<br/>signing secrets)] -. "read at cold start,<br/>cached" .-> ingest
    ingest -- "first: conditional put<br/>(event, once)" --> table[(DynamoDB<br/>single table)]
    ingest -- "then: PutEvents" --> bus{{EventBridge<br/>custom bus}}
    bus -- "rule: shipment.*" --> stateq[[SQS<br/>state queue]]
    bus -- "rule: shipment.exception" --> excq[[SQS<br/>exception queue]]
    stateq -- "batches of up to 10" --> worker[worker<br/>Lambda]
    worker -- "conditional update<br/>(state, if newer)" --> table
    query -- "Query table and GSI1" --> table
    stateq -. "after maxReceiveCount" .-> dlq[[SQS<br/>dead letter queue]]
    dlq -. "scripts/redrive.mjs" .-> stateq
    excq -. "after maxReceiveCount" .-> excdlq[[SQS<br/>dead letter queue]]
```

The SAM template declares 20 resources. After the transform the stack has 26: one table,
one REST API with its deployment and stage, three functions with three API permissions and
one SQS event source mapping, one event bus with two rules, four queues with two queue
policies, three log groups and three IAM roles.

## Quick start

You need a container runtime with compose (Docker, or podman with `podman compose`), Node 22,
`make`, and AWS CLI v2. If `aws` is not installed, the scripts run it from the
`amazon/aws-cli` image instead. No AWS account or credentials are involved.

```sh
make test
```

That one command lints the code, validates the template with `cfn-lint`, runs the unit
tests, starts LocalStack, packages and deploys the stack with
`aws cloudformation package` and `aws cloudformation deploy`, and runs the integration tests
against it. On my machine it takes a little over two minutes once the images are pulled
(LocalStack, the Lambda Node.js 22 base image and a Python image for `cfn-lint`, about 1.7 GB
together).

LocalStack is left running afterwards so you can look around:

```sh
make demo    # sends one shipment's webhooks out of order, with a retry and a forged request
make down    # stops LocalStack and removes its containers, network and build output
make         # lists every target
```

`make demo` prints the responses and the resulting shipment:

```text
1. created (3 h ago)                           202 {"status":"accepted", ...}
2. delivered (5 min ago)                       202 {"status":"accepted", ...}
3. in_transit (90 min ago), arriving late      202 {"status":"accepted", ...}
4. delivered again, a carrier retry            200 {"status":"duplicate", ...}
5. forged request, wrong secret                401 {"error":"invalid_signature"}
```

The shipment ends as `delivered` with `version: 2` (two events changed the state, the late
one did not), and its history lists all three events in carrier time order.

Everything listens on `127.0.0.1:4660`. Set `LOCALSTACK_PORT` to change the port and
`COMPOSE="docker compose"` or `COMPOSE="podman compose"` to pick the runtime yourself.

## Guarantees and the tests behind them

Unit tests are in `test/unit` and need nothing but Node. Integration tests are in
`test/integration` and run against the deployed stack on LocalStack.

| Guarantee                                                                                                                | Test                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A webhook is accepted only with a valid HMAC-SHA256 signature over the timestamp and the raw body.                       | unit `accepts a signature that matches the openssl known answer`; integration `a bad signature is rejected and nothing is stored`, `a body changed after signing is rejected`                     |
| A correctly signed request outside the replay window is rejected.                                                        | integration `a validly signed request with a stale timestamp is rejected`                                                                                                                         |
| An unknown source learns nothing more than a bad signature does.                                                         | integration `an unknown source is rejected exactly like a bad signature`                                                                                                                          |
| A source can rotate its secret without downtime: the current and the previous secret both verify.                        | integration `a source that is rotating its secret is accepted with the current and the previous one`                                                                                              |
| A valid event is stored, published and becomes queryable state.                                                          | integration `a valid signed webhook is accepted and becomes queryable state`                                                                                                                      |
| A redelivered event id is stored once, answered with `duplicate`, and changes state once.                                | integration `a duplicate delivery is acknowledged and changes state once`                                                                                                                         |
| An event that was stored but never published (ingest stopped between the two calls) is published when it is redelivered. | integration `a redelivery of an event that was stored but never published is published`; unit `a failed publish propagates and leaves the event unmarked, so a retry can publish it`              |
| The worker is idempotent: the same SQS message delivered twice changes state once.                                       | integration `the same message delivered twice by SQS changes state once`                                                                                                                          |
| An older event that arrives late never overwrites newer state.                                                           | integration `an older event that arrives late does not overwrite newer state`                                                                                                                     |
| The final state does not depend on delivery order, even for events with equal timestamps.                                | unit `any delivery order, with duplicates, ends in the same state`; integration `two events with the same timestamp end in the same state in either arrival order`                                |
| One poison message does not fail its batch: the other messages are applied once and deleted.                             | integration `the deployed worker returns only the failed record from a mixed batch`; `SQS redrives a poison message and the two valid messages are applied`                                       |
| A message that keeps failing lands in the dead letter queue after `maxReceiveCount` receives.                            | integration `SQS redrives a poison message and the two valid messages are applied`                                                                                                                |
| A dead-lettered message goes back through once its cause is fixed.                                                       | integration `a message that failed on bad table data is applied after the data is fixed and the queue is redriven`                                                                                |
| Rules route by `detail-type`: exceptions reach both queues, everything else only the worker's.                           | integration `an exception event is routed to both queues, any other event only to the worker's`                                                                                                   |
| One correlation id is carried from the webhook through EventBridge and SQS into the worker's log.                        | integration `one correlation id links the webhook, the stored event, the worker's log and the state`                                                                                              |
| Listing by status reads the index newest first and pages with a token.                                                   | integration `listing by status pages through the index, most recent event first`, `a shipment leaves its old status listing when its status changes`                                              |
| No function role has a managed policy, a wildcard action or a resource outside this stack.                               | integration `every function role has only inline statements scoped to this stack's resources` (reads the deployed roles; LocalStack does not enforce IAM, so this is a check of what is declared) |

## The API

### `POST /webhooks/{source}`

Headers:

- `X-Webhook-Timestamp`: Unix time in seconds.
- `X-Webhook-Signature`: `sha256=` followed by the hex HMAC-SHA256 of `<timestamp>.<raw body>`
  with the source's secret.
- `X-Correlation-Id` (optional): carried through the pipeline. Without it the Lambda request
  id is used.

Body:

```json
{
  "eventId": "evt-8c1f",
  "shipmentId": "TRK-1001",
  "type": "shipment.in_transit",
  "occurredAt": "2026-12-03T14:05:00Z",
  "location": "Ocala, FL"
}
```

| Response                             | Meaning                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| `202 {"status":"accepted"}`          | New event, stored and published. State follows asynchronously.                     |
| `200 {"status":"duplicate"}`         | This event id was already stored. Safe to stop retrying.                           |
| `400 invalid_json`/`invalid_payload` | The signature was fine, the content is not. Retrying will not help.                |
| `401 invalid_signature`              | Unknown source, missing or malformed headers, or the signature does not match.     |
| `401 stale_timestamp`                | The signature is valid but the timestamp is more than five minutes from now.       |
| `500 internal_error`                 | Storing or publishing failed. Deliver again: the redelivery completes the publish. |

### `GET /shipments/{source}/{shipmentId}`

Returns `state` (or `null` while the worker has not applied anything yet) and `events`, the
history sorted by carrier time. `404` if nothing is known about the shipment.

### `GET /shipments?status=<status>&limit=<1-100>&nextToken=<token>`

Shipments currently in that status, most recent event first. `nextToken` is returned while
there are more pages.

## Data model

One DynamoDB table, string keys `PK` and `SK`, one global secondary index `GSI1` on
`GSI1PK` and `GSI1SK`.

| Item           | `PK`                             | `SK`              | `GSI1PK`          | `GSI1SK`                              | Written by |
| -------------- | -------------------------------- | ----------------- | ----------------- | ------------------------------------- | ---------- |
| Shipment state | `SHIPMENT#<source>#<shipmentId>` | `STATE`           | `STATUS#<status>` | `<lastEventAt>#<source>#<shipmentId>` | worker     |
| Shipment event | `SHIPMENT#<source>#<shipmentId>` | `EVENT#<eventId>` | not set           | not set                               | ingest     |

The table is designed from the access patterns, and every one of them is a key lookup or a
`Query`. Nothing scans.

| #   | Access pattern                               | Operation                                                                  | Key                           |
| --- | -------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------- |
| 1   | Store an event unless it is already there    | `PutItem`, condition `attribute_not_exists(PK)`                            | event item                    |
| 2   | Read the stored copy of a duplicate          | `GetItem`, consistent read                                                 | event item                    |
| 3   | Mark an event as published                   | `UpdateItem`, `SET publishedAt`                                            | event item                    |
| 4   | Move the state forward if the event is newer | `UpdateItem`, condition `attribute_not_exists(PK) OR orderKey < :orderKey` | state item                    |
| 5   | Get a shipment with its history              | `Query` on the table                                                       | `PK = SHIPMENT#<source>#<id>` |
| 6   | List shipments in a status, newest first     | `Query` on `GSI1`, descending                                              | `GSI1PK = STATUS#<status>`    |

Why the keys look like this:

- **One partition per shipment.** The state item and the events share a partition key, so
  pattern 5 is one `Query` that returns everything about a shipment. The source is part of
  the key because two carriers can issue the same tracking number.
- **The event id is the sort key.** A conditional write can only look at the item it is
  about to write, the one with the same primary key. For "store once per event id" to be a
  single atomic write, the event id has to be in the key. The price is that history is not
  sorted by time in the table. A shipment has a handful of events, so the query function
  sorts them in memory.
- **The index is sparse.** Only state items have `GSI1PK` and `GSI1SK`, so event items are
  not copied into the index. The worker rewrites both attributes in the same update that
  changes the status, which is what moves a shipment from one status listing to the next.
- **`#` is the separator**, and validation rejects it in every identifier, so one shipment's
  keys cannot be made to look like another's.

## Design notes

The reasoning, the alternatives and what would change at production scale are in
[docs/INTERVIEW_NOTES.md](docs/INTERVIEW_NOTES.md). The short version:

- **Idempotency is needed twice.** Carriers retry webhooks, and EventBridge and SQS both
  deliver at least once. The conditional put at ingest keeps the history free of duplicates,
  and the conditional update in the worker keeps the state right when a message is delivered
  again. Neither replaces the other.
- **Store, then publish, then mark.** The DynamoDB write and the EventBridge publish cannot
  be made atomic. Ingest stores first, publishes, then stamps `publishedAt` on the stored
  event. If it fails in between, the carrier gets a `500`, retries, and the retry finds an
  event without `publishedAt` and publishes it. A retry of an event that is already
  published is acknowledged without publishing again.
- **State is ordered by the carrier's clock, not by arrival.** The state item stores an
  order key, `occurredAt#rank#eventId`, and an event is applied only if its key is greater.
  The comparison runs inside DynamoDB as the condition of the write. Because the key is a
  total order, any delivery order ends in the same state. The rank (the position of the
  status in the lifecycle) only breaks ties between events with the same timestamp.
- **A failed condition is not an error.** It means the event is a duplicate or older than
  the state, and the message is acknowledged. Every other failure is reported for that one
  message through `batchItemFailures`, retried, and after `maxReceiveCount` receives moved
  to the dead letter queue.
- **The signing secrets are in one SSM `SecureString` parameter**, read at cold start and
  cached for five minutes. Each source maps to a list, so a current and a previous secret
  can both be valid while a carrier rotates. The deploy script writes the parameter, because
  CloudFormation cannot create a `SecureString` and a secret does not belong in a template.
- **The IAM roles are written out by hand.** The SAM `Policies` shortcut attaches AWS managed
  policies that allow log and queue actions on every resource in the account. Each role here
  names the one log group, table, index, bus, queue or parameter its function uses.
- **The functions have no dependencies to bundle.** They import AWS SDK v3 from the
  `nodejs22.x` runtime. Handlers only build the clients and translate the event. The logic
  is in small modules that take the clients as arguments, so the unit tests pass fakes and
  never touch the network.
- **Logs are one JSON object per line** with the correlation id, written to stdout.

## Deploying

### To LocalStack (what `make test` does)

`scripts/deploy-local.sh` runs the same two CloudFormation commands the SAM CLI wraps. No SAM
CLI is needed: LocalStack applies the `AWS::Serverless` transform itself, like CloudFormation
does.

```sh
aws cloudformation package --template-file template.yaml \
  --s3-bucket webhook-pipeline-artifacts --output-template-file .build/packaged.yaml
aws cloudformation deploy --template-file .build/packaged.yaml --stack-name webhook-pipeline \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND \
  --parameter-overrides StageName=local WorkerTimeoutSeconds=5 \
    QueueVisibilityTimeoutSeconds=5 MaxReceiveCount=3
```

The Makefile points these at LocalStack through `AWS_ENDPOINT_URL` with the throwaway
credentials `test`/`test`. The local deploy shortens the visibility timeout to five seconds
and `maxReceiveCount` to three so the dead letter queue tests finish in about twenty seconds
each. The template defaults (60 seconds, five receives) are the values I would start from on
AWS.

### To AWS (written down, never run by me)

These are the commands I would use against a real account. **I have not run them.** Expect
to find things the emulator did not show, IAM first of all.

```sh
aws cloudformation package --template-file template.yaml \
  --s3-bucket <your-artifact-bucket> --output-template-file packaged.yaml
aws cloudformation deploy --template-file packaged.yaml --stack-name webhook-pipeline \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND
```

Then write the signing secrets (the stack output `SecretsParameterName` has the name):

```sh
aws ssm put-parameter --name /webhook-pipeline/webhook-secrets --type SecureString \
  --value '{"acme":["<secret from the carrier>"]}'
```

## Layout

```text
template.yaml              SAM template: every resource, role and parameter
compose.yaml               LocalStack, pinned
Makefile                   all the commands
src/handlers/              three thin Lambda handlers: ingest, worker, query
src/lib/                   the logic, as small modules that take AWS clients as arguments
scripts/deploy-local.sh    package, deploy, write the secrets, warm up the worker
scripts/redrive.mjs        list the dead letter queue or move it back to the worker queue
scripts/demo.mjs           the walk-through behind `make demo`
test/unit/                 77 tests, no AWS
test/integration/          23 tests against the deployed stack
docs/INTERVIEW_NOTES.md    decisions, alternatives, and the AWS concepts from first principles
```

## Limitations

- **Emulator only.** Every run was on LocalStack 4.14.0 (community image). Nothing here has
  touched an AWS account, so nothing here is evidence of how it behaves on AWS.
- **The emulator version is frozen.** 4.14.0 is the last LocalStack release that starts
  without an account. Later images need an auth token, so this pin will not get fixes.
- **IAM is not proven.** LocalStack community does not enforce IAM or resource policies. A
  missing permission in a role, or a mistake in the queue policies that let EventBridge
  send to SQS, would not have shown up. The roles are checked by `cfn-lint` and by a test
  that reads them back, which says they are narrow, not that they are sufficient.
- **No real scale, concurrency, throttling, cold starts or cost.** Function containers on
  LocalStack start in a second or two and stay warm. The batching and polling behaviour of
  the SQS event source is LocalStack's imitation of Lambda's.
- **Short timeouts locally.** The tests run with a five second visibility timeout, the same
  as the worker timeout. On AWS the visibility timeout should be several times the function
  timeout, which is what the template defaults do.
- **The read API is open.** `GET /shipments` has no authentication or authorization.
- **No throttling, WAF or usage limits on the webhook endpoint**, and no reserved
  concurrency on the functions.
- **The store-then-publish gap is narrowed, not closed.** If a carrier gives up retrying
  after a failed publish, the event stays stored and unpublished. Such events can be found
  (they have no `publishedAt`), but nothing sweeps them. An outbox on DynamoDB Streams would
  close the gap.
- **The exception queue has no consumer.** It shows the routing. A test reads it directly.
- **No dead letter queue on the EventBridge targets**, so an event that EventBridge cannot
  deliver to a queue after its own retries would be dropped.
- **The status index has one partition per status.** That is a hot partition once a status
  holds many shipments or changes very often. The notes describe the sharding I would add.
- **Event history is kept forever.** No TTL and no archive.
- **All signing secrets share one parameter** and are rotated by hand.
- **The functions use the SDK version the runtime ships**, which AWS updates on its own
  schedule. The dev dependencies are pinned to the versions in the Lambda base image I
  tested with (3.1105.0, and 3.996.7 for `@aws-sdk/util-dynamodb` through an npm override).
- **No alarms, dashboards or tracing.** There are structured logs and nothing that watches
  them.
- The [CI workflow](.github/workflows/ci.yml) packages the same SAM template and exercises
  the LocalStack deployment. Its jobs use emulated AWS services throughout.

## License

MIT, see [LICENSE](LICENSE).
