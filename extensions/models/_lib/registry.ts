/**
 * What the registry says of one extension: its latest version, who can see
 * it, and when that version was published. The registry's public pages are
 * read without a sign-in; they show nothing of a private extension, so the
 * signed-in `swamp extension info` is asked about any they don't have.
 *
 * @module
 */
import { type Cli, notInTime } from "./cli.ts";

/** One GET of a public page. `status` is 0 when it could not be read. */
export type Web = (url: string) => Promise<{ status: number; body: string }>;

/** Where the registry's public pages are. */
export const REGISTRY = "https://swamp-club.com/api/v1/extensions";

/** The time limit of one public page. */
export const WEB_TIMEOUT_MS = 4_000;

/** The most pages of versions read, 20 to a page. */
const VERSION_PAGES = 10;

/** A {@link Web} that reads the real pages: GETs, with no sign-in sent. */
export function makeRealWeb(timeoutMs = WEB_TIMEOUT_MS): Web {
  return async (url) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return { status: res.status, body: await res.text() };
    } catch {
      return { status: 0, body: "" };
    }
  };
}

/** What the registry has of an extension. */
export interface Published {
  /** The latest version, or null when the registry has none. */
  version: string | null;
  /** `unknown` when the public page could not be read. */
  visibility: "public" | "private" | "unknown";
  /** When that version was published, or null when the registry didn't say. */
  publishedAt: string | null;
  /** True when the versions page failed, rather than having no time to give. */
  publishTimeUnread: boolean;
}

const json = (text: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

/** The latest version by the signed-in swamp, or null when the registry has none. */
async function versionBySwamp(cli: Cli, name: string): Promise<string | null> {
  const r = await cli("swamp", ["extension", "info", name, "--json"]);
  // swamp prints the answer on stdout, and an error as JSON on stderr.
  const body = r.code === 0
    ? json(r.stdout)
    : { ...json(r.stdout), ...json(r.stderr) };
  if (r.code === 0 && body.latestVersion !== undefined) {
    return typeof body.latestVersion === "string" && body.latestVersion !== ""
      ? body.latestVersion
      : null;
  }
  const error = typeof body.error === "string" ? body.error : null;
  if (error && /not found in the registry/i.test(error)) return null;
  throw new Error(
    r.timedOut
      ? notInTime(`swamp extension info ${name}`)
      : `swamp extension info ${name} failed: ${
        (error ?? (r.stderr || r.stdout)).trim()
      }`,
  );
}

/** One page of the extension's versions, or why there is none. */
async function versionsPage(
  web: Web,
  name: string,
  page: number,
): Promise<
  | { list: Array<{ version?: unknown; publishedAt?: unknown }>; more: boolean }
  | "absent"
  | "unread"
> {
  const r = await web(`${REGISTRY}/${name}/versions?page=${page}`);
  if (r.status === 404) return "absent";
  const body = json(r.body) as {
    versions?: unknown;
    meta?: { total?: number; perPage?: number };
  };
  if (r.status !== 200 || !Array.isArray(body.versions)) return "unread";
  const perPage = body.meta?.perPage ?? body.versions.length;
  return {
    list: body.versions,
    more: body.versions.length > 0 && page * perPage < (body.meta?.total ?? 0),
  };
}

/**
 * What the registry has of `name`, an extension's name already checked to be
 * one. The version is the one the registry calls latest; the versions page is
 * only asked when that one was published, as it lists betas too.
 */
export async function lookUp(
  cli: Cli,
  web: Web,
  name: string,
): Promise<Published> {
  const [page, first] = await Promise.all([
    web(`${REGISTRY}/${name}`),
    versionsPage(web, name, 1),
  ]);
  const body = page.status === 200 ? json(page.body) : {};
  let version: string | null;
  let visibility: Published["visibility"];
  if (typeof body.latestVersion === "string" && body.latestVersion !== "") {
    version = body.latestVersion;
    visibility = body.isPrivate === true ? "private" : "public";
  } else {
    version = await versionBySwamp(cli, name);
    visibility = page.status === 404
      ? "private"
      : page.status === 200
      ? "public"
      : "unknown";
  }
  const none = { version, visibility, publishedAt: null };
  if (version === null) return { ...none, publishTimeUnread: false };
  let got = first;
  for (let n = 1; typeof got === "object"; n++) {
    const at = got.list.find((v) => v.version === version)?.publishedAt;
    if (typeof at === "string" && !Number.isNaN(Date.parse(at))) {
      return { version, visibility, publishedAt: at, publishTimeUnread: false };
    }
    if (!got.more || n >= VERSION_PAGES) break;
    got = await versionsPage(web, name, n + 1);
  }
  return { ...none, publishTimeUnread: got === "unread" };
}
