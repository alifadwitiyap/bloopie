import { execFileSync } from "node:child_process";
import { copyFile, cp, readdir } from "node:fs/promises";
import { build } from "esbuild";

const node = {
  bundle: true,
  jsx: "automatic",
  jsxImportSource: "preact",
  platform: "node",
  packages: "external",
  format: "esm",
  target: "node20",
  outExtension: { ".js": ".mjs" },
};
if (process.argv[2] === "test") {
  const files = (await readdir("tests")).filter((file) => file.endsWith(".test.ts"));
  await build({
    ...node,
    entryPoints: files.map((file) => `tests/${file}`),
    outdir: ".test-build",
  });
  execFileSync(
    process.execPath,
    ["--test", ...files.map((file) => `.test-build/${file.replace(/\.ts$/, ".mjs")}`)],
    { stdio: "inherit" },
  );
} else {
  await Promise.all([
    build({ ...node, entryPoints: ["src/main.ts", "src/cli-boop.ts"], outdir: "dist" }),
    build({
      entryPoints: ["src/panel/app.tsx"],
      bundle: true,
      jsx: "automatic",
      jsxImportSource: "preact",
      format: "esm",
      target: "es2022",
      minify: true,
      outfile: "dist/panel/app.js",
    }),
  ]);
  await copyFile("src/panel/index.html", "dist/panel/index.html");
  await cp("src/panel/providers", "dist/panel/providers", { recursive: true });
  execFileSync(
    process.execPath,
    [
      "node_modules/@tailwindcss/cli/dist/index.mjs",
      "-i",
      "src/panel/styles.css",
      "-o",
      "dist/panel/styles.css",
      "--minify",
    ],
    { stdio: "inherit" },
  );
}
