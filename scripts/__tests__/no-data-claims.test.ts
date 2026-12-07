/**
 * The routing eval's false-no-data guard (tests/integration/scenarios.ts NO_DATA_CLAIMS) flags an
 * answer that claims the data isn't there — the failure a too-small look-back produced ("no hygiene
 * history"). It must NOT flag a true gap note scoped to a range, written after the data was given:
 * a model that returned 63 records and then said "There are no records shown for July 10–23 in the
 * returned history." was right (the history jumps from July 9 to July 24).
 */
import { describe, expect, it } from "bun:test";
import { NO_DATA_CLAIMS } from "../../tests/integration/scenarios";

const flagged = (text: string) => NO_DATA_CLAIMS.some((re) => re.test(text));

describe("NO_DATA_CLAIMS", () => {
  it("flags a whole-answer claim that the data isn't there", () => {
    for (const claim of [
      "There is no hygiene history available.",
      "There are currently no records.",
      "There are no records.",
      "There is no data for your feeds.",
      "There is no hygiene history available for this feed.",
      "There is no match confidence data available.",
      "No hygiene score history is available.",
      "No match-confidence records were found.",
    ])
      expect({ claim, flagged: flagged(claim) }).toEqual({ claim, flagged: true });
  });

  it("does not flag a gap note scoped to a range or to the returned rows", () => {
    for (const note of [
      // The two answers that tripped the old guard, verbatim.
      "There are no records shown for July 10–23 in the returned history.",
      "There are no records shown for **July 10–23** in the returned history.",
      "There are no records between 2026-07-09 and 2026-07-24.",
      "There is no data for June 1–5.",
      "There are no records in the returned history for those days.",
      "There is no hygiene history before 2026-05-11.",
      "No hygiene score records are available for July 10–23.",
    ])
      expect({ note, flagged: flagged(note) }).toEqual({ note, flagged: false });
  });

  it("each guarded scenario's answer is still checked by the guard (the narrowing removed no pattern)", () => {
    expect(NO_DATA_CLAIMS.length).toBe(2);
  });
});
