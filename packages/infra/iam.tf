locals {
  lambda_assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })

  staged_bucket_arn = aws_s3_bucket.staged_pdfs.arn

  aws_region              = "eu-west-2"
  file_records_table_name = "petroglyph-file-records-${terraform.workspace}"
  file_records_table_arn  = "arn:aws:dynamodb:${local.aws_region}:*:table/${local.file_records_table_name}"
  delta_tokens_table_name = "petroglyph-delta-tokens-${terraform.workspace}"
  delta_tokens_table_arn  = "arn:aws:dynamodb:${local.aws_region}:*:table/${local.delta_tokens_table_name}"

  ssm_arn_prefix           = "arn:aws:ssm:${local.aws_region}:*:parameter"
  ssm_parameter_arn_prefix = "${local.ssm_arn_prefix}${local.ssm_parameter_prefix}"

  lambda_log_group_arn_prefix = "arn:aws:logs:${local.aws_region}:*:log-group:/aws/lambda"
}

# ---------------------------------------------------------------------------
# API role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_api_role" {
  name               = "petroglyph-api-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_api_policy" {
  name = "petroglyph-api-policy"
  role = aws_iam_role.petroglyph_api_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBReadWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
        ]
        Resource = [
          aws_dynamodb_table.users.arn,
          aws_dynamodb_table.refresh_tokens.arn,
          aws_dynamodb_table.token_vaults.arn,
          aws_dynamodb_table.sync_profiles.arn,
          aws_dynamodb_table.file_records.arn,
          aws_dynamodb_table.delta_tokens.arn,
          aws_dynamodb_table.sync_jobs.arn,
        ]
      },
      {
        Sid    = "S3Read"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:ListBucket",
        ]
        Resource = [
          local.staged_bucket_arn,
          "${local.staged_bucket_arn}/*",
        ]
      },
      {
        Sid    = "SQSSendMessages"
        Effect = "Allow"
        Action = "sqs:SendMessage"
        Resource = [
          aws_sqs_queue.ingest.arn,
          aws_sqs_queue.delta_trigger.arn,
        ]
      },
      {
        Sid    = "SSMGetParameter"
        Effect = "Allow"
        Action = ["ssm:GetParameter", "ssm:GetParameters"]
        Resource = [
          "${local.ssm_parameter_arn_prefix}/github/*",
          "${local.ssm_parameter_arn_prefix}/jwt/*",
          "${local.ssm_parameter_arn_prefix}/onedrive/*",
          "${local.ssm_parameter_arn_prefix}/config/*",
        ]
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-api-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Ingest-OneDrive role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_ingest_onedrive_role" {
  name               = "petroglyph-ingest-onedrive-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_ingest_onedrive_policy" {
  name = "petroglyph-ingest-onedrive-policy"
  role = aws_iam_role.petroglyph_ingest_onedrive_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SQSSendMessage"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.ingest.arn
      },
      {
        Sid    = "SSMGetParameter"
        Effect = "Allow"
        Action = "ssm:GetParameter"
        Resource = [
          "${local.ssm_parameter_arn_prefix}/onedrive/*",
          "${local.ssm_parameter_arn_prefix}/graph/*",
        ]
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-ingest-onedrive-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Processor role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_processor_role" {
  name               = "petroglyph-processor-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_processor_policy" {
  name = "petroglyph-processor-policy"
  role = aws_iam_role.petroglyph_processor_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBFileRecords"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
        ]
        Resource = local.file_records_table_arn
      },
      {
        Sid    = "DynamoDBTokenVaultReadWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
        ]
        Resource = aws_dynamodb_table.token_vaults.arn
      },
      {
        Sid      = "S3PutObject"
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${local.staged_bucket_arn}/*"
      },
      {
        Sid      = "SSMReadOnedriveClientSecret"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "${local.ssm_parameter_arn_prefix}/onedrive/client-secret"
      },
      {
        Sid    = "SQSReadIngestQueue"
        Effect = "Allow"
        Action = [
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
          "sqs:ReceiveMessage",
        ]
        Resource = aws_sqs_queue.ingest.arn
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-processor-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Sync-outbox relay role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_sync_relay_role" {
  name               = "petroglyph-sync-relay-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_sync_relay_policy" {
  name = "petroglyph-sync-relay-policy"
  role = aws_iam_role.petroglyph_sync_relay_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBReadStream"
        Effect = "Allow"
        Action = [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
          "dynamodb:ListStreams",
        ]
        Resource = [
          aws_dynamodb_table.sync_jobs.arn,
          "${aws_dynamodb_table.sync_jobs.arn}/stream/*",
        ]
      },
      {
        # The relay re-creates queued jobs removed by TTL (retry-on-removal).
        Sid    = "DynamoDBRecreateSyncJobs"
        Effect = "Allow"
        Action = "dynamodb:PutItem"
        Resource = [
          aws_dynamodb_table.sync_jobs.arn,
        ]
      },
      {
        Sid      = "SQSSendMessage"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.sync_jobs.arn
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-sync-relay-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Sync-worker role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_sync_worker_role" {
  name               = "petroglyph-sync-worker-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_sync_worker_policy" {
  name = "petroglyph-sync-worker-policy"
  role = aws_iam_role.petroglyph_sync_worker_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBReadWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ]
        Resource = [
          local.file_records_table_arn,
          aws_dynamodb_table.delta_tokens.arn,
          aws_dynamodb_table.sync_jobs.arn,
        ]
      },
      {
        Sid    = "DynamoDBTokenVaultReadWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
        ]
        Resource = aws_dynamodb_table.token_vaults.arn
      },
      {
        Sid    = "SQSReadSyncJobsQueue"
        Effect = "Allow"
        Action = [
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
          "sqs:ReceiveMessage",
        ]
        Resource = aws_sqs_queue.sync_jobs.arn
      },
      {
        Sid      = "SQSSendIngestMessage"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.ingest.arn
      },
      {
        Sid      = "SSMReadOnedriveClientSecret"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "${local.ssm_parameter_arn_prefix}/onedrive/client-secret"
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-sync-worker-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Staging forwarder role (6.5.2.2): event-log stream read → staged-events send
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_staging_forwarder_role" {
  name               = "petroglyph-staging-forwarder-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_staging_forwarder_policy" {
  name = "petroglyph-staging-forwarder-policy"
  role = aws_iam_role.petroglyph_staging_forwarder_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBReadEventLogStream"
        Effect = "Allow"
        Action = [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
          "dynamodb:ListStreams",
        ]
        Resource = [
          aws_dynamodb_table.event_log.arn,
          "${aws_dynamodb_table.event_log.arn}/stream/*",
        ]
      },
      {
        Sid      = "SQSSendStagedEvents"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.staged_events.arn
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-staging-forwarder-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Staging dispatch role (6.5.2.3): staged-events read → index write + object
# delete. Consumes the queue the forwarder writes; owns record expiry TTL.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_staging_dispatch_role" {
  name               = "petroglyph-staging-dispatch-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_staging_dispatch_policy" {
  name = "petroglyph-staging-dispatch-policy"
  role = aws_iam_role.petroglyph_staging_dispatch_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "SQSReadStagedEvents"
        Effect = "Allow"
        Action = [
          "sqs:ReceiveMessage",
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
        ]
        Resource = aws_sqs_queue.staged_events.arn
      },
      {
        Sid    = "DynamoDBIndexWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:TransactWriteItems",
        ]
        Resource = aws_dynamodb_table.staged_records.arn
      },
      {
        Sid    = "DynamoDBChangeLogAppend"
        Effect = "Allow"
        Action = [
          # The append increments the profile counter with UpdateItem and
          # commits both rows as one TransactWriteItems call. The guarded
          # append allocates the counter through a transaction and reads it
          # with Query, so the role needs both actions.
          "dynamodb:TransactWriteItems",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ]
        Resource = aws_dynamodb_table.staged_changes.arn
      },
      {
        Sid    = "DynamoDBReadProfiles"
        Effect = "Allow"
        Action = ["dynamodb:Query"]
        Resource = [
          aws_dynamodb_table.sync_profiles.arn,
          "${aws_dynamodb_table.sync_profiles.arn}/index/profileId-index",
        ]
      },
      {
        # Guarded index and change-log writes atomically check the profile is
        # still live, so a soft delete that wins the race rejects them.
        Sid      = "DynamoDBGuardProfileWrites"
        Effect   = "Allow"
        Action   = ["dynamodb:ConditionCheckItem", "dynamodb:TransactWriteItems"]
        Resource = aws_dynamodb_table.sync_profiles.arn
      },
      {
        Sid      = "S3DeleteStagedObjects"
        Effect   = "Allow"
        Action   = "s3:DeleteObject"
        Resource = "${local.staged_bucket_arn}/staging/*"
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-staging-dispatch-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Profile purge roles: the stream handler enqueues one purge message per
# deletion transition; the worker consumes the queue, deletes staged storage
# in batches under the staging prefix, and writes purgedAt. Least privilege is
# split across the two roles.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_profile_purge_role" {
  name               = "petroglyph-profile-purge-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_profile_purge_policy" {
  name = "petroglyph-profile-purge-policy"
  role = aws_iam_role.petroglyph_profile_purge_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBReadProfilesStream"
        Effect = "Allow"
        Action = [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
        ]
        Resource = "${aws_dynamodb_table.sync_profiles.arn}/stream/*"
      },
      {
        Sid      = "SQSSendProfilePurge"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.profile_purge.arn
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-profile-purge-${terraform.workspace}:*"
      },
    ]
  })
}

resource "aws_iam_role" "petroglyph_profile_purge_worker_role" {
  name               = "petroglyph-profile-purge-worker-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_profile_purge_worker_policy" {
  name = "petroglyph-profile-purge-worker-policy"
  role = aws_iam_role.petroglyph_profile_purge_worker_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "SQSReadProfilePurgeQueue"
        Effect = "Allow"
        Action = [
          "sqs:ReceiveMessage",
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
        ]
        Resource = aws_sqs_queue.profile_purge.arn
      },
      {
        Sid      = "SQSSendProfilePurgeContinuation"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.profile_purge.arn
      },
      {
        Sid    = "DynamoDBDeleteStagedRecords"
        Effect = "Allow"
        Action = [
          "dynamodb:Query",
          "dynamodb:BatchWriteItem",
        ]
        Resource = aws_dynamodb_table.staged_records.arn
      },
      {
        Sid    = "DynamoDBDeleteStagedChanges"
        Effect = "Allow"
        Action = [
          "dynamodb:Query",
          "dynamodb:BatchWriteItem",
        ]
        Resource = aws_dynamodb_table.staged_changes.arn
      },
      {
        Sid      = "DynamoDBDeleteDeltaCursor"
        Effect   = "Allow"
        Action   = ["dynamodb:BatchWriteItem"]
        Resource = aws_dynamodb_table.delta_tokens.arn
      },
      {
        Sid    = "DynamoDBDeleteEventLog"
        Effect = "Allow"
        Action = [
          "dynamodb:Query",
          "dynamodb:BatchWriteItem",
        ]
        Resource = aws_dynamodb_table.event_log.arn
      },
      {
        Sid    = "DynamoDBWriteProfilePurgedAt"
        Effect = "Allow"
        Action = [
          "dynamodb:UpdateItem",
          "dynamodb:GetItem",
        ]
        Resource = aws_dynamodb_table.sync_profiles.arn
      },
      {
        # The layout root, not the layout version: the version segment lives
        # inside staging/, so a layout bump (v1 -> v2) does not widen or break
        # this grant. The worker calls the batched DeleteObjects API, whose IAM
        # action is s3:DeleteObject per object; it never lists the bucket.
        Sid      = "S3DeleteStagedObjects"
        Effect   = "Allow"
        Action   = ["s3:DeleteObject"]
        Resource = "${local.staged_bucket_arn}/staging/*"
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-profile-purge-worker-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Stuck-purge alarm role: scan sync_profiles for deleted-but-unpurged rows and
# write the Embedded Metric Format log line CloudWatch reads the metric from.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_stuck_purge_alarm_role" {
  name               = "petroglyph-stuck-purge-alarm-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_stuck_purge_alarm_policy" {
  name = "petroglyph-stuck-purge-alarm-policy"
  role = aws_iam_role.petroglyph_stuck_purge_alarm_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DynamoDBScanSyncProfiles"
        Effect   = "Allow"
        Action   = ["dynamodb:Scan"]
        Resource = aws_dynamodb_table.sync_profiles.arn
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-stuck-purge-alarm-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# OneDrive adapter role (6.5.1.1): vault + delta state + profiles + event log,
# S3 put for landing, delta-trigger queue read, onedrive SSM secrets
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_adapter_onedrive_role" {
  name               = "petroglyph-adapter-onedrive-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_adapter_onedrive_policy" {
  name = "petroglyph-adapter-onedrive-policy"
  role = aws_iam_role.petroglyph_adapter_onedrive_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # Per-table least privilege: the adapter's env points TOKEN_VAULTS_TABLE at
      # token_vaults and DELTA_CURSOR_TABLE at delta_tokens, so the legacy
      # refresh_tokens table is not reachable from its code.
      {
        Sid    = "DynamoDBTokenVaultReadWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
        ]
        Resource = aws_dynamodb_table.token_vaults.arn
      },
      {
        Sid    = "DynamoDBDeltaCursorReadWrite"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:TransactWriteItems",
        ]
        Resource = aws_dynamodb_table.delta_tokens.arn
      },
      {
        Sid    = "DynamoDBEventLogAppend"
        Effect = "Allow"
        Action = [
          "dynamodb:PutItem",
          "dynamodb:TransactWriteItems",
        ]
        Resource = aws_dynamodb_table.event_log.arn
      },
      {
        Sid    = "DynamoDBSyncProfilesLiveness"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:Query",
          "dynamodb:ConditionCheckItem",
          "dynamodb:TransactWriteItems",
        ]
        Resource = aws_dynamodb_table.sync_profiles.arn
      },
      {
        Sid    = "S3PutStagedObjects"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:DeleteObject",
        ]
        Resource = "${local.staged_bucket_arn}/staging/*"
      },
      {
        Sid    = "SQSReadDeltaTriggerQueue"
        Effect = "Allow"
        Action = [
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
          "sqs:ReceiveMessage",
        ]
        Resource = aws_sqs_queue.delta_trigger.arn
      },
      # The adapter bells its own continuation when a walk spends its page
      # budget. Without this grant the first whole-drive walk would stop at the
      # page boundary and never resume.
      {
        Sid      = "SQSSendDeltaTriggerContinuation"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.delta_trigger.arn
      },
      {
        Sid      = "SSMReadOnedriveSecrets"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "${local.ssm_parameter_arn_prefix}/onedrive/*"
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-adapter-onedrive-${terraform.workspace}:*"
      },
    ]
  })
}

# ---------------------------------------------------------------------------
# Catch-up sweep role (adapter catch-up): read the connection list from the
# token vault and enqueue one bell per connection. Nothing else.

resource "aws_iam_role" "petroglyph_adapter_catch_up_role" {
  name               = "petroglyph-adapter-catch-up-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_adapter_catch_up_policy" {
  name = "petroglyph-adapter-catch-up-policy"
  role = aws_iam_role.petroglyph_adapter_catch_up_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # Scan only: the sweep enumerates connections, it never reads or writes a
      # token. The adapter keeps the read/write grants.
      {
        Sid      = "DynamoDBTokenVaultScan"
        Effect   = "Allow"
        Action   = "dynamodb:Scan"
        Resource = aws_dynamodb_table.token_vaults.arn
      },
      {
        Sid      = "SQSSendDeltaTrigger"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.delta_trigger.arn
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-adapter-catch-up-${terraform.workspace}:*"
      },
    ]
  })
}

# Staging delivery role (6.5.2.4): index + profiles read, presign from stored
# s3Key, JWT public key via SSM
# ---------------------------------------------------------------------------

resource "aws_iam_role" "petroglyph_staging_delivery_role" {
  name               = "petroglyph-staging-delivery-${terraform.workspace}"
  assume_role_policy = local.lambda_assume_role_policy

  tags = {
    environment = terraform.workspace
  }
}

resource "aws_iam_role_policy" "petroglyph_staging_delivery_policy" {
  name = "petroglyph-staging-delivery-policy"
  role = aws_iam_role.petroglyph_staging_delivery_role.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBIndexAndProfilesRead"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:Query",
        ]
        Resource = [
          aws_dynamodb_table.staged_records.arn,
          aws_dynamodb_table.staged_changes.arn,
          aws_dynamodb_table.sync_profiles.arn,
        ]
      },
      {
        Sid    = "S3PresignStagedObjects"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:ListBucket",
        ]
        Resource = [
          local.staged_bucket_arn,
          "${local.staged_bucket_arn}/*",
        ]
      },
      {
        Sid      = "SSMReadJwtPublicKey"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "${local.ssm_parameter_arn_prefix}/jwt/*"
      },
      {
        Sid    = "CloudWatchLogsWrite"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${local.lambda_log_group_arn_prefix}/petroglyph-staging-delivery-${terraform.workspace}:*"
      },
    ]
  })
}
