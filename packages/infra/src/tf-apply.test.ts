import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const currentFilePath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(currentFilePath), "../../..");
const scriptPath = resolve(repoRoot, "packages/infra/scripts/tf-apply.sh");

// The stub `aws` reports this account, so the script derives the artifact
// bucket bootstrap.sh creates for it.
const STUB_ACCOUNT_ID = "999999999999";

const TERRAFORM_STUB = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.PETROGLYPH_TEST_CALLS, JSON.stringify({ binary: "terraform", args }) + "\\n");
if (args[0] === "show") {
  if (process.env.PETROGLYPH_TEST_STATE === undefined) {
    process.stderr.write("No state.\\n");
    process.exit(1);
  }
  process.stdout.write(process.env.PETROGLYPH_TEST_STATE);
} else if (args[0] === "plan") {
  process.stdout.write("No changes. Your infrastructure matches the configuration.\\n");
}
`;

const AWS_STUB = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.PETROGLYPH_TEST_CALLS, JSON.stringify({ binary: "aws", args }) + "\\n");
const command = args.join(" ");
if (command.includes("sts get-caller-identity")) {
  process.stdout.write("${STUB_ACCOUNT_ID}");
} else if (command.includes("dynamodb list-tables")) {
  process.stdout.write("petroglyph-file-records-production petroglyph-refresh-tokens-production petroglyph-sync-profiles-production petroglyph-users-production");
} else if (command.includes("s3api get-bucket-lifecycle-configuration")) {
  process.stdout.write("Enabled");
} else if (command.includes("ssm get-parameters-by-path")) {
  process.stdout.write("/petroglyph/production/github/client-id /petroglyph/production/github/client-secret /petroglyph/production/jwt/private-key /petroglyph/production/jwt/public-key /petroglyph/production/onedrive/client-id /petroglyph/production/onedrive/client-secret");
}
`;

interface LambdaFunctionFixture {
  /** Resource name under aws_lambda_function, e.g. "petroglyph_api". */
  name: string;
  /** s3_key of the artifact the function is deployed from. */
  artifact: string;
  /** Declared with count = 1, so its state address carries the index. */
  counted?: boolean;
}

interface StubCall {
  binary: string;
  args: string[];
}

interface TfApplyResult {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: StubCall[];
}

const DEPLOYED_FUNCTIONS: LambdaFunctionFixture[] = [
  { name: "petroglyph_api", artifact: "lambda-aaaa.zip" },
  { name: "petroglyph_ingest_onedrive", artifact: "ingest-onedrive-bbbb.zip", counted: true },
  { name: "petroglyph_adapter_onedrive", artifact: "ingest-onedrive-bbbb.zip", counted: true },
  { name: "petroglyph_adapter_catch_up", artifact: "ingest-onedrive-bbbb.zip", counted: true },
  { name: "petroglyph_processor", artifact: "processor-cccc.zip", counted: true },
  { name: "petroglyph_sync_worker", artifact: "sync-worker-dddd.zip", counted: true },
  { name: "petroglyph_sync_relay", artifact: "sync-relay-eeee.zip", counted: true },
  { name: "petroglyph_staging_forwarder", artifact: "forwarder-ffff.zip", counted: true },
  { name: "petroglyph_staging_dispatch", artifact: "forwarder-ffff.zip", counted: true },
  { name: "petroglyph_profile_purge", artifact: "forwarder-ffff.zip", counted: true },
  { name: "petroglyph_profile_purge_worker", artifact: "forwarder-ffff.zip", counted: true },
  { name: "petroglyph_stuck_purge_alarm", artifact: "forwarder-ffff.zip", counted: true },
  { name: "petroglyph_staging_delivery", artifact: "staging-delivery-gggg.zip", counted: true },
  { name: "petroglyph_graph_stub", artifact: "graph-stub-hhhh.zip", counted: true },
];

/** `terraform show -json` output for a workspace holding the given functions. */
function createTerraformState(lambdaFunctions: LambdaFunctionFixture[]): string {
  const bucket = "petroglyph-lambda-artifacts-123456789012";
  return JSON.stringify({
    format_version: "1.0",
    terraform_version: "1.9.0",
    values: {
      root_module: {
        resources: lambdaFunctions.map((lambdaFunction) => ({
          address: `aws_lambda_function.${lambdaFunction.name}${lambdaFunction.counted === true ? "[0]" : ""}`,
          mode: "managed",
          type: "aws_lambda_function",
          name: lambdaFunction.name,
          provider_name: "registry.terraform.io/hashicorp/aws",
          schema_version: 0,
          values: {
            function_name: `${lambdaFunction.name}-production`,
            s3_bucket: bucket,
            s3_key: lambdaFunction.artifact,
          },
          sensitive_values: { environment: [{}] },
        })),
      },
    },
  });
}

/**
 * Runs tf-apply.sh with `aws` and `terraform` replaced by recording stubs.
 * Omit `state` to model a workspace that has never been applied.
 */
