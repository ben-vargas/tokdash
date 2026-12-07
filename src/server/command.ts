/**
 * Safe ccusage command construction (PROMPT.md §3.1).
 *
 * `ccusageCmd` from config is a TRUSTED shell prefix. Dates, timezone, and
 * extra-source config appended to it are validated and/or shell-quoted here.
 */

import { DATE_RE, DEFAULT_ANTIGRAVITY_ROOTS, TZ_RE } from "../shared/constants";
import type { HostConfig } from "../shared/types";

/** One unified report now replaces every former per-section invocation. */
export const UNIFIED_TIMEOUT_MS = 180_000;

const DEFAULT_ANTIGRAVITY_CONVERSATION_DIRS = DEFAULT_ANTIGRAVITY_ROOTS.map(
  (root) => `$HOME/${root}/conversations`,
).join(",");

/**
 * Detect `ccusageCmd` prefixes/statements that override, unset, or switch `HOME`
 * (e.g. `HOME=/isolated ...`, `env "HOME=/isolated" ...`, `env -u "HOME" ...`,
 * `env -i ...`, `unset HOME`, `setenv HOME ...`, `sudo ...`). When a host
 * command may select its own home, login-home Antigravity discovery is skipped
 * so we never point `ccusage` back at the login profile's sessions.
 */
