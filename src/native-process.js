import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";

const outputLimit = 8000;
const fixedWindowsPath = [
  "C:\\Windows\\System32",
  "C:\\Windows",
  "C:\\Program Files\\nodejs",
  "C:\\Program Files\\Docker\\Docker\\resources\\bin"
].join(";");
const fixedPosixPath = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":");
const environmentKeys = ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

export function fixedPath(platform = process.platform) {
  return platform === "win32" ? fixedWindowsPath : fixedPosixPath;
}

export function safeChildEnv() {
  const env = { PATH: fixedPath() };
  for (const key of environmentKeys) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  if (process.platform === "win32" && env.SystemRoot === undefined) env.SystemRoot = "C:\\Windows";
  return env;
}

export function runProcess(executable, args, cwd, timeoutMs) {
  if (!path.isAbsolute(executable)) {
    return Promise.resolve({ code: 125, stdout: "", stderr: `Refusing non-absolute executable path: ${executable}` });
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve(result);
    };
    const child = spawn(executable, args, {
      cwd,
      env: safeChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref();
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = `${stdout}${chunk.toString("utf8")}`.slice(-outputLimit); });
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-outputLimit); });
    child.once("error", (error) => finish({ code: 125, stdout, stderr: `${stderr}\n${error.message}` }));
    child.once("close", (code) => finish({
      code: timedOut ? 124 : (code ?? 125),
      stdout,
      stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms` : stderr
    }));
  });
}

export async function findDockerExecutable(platform = process.platform) {
  const candidates = platform === "win32"
    ? ["C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe"]
    : platform === "darwin"
      ? ["/usr/local/bin/docker", "/opt/homebrew/bin/docker"]
      : ["/usr/bin/docker", "/usr/local/bin/docker"];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try only the next fixed system installation path; never search PATH.
    }
  }
  return null;
}
