/** Unified command construction, Antigravity T3 discovery, and shell-escaping safety. */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_DISCOVERY_PRELUDE,
  buildUnifiedFetchCommand,
  buildVersionCommand,
  CommandValidationError,
  extractJsonPayload,
  UNIFIED_TIMEOUT_MS,
} from "../src/server/command";
import { DEFAULT_ANTIGRAVITY_ROOTS } from "../src/shared/constants";
import type { HostConfig } from "../src/shared/types";

const HOST: HostConfig = {
  id: "local",
  label: "Local",
  color: "#7c8cf8",
  enabled: true,
  ssh: null,
  ccusageCmd: "bunx ccusage@latest",
};
const OPTS = {
  since: "2026-04-11",
  until: "2026-07-10",
  timezone: "America/Boise",
};

function quoteOuter(value: string): string {
  return `'${value.replaceAll("'", "'\\''").replaceAll("!", "'\\!'")}'`;
}

const RESOLVE_CALLER_SHELL =
  `S="\${1#-}"; if [ -z "$S" ]; then S=sh; elif command -v "$S" >/dev/null 2>&1; then :; else S=sh; fi;`;

describe("buildUnifiedFetchCommand", () => {
  test("builds the exact one-invocation command without extra sources", () => {
    const built = buildUnifiedFetchCommand(HOST, OPTS);
    const base =
      "bunx ccusage@latest daily --json --sections daily,monthly,session --by-agent -s 2026-04-11 -u 2026-07-10 -z America/Boise";
    const inner = `${ANTIGRAVITY_DISCOVERY_PRELUDE} ${RESOLVE_CALLER_SHELL} unset SHLVL; exec "$S" -c "$2"`;
    expect(built.command).toBe(
      `sh -c ${quoteOuter(inner)} -- "$0" ${quoteOuter(base)}`,
    );
    expect(built.argv).toEqual([
      "ccusage",
      "daily",
      "--json",
      "--sections",
      "daily,monthly,session",
      "--by-agent",
      "-s",
      "2026-04-11",
      "-u",
      "2026-07-10",
      "-z",
      "America/Boise",
    ]);
  });

  test("writes named stores to one quoted temporary config", () => {
    const path = "/tmp/O'Malley omp sessions";
    const built = buildUnifiedFetchCommand(
      {
        ...HOST,
        extraSources: [
          { type: "pi-jsonl", agent: "omp", path },
          { type: "pi-jsonl", agent: "lab", path: "/tmp/lab sessions" },
        ],
      },
      OPTS,
    );
    const base =
      "bunx ccusage@latest daily --json --sections daily,monthly,session --by-agent -s 2026-04-11 -u 2026-07-10 -z America/Boise";
    const json = JSON.stringify({
      pi: {
        stores: [
          { name: "omp", path },
          { name: "lab", path: "/tmp/lab sessions" },
        ],
      },
    });
    const inner =
      `${ANTIGRAVITY_DISCOVERY_PRELUDE} ${RESOLVE_CALLER_SHELL} ` +
      `CFG=$(mktemp); export CFG; trap "rm -f \\"\\$CFG\\"" EXIT; ` +
      `printf "%s" "$3" > "$CFG"; unset SHLVL; "$S" -c "$2 --config \\"\\$CFG\\""`;
    expect(built.command).toBe(
      `sh -c ${quoteOuter(inner)} -- "$0" ${quoteOuter(base)} ${quoteOuter(json)}`,
    );
    expect(built.argv.at(-2)).toBe("--config");
    expect(built.argv.at(-1)).toBe("<tempfile>");
  });

  test.each([
    "HOME=/isolated/profile bunx ccusage@latest",
    'env "HOME=/isolated/profile" bunx ccusage@latest',
    "env 'HOME=/isolated/profile' bunx ccusage@latest",
    'env -u "HOME" bunx ccusage@latest',
    "env -uHOME bunx ccusage@latest",
    "env --unset=HOME bunx ccusage@latest",
    "env -i bunx ccusage@latest",
    "/usr/bin/env -u HOME bunx ccusage@latest",
    "/usr/bin/sudo -E bunx ccusage@latest",
    "sudo -H bunx ccusage@latest",
    "setenv HOME /isolated/profile && bunx ccusage@latest",
    "set home = /var/empty && bunx ccusage@latest",
  ])("skips login-home Antigravity discovery when ccusageCmd may override HOME: %s", (ccusageCmd) => {
    const built = buildUnifiedFetchCommand({ ...HOST, ccusageCmd }, OPTS);
    expect(built.command).toBe(
      `${ccusageCmd} daily --json --sections daily,monthly,session --by-agent -s 2026-04-11 -u 2026-07-10 -z America/Boise`,
    );
    expect(built.command).not.toContain("TOKDASH_AG");
  });

  test.each([
    { since: "2026-01-01; id" },
    { until: "$(id)" },
    { timezone: "America/Boise; id" },
  ])("rejects unsafe window input %#", (bad) => {
    expect(() => buildUnifiedFetchCommand(HOST, bad)).toThrow(
      CommandValidationError,
    );
  });

  test("uses the fixed three-minute timeout", () => {
    expect(UNIFIED_TIMEOUT_MS).toBe(180_000);
  });
});

