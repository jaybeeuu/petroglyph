import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts/bootstrap.sh");

const STUB_ACCOUNT_ID = "123456789012";

const AWS_STUB = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.PETROGLYPH_TEST_CALLS, JSON.stringify({ binary: "aws", args }) + "\\n");

let index = 0;
while (index < args.length && args[index] === "--region") {
  index += 2;
}
const command = args.slice(index);
const [service, action] = command;
const mode = process.env.PETROGLYPH_TEST_AWS_MODE;
const fail = (message) => {
  process.stderr.write(message + "\\n");
  process.exit(1);
};

if (service === "sts" && action === "get-caller-identity") {
  process.stdout.write("${STUB_ACCOUNT_ID}");
  process.exit(0);
}

if (mode === "absent") {
  if (service === "s3api" && action === "head-bucket") fail("bucket does not exist");
  if (service === "s3api" && action === "head-object") fail("object does not exist");
  if (service === "dynamodb" && action === "describe-table") fail("table does not exist");
  if (service === "iam" && action === "get-open-id-connect-provider") fail("provider does not exist");
  if (service === "iam" && action === "get-role") fail("role does not exist");
  if (service === "iam" && action === "get-policy") fail("policy does not exist");
  if (service === "iam" && action === "get-role-policy") fail("inline policy does not exist");
  if (service === "iam" && action === "list-attached-role-policies") process.exit(0);
  process.exit(0);
}

if (mode === "drift") {
  const has = (...tokens) => tokens.every((token, offset) => command[offset] === token);
  if (has("s3api", "head-bucket") || has("s3api", "head-object") ||
      has("dynamodb", "describe-table") || has("iam", "get-open-id-connect-provider") ||
      has("iam", "get-role")) {
    process.exit(0);
  }
  if (has("iam", "get-policy")) {
    if (command.includes("Policy.DefaultVersionId")) process.stdout.write("v5\\n");
    process.exit(0);
  }
  if (has("iam", "get-policy-version")) {
    process.stdout.write('{"Version":"2012-10-17","Statement":[]}\\n');
    process.exit(0);
  }
  if (has("iam", "list-policy-versions")) {
    if (command.some((arg) => arg.includes("length(Versions)"))) process.stdout.write("5\\n");
    else process.stdout.write("v1\\n");
    process.exit(0);
  }
  if (has("iam", "list-attached-role-policies")) {
    process.stdout.write("petroglyph-github-actions-deploy-production\\n");
    process.exit(0);
  }
  if (has("iam", "get-role-policy")) {
    process.stdout.write('{"Version":"2012-10-17","Statement":[]}\\n');
    process.exit(0);
  }
  if (has("iam", "delete-policy-version") || has("iam", "create-policy-version") ||
      has("iam", "put-role-policy")) {
    process.exit(0);
  }
}

fail("unsupported aws command in mode " + mode + ": " + command.join(" "));
`;

const TERRAFORM_STUB = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(
  process.env.PETROGLYPH_TEST_CALLS,
  JSON.stringify({ binary: "terraform", args: process.argv.slice(2) }) + "\\n",
);
process.exit(0);
`;

interface StubCall {
  readonly binary: string;
  readonly args: readonly string[];
}

interface PolicyDocument {
  readonly Version: string;
  readonly Statement: readonly PolicyStatement[];
}

interface PolicyStatement {
  readonly Sid?: string;
  readonly Action?: string | readonly string[];
  readonly Resource?: string | readonly string[];
  readonly Condition?: {
    readonly StringEquals?: Readonly<{ [key: string]: string }>;
  };
}

interface BootstrapRun {
  readonly status: number | null;
  readonly calls: readonly StubCall[];
}

