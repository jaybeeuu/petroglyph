#!/usr/bin/env node
// Resolve the Lambda deployment-artifact Terraform variables for tf-apply.sh.
//
// `terraform apply` repoints every Lambda to whatever the artifact variables
// say, and a variable the caller omits falls back to its Terraform default
// ("" for every function but the API, which has none). Applying without them
// therefore points the API at the placeholder artifact and disables the rest.
//
// This helper reads the target workspace's own state, resolves each artifact
// variable to the value already deployed, and refuses when the resolved values
// would blank or placeholder a function that is already running.
//
// Usage:
//   terraform show -json > state.json
//   node scripts/resolve-lambda-artifact-vars.mjs --state state.json \
//     --artifact-bucket <bucket> [--set <variable>=<value>]...
//
// Prints one `-var=<name>=<value>` argument per line for terraform to consume.
// Exits 1 with the reason on stderr when applying would damage a live stack,
// and 2 on a usage error.

import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Each Lambda deployment artifact: the bucket/key variable pair that feeds it
 * and the functions it is deployed to. `required` marks the pair Terraform
 * cannot default, so an apply to a workspace without state must supply it.
 */
const artifacts = [
  {
    bucketVariable: "api_zip_s3_bucket",
    keyVariable: "api_zip_s3_key",
    functions: ["aws_lambda_function.petroglyph_api"],
    required: true,
  },
  {
    bucketVariable: "ingest_onedrive_zip_s3_bucket",
    keyVariable: "ingest_onedrive_zip_s3_key",
    functions: [
      "aws_lambda_function.petroglyph_ingest_onedrive",
      "aws_lambda_function.petroglyph_adapter_onedrive",
      "aws_lambda_function.petroglyph_adapter_catch_up",
    ],
  },
  {
    bucketVariable: "processor_zip_s3_bucket",
    keyVariable: "processor_zip_s3_key",
    functions: ["aws_lambda_function.petroglyph_processor"],
  },
  {
    bucketVariable: "sync_worker_zip_s3_bucket",
    keyVariable: "sync_worker_zip_s3_key",
    functions: ["aws_lambda_function.petroglyph_sync_worker"],
  },
  {
    bucketVariable: "sync_relay_zip_s3_bucket",
    keyVariable: "sync_relay_zip_s3_key",
    functions: ["aws_lambda_function.petroglyph_sync_relay"],
  },
  {
    bucketVariable: "forwarder_zip_s3_bucket",
    keyVariable: "forwarder_zip_s3_key",
    functions: [
      "aws_lambda_function.petroglyph_staging_forwarder",
      "aws_lambda_function.petroglyph_staging_dispatch",
      "aws_lambda_function.petroglyph_profile_purge",
      "aws_lambda_function.petroglyph_profile_purge_worker",
      "aws_lambda_function.petroglyph_stuck_purge_alarm",
    ],
  },
  {
    bucketVariable: "staging_delivery_zip_s3_bucket",
    keyVariable: "staging_delivery_zip_s3_key",
    functions: ["aws_lambda_function.petroglyph_staging_delivery"],
  },
  {
    bucketVariable: "graph_stub_zip_s3_bucket",
    keyVariable: "graph_stub_zip_s3_key",
    functions: ["aws_lambda_function.petroglyph_graph_stub"],
  },
];

const artifactVariables = new Set(
  artifacts.flatMap((artifact) => [artifact.bucketVariable, artifact.keyVariable]),
);

const stateSchema = z.object({
  values: z
    .object({
      root_module: z
        .object({
          resources: z.array(
            z.object({
              address: z.string(),
              type: z.string(),
              values: z.record(z.string(), z.unknown()).nullish(),
            }),
          ),
        })
        .nullish(),
    })
    .nullish(),
});

const usage =
  "usage: resolve-lambda-artifact-vars.mjs --state <file> --artifact-bucket <bucket> [--set <variable>=<value>]...";

function refuse(message, exitCode) {
  process.stderr.write(`${message}\n`);
  process.exit(exitCode);
}

function failUsage(message) {
  refuse(`${message}\n${usage}`, 2);
}

function parseArguments(argv) {
  const options = {
    statePath: undefined,
    artifactBucket: "",
    overrides: new Map(),
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--state") {
      options.statePath = value;
    } else if (flag === "--artifact-bucket") {
      options.artifactBucket = value;
    } else if (flag === "--set") {
      const separator = (value ?? "").indexOf("=");
      if (separator < 1) {
        failUsage(`--set expects <variable>=<value>, got "${value ?? ""}"`);
      }
      const variable = value.slice(0, separator);
      if (!artifactVariables.has(variable)) {
        failUsage(`--set ${variable} is not a Lambda artifact variable`);
      }
      options.overrides.set(variable, value.slice(separator + 1));
    } else {
      failUsage(`unknown argument "${flag ?? ""}"`);
    }
    index += 1;
  }

  if (options.statePath === undefined) {
    failUsage("--state is required");
  }
  return options;
}

