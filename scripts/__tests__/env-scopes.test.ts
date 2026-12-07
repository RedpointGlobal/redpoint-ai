/**
 * env-scopes — the security guard for per-artifact environment scoping. Pure
 * parse→emit→check logic, so this is the full matrix with no filesystem/live
 * deps. The highest-value cases are the leak guards (plant a secret → build MUST
 * fail) and the exact-key-set + absence assertions on the shipped templates.
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  parseScopedEnv,
  renderEnvExample,
  renderBinaryTemplate,
  sliceForScope,
  runBuildCheck,
  parseArtifactKV,
  sensitiveValuesFrom,
  SECRET_KEYS,
  checkComposeEnv,
  COMPOSE_OVERRIDE_KEYS,
} from "../env-scopes";

// A representative fixture mirroring the real root .env structure (22 vars).
const FIXTURE = `#@scope: hosted-app, mcp-rpi, mcp-drh
# universal gate
AUTH_REQUIRED=true

#@scope: hosted-app
# jwt secret
AUTH_SECRET=REAL_SECRET_abc123
# llm key
AZURE_OPENAI_API_KEY=REAL_AZURE_KEY_xyz
# resource
AZURE_OPENAI_RESOURCE_NAME=fake-openai-resource
AZURE_OPENAI_DEPLOYMENT_ID=gpt-4.1
AZURE_OPENAI_API_VERSION=2024-10-01-preview
INSTRUMENTATION_ENABLED=true
INSTRUMENTATION_USER_ID=real.person@company.com

#@scope: container
# compose only
COMPOSE_PROJECT_NAME=redpointai

#@scope: hosted-app, mcp-rpi
RPI_INTEGRATION_API_URL=https://real-tenant.vendorcdp.com/
RPI_OAUTH_CLIENT_ID=realclientid
RPI_OAUTH_CLIENT_SECRET=REAL_RPI_SECRET_9999
RPI_DEFAULT_CLIENT_ID=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
RPI_URL_ALLOWLIST=vendorcdp.com

#@scope: mcp-rpi
RPI_PROXY_ENABLED=true
RPI_PROXY_USER=fake-proxy-user
RPI_PROXY_PASS=REAL_RPI_PROXY_PW

#@scope: hosted-app, mcp-drh
DRH_API_URL=https://real-tenant-web.vendorcdp.com/

#@scope: mcp-drh
DRH_DEFAULT_CLIENT_ID=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
DRH_DEFAULT_DATABASE_ID=1
DRH_PROXY_ENABLED=true
DRH_PROXY_USER=drh-proxy@noemail.com
DRH_PROXY_PASS=REAL_DRH_PROXY_PW
`;

const RPI_KEYS = [
  "AUTH_REQUIRED",
  "RPI_INTEGRATION_API_URL",
  "RPI_OAUTH_CLIENT_ID",
  "RPI_OAUTH_CLIENT_SECRET",
  "RPI_DEFAULT_CLIENT_ID",
  "RPI_URL_ALLOWLIST",
  "RPI_PROXY_ENABLED",
  "RPI_PROXY_USER",
  "RPI_PROXY_PASS",
];
const DRH_KEYS = [
  "AUTH_REQUIRED",
  "DRH_API_URL",
  "DRH_DEFAULT_CLIENT_ID",
  "DRH_DEFAULT_DATABASE_ID",
  "DRH_PROXY_ENABLED",
  "DRH_PROXY_USER",
  "DRH_PROXY_PASS",
];

const keysOf = (text: string) => parseArtifactKV(text).map(([k]) => k).sort();

describe("parser", () => {
  it("maps each var to its declared scope(s); multi-scope + container handled", () => {
    const { vars, errors } = parseScopedEnv(FIXTURE);
    expect(errors).toEqual([]);
    expect(vars).toHaveLength(23);
    const scopesOf = (k: string) => vars.find((v) => v.key === k)!.scopes.slice().sort();
    expect(scopesOf("AUTH_REQUIRED")).toEqual(["hosted-app", "mcp-drh", "mcp-rpi"]);
    expect(scopesOf("RPI_INTEGRATION_API_URL")).toEqual(["hosted-app", "mcp-rpi"]);
    expect(scopesOf("RPI_PROXY_PASS")).toEqual(["mcp-rpi"]);
    expect(scopesOf("DRH_PROXY_PASS")).toEqual(["mcp-drh"]);
    expect(scopesOf("AUTH_SECRET")).toEqual(["hosted-app"]);
    expect(scopesOf("COMPOSE_PROJECT_NAME")).toEqual(["container"]);
  });

  it("flags the fixture's 5 secrets (every SECRET_KEYS member it carries)", () => {
    const { vars } = parseScopedEnv(FIXTURE);
    const secrets = vars.filter((v) => v.secret).map((v) => v.key).sort();
    expect(secrets).toEqual([...SECRET_KEYS].filter((k) => vars.some((v) => v.key === k)).sort());
    expect(secrets).toHaveLength(5);
  });

  it("FAILS loud on an untagged var (no #@scope block)", () => {
    const { errors } = parseScopedEnv(`FOO=bar\n`);
    expect(errors.some((e) => /orphan|no #@scope/i.test(e))).toBe(true);
  });

  it("FAILS loud on an unknown scope name", () => {
    const { errors } = parseScopedEnv(`#@scope: bogus\nFOO=bar\n`);
    expect(errors.some((e) => /unknown scope/i.test(e))).toBe(true);
  });

  it("FAILS loud on an empty #@scope tag", () => {
    const { errors } = parseScopedEnv(`#@scope:\nFOO=bar\n`);
    expect(errors.some((e) => /empty #@scope/i.test(e))).toBe(true);
  });
});

describe("generated .env.example", () => {
  it("is the full superset with every secret VALUE empty", () => {
    const { vars } = parseScopedEnv(FIXTURE);
    const out = renderEnvExample(vars);
    const kv = new Map(parseArtifactKV(out));
    // full superset
    expect([...kv.keys()].sort()).toEqual(vars.map((v) => v.key).sort());
    // secrets empty
    for (const s of SECRET_KEYS) if (kv.has(s)) expect(kv.get(s)).toBe("");
    expect([...SECRET_KEYS].filter((s) => kv.has(s))).toHaveLength(5);
  });

  it("genericizes hosts and never emits a real vault value", () => {
    const { vars } = parseScopedEnv(FIXTURE);
    const out = renderEnvExample(vars);
    for (const leaked of [
      "REAL_SECRET_abc123",
      "REAL_AZURE_KEY_xyz",
      "REAL_RPI_SECRET_9999",
      "REAL_RPI_PROXY_PW",
      "REAL_DRH_PROXY_PW",
      "real-tenant.vendorcdp.com",
      "vendorcdp.com",
      "real.person@company.com",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("https://rpi.example.com");
    expect(out).toContain("https://drh.example.com");
  });
});

describe("binary templates — exact key sets + absence", () => {
  it("mcp-rpi = exactly AUTH_REQUIRED + 8 RPI vars, secrets empty, NO foreign keys", () => {
    const { vars } = parseScopedEnv(FIXTURE);
    const tpl = renderBinaryTemplate(vars, "mcp-rpi", "RPI MCP Server");
    expect(keysOf(tpl)).toEqual([...RPI_KEYS].sort());
    // absence assertions
    for (const forbidden of ["AUTH_SECRET", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_DEPLOYMENT_ID", "DRH_API_URL", "DRH_PROXY_PASS", "INSTRUMENTATION_ENABLED", "COMPOSE_PROJECT_NAME"]) {
      expect(keysOf(tpl)).not.toContain(forbidden);
    }
    const kv = new Map(parseArtifactKV(tpl));
    expect(kv.get("RPI_OAUTH_CLIENT_SECRET")).toBe("");
    expect(kv.get("RPI_PROXY_PASS")).toBe("");
  });

  it("mcp-drh = exactly AUTH_REQUIRED + 5 DRH vars, secrets empty, NO foreign keys", () => {
    const { vars } = parseScopedEnv(FIXTURE);
    const tpl = renderBinaryTemplate(vars, "mcp-drh", "DRH MCP Server");
    expect(keysOf(tpl)).toEqual([...DRH_KEYS].sort());
    for (const forbidden of ["RPI_INTEGRATION_API_URL", "RPI_PROXY_PASS", "AZURE_OPENAI_API_KEY", "AUTH_SECRET", "COMPOSE_PROJECT_NAME"]) {
      expect(keysOf(tpl)).not.toContain(forbidden);
    }
    expect(new Map(parseArtifactKV(tpl)).get("DRH_PROXY_PASS")).toBe("");
  });

  it("re-rendering an already-rendered template does not double the secret marker", () => {
    const { vars } = parseScopedEnv(FIXTURE);
    const once = renderBinaryTemplate(vars, "mcp-rpi", "RPI MCP Server");
    const reparsed = parseScopedEnv(`#@scope: mcp-rpi\n${once}`);
    const twice = renderBinaryTemplate(reparsed.vars, "mcp-rpi", "RPI MCP Server");
    expect(twice).not.toContain("empty here)  (secret");
  });
});

describe("build-check — the security gate", () => {
  const base = () => {
    const { vars, errors } = parseScopedEnv(FIXTURE);
    return { vars, parseErrors: errors };
  };

  it("PASSES clean generated artifacts", () => {
    const { vars, parseErrors } = base();
    const artifacts = {
      ".env.example": renderEnvExample(vars),
      "mcp-rpi/.env.example": renderBinaryTemplate(vars, "mcp-rpi", "RPI"),
      "mcp-drh/.env.example": renderBinaryTemplate(vars, "mcp-drh", "DRH"),
    };
    const r = runBuildCheck({ vars, parseErrors, artifacts, sensitiveValues: sensitiveValuesFrom(FIXTURE) });
    expect(r.errors).toEqual([]);
  });

  it("FAILS if a real secret VALUE is planted into a binary output (the leak proof)", () => {
    const { vars, parseErrors } = base();
    const leaked = renderBinaryTemplate(vars, "mcp-rpi", "RPI").replace(
      "RPI_PROXY_PASS=",
      "RPI_PROXY_PASS=REAL_RPI_PROXY_PW",
    );
    const r = runBuildCheck({
      vars,
      parseErrors,
      artifacts: { "mcp-rpi/.env.example": leaked },
      sensitiveValues: sensitiveValuesFrom(FIXTURE),
    });
    expect(r.errors.length).toBeGreaterThan(0);
    // caught by BOTH the empty-secret rule and the vault-value scan
    expect(r.errors.some((e) => /secret RPI_PROXY_PASS carries a VALUE/.test(e))).toBe(true);
    expect(r.errors.some((e) => /real sensitive value from the vault/.test(e))).toBe(true);
  });

  it("FAILS if a genericized artifact still contains a real host value", () => {
    const { vars, parseErrors } = base();
    const artifacts = { ".env.example": "RPI_INTEGRATION_API_URL=https://real-tenant.vendorcdp.com/\n" };
    const r = runBuildCheck({ vars, parseErrors, artifacts, sensitiveValues: sensitiveValuesFrom(FIXTURE) });
    expect(r.errors.some((e) => /real sensitive value/.test(e))).toBe(true);
  });

  it("FAILS on an orphan/untagged var in the source", () => {
    const parsed = parseScopedEnv(`FOO=bar\n`);
    const r = runBuildCheck({ vars: parsed.vars, parseErrors: parsed.errors, artifacts: {} });
    expect(r.errors.some((e) => /orphan|no #@scope/i.test(e))).toBe(true);
  });

  it("FAILS on a cross-scope key in a binary artifact", () => {
    const { vars, parseErrors } = base();
    const artifacts = { "mcp-rpi/.env.example": "AUTH_REQUIRED=true\nDRH_API_URL=\n" };
    const r = runBuildCheck({ vars, parseErrors, artifacts });
    expect(r.errors.some((e) => /cross-scope key DRH_API_URL/.test(e))).toBe(true);
  });

  it("WARNS when code reads a var outside its declared scope", () => {
    const { vars, parseErrors } = base();
    // mcp-drh code 'reads' RPI_PROXY_PASS (tagged mcp-rpi only) → under-scope warn
    const r = runBuildCheck({
      vars,
      parseErrors,
      artifacts: {},
      codeReads: { "mcp-drh": new Set(["RPI_PROXY_PASS"]) },
    });
    expect(r.warnings.some((w) => /under-scoped.*RPI_PROXY_PASS/.test(w))).toBe(true);
  });

  it("does NOT flag the container/compose-only key as an under-scope violation", () => {
    const { vars, parseErrors } = base();
    // COMPOSE_PROJECT_NAME has no app-code read; a grep hit shouldn't warn.
    const r = runBuildCheck({
      vars,
      parseErrors,
      artifacts: {},
      codeReads: { "hosted-app": new Set(["COMPOSE_PROJECT_NAME"]) },
    });
    expect(r.warnings.some((w) => /COMPOSE_PROJECT_NAME/.test(w))).toBe(false);
  });

  it("INVARIANT: union of all scope slices == the root superset", () => {
    const { vars } = base();
    const union = new Set<string>();
    for (const scope of ["hosted-app", "mcp-rpi", "mcp-drh", "container"] as const) {
      for (const v of sliceForScope(vars, scope)) union.add(v.key);
    }
    expect([...union].sort()).toEqual(vars.map((v) => v.key).sort());
  });
});

describe("checkComposeEnv — the container config-drift guard", () => {
  const superset = new Set(["AUTH_REQUIRED", "AUTH_SECRET", "RPI_INTEGRATION_API_URL"]);
  const CLEAN = `services:
  server:
    image: rp-ai-server:1.0
    env_file: .env
    environment:
      - PORT=3000
      - SEED_RPI_MCP_URL=http://mcp-rpi:3002/mcp
    volumes:
      - server-data:/app/data
  web:
    env_file: .env
    environment:
      - NEXT_PUBLIC_API_URL=http://server:3000
      - AUTH_TRUST_HOST=true
`;

  it("PASSES clean compose: only documented value-overrides, superset via env_file", () => {
    expect(checkComposeEnv(CLEAN, superset)).toEqual([]);
  });

  it("CATCHES the real bug: a superset key (AUTH_REQUIRED) hardcoded in compose", () => {
    const broken = CLEAN.replace("      - PORT=3000", "      - PORT=3000\n      - AUTH_REQUIRED=false");
    const errs = checkComposeEnv(broken, superset);
    expect(errs.some((e) => /AUTH_REQUIRED/.test(e))).toBe(true);
  });

  it("CATCHES a key hidden only in compose (not in superset nor overrides)", () => {
    const broken = CLEAN.replace("      - PORT=3000", "      - PORT=3000\n      - SECRET_BACKDOOR=1");
    const errs = checkComposeEnv(broken, superset);
    expect(errs.some((e) => /SECRET_BACKDOOR/.test(e))).toBe(true);
  });

  it("every override key the bundle compose uses is documented in COMPOSE_OVERRIDE_KEYS", () => {
    for (const k of ["PORT", "SEED_RPI_MCP_URL", "DRH_MCP_URL", "DB_FILE_NAME", "INSTRUMENTATION_SINK_PATH", "NEXT_PUBLIC_API_URL", "AUTH_TRUST_HOST", "RPI_MCP_HTTP_PORT", "DRH_MCP_HTTP_PORT"]) {
      expect(k in COMPOSE_OVERRIDE_KEYS).toBe(true);
    }
  });
});

describe("AUTH_REQUIRED per scope", () => {
  // The standalone executables run in service-credential mode (false); the hosted
  // app requires sign-in (true). A binary zip shipping true demands a bearer token,
  // so the account in its .env is never used.
  const authOf = (text: string) => new Map(parseArtifactKV(text)).get("AUTH_REQUIRED");

  it("fixture: the RPI and DRH binary templates ship false", () => {
    const vars = parseScopedEnv(FIXTURE).vars;
    expect(authOf(renderBinaryTemplate(vars, "mcp-rpi", "RPI MCP Server"))).toBe("false");
    expect(authOf(renderBinaryTemplate(vars, "mcp-drh", "DRH MCP Server"))).toBe("false");
  });
  it("fixture: the hosted app's .env.example stays true", () => {
    expect(authOf(renderEnvExample(parseScopedEnv(FIXTURE).vars))).toBe("true");
  });
  it("the key table: the RPI and DRH binary templates ship false", () => {
    expect(authOf(renderBinaryTemplate(binaryVars(), "mcp-rpi", "RPI MCP Server"))).toBe("false");
    expect(authOf(renderBinaryTemplate(binaryVars(), "mcp-drh", "DRH MCP Server"))).toBe("false");
  });
  it("the key table: the committed .env.example (hosted app) stays true", () => {
    expect(authOf(readFileSync(join(import.meta.dir, "../../.env.example"), "utf8"))).toBe("true");
  });
});

// ---------------------------------------------------------------------------
// The key table (ENV_KEYS): the minimal example, the binaries' templates, the
// classification of every key the code reads, and the docs' optional table.
// ---------------------------------------------------------------------------
import { spawnSync } from "child_process";
import {
  ENV_KEYS,
  EXAMPLE_LAYOUT,
  binaryVars,
  classificationProblems,
  optionalSettingsRows,
  renderMinimalExample,
} from "../env-scopes";

const REPO = join(import.meta.dir, "..", "..");
const exampleKeys = Object.entries(ENV_KEYS).filter(([, d]) => d.kind === "example").map(([k]) => k).sort();
const codeReads = () =>
  new Set(
    spawnSync(
      "grep",
      ["-rhoE", String.raw`(process\.env|Bun\.env)(\.[A-Z][A-Z0-9_]+|\["[A-Z][A-Z0-9_]+"\])|env\.[A-Z][A-Z0-9_]{2,}\b`, "apps", "packages", "--include=*.ts", "--include=*.tsx", "--include=*.mjs", "--exclude-dir=node_modules", "--exclude-dir=dist", "--exclude-dir=.next"],
      { cwd: REPO, encoding: "utf8" },
    ).stdout.match(/[A-Z][A-Z0-9_]{2,}/g) ?? [],
  );

describe("the key table — the minimal, accurate example", () => {
  const example = renderMinimalExample();
  const lines = example.split("\n");
  it("renders exactly the example keys (the two alternative providers commented), every secret empty", () => {
    const active = parseArtifactKV(example).map(([k]) => k);
    const commented = lines.filter((l) => /^# [A-Z][A-Z0-9_]+=/.test(l)).map((l) => l.slice(2).split("=")[0]!);
    expect([...active, ...commented].sort()).toEqual(exampleKeys);
    expect(commented.sort()).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
    for (const [k, v] of parseArtifactKV(example)) if (SECRET_KEYS.has(k)) expect([k, v]).toEqual([k, ""]);
  });
  it("only placeholders: no real host, tenant id or email shape", () => {
    for (const [k, v] of parseArtifactKV(example)) {
      expect([k, /[0-9a-f]{8}-[0-9a-f]{4}|@/i.test(v)]).toEqual([k, false]);
      if (/^https?:\/\//.test(v)) expect([k, v.endsWith(".example.com")]).toEqual([k, true]);
    }
  });
  it("the committed root and bundle examples ARE the render (bun run gen:env)", () => {
    expect(readFileSync(join(REPO, ".env.example"), "utf8")).toBe(example);
    expect(readFileSync(join(REPO, "packaging", "docker-bundle", ".env.example"), "utf8")).toBe(example);
  });
  it("the shared DRH login is called what it is", () => {
    expect(example).toContain("# A shared DRH login: every user reaches DRH as this account (the app doesn't pass a user's sign-in to DRH)\nDRH_PROXY_USER=\nDRH_PROXY_PASS=");
  });
});

describe("the key table — classification holds against the code", () => {
  it("every key the code reads is classified; required ⊆ example; every example / optional key is read (or compose-consumed)", () => {
    expect(classificationProblems(codeReads())).toEqual([]);
  });
  it("TRIP: an unclassified read, a required key outside the example, an unread optional key — each named", () => {
    const reads = codeReads();
    expect(classificationProblems(new Set([...reads, "BRAND_NEW_SETTING"]))).toEqual(["BRAND_NEW_SETTING is read by the code but not classified in ENV_KEYS"]);
    const withoutLogLevel = new Set([...reads].filter((k) => k !== "LOG_LEVEL"));
    expect(classificationProblems(withoutLogLevel)).toEqual(["LOG_LEVEL is classified optional but no code reads it"]);
    const saved = ENV_KEYS.LOG_LEVEL!;
    ENV_KEYS.LOG_LEVEL = { ...saved, required: true };
    try {
      expect(classificationProblems(reads)).toContain("LOG_LEVEL is required but not in the example");
    } finally {
      ENV_KEYS.LOG_LEVEL = saved;
    }
  });
  it("EXAMPLE_LAYOUT lists exactly the example keys", () => {
    expect(EXAMPLE_LAYOUT.flatMap((b) => b.keys.map((k) => k.key)).sort()).toEqual(exampleKeys);
  });
  it("every optional key has its row in docs/getting-started.md's Optional settings table", () => {
    const docs = readFileSync(join(REPO, "docs", "getting-started.md"), "utf8");
    const section = docs.slice(docs.indexOf("### Optional settings"));
    for (const row of optionalSettingsRows()) expect({ row, present: section.includes(row) }).toEqual({ row, present: true });
  });
});

describe("the key table — the binaries' templates (unchanged keys, from the table)", () => {
  it("mcp-rpi = exactly AUTH_REQUIRED + 8 RPI vars; mcp-drh = AUTH_REQUIRED + 6 DRH vars; secrets empty", () => {
    const rpi = renderBinaryTemplate(binaryVars(), "mcp-rpi", "RPI MCP Server");
    const drh = renderBinaryTemplate(binaryVars(), "mcp-drh", "DRH MCP Server");
    expect(keysOf(rpi)).toEqual([...RPI_KEYS].sort());
    expect(keysOf(drh)).toEqual([...DRH_KEYS].sort());
    for (const text of [rpi, drh]) for (const [k, v] of parseArtifactKV(text)) if (SECRET_KEYS.has(k)) expect([k, v]).toEqual([k, ""]);
  });
  it("both packages' copy-dist-templates render from the table, not from the committed example", () => {
    for (const pkg of ["mcp-rpi", "mcp-drh"]) {
      const src = readFileSync(join(REPO, "packages", pkg, "scripts", "copy-dist-templates.ts"), "utf8");
      expect({ pkg, fromTable: src.includes("binaryVars(),"), fromExample: /parseScopedEnv\(readFileSync/.test(src) }).toEqual({ pkg, fromTable: true, fromExample: false });
    }
  });
});