const HOME_ASSIGNMENT_RE = /(?:^|[\s;&|()'"])HOME=/;
const HOME_UNSET_OR_SETENV_RE =
  /(?:^|[\s;&|()])(?:(?:unset|unsetenv|setenv)\s+(?:[^;&|()]*[\s'"])?HOME(?=$|[\s;&|()'"])|set\s+(?:[^;&|()]*\s)?home(?=$|[\s;&|()=]))/;
const ENV_HOME_MUTATION_RE =
  /(?:^|[\s;&|()])(?:[^\s;&|()]*\/)?env\s+(?:[^;&|()]*\s)?(?:-(?:[a-zA-Z]*i|-ignore-environment)(?=$|[\s;&|()])|-(?=$|\s)|-[a-zA-Z]*u(?:\s+)?['"]?HOME(?=$|[\s;&|()'"])|--unset(?:=|\s+)['"]?HOME(?=$|[\s;&|()'"]))/;
const USER_SWITCH_RE =
  /(?:^|[\s;&|()])(?:[^\s;&|()]*\/)?(?:sudo|su|doas)(?=$|[\s;&|()])/;

function mayOverrideHome(ccusageCmd: string): boolean {
  return (
    HOME_ASSIGNMENT_RE.test(ccusageCmd) ||
    HOME_UNSET_OR_SETENV_RE.test(ccusageCmd) ||
    ENV_HOME_MUTATION_RE.test(ccusageCmd) ||
    USER_SWITCH_RE.test(ccusageCmd)
  );
}

/**
 * POSIX shell prelude (run inside `sh -c`) that discovers T3 Code's Antigravity
 * ACP conversation directories
 * (`$HOME/.t3/userdata/providers/antigravity/<id>/antigravity-acp/conversations`)
 * on the target host and exports `ANTIGRAVITY_DATA_DIR` before re-invoking the
 * host's login shell (`$0`) to run `host.ccusageCmd`.
 *
 * - Runs inside `sh -c`, so remote `zsh` (no `nomatch` abort) and non-POSIX
 *   login shells (`tcsh`, `csh`) never parse the POSIX syntax, while `exec "$S" -c "$2"`
 *   preserves the host shell's interpretation of `host.ccusageCmd`.
 * - Exports `ANTIGRAVITY_DATA_DIR` only when `$HOME` is set and at least one T3
 *   conversation directory exists (hosts without T3 leave ccusage's built-in
 *   discovery untouched).
 * - Preserves a non-blank pre-existing `ANTIGRAVITY_DATA_DIR`; treats unset or
 *   whitespace/comma-only values (matching ccusage's `roots.rs`) as unset and
 *   seeds ccusage's 6 default `/conversations` roots so setting
 *   `ANTIGRAVITY_DATA_DIR` neither drops standard roots nor walks sibling `.db`
 *   files when a root lacks `conversations/`.
 * - Uses `if …; then …; fi` and `${VAR:-}` so it exits 0 even under `set -eu`.
 * - Runs before `host.ccusageCmd`, so an inline `ANTIGRAVITY_DATA_DIR=…`
 *   override in `ccusageCmd` still wins.
 */
export const ANTIGRAVITY_DISCOVERY_PRELUDE =
  `TOKDASH_AG=""; ` +
  `if [ -n "\${HOME:-}" ]; then ` +
  `for d in "$HOME"/.t3/userdata/providers/antigravity/*/antigravity-acp/conversations; do ` +
  `case "$d" in *,*) continue;; esac; ` +
  `if [ -d "$d" ]; then TOKDASH_AG="\${TOKDASH_AG}\${d},"; fi; ` +
  `done; ` +
  `fi; ` +
  `if [ -n "$TOKDASH_AG" ]; then ` +
  `if [ -n "\${ANTIGRAVITY_DATA_DIR:-}" ] && [ -n "$(printf "%s" "$ANTIGRAVITY_DATA_DIR" | tr -d "[:space:],")" ]; then ` +
  `export ANTIGRAVITY_DATA_DIR="$ANTIGRAVITY_DATA_DIR,$TOKDASH_AG"; ` +
  `else ` +
  `export ANTIGRAVITY_DATA_DIR="${DEFAULT_ANTIGRAVITY_CONVERSATION_DIRS},$TOKDASH_AG"; ` +
  `fi; ` +
  `fi;`;

/**
 * Resolves the caller's shell from `$1` (`"$0"` passed by the outer shell),
 * stripping any login-shell `-` prefix and falling back to `sh` if unavailable.
 * Avoids `!` so the enclosing single-quoted string is safe under `tcsh`/`csh`.
 */
const RESOLVE_CALLER_SHELL =
  `S="\${1#-}"; if [ -z "$S" ]; then S=sh; elif command -v "$S" >/dev/null 2>&1; then :; else S=sh; fi;`;

/** Thrown whenever an input fails command-construction validation. */
export class CommandValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandValidationError";
  }
}

/** Optional windowing flags appended to a report invocation. */
export interface CcusageArgOptions {
  /** Inclusive start date, YYYY-MM-DD. */
  since?: string;
  /** Inclusive end date, YYYY-MM-DD. */
  until?: string;
  /** IANA timezone passed as -z so day boundaries agree across hosts. */
  timezone?: string;
}

/** A fully built invocation: shell string + logical argv (for CommandRecord). */
export interface BuiltCommand {
  command: string;
  argv: string[];
}

function assertDate(value: string, label: string): string {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw new CommandValidationError(
      `${label} must be YYYY-MM-DD, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function assertTimezone(tz: string): string {
  if (typeof tz !== "string" || !TZ_RE.test(tz)) {
    throw new CommandValidationError(
      `timezone contains disallowed characters: ${JSON.stringify(tz)}`,
    );
  }
  return tz;
}

/** Validated flag tail shared by report invocations: --json -s -u -z. */
function argTail(opts: CcusageArgOptions): string[] {
  const tail: string[] = ["--json"];
  if (opts.since !== undefined) tail.push("-s", assertDate(opts.since, "since"));
  if (opts.until !== undefined) tail.push("-u", assertDate(opts.until, "until"));
  if (opts.timezone !== undefined) tail.push("-z", assertTimezone(opts.timezone));
  return tail;
}

function assertShellArg(value: string): string {
  if (typeof value !== "string" || value.length === 0 || /[\x00-\x1F\x7F]/u.test(value)) {
    throw new CommandValidationError(
      `shell argument is empty or contains control characters: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Single-quote an argument for the outer shell (`sh`, `bash`, `zsh`, `tcsh`,
 * `csh`). Escaping `!` as `'\!'` prevents `tcsh`/`csh` history expansion inside
 * single quotes while remaining literal in POSIX shells.
 */
function quoteOuterSingle(value: string): string {
  if (value.includes("\0")) {
    throw new CommandValidationError("shell argument must not contain NUL bytes");
  }
  return `'${value.replaceAll("'", "'\\''").replaceAll("!", "'\\!'")}'`;
}

/**
 * Build the one ccusage invocation used for a complete host refresh.
 * Discovery and optional `--config` tempfile setup run inside `sh -c` so any
 * login shell (`sh`, `bash`, `zsh`, `tcsh`, `csh`) executes them cleanly, and
 * `host.ccusageCmd` is then dispatched back through the caller's shell (`$0`)
 * so shell-native prefixes behave identically to `buildVersionCommand`.
 */
export function buildUnifiedFetchCommand(
  host: HostConfig,
  opts: CcusageArgOptions,
): BuiltCommand {
  const tail = argTail(opts);
  // Keep the verified command ordering: sections/by-agent before the window.
  const ordered = [
    "daily",
    "--json",
    "--sections",
    "daily,monthly,session",
    "--by-agent",
    ...tail.slice(1),
  ];
  const base = `${host.ccusageCmd} ${ordered.join(" ")}`;
  const argv = ["ccusage", ...ordered];
  const skipDiscovery = mayOverrideHome(host.ccusageCmd);
  const prelude = skipDiscovery ? "" : `${ANTIGRAVITY_DISCOVERY_PRELUDE} `;
  const stores = (host.extraSources ?? []).map(({ agent, path }) => ({
    name: agent,
    path,
  }));

  if (stores.length === 0) {
    if (skipDiscovery) return { command: base, argv };
    const inner = `${prelude}${RESOLVE_CALLER_SHELL} unset SHLVL; exec "$S" -c "$2"`;
    return {
      command: `sh -c ${quoteOuterSingle(inner)} -- "$0" ${quoteOuterSingle(base)}`,
      argv,
    };
  }

  const config = assertShellArg(JSON.stringify({ pi: { stores } }));
  const inner =
    `${prelude}${RESOLVE_CALLER_SHELL} ` +
    `CFG=$(mktemp); export CFG; trap "rm -f \\"\\$CFG\\"" EXIT; ` +
    `printf "%s" "$3" > "$CFG"; unset SHLVL; "$S" -c "$2 --config \\"\\$CFG\\""`;
  return {
    command: `sh -c ${quoteOuterSingle(inner)} -- "$0" ${quoteOuterSingle(base)} ${quoteOuterSingle(config)}`,
    argv: [...argv, "--config", "<tempfile>"],
  };
}

/** `<prefix> --version` — the cheap test-connection probe. */
export function buildVersionCommand(ccusageCmd: string): BuiltCommand {
  return { command: `${ccusageCmd} --version`, argv: ["ccusage", "--version"] };
}

/**
 * Best-effort extraction of a JSON payload, tolerating bunx/npm chatter that
 * leaks onto stdout on some hosts.
 */
export function extractJsonPayload(text: string): string {
  const trimmed = text.trim();
  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  let start = -1;
  if (firstObj === -1) start = firstArr;
  else if (firstArr === -1) start = firstObj;
  else start = Math.min(firstObj, firstArr);
  if (start === -1) return trimmed;
  const lastObj = trimmed.lastIndexOf("}");
  const lastArr = trimmed.lastIndexOf("]");
  const end = Math.max(lastObj, lastArr);
  if (end < start) return trimmed;
  return trimmed.slice(start, end + 1);
}