/** Runs bootstrap.sh with `aws` and `terraform` replaced by recording stubs. */
function runBootstrap({ mode, check }: { mode: "absent" | "drift"; check: boolean }): BootstrapRun {
  const workingDirectory = mkdtempSync(join(tmpdir(), "petroglyph-bootstrap-"));
  const binDirectory = join(workingDirectory, "bin");
  const callsPath = join(workingDirectory, "calls.jsonl");
  mkdirSync(binDirectory);
  writeFileSync(callsPath, "");
  writeFileSync(join(binDirectory, "aws"), AWS_STUB);
  writeFileSync(join(binDirectory, "terraform"), TERRAFORM_STUB);
  chmodSync(join(binDirectory, "aws"), 0o755);
  chmodSync(join(binDirectory, "terraform"), 0o755);

  try {
    const result = spawnSync("bash", [scriptPath, "--no-profile", ...(check ? ["--check"] : [])], {
      env: {
        ...process.env,
        PATH: `${binDirectory}:${process.env["PATH"] ?? ""}`,
        PETROGLYPH_TEST_AWS_MODE: mode,
        PETROGLYPH_TEST_CALLS: callsPath,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    const calls = readFileSync(callsPath, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as StubCall);
    return { status: result.status, calls };
  } finally {
    rmSync(workingDirectory, { recursive: true, force: true });
  }
}

function awsCalls(calls: readonly StubCall[], service: string, action: string): StubCall[] {
  return calls.filter(
    (call) =>
      call.binary === "aws" &&
      call.args[0] === "--region" &&
      call.args[2] === service &&
      call.args[3] === action,
  );
}

function argumentValue(call: StubCall, flag: string): string {
  const value = call.args[call.args.indexOf(flag) + 1];
  if (value === undefined) {
    throw new Error(`expected ${flag} on aws call: ${call.args.join(" ")}`);
  }
  return value;
}

function policyArgument(call: StubCall, flag: string): PolicyDocument {
  return JSON.parse(argumentValue(call, flag)) as PolicyDocument;
}

function statementWithAction(policy: PolicyDocument, action: string): PolicyStatement | undefined {
  return policy.Statement.find((statement) =>
    typeof statement.Action === "string"
      ? statement.Action === action
      : statement.Action?.includes(action) === true,
  );
}

function roleTrustSubjects(roleName: string, calls: readonly StubCall[]): string[] {
  const create = awsCalls(calls, "iam", "create-role").find(
    (call) => argumentValue(call, "--role-name") === roleName,
  );
  if (create === undefined) {
    throw new Error(`role ${roleName} was not created`);
  }
  const policy = policyArgument(create, "--assume-role-policy-document");
  return policy.Statement.flatMap((statement) => {
    const subject = statement.Condition?.StringEquals?.["token.actions.githubusercontent.com:sub"];
    return subject === undefined ? [] : [subject];
  });
}

describe("bootstrap.sh", () => {
  it("creates the bootstrap resources, roles and policies when the account is empty", () => {
    const { status, calls } = runBootstrap({ mode: "absent", check: false });

    expect(status).toBe(0);
    expect(
      awsCalls(calls, "s3api", "create-bucket").map((call) => argumentValue(call, "--bucket")),
    ).toEqual([
      `petroglyph-terraform-state-${STUB_ACCOUNT_ID}`,
      `petroglyph-lambda-artifacts-${STUB_ACCOUNT_ID}`,
    ]);
    expect(
      awsCalls(calls, "dynamodb", "create-table").map((call) =>
        argumentValue(call, "--table-name"),
      ),
    ).toEqual(["petroglyph-terraform-locks"]);
    expect(awsCalls(calls, "s3", "cp").map((call) => call.args[call.args.length - 1])).toContain(
      `s3://petroglyph-lambda-artifacts-${STUB_ACCOUNT_ID}/placeholder/lambda.zip`,
    );
    expect(calls.filter((call) => call.binary === "terraform")).toEqual([]);

    expect(roleTrustSubjects("petroglyph-github-actions-deploy-production", calls)).toEqual([
      "repo:jaybeeuu/petroglyph:environment:production",
    ]);
    expect(roleTrustSubjects("petroglyph-github-actions-deploy-qa", calls)).toEqual([
      "repo:jaybeeuu/petroglyph:environment:qa",
    ]);
    expect(roleTrustSubjects("petroglyph-github-actions-plan", calls)).toEqual([
      "repo:jaybeeuu/petroglyph:environment:terraform-plan",
    ]);

    expect(
      awsCalls(calls, "iam", "create-policy").map((call) => argumentValue(call, "--policy-name")),
    ).toEqual([
      "petroglyph-github-actions-deploy-production-workloads",
      "petroglyph-github-actions-deploy-production",
      "petroglyph-github-actions-deploy-qa-workloads",
      "petroglyph-github-actions-deploy-qa",
    ]);

    const planPolicy = awsCalls(calls, "iam", "put-role-policy").find(
      (call) => argumentValue(call, "--role-name") === "petroglyph-github-actions-plan",
    );
    if (planPolicy === undefined) {
      throw new Error("the plan role inline policy was not written");
    }
    const parameterRead = statementWithAction(
      policyArgument(planPolicy, "--policy-document"),
      "ssm:GetParameter",
    );
    expect(parameterRead?.Resource).toBe(
      `arn:aws:ssm:eu-west-2:${STUB_ACCOUNT_ID}:parameter/petroglyph/production/onedrive/client-id`,
    );
  }, 30_000);

  it("replaces a drifted deploy policy at the version limit and prunes the oldest version", () => {
    const { status, calls } = runBootstrap({ mode: "drift", check: false });

    expect(status).toBe(0);
    const deletedVersions = awsCalls(calls, "iam", "delete-policy-version");
    expect(deletedVersions).toHaveLength(4);
    expect(deletedVersions.map((call) => argumentValue(call, "--version-id"))).toEqual([
      "v1",
      "v1",
      "v1",
      "v1",
    ]);
    const createdVersions = awsCalls(calls, "iam", "create-policy-version");
    expect(createdVersions).toHaveLength(4);
    expect(createdVersions.every((call) => call.args.includes("--set-as-default"))).toBe(true);
    expect(awsCalls(calls, "iam", "put-role-policy")).toHaveLength(1);
    expect(awsCalls(calls, "iam", "create-policy")).toEqual([]);
  }, 30_000);

  it("reports drift without writing when run in check mode", () => {
    const { status, calls } = runBootstrap({ mode: "drift", check: true });

    expect(status).toBe(1);
    const writeActions = new Set([
      "create-bucket",
      "put-bucket-versioning",
      "put-public-access-block",
      "put-bucket-encryption",
      "cp",
      "create-table",
      "create-open-id-connect-provider",
      "create-role",
      "create-policy",
      "attach-role-policy",
      "delete-policy-version",
      "create-policy-version",
      "put-role-policy",
    ]);
    expect(
      calls.filter((call) => call.binary === "aws" && writeActions.has(call.args[3] ?? "")),
    ).toEqual([]);
  }, 30_000);
});