/** `aws_lambda_function.petroglyph_processor[0]` -> `aws_lambda_function.petroglyph_processor`. */
function baseAddress(address) {
  return address.replace(/\[[^\]]*\]$/, "");
}

/** Every deployed resource instance of the given type, keyed by base address. */
function readDeployedLambdaFunctions(statePath) {
  const deployed = new Map();

  let rawState;
  try {
    rawState = readFileSync(statePath, "utf8");
  } catch {
    return deployed;
  }
  if (rawState.trim() === "") {
    return deployed;
  }

  let state;
  try {
    state = JSON.parse(rawState);
  } catch {
    refuse(`state file ${statePath} is not JSON`, 1);
  }

  const parsed = stateSchema.safeParse(state);
  if (!parsed.success) {
    refuse(`state file ${statePath} is not terraform show -json output`, 1);
  }

  const resources = parsed.data.values?.root_module?.resources ?? [];
  for (const resource of resources) {
    if (resource.type !== "aws_lambda_function" || resource.values == null) {
      continue;
    }
    const address = baseAddress(resource.address);
    const instances = deployed.get(address) ?? [];
    instances.push({
      bucket: typeof resource.values.s3_bucket === "string" ? resource.values.s3_bucket : "",
      key: typeof resource.values.s3_key === "string" ? resource.values.s3_key : "",
    });
    deployed.set(address, instances);
  }

  return deployed;
}

function isPlaceholderArtifact(key) {
  return key === "placeholder/" || key.startsWith("placeholder/");
}

/**
 * The state's current artifact for a pair, taken from whichever of its
 * functions is deployed.
 */
function readDeployedArtifact(deployed, functions) {
  const instances = functions.flatMap((address) => deployed.get(address) ?? []);
  return {
    bucket: instances.find((instance) => instance.bucket !== "")?.bucket ?? "",
    key: instances.find((instance) => instance.key !== "")?.key ?? "",
  };
}

function resolveArtifact(artifact, options, deployed) {
  const current = readDeployedArtifact(deployed, artifact.functions);
  const key = options.overrides.get(artifact.keyVariable) ?? current.key;
  const deployedBucket = current.bucket !== "" ? current.bucket : undefined;
  const bucket =
    options.overrides.get(artifact.bucketVariable) ??
    deployedBucket ??
    (key === "" ? "" : options.artifactBucket);

  const functions = artifact.functions.join(", ");

  if (key === "") {
    if (current.key !== "") {
      return {
        error: `${artifact.keyVariable} would be blanked (deployed: "${current.key}"), which disables ${functions}`,
      };
    }
    if (current.bucket !== "") {
      return {
        error: `${artifact.bucketVariable} would be blanked (deployed: "${current.bucket}"), which disables ${functions}`,
      };
    }
    if (artifact.required) {
      return {
        error: `${artifact.keyVariable} has no Terraform default and the workspace has no deployed artifact; pass --api-zip-key <key>`,
      };
    }
    return { args: [] };
  }

  if (current.key !== "" && isPlaceholderArtifact(key) && key !== current.key) {
    return {
      error: `${artifact.keyVariable} would repoint ${functions} from "${current.key}" to the placeholder artifact "${key}"`,
    };
  }

  if (bucket === "") {
    return {
      error: `${artifact.bucketVariable} would be blanked (deployed: "${current.bucket}")`,
    };
  }

  return {
    args: [`-var=${artifact.bucketVariable}=${bucket}`, `-var=${artifact.keyVariable}=${key}`],
  };
}

const options = parseArguments(process.argv.slice(2));
const deployed = readDeployedLambdaFunctions(options.statePath);

const knownFunctions = new Set(artifacts.flatMap((artifact) => artifact.functions));
const unknownFunctions = [...deployed.keys()].filter((address) => !knownFunctions.has(address));
if (unknownFunctions.length > 0) {
  refuse(
    `state declares Lambda functions this script has no artifact variable for: ${unknownFunctions.join(", ")}; ` +
      "add them to the artifact table before applying",
    1,
  );
}

const variableArguments = [];
for (const artifact of artifacts) {
  const resolved = resolveArtifact(artifact, options, deployed);
  if (resolved.error !== undefined) {
    refuse(`refusing to apply: ${resolved.error}`, 1);
  }
  variableArguments.push(...resolved.args);
}

process.stdout.write(variableArguments.map((argument) => `${argument}\n`).join(""));