describe("Antigravity T3 discovery shell execution", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempHome(prefix = "tokdash-ag-home-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function runInShell(
    shell: "sh" | "zsh" | "tcsh",
    command: string,
    home: string | undefined,
    extraEnv: Record<string, string | undefined> = {},
  ): { exitCode: number; stdout: string; stderr: string } {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };
    if (home !== undefined) env.HOME = home;
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value !== undefined) env[key] = value;
    }
    const res = Bun.spawnSync([shell, "-c", command], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout.toString().trimEnd(),
      stderr: res.stderr.toString(),
    };
  }

  const ENV_PROBE_CMD =
    `sh -c 'printf "%s" "\${ANTIGRAVITY_DATA_DIR-<UNSET>}"' --`;

  const posixShells: Array<"sh" | "zsh"> =
    Bun.which("zsh") !== null ? ["sh", "zsh"] : ["sh"];
  const allShells: Array<"sh" | "zsh" | "tcsh"> = [
    ...posixShells,
    ...(Bun.which("tcsh") !== null ? (["tcsh"] as const) : []),
  ];

  test.each(allShells)(
    "%s: leaves ANTIGRAVITY_DATA_DIR unset when no T3 dir exists",
    (shell) => {
      const home = makeTempHome();
      const built = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: ENV_PROBE_CMD },
        OPTS,
      );
      const plain = runInShell(shell, built.command, home);
      expect(plain.exitCode).toBe(0);
      expect(plain.stdout).toBe("<UNSET>");
      expect(plain.stderr).toBe("");
    },
  );

  test("sh: prelude itself survives set -eu with no T3 dir, with T3 dir, and with HOME unset", () => {
    const home = makeTempHome();
    const directCmd = `set -eu; ${ANTIGRAVITY_DISCOVERY_PRELUDE} printf "%s" "\${ANTIGRAVITY_DATA_DIR-<UNSET>}"`;

    const noT3 = runInShell("sh", directCmd, home);
    expect(noT3.exitCode).toBe(0);
    expect(noT3.stdout).toBe("<UNSET>");
    expect(noT3.stderr).toBe("");

    const noHome = runInShell("sh", directCmd, undefined);
    expect(noHome.exitCode).toBe(0);
    expect(noHome.stdout).toBe("<UNSET>");
    expect(noHome.stderr).toBe("");

    const t3Dir = join(
      home,
      ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
    );
    mkdirSync(t3Dir, { recursive: true });
    const withT3 = runInShell("sh", directCmd, home);
    expect(withT3.exitCode).toBe(0);
    expect(withT3.stdout.split(",").filter(Boolean)).toContain(t3Dir);
    expect(withT3.stderr).toBe("");
  });

  test.each(allShells)(
    "%s: appends discovered T3 conversation dirs (incl. spaces & multiple ids) after all 6 default /conversations roots",
    (shell) => {
      const home = makeTempHome();
      const dirA = join(
        home,
        ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
      );
      const dirB = join(
        home,
        ".t3/userdata/providers/antigravity/acct b/antigravity-acp/conversations",
      );
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });

      const built = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: ENV_PROBE_CMD },
        OPTS,
      );
      const res = runInShell(shell, built.command, home);
      expect(res.exitCode).toBe(0);
      const parts = res.stdout.split(",").filter((p) => p.length > 0);
      const expectedDefaults = DEFAULT_ANTIGRAVITY_ROOTS.map((root) =>
        join(home, root, "conversations"),
      );
      expect(parts.slice(0, expectedDefaults.length)).toEqual(expectedDefaults);
      expect(parts.slice(expectedDefaults.length).sort()).toEqual(
        [dirA, dirB].sort(),
      );
    },
  );

  test.each(allShells)(
    "%s: ignores a T3 antigravity-acp directory that has no conversations/ subdirectory",
    (shell) => {
      const home = makeTempHome();
      const acpDir = join(
        home,
        ".t3/userdata/providers/antigravity/acct-empty/antigravity-acp",
      );
      mkdirSync(acpDir, { recursive: true });
      writeFileSync(join(acpDir, "conversation_summaries.db"), "");

      const built = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: ENV_PROBE_CMD },
        OPTS,
      );
      const res = runInShell(shell, built.command, home);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("<UNSET>");
    },
  );

  test.each(allShells)(
    "%s: skips paths containing commas so the comma-separated list is not corrupted",
    (shell) => {
      const home = makeTempHome("tokdash-ag,comma-");
      mkdirSync(
        join(
          home,
          ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
        ),
        { recursive: true },
      );

      const built = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: ENV_PROBE_CMD },
        OPTS,
      );
      const res = runInShell(shell, built.command, home);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("<UNSET>");
    },
  );

  test.each(allShells)(
    "%s: preserves pre-existing ANTIGRAVITY_DATA_DIR and treats blank/comma-only presets as unset",
    (shell) => {
      const home = makeTempHome();
      const t3Dir = join(
        home,
        ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
      );
      mkdirSync(t3Dir, { recursive: true });

      const built = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: ENV_PROBE_CMD },
        OPTS,
      );
      const preset = runInShell(shell, built.command, home, {
        ANTIGRAVITY_DATA_DIR: "/preset/antigravity",
      });
      expect(preset.exitCode).toBe(0);
      expect(preset.stdout.split(",").filter(Boolean)).toEqual([
        "/preset/antigravity",
        t3Dir,
      ]);

      for (const blank of ["", " ", " , , ", "\t, \n"]) {
        const res = runInShell(shell, built.command, home, {
          ANTIGRAVITY_DATA_DIR: blank,
        });
        expect(res.exitCode).toBe(0);
        const expectedDefaults = DEFAULT_ANTIGRAVITY_ROOTS.map((root) =>
          join(home, root, "conversations"),
        );
        expect(res.stdout.split(",").filter(Boolean)).toEqual([
          ...expectedDefaults,
          t3Dir,
        ]);
      }
    },
  );

  test.each(posixShells)(
    "%s: inline ANTIGRAVITY_DATA_DIR in ccusageCmd overrides the exported value",
    (shell) => {
      const home = makeTempHome();
      mkdirSync(
        join(
          home,
          ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
        ),
        { recursive: true },
      );

      const built = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: `ANTIGRAVITY_DATA_DIR=/custom/only ${ENV_PROBE_CMD}` },
        OPTS,
      );
      const res = runInShell(shell, built.command, home);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("/custom/only");
    },
  );

  test.each(allShells)(
    "%s: two-home isolation: unquoted and quoted HOME overrides/unsets do not inherit login-home ANTIGRAVITY_DATA_DIR",
    (shell) => {
      const loginHome = makeTempHome("tokdash-login-home-");
      const isolatedHome = makeTempHome("tokdash-iso-home-");
      mkdirSync(
        join(
          loginHome,
          ".t3/userdata/providers/antigravity/login-acct/antigravity-acp/conversations",
        ),
        { recursive: true },
      );

      const probeScript = `sh -c 'printf "%s\\n%s" "\${HOME-<UNSET>}" "\${ANTIGRAVITY_DATA_DIR-<UNSET>}"' --`;
      const cases = [
        {
          cmd: `env "HOME=${isolatedHome}" ${probeScript}`,
          expectedHome: isolatedHome,
        },
        {
          cmd: `env 'HOME=${isolatedHome}' ${probeScript}`,
          expectedHome: isolatedHome,
        },
        {
          cmd: `env -u "HOME" ${probeScript}`,
          expectedHome: "<UNSET>",
        },
        {
          cmd: `/usr/bin/env -u HOME ${probeScript}`,
          expectedHome: "<UNSET>",
        },
        ...(shell === "tcsh"
          ? [
              {
                cmd: `set home = ${isolatedHome} && ${probeScript}`,
                expectedHome: isolatedHome,
              },
            ]
          : [
              {
                cmd: `HOME="${isolatedHome}" ${probeScript}`,
                expectedHome: isolatedHome,
              },
            ]),
      ];

      for (const { cmd, expectedHome } of cases) {
        const built = buildUnifiedFetchCommand({ ...HOST, ccusageCmd: cmd }, OPTS);
        const res = runInShell(shell, built.command, loginHome);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe(`${expectedHome}\n<UNSET>`);
      }
    },
  );

  if (Bun.which("tcsh") !== null) {
    test("tcsh: preserves tcsh-native prefix across both version probe and unified refresh", () => {
      const home = makeTempHome();
      const t3Dir = join(
        home,
        ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
      );
      mkdirSync(t3Dir, { recursive: true });

      const tcshPrefix = `setenv TOKDASH_PROBE ok && sh -c 'printf "%s|%s|%s" "$TOKDASH_PROBE" "\${ANTIGRAVITY_DATA_DIR-<UNSET>}" "$1"' --`;
      const version = buildVersionCommand(tcshPrefix);
      const verRes = runInShell("tcsh", version.command, home);
      expect(verRes.exitCode).toBe(0);
      expect(verRes.stdout).toBe("ok|<UNSET>|--version");

      const refresh = buildUnifiedFetchCommand(
        { ...HOST, ccusageCmd: tcshPrefix },
        OPTS,
      );
      const refRes = runInShell("tcsh", refresh.command, home);
      expect(refRes.exitCode).toBe(0);
      const [probeVal, agVal, firstArg] = refRes.stdout.split("|");
      expect(probeVal).toBe("ok");
      expect(firstArg).toBe("daily");
      expect(agVal?.split(",").filter(Boolean)).toContain(t3Dir);
    });
  }

  test.each(allShells)(
    "%s: combines T3 discovery cleanly with pi-jsonl extraSources --config tempfile (incl. single quotes and !)",
    (shell) => {
      const home = makeTempHome();
      const t3Dir = join(
        home,
        ".t3/userdata/providers/antigravity/acct-a/antigravity-acp/conversations",
      );
      mkdirSync(t3Dir, { recursive: true });

      const stubCmd =
        `sh -c 'cfg=""; while [ $# -gt 0 ]; do if [ "$1" = "--config" ]; then cfg="$2"; shift 2; else shift; fi; done; printf "%s\\n%s" "\${ANTIGRAVITY_DATA_DIR-<UNSET>}" "$(cat "$cfg")"' --`;
      const built = buildUnifiedFetchCommand(
        {
          ...HOST,
          ccusageCmd: stubCmd,
          extraSources: [
            { type: "pi-jsonl", agent: "omp", path: "/tmp/O'Malley!omp" },
          ],
        },
        OPTS,
      );
      const res = runInShell(shell, built.command, home);
      expect(res.exitCode).toBe(0);
      const [envLine, cfgLine] = res.stdout.split("\n");
      expect(envLine?.split(",").filter(Boolean)).toContain(t3Dir);
      expect(JSON.parse(cfgLine ?? "")).toEqual({
        pi: { stores: [{ name: "omp", path: "/tmp/O'Malley!omp" }] },
      });
    },
  );

  test.each(allShells)(
    "%s: --config tempfile path with literal $var is not double-expanded during invocation or cleanup",
    (shell) => {
      const home = makeTempHome();
      const dollarTmp = join(home, "dir$FOO");
      const fakeBin = join(home, "bin");
      mkdirSync(dollarTmp, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      const mktempPath = join(fakeBin, "mktemp");
      writeFileSync(
        mktempPath,
        `#!/bin/sh\np="$TMPDIR/cfg.test"\n: > "$p"\nprintf "%s\\n" "$p"\n`,
      );
      chmodSync(mktempPath, 0o755);

      const stubCmd =
        `sh -c 'cfg=""; while [ $# -gt 0 ]; do if [ "$1" = "--config" ]; then cfg="$2"; shift 2; else shift; fi; done; printf "%s\\n%s" "$cfg" "$(cat "$cfg")"' --`;
      const built = buildUnifiedFetchCommand(
        {
          ...HOST,
          ccusageCmd: stubCmd,
          extraSources: [{ type: "pi-jsonl", agent: "omp", path: "/tmp/omp" }],
        },
        OPTS,
      );
      const res = runInShell(shell, built.command, home, {
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        TMPDIR: dollarTmp,
        FOO: "EXPANDED",
      });
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe("");
      const [cfgPath, cfgBody] = res.stdout.split("\n");
      expect(cfgPath).toBe(join(dollarTmp, "cfg.test"));
      expect(JSON.parse(cfgBody ?? "")).toEqual({
        pi: { stores: [{ name: "omp", path: "/tmp/omp" }] },
      });
      expect(readdirSync(dollarTmp)).toEqual([]);
    },
  );
});

test("buildVersionCommand appends only --version", () => {
  expect(buildVersionCommand(HOST.ccusageCmd).command).toBe(
    "bunx ccusage@latest --version",
  );
});

test("extractJsonPayload tolerates surrounding bunx noise", () => {
  expect(extractJsonPayload('noise\n{"daily":[]}\nnotice')).toBe('{"daily":[]}');
  expect(extractJsonPayload("pure noise")).toBe("pure noise");
});
