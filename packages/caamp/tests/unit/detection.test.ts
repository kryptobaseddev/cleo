import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../../src/types.js";

const mocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  readdirSync: vi.fn(),
  findOnPath: vi.fn(),
  getAllProviders: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: mocks.existsSync,
  readdirSync: mocks.readdirSync,
}));

vi.mock("@cleocode/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cleocode/paths")>()),
  findOnPath: mocks.findOnPath,
}));

vi.mock("../../src/core/registry/providers.js", () => ({
  getAllProviders: mocks.getAllProviders,
}));

import {
  detectAllProviders,
  detectProjectProvider,
  detectProjectProviders,
  detectProvider,
  getInstalledProviders,
  getPresentProviders,
  resetDetectionCache,
} from "../../src/core/registry/detection.js";

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: "test",
    toolName: "Test",
    vendor: "Test",
    agentFlag: "test",
    aliases: [],
    pathGlobal: "",
    pathProject: ".test",
    instructFile: "AGENTS.md",
    pathSkills: "",
    pathProjectSkills: "",
    detection: { methods: ["binary"], binary: "test-bin" },
    priority: "medium",
    status: "active",
    agentSkillsCompatible: false,
    capabilities: {
      mcp: {
        configKey: "mcpServers",
        configFormat: "json",
        configPathGlobal: "",
        configPathProject: null,
        supportedTransports: ["stdio"],
        supportsHeaders: false,
      },
      harness: null,
      skills: { agentsGlobalPath: null, agentsProjectPath: null, precedence: "vendor-only" },
      hooks: {
        supported: [],
        hookConfigPath: null,
        hookConfigPathProject: null,
        hookFormat: null,
        nativeEventCatalog: "canonical",
        canInjectSystemPrompt: false,
        canBlockTools: false,
      },
      spawn: {
        supportsSubagents: false,
        supportsProgrammaticSpawn: false,
        supportsInterAgentComms: false,
        supportsParallelSpawn: false,
        spawnMechanism: null,
        spawnCommand: null,
      },
    },
    ...overrides,
  };
}

describe("detection engine", () => {
  beforeEach(() => {
    mocks.existsSync.mockReset();
    mocks.findOnPath.mockReset();
    mocks.getAllProviders.mockReset();
    resetDetectionCache();
  });

  it("detects provider via binary", () => {
    mocks.findOnPath.mockReturnValue("/usr/bin/test-bin");

    const result = detectProvider(provider());
    expect(result.installed).toBe(true);
    expect(result.methods).toEqual(["binary"]);
  });

  it("detects provider via directory", () => {
    mocks.existsSync.mockReturnValue(true);

    const result = detectProvider(provider({
      detection: { methods: ["directory"], directories: ["/opt/test"] },
    }));

    expect(result.installed).toBe(true);
    expect(result.methods).toEqual(["directory"]);
  });

  it("returns not installed when checks fail", () => {
    mocks.findOnPath.mockReturnValue(null);

    const result = detectProvider(provider());
    expect(result.installed).toBe(false);
    expect(result.methods).toEqual([]);
  });

  it("detects project provider path", () => {
    mocks.existsSync.mockReturnValue(true);
    expect(detectProjectProvider(provider({ pathProject: ".claude" }), "/repo")).toBe(true);
  });

  it("detects all providers and installed providers", () => {
    mocks.findOnPath.mockImplementation((name: string) =>
      name === "installed" ? "/usr/bin/installed" : null,
    );

    const installed = provider({ id: "installed", detection: { methods: ["binary"], binary: "installed" } });
    const missing = provider({ id: "missing", detection: { methods: ["binary"], binary: "missing" } });
    mocks.getAllProviders.mockReturnValue([installed, missing]);

    const all = detectAllProviders();
    expect(all).toHaveLength(2);

    const onlyInstalled = getInstalledProviders();
    expect(onlyInstalled).toHaveLength(1);
    expect(onlyInstalled[0]?.id).toBe("installed");
  });

  it("counts only harnesses that are really there, not a folder left behind (T16507)", () => {
    const entry = (name: string, isDir = false) => ({
      name,
      isDirectory: () => isDir,
      isFile: () => !isDir,
    });
    const folders: Record<string, ReturnType<typeof entry>[]> = {
      "/leftover": [entry("state.json")],
      "/filled": [entry("AGENTS.md"), entry("skills", true), entry("agent", true)],
      "/filled/agent": [entry("skills", true)],
      "/used": [entry("AGENTS.md"), entry("sessions", true)],
      "/used/sessions": [entry("one.json")],
      "/shared": [entry("settings.json")],
    };
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockImplementation((dir: string) => folders[dir] ?? []);
    mocks.findOnPath.mockImplementation((name: string) => (name === "there" ? "/bin/there" : null));
    const both = (id: string, binary: string, dir: string) =>
      provider({ id, detection: { methods: ["binary", "directory"], binary, directories: [dir] } });
    const folderOnly = (id: string, dir: string) =>
      provider({ id, detection: { methods: ["directory"], directories: [dir] } });
    mocks.getAllProviders.mockReturnValue([
      both("program", "there", "/program"),
      both("uninstalled", "gone", "/leftover"),
      folderOnly("only-skills", "/filled"),
      folderOnly("extension", "/used"),
      both("owner", "gone", "/shared"),
      folderOnly("guest", "/shared"),
    ]);
    expect(getInstalledProviders()).toHaveLength(6);
    expect(getPresentProviders().map((p) => p.id)).toEqual(["program", "extension"]);
  });

  it("adds projectDetected in detectProjectProviders", () => {
    const p = provider({ id: "proj", pathProject: ".proj", detection: { methods: [] } });
    mocks.getAllProviders.mockReturnValue([p]);
    mocks.existsSync.mockReturnValue(true);

    const result = detectProjectProviders("/repo");
    expect(result).toHaveLength(1);
    expect(result[0]?.projectDetected).toBe(true);
  });

  it("caches detectAllProviders results by default", () => {
    mocks.findOnPath.mockReturnValue("/usr/bin/test-bin");
    const p = provider({ id: "cached", detection: { methods: ["binary"], binary: "cached-bin" } });
    mocks.getAllProviders.mockReturnValue([p]);

    const first = detectAllProviders();
    const second = detectAllProviders();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(mocks.findOnPath).toHaveBeenCalledTimes(1);
  });

  it("supports forceRefresh to bypass detection cache", () => {
    mocks.findOnPath.mockReturnValue("/usr/bin/test-bin");
    const p = provider({ id: "refresh", detection: { methods: ["binary"], binary: "refresh-bin" } });
    mocks.getAllProviders.mockReturnValue([p]);

    detectAllProviders();
    detectAllProviders({ forceRefresh: true });

    expect(mocks.findOnPath).toHaveBeenCalledTimes(2);
  });
});
