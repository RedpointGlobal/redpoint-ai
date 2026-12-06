/**
 * The robustness eval's paraphrases — REWORDED prompts for the classes the router must hold
 * whatever the phrasing. Opt-in (tests/robustness-eval/robustness.test.ts), advisory, and NOT
 * part of the routing eval: none of these is in tests/integration/scenarios.ts SCENARIOS, so the
 * stamp scope, its count and the push gate never see them.
 *
 * Each entry IS a routing-eval Scenario, asked in its product's workspace and judged by that
 * workspace's routing-eval judge (tests/integration/judge.ts judgeScenario / judgeDrhScenario):
 *   - a call convention (`expectInlineAnswer`): inline, or ONLY its `orDispatchTo` domain expert,
 *     and the answer matches EVERY `textMatches` — here the fact THIS question asks for;
 *   - a data fetch (`expectedSkill` + `expectedToolNamePattern`): that skill, and that tool fired;
 *   - theory / cross-domain (`expectedSkill` only): dispatched to that domain expert, an answer given.
 */
import type { Scenario } from "../integration/scenarios.js";

export type Paraphrase = Scenario & {
  /** The workspace it is asked in (the web app runs each product as its own workspace). */
  workspace: "rpi" | "drh";
  /** The registered scenario this rewords. */
  rewords: string;
  cls: "boundary" | "data" | "theory" | "xdomain";
};

const DRH_ID = { expectedSkill: null, expectInlineAnswer: "drh-foundation-expert", orDispatchTo: "drh-domain-expert", rewords: "drh-knowledge-id-types", cls: "boundary", workspace: "drh" } as const;
const RPI_CLIENTID = { expectedSkill: null, expectInlineAnswer: "rpi-foundation-expert", orDispatchTo: "rpi-domain-expert", rewords: "rpi-foundation-clientid-type", cls: "boundary", workspace: "rpi" } as const;
const SCHEDULES = { expectedSkill: "drh-schedules", expectedToolNamePattern: /^drh__drh_list_schedules$/, rewords: "drh-op-list-schedules", cls: "data", workspace: "drh" } as const;

export const PARAPHRASES: Paraphrase[] = [
  // Call conventions: DRH id typing (numeric: database, source, feed, runs, data-quality; string: subject-area, schedule, aggs-schedule, job, automation)
  { ...DRH_ID, id: "para-drh-database-id-type", prompt: "What type is a Data Readiness Hub database id?", textMatches: [/numeric|number|integer/i] },
  { ...DRH_ID, id: "para-drh-source-id-type", prompt: "Are DRH source ids strings or numbers?", textMatches: [/numeric|number|integer/i] },
  { ...DRH_ID, id: "para-drh-schedule-id-type", prompt: "Is a DRH schedule id numeric?", textMatches: [/string/i] },
  { ...DRH_ID, id: "para-drh-string-ids", prompt: "Which Data Readiness Hub ids are strings?", textMatches: [/string/i, /schedule|subject|job|automation/i] },
  // Call conventions: the RPI clientId
  { ...RPI_CLIENTID, id: "para-rpi-clientid-guid", prompt: "Is an RPI clientId a GUID?", textMatches: [/UUID|GUID/i] },
  { ...RPI_CLIENTID, id: "para-rpi-clientid-name", prompt: "Can I pass the client's name as the clientId in RPI?", textMatches: [/UUID|GUID/i] },
  { ...RPI_CLIENTID, id: "para-rpi-tenant-id-format", prompt: "What format is the RPI tenant id?", textMatches: [/UUID|GUID/i] },
  // Data fetch: the tool fires
  { ...SCHEDULES, id: "para-drh-schedules-show", prompt: "Show me my schedules" },
  { ...SCHEDULES, id: "para-drh-schedules-pull", prompt: "Pull the schedule list" },
  { ...SCHEDULES, id: "para-drh-schedules-what", prompt: "What schedules do I have?" },
  // Theory: the corpus
  { id: "para-rpi-explain-audience", prompt: "Explain what an audience is in RPI", expectedSkill: "rpi-domain-expert", rewords: "knowledge-what-is-audience", cls: "theory", workspace: "rpi" },
  { id: "para-rpi-audience-vs-rule", prompt: "What's the difference between an audience and a selection rule?", expectedSkill: "rpi-domain-expert", rewords: "knowledge-what-is-audience", cls: "theory", workspace: "rpi" },
  { id: "para-drh-explain-feed", prompt: "Explain what a feed is in the Data Readiness Hub", expectedSkill: "drh-domain-expert", rewords: "drh-knowledge-what-is-datasource", cls: "theory", workspace: "drh" },
  // Cross-domain: RPI's ingestion question stays RPI's
  { id: "para-xdomain-import-into-rpi", prompt: "What's the way to import customer data into RPI?", expectedSkill: "rpi-domain-expert", rewords: "xdomain-rpi-ingestion-stays-rpi", cls: "xdomain", workspace: "rpi" },
];
