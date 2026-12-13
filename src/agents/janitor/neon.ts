// Linux worker only. The controller keeps the shelf key. Each CLI gets a fresh, empty filesystem
// except system binaries, CA/network configuration and its own subscription login (read-only).
import { isNeonModel } from "./config.ts";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";

export const NEON = "gemini-4-neon-medium";
const ajv = new Ajv2020({ strict: false });
const failed = () => new Error("Neon did not return a valid, tool-free result");

export function neonArgs(home: string, model = NEON): string[] {
  const login = join(home, ".gemini/antigravity-cli");
  const mounts = ["/etc/ssl", "/etc/resolv.conf", "/etc/hosts", "/etc/passwd", "/etc/nsswitch.conf",
    join(login, "antigravity-oauth-token"), join(login, "installation_id")];
  return [
    "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--new-session",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...mounts.flatMap((path) => ["--ro-bind", path, path]),
    "--ro-bind", join(home, ".local/bin/agy"), "/opt/agy", "--dir", "/work", "--chdir", "/work",
    "--clearenv", "--setenv", "HOME", home, "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "/opt/agy", "--input-format", "stream-json", "--output-format", "stream-json",
    "--model", model, "--disable-slash-commands", "--print-timeout", "150s", "--settings",
    JSON.stringify({ permissions: { deny: ["mcp(*)", "command(*)", "write_file(*)", "read_file(*)", "read_url(*)", "search_web(*)"] } }),
  ];
}

export function decodeNeon(raw: string, schema: object, model = NEON): unknown {
  try {
    const events = raw.trim().split("\n").map((line) => JSON.parse(line));
    const results = events.filter((e) => e.event === "result");
    if (events[0]?.init?.model !== model || results.length !== 1 || results[0].result.status !== "SUCCESS" ||
        events.some((e) => e.step_update?.tool_name || e.event === "error")) throw failed();
    const response = results[0].result.response.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
    const output = JSON.parse(response);
    if (!ajv.validate(schema, output)) throw failed();
    return output;
  } catch { throw failed(); } // Never log provider output, saved words or decoder details.
}

export async function neonJson(input: { prompt: string; schema: object; model: string }): Promise<unknown> {
  if (!isNeonModel(input.model)) throw new Error("Expected a Neon model");
  const content = [
    "Return only one JSON object matching this schema. Do not use any tools or read any files.",
    JSON.stringify(input.schema), input.prompt,
  ].join("\n");
  // Send a single NDJSON turn on stdin, never user data in the process list or a shell.
  const line = JSON.stringify({ event: "user", message: { content } }) + "\n";
  if (Buffer.byteLength(line) > 1_000_000) throw new Error("Neon input exceeds the single-turn limit");
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/bwrap", neonArgs(homedir(), input.model), {
      cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"],
      timeout: 165_000, killSignal: "SIGKILL",
    });
    child.on("error", () => reject(new Error("Could not start the isolated Neon worker")));
    child.stdin.on("error", () => { child.kill("SIGKILL"); reject(failed()); });
    child.stdin.end(line);
    let data = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4_000_000) child.kill("SIGKILL");
    });
    child.on("close", (code) => {
      if (code !== 0) return reject(failed());
      try { resolve(decodeNeon(data, input.schema, input.model)); } catch { reject(failed()); }
    });
  });
}
