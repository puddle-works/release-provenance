/**
 * The one way release-provenance runs a program: gh for GitHub and swamp for
 * the registry, each signed in by the person running it. Tests pass a fake
 * {@link Cli} instead of {@link makeRealCli}.
 *
 * @module
 */

/** What one call gave back. `code` is null when it never ran or was killed. */
export interface CliResult {
  /** The exit code, or null if the program could not start or hit its time limit. */
  code: number | null;
  /** Standard output. */
  stdout: string;
  /** Standard error. */
  stderr: string;
  /** True when the call was killed at its time limit. */
  timedOut: boolean;
}

/** Runs `program` (`gh` or `swamp`) with these arguments, for `limitMs` at most if given. */
export type Cli = (
  program: string,
  args: string[],
  limitMs?: number,
) => Promise<CliResult>;

/** What is said of a read that hit its time limit. */
export const notInTime = (what: string): string =>
  `${what} was not read in time`;

/** `promise`, or `late()` if it takes longer than `ms`. */
export async function within<T>(
  promise: Promise<T>,
  ms: number,
  late: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late()), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** `cli`, but with every call ending at `deadline` (a time in ms) as timed out. */
export function until(cli: Cli, deadline: number): Cli {
  return (program, args) => {
    const left = Math.max(0, deadline - Date.now());
    return within(
      cli(program, args, left),
      left,
      () => ({ code: null, stdout: "", stderr: "", timedOut: true }),
    );
  };
}

/** The time limit of one call. */
export const TIMEOUT_MS = 20_000;

/**
 * A {@link Cli} that runs the real programs from the PATH, with an argument
 * array and never a shell. No token is read or passed here: gh and swamp use
 * their own sign-in. At the time limit the program is killed.
 */
export function makeRealCli(timeoutMs = TIMEOUT_MS): Cli {
  return async (program, args, limitMs = timeoutMs) => {
    let child: Deno.ChildProcess;
    try {
      // swamp-quality-ignore deno-command: reading GitHub with gh and the registry with swamp is this extension's purpose; arguments are an array, never a shell
      child = new Deno.Command(program, {
        args,
        env: {
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    } catch (error) {
      return {
        code: null,
        stdout: "",
        stderr: `${program} could not start: ${
          error instanceof Error ? error.message : String(error)
        }`,
        timedOut: false,
      };
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, Math.min(limitMs, timeoutMs));
    try {
      const out = await child.output();
      const decode = (b: Uint8Array) => new TextDecoder().decode(b);
      return {
        code: timedOut ? null : out.code,
        stdout: decode(out.stdout),
        stderr: decode(out.stderr),
        timedOut,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
