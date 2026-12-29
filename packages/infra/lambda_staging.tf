# ---------------------------------------------------------------------------
# Staging internal FIFO queue (forwarder → dispatch) and DLQ
# The forwarder (6.5.2.2) pushes validated business events here; the dispatch
# seam (6.5.2.3) consumers it later. FIFO + MessageGroupId = profileId keeps
# one profile's events ordered; a poison message lands on the DLQ.
# ---------------------------------------------------------------------------

resource "aws_sqs_queue" "staged_events_dlq" {
  name       = "petroglyph-staged-events-dlq-${terraform.workspace}.fifo"
  fifo_queue = true

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_sqs_queue" "staged_events" {
  name                       = "petroglyph-staged-events-${terraform.workspace}.fifo"
  fifo_queue                 = true
  message_retention_seconds  = 86400
  visibility_timeout_seconds = 300

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.staged_events_dlq.arn
    maxReceiveCount     = 3
  })

  tags = {
    environment = terraform.workspace
  }
}

# ---------------------------------------------------------------------------
# Delta-trigger FIFO queue (bell → adapter) and DLQ
# Webhook bells and Sync-Now requests enqueue per-connection triggers here;
# FIFO MessageGroupId = connection key collapses racing bells and the adapter
# walks exactly once. The adapter lambda consumes it.
# ---------------------------------------------------------------------------

resource "aws_sqs_queue" "delta_trigger_dlq" {
  name       = "petroglyph-delta-trigger-dlq-${terraform.workspace}.fifo"
  fifo_queue = true

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_sqs_queue" "delta_trigger" {
  name                       = "petroglyph-delta-trigger-${terraform.workspace}.fifo"
  fifo_queue                 = true
  message_retention_seconds  = 86400
  visibility_timeout_seconds = 300

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.delta_trigger_dlq.arn
    maxReceiveCount     = 3
  })

  tags = {
    environment = terraform.workspace
  }
}

# ---------------------------------------------------------------------------
# Staging forwarder Lambda (6.5.2.2): event-log DDB Streams → staged-events
# ---------------------------------------------------------------------------

