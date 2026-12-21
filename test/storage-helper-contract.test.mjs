// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

const dist = (name) => new URL(`../dist/${name}`, import.meta.url).href;

// Stands in for powershell.exe on systems that have none: it speaks the
// permission helper's protocol, one answer line per request line, and stays
// open until its input closes, as the real helper does.
const HELPER_STAND_IN = `#!/usr/bin/env node
process.stdin.setEncoding("utf8");
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf("\\n")) >= 0) {
    const checks = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    process.stdout.write("1".repeat(checks.length) + "\\n");
  }
});
`;

// What a terminal command does: check storage permissions through the
// long-lived helper, run, and leave the process to end on its own.
const COMMAND = `
import { WindowsFileSecurity } from ${JSON.stringify(dist("config/file-security.js"))};
import { main } from ${JSON.stringify(dist("main.js"))};
await new WindowsFileSecurity().verifyFile(process.env.CHECKED_FILE);
process.exitCode = await main(["--json", "config", "path"]);
`;

function run(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
  });
}

test("a finished command does not wait for the storage permission helper", async () => {
  const directory = await mkdtemp(join(tmpdir(), "novamira-hq-helper-"));
  try {
    const checked = join(directory, "checked.txt");
    await writeFile(checked, "x", { mode: 0o600 });
    let path = process.env.PATH ?? "";
    if (process.platform !== "win32") {
      const helper = join(directory, "powershell.exe");
      await writeFile(helper, HELPER_STAND_IN, { mode: 0o700 });
      await chmod(helper, 0o700);
      path = `${directory}${delimiter}${path}`;
    }
    const started = Date.now();
    const result = await run(
      process.execPath,
      ["--input-type=module", "--eval", COMMAND],
      {
        // The helper idles for two minutes before it stops by itself.
        timeout: 20_000,
        env: {
          ...process.env,
          PATH: path,
          CHECKED_FILE: checked,
          NOVAMIRA_HQ_HOME: join(directory, "home"),
          NOVAMIRA_HQ_UPDATE_CHECK: "0",
        },
      },
    );
    assert.equal(
      result.error,
      null,
      `the command was still running after ${String(Date.now() - started)} ms: ${result.stderr}`,
    );
    assert.equal(JSON.parse(result.stdout).ok, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
