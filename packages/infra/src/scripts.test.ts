import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const currentFilePath = fileURLToPath(import.meta.url);
const infraDirectory = resolve(dirname(currentFilePath), "..");
const scriptsDirectory = resolve(infraDirectory, "scripts");

function readScript(name: string): string {
  return readFileSync(resolve(scriptsDirectory, name), "utf8");
}

function readInfraFile(name: string): string {
  return readFileSync(resolve(infraDirectory, name), "utf8");
}

/** Returns the `resource "<type>" "<name>" { … }` body, brace-matched. */
function readResourceBlock(terraform: string, resourceType: string, name: string): string {
  const header = `resource "${resourceType}" "${name}" {`;
  const start = terraform.indexOf(header);
  if (start === -1) {
    throw new Error(`terraform declares no ${resourceType} ${name}`);
  }
  let depth = 0;
  for (let index = start + header.length - 1; index < terraform.length; index += 1) {
    const character = terraform[index];
    if (character === "{") {
      depth += 1;
    }
    if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return terraform.slice(start, index + 1);
      }
    }
  }
  throw new Error(`the ${resourceType} ${name} block is never closed`);
}

interface DeployPolicyStatement {
  Sid?: string | undefined;
  Resource?: string | readonly string[] | undefined;
}

interface DeployPolicyDocument {
  Statement?: readonly DeployPolicyStatement[] | undefined;
}

/** Resource entries of one SID in the policy document bootstrap.sh builds. */
function readPolicyResources(sid: string): string[] {
  const heredoc = /POLICY_DOC_ALL=\$\(cat << EOF\n([\s\S]*?)\nEOF\n\)/.exec(
    readScript("bootstrap.sh"),
  );
  const policyDocument = heredoc?.[1];
  if (policyDocument === undefined) {
    throw new Error("bootstrap.sh builds no POLICY_DOC_ALL document");
  }

  const policy = JSON.parse(policyDocument) as DeployPolicyDocument;
  const statement = policy.Statement?.find((candidate) => candidate.Sid === sid);
  if (statement === undefined) {
    throw new Error(`the deploy policy has no ${sid} statement`);
  }

  const resources = statement.Resource;
  return typeof resources === "string" ? [resources] : [...(resources ?? [])];
}

/** True when a policy resource entry with `*` wildcards covers `resourceName`. */
function wildcardCovers(resourceEntry: string, resourceName: string): boolean {
  const pattern = resourceEntry.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]+");
  return new RegExp(`^${pattern}$`).test(resourceName);
}

/** Names of every `aws_lambda_function` and `aws_sqs_queue` terraform declares, for the active workspace. */
function readDeclaredFunctionAndQueueNames(): string[] {
  const names: string[] = [];
  for (const file of [
    "lambda_api.tf",
    "lambda_graph_stub.tf",
    "lambda_ingestion.tf",
    "lambda_staging.tf",
  ]) {
    const terraform = readInfraFile(file);
    for (const match of terraform.matchAll(
      /(?:function_name|\bname)\s*=\s*"(petroglyph-[^"]*\$\{terraform\.workspace\}[^"]*)"/g,
    )) {
      const name = match[1];
      if (name !== undefined && !name.startsWith("/aws/lambda/")) {
        names.push(name.replaceAll("${terraform.workspace}", "${DEPLOY_ENVIRONMENT}"));
      }
    }
  }
  return names;
}

/** Table names dynamodb.tf declares, named for the workspace the deploy role applies. */
function readDeclaredTableNames(): string[] {
  const terraform = readInfraFile("dynamodb.tf");
  const tableNames: string[] = [];
  for (const declaration of terraform.matchAll(
    /resource "aws_dynamodb_table" "[a-z_]+" \{\n\s*name\s*=\s*"([^"]+)"/g,
  )) {
    const tableName = declaration[1];
    if (tableName !== undefined) {
      tableNames.push(tableName.replaceAll("${terraform.workspace}", "${DEPLOY_ENVIRONMENT}"));
    }
  }
  return tableNames;
}

