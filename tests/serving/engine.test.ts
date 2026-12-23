import { afterEach, describe, expect, it, vi } from "vitest";
import { defaults } from "../../server/core/defaults.ts";
import { Scope } from "../../server/documents/scope.ts";
import { Ragdown } from "../../server/serving/engine.ts";
import { request } from "../../server/serving/primary.ts";
import { eventually, tempSetup } from "../helpers.ts";

const REQUEST_TIMEOUT_MS = 2000;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

async function setup() {
  const t = await tempSetup();
  closers.push(t.cleanup);
  await t.write(
    "ops/backups.md",
    "# Backups\n\nNightly postgres snapshots.\n\n## Restore\n\nRun pg_restore twice.",
  );
  await t.write("dev/style.md", "# Style\n\nUse double quotes everywhere.");
  const primary = await Ragdown.start(t.config);
  closers.push(() => primary.close());
  await primary.sync(false);
  return { ...t, primary, root: new Scope(primary) };
}

describe("Ragdown", () => {
  it("builds hook context and never repeats a chunk within a session", async () => {
    const { root } = await setup();
    const prompt = "how do I restore postgres snapshots?";

    const context = await root.context(prompt, "s1");
    expect(context).toMatch(/^<ragdown-context source=".*docs">/);
    expect(context).toContain("ops/backups.md");

    const again = await root.context(prompt, "s1");
    for (const block of context?.match(/ops\/backups\.md:\d+-\d+/g) ?? []) {
      expect(again ?? "").not.toContain(block);
    }
    // A different session starts fresh.
    expect(await root.context(prompt, "s2")).toContain("ops/backups.md");
  });

  it("adds nothing for short prompts, slash commands or a threshold nothing reaches", async () => {
    const { root } = await setup();
    expect(await root.context("yes")).toBeUndefined();
    expect(await root.context("/compact restore postgres snapshots")).toBeUndefined();
    expect(
      await root.context("how do I restore postgres snapshots?", undefined, { minScore: 1 }),
    ).toBeUndefined();
    const one = await root.context("how do I restore postgres snapshots?", undefined, {
      topK: 1,
    });
    expect(one?.match(/similarity/g)).toHaveLength(1);
  });

  it("makes a second process a reader that forwards syncs to the primary", async () => {
    const t = await setup();
    const reader = await Ragdown.start(t.config);
    closers.push(() => reader.close());

    expect([t.primary.role, reader.role]).toEqual(["primary", "reader"]);
    await t.write("new.md", "# New\n\nKubernetes ingress notes.");
    expect(await reader.sync(false)).toMatchObject({ added: 1 });
    // The primary narrows the report to the reader's prefixes before it answers.
    await t.write("sub/other.md", "# Other\n\nTraefik.");
    expect(await reader.sync(false, ["sub/"])).toMatchObject({ added: 1, unchanged: 0 });
    expect(await reader.sync(false, ["nowhere/"])).toMatchObject({ added: 0, unchanged: 0 });
    // The reader's own handle on the table sees the primary's commit.
    expect((await reader.recall("kubernetes ingress", 1))[0]?.path).toBe("new.md");
  });

  it("refuses to switch the embedder in a reader", async () => {
    const t = await setup();
    const reader = await Ragdown.start(t.config);
    closers.push(() => reader.close());

    const switching = reader.switchEmbedder(reader.embedder);

    await expect(switching).rejects.toMatchObject({ status: 409 });
  });

  it("answers an op it does not know with an error naming it", async () => {
    const t = await setup();

    const reply = request(t.config.socketPath, { op: "compact" }, REQUEST_TIMEOUT_MS);

    await expect(reply).rejects.toThrow("unknown op: compact");
  });

  it("makes a reader the primary once the primary closes", async () => {
    const t = await setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const reader = await Ragdown.start(t.config);
    closers.push(() => reader.close());
    await t.primary.close();

    vi.advanceTimersByTime(defaults.takeoverIntervalMs);

    await eventually(async () => reader.role === "primary");
  });

  it("syncs the index itself after taking over", async () => {
    const t = await setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const reader = await Ragdown.start(t.config);
    closers.push(() => reader.close());
    await t.primary.close();
    await t.write("after.md", "# After\n\nWritten while nobody was the primary.");
    vi.advanceTimersByTime(defaults.takeoverIntervalMs);
    await eventually(async () => reader.role === "primary");

    await reader.sync(false);

    expect((await reader.recall("written while nobody was the primary", 1))[0]?.path).toBe(
      "after.md",
    );
  });
});
