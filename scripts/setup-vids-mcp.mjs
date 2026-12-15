#!/usr/bin/env node
/**
 * Automatically clones (or updates) GTAI-1/vids-mcp, installs its dependencies,
 * and builds dist/index.js so gemini-vids can bridge it over HTTPS Streamable HTTP MCP.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, "..");
const repoUrl = process.env.VIDS_MCP_REPO_URL || "https://github.com/GTAI-1/vids-mcp.git";
const targetDir = resolve(process.env.VIDS_MCP_DIR || resolve(projectRoot, "vendor", "vids-mcp"));
const shouldUpdate = process.argv.includes("--update");
const skipIfBuilt = process.argv.includes("--if-missing");

function run(cmd, args, cwd) {
  console.log(`[setup:vids] $ ${cmd} ${args.join(" ")} (cwd=${cwd})`);
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: process.env,
    shell: process.platform === "win32",
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

export function ensureVidsMcpBuilt() {
  const entry = resolve(targetDir, "dist", "index.js");
  if (skipIfBuilt && existsSync(entry)) {
    console.log(`[setup:vids] Already built: ${entry}`);
    return entry;
  }

  mkdirSync(dirname(targetDir), { recursive: true });

  if (!existsSync(targetDir)) {
    console.log(`[setup:vids] Cloning ${repoUrl} into ${targetDir}...`);
    run("git", ["clone", "--depth", "1", repoUrl, targetDir], dirname(targetDir));
  } else if (shouldUpdate && existsSync(resolve(targetDir, ".git"))) {
    console.log(`[setup:vids] Updating existing repo at ${targetDir}...`);
    run("git", ["pull", "--ff-only"], targetDir);
  } else {
    console.log(`[setup:vids] Using existing vids-mcp directory: ${targetDir}`);
  }

  if (!existsSync(resolve(targetDir, "node_modules")) || shouldUpdate) {
    run("npm", ["install"], targetDir);
  }

  if (!existsSync(entry) || shouldUpdate) {
    run("npm", ["run", "build"], targetDir);
  }

  if (!existsSync(entry)) {
    throw new Error(`[setup:vids] Build finished but ${entry} was not found.`);
  }

  console.log(`[setup:vids] Ready: ${entry}`);
  return entry;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensureVidsMcpBuilt();
  } catch (err) {
    console.error("[setup:vids] Failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