function runTfApply({ state, args = [] }: { state?: string; args?: string[] }): TfApplyResult {
  const workingDirectory = mkdtempSync(join(tmpdir(), "petroglyph-tf-apply-"));
  const binDirectory = join(workingDirectory, "bin");
  const callsPath = join(workingDirectory, "calls.jsonl");
  mkdirSync(binDirectory);
  writeFileSync(callsPath, "");
  writeFileSync(join(binDirectory, "terraform"), TERRAFORM_STUB);
  writeFileSync(join(binDirectory, "aws"), AWS_STUB);
  chmodSync(join(binDirectory, "terraform"), 0o755);
  chmodSync(join(binDirectory, "aws"), 0o755);

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDirectory}:${process.env["PATH"] ?? ""}`,
    PETROGLYPH_TEST_CALLS: callsPath,
  };
  if (state !== undefined) {
    environment["PETROGLYPH_TEST_STATE"] = state;
  }

  try {
    const result = spawnSync(
      "bash",
      [scriptPath, "--profile", "test-admin", "--workspace", "production", ...args],
      { env: environment, encoding: "utf8" },
    );
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as StubCall),
    };
  } finally {
    rmSync(workingDirectory, { recursive: true, force: true });
  }
}

/** The arguments terraform was invoked with for `command`, or undefined. */
function terraformCall(result: TfApplyResult, command: string): string[] | undefined {
  return result.calls.find((call) => call.binary === "terraform" && call.args[0] === command)?.args;
}

/** The `-var` assignments terraform was invoked with, as a variable → value map. */
function artifactVars(args: string[]): { [variable: string]: string } {
  return Object.fromEntries(
    args
      .filter((argument) => argument.startsWith("-var="))
      .map((argument) => {
        const assignment = argument.slice("-var=".length);
        const separator = assignment.indexOf("=");
        return [assignment.slice(0, separator), assignment.slice(separator + 1)];
      }),
  );
}

function appliedArtifactVars(result: TfApplyResult): { [variable: string]: string } {
  const apply = terraformCall(result, "apply");
  if (apply === undefined) {
    throw new Error(`terraform apply was not invoked:\n${JSON.stringify(result.calls, null, 2)}`);
  }
  return artifactVars(apply);
}

describe("tf-apply.sh", () => {
  it("re-applies with the artifacts already deployed when no artifact flags are given", () => {
    const result = runTfApply({ state: createTerraformState(DEPLOYED_FUNCTIONS) });

    expect(result.status).toBe(0);
    expect(appliedArtifactVars(result)).toEqual({
      api_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      api_zip_s3_key: "lambda-aaaa.zip",
      ingest_onedrive_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      ingest_onedrive_zip_s3_key: "ingest-onedrive-bbbb.zip",
      processor_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      processor_zip_s3_key: "processor-cccc.zip",
      sync_worker_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      sync_worker_zip_s3_key: "sync-worker-dddd.zip",
      sync_relay_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      sync_relay_zip_s3_key: "sync-relay-eeee.zip",
      forwarder_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      forwarder_zip_s3_key: "forwarder-ffff.zip",
      staging_delivery_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      staging_delivery_zip_s3_key: "staging-delivery-gggg.zip",
      graph_stub_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      graph_stub_zip_s3_key: "graph-stub-hhhh.zip",
    });
  });

  it("resolves the shared forwarder artifact when the profile-purge function is deployed", () => {
    const result = runTfApply({
      state: createTerraformState([
        { name: "petroglyph_api", artifact: "lambda-aaaa.zip" },
        { name: "petroglyph_profile_purge", artifact: "forwarder-ffff.zip", counted: true },
      ]),
    });

    expect(result.status).toBe(0);
    expect(appliedArtifactVars(result)).toEqual({
      api_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      api_zip_s3_key: "lambda-aaaa.zip",
      forwarder_zip_s3_bucket: "petroglyph-lambda-artifacts-123456789012",
      forwarder_zip_s3_key: "forwarder-ffff.zip",
    });
  });

  it("refuses to repoint a deployed function at a placeholder artifact", () => {
    const result = runTfApply({
      state: createTerraformState(DEPLOYED_FUNCTIONS),
      args: ["--api-zip-key", "placeholder/lambda.zip"],
    });

    expect(result.status).not.toBe(0);
    expect(terraformCall(result, "plan")).toBeUndefined();
    expect(terraformCall(result, "apply")).toBeUndefined();
    expect(result.stderr).toContain("api_zip_s3_key");
  });

  it("refuses to blank the artifact of a deployed function", () => {
    const result = runTfApply({
      state: createTerraformState(DEPLOYED_FUNCTIONS),
      args: ["--zip-var", "ingest_onedrive_zip_s3_key="],
    });

    expect(result.status).not.toBe(0);
    expect(terraformCall(result, "apply")).toBeUndefined();
    expect(result.stderr).toContain("ingest_onedrive_zip_s3_key");
  });

  it("refuses to apply to an empty workspace without an API artifact key", () => {
    const result = runTfApply({});

    expect(result.status).not.toBe(0);
    expect(terraformCall(result, "apply")).toBeUndefined();
    expect(result.stderr).toContain("api_zip_s3_key");
  });

  it("applies the API artifact key given on the command line to an empty workspace", () => {
    const result = runTfApply({ args: ["--api-zip-key", "lambda-cccc.zip"] });

    expect(result.status).toBe(0);
    expect(appliedArtifactVars(result)).toEqual({
      api_zip_s3_bucket: `petroglyph-lambda-artifacts-${STUB_ACCOUNT_ID}`,
      api_zip_s3_key: "lambda-cccc.zip",
    });
  });
});
