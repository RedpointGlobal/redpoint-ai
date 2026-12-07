// Shared RPI name→id resolvers. Extracted VERBATIM from
// selection-rules.ts so the audience-authoring tools reuse the exact same
// folder / rule resolution contract — no divergent second copy. Each takes the
// RPIApiClient as its first argument; the bodies are otherwise unchanged from
// the closures they replaced. selection-rules.ts keeps thin wrappers that
// delegate here, so its call-sites and tests are untouched.
import type { RPIApiClient } from "../client/rpi-api.js";
import { searchFileInfos } from "../client/search.js";

// Internal poll/abort budget for the folder tree walk (was WRITE_CALL_TIMEOUT_MS
// in selection-rules.ts — same 120s value, kept local to avoid an import cycle).
const RESOLVE_CALL_TIMEOUT_MS = 120_000;
const SELECTION_RULE_FILE_TYPE = "Selection Rule";
const AUDIENCE_FILE_TYPE = "Audience";

// Resolve a folder by NAME or PATH → its id.
// FAST PATH: exact by-fullpath lookup (a bare name is a valid single-segment
// full path for a root folder; a nested name as a root full-path 404s).
// FALLBACK (on 404/miss): the full tree walk — handles a nested name not
// addressable as a root full-path, and DETECTS duplicate-name ambiguity
// (0 → not-found, >1 → error listing candidate paths). Never a silent pick.
export async function resolveFolderByName(
  rpiClient: RPIApiClient,
  userToken: string | undefined,
  nameOrPath: string,
  clientId: string | undefined,
  baseUrl: string | undefined,
): Promise<{ id: string } | { error: string }> {
  const normalizedPath = nameOrPath
    .trim()
    .replace(/\//g, "\\")
    .replace(/^\\+/, "")
    .replace(/\\+$/, "");

  // Fast path — exact by-fullpath lookup.
  try {
    const f = await rpiClient.get<{ id?: string | null; isDeleted?: boolean | null }>(
      userToken,
      "/client/file-system/folder/by-fullpath",
      { FullPath: normalizedPath },
      { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
    );
    // by-fullpath also returns a soft-deleted folder at the same path (a folder
    // deleted and re-created keeps its old record); RPI refuses it as a parent
    // (409 ParentFolderNotFound), so a deleted hit falls through to the walk.
    if (f && typeof f.id === "string" && f.id && f.isDeleted !== true) return { id: f.id };
  } catch {
    // 404 / not-a-root-path / transient → fall through to the walk fallback.
  }

  // Fallback — walk the tree (root + subfolders) and match on the folder's own
  // id. A bare name matches the folder NAME; a path matches the normalized
  // fullPath. Detects ambiguity a single by-fullpath call can't.
  type F = { id?: string | null; name?: string | null; fullPath?: string | null };
  const all: Array<{ id: string; name: string; fullPath: string }> = [];
  const roots = await rpiClient.get<{ folders?: F[] }>(
    userToken,
    "/client/file-system/folders/root-folders",
    undefined,
    { clientId, verbose: true, baseUrl, signal: AbortSignal.timeout(RESOLVE_CALL_TIMEOUT_MS) },
  );
  const queue: F[] = [...(roots.folders ?? [])];
  while (queue.length) {
    const f = queue.shift()!;
    if (!f?.id) continue;
    all.push({ id: f.id, name: f.name ?? "", fullPath: f.fullPath ?? "" });
    const subs = await rpiClient.get<{ folders?: F[] }>(
      userToken,
      "/client/file-system/folders/subfolders",
      { ID: f.id },
      { clientId, verbose: true, baseUrl, signal: AbortSignal.timeout(RESOLVE_CALL_TIMEOUT_MS) },
    );
    for (const s of subs.folders ?? []) queue.push(s);
  }
  const norm = (s: string) =>
    s.trim().replace(/\//g, "\\").replace(/^\\+/, "").replace(/\\+$/, "").toLowerCase();
  const target = norm(nameOrPath);
  const isPath = target.includes("\\");
  const matches = all.filter((f) =>
    isPath
      ? norm(f.fullPath) === target
      : f.name.trim().toLowerCase() === nameOrPath.trim().toLowerCase(),
  );
  if (matches.length === 0)
    return {
      error: `folder '${nameOrPath}' was not found (searched all folders by ${isPath ? "path" : "name"}) — check the name, or pass parentFolderID`,
    };
  if (matches.length > 1)
    return {
      error: `folder '${nameOrPath}' is ambiguous — ${matches.length} folders match: ${matches
        .map((m) => m.fullPath.replace(/\\+$/, ""))
        .join(" | ")}. Pass the full path (e.g. "Parent\\\\Child") or parentFolderID.`,
    };
  return { id: matches[0].id };
}

// Shared parent-folder resolution for the create tools: exactly one of
// parentFolderID (GUID) / parentFolderName (name or path) is required; a
// name/path resolves to a GUID via resolveFolderByName.
export async function resolveParentFolder(
  rpiClient: RPIApiClient,
  userToken: string | undefined,
  id: string | undefined,
  nameOrPath: string | undefined,
  clientId: string | undefined,
  baseUrl: string | undefined,
): Promise<{ id: string } | { error: string }> {
  if (id && nameOrPath)
    return { error: "set parentFolderID OR parentFolderName, not both" };
  if (id) return { id };
  if (nameOrPath)
    return resolveFolderByName(rpiClient, userToken, nameOrPath, clientId, baseUrl);
  return { error: "parentFolderID or parentFolderName is required" };
}

// Exact-name file search — the ONE name→file matcher behind every by-name
// resolver (rules, audiences, the count-target classifier). search-file-infos is
// a case-insensitive SUBSTRING match sorted type-then-name, so only names that
// equal the target after trimming (case-insensitive) are kept. Never fuzzy, never
// a closest match: the callers apply the 0 / 1 / >1 contract to what this returns.
// pageSize 255 is RPI's max (256 → 400) — one page, because an exact name can sit
// behind longer names that contain it. If that one page is NOT the whole result
// set (more pages, or more files than returned), the exact matches could be
// incomplete — so this returns an error instead, and no caller ever answers
// not-found / unique / ambiguous from a partial set.
const EXACT_SEARCH_PAGE_SIZE = 255;

export type ExactNameMatch = {
  id: string;
  name: string;
  typeName: string | null;
  subTypeName: string | null;
  parentFolderName: string | null;
};

export async function searchExactName(
  rpiClient: RPIApiClient,
  userToken: string | undefined,
  name: string,
  filter: { fileTypes: string[]; subTypes?: string[] },
  clientId: string | undefined,
  baseUrl: string | undefined,
): Promise<{ matches: ExactNameMatch[] } | { error: string }> {
  const raw = await searchFileInfos<{
    numberOfPages?: number | null;
    totalNumberOfFiles?: number | null;
    results?: Array<{
      id?: string | null;
      name?: string | null;
      typeName?: string | null;
      subTypeName?: string | null;
      parentFolderName?: string | null;
    }>;
  }>(
    rpiClient,
    userToken,
    { ...filter, searchString: name, pageSize: EXACT_SEARCH_PAGE_SIZE },
    { clientId, baseUrl },
  );
  const results = raw.results ?? [];
  const total = raw.totalNumberOfFiles ?? results.length;
  const incomplete =
    (raw.numberOfPages ?? 1) > 1 ||
    total > results.length ||
    (raw.numberOfPages == null && raw.totalNumberOfFiles == null && results.length >= EXACT_SEARCH_PAGE_SIZE);
  if (incomplete)
    return {
      error: `${Math.max(total, results.length)} files contain '${name}' — too many to resolve the name exactly. Pass the id, or a more specific name. Nothing was changed.`,
    };
  const target = name.trim().toLowerCase();
  const matches = results
    .filter((r) => r.id && r.name?.trim().toLowerCase() === target)
    .map((r) => ({
      id: r.id as string,
      name: r.name as string,
      typeName: r.typeName ?? null,
      subTypeName: r.subTypeName ?? null,
      parentFolderName: r.parentFolderName ?? null,
    }));
  return { matches };
}

// Resolve a Standard selection rule by NAME → its id. Exact case-insensitive
// match (searchExactName); 0 → not-found, >1 → ambiguous (lists candidate
// folders). Never a silent pick — mirrors the folder/attr contract.
export async function resolveRuleByName(
  rpiClient: RPIApiClient,
  userToken: string | undefined,
  name: string,
  clientId: string | undefined,
  baseUrl: string | undefined,
): Promise<{ id: string } | { error: string }> {
  const found = await searchExactName(
    rpiClient,
    userToken,
    name,
    { fileTypes: [SELECTION_RULE_FILE_TYPE], subTypes: ["Standard"] },
    clientId,
    baseUrl,
  );
  if ("error" in found) return found;
  const matches = found.matches;
  if (matches.length === 0)
    return { error: `no Standard selection rule named '${name}' was found` };
  if (matches.length > 1)
    return {
      error: `selection rule name '${name}' is ambiguous — ${matches.length} rules match: ${matches
        .map((m) => `${m.name} (${m.parentFolderName ?? "?"})`)
        .join(" | ")}. Pass selectionRuleId instead.`,
    };
  return { id: matches[0]!.id };
}

// Resolve an audience by NAME → its id. Same contract as resolveRuleByName:
// exact case-insensitive match only; 0 → not-found, >1 → ambiguous listing every
// match with its folder and id. Never a silent pick.
export async function resolveAudienceByName(
  rpiClient: RPIApiClient,
  userToken: string | undefined,
  name: string,
  clientId: string | undefined,
  baseUrl: string | undefined,
): Promise<{ id: string } | { error: string }> {
  const found = await searchExactName(
    rpiClient,
    userToken,
    name,
    { fileTypes: [AUDIENCE_FILE_TYPE] },
    clientId,
    baseUrl,
  );
  if ("error" in found) return found;
  const matches = found.matches;
  if (matches.length === 0) return { error: `no audience named '${name}' was found` };
  if (matches.length > 1)
    return {
      error: `audience name '${name}' is ambiguous — ${matches.length} audiences match: ${matches
        .map((m) => `${m.name} (folder ${m.parentFolderName ?? "?"}, id ${m.id})`)
        .join(" | ")}. Nothing was changed. Ask the user which one, then pass its audienceId.`,
    };
  return { id: matches[0]!.id };
}

// RPI gives a file a new id on every save, and a read by ANY of its earlier ids returns
// the current version (live, 7.9). A tool given an id therefore reads it once and acts on
// the id the read returns — so a delete removes the current file, an id comparison
// matches what an audience references, and the id a tool reports is the current one. A
// failed read keeps the given id (the operation then answers for itself).
export async function currentFileId(
  rpiClient: RPIApiClient,
  userToken: string | undefined,
  path: "/client/files/audience" | "/client/files/standard-selection-rule",
  id: string,
  clientId: string | undefined,
  baseUrl: string | undefined,
): Promise<string> {
  try {
    const r = await rpiClient.get<{ id?: string | null }>(userToken, path, { ID: id }, { clientId, baseUrl });
    return r && typeof r === "object" && typeof r.id === "string" && r.id ? r.id : id;
  } catch {
    return id;
  }
}