describe("infra script workflow split", () => {
  describe("bootstrap.sh", () => {
    it("creates the Terraform state bucket", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/TF_STATE_BUCKET/);
      expect(script).toMatch(/s3api.*create-bucket|create-bucket.*s3api/);
    });

    it("creates the DynamoDB lock table", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/dynamodb.*create-table|create-table.*dynamodb/);
    });

    it("creates the Lambda artifact bucket and uploads a placeholder zip", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/LAMBDA_ARTIFACT_BUCKET/);
      expect(script).toMatch(/placeholder.*lambda\.zip|lambda\.zip.*placeholder/i);
    });

    it("does not invoke terraform", () => {
      const script = readScript("bootstrap.sh");
      expect(script).not.toMatch(/^\s*(?:AWS_PROFILE=\S+\s+)?terraform\b/m);
    });

    it("updates the deploy managed policy when the live version drifts", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/get-policy-version/);
      expect(script).toMatch(/create-policy-version/);
      expect(script).toMatch(/--set-as-default/);
      // The live document is parsed as JSON by the drift check, so it must
      // be fetched in a parseable format (--output text flattens dicts and
      // lists into a text table that JSON.parse cannot read).
      expect(script).toMatch(
        /get-policy-version[\s\S]*--query 'PolicyVersion\.Document'[\s\S]*--output json/,
      );
    });

    it("prunes the oldest policy versions to stay under the IAM limit", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/list-policy-versions/);
      expect(script).toMatch(/delete-policy-version/);
    });

    it("creates a deploy role per environment, each trusting its own GitHub environment", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/for DEPLOY_ENVIRONMENT in production qa; do/);
      expect(script).toMatch(/petroglyph-github-actions-deploy-\$\{DEPLOY_ENVIRONMENT\}/);
      expect(script).toMatch(/environment:\$\{DEPLOY_ENVIRONMENT\}/);
    });

    // The workload statements grant on environment-scoped wildcards, so a new
    // table, function or queue needs no bootstrap run. These tests hold the
    // wildcard in place and prove it still covers everything terraform declares.
    it("covers every DynamoDB table terraform declares with the environment-scoped wildcard", () => {
      const declaredTableNames = readDeclaredTableNames();
      const granted = readPolicyResources("DynamoDbProjectTables");

      expect(declaredTableNames.length).toBeGreaterThan(0);
      expect(granted).toContain(
        "arn:aws:dynamodb:eu-west-2:${ACCOUNT_ID}:table/petroglyph-*-${DEPLOY_ENVIRONMENT}",
      );
      expect(
        declaredTableNames.filter((name) =>
          granted.every(
            (entry) =>
              !wildcardCovers(entry, `arn:aws:dynamodb:eu-west-2:\${ACCOUNT_ID}:table/${name}`),
          ),
        ),
      ).toEqual([]);
    });

    it("grants the Lambda functions and SQS queues on the environment-scoped wildcard", () => {
      const granted = [
        ...readPolicyResources("LambdaProjectFunctions"),
        ...readPolicyResources("ProjectQueues"),
      ];
      const declaredNames = readDeclaredFunctionAndQueueNames();

      expect(declaredNames.length).toBeGreaterThan(0);
      expect(granted.every((entry) => entry.includes("*"))).toBe(true);
      expect(
        declaredNames.filter(
          (name) =>
            !granted.some(
              (entry) =>
                wildcardCovers(entry, `arn:aws:lambda:eu-west-2:\${ACCOUNT_ID}:function:${name}`) ||
                wildcardCovers(entry, `arn:aws:sqs:eu-west-2:\${ACCOUNT_ID}:${name}`),
            ),
        ),
      ).toEqual([]);
    });

    // The deploy role applies the resource removal, so the apply that destroys a
    // retired table still calls DeleteTable. The workload wildcard already covers
    // that table, so the grant needs no explicit ARN.
    it("the workload wildcard still covers the retired delta-states table during its destroy", () => {
      const declaredTableNames = readDeclaredTableNames();
      const granted = readPolicyResources("DynamoDbProjectTables");

      expect(declaredTableNames).not.toContain("petroglyph-delta-states-${DEPLOY_ENVIRONMENT}");
      expect(
        granted.some((entry) =>
          wildcardCovers(
            entry,
            "arn:aws:dynamodb:eu-west-2:${ACCOUNT_ID}:table/petroglyph-delta-states-${DEPLOY_ENVIRONMENT}",
          ),
        ),
      ).toBe(true);
    });

    it("scopes the plan role's SSM read to the namespaced production parameter", () => {
      const script = readScript("bootstrap.sh");
      expect(script).toMatch(/parameter\/petroglyph\/production\/onedrive\/client-id/);
    });
  });

  describe("staging tables and roles", () => {
    it("declares the profileId-index GSI so dispatch can query a profile by profileId", () => {
      const syncProfiles = readResourceBlock(
        readInfraFile("dynamodb.tf"),
        "aws_dynamodb_table",
        "sync_profiles",
      );
      const gsi = /global_secondary_index\s*\{([\s\S]*?)\}/.exec(syncProfiles)?.[1];
      expect(gsi).toBeDefined();
      expect(gsi ?? "").toMatch(/name\s*=\s*"profileId-index"/);
      expect(gsi ?? "").toMatch(/hash_key\s*=\s*"profileId"/);
    });

    it("caps the profile purge stream retries high enough for profiles past 3x the object budget", () => {
      const mapping = readResourceBlock(
        readInfraFile("lambda_staging.tf"),
        "aws_lambda_event_source_mapping",
        "profile_purge_profiles_stream",
      );
      const attempts = /maximum_retry_attempts\s*=\s*(\d+)/.exec(mapping)?.[1];
      expect(attempts).toBeDefined();
      expect(Number(attempts)).toBeGreaterThanOrEqual(1000);
    });

    it("gives the profile purge lambda the tables it cleans", () => {
      const purgeFunction = readResourceBlock(
        readInfraFile("lambda_staging.tf"),
        "aws_lambda_function",
        "petroglyph_profile_purge",
      );
      expect(purgeFunction).toMatch(
        /DELTA_CURSOR_TABLE\s*=\s*aws_dynamodb_table\.delta_tokens\.name/,
      );
      expect(purgeFunction).toMatch(/EVENT_LOG_TABLE\s*=\s*aws_dynamodb_table\.event_log\.name/);
      expect(purgeFunction).toMatch(
        /STAGED_CHANGES_TABLE\s*=\s*aws_dynamodb_table\.staged_changes\.name/,
      );
    });

    it("gives the dispatch role the profileId index query and live-profile condition", () => {
      const dispatchPolicy = readResourceBlock(
        readInfraFile("iam.tf"),
        "aws_iam_role_policy",
        "petroglyph_staging_dispatch_policy",
      );
      expect(dispatchPolicy).toContain(
        "${aws_dynamodb_table.sync_profiles.arn}/index/profileId-index",
      );
      expect(dispatchPolicy).toContain("dynamodb:ConditionCheckItem");
      expect(dispatchPolicy).toMatch(/Action\s*=\s*\["dynamodb:Query"\][\s\S]*sync_profiles/);
    });

    it("gives the purge role the changed tables and the profile GetItem", () => {
      const purgePolicy = readResourceBlock(
        readInfraFile("iam.tf"),
        "aws_iam_role_policy",
        "petroglyph_profile_purge_policy",
      );
      expect(purgePolicy).toMatch(
        /Sid\s*=\s*"DynamoDBDeleteDeltaCursor"[\s\S]*?"dynamodb:DeleteItem"[\s\S]*?aws_dynamodb_table\.delta_tokens\.arn/,
      );
      expect(purgePolicy).toMatch(
        /Sid\s*=\s*"DynamoDBDeleteEventLog"[\s\S]*?"dynamodb:Query",\s*"dynamodb:DeleteItem"[\s\S]*?aws_dynamodb_table\.event_log\.arn/,
      );
      expect(purgePolicy).toMatch(
        /Sid\s*=\s*"DynamoDBDeleteStagedChanges"[\s\S]*?"dynamodb:Query",\s*"dynamodb:DeleteItem"[\s\S]*?aws_dynamodb_table\.staged_changes\.arn/,
      );
      expect(purgePolicy).toMatch(
        /Sid\s*=\s*"DynamoDBWriteProfilePurgedAt"[\s\S]*?"dynamodb:UpdateItem",\s*"dynamodb:GetItem"[\s\S]*?aws_dynamodb_table\.sync_profiles\.arn/,
      );
    });
  });

  describe("SSM parameter namespacing", () => {
    it("names every parameter by the active workspace", () => {
      const main = readInfraFile("main.tf");
      const ssm = readInfraFile("ssm.tf");
      expect(main).toMatch(/ssm_parameter_prefix\s*=\s*"\/petroglyph\/\$\{terraform\.workspace\}"/);
      expect(ssm).toMatch(/local\.ssm_parameter_prefix/);
      expect(ssm).not.toMatch(/name\s*=\s*"\/petroglyph\//);
    });

    it("scopes the Lambda SSM read grants to the active workspace", () => {
      const iam = readInfraFile("iam.tf");
      expect(iam).toMatch(
        /ssm_parameter_arn_prefix\s*=\s*"\$\{local\.ssm_arn_prefix\}\$\{local\.ssm_parameter_prefix\}"/,
      );
      expect(iam).not.toMatch(/ssm_arn_prefix\}\/petroglyph\//);
    });
  });

  describe("tf-apply.sh", () => {
    it("runs terraform init with backend config", () => {
      const script = readScript("tf-apply.sh");
      expect(script).toMatch(/terraform init/);
      expect(script).toMatch(/-backend-config/);
    });

    it("selects or creates the workspace", () => {
      const script = readScript("tf-apply.sh");
      expect(script).toMatch(/terraform workspace select/);
    });

    it("runs terraform plan with a destroy guard", () => {
      const script = readScript("tf-apply.sh");
      expect(script).toMatch(/terraform plan/);
      expect(script).toMatch(/to destroy/);
    });

    it("runs terraform apply", () => {
      const script = readScript("tf-apply.sh");
      expect(script).toMatch(/terraform apply/);
    });

    it("accepts --profile and --workspace flags", () => {
      const script = readScript("tf-apply.sh");
      expect(script).toMatch(/--profile/);
      expect(script).toMatch(/--workspace/);
    });
  });

  describe("package.json scripts", () => {
    it("exposes a bootstrap script", () => {
      const pkg = JSON.parse(readInfraFile("package.json")) as {
        scripts: { [key: string]: string };
      };
      expect(pkg.scripts).toHaveProperty("bootstrap");
      expect(pkg.scripts["bootstrap"]).toMatch(/bootstrap\.sh/);
    });

    it("exposes a tf:apply script", () => {
      const pkg = JSON.parse(readInfraFile("package.json")) as {
        scripts: { [key: string]: string };
      };
      expect(pkg.scripts).toHaveProperty("tf:apply");
      expect(pkg.scripts["tf:apply"]).toMatch(/tf-apply\.sh/);
    });

    it("exposes a migrate-ssm script", () => {
      const pkg = JSON.parse(readInfraFile("package.json")) as {
        scripts: { [key: string]: string };
      };
      expect(pkg.scripts).toHaveProperty("migrate-ssm");
      expect(pkg.scripts["migrate-ssm"]).toMatch(/migrate-ssm-namespace\.sh/);
    });
  });
});
