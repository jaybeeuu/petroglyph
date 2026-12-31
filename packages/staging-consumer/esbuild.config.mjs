import esbuild from "esbuild";

// The lambda entries — bundled separately from the library barrel
// (dist/index.js is the tsc build consumers import via `exports`).
const common = {
  bundle: true,
  format: "esm",
  platform: "node",
  sourcemap: false,
  target: "node24",
  logLevel: "info",
  banner: {
    js: `import { createRequire } from "module"; const require = createRequire(import.meta.url);`,
  },
};

await esbuild.build({
  ...common,
  entryPoints: ["src/lambda.ts"],
  outfile: "dist/lambda.js",
});

await esbuild.build({
  ...common,
  entryPoints: ["src/dispatch-lambda.ts"],
  outfile: "dist/dispatch-lambda.js",
});

await esbuild.build({
  ...common,
  entryPoints: ["src/profile-purge-lambda.ts"],
  outfile: "dist/profile-purge-lambda.js",
});

await esbuild.build({
  ...common,
  entryPoints: ["src/profile-purge-worker-lambda.ts"],
  outfile: "dist/profile-purge-worker-lambda.js",
});

await esbuild.build({
  ...common,
  entryPoints: ["src/stuck-purge-alarm-lambda.ts"],
  outfile: "dist/stuck-purge-alarm-lambda.js",
});
