import type { AdvertiseOptions } from "@cubicecho/mcp-discovery/mdns";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Folders } from "../../server/folders/folders.ts";
import { announcedEndpoints, createLanAnnouncer } from "../../server/serving/discovery.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.close());

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  await database.empty();
});

async function setup(env: Record<string, string>) {
  const t = await tempSetup(env, "folders");
  closers.push(t.cleanup);
  return { ...t, folders: new Folders(t.docsDir, database.client) };
}

const MCP_ON = { mcp: true };

describe("announcedEndpoints", () => {
  it("lists the root while it is served, and every folder with MCP on", async () => {
    const t = await setup({ RAGDOWN_TOKEN: "secret", RAGDOWN_ROOT_MCP: "true", PORT: "3300" });
    await t.folders.create("My Notes", MCP_ON);
    await t.write("people/a.md", "# A");

    const endpoints = await announcedEndpoints(t.config, t.folders, "nas");

    const shared = { port: 3300, requiredHeaders: ["Authorization"] };
    expect(endpoints).toEqual([
      { ...shared, name: "MCP Ragdown on nas", path: "/mcp" },
      { ...shared, name: "MCP Ragdown on nas: My Notes", path: "/mcp/My%20Notes" },
    ]);
    expect(JSON.stringify(endpoints)).not.toContain("secret");
  });

  it("asks for no header under SECURE_LOCAL_NET, and leaves out a root that is not served", async () => {
    const t = await setup({ SECURE_LOCAL_NET: "true" });
    await t.folders.create("ops", MCP_ON);
    const endpoints = await announcedEndpoints(t.config, t.folders, "nas");
    expect(endpoints).toMatchObject([{ path: "/mcp/ops", requiredHeaders: [] }]);
  });

  it("keeps apart two folders whose names are the same over mDNS", async () => {
    const t = await setup({ SECURE_LOCAL_NET: "true" });
    // A dot goes out as a hyphen.
    await t.folders.create("notes-v2", MCP_ON);
    await t.folders.create("notes.v2", MCP_ON);
    const names = (await announcedEndpoints(t.config, t.folders, "nas")).map(
      (endpoint) => endpoint.name,
    );
    expect(names.sort()).toEqual([
      "MCP Ragdown on nas: notes-v2",
      "MCP Ragdown on nas: notes-v2 2",
    ]);
  });
});

describe("createLanAnnouncer", () => {
  /** An announcer that records the paths being announced instead of using multicast. */
  async function recorded(env: Record<string, string>) {
    const t = await setup({ SECURE_LOCAL_NET: "true", ...env });
    await t.folders.create("ops", MCP_ON);
    const announced = new Set<string | undefined>();
    const announcer = createLanAnnouncer(
      t.config,
      t.folders,
      async ({ path }: AdvertiseOptions) => {
        announced.add(path);
        return {
          stop: async () => {
            announced.delete(path);
          },
        };
      },
    );
    return { ...t, announcer, paths: () => [...announced].sort() };
  }

  it("announces nothing until the setting is on, and stops when it is turned off", async () => {
    const t = await recorded({});
    await t.announcer.sync();
    expect(t.paths()).toEqual([]);

    t.config.lanAdvertise = true;
    await t.announcer.sync();
    expect(t.paths()).toEqual(["/mcp/ops"]);

    t.config.lanAdvertise = false;
    await t.announcer.sync();
    expect(t.paths()).toEqual([]);
  });

  it("follows the folders and the root", async () => {
    const t = await recorded({ RAGDOWN_LAN_ADVERTISE: "true" });
    await t.folders.create("notes", { mcp: true });
    t.config.rootMcp = true;
    await t.announcer.sync();
    expect(t.paths()).toEqual(["/mcp", "/mcp/notes", "/mcp/ops"]);

    await t.folders.update("notes", { rename: "journal" });
    await t.folders.update("ops", { mcp: false });
    await t.announcer.sync();
    expect(t.paths()).toEqual(["/mcp", "/mcp/journal"]);
  });

  it("announces nothing once it is closed", async () => {
    const t = await recorded({ RAGDOWN_LAN_ADVERTISE: "true" });
    await t.announcer.sync();
    await t.announcer.close();
    expect(t.paths()).toEqual([]);
    await t.announcer.sync();
    expect(t.paths()).toEqual([]);
  });
});
