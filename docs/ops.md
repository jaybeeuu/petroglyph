# Operations

This document covers maintainer-only concerns: AWS account structure, developer authentication, and deployment prerequisites. It is not required reading for contributors who only need to run the project locally.

---

## AWS Account Structure

Petroglyph runs in a dedicated AWS account under an AWS Organization. The organization management account is used only for billing and org admin — no Petroglyph resources are deployed there.

```
AWS Organization (management account)
└── petroglyph   ← all Petroglyph resources live here
```

This gives clean billing isolation and limits the blast radius of any infrastructure mistake to the Petroglyph account.

## AWS Authentication

Access is via **AWS IAM Identity Center** (SSO), hosted in `eu-west-2`. There are no long-lived IAM user access keys.

To authenticate from a terminal:

```sh
aws sso login --profile petroglyph-admin
```

The SSO session is valid for 8 hours. After it expires, run the command again.

To verify authentication:

```sh
aws sts get-caller-identity --profile petroglyph-admin
```

Expected output:

```json
{
  "UserId": "...",
  "Account": "<ACCOUNT_ID>",
  "Arn": "arn:aws:sts::<ACCOUNT_ID>:assumed-role/AWSReservedSSO_AdministratorAccess_.../..."
}
```

### Profile reference

| Profile            | Permission set      | Use                      |
| ------------------ | ------------------- | ------------------------ |
| `petroglyph-admin` | AdministratorAccess | All Terraform + AWS work |

### First-time CLI setup

If setting up on a new machine:

```sh
aws configure sso
```

| Prompt                    | Value                                                          |
| ------------------------- | -------------------------------------------------------------- |
| SSO session name          | `petroglyph`                                                   |
| SSO start URL             | Obtain from IAM Identity Center → Dashboard in the AWS console |
| SSO region                | `eu-west-2`                                                    |
| SSO registration scopes   | (press Enter for default)                                      |
| CLI default region        | `eu-west-2`                                                    |
| CLI default output format | `json`                                                         |
| CLI profile name          | `petroglyph-admin`                                             |

---

## Deployment Prerequisites

Before running `terraform apply` for the first time, the bootstrap resources must be created. Run the bootstrap script from `packages/infra/`:

```sh
./scripts/bootstrap.sh --profile petroglyph-admin
```

This creates and verifies the following (bucket names embed your AWS account ID to guarantee global S3 uniqueness):

| Resource           | Name pattern                                               | Purpose                                                                                                                                                            |
| ------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S3 bucket          | `petroglyph-terraform-state-<ACCOUNT_ID>`                  | Terraform remote state storage                                                                                                                                     |
| DynamoDB table     | `petroglyph-terraform-locks`                               | Terraform state locking                                                                                                                                            |
| S3 bucket          | `petroglyph-lambda-artifacts-<ACCOUNT_ID>`                 | Lambda deployment ZIP artifacts                                                                                                                                    |
| IAM managed policy | `petroglyph-github-actions-deploy-<ENVIRONMENT>`           | Deploy permissions (platform half), one policy per environment; bootstrap.sh converges each to the checked-in document on drift                                    |
| IAM managed policy | `petroglyph-github-actions-deploy-<ENVIRONMENT>-workloads` | Deploy permissions (DynamoDB tables, Lambda functions, SQS queues and their event-source mappings); split out because IAM caps a managed policy at 6144 characters |
| IAM role           | `petroglyph-github-actions-deploy-<ENVIRONMENT>`           | OIDC deploy role for the `production` and `qa` GitHub environments                                                                                                 |
| IAM role           | `petroglyph-github-actions-plan`                           | Read-only role assumed by the PR-time terraform plan workflow                                                                                                      |

### Environments

The stack runs in two persistent Terraform workspaces on the same S3 backend key (`petroglyph/terraform.tfstate`; workspaces namespace the state under `env:/<workspace>/…`):

| Environment  | Terraform workspace | GitHub environment | Custom domain           | Purpose                                                      |
| ------------ | ------------------- | ------------------ | ----------------------- | ------------------------------------------------------------ |
| `production` | `production`        | `production`       | `api.petroglyph.page`   | The live tier. Main-only; the PR merge is the deploy gate.   |
| `qa`         | `qa`                | `qa`               | (raw `execute-api` URL) | The deployed-smoke tier; carries the Graph stub in `up9y.4`. |

`.github/workflows/deploy.yml` runs both deploy jobs from the shared build/package artifacts. Each job takes its GitHub environment, Terraform workspace and `api_custom_domain` from job-level values, so the production job is unchanged and the QA job deploys its own workspace. The job creates the workspace if it does not exist (`terraform workspace select qa || terraform workspace new qa`).

The QA tier's resources are provisioned once by an admin, exactly as production was: the deploy role's managed policy manages existing staged/serving resources but does not grant bucket creation, so a first-time apply runs as `petroglyph-admin` (`./scripts/tf-apply.sh --workspace qa`). After that the `deploy-qa` job maintains the tier on each merge.

#### What the deploy workflow's tests prove

`packages/infra/src/deploy-workflow.test.ts` runs each deploy job's own `run:` scripts against stub `terraform`, `aws` and `pnpm` binaries. It asserts what the steps do, not that particular lines exist: every zip is uploaded and applied under a key derived from its content hash, the upload is skipped when that key is already in the bucket, the workspace step selects or creates the workspace with `TF_WORKSPACE` unset, and each job's custom domain reaches `terraform apply`. Every test executes a whole deploy job, and every job runs the workspace step. Reverting the `TF_WORKSPACE` fix from #185 therefore turns all eight tests red.

The line drawn: a step is covered by executing it whenever it ends in a command this repository can stub. A structural assertion is kept only where GitHub owns the seam — a job's `environment`, which decides which deploy role `secrets.AWS_ROLE_ARN` resolves to — and even there it is asserted against the workspace the job actually selects, so the two cannot drift apart. Action versions, cache keys, `needs` and artifact download are not covered locally; a Deploy run is their proof.

