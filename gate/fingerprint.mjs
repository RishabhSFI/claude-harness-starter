import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function treeFingerprint(dir) {
  const tmp = mkdtempSync(join(tmpdir(), "fp-"));
  try {
    const index = resolve(dir, execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: dir, encoding: "utf8" }).trim());
    const copy = join(tmp, "index");
    if (existsSync(index)) copyFileSync(index, copy);
    const env = { ...process.env, GIT_INDEX_FILE: copy };
    execFileSync("git", ["add", "-A"], { cwd: dir, env, stdio: "ignore" });
    execFileSync("git", ["rm", "-r", "--cached", "-q", "--ignore-unmatch", ".claude/loop"], { cwd: dir, env, stdio: "ignore" });
    return execFileSync("git", ["write-tree"], { cwd: dir, env, encoding: "utf8" }).trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
