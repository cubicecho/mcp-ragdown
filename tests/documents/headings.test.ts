import { describe, expect, it } from "vitest";
import { headingRange } from "../../server/documents/headings.ts";

describe("headingRange", () => {
  it("runs from the heading to the line before the next heading at its level", () => {
    const lines = ["# Doc", "## Setup", "text", "## Usage", "more"];

    const range = headingRange(lines, "Setup");

    expect(range).toEqual({ start: 2, end: 3 });
  });

  it("keeps deeper headings inside the section", () => {
    const lines = ["## Setup", "### Linux", "text", "## Usage"];

    const range = headingRange(lines, "Setup");

    expect(range).toEqual({ start: 1, end: 3 });
  });

  it("runs to the end when no later heading closes the section", () => {
    const lines = ["# Doc", "## Setup", "text", "more"];

    const range = headingRange(lines, "Setup");

    expect(range).toEqual({ start: 2, end: 4 });
  });

  it("matches only the last part of an A#B anchor", () => {
    const lines = ["# Doc", "## Usage", "text"];

    const range = headingRange(lines, "Doc#Usage");

    expect(range).toEqual({ start: 2, end: 3 });
  });

  it("matches the heading's text whatever its case", () => {
    const lines = ["## Setup Steps", "text"];

    const range = headingRange(lines, "setup steps");

    expect(range).toEqual({ start: 1, end: 2 });
  });

  it("returns undefined when no heading matches", () => {
    const lines = ["# Doc", "text"];

    const range = headingRange(lines, "Missing");

    expect(range).toBeUndefined();
  });

  it.each([
    { fence: "```", reason: "backticks" },
    { fence: "~~~", reason: "tildes" },
  ])("never matches a heading inside a fence of $reason", ({ fence }) => {
    const lines = [fence, "## Setup", fence, "## Setup", "text"];

    const range = headingRange(lines, "Setup");

    expect(range).toEqual({ start: 4, end: 5 });
  });

  it("never ends a section at a heading inside a fence", () => {
    const lines = ["## Setup", "```sh", "## not a heading", "```", "text", "## Usage"];

    const range = headingRange(lines, "Setup");

    expect(range).toEqual({ start: 1, end: 5 });
  });

  it.each([
    { closer: "```", reason: "a shorter marker" },
    { closer: "~~~~", reason: "the other character" },
  ])("keeps a fence open past $reason", ({ closer }) => {
    const lines = ["````", closer, "## Setup", "````", "## Setup", "text"];

    const range = headingRange(lines, "Setup");

    expect(range).toEqual({ start: 5, end: 6 });
  });
});