resource "aws_lambda_function" "petroglyph_staging_forwarder" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-staging-forwarder-${terraform.workspace}"

  s3_bucket = var.forwarder_zip_s3_bucket
  s3_key    = var.forwarder_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/lambda.handler"

  role    = aws_iam_role.petroglyph_staging_forwarder_role.arn
  timeout = 30

  environment {
    variables = {
      STAGED_EVENTS_QUEUE_URL = aws_sqs_queue.staged_events.url
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_lambda_event_source_mapping" "staging_forwarder_event_log_stream" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  event_source_arn        = aws_dynamodb_table.event_log.stream_arn
  function_name           = aws_lambda_function.petroglyph_staging_forwarder[0].arn
  batch_size              = 100
  starting_position       = "LATEST"
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_cloudwatch_log_group" "lambda_staging_forwarder" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_staging_forwarder[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

# ---------------------------------------------------------------------------
# Staging dispatch Lambda (6.5.2.3): staged-events FIFO → staged-records index
# Reuses the staging-consumer artifact (same zip as the forwarder).
# ---------------------------------------------------------------------------

resource "aws_lambda_function" "petroglyph_staging_dispatch" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-staging-dispatch-${terraform.workspace}"

  s3_bucket = var.forwarder_zip_s3_bucket
  s3_key    = var.forwarder_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/dispatch-lambda.handler"

  role    = aws_iam_role.petroglyph_staging_dispatch_role.arn
  timeout = 30

  environment {
    variables = {
      FILE_RECORDS_TABLE       = aws_dynamodb_table.staged_records.name
      STAGED_CHANGES_TABLE     = aws_dynamodb_table.staged_changes.name
      STAGED_PDFS_BUCKET       = aws_s3_bucket.staged_pdfs.id
      SYNC_PROFILES_TABLE      = aws_dynamodb_table.sync_profiles.name
      STAGED_RETENTION_SECONDS = tostring(var.retention_days * 86400)
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_lambda_event_source_mapping" "staging_dispatch_staged_events" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  event_source_arn        = aws_sqs_queue.staged_events.arn
  function_name           = aws_lambda_function.petroglyph_staging_dispatch[0].arn
  batch_size              = 10
  enabled                 = local.sqs_esm_enabled
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_cloudwatch_log_group" "lambda_staging_dispatch" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_staging_dispatch[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

# ---------------------------------------------------------------------------
# Profile purge: sync_profiles stream handler → SQS purge queue → worker
# A deleted profile is a soft delete (deletedAt on the row); this janitor owns
# the cleanup of what the staging domain stores for it. The stream handler only
# enqueues one purge message per deletion transition, so retries for progress
# are replaced by SQS continuation messages. The worker runs one bounded,
# batched pass and enqueues a continuation while work remains; genuine errors
# fail the message and the queue's redrive policy moves it to the DLQ after
# maxReceiveCount = 3. Both functions reuse the staging-consumer artifact.
# ---------------------------------------------------------------------------

resource "aws_sqs_queue" "profile_purge_dlq" {
  name = "petroglyph-profile-purge-dlq-${terraform.workspace}"

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_sqs_queue" "profile_purge" {
  name                       = "petroglyph-profile-purge-${terraform.workspace}"
  message_retention_seconds  = 86400
  visibility_timeout_seconds = 300

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.profile_purge_dlq.arn
    maxReceiveCount     = 3
  })

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_lambda_function" "petroglyph_profile_purge" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-profile-purge-${terraform.workspace}"

  s3_bucket = var.forwarder_zip_s3_bucket
  s3_key    = var.forwarder_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/profile-purge-lambda.handler"

  role    = aws_iam_role.petroglyph_profile_purge_role.arn
  timeout = 60

  environment {
    variables = {
      PROFILE_PURGE_QUEUE_URL = aws_sqs_queue.profile_purge.url
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_lambda_function" "petroglyph_profile_purge_worker" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-profile-purge-worker-${terraform.workspace}"

  s3_bucket = var.forwarder_zip_s3_bucket
  s3_key    = var.forwarder_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/profile-purge-worker-lambda.handler"

  role    = aws_iam_role.petroglyph_profile_purge_worker_role.arn
  timeout = 60

  environment {
    variables = {
      FILE_RECORDS_TABLE      = aws_dynamodb_table.staged_records.name
      STAGED_CHANGES_TABLE    = aws_dynamodb_table.staged_changes.name
      DELTA_CURSOR_TABLE      = aws_dynamodb_table.delta_tokens.name
      EVENT_LOG_TABLE         = aws_dynamodb_table.event_log.name
      STAGED_PDFS_BUCKET      = aws_s3_bucket.staged_pdfs.id
      SYNC_PROFILES_TABLE     = aws_dynamodb_table.sync_profiles.name
      PROFILE_PURGE_QUEUE_URL = aws_sqs_queue.profile_purge.url
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

# The filter is the deletion transition — NewImage carries deletedAt and
# OldImage does not — so a rename, an edit or a later change to an
# already-deleted profile never invokes the function. The handler repeats the
# check, so it stays correct if the filter is ever removed. TRIM_HORIZON reads
# the stream from the beginning. The handler only enqueues a purge message and
# returns success, so progress never relies on stream retries; an enqueue
# failure fails that record for retry.
resource "aws_lambda_event_source_mapping" "profile_purge_profiles_stream" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  event_source_arn        = aws_dynamodb_table.sync_profiles.stream_arn
  function_name           = aws_lambda_function.petroglyph_profile_purge[0].arn
  batch_size              = 10
  starting_position       = "TRIM_HORIZON"
  function_response_types = ["ReportBatchItemFailures"]

  filter_criteria {
    filter {
      pattern = jsonencode({
        eventName = ["MODIFY"]
        dynamodb = {
          NewImage = { deletedAt = { S = [{ exists = true }] } }
          OldImage = { deletedAt = { S = [{ exists = false }] } }
        }
      })
    }
  }
}

# One message is one bounded purge pass; the queue's redrive policy moves a
# message that fails three receives to the DLQ.
resource "aws_lambda_event_source_mapping" "profile_purge_worker_queue" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  event_source_arn        = aws_sqs_queue.profile_purge.arn
  function_name           = aws_lambda_function.petroglyph_profile_purge_worker[0].arn
  batch_size              = 1
  enabled                 = local.sqs_esm_enabled
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_cloudwatch_log_group" "lambda_profile_purge" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_profile_purge[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_cloudwatch_log_group" "lambda_profile_purge_worker" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_profile_purge_worker[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

# ---------------------------------------------------------------------------
# Stuck-purge alarm: hourly sweep over sync_profiles for rows with deletedAt
# older than an hour and purgedAt unset. The Lambda publishes the count as an
# Embedded Metric Format log line; CloudWatch extracts the metric, so the role
# needs no cloudwatch:PutMetricData (an action that has no resource-level ARN).
# Reuses the staging-consumer artifact.
# ---------------------------------------------------------------------------

resource "aws_lambda_function" "petroglyph_stuck_purge_alarm" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-stuck-purge-alarm-${terraform.workspace}"

  s3_bucket = var.forwarder_zip_s3_bucket
  s3_key    = var.forwarder_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/stuck-purge-alarm-lambda.handler"

  role    = aws_iam_role.petroglyph_stuck_purge_alarm_role.arn
  timeout = 60

  environment {
    variables = {
      SYNC_PROFILES_TABLE = aws_dynamodb_table.sync_profiles.name
      ENVIRONMENT         = terraform.workspace
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_cloudwatch_log_group" "lambda_stuck_purge_alarm" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_stuck_purge_alarm[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_cloudwatch_event_rule" "stuck_purge_alarm" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  name                = "petroglyph-stuck-purge-alarm-${terraform.workspace}"
  description         = "Checks for soft-deleted profiles still unpurged after one hour"
  schedule_expression = var.stuck_purge_check_schedule

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_cloudwatch_event_target" "stuck_purge_alarm" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  rule      = aws_cloudwatch_event_rule.stuck_purge_alarm[0].name
  target_id = "stuck-purge-alarm"
  arn       = aws_lambda_function.petroglyph_stuck_purge_alarm[0].arn
}

resource "aws_lambda_permission" "eventbridge_stuck_purge_alarm" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  statement_id  = "AllowEventBridgeInvokeStuckPurgeAlarm"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.petroglyph_stuck_purge_alarm[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.stuck_purge_alarm[0].arn
}

resource "aws_cloudwatch_metric_alarm" "stuck_purge_profiles" {
  count = var.forwarder_zip_s3_bucket != "" ? 1 : 0

  alarm_name          = "petroglyph-stuck-purge-${terraform.workspace}"
  alarm_description   = "A soft-deleted profile has waited more than one hour for its purge (deletedAt older than 1h with purgedAt unset)"
  namespace           = "Petroglyph/ProfilePurge"
  metric_name         = "StuckPurgeProfiles"
  statistic           = "Maximum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    Environment = terraform.workspace
  }

  tags = {
    environment = terraform.workspace
  }
}

# ---------------------------------------------------------------------------
# OneDrive adapter Lambda (6.5.1.1 flow): delta-trigger FIFO → walk → land →
# emit to the event log. Same deployment artifact as the webhook receiver
# (ingest-onedrive zip) but with the dist/lambda.handler entry point.
# ---------------------------------------------------------------------------

resource "aws_lambda_function" "petroglyph_adapter_onedrive" {
  count = var.ingest_onedrive_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-adapter-onedrive-${terraform.workspace}"

  s3_bucket = var.ingest_onedrive_zip_s3_bucket
  s3_key    = var.ingest_onedrive_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/lambda.handler"

  role    = aws_iam_role.petroglyph_adapter_onedrive_role.arn
  timeout = 300

  # A full delta walk used to accumulate every page, so the default 128 MB OOMed
  # on a real drive (petroglyph-63vq: 127 MB used, Runtime.OutOfMemory at 78s).
  # The walk now lands and emits per page, so peak memory follows one page, not
  # the drive; 1024 MB stays as headroom for one large page.
  memory_size = 1024

  environment {
    variables = {
      EVENT_LOG_TABLE                 = aws_dynamodb_table.event_log.name
      DELTA_CURSOR_TABLE              = local.delta_tokens_table_name
      TOKEN_VAULTS_TABLE              = aws_dynamodb_table.token_vaults.name
      SYNC_PROFILES_TABLE             = aws_dynamodb_table.sync_profiles.name
      STAGED_PDFS_BUCKET              = aws_s3_bucket.staged_pdfs.id
      DELTA_TRIGGER_QUEUE_URL         = aws_sqs_queue.delta_trigger.url
      ONEDRIVE_CLIENT_ID_SSM_PATH     = aws_ssm_parameter.onedrive_client_id.name
      ONEDRIVE_CLIENT_SECRET_SSM_PATH = aws_ssm_parameter.onedrive_client_secret.name
      GRAPH_BASE_URL                  = local.adapter_graph_base_url
      GRAPH_DRIVE_ROOT_DELTA_URL      = "${local.adapter_graph_base_url}/me/drive/root/delta?${local.adapter_graph_query_prefix}select=id,name,eTag,parentReference,file,folder,deleted"
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_lambda_event_source_mapping" "adapter_delta_trigger_queue" {
  count = var.ingest_onedrive_zip_s3_bucket != "" ? 1 : 0

  event_source_arn        = aws_sqs_queue.delta_trigger.arn
  function_name           = aws_lambda_function.petroglyph_adapter_onedrive[0].arn
  batch_size              = 5
  enabled                 = local.sqs_esm_enabled
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_cloudwatch_log_group" "lambda_adapter_onedrive" {
  count = var.ingest_onedrive_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_adapter_onedrive[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

# Scheduled catch-up sweep: EventBridge → per-connection delta-trigger bells.
# Graph may never deliver a webhook, so the sweep is the reliability net —
# without it a saved PDF only syncs when a human sends a bell by hand. Same
# artifact as the adapter, different entry point (dist/catch-up.handler).
#
# Scale note. This function sends one bell per connection, sequentially, inside
# the `timeout` below (60 s), on the `var.adapter_catch_up_schedule` cadence
# (default `rate(6 hours)`). Keep the two consistent: a schedule shorter than
# the SQS dedupe window (5 minutes) collapses every sweep into one, and a sweep
# that outruns the 60 s timeout is killed and retried from the first connection.
# The handler comment in packages/ingest-onedrive/src/catch-up.ts states the
# connection count at which that happens and the bounded-concurrency change to
# make at that size.

resource "aws_lambda_function" "petroglyph_adapter_catch_up" {
  count = var.ingest_onedrive_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-adapter-catch-up-${terraform.workspace}"

  s3_bucket = var.ingest_onedrive_zip_s3_bucket
  s3_key    = var.ingest_onedrive_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/catch-up.handler"

  role    = aws_iam_role.petroglyph_adapter_catch_up_role.arn
  timeout = 60 # see the scale note above before changing this

  environment {
    variables = {
      TOKEN_VAULTS_TABLE      = aws_dynamodb_table.token_vaults.name
      DELTA_TRIGGER_QUEUE_URL = aws_sqs_queue.delta_trigger.url
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_cloudwatch_log_group" "lambda_adapter_catch_up" {
  count = var.ingest_onedrive_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_adapter_catch_up[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}

# The sweep is gated on the same local as the queue consumers: enqueueing
# bells into a queue nothing drains is exactly the idle-QA waste qa_quiesced
# exists to prevent.
resource "aws_cloudwatch_event_rule" "adapter_catch_up" {
  count = var.ingest_onedrive_zip_s3_bucket != "" && local.sqs_esm_enabled ? 1 : 0

  name                = "petroglyph-adapter-catch-up-${terraform.workspace}"
  description         = "Bells every connection on a schedule so the delta walk runs without a webhook"
  schedule_expression = var.adapter_catch_up_schedule

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_cloudwatch_event_target" "adapter_catch_up" {
  count = var.ingest_onedrive_zip_s3_bucket != "" && local.sqs_esm_enabled ? 1 : 0

  rule      = aws_cloudwatch_event_rule.adapter_catch_up[0].name
  target_id = "adapter-catch-up"
  arn       = aws_lambda_function.petroglyph_adapter_catch_up[0].arn
}

resource "aws_lambda_permission" "eventbridge_adapter_catch_up" {
  count = var.ingest_onedrive_zip_s3_bucket != "" && local.sqs_esm_enabled ? 1 : 0

  statement_id  = "AllowEventBridgeInvokeCatchUp"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.petroglyph_adapter_catch_up[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.adapter_catch_up[0].arn
}

# ---------------------------------------------------------------------------
# Staging delivery Lambda (6.5.2.4): the /files surface — feed + download
# over the staged index + S3, auth-scoped by JWT userId.
# ---------------------------------------------------------------------------

resource "aws_lambda_function" "petroglyph_staging_delivery" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  function_name = "petroglyph-staging-delivery-${terraform.workspace}"

  s3_bucket = var.staging_delivery_zip_s3_bucket
  s3_key    = var.staging_delivery_zip_s3_key

  runtime = "nodejs24.x"
  handler = "dist/index.handler"

  role    = aws_iam_role.petroglyph_staging_delivery_role.arn
  timeout = 30

  environment {
    variables = {
      FILE_RECORDS_TABLE      = aws_dynamodb_table.staged_records.name
      STAGED_CHANGES_TABLE    = aws_dynamodb_table.staged_changes.name
      SYNC_PROFILES_TABLE     = aws_dynamodb_table.sync_profiles.name
      STAGED_PDFS_BUCKET      = aws_s3_bucket.staged_pdfs.id
      JWT_PUBLIC_KEY_SSM_PATH = aws_ssm_parameter.jwt_public_key.name
    }
  }

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_apigatewayv2_integration" "petroglyph_staging_delivery" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  api_id                 = aws_apigatewayv2_api.petroglyph_api.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.petroglyph_staging_delivery[0].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "files_get" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  api_id    = aws_apigatewayv2_api.petroglyph_api.id
  route_key = "GET /profiles/{id}/files"
  target    = "integrations/${aws_apigatewayv2_integration.petroglyph_staging_delivery[0].id}"
}

resource "aws_apigatewayv2_route" "files_item_get" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  api_id    = aws_apigatewayv2_api.petroglyph_api.id
  route_key = "GET /profiles/{id}/files/{itemId}"
  target    = "integrations/${aws_apigatewayv2_integration.petroglyph_staging_delivery[0].id}"
}

resource "aws_lambda_permission" "api_gateway_staging_delivery_feed" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  statement_id  = "AllowAPIGatewayInvokeStagingDeliveryFeed"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.petroglyph_staging_delivery[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${local.api_execution_arn}/*/*/profiles/*/files"
}

resource "aws_lambda_permission" "api_gateway_staging_delivery_item" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  statement_id  = "AllowAPIGatewayInvokeStagingDeliveryItem"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.petroglyph_staging_delivery[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${local.api_execution_arn}/*/*/profiles/*/files/*"
}

resource "aws_cloudwatch_log_group" "lambda_staging_delivery" {
  count = var.staging_delivery_zip_s3_bucket != "" ? 1 : 0

  name              = "/aws/lambda/${aws_lambda_function.petroglyph_staging_delivery[0].function_name}"
  retention_in_days = 14

  tags = {
    environment = terraform.workspace
  }
}
