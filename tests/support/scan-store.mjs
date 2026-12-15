// Codex 01a274f1 · 2026-12-14T17:31:25Z. Scan the same workerd store as the size and durability tests.
import { execFileSync } from "node:child_process";
import { STACK_NAME, stackRunning, storePath } from "./env.mjs";

// Search SQLite and its WAL. Skip the transient shared-memory index, which has no row data.
// Needles arrive on stdin to keep OAuth tokens off the command line.
export function grepData(needles) {
  const docker = stackRunning(), store = storePath(docker);
  const where = docker ? `${STACK_NAME}:${store}` : store;
  const scan = ["grep", "-rlaF", "--exclude=*-shm", "-f", "-", store];
  const [cmd, ...args] = docker ? ["docker", "exec", "-i", STACK_NAME, ...scan] : scan;
  try {
    const files = execFileSync(cmd, args, { input: needles.join("\n") + "\n", encoding: "utf8" });
    return { where, files: files.split("\n").filter(Boolean) };
  } catch (e) {
    if (e.status === 1 && !e.stderr?.length) return { where, files: [] }; // grep found no matches
    throw e;
  }
}
