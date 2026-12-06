#!/usr/bin/env node
// `cac passwd`: set the dashboard password the way it should be set —
// the owner types a password on their own machine, this prints a scrypt
// HASH plus the exact fly commands to deploy it. The plaintext never
// leaves the terminal, is never written to a file, and the daemon only
// ever stores/verifies the hash (CAC_DASHBOARD_PASSWORD_HASH).
//
// Password source: CAC_DASHBOARD_PASSWORD env var if set, otherwise an
// interactive prompt with echo disabled (entered twice to confirm).

import { createInterface } from "node:readline";
import { hashPassword } from "./password.js";

function usage(): string {
  return (
    "usage: cac-passwd [--app <fly-app>]\\n" +
    "env: CAC_DASHBOARD_PASSWORD (optional; skips the prompt)\\n"
  );
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
    process.stderr.write(question);
    stdin.setRawMode?.(true);
    let value = "";
    const onData = (buf: Buffer) => {
      const s = buf.toString("utf8");
      for (const ch of s) {
        if (ch === "\n" || ch === "\r" || ch === "\u0004") {
          stdin.setRawMode?.(false);
          stdin.off("data", onData);
          process.stderr.write("\n");
          rl.close();
          resolve(value);
          return;
        }
        if (ch === "\u0003") process.exit(130); // Ctrl-C
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function readPassword(): Promise<string> {
  const fromEnv = process.env.CAC_DASHBOARD_PASSWORD;
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) {
    throw new Error("no TTY for the password prompt; set CAC_DASHBOARD_PASSWORD instead");
  }
  const first = await promptHidden("New dashboard password: ");
  const second = await promptHidden("Confirm dashboard password: ");
  if (first !== second) throw new Error("passwords do not match");
  return first;
}

async function main(): Promise<void> {
  let app = "<your-fly-app>";
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--app") app = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      process.stdout.write(usage());
      return;
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }

  const password = await readPassword();
  if (password.length < 8) throw new Error("password must be at least 8 characters");
  const hash = await hashPassword(password);

  process.stdout.write(
    [
      "",
      "Dashboard password hash (scrypt) — this is safe to deploy as-is:",
      "",
      hash,
      "",
      "Deploy it (the daemon restarts on each secrets change):",
      "",
      `  fly secrets set CAC_DASHBOARD_PASSWORD_HASH='${hash}' -a ${app}`,
      "",
      "Then log in at the dashboard with the password you just typed,",
      "confirm it works, and only then remove the old plaintext secret:",
      "",
      `  fly secrets unset CAC_DASHBOARD_PASSWORD CAC_DASHBOARD_TOKEN -a ${app}`,
      "",
    ].join("\n"),
  );
}

try {
  await main();
} catch (err) {
  process.stderr.write(`[cac-passwd] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