### QA quiesce (SQS event source mappings)

An idle QA still costs money. A Lambda SQS event source mapping long-polls its queue whether or not a message exists, and **every empty receive is a billed request**: polling measured 937,587 empty receives a month across both workspaces against a 1,000,000/month free tier ([Auditing idle SQS requests](#auditing-idle-sqs-requests)). The mappings are therefore Terraform-managed state, not a manual afterthought — `enabled = local.sqs_esm_enabled`, which resolves to `false` in the `qa` workspace while `var.qa_quiesced` keeps its default of `true`. The local only honours the variable for the `qa` workspace, so production's five SQS mappings are enabled whatever the variable says.

Five mappings are covered (`processor_ingest_queue`, `sync_worker_queue`, `adapter_delta_trigger_queue`, `staging_dispatch_staged_events`, `profile_purge_worker_queue`). The three DynamoDB-stream mappings (`event_log`, `sync_profiles`, `sync_jobs`) are not: stream polling is not billed, and disabling it risks a stale iterator. The `sync_profiles` one feeds the profile-purge stream handler, which enqueues to the purge queue; because the purge worker's SQS mapping is quiesced with the rest, a deleted profile waits in that queue while QA is quiesced instead of being purged.

**Normal operation is automatic.** `deploy-qa` applies with `-var="qa_quiesced=false"` so the deployed smoke runs against live mappings, then the `quiesce-qa` job re-applies the QA workspace with the default after `smoke-qa` (`if: always()`, so a failed smoke still leaves QA quiet). `quiesce-qa` does not gate `deploy-production`; it is cost hygiene, not correctness.

A message sent to a quiesced mapping's queue simply waits — nothing is lost.

#### Check which state QA is in

```sh
aws lambda list-event-source-mappings --region eu-west-2 --profile petroglyph-admin \
  --query 'EventSourceMappings[?contains(EventSourceArn, `:sqs:`) && contains(EventSourceArn, `qa`)].{queue:EventSourceArn,state:State,reason:StateTransitionReason}' \
  --output table
```

Quiesced QA shows all five `petroglyph-*-qa` queues `Disabled` with `StateTransitionReason` `USER`; during a deploy they read `Enabling`/`Enabled`. `Disabling`/`Enabling` are transient — re-run the command rather than re-applying. `packages/infra/scripts/audit-sqs-idle-requests.sh` prints the same states alongside per-queue `NumberOfEmptyReceives`, which is the number to watch after a quiesce: zero empty receives in the quiesced window.

#### Quiesce or unquiesce by hand

You only need this when QA has to be awake outside a deploy — a manual end-to-end test, for example. `scripts/tf-apply.sh` is not the tool for it: it passes only the API artifact variables, so its plan would propose destroying the other Lambdas and abort on the destroy guard. Apply the same `-var` set as the `Terraform apply` step of `.github/workflows/deploy.yml`, or target the five mappings:

```sh
cd packages/infra
terraform init -reconfigure \
  -backend-config="bucket=petroglyph-terraform-state-<ACCOUNT_ID>" \
  -backend-config="key=petroglyph/terraform.tfstate" \
  -backend-config="region=eu-west-2" \
  -backend-config="dynamodb_table=petroglyph-terraform-locks" \
  -backend-config="encrypt=true"
terraform workspace select qa

# `api_zip_s3_bucket` and `api_zip_s3_key` have no defaults, so they are required
# even for a targeted apply. Read the deployed key from state rather than guessing:
#   terraform state show aws_lambda_function.petroglyph_api | grep s3_key

# Unquiesce: QA's five SQS mappings poll again.
terraform apply -refresh=false -var="qa_quiesced=false" \
  -var="api_zip_s3_bucket=<LAMBDA_ARTIFACT_BUCKET>" -var="api_zip_s3_key=<current key>" \
  -target=aws_lambda_event_source_mapping.processor_ingest_queue \
  -target=aws_lambda_event_source_mapping.sync_worker_queue \
  -target=aws_lambda_event_source_mapping.adapter_delta_trigger_queue \
  -target=aws_lambda_event_source_mapping.staging_dispatch_staged_events \
  -target=aws_lambda_event_source_mapping.profile_purge_worker_queue

# Quiesce again when finished (the default, so dropping the flag is enough).
terraform apply -refresh=false \
  -var="api_zip_s3_bucket=<LAMBDA_ARTIFACT_BUCKET>" -var="api_zip_s3_key=<current key>" \
  -target=aws_lambda_event_source_mapping.processor_ingest_queue \
  -target=aws_lambda_event_source_mapping.sync_worker_queue \
  -target=aws_lambda_event_source_mapping.adapter_delta_trigger_queue \
  -target=aws_lambda_event_source_mapping.staging_dispatch_staged_events \
  -target=aws_lambda_event_source_mapping.profile_purge_worker_queue
```

Do not disable the mappings in the AWS console — that is drift the next `terraform apply` reverts. Change `var.qa_quiesced` through Terraform so the state and the account agree.

### Catch-up sweep (scheduled delta bells)

Webhooks are best-effort: Graph may never deliver one. The sweep is the reliability net — `petroglyph-adapter-catch-up-<workspace>` runs on an EventBridge schedule (`var.adapter_catch_up_schedule`, default `rate(6 hours)`), scans the token vault, and enqueues one delta-trigger bell per connection into `petroglyph-delta-trigger-<workspace>.fifo`. The adapter then walks the delta exactly as it would for a webhook.

- A connection with `reconnectRequired: true` is skipped — no walk can succeed until a human reconnects it, so belling it would only fill the DLQ.
- A vault row that fails the connection schema is skipped and logged — `[ingest-onedrive] skipping malformed connection in token vault: <userId>:<provider> — <field>: <reason>`, or `unknown` when even the identity is unreadable. The sweep still bells the healthy connections, so the skipped connection gets no bells until its row is repaired. A reconnect (`POST /onedrive/connect`) rewrites the whole row and clears the error. A systemic schema break is loud, not silent: N malformed rows emit N ERROR lines per sweep.
- The dedupe identity is `<userId>:<provider>:<bucket>`, where the bucket is an epoch-aligned five-minute window, the same length as the SQS deduplication window. The queue publishes the sha256 of that identity as `MessageDeduplicationId`, so the id on the wire is a 64-character hex digest — read it as opaque, and do not expect to parse a user id out of it. The buckets are aligned to the epoch, not to the first send, so the collapse window is five minutes minus the distance from the send to the next boundary: a retry before the boundary collapses, a retry after it re-bells, and the re-bell costs one no-op walk because the stored deltaLink is unchanged. A unit test in `packages/ingest-onedrive/src/catch-up.test.ts` pins that boundary behaviour.
- The rule is gated on `local.sqs_esm_enabled` like the queue consumers, so a quiesced QA does not enqueue bells nothing will drain.
- The sweep is sequential: one bell per connection, sent one at a time, inside the function's 60 s `timeout`. A send costs 20–50 ms, so a few hundred connections fit and a few thousand do not. Past that size Lambda kills the invocation mid-sweep, and the retry restarts at the first connection. A larger vault needs a bounded send pool (about 8 in flight) plus a deadline that throws at about 45 s, so the invocation fails visibly instead of being killed. Treat `timeout` and `var.adapter_catch_up_schedule` as one setting.

Check it ran:

```sh
aws events list-rules --region eu-west-2 --profile petroglyph-admin \
  --name-prefix petroglyph-adapter-catch-up --query 'Rules[].[Name,ScheduleExpression,State]' --output table
aws logs tail /aws/lambda/petroglyph-adapter-catch-up-production --since 12h --profile petroglyph-admin
```

To force a sweep outside the schedule, invoke the function directly; to bell a single connection instead, send the message by hand (see the Delivery 1 runbook in `.working-docs/`).

### Sync Now (manual bell)

`POST /profiles/{id}/sync-trigger` enqueues one delta bell for the caller's OneDrive connection and answers `202 { "status": "queued" }`. It is the third producer of the bell body, beside the sweep and the adapter's own page continuation, and it publishes the same body to the same queue. The API does no work itself: no Graph call, no token resolution, no job record. The adapter walks and the plugin keeps polling `GET /profiles/{id}/files`. A `404` answers an unknown profile, a `410` one that carries `deletedAt`, and two `409s` answer instead of a bell — `no_connection` when onboarding never stored a connection, `reconnect_required` when the grant is dead.

The plugin's `syncNow()` calls this endpoint before it drains the feed, so a press asks for a walk and then reads `GET /profiles/{id}/files` a moment later. The press does not wait on the server: the plugin re-checks the feed twice, 2500 ms apart, stops early when a file arrives, and otherwise reports `Sync requested - new files will arrive on the next poll`. A trigger that fails, or a `409` that does not stop the sync, still falls through to the drain; a `401`, a `410` and the two 409s above stop it. Aborting (plugin unload) cancels the wait, so nothing is written or reported afterwards.

A press answers `202` even when SQS collapses the message, so read `202` as "a bell is enqueued", not "a second walk will start". The dedupe identity here is the connection alone (`<userId>:<provider>`), with no time bucket, so every press inside one five-minute window collapses into the first.

### Delta catch-up progress and a stalled walk

One invocation walks at most one profile. A bell covering several profiles walks the first and enqueues each remaining profile as its own continuation message, so every profile gets its own invocation; a continuation names its `profileId` and walks only that profile. Two budgets bound each walk, both in `packages/ingest-onedrive/src/delta/delta-walk.ts`: `DEFAULT_PAGE_BUDGET` is 20 pages and `DEFAULT_TIME_BUDGET_MS` is 180 s of the adapter's 300 s timeout. A walk that stops at the first page boundary past either leaves its profile's cursor row untouched and hands a continuation naming that profile and carrying the `@odata.nextLink` it stopped on to the queue; the dedupe id is hashed from `profileId:resumeLink`, so two sends of the same resume point collapse. A walk that reaches the terminal `@odata.deltaLink` stores that link and enqueues no continuation, which ends the catch-up for that profile. A stored cursor therefore always names a finished walk. If a continuation message is lost, the next nudge restarts from the last terminal cursor and re-walks pages already landed; the event log dedupes the repeats, so nothing is lost.

The time budget is what stops a normal catch-up; the page budget is the backstop. A production drive of about 1k items is five pages of 200, and at the 24-29 s a page measured on 2026-11-14 that walk costs about 125 s by extrapolation — so it finishes in one bell and enqueues nothing. One bell holds five pages while they average under 36 s (180 s / 5); the page budget binds only when pages average under 9 s, and it is what guarantees the walk ends however dear a page is.

The continuation is the only thing that carries a deferred walk forward. A bell that is dropped, dead-lettered or never sent leaves no pending work, and nothing retries it until the next scheduled sweep (default `rate(6 hours)`) re-bells the connection. That bell starts from the last terminal cursor and re-walks the pages already landed; the event log dedupes the repeats, so nothing is lost. Read the depth of `petroglyph-delta-trigger-<workspace>.fifo` and its DLQ ([Checking for stuck messages](#checking-for-stuck-messages)) before calling a catch-up healthy.

Every bell writes one progress line, on the deferred, failed and terminal paths alike. Every line written through the adapter's shared sink starts with its level token — `INFO`, `WARN` or `ERROR` — so the level is what an operator filters or alarms on:

```
<LEVEL> [adapter] delta run for <userId>/<provider> <outcome>: <N> page(s) completed, <remaining>, <L> landed, <D> deleted, <S> skipped
```

`more remain` means the walk deferred and enqueued a continuation, or that other profiles were handed on as continuations. `0 remaining` means it reached the terminal change token and no profiles remain. A deferred line is the overflow path, not a fault, and its page count says which budget it spent. Twenty pages with more remaining means the page budget ran out, so the drive exceeds 20 pages — over 4,000 items at a full page — and the continuation is doing its job. Fewer pages means the time budget ran out, so pages are dear: that is the line to watch, because the catch-up then takes a chain of bells rather than one. The level carries the same distinction: `WARN` for a deferred walk, `INFO` for a completed one, `ERROR` only for a failure. A deferred walk also logs `[adapter] delta walk deferred for <userId>/<provider>: <N> page(s) completed, more remain — continuation enqueued` before the bell's line, also at `WARN`. A failed walk logs `[adapter] delta walk failed for profile <profileId> after <N> page(s): <cause>` first, then the same line with `outcome: failed`, and SQS redelivers the bell. The cause names why the walk stopped. `reason=` and `unresolved=<n>` always appear. `status=` appears when the failing page carried one, and `errorCode=` appears when Graph named an error; both appear together when both exist. `ids=<item ids>` appears only when at least one change could not be placed. A wedged connection therefore names its own blocker instead of needing a manual Graph probe.

Three constraints bound how much those budgets buy. They bound pages, not items: a page can carry up to 200 items and landing is the expensive half — a production page of 73 files took about 84 s — so one slow page can still outrun the timeout. The time budget is checked at a page boundary, never mid-page, because landing a page is not interruptible: the 120 s between the budget and the timeout is the reserve the page in flight draws on. That reserve covers the slowest page recorded, 84 s, with 36 s to spare — 179 s of pages plus 84 s is 264 s of the 300 s — so a page dearer than about 120 s runs out the timeout, and that is a redelivery rather than a stalled walk. The adapter timeout and the delta-trigger queue's visibility timeout are both 300 s, so a redelivered bell arrives only after the full window. The cursor row never holds a mid-walk position: a deferred walk leaves the last terminal `@odata.deltaLink` in place, so `delta_tokens` shows the last finished position and the queue depth shows whether a catch-up is in flight (see below).

Memory follows the page, not the drive. `walkDelta` requires a `handlePage(events)` callback and awaits it before it requests the next page, so an invocation holds one page and that page's landing work, and keeps nothing once the callback returns. The change token is written only at the terminal `@odata.deltaLink` after the last page is landed, so it never advances over an unlanded page. The earlier design landed every page at the end of the walk: a full walk over 96 PDFs at the default 128 MB died with `Runtime.OutOfMemory` after 78 s (`petroglyph-63vq`), and three redeliveries put the bell on the DLQ with nothing staged. Measured peak heap growth now: 3 MB at 96 items and 2 MB at 960 items. The function keeps `memory_size = 1024` in `packages/infra/lambda_staging.tf` as headroom for one large page, and `DEFAULT_PAGE_BUDGET` remains the whole-walk safety net. Deduplication is per page, so an item that appears on two pages is landed twice and only the event log's put-if-absent absorbs the repeat.

### Diagnosing a catch-up that stopped

`MicrosoftGraphClient` (`packages/ingest-onedrive/src/tokens/graph-client.ts`) sends no `AbortSignal`, so a stalled Graph socket outlives every deadline the invocation is meant to respect, the page budget included.

The first production stall (2026-11-04) logged `INIT_START` and `START`, then no `END`, no `REPORT` and no `Task timed out` line for 40 minutes, while the bell stayed invisible on the queue. Why the runtime wrote nothing is **undetermined**: a hung request explains a 40-minute walk, not the silence, and the same runtime does report its failures here — an out-of-memory walk at 78 s logged `REPORT … Status: error` (`petroglyph-63vq`). Four checks settle it, in this order:

1. Query the whole log group, not one filtered stream, over the bell window: `filter @type = "REPORT"` plus the request id, and count the log streams in that window. This separates "never written" from "never looked at".
2. Read the adapter function's `Timeout` and `LastModified` and its event source mapping as they were at the incident time. A deploy between the reading and the incident makes a 40-minute invocation possible.
3. Read the Lambda `Duration` and `Errors` CloudWatch metrics, which do not depend on log lines.
4. Check the receive count on the bell. `maxReceiveCount` is 3, so a genuine timeout would have produced up to three `START` lines in that window.

The adapter still lacks the instrumentation that would make this quick: a per-bell start line carrying the `messageId`, `ApproximateReceiveCount` and page index.

### Auditing idle SQS requests

`packages/infra/scripts/audit-sqs-idle-requests.sh` answers one question: is the account's SQS request volume idle polling or real work, and which queues produced it. It sums four metrics per queue over the window — `NumberOfEmptyReceives` for the idles, `NumberOfMessagesSent`/`Received`/`Deleted` for the work — then prints the event source mapping states, so a queue that is still polling is visible beside the number it produced.

Run it after any change to the poller set — quiescing or unquiescing QA, adding a consumer, retiring the legacy path — and whenever an SQS usage notification arrives:

```sh
cd packages/infra
./scripts/audit-sqs-idle-requests.sh   # defaults: --profile petroglyph-admin --region eu-west-2 --days 30
```

`--days` caps at 63, which is how long CloudWatch keeps 1-hour datapoints. Queues are discovered from the CloudWatch metric dimensions rather than `sqs:ListQueues`, so history for a queue that no longer exists still appears — that is usually the point.

An expired SSO session fails loudly here: the script runs under `set -euo pipefail`, so the first CloudWatch call aborts it with the AWS credential error on stderr. The script's account header prints empty in that case, so read the error rather than the header. The DLQ-depth loop in [Checking for stuck messages](#checking-for-stuck-messages) is not as kind — it sends `get-queue-url`'s stderr to `/dev/null` — so an expired session there reads as eight absent queues rather than an auth error. Confirm the session with `aws sts get-caller-identity` before believing either.

The last line before the mapping table is the verdict:

- `Verdict: empty receives dominate (N:1) — idle polling, not real traffic.` The bill is pollers long-polling empty queues. Quiesce or accept it; there is no bug to chase.
- `Verdict: real traffic is comparable to empty receives — investigate before redesigning anything.` Something is producing or redelivering. Find the producer or the poison message ([Checking for stuck messages](#checking-for-stuck-messages)) before touching the transport.
- `Verdict: zero messages in the window — every request was an empty receive.` The fully idle case.

**Baseline (30 days to 2026-10-24):** 937,587 empty receives against 1 message sent and 4 received — 93.8% of the 1,000,000/month free tier. Production's four SQS mappings were 723,946 of it, QA's four were 213,641, and all eight DLQs were 0. After quiesce the shape to expect is QA at 0 empty receives for the quiesced window while production keeps producing them at the rate its four pollers set: that is the model working, not a fault.

The redesign that would delete the idle requests outright is deferred; its measured attribution, the reasons and the revisit triggers are recorded in the `petroglyph-88t7` bead (`bd show petroglyph-88t7`).

### Checking for stuck messages

Nothing alerts on a dead-letter queue. The four DLQ depth alarms were deleted because none carried `alarm_actions` and `packages/infra` holds no `aws_sns_topic`: they cost ~$0.10 each per month and could not notify anyone. The DLQs themselves stay — they are the failure sink for poison messages — so their depth has to be read by hand, after any deploy or change that touches ingestion, sync or staging.

DLQ depth is the SQS metric `ApproximateNumberOfMessagesVisible`. One loop covers every queue in both workspaces:

```sh
for queue in \
  petroglyph-ingest-dlq-production \
  petroglyph-sync-jobs-dlq-production \
  petroglyph-staged-events-dlq-production.fifo \
  petroglyph-delta-trigger-dlq-production.fifo \
  petroglyph-profile-purge-dlq-production \
  petroglyph-ingest-dlq-qa petroglyph-sync-jobs-dlq-qa \
  petroglyph-staged-events-dlq-qa.fifo petroglyph-delta-trigger-dlq-qa.fifo \
  petroglyph-profile-purge-dlq-qa; do
  url=$(aws sqs get-queue-url --region eu-west-2 --profile petroglyph-admin \
    --queue-name "$queue" --query QueueUrl --output text 2>/dev/null) \
    || { echo "$queue absent"; continue; }
  depth=$(aws sqs get-queue-attributes --region eu-west-2 --profile petroglyph-admin \
    --queue-url "$url" --attribute-names ApproximateNumberOfMessages \
    --query Attributes.ApproximateNumberOfMessages --output text)
  echo "$queue $depth"
done
```

All zeros means nothing is stuck. A non-zero count is a message that failed three receives on its source queue: read it with the snippet below, then replay it to the source queue or delete it once the cause is fixed. Nothing consumes a dead-letter queue — no event source mapping targets one — so a stuck message never clears itself; it expires at the four-day default retention, which is the whole window for acting on it. A quiesced QA mapping ([QA quiesce](#qa-quiesce-sqs-event-source-mappings)) stops consuming its source queue, so mid-quiesce messages pile up there instead of reaching the DLQ.

```sh
# Read one message from a queue: set its name, as printed in the loop's first column.
queue=petroglyph-ingest-dlq-production
url=$(aws sqs get-queue-url --region eu-west-2 --profile petroglyph-admin \
  --queue-name "$queue" --query QueueUrl --output text)
aws sqs receive-message --region eu-west-2 --profile petroglyph-admin \
  --queue-url "$url" --max-number-of-messages 1
```

Re-adding an alarm that reaches someone is documented in [Observability](../ARCHITECTURE.md#observability).

### SSM parameter namespacing

Every SSM parameter is namespaced by Terraform workspace: `/petroglyph/<workspace>/<category>/<leaf>`. Before the QA tier the parameters were global (`/petroglyph/<category>/<leaf>`), which two workspaces would fight over. The Lambda roles' `ssm:GetParameter` grants and `*_SSM_PATH` environment variables follow the workspace automatically. Production also has the values migrated once (see [SSM parameter migration](#ssm-parameter-migration-one-time)). [Secrets](#secrets) covers who reads each value and how to regenerate one.

### Guardrails

- **Granular policy**: the deploy managed policies (`petroglyph-github-actions-deploy-production` and its `-workloads` sibling) are explicit-actions-only. Never add `"Action": "*"`. The workload statements — `DynamoDbProjectTables`, `LambdaProjectFunctions`, `ProjectQueues` — grant on **environment-scoped wildcards** (`table/petroglyph-*-<env>`, `function:petroglyph-*-<env>`, queue `petroglyph-*-<env>(.fifo)`) so a new table, function or queue needs no bootstrap run and no policy edit. The policy is per environment, so the wildcard cannot reach the other environment; `petroglyph-terraform-locks` is named explicitly because its name carries no environment. Everything outside those statements is named by hand, and a new _kind_ of resource or AWS service still extends `bootstrap.sh`. Statements whose actions cannot be resource-scoped (for example `dynamodb:ListTables`, `logs:DescribeLogGroups`) use `"Resource": "*"`, which is unavoidable. The authored permission set exceeds IAM's 6144-character managed-policy limit, so `bootstrap.sh` splits it across the two policies by SID (`WORKLOAD_SIDS`); a new statement lands on the platform policy unless its SID is added there.
- **Event-source-mapping ARNs are mostly scoped, with two unscopable actions**: `LambdaProjectFunctions` and `ProjectQueues` use the environment-scoped wildcard above. `LambdaEventSourceMappings` scopes to `arn:aws:lambda:eu-west-2:<ACCOUNT_ID>:event-source-mapping:*` for `DeleteEventSourceMapping`, `GetEventSourceMapping`, `ListTags`, `TagResource`, `UntagResource` and `UpdateEventSourceMapping`. The Lambda API does not support resource-level permissions for `CreateEventSourceMapping` or `ListEventSourceMappings`, so those two actions live in the separate `LambdaEventSourceMappingUnscopable` statement under `"Resource": "*"`. Revisit it if AWS adds a resource-level or tag condition for create.
- **Resource additions**: a new table, Lambda function or SQS queue under `packages/infra/*.tf` needs no `bootstrap.sh` change — the workload wildcards cover it. A new **kind** of resource or AWS service must add the required ARNs and actions to `bootstrap.sh` in the same commit, and the `Deploy-policy drift` check will hold the PR until `bootstrap.sh` is re-run.
- **`ProjectCloudWatchAlarms` outlives the alarms it was written for**: `packages/infra` defines one `aws_cloudwatch_metric_alarm` — the hourly stuck-purge alarm — which is metric-only by accepted decision: it has no `alarm_actions`, and `packages/infra` defines no `aws_sns_topic`, so it notifies nobody. Petroglyph-n20i.23 has replaced the 1000-retry stream handoff with an SQS handoff. `bootstrap.sh` still grants its six `cloudwatch:*` actions; they stay so that re-adding a CloudWatch alarm is a Terraform-only change, with no bootstrap edit and no policy re-run — see the [re-enable path](../ARCHITECTURE.md#observability).
- **The `delta-states` table retires under the workload wildcard**: `packages/infra/dynamodb.tf` no longer declares `aws_dynamodb_table.delta_states` (2026-11-22, `petroglyph-n20i.11`), so the next deploy destroys it. `DynamoDbProjectTables` grants on the environment-scoped wildcard `table/petroglyph-*-<workspace>`, which already covers `petroglyph-delta-states-<workspace>` for `DeleteTable`; no explicit ARN is needed, and none should be added.
- **Single source of truth**: `bootstrap.sh` is the source of truth for the deploy policy; the live policy converges to the checked-in document via the node drift-check (commit 4a888fb). Re-run `bootstrap.sh` after any policy change.
- **Terraform checks run at PR time**: `.github/workflows/terraform.yml` runs on pull requests that touch `packages/infra/**/*.tf` and performs `terraform fmt -check`, `terraform init`, `terraform validate` and a read-only `terraform plan -refresh=false -lock=false -detailed-exitcode` with the same `-var` set as the CD apply (non-empty artifact bucket, placeholder keys). The plan diff is posted to the PR as a collapsed comment that is updated in place. The job fails only when the plan itself errors — exit code 2 (changes present) is the normal outcome for an infra PR. Formatting drift in files the PR does not touch is reported as a warning rather than a failure, so pre-existing drift does not block unrelated changes.
- **Plan role is read-only**: the PR job assumes `petroglyph-github-actions-plan`, trusted for `repo:jaybeeuu/petroglyph:environment:terraform-plan`. Its permissions are read-only: the Terraform state bucket (`s3:GetObject`, `s3:ListBucket`), `ssm:GetParameter` on `/petroglyph/production/onedrive/client-id` with the matching `kms:Decrypt` scoped to `ssm.eu-west-2.amazonaws.com`, and `dynamodb:DescribeTable` on `table/petroglyph-*`. Those reads are forced by Terraform's plan phase even with `-refresh=false`: data sources are always read (`data.aws_ssm_parameter.onedrive_client_id` feeds two Lambda env vars), and the AWS provider's `aws_dynamodb_table` runs `validateTableAttributes` in `CustomizeDiff`, which calls `DescribeTable` for every table resource. No write or data-plane action is granted, so a pull request can never create, update or delete infrastructure, and it cannot assume the production deploy role. Because it holds no write permissions, the PR plan does not replace review: a dropped DLQ queue or a widened IAM statement still plans cleanly.
- **PR plan skips without credentials**: fork PRs and PRs raised before the `terraform-plan` environment is configured have no plan secrets, so the job skips cleanly instead of failing.

Once applied, the following values are needed as GitHub Actions secrets on **each** deploy environment for CD. `production` and `qa` hold their own `AWS_ROLE_ARN` (each deploy job declares its environment, so the secret resolves per environment); the bucket names are shared.

| Secret                   | Description                                        |
| ------------------------ | -------------------------------------------------- |
| `AWS_ROLE_ARN`           | ARN of the environment's IAM role assumed via OIDC |
| `TF_STATE_BUCKET`        | `petroglyph-terraform-state-<ACCOUNT_ID>`          |
| `LAMBDA_ARTIFACT_BUCKET` | `petroglyph-lambda-artifacts-<ACCOUNT_ID>`         |

Configure the `production` environment so only `main` can deploy, and create a `qa` environment with the same secrets but `AWS_ROLE_ARN = arn:aws:iam::<ACCOUNT_ID>:role/petroglyph-github-actions-deploy-qa`. There is no separate deployment-review gate on the `production` environment: merging a PR to `main` deploys immediately, so **the PR review and merge is the deployment gate** — review the `.tf` diff knowing it will apply on merge. The credential model, and what is not a secret, is covered in [Secrets](#secrets).

### SSM parameter migration (one-time)

`aws_ssm_parameter.name` is `ForceNew`, so the namespace rename _replaces_ every parameter — destroying the hand-entered SecureString values. Run the one-time migration as `petroglyph-admin` before the first deploy that carries the namespaced `ssm.tf`:

```sh
cd packages/infra
./scripts/migrate-ssm-namespace.sh --profile petroglyph-admin --workspace production
```

The script snapshots every legacy parameter (names, values and types) to a `chmod 600` JSON file under `packages/infra/`, applies the rename with `terraform apply -target` scoped to the `aws_ssm_parameter` resources, then writes the values back to `/petroglyph/production/…`. Verify the namespaced parameters — the [wipe hazard check](#wipe-hazard) is the quickest way — then delete the snapshot. The snapshot is the rollback artefact: the migration never re-keys a secret by hand, and re-running it is a no-op once nothing legacy remains.

PR-time plans read their credentials from a separate `terraform-plan` environment. It must have **no branch restriction** (the job runs on pull requests from any branch) and hold the same state/artifact bucket names plus the read-only role ARN:

| Secret                   | Description                                    |
| ------------------------ | ---------------------------------------------- |
| `AWS_PLAN_ROLE_ARN`      | ARN of the read-only IAM role assumed via OIDC |
| `TF_STATE_BUCKET`        | `petroglyph-terraform-state-<ACCOUNT_ID>`      |
| `LAMBDA_ARTIFACT_BUCKET` | `petroglyph-lambda-artifacts-<ACCOUNT_ID>`     |

Until `AWS_PLAN_ROLE_ARN` is set, the terraform plan job skips cleanly rather than failing. Creating the environment (and running `bootstrap.sh` to create `petroglyph-github-actions-plan`) is a manual step.

---

## Lambda Packaging (ESM)

Petroglyph Lambdas are deployed from zipped artifacts stored in S3. Any Lambda package must include its runtime dependencies in the zip — bare `node_modules` are **not** deployed.

- **Bundled Lambdas (ESM)**: The API, ingest-onedrive, sync-worker, sync-relay, processor, staging-consumer (staging forwarder, dispatch consumer and profile purge) and staging-delivery Lambdas are bundled with esbuild to **ESM** output so runtime dependencies (for example `zod`) are included. The ingest-onedrive zip carries **two esbuild entries** — the webhook receiver (`dist/index.handler`) and the OneDrive adapter (`dist/lambda.handler`) — from a single `pnpm package` run. The staging-consumer zip likewise carries **five esbuild entries** — the forwarder (`dist/lambda.handler`), the dispatch consumer (`dist/dispatch-lambda.handler`), the profile-purge stream handler (`dist/profile-purge-lambda.handler`), the profile-purge worker (`dist/profile-purge-worker-lambda.handler`) and the stuck-purge alarm (`dist/stuck-purge-alarm-lambda.handler`).
- **Non-Lambda packages (ESM)**: Keep these as bare **ESM** modules to preserve tree-shaking. Do not emit CommonJS builds.
- **Packaging entrypoint**: `pnpm package` runs each package’s `package` script (via `--if-present`) before deploy.

When adding a new Lambda:

1. Add a `package` script that produces `lambda.zip` (bundled ESM).
2. Ensure the deploy workflow uploads the new zip and passes its S3 key to Terraform.

---

## Secrets

`docs/authentication.md` §5 lists every parameter and what it is for. This section is the operational view: who reads each value, where it comes from, and what regenerating it requires.

There is deliberately **no stored copy of any secret value** — not in a password manager, not in this repository, not in a snapshot left behind by a migration. A second copy of a live secret is another attack surface, so recovery means _regenerating_ at the source and writing the new value to SSM. Terraform creates each parameter with `value = "PLACEHOLDER"` and `ignore_changes = [value]`, so nothing in CD can overwrite a real value.

Terraform state needs the same care: a `terraform show -json` dump holds the whole resource graph and can carry secret material, so never commit one. `.gitignore` covers only `packages/infra/state-*.json`; a dump written in another directory, or named without the hyphen, stays tracked. Run `git status` before you commit a dump.

Every parameter in `packages/infra/ssm.tf` is read by deployed code, and the table below is the full inventory. Add one only when a service reads it, and delete it when the last reader goes: a parameter nothing reads is standing attack surface and noise during a recovery. Settings that only Terraform or the application consumes stay out of SSM — staged-PDF retention is the `retention_days` variable. `packages/infra/scripts/tf-apply.sh` asserts the live set by name and count after every apply, so add or drop a parameter there in the same change.

### Who reads what

| Parameter (`/petroglyph/<workspace>/…`) | Read by                                                                                                           | Source                                               | Rotation                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| `github/client-id`                      | `api` at cold start                                                                                               | GitHub OAuth App                                     | SSM write, cold start                                |
| `github/client-secret`                  | `api` at cold start                                                                                               | GitHub OAuth App → _Regenerate_                      | SSM write, cold start                                |
| `jwt/private-key`                       | `api` at cold start; the QA smoke mints with it                                                                   | generated                                            | SSM write with `jwt/public-key`, cold start          |
| `jwt/public-key`                        | `api` and `staging-delivery` at cold start                                                                        | derived from the private key                         | write **together** with `jwt/private-key`            |
| `onedrive/client-id`                    | `api` at cold start; `adapter-onedrive` per invocation; **baked into `processor` and `sync-worker` at plan time** | Entra ID app registration                            | SSM write **and `terraform apply`**, then cold start |
| `onedrive/client-secret`                | `api`, `processor` and `sync-worker` at cold start; `adapter-onedrive` per invocation                             | Entra ID app registration → _Certificates & secrets_ | SSM write, cold start                                |

**Read timing is the part that bites.** `api`, `processor` and `sync-worker` load their SSM parameters once per cold start (a rejected read retries on the next invocation), and `staging-delivery` caches the public key for the life of the process, so writing SSM without a cold start leaves the old value serving traffic. `adapter-onedrive` re-reads on every invocation, so it needs no cold start. The OneDrive client secret is read from SSM at runtime by all four readers; the OneDrive client id in `processor` and `sync-worker` is still baked into their environment from a plan-time data source, which is why rotating `onedrive/client-id` needs an apply.

Force a cold start with a no-op configuration update:

```sh
aws lambda update-function-configuration --profile petroglyph-admin \
  --function-name petroglyph-api-production \
  --description "force cold start $(date -u +%Y-%m-%dT%H:%M:%SZ)"
```

Do not reach for `packages/infra/scripts/tf-apply.sh` to force that apply: against a live workspace it repoints Lambda code to `placeholder/lambda.zip` (`petroglyph-up9y.13`). Use the CD deploy, which applies with the real content-hash artifact keys.

### Wipe hazard

`name` is `ForceNew` and `value` sits under `ignore_changes`. That combination is a trap: `ignore_changes` protects an _update_ to a value, not a _replacement_ of the resource. A rename — or anything else that forces replacement — destroys the hand-entered value and recreates the parameter as `PLACEHOLDER`, and the apply succeeds. That is how the 2026-10-13 migration lost production secrets: the namespace rename replaced all 14 parameters before its restore step completed, and the next deploy recreated them from the `ssm.tf` default.

After any apply that replaces a parameter, sweep for values that reverted:

```sh
aws ssm get-parameters-by-path --profile petroglyph-admin \
  --path /petroglyph/production --recursive --with-decryption \
  --query 'Parameters[].[Name,Value]' --output text |
  awk -F'\t' '$2=="PLACEHOLDER" || $2=="" {print "REVERTED:", $1}'
```

Silence means nothing reverted. Anything printed must be regenerated with the steps below before a deploy depends on it.

### Regenerating each class

**JWT keypair.** Generate both from one run and write both — a private key without its matching public key fails verification on every request:

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out jwt-private.pem
openssl rsa -in jwt-private.pem -pubout -out jwt-public.pem
aws ssm put-parameter --profile petroglyph-admin --type SecureString --overwrite \
  --name /petroglyph/production/jwt/private-key --value "$(cat jwt-private.pem)"
aws ssm put-parameter --profile petroglyph-admin --type SecureString --overwrite \
  --name /petroglyph/production/jwt/public-key --value "$(cat jwt-public.pem)"
rm jwt-private.pem jwt-public.pem
```

Every active session stops verifying and the plugin recovers on its next refresh. Rotate deliberately, not casually.

**OAuth client secrets** (GitHub, Entra ID). Regenerate in the provider console, write the new value to SSM, force the cold start, then delete the superseded secret in the console — the old value stays valid until you do. Creating either app from scratch is covered in [Third-party App Registration](#third-party-app-registration).

### QA holds placeholders on purpose

QA stores `PLACEHOLDER` for every parameter except the ones CI manages: the deployed smoke seeds its own token and talks to the Graph stub, so QA needs no real GitHub, Entra ID or Graph credentials. `deploy.yml` generates the QA `jwt/private-key` and `jwt/public-key` on first use, and only when the stored value is `PLACEHOLDER` or empty. Never copy production values into QA, and do not read a QA placeholder as a missing secret.

### AWS credentials

There is no long-lived AWS credential to rotate. CI assumes `petroglyph-github-actions-deploy-<environment>` — and the read-only `petroglyph-github-actions-plan` for PR plans — through GitHub OIDC. The GitHub environment secrets (`AWS_ROLE_ARN`, `TF_STATE_BUCKET`, `LAMBDA_ARTIFACT_BUCKET`, `AWS_PLAN_ROLE_ARN`) are identifiers, not credentials.

## Third-party App Registration

Provisioning either app is a manual step; rotating a client secret afterwards is covered in [Secrets](#secrets).

### GitHub OAuth App

Used for user login (`GET /auth/url` → `GET /auth/callback`).

1. Go to **github.com → Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Fill in:
   | Field | Value |
   |---|---|
   | Application name | `petroglyph` |
   | Homepage URL | `https://api.petroglyph.page` |
   | Authorization callback URL | `https://api.petroglyph.page/auth/callback` |
3. Click **Register application**, then **Generate a new client secret**.
4. Copy the **Client ID** and **Client secret**.
5. Store in SSM (overwrite the placeholder):

   ```sh
   aws ssm put-parameter --profile petroglyph-admin \
     --name /petroglyph/production/github/client-id \
     --value "<client-id>" --type SecureString --overwrite

   aws ssm put-parameter --profile petroglyph-admin \
     --name /petroglyph/production/github/client-secret \
     --value "<client-secret>" --type SecureString --overwrite
   ```

6. Force a Lambda cold start to pick up the new values:
   ```sh
   aws lambda update-function-configuration --profile petroglyph-admin \
     --function-name petroglyph-api-production \
     --description "force cold start $(date -u +%Y-%m-%dT%H:%M:%SZ)"
   ```

### Microsoft Entra ID App (OneDrive)

Used for OneDrive connection (`GET /onedrive/auth-url` → `GET /onedrive/connect`).

1. Go to [portal.azure.com](https://portal.azure.com) → search **App registrations** → **New registration**.
2. Fill in:
   | Field | Value |
   |---|---|
   | Name | `petroglyph` |
   | Supported account types | **Accounts in any organizational directory (Any Microsoft Entra ID tenant - Multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)** |
   | Redirect URI platform | **Web** |
   | Redirect URI | `https://api.petroglyph.page/onedrive/connect` |

   > **⚠ Important — Supported account types**: The value above must be selected exactly. If you choose a single-tenant or organisation-only option, personal Microsoft account holders will receive an `unauthorized_client: The client does not exist or is not enabled for consumers` error when attempting to connect OneDrive.

3. Click **Register**. Copy the **Application (client) ID** from the overview page.
4. Go to **API permissions → Add a permission → Microsoft Graph → Delegated permissions**. Add:
   - `Files.ReadWrite`
   - `offline_access`
5. Go to **Certificates & secrets → New client secret**. Copy the **Value** immediately (it is only shown once).
6. Store in SSM (overwrite the placeholder):

   ```sh
   aws ssm put-parameter --profile petroglyph-admin \
     --name /petroglyph/production/onedrive/client-id \
     --value "<application-client-id>" --type SecureString --overwrite

   aws ssm put-parameter --profile petroglyph-admin \
     --name /petroglyph/production/onedrive/client-secret \
     --value "<client-secret-value>" --type SecureString --overwrite
   ```

7. Force a Lambda cold start (same command as step 6 in the GitHub section above).
