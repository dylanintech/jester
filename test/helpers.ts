import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/shadow.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function temp(name: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `jester-test-${name}-`)));
  made.push(d);
  return d;
}

export function repo(dir: string, files: Record<string, string>): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  git(["init", "-q", "-b", "main"], { cwd: dir, env });
  git(["add", "-A"], { cwd: dir, env });
  git(["commit", "-q", "-m", "start"], { cwd: dir, env });
  return dir;
}
