/**
 * Reading GitHub with gh: REST GETs (`gh api PATH`, paging in the URL) and
 * GraphQL queries, never a mutation.
 *
 * @module
 */
import { type Cli, notInTime } from "./cli.ts";

/** A gh call that failed, with the HTTP status when gh said one. */
export class GhError extends Error {
  /** GitHub's HTTP status, or null when there was none. */
  readonly status: number | null;
  /** `message` is what the answer may show; `status` is GitHub's, if any. */
  constructor(message: string, status: number | null) {
    super(message);
    this.name = "GhError";
    this.status = status;
  }
}

/** What gh said when a call failed, on one line, as an error. */
function failure(
  args: string[],
  r: { stdout: string; stderr: string; timedOut: boolean },
  said: string,
): GhError {
  const what = `gh ${args[0]} ${args[1] === "-i" ? args[2] : args[1]}`;
  if (r.timedOut) return new GhError(notInTime(what), null);
  const status = r.stderr.match(/\(HTTP (\d{3})\)/)?.[1];
  return new GhError(
    `${what} failed: ${
      (said || (r.stderr || r.stdout).trim()).replace(/\s+/g, " ")
    }`,
    status ? Number(status) : null,
  );
}

/**
 * Run gh and parse its JSON output; a failure throws with what gh said. With
 * `allowNotFound`, a GraphQL answer whose only errors are NOT_FOUND is
 * returned as it is (gh exits 1 for an unknown repository).
 */
export async function ghJson(
  cli: Cli,
  args: string[],
  allowNotFound = false,
): Promise<unknown> {
  const r = await cli("gh", args);
  if (r.code === 0) return JSON.parse(r.stdout);
  let body: { errors?: Array<{ type?: string; message?: string }> } = {};
  try {
    body = JSON.parse(r.stdout);
  } catch {
    // Not JSON: say what gh said.
  }
  const errors = Array.isArray(body.errors) ? body.errors : [];
  if (
    allowNotFound && !r.timedOut && errors.length > 0 &&
    errors.every((e) => e?.type === "NOT_FOUND")
  ) return body;
  throw failure(
    args,
    r,
    errors.map((e) => e?.message ?? e?.type).filter(Boolean).join("; "),
  );
}

/**
 * One page of a REST list whose pages are led on by a cursor: its items, and
 * the `after` cursor of the next page, which GitHub gives only in the answer's
 * Link header. `-i` prints the headers before the body; it is still a GET.
 */
export async function ghCursorPage(
  cli: Cli,
  path: string,
): Promise<{ items: unknown[]; after: string | null }> {
  const args = ["api", "-i", path];
  const r = await cli("gh", args);
  if (r.code !== 0) throw failure(args, r, r.stderr.trim());
  const split = r.stdout.search(/\r?\n\r?\n/);
  const headers = split < 0 ? "" : r.stdout.slice(0, split);
  const items = JSON.parse(r.stdout.slice(Math.max(split, 0)));
  const next = headers.match(/^link:.*<([^>]+)>;\s*rel="next"/im)?.[1];
  return {
    items: Array.isArray(items) ? items : [],
    after: next ? new URL(next).searchParams.get("after") : null,
  };
}

/** Run a GraphQL query (never a mutation) with owner and name as its variables. */
export function graphql(
  cli: Cli,
  query: string,
  owner: string,
  name: string,
  allowNotFound = false,
): Promise<{ data?: { repository?: Record<string, unknown> | null } }> {
  // -f, not -F: owner and name stay strings whatever they look like.
  return ghJson(cli, [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
  ], allowNotFound) as Promise<
    { data?: { repository?: Record<string, unknown> | null } }
  >;
}

/** A query over one repository whose body is `fields`. */
export const repoQuery = (fields: string[]) =>
  `query($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n${
    fields.map((f) => `    ${f}`).join("\n")
  }\n  }\n}`;
