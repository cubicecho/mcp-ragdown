import { describe, expect, it } from "vitest";
import { defaults } from "../../server/core/defaults.ts";
import { SessionMemory } from "../../server/hook/session-memory.ts";

/**
 * A memory holding `defaults.maxSessions` sessions, named `s0` onwards, each having seen one chunk
 * named after it.
 *
 * @returns the full memory.
 */
function fullMemory(): SessionMemory {
  const memory = new SessionMemory();
  for (let i = 0; i < defaults.maxSessions; i++) {
    memory.seen(`s${i}`).add(`chunk-${i}`);
  }
  return memory;
}

describe("SessionMemory", () => {
  it("remembers what a session was given", () => {
    const memory = new SessionMemory();
    memory.seen("s1").add("chunk-a");

    const seen = memory.seen("s1");

    expect([...seen]).toEqual(["chunk-a"]);
  });

  it("keeps every session up to the cap", () => {
    const memory = fullMemory();

    const first = memory.seen("s0");

    expect([...first]).toEqual(["chunk-0"]);
  });

  it("evicts the least recently used session past the cap", () => {
    const memory = fullMemory();
    memory.seen("new");

    const first = memory.seen("s0");

    expect(first.size).toBe(0);
  });

  it("evicts another session once the oldest is read again", () => {
    const memory = fullMemory();
    memory.seen("s0");
    memory.seen("new");

    const first = memory.seen("s0");
    const second = memory.seen("s1");

    expect([...first]).toEqual(["chunk-0"]);
    expect(second.size).toBe(0);
  });

  it("forgets a session it is told to", () => {
    const memory = new SessionMemory();
    memory.seen("s1").add("chunk-a");
    memory.forget("s1");

    const seen = memory.seen("s1");

    expect(seen.size).toBe(0);
  });
});
