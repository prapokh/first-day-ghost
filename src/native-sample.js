import { createHash } from "node:crypto"; import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

const outputLimit = 8000;
const bounded = (value) => value.slice(-outputLimit);
const safeEnv = () => Object.fromEntries(
  ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]])
);

function runProcess(args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const child = spawn(process.execPath, [npmCli, ...args], {
      cwd,
      env: safeEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = bounded(stdout + chunk); });
    child.stderr.on("data", (chunk) => { stderr = bounded(stderr + chunk); });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 125, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 125),
        stdout,
        stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms` : stderr
      });
    });
  });
}

function runNode(args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: safeEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = bounded(stdout + chunk); });
    child.stderr.on("data", (chunk) => { stderr = bounded(stderr + chunk); });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 125, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 125),
        stdout,
        stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms` : stderr
      });
    });
  });
}

export async function runNativeSample(command, cwd, timeoutMs) { const manifestBytes = await readFile(path.join(cwd, "package.json")); const entryBytes = await readFile(path.join(cwd, "index.js")); if (createHash("sha256").update(manifestBytes).digest("hex").toUpperCase() !== "7A76610BB7BC99A050FCCF886595D88E261FBD91B5CCC1475ECFBE7A9F50AB9E" || createHash("sha256").update(entryBytes).digest("hex").toUpperCase() !== "E4BDB8B24649F99710293096110995D813DF12665144F7BB636CF26B49FA0861") return { code: 125, stdout: "", stderr: "Native sample mode refused: bundled manifest or entrypoint differs from the audited fixture." };
  const manifest = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
  if (command === "node --version") return runNode(["--version"], cwd, timeoutMs); if (command === "npm install") {
    if (Object.keys(manifest.dependencies ?? {}).length || Object.keys(manifest.devDependencies ?? {}).length) {
      return { code: 125, stdout: "", stderr: "Native sample mode only permits dependency-free targets." };
    }
    return runProcess([
      "--userconfig", path.join(cwd, ".npmrc-empty"),
      "--cache", path.join(cwd, ".npm-cache"),
      "install", "--ignore-scripts", "--offline", "--no-audit", "--package-lock=false"
    ], cwd, timeoutMs);
  }
  if (command === "npm start") {
    if (manifest.scripts?.start !== undefined) {
      return { code: 125, stdout: "", stderr: "Native sample mode refuses an unapproved start script." };
    }
    return { code: 1, stdout: "", stderr: 'npm error Missing script: "start"' };
  }
  if (command === "node --input-type=module -e \"import { copyFile } from 'node:fs/promises'; await copyFile('.env.example', '.env')\"") {
    return runNode(["--input-type=module", "-e", "import { copyFile } from 'node:fs/promises'; await copyFile('.env.example', '.env')"], cwd, timeoutMs);
  }
  if (command === "npm run start:dev" && manifest.scripts?.["start:dev"] === "node index.js") {
    return runNode([path.join(cwd, "index.js")], cwd, timeoutMs);
  }
  return { code: 125, stdout: "", stderr: `Native sample mode refused command outside its allowlist: ${command}` };
}
