import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBase64Url } from "../src/transport/auth";
import { DEFAULT_STRINGS } from "../src/i18n";
import { DshTlsCaProvider } from "../src/transport/tls";
import { TEST_LEAF_CERT_PEM, TEST_LEAF_KEY_PEM, TEST_ROOT_CA_PEM } from "./fixtures/tlsCerts";

const state = vi.hoisted(() => ({
  notices: [] as string[],
  viewsRegistered: [] as string[],
  commandsAdded: [] as string[],
  ribbonIconsAdded: 0,
  settingTabsAdded: 0,
  domListeners: [] as Array<{ target: unknown; type: string; handler: () => void }>,
  leaves: [] as Array<{ view: unknown }>,
  savedData: [] as unknown[],
  saveDataOverride: null as ((data: unknown, record: () => void) => Promise<void>) | null,
  discoverOverride: null as ((opts?: { scan?: boolean; cookieFilePaths?: string[]; procNetTcpPaths?: string[] }) => Promise<string[]>) | null,
  hostLanguage: "zh",
  apiVersion187: true,
  overrideFiles: {} as Record<string, string>,
  statusBarTexts: [] as string[],
  ribbonAriaLabels: [] as string[],
  initialSettings: {
    dshUrl: "http://127.0.0.1:3080",
    inlineEditSessionId: "inline-s1",
  } as Record<string, unknown>,
  muxInstances: [] as Array<{
    baseUrl: string;
    stopped: boolean;
    started: number;
    serviceDownValue: boolean;
    onState?: (s: "connected" | "reconnecting") => void;
    onRefused?: () => void;
    rebindCalls: string[];
  }>,
}));

vi.mock("obsidian", () => {
  class Plugin {
    app = {
      vault: {
        adapter: {
          read: vi.fn(async (path: string) => {
            if (Object.prototype.hasOwnProperty.call(state.overrideFiles, path)) {
              return state.overrideFiles[path];
            }
            throw new Error("missing");
          }),
          write: vi.fn(async () => {}),
          getBasePath: () => "/vault",
        },
      },
      workspace: {
        getLeavesOfType: vi.fn(() => state.leaves),
        getRightLeaf: vi.fn(() => null),
        revealLeaf: vi.fn(async () => {}),
      },
    };
    manifest = { id: "dsh-obsidian", dir: ".obsidian/plugins/dsh-obsidian" };
    async loadData() {
      return { ...state.initialSettings };
    }
    async saveData(data: unknown) {
      const record = () => {
        state.savedData.push(JSON.parse(JSON.stringify(data)));
      };
      if (state.saveDataOverride) {
        await state.saveDataOverride(data, record);
        return;
      }
      record();
    }
    addStatusBarItem() {
      return {
        setText: vi.fn((text: string) => {
          state.statusBarTexts.push(text);
        }),
      };
    }
    registerView(type: string) {
      state.viewsRegistered.push(type);
    }
    addRibbonIcon(_icon: string, title: string) {
      state.ribbonIconsAdded += 1;
      state.ribbonAriaLabels.push(title);
      return {
        setAttribute: vi.fn((name: string, value: string) => {
          if (name === "aria-label") state.ribbonAriaLabels.push(value);
        }),
      };
    }
    addCommand(cmd: { id: string }) {
      state.commandsAdded.push(cmd.id);
    }
    addSettingTab() {
      state.settingTabsAdded += 1;
    }
    registerDomEvent(target: unknown, type: string, handler: () => void) {
      state.domListeners.push({ target, type, handler });
    }
  }
  class ItemView {}
  class PluginSettingTab {
    constructor(public app: unknown, _plugin: unknown) {}
    hide() {}
  }
  class Modal {}
  class FuzzySuggestModal {}
  class Setting {}
  class TFile {}
  class TFolder {}
  class Notice {
    constructor(msg?: string) {
      if (typeof msg === "string") state.notices.push(msg);
    }
  }
  const MarkdownRenderer = { render: vi.fn(async () => {}) };
  return {
    Plugin,
    ItemView,
    PluginSettingTab,
    Modal,
    FuzzySuggestModal,
    Setting,
    Notice,
    TFile,
    TFolder,
    MarkdownRenderer,
    getLanguage: () => state.hostLanguage,
    requireApiVersion: () => state.apiVersion187,
  };
});

vi.mock("../src/transport/muxStream", () => {
  class RemoteStreamError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
      this.name = "RemoteStreamError";
    }
  }
  class RemoteStreamCarrierError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "RemoteStreamCarrierError";
    }
  }
  class RemoteMuxTransport {
    stopped = false;
    started = 0;
    serviceDownValue = false;
    rebindCalls: string[] = [];
    onState?: (s: "connected" | "reconnecting") => void;
    onRefused?: () => void;

    constructor(
      public baseUrl: string,
      opts: { onState?: (s: "connected" | "reconnecting") => void; onRefused?: () => void } = {}
    ) {
      this.onState = opts.onState;
      this.onRefused = opts.onRefused;
      state.muxInstances.push(this);
    }
    get serviceDown(): boolean {
      return this.serviceDownValue;
    }
    start(): void {
      this.stopped = false;
      this.started += 1;
      this.onState?.("reconnecting");
    }
    stop(): void {
      this.stopped = true;
    }
    rebindBaseUrl(url: string): void {
      this.baseUrl = url;
      this.serviceDownValue = false;
      this.rebindCalls.push(url);
    }
    open(ep: string, args: unknown, signal?: AbortSignal): AsyncIterable<unknown> {
      return {
        async *[Symbol.asyncIterator]() {
          if (ep === "session/follow") {
            const req = (args as { request?: { address?: { sessionId?: string } } })?.request;
            const sessionId = req?.address?.sessionId ?? "s1";
            yield {
              type: "snapshot",
              header: { version: 1, id: sessionId, createdAt: 1 },
              cursor: 0,
              records: [],
              hasMore: false,
              projections: { asOfSeq: 1, values: { title: `会话 ${sessionId}` } },
            };
          }
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      };
    }
  }
  return { RemoteMuxTransport, RemoteStreamError, RemoteStreamCarrierError };
});

vi.mock("../src/core/diagnose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/diagnose")>();
  return {
    ...actual,
    discoverDshUrls: (opts?: Parameters<typeof actual.discoverDshUrls>[0]) =>
      state.discoverOverride ? state.discoverOverride(opts) : actual.discoverDshUrls(opts),
  };
});

import DshPlugin from "../src/main";
import { REFIND_FAILURES, REFIND_MAX_MISSES } from "../src/core/refind";
import { SessionManager } from "../src/core/sessionManager";
import { DshChatView } from "../src/ui/chatView";
import { DshSettingTab } from "../src/ui/settingsTab";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("DshPlugin 生命周期、非阻塞启动、热切换、切窗自愈与后台提醒", () => {
  let refreshSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    state.notices.length = 0;
    state.viewsRegistered.length = 0;
    state.commandsAdded.length = 0;
    state.ribbonIconsAdded = 0;
    state.settingTabsAdded = 0;
    state.domListeners.length = 0;
    state.leaves = [];
    state.savedData.length = 0;
    state.saveDataOverride = null;
    state.discoverOverride = null;
    state.hostLanguage = "zh";
    state.apiVersion187 = true;
    state.overrideFiles = {};
    state.statusBarTexts.length = 0;
    state.ribbonAriaLabels.length = 0;
    state.muxInstances.length = 0;
    state.initialSettings = { dshUrl: "http://127.0.0.1:3080", inlineEditSessionId: "inline-s1" };
    refreshSpy = vi.spyOn(SessionManager.prototype, "refresh").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("onload 非阻塞：探测挂起时仍立即注册视图/命令/设置页并在后台热切到新端口", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    let resolveProbe!: (ok: boolean) => void;
    vi.spyOn(plugin, "probeDshUrl").mockImplementation(
      () => new Promise<boolean>((resolve) => (resolveProbe = resolve))
    );
    const findSpy = vi.spyOn(plugin, "findWorkingDshUrl").mockResolvedValue("http://127.0.0.1:53123");

    await plugin.onload();

    // onload 必须立刻完成注册，绝不等待网络探测
    expect(state.viewsRegistered).toEqual(["dsh-chat"]);
    expect(state.commandsAdded).toEqual(["open-panel", "new-session", "inline-edit"]);
    expect(state.ribbonIconsAdded).toBe(1);
    expect(state.settingTabsAdded).toBe(1);
    expect(plugin.runtime).toBeDefined();
    expect(typeof plugin.runtime.onConnectionChange).toBe("function");
    expect(typeof plugin.runtime.retryConnection).toBe("function");

    // 挂钩 resetCapabilities 观测
    const resetCapSpy = vi.spyOn(plugin.runtime.manager, "resetCapabilities");
    const connChanges: number[] = [];
    const unsub = plugin.runtime.onConnectionChange(() => connChanges.push(connChanges.length + 1));

    resolveProbe(false);
    await flush();
    await flush();

    expect(findSpy).toHaveBeenCalledWith("http://127.0.0.1:3080", true);
    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:53123");
    expect(state.muxInstances[0].rebindCalls).toEqual(["http://127.0.0.1:53123"]);
    expect(resetCapSpy).toHaveBeenCalledTimes(1);
    expect(connChanges.length).toBeGreaterThanOrEqual(1);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(state.notices.at(-1)).toContain("53123");

    unsub();
    plugin.onunload();
  });

  it("onunload 后设置 disposed 守卫且彻底清理全部监听器", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    let resolveProbe!: (ok: boolean) => void;
    vi.spyOn(plugin, "probeDshUrl").mockImplementation(
      () => new Promise<boolean>((resolve) => (resolveProbe = resolve))
    );
    const applySpy = vi.spyOn(plugin, "applyBaseUrl");
    const connListener = vi.fn();

    await plugin.onload();
    plugin.runtime.onConnectionChange(connListener);

    // 卸载后再完成异步探测：不得触发热切换
    plugin.onunload();
    resolveProbe(false);
    await flush();
    expect(applySpy).not.toHaveBeenCalled();

    // 卸载后 approvals / store 变更与 onConnectionChange 不得再触达监听器
    plugin.runtime.approvals.ingest({
      type: "waterfall",
      eventId: "e-after-unload",
      event: "approval/request",
      agentId: "s1",
      request: { toolName: "bash" },
    });
    expect(state.notices).toHaveLength(0);
    state.muxInstances[0].onState?.("connected");
    expect(connListener).not.toHaveBeenCalled();
  });

  it("onState 与 onRefused 均通知 onConnectionChange；retryConnection 优先探当前地址并回退发现", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    const probeSpy = vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
    const findSpy = vi.spyOn(plugin, "findWorkingDshUrl").mockResolvedValue("http://127.0.0.1:54444");

    await plugin.onload();
    await flush();
    const mux = state.muxInstances[0];

    let events = 0;
    plugin.runtime.onConnectionChange(() => (events += 1));

    mux.serviceDownValue = true;
    mux.onRefused?.();
    expect(events).toBe(1);
    mux.onState?.("connected");
    expect(events).toBe(2);

    // 情况 1：断开后当前地址恢复可达 -> 不扫描，直接 mux.start + refresh，返回 true
    mux.onState?.("reconnecting");
    const startBefore = mux.started;
    await expect(plugin.runtime.retryConnection()).resolves.toBe(true);
    expect(mux.started).toBe(startBefore + 1);
    expect(findSpy).not.toHaveBeenCalled();

    // 情况 2：当前地址不可达且探测到新端口 -> applyBaseUrl 热切，返回 true
    probeSpy.mockResolvedValue(false);
    await expect(plugin.runtime.retryConnection()).resolves.toBe(true);
    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:54444");

    // 情况 3：全不可达 -> 返回 false
    findSpy.mockResolvedValue(null);
    await expect(plugin.runtime.retryConnection()).resolves.toBe(false);

    plugin.onunload();
  });

  it("window focus 分级节流（5s 轻量 / 30s 扫描），不重置后台退避档位也不引发二次扫描，仅在未连接时触发", async () => {
    const baseNow = Date.now();
    let nowMs = baseNow;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);
    const findSpy = vi.spyOn(plugin, "findWorkingDshUrl").mockResolvedValue(null);

    await plugin.onload();
    await flush();
    findSpy.mockClear();

    const mux = state.muxInstances[0];
    // 模拟已进入冷却（givenUp=true）
    for (let i = 0; i < REFIND_FAILURES + REFIND_MAX_MISSES * 3; i++) {
      mux.onRefused?.();
    }
    await flush();
    findSpy.mockClear();

    const focusListener = state.domListeners.find((d) => d.type === "focus");
    expect(focusListener).toBeDefined();

    // 若已连接，focus 不应触发发现
    mux.onState?.("connected");
    nowMs = baseNow + 10_000;
    focusListener?.handler();
    await flush();
    expect(findSpy).not.toHaveBeenCalled();

    // 断开后推进到二档退避冷却（givenUp=true，cooldownLevel=1，阈值 8 次失败）
    mux.onState?.("reconnecting");
    // 1..3(miss1), 4(miss2→givenUp@level0), 5..7(3次冷却解锁→level1), 8(miss1), 9(miss2→givenUp@level1)
    for (let i = 0; i < 9; i++) {
      mux.onRefused?.();
      await flush();
    }
    findSpy.mockClear();

    // 10s 时切窗仅做单次 Stage 1 轻量发现（allowScan=false）
    nowMs = baseNow + 10_000;
    focusListener?.handler();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(findSpy).toHaveBeenLastCalledWith("http://127.0.0.1:3080", false);

    // 切窗后连续 4 次 onRefused 仍不触发扫描（证明既没立刻双扫，也没把二档退避清零回 3 次阈值）
    for (let i = 0; i < 4; i++) {
      mux.onRefused?.();
      await flush();
    }
    expect(findSpy).toHaveBeenCalledTimes(1);

    // 5s 节流窗内再次 focus 不重复触发
    nowMs = baseNow + 12_000;
    focusListener?.handler();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(1);

    // 超过 5s 但不足 30s：仍只走 Stage 1（allowScan=false）
    nowMs = baseNow + 15_500;
    focusListener?.handler();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(2);
    expect(findSpy).toHaveBeenLastCalledWith("http://127.0.0.1:3080", false);

    // 超过 30s 扫描节流窗：放行一次全段扫描（allowScan=true），且后续 onRefused 仍不立刻补扫
    nowMs = baseNow + 31_000;
    focusListener?.handler();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(3);
    expect(findSpy).toHaveBeenLastCalledWith("http://127.0.0.1:3080", true);
    mux.onRefused?.();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(3);

    plugin.onunload();
  });

  it("面板不可见时对每条新审批/提问只发一次全局 Notice，面板可见时不重复发且保护当前/内联会话不被 LRU 淘汰", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);

    await plugin.onload();
    await flush();

    // 1. 内联编辑会话受保护（不被 LRU 淘汰）
    const store = plugin.runtime.store;
    store.applyProjection("inline-s1", "title", "内联", 1);
    for (let i = 0; i < 40; i++) {
      store.applyProjection(`bg-${i}`, "title", `会话 ${i}`, 1);
    }
    expect(store.getView("inline-s1")?.title).toBe("内联");

    // 2. 无可见 DshChatView：审批与提问各发一次 Notice，同一 eventId 不重复
    state.leaves = [];
    plugin.runtime.approvals.ingest({
      type: "waterfall",
      eventId: "a1",
      event: "approval/request",
      agentId: "s1",
      request: { toolName: "bash" },
    });
    plugin.runtime.approvals.ingest({
      type: "waterfall",
      eventId: "a1",
      event: "approval/request",
      agentId: "s1",
      request: { toolName: "bash" },
    });
    plugin.runtime.approvals.ingest({
      type: "waterfall",
      eventId: "q1",
      event: "user-questions/request",
      agentId: "s1",
      request: { questions: [] },
    });
    expect(state.notices).toHaveLength(2);
    expect(state.notices[0]).toContain("bash");

    // 3. 有可见 DshChatView（isPanelVisible() === true）：新审批不弹全局 Notice
    state.leaves = [{ view: { isPanelVisible: () => true } }];
    plugin.runtime.approvals.ingest({
      type: "waterfall",
      eventId: "a2",
      event: "approval/request",
      agentId: "s1",
      request: { toolName: "read_file" },
    });
    expect(state.notices).toHaveLength(2);

    // 4. 叶子存在但被隐藏（isPanelVisible() === false）：新审批触发 Notice
    state.leaves = [{ view: { isPanelVisible: () => false } }];
    plugin.runtime.approvals.ingest({
      type: "waterfall",
      eventId: "a3",
      event: "approval/request",
      agentId: "s1",
      request: { toolName: "write_file" },
    });
    expect(state.notices.at(-1)).toContain("write_file");

    plugin.onunload();
  });

  it("openSession 完成后立即将 currentId 写入受保护集合，>32 条后台 baseline 投影不会驱逐当前会话", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);

    await plugin.onload();
    await flush();

    await plugin.runtime.manager.openSession("opened-s1");
    expect(plugin.runtime.store.getView("opened-s1")?.title).toBe("会话 opened-s1");

    // 紧接着到达包含 >32 个后台会话的 baseline 投影：currentId 必须受保护而不被 LRU 驱逐
    const projections: Record<string, { asOfSeq: number; values: Record<string, unknown> }> = {};
    for (let i = 0; i < 40; i++) {
      projections[`bg-base-${i}`] = { asOfSeq: 1, values: { title: `后台 ${i}` } };
    }
    plugin.runtime.store.applyControlFrame({
      type: "baseline",
      value: { projections },
    });

    expect(plugin.runtime.store.getView("opened-s1")?.title).toBe("会话 opened-s1");
    plugin.onunload();
  });

  it("retryConnection 扫描期间若连接已恢复或后台已切换地址，不重复调用 applyBaseUrl", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);

    let resolveScan1!: (url: string | null) => void;
    const findSpy = vi
      .spyOn(plugin, "findWorkingDshUrl")
      .mockImplementationOnce(() => new Promise<string | null>((r) => (resolveScan1 = r)));

    await plugin.onload();
    // 让 bootstrapConnection 停在第一次 findWorkingDshUrl 之前：用新一次 retryConnection 测并发换址
    resolveScan1(null);
    await flush();

    // 场景 A：retryConnection 扫描中，后台已完成热切到 53111
    let resolveRetryScanA!: (url: string | null) => void;
    findSpy.mockImplementationOnce(() => new Promise<string | null>((r) => (resolveRetryScanA = r)));
    const applySpy = vi.spyOn(plugin, "applyBaseUrl");

    const retryA = plugin.runtime.retryConnection();
    await flush();
    await plugin.applyBaseUrl("http://127.0.0.1:53111", plugin.runtime.i18n, { notify: false });
    applySpy.mockClear();

    resolveRetryScanA("http://127.0.0.1:54444");
    await expect(retryA).resolves.toBe(true);
    expect(applySpy).not.toHaveBeenCalled();
    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:53111");

    // 场景 B：retryConnection 扫描中，mux 已在当前地址连上
    let resolveRetryScanB!: (url: string | null) => void;
    findSpy.mockImplementationOnce(() => new Promise<string | null>((r) => (resolveRetryScanB = r)));
    const retryB = plugin.runtime.retryConnection();
    await flush();
    state.muxInstances[0].onState?.("connected");

    resolveRetryScanB("http://127.0.0.1:54444");
    await expect(retryB).resolves.toBe(true);
    expect(applySpy).not.toHaveBeenCalled();

    plugin.onunload();
  });

  it("findWorkingDshUrl 两阶段发现：Stage 1 中快速发现的动态端口优先于 19387/3080 静态兜底，且命中时不触发 L3 扫描", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    // 同时开着 dsh web (3080) 与桌面版动态端口 (56516)，设置里是已过期的桌面端口 51111
    state.initialSettings = { dshUrl: "http://127.0.0.1:51111", inlineEditSessionId: "inline-s1" };
    vi.spyOn(plugin, "probeDshUrl").mockImplementation(
      async (url) => url === "http://127.0.0.1:3080" || url === "http://127.0.0.1:56516"
    );
    const discoverCalls: Array<Record<string, unknown> | undefined> = [];
    state.discoverOverride = async (opts) => {
      discoverCalls.push(opts as Record<string, unknown> | undefined);
      return opts?.scan === false ? ["http://127.0.0.1:56516"] : [];
    };

    await plugin.onload();
    await flush();
    discoverCalls.length = 0;

    const found = await plugin.findWorkingDshUrl("http://127.0.0.1:51111", true);
    expect(found).toBe("http://127.0.0.1:56516");
    expect(discoverCalls.every((c) => c?.scan === false)).toBe(true);
    expect(discoverCalls.some((c) => c?.scan === true)).toBe(false);

    // 无动态发现时仍由静态候选 19387 兜底，且不触发 L3 扫描
    state.discoverOverride = async (opts) => {
      discoverCalls.push(opts as Record<string, unknown> | undefined);
      return [];
    };
    vi.spyOn(plugin, "probeDshUrl").mockImplementation(async (url) => url === "http://127.0.0.1:19387");
    expect(await plugin.findWorkingDshUrl("http://127.0.0.1:3080", true)).toBe("http://127.0.0.1:19387");
    expect(discoverCalls.some((c) => c?.scan === true)).toBe(false);

    plugin.onunload();
  });

  it("findWorkingDshUrl 两阶段发现与 tryRefindDshUrl：Stage 1 返回陈旧 0.2.1 死端口时，Stage 2 仍跳过 Cookie/proc 扫描并命中 0.2.2 真实端口", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    const probedUrls: string[] = [];
    vi.spyOn(plugin, "probeDshUrl").mockImplementation(async (url) => {
      probedUrls.push(url);
      return url === "http://127.0.0.1:56516";
    });
    const discoverCalls: Array<Record<string, unknown> | undefined> = [];
    state.discoverOverride = async (opts) => {
      discoverCalls.push(opts as Record<string, unknown> | undefined);
      if (opts?.scan === false) return ["http://127.0.0.1:51111"]; // 陈旧 0.2.1 Cookie 死端口
      return ["http://127.0.0.1:51111", "http://127.0.0.1:19387", "http://127.0.0.1:56516"];
    };

    await plugin.onload();
    await flush();

    // bootstrapConnection 应已穿过陈旧 Cookie 死端口找到 56516
    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:56516");
    expect(discoverCalls).toEqual([
      { scan: false },
      { cookieFilePaths: [], procNetTcpPaths: [], scan: true },
    ]);

    // 复测 tryRefindDshUrl：断开后连续拒绝触发自愈，同样应经过 Stage 2 切到新端口
    discoverCalls.length = 0;
    probedUrls.length = 0;
    vi.spyOn(plugin, "probeDshUrl").mockImplementation(async (url) => {
      probedUrls.push(url);
      return url === "http://127.0.0.1:57777";
    });
    state.discoverOverride = async (opts) => {
      discoverCalls.push(opts as Record<string, unknown> | undefined);
      if (opts?.scan === false) return ["http://127.0.0.1:51111"];
      return ["http://127.0.0.1:51111", "http://127.0.0.1:19387", "http://127.0.0.1:57777"];
    };

    const mux = state.muxInstances[0];
    for (let i = 0; i < REFIND_FAILURES; i++) {
      mux.onRefused?.();
    }
    await flush();
    await flush();

    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:57777");
    expect(discoverCalls).toEqual([
      { scan: false },
      { cookieFilePaths: [], procNetTcpPaths: [], scan: true },
    ]);
    // Stage 2 不重复探测 Stage 1 已探过的 51111 与 19387
    expect(probedUrls.filter((u) => u === "http://127.0.0.1:51111")).toHaveLength(1);
    expect(probedUrls.filter((u) => u === "http://127.0.0.1:19387")).toHaveLength(1);

    plugin.onunload();
  });

  it("onload 初始化 lastFocusRefindAt，刚启动 5s 内的 window focus 不会重复触发并行端口扫描", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);

    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);
    const findSpy = vi.spyOn(plugin, "findWorkingDshUrl").mockResolvedValue(null);

    await plugin.onload();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(1); // 仅 bootstrapConnection 调用一次

    // 启动后 200ms 发生 window focus：应在节流窗内被拦住
    vi.spyOn(Date, "now").mockReturnValue(now + 200);
    const focusListener = state.domListeners.find((d) => d.type === "focus");
    focusListener?.handler();
    await flush();
    expect(findSpy).toHaveBeenCalledTimes(1);

    plugin.onunload();
  });

  it("applyBaseUrl 在 settings.save() 挂起期间被卸载时，不再发通知或刷新会话列表", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
    await plugin.onload();
    await flush();

    let resolveSave!: () => void;
    vi.spyOn(plugin.settings, "save").mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveSave = resolve))
    );
    const connListener = vi.fn();
    plugin.runtime.onConnectionChange(connListener);
    refreshSpy.mockClear();
    state.notices.length = 0;

    const applyPromise = plugin.applyBaseUrl("http://127.0.0.1:53999", plugin.runtime.i18n, {
      notify: true,
      previous: "http://127.0.0.1:3080",
    });
    plugin.onunload();
    resolveSave();
    await applyPromise;

    expect(connListener).not.toHaveBeenCalled();
    expect(state.notices).toHaveLength(0);
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("activateView 在 revealLeaf 后触发 DshChatView.maybeShowNextApproval()", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
    await plugin.onload();
    await flush();

    const fakeChatView = Object.create(DshChatView.prototype) as DshChatView;
    const checkSpy = vi.fn();
    fakeChatView.maybeShowNextApproval = checkSpy;
    state.leaves = [{ view: fakeChatView }];

    await plugin.activateView();
    expect(checkSpy).toHaveBeenCalledTimes(1);

    plugin.onunload();
  });

  it("Obsidian < 1.8.7 无 getLanguage 时回退读取 window.localStorage.language（缺键默认英文），且设置页手动语言覆盖宿主语言", async () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    let storedLanguage: string | null = null;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem: (key: string) => (key === "language" ? storedLanguage : null),
        },
      },
    });
    try {
      state.apiVersion187 = false;
      state.hostLanguage = "zh"; // <1.8.7 分支不得调用它

      // 场景 1：老版 Obsidian 从未改过语言（localStorage 无 language 键）→ 宿主默认英文，插件应显示英文
      storedLanguage = null;
      const pluginDefaultEn = new DshPlugin(null as never, null as never);
      vi.spyOn(pluginDefaultEn, "probeDshUrl").mockResolvedValue(true);
      await pluginDefaultEn.onload();
      expect(pluginDefaultEn.runtime.i18n.lang).toBe("en");
      pluginDefaultEn.onunload();

      // 场景 2：老版 Obsidian 显式切过中文（localStorage.language === "zh"）→ 显示中文
      storedLanguage = "zh";
      const pluginStoredZh = new DshPlugin(null as never, null as never);
      vi.spyOn(pluginStoredZh, "probeDshUrl").mockResolvedValue(true);
      await pluginStoredZh.onload();
      expect(pluginStoredZh.runtime.i18n.lang).toBe("zh");
      pluginStoredZh.onunload();

      // 场景 3：若用户手动锁定 zh，即使宿主是默认英文也显示 zh
      storedLanguage = null;
      state.initialSettings = { dshUrl: "http://127.0.0.1:3080", language: "zh" };
      const pluginZh = new DshPlugin(null as never, null as never);
      vi.spyOn(pluginZh, "probeDshUrl").mockResolvedValue(true);
      await pluginZh.onload();
      expect(pluginZh.runtime.i18n.lang).toBe("zh");
      pluginZh.onunload();
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: origWindow,
      });
    }
  });

  it("reloadLanguage 原地替换 runtime.i18n、刷新状态栏、ribbon 提示与打开的聊天视图，有外部覆盖文件时弹提示", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
    await plugin.onload();
    await flush();

    state.muxInstances[0].onState?.("connected");
    expect(state.statusBarTexts.at(-1)).toBe("DSH 已连接");
    expect(state.ribbonAriaLabels.at(-1)).toBe("打开 DSH 面板");

    const refreshLanguage = vi.fn();
    state.leaves = [{ view: { refreshLanguage } }];

    plugin.settings.values.language = "en";
    await plugin.reloadLanguage();
    expect(plugin.runtime.i18n.lang).toBe("en");
    expect(state.statusBarTexts.at(-1)).toBe("DSH connected");
    expect(state.ribbonAriaLabels.at(-1)).toBe("Open DSH panel");
    expect(refreshLanguage).toHaveBeenCalledTimes(1);
    expect(state.notices).toHaveLength(0);

    // 存在外部覆盖文件时切换语言给出一次性提示，告知该文件优先生效
    state.overrideFiles = { "dsh-bridge.i18n.json": JSON.stringify({ "main.statusConnected": "Custom Connected" }) };
    plugin.settings.values.language = "zh";
    await plugin.reloadLanguage();
    expect(plugin.runtime.i18n.overrideSource).toBe("dsh-bridge.i18n.json");
    expect(state.statusBarTexts.at(-1)).toBe("Custom Connected");
    expect(state.notices.at(-1)).toContain("dsh-bridge.i18n.json");

    plugin.onunload();
  });

  it("按地址复用 DshCookieAuth：启动探测与换端口热切共享同一登录 Cookie，不额外登记幽灵设备", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-auth-"));
    const credsPath = join(dir, ".credentials.yaml");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      [
        "records:",
        "  client-connection/browser-session:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        `      secret: ${secretB64}`,
        "",
      ].join("\n")
    );

    const makeRpcServer = async () => {
      const cookies: string[] = [];
      const srv = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          cookies.push(String(req.headers.cookie ?? ""));
          const parsed = JSON.parse(body) as { rpcId: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "server-response",
              rpcId: parsed.rpcId,
              result: { ok: true, value: { items: [] } },
            })
          );
        });
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const port = (srv.address() as { port: number }).port;
      return { srv, url: `http://127.0.0.1:${port}`, cookies };
    };

    const serverA = await makeRpcServer();
    const serverB = await makeRpcServer();
    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = { dshUrl: serverA.url, dshCredentialsPath: credsPath };
      await plugin.onload();
      // 等待后台 bootstrapConnection 的 probeDshUrl 完成，再经正式 runtime.client 发一次 RPC
      await vi.waitFor(() => expect(serverA.cookies.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      expect((await plugin.runtime.client.list()).ok).toBe(true);
      expect(serverA.cookies.length).toBeGreaterThanOrEqual(2);
      // onload 的正式客户端与 bootstrapConnection 的 probeDshUrl 必须发送完全同一枚 Cookie
      expect(new Set(serverA.cookies).size).toBe(1);

      // 探测新地址 B 后再 applyBaseUrl 切过去：探测与正式客户端必须复用同一 DshCookieAuth（同一枚 Cookie）
      expect(await plugin.probeDshUrl(serverB.url)).toBe(true);
      await plugin.applyBaseUrl(serverB.url, plugin.runtime.i18n);
      expect((await plugin.runtime.client.list()).ok).toBe(true);
      expect(serverB.cookies.length).toBeGreaterThanOrEqual(2);
      expect(new Set(serverB.cookies).size).toBe(1);
    } finally {
      plugin.onunload();
      await new Promise<void>((r) => serverA.srv.close(() => r()));
      await new Promise<void>((r) => serverB.srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncConnectionConfig 热同步 dshUrl/dshCaCertPath，并在从远端切回回环时重新启用自动发现", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-sync-"));
    const credsPath = join(dir, ".credentials.yaml");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      [
        "records:",
        "  client-connection/browser-session:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        `      secret: ${secretB64}`,
        "",
      ].join("\n")
    );

    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = { dshUrl: "https://100.64.0.10:3080", dshCredentialsPath: credsPath };
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);
      await plugin.onload();
      await flush();

      const mux = state.muxInstances[0];
      // 非回环失败会置 givenUp，避免扫描本机
      const findSpy = vi.spyOn(plugin, "findWorkingDshUrl").mockResolvedValue(null);
      for (let i = 0; i < REFIND_FAILURES; i++) mux.onRefused?.();
      await flush();
      expect(findSpy).not.toHaveBeenCalled();

      // 配置未变化时 syncConnectionConfig 必须是 no-op
      const rebindBefore = mux.rebindCalls.length;
      await plugin.syncConnectionConfig();
      expect(mux.rebindCalls).toHaveLength(rebindBefore);

      // 在设置里改回本机回环地址与 CA 路径后调用 syncConnectionConfig：热切并重置 refind 状态
      plugin.settings.values.dshUrl = "http://127.0.0.1:3099/";
      plugin.settings.values.dshCaCertPath = join(dir, "rootCA.pem");
      await plugin.syncConnectionConfig();
      expect(mux.rebindCalls.at(-1)).toBe("http://127.0.0.1:3099");

      for (let i = 0; i < REFIND_FAILURES; i++) mux.onRefused?.();
      await flush();
      expect(findSpy).toHaveBeenCalledWith("http://127.0.0.1:3099", true);
    } finally {
      plugin.onunload();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probeDshUrl 使用当前 tlsProvider 验证自定义 CA 的 HTTPS 服务", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-https-probe-"));
    const credsPath = join(dir, ".credentials.yaml");
    const caPath = join(dir, "rootCA.pem");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      [
        "records:",
        "  client-connection/browser-session:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        `      secret: ${secretB64}`,
        "",
      ].join("\n")
    );
    writeFileSync(caPath, TEST_ROOT_CA_PEM, "utf8");

    const srv = createHttpsServer({ cert: TEST_LEAF_CERT_PEM, key: TEST_LEAF_KEY_PEM }, (req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "server-response",
            rpcId: parsed.rpcId,
            result: { ok: true, value: { items: [] } },
          })
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const httpsPort = (srv.address() as { port: number }).port;
    const httpsUrl = `https://127.0.0.1:${httpsPort}`;

    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = { dshUrl: httpsUrl, dshCredentialsPath: credsPath, dshCaCertPath: "" };
      await plugin.onload();
      await flush();

      expect(await plugin.probeDshUrl(httpsUrl)).toBe(false);

      plugin.settings.values.dshCaCertPath = caPath;
      await plugin.syncConnectionConfig();
      expect(await plugin.probeDshUrl(httpsUrl)).toBe(true);
    } finally {
      plugin.onunload();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("手动配置 https:// 回环地址失败时绝不降级切换到本机 http:// 服务", async () => {
    const baseNow = Date.now();
    let nowMs = baseNow;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const httpSrv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId, result: { ok: true, value: { items: [] } } }));
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const httpPort = (httpSrv.address() as { port: number }).port;
    const localHttpUrl = `http://127.0.0.1:${httpPort}`;

    const dir = mkdtempSync(join(tmpdir(), "dsh-main-no-http-downgrade-"));
    const credsPath = join(dir, ".credentials.yaml");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      [
        "records:",
        "  client-connection/browser-session:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        `      secret: ${secretB64}`,
        "",
      ].join("\n")
    );

    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.discoverOverride = async () => [localHttpUrl];
      state.initialSettings = { dshUrl: "https://127.0.0.1:49443", dshCredentialsPath: credsPath };

      await plugin.onload();
      await flush();
      await flush();

      const mux = state.muxInstances[0];
      expect(plugin.settings.values.dshUrl).toBe("https://127.0.0.1:49443");
      expect(mux.rebindCalls).toEqual([]);

      for (let i = 0; i < REFIND_FAILURES; i++) mux.onRefused?.();
      await flush();
      expect(plugin.settings.values.dshUrl).toBe("https://127.0.0.1:49443");
      expect(mux.rebindCalls).toEqual([]);

      const focusListener = state.domListeners.find((d) => d.type === "focus");
      nowMs = baseNow + 35_000;
      focusListener?.handler();
      await flush();
      expect(plugin.settings.values.dshUrl).toBe("https://127.0.0.1:49443");

      await expect(plugin.runtime.retryConnection()).resolves.toBe(false);
      expect(plugin.settings.values.dshUrl).toBe("https://127.0.0.1:49443");
      expect(mux.rebindCalls).toEqual([]);
    } finally {
      plugin.onunload();
      await new Promise<void>((r) => httpSrv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("地址改为非法格式（缺协议或带 query）时立即停用旧连接并阻止重连旧服务；改回合法地址后恢复", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-invalid-url-"));
    const credsPath = join(dir, ".credentials.yaml");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      [
        "records:",
        "  client-connection/browser-session:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        `      secret: ${secretB64}`,
        "",
      ].join("\n")
    );

    const makeRpcServer = async () => {
      let count = 0;
      const srv = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          count += 1;
          const parsed = JSON.parse(body) as { rpcId: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId, result: { ok: true, value: { items: [] } } }));
        });
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      return { srv, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, getCount: () => count };
    };

    const serverA = await makeRpcServer();
    const serverB = await makeRpcServer();
    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = { dshUrl: serverA.url, dshCredentialsPath: credsPath };
      await plugin.onload();
      await vi.waitFor(() => expect(serverA.getCount()).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      const mux = state.muxInstances[0];
      expect(mux.stopped).toBe(false);

      // 改为非法 URL（缺协议或带 query）并触发 retryConnection
      const countBeforeInvalid = serverA.getCount();
      plugin.settings.values.dshUrl = "100.64.0.10:3080";
      await expect(plugin.runtime.retryConnection()).resolves.toBe(false);
      expect(mux.stopped).toBe(true);
      expect(serverA.getCount()).toBe(countBeforeInvalid);
      expect(state.notices.at(-1)).toContain("DSH 地址解析不了");
      await expect(plugin.runtime.client.list()).rejects.toMatchObject({
        name: "DshAuthError",
        code: "auth/base-url-invalid",
      });
      expect(serverA.getCount()).toBe(countBeforeInvalid);

      // query 同样判定非法且不打回旧服务
      plugin.settings.values.dshUrl = `${serverA.url}?x=1`;
      await expect(plugin.runtime.retryConnection()).resolves.toBe(false);
      expect(mux.stopped).toBe(true);
      expect(serverA.getCount()).toBe(countBeforeInvalid);

      // 改回合法的新服务 B：重启 mux 并连接到新服务
      plugin.settings.values.dshUrl = serverB.url;
      await expect(plugin.runtime.retryConnection()).resolves.toBe(true);
      expect(mux.stopped).toBe(false);
      expect(serverB.getCount()).toBeGreaterThanOrEqual(1);
      expect(serverA.getCount()).toBe(countBeforeInvalid);
    } finally {
      plugin.onunload();
      await new Promise<void>((r) => serverA.srv.close(() => r()));
      await new Promise<void>((r) => serverB.srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bootstrapConnection 发现期间若用户在设置内存改写为 HTTPS，不覆写新配置（即使尚未触发 hide）", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);
    let resolveDiscovery!: (url: string | null) => void;
    let discoveryEntered!: () => void;
    const discoveryEnteredPromise = new Promise<void>((r) => (discoveryEntered = r));
    vi.spyOn(plugin, "findWorkingDshUrl").mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          discoveryEntered();
          resolveDiscovery = resolve;
        })
    );
    const applySpy = vi.spyOn(plugin, "applyBaseUrl");

    await plugin.onload();
    await discoveryEnteredPromise;

    // 模拟用户在设置页刚输入新地址、尚未关闭面板调用 syncConnectionConfig
    plugin.settings.values.dshUrl = "https://100.64.0.10:8443";
    resolveDiscovery("http://127.0.0.1:56516");
    await flush();
    await flush();

    expect(applySpy).not.toHaveBeenCalled();
    expect(plugin.settings.values.dshUrl).toBe("https://100.64.0.10:8443");
    plugin.onunload();
  });

  it("tryRefindDshUrl / tryFocusRefindDshUrl / retryConnection 发现期间若修改凭据/CA/非法地址，一律丢弃过期结果", async () => {
    const baseNow = Date.now();
    let nowMs = baseNow;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const plugin = new DshPlugin(null as never, null as never);
    vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);
    let resolveDiscovery!: (url: string | null) => void;
    let discoveryEntered!: () => void;
    vi.spyOn(plugin, "findWorkingDshUrl").mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          discoveryEntered();
          resolveDiscovery = resolve;
        })
    );
    const applySpy = vi.spyOn(plugin, "applyBaseUrl");

    // 1) 让 bootstrap 先快速结束
    let entered = new Promise<void>((r) => (discoveryEntered = r));
    await plugin.onload();
    await entered;
    resolveDiscovery(null);
    await flush();

    // 2) tryRefindDshUrl 发现期间修改 dshCaCertPath
    entered = new Promise<void>((r) => (discoveryEntered = r));
    const mux = state.muxInstances[0];
    for (let i = 0; i < REFIND_FAILURES; i++) mux.onRefused?.();
    await entered;
    plugin.settings.values.dshCaCertPath = "/tmp/custom-ca.pem";
    resolveDiscovery("http://127.0.0.1:56516");
    await flush();
    await flush();
    expect(applySpy).not.toHaveBeenCalled();

    // 3) tryFocusRefindDshUrl 发现期间修改 dshCredentialsPath
    plugin.settings.values.dshCaCertPath = "";
    entered = new Promise<void>((r) => (discoveryEntered = r));
    nowMs = baseNow + 10_000;
    state.domListeners.find((d) => d.type === "focus")?.handler();
    await entered;
    plugin.settings.values.dshCredentialsPath = "/tmp/other-creds.yaml";
    resolveDiscovery("http://127.0.0.1:56516");
    await flush();
    await flush();
    expect(applySpy).not.toHaveBeenCalled();

    // 4) retryConnection 发现期间将地址改成非法地址
    plugin.settings.values.dshCredentialsPath = "";
    entered = new Promise<void>((r) => (discoveryEntered = r));
    const retryPromise = plugin.runtime.retryConnection();
    await entered;
    plugin.settings.values.dshUrl = "100.64.0.10:3080";
    resolveDiscovery("http://127.0.0.1:56516");
    await expect(retryPromise).resolves.toBe(false);
    expect(applySpy).not.toHaveBeenCalled();
    expect(plugin.settings.values.dshUrl).toBe("100.64.0.10:3080");

    plugin.onunload();
  });

  it("延迟 CA 读取 → syncConnectionConfig 退役旧提供器 → onunload() → 释放读取：旧提供器仍被卸载清理且不发请求", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-tls-retire-load-"));
    const credsPath = join(dir, ".credentials.yaml");
    const caPath1 = join(dir, "ca1.pem");
    const caPath2 = join(dir, "ca2.pem");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n")
    );
    writeFileSync(caPath1, TEST_ROOT_CA_PEM, "utf8");
    writeFileSync(caPath2, TEST_ROOT_CA_PEM, "utf8");

    let httpsRequests = 0;
    const srv = createHttpsServer({ cert: TEST_LEAF_CERT_PEM, key: TEST_LEAF_KEY_PEM }, (req, res) => {
      httpsRequests += 1;
      req.resume();
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const httpsUrl = `https://127.0.0.1:${(srv.address() as { port: number }).port}`;

    let releaseResolve1!: () => void;
    let enteredResolve1!: () => void;
    const enteredResolve1Promise = new Promise<void>((r) => (enteredResolve1 = r));
    const resolveSpy = vi.spyOn(DshTlsCaProvider.prototype, "resolveForUrl");
    const origResolve = DshTlsCaProvider.prototype.resolveForUrl;
    resolveSpy.mockImplementationOnce(async function (this: DshTlsCaProvider, url: string) {
      // 模拟 CA 文件异步读取尚未完成
      (this as unknown as { inFlight: Promise<unknown> | null }).inFlight = new Promise<void>((r) => (releaseResolve1 = r));
      enteredResolve1();
      await (this as unknown as { inFlight: Promise<unknown> });
      (this as unknown as { inFlight: Promise<unknown> | null }).inFlight = null;
      return origResolve.call(this, url);
    });

    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = { dshUrl: httpsUrl, dshCredentialsPath: credsPath, dshCaCertPath: caPath1 };
      // onload 会立刻发起 bootstrapConnection -> probeDshUrl -> 第 1 个 tlsProvider.resolveForUrl
      await plugin.onload();
      await enteredResolve1Promise;

      const retiredProviders = (plugin as unknown as { retiredTlsProviders: Set<DshTlsCaProvider> }).retiredTlsProviders;
      const firstProvider = (plugin as unknown as { tlsProvider: DshTlsCaProvider }).tlsProvider;
      expect(firstProvider.hasPendingWork).toBe(true);
      expect(firstProvider.pendingRetiredAgentCount).toBe(0);

      // 切换 CA 触发 syncConnectionConfig：此时 firstProvider 仍在读取，但必须保留进 retiredTlsProviders
      plugin.settings.values.dshCaCertPath = caPath2;
      await plugin.syncConnectionConfig();
      expect(retiredProviders.has(firstProvider)).toBe(true);

      const disposeSpy = vi.spyOn(firstProvider, "dispose");
      plugin.onunload();
      expect(disposeSpy).toHaveBeenCalledTimes(1);

      // 卸载后再放行延迟读取：旧 provider 已 dispose，probe 被拦住，HTTPS 服务 0 请求
      releaseResolve1();
      await flush();
      await flush();
      expect(firstProvider.hasPendingWork).toBe(false);
      expect(httpsRequests).toBe(0);
    } finally {
      resolveSpy.mockRestore();
      plugin.onunload();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("跨服切换（含手动本机换端口、同域不同路径与经非法地址切换）清空会话/审批/内联ID；仅自动发现迁移与同服改 CA 保留会话", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-server-switch-"));
    const credsPath = join(dir, ".credentials.yaml");
    const caPath1 = join(dir, "ca1.pem");
    const caPath2 = join(dir, "ca2.pem");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n")
    );
    writeFileSync(caPath1, TEST_ROOT_CA_PEM, "utf8");
    writeFileSync(caPath2, TEST_ROOT_CA_PEM, "utf8");

    const plugin = new DshPlugin(null as never, null as never);
    try {
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
      state.initialSettings = {
        dshUrl: "http://127.0.0.1:3080",
        dshCredentialsPath: credsPath,
        dshCaCertPath: caPath1,
        inlineEditSessionId: "inline-a",
      };
      await plugin.onload();
      await flush();

      await plugin.runtime.manager.openSession("s1");
      plugin.runtime.approvals.ingest({
        type: "waterfall",
        eventId: "a1",
        event: "approval/request",
        agentId: "s1",
        request: { toolName: "bash" },
      });
      expect(plugin.runtime.manager.currentId).toBe("s1");
      expect(plugin.runtime.store.getView("s1")).toBeDefined();
      expect(plugin.runtime.approvals.pendingApprovals).toHaveLength(1);

      // 1) 自动发现触发的本机根路径动态端口迁移（applyBaseUrl autoDiscovered=true）：保留会话、审批与 inlineEditSessionId
      await plugin.applyBaseUrl("http://127.0.0.1:4090", plugin.runtime.i18n, { autoDiscovered: true });
      expect(plugin.runtime.manager.currentId).toBe("s1");
      expect(plugin.runtime.store.getView("s1")).toBeDefined();
      expect(plugin.runtime.approvals.pendingApprovals).toHaveLength(1);
      expect(plugin.settings.values.inlineEditSessionId).toBe("inline-a");

      // 2) 手动在设置里切换另一本机端口（syncConnectionConfig）：必须按跨服处理并清空会话、审批与 inlineEditSessionId
      plugin.settings.values.dshUrl = "http://127.0.0.1:4095";
      await plugin.syncConnectionConfig();
      expect(plugin.runtime.manager.currentId).toBeUndefined();
      expect(plugin.runtime.manager.sessions).toEqual([]);
      expect(plugin.runtime.store.getView("s1")).toBeUndefined();
      expect(plugin.runtime.approvals.pendingApprovals).toEqual([]);
      expect(plugin.settings.values.inlineEditSessionId).toBe("");

      // 3) 同主机端口但 URL 子路径变化（/a -> /b）：按跨服处理，清空旧会话
      plugin.settings.values.dshUrl = "http://localhost:3080/a";
      await plugin.syncConnectionConfig();
      await plugin.runtime.manager.openSession("s-sub-a");
      plugin.settings.values.inlineEditSessionId = "inline-sub-a";
      plugin.settings.values.dshUrl = "http://localhost:3080/b";
      await plugin.syncConnectionConfig();
      expect(plugin.runtime.manager.currentId).toBeUndefined();
      expect(plugin.runtime.store.getView("s-sub-a")).toBeUndefined();
      expect(plugin.settings.values.inlineEditSessionId).toBe("");

      // 4) 远程服 B 上仅改 CA 证书：属于同服重连，保留 s2 与视图
      plugin.settings.values.dshUrl = "https://100.64.0.10:8443";
      await plugin.syncConnectionConfig();
      await plugin.runtime.manager.openSession("s2");
      plugin.settings.values.inlineEditSessionId = "inline-b";
      plugin.settings.values.dshCaCertPath = caPath2;
      await plugin.syncConnectionConfig();
      expect(plugin.runtime.manager.currentId).toBe("s2");
      expect(plugin.runtime.store.getView("s2")).toBeDefined();
      expect(plugin.settings.values.inlineEditSessionId).toBe("inline-b");

      // 5) Server B -> 非法地址过渡 -> Server C：仍识别为跨服切换，清空 s2 与 inlineEditSessionId
      plugin.settings.values.dshUrl = "100.64.0.10:8443";
      await plugin.syncConnectionConfig();
      plugin.settings.values.dshUrl = "https://100.64.0.20:8443";
      await plugin.syncConnectionConfig();
      expect(plugin.runtime.manager.currentId).toBeUndefined();
      expect(plugin.runtime.store.getView("s2")).toBeUndefined();
      expect(plugin.settings.values.inlineEditSessionId).toBe("");

      // 6) Server C -> 非法地址过渡 -> 改回 Server C：属于同服恢复，保留 s3 与视图
      await plugin.runtime.manager.openSession("s3");
      plugin.settings.values.dshUrl = "not-a-url";
      await plugin.syncConnectionConfig();
      plugin.settings.values.dshUrl = "https://100.64.0.20:8443";
      await plugin.syncConnectionConfig();
      expect(plugin.runtime.manager.currentId).toBe("s3");
      expect(plugin.runtime.store.getView("s3")).toBeDefined();
    } finally {
      plugin.onunload();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("onState connected 使命令失效并重连同步：后台 inline 会话永久挂起时不得阻塞主会话 not-found 恢复", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    try {
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
      state.initialSettings = { dshUrl: "http://127.0.0.1:3080", inlineEditSessionId: "inline-hang" };
      await plugin.onload();
      await flush();

      await plugin.runtime.manager.openSession("gone-s1");
      plugin.runtime.store.applyFollowSnapshot("inline-hang", {
        type: "snapshot",
        header: { version: 1, id: "inline-hang", createdAt: 1 },
        cursor: 0,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
      refreshSpy.mockClear();
      const invalidateCmdSpy = vi.spyOn(plugin.runtime.manager, "invalidateCommands");
      const resyncSpy = vi.spyOn(plugin.runtime.manager, "resyncSession").mockImplementation(async (id) => {
        if (id === "gone-s1") {
          plugin.runtime.manager.currentId = undefined;
          plugin.runtime.store.dropView("gone-s1");
          return "not-found";
        }
        return new Promise<"ok">(() => {});
      });
      const onConn = vi.fn();
      plugin.runtime.onConnectionChange(onConn);

      state.muxInstances[0].onState?.("connected");
      await flush();
      await flush();

      expect(invalidateCmdSpy).toHaveBeenCalledTimes(1);
      expect(resyncSpy).toHaveBeenCalledWith("gone-s1");
      expect(resyncSpy).toHaveBeenCalledWith("inline-hang", { inline: true });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(onConn.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      plugin.onunload();
    }
  });

  it("probeDshUrl 在途遇配置变更后：延迟 401 不发送第 2 次重试请求，延迟 200 也返回 false 且均不污染 authPool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-probe-abort-"));
    const credsPath = join(dir, ".credentials.yaml");
    const caPath1 = join(dir, "ca1.pem");
    const caPath2 = join(dir, "ca2.pem");
    const caPath3 = join(dir, "ca3.pem");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    writeFileSync(
      credsPath,
      ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n")
    );
    writeFileSync(caPath1, TEST_ROOT_CA_PEM, "utf8");
    writeFileSync(caPath2, TEST_ROOT_CA_PEM, "utf8");
    writeFileSync(caPath3, TEST_ROOT_CA_PEM, "utf8");

    let httpsRequests = 0;
    let enteredReq1!: () => void;
    let releaseReq1!: () => void;
    let enteredReq2!: () => void;
    let releaseReq2!: () => void;
    const req1Entered = new Promise<void>((r) => (enteredReq1 = r));
    const req1Hold = new Promise<void>((r) => (releaseReq1 = r));
    const req2Entered = new Promise<void>((r) => (enteredReq2 = r));
    const req2Hold = new Promise<void>((r) => (releaseReq2 = r));

    const srv = createHttpsServer({ cert: TEST_LEAF_CERT_PEM, key: TEST_LEAF_KEY_PEM }, (req, res) => {
      httpsRequests += 1;
      const idx = httpsRequests;
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        void (async () => {
          const parsed = JSON.parse(body || "{}") as { rpcId?: string };
          if (idx === 1) {
            enteredReq1();
            await req1Hold;
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId ?? "1", payload: { ok: false, error: { code: "auth/unauthorized", message: "expired" } } }));
            return;
          }
          if (idx === 2) {
            enteredReq2();
            await req2Hold;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId ?? "2", payload: { ok: true, value: { items: [] } } }));
        })();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const httpsUrl = `https://127.0.0.1:${(srv.address() as { port: number }).port}`;

    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = {
        dshUrl: "http://127.0.0.1:3080",
        dshCredentialsPath: credsPath,
        dshCaCertPath: caPath1,
      };
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValueOnce(false);
      await plugin.onload();
      await flush();

      const authPool = (plugin as unknown as { authPool: Map<string, unknown> }).authPool;

      // 场景 1：探测发出后修改 CA 与重绑配置，延迟返回 HTTP 401 -> 不允许 401 重试，且不入 authPool
      const probe401 = plugin.probeDshUrl(httpsUrl);
      await req1Entered;
      plugin.settings.values.dshCaCertPath = caPath2;
      await plugin.syncConnectionConfig();
      releaseReq1();

      await expect(probe401).resolves.toBe(false);
      expect(httpsRequests).toBe(1);
      expect(Array.from(authPool.keys()).some((k) => k.startsWith(`${httpsUrl}\0`))).toBe(false);

      // 场景 2：探测发出后修改 CA，延迟返回 HTTP 200 -> 仍抛弃响应返回 false，不写入 authPool
      const probe200 = plugin.probeDshUrl(httpsUrl);
      await req2Entered;
      plugin.settings.values.dshCaCertPath = caPath3;
      releaseReq2();

      await expect(probe200).resolves.toBe(false);
      expect(httpsRequests).toBe(2);
      expect(Array.from(authPool.keys()).some((k) => k.startsWith(`${httpsUrl}\0`))).toBe(false);
    } finally {
      plugin.onunload();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("设置页诊断自动发现新本机端口并 applyBaseUrl 后，保留当前会话、视图、审批与 inlineEditSessionId", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    try {
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
      state.initialSettings = {
        dshUrl: "http://127.0.0.1:19387",
        inlineEditSessionId: "inline-diag",
      };
      await plugin.onload();
      await flush();

      await plugin.runtime.manager.openSession("s-diag");
      plugin.runtime.approvals.ingest({
        type: "waterfall",
        eventId: "a-diag",
        event: "approval/request",
        agentId: "s-diag",
        request: { toolName: "bash" },
      });

      vi.spyOn(plugin.runtime.client, "list").mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:19387"));
      vi.spyOn(plugin, "findWorkingDshUrl").mockResolvedValueOnce("http://127.0.0.1:53123");

      const tab = new DshSettingTab(null as never, plugin);
      await (tab as unknown as { runDiagnosis(): Promise<void> }).runDiagnosis();

      expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:53123");
      expect(plugin.runtime.manager.currentId).toBe("s-diag");
      expect(plugin.runtime.store.getView("s-diag")).toBeDefined();
      expect(plugin.runtime.approvals.pendingApprovals).toHaveLength(1);
      expect(plugin.settings.values.inlineEditSessionId).toBe("inline-diag");
    } finally {
      plugin.onunload();
    }
  });

  it("断线期间打开新会话 s-b 与 onState connected 交错：不取消 s-b；若 s-fail 失败则回退 resync 原会话", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    try {
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
      await plugin.onload();
      await flush();

      await plugin.runtime.manager.openSession("s-a");
      expect(plugin.runtime.manager.currentId).toBe("s-a");

      // 1) s-b 正在等待首帧时 WS 连接恢复：等待 openSession 完成且不把 s-a 当作重连取消 s-b
      let releaseFirstFrame!: () => void;
      const firstFrameGate = new Promise<void>((r) => (releaseFirstFrame = r));
      const openStreamSpy = vi.spyOn(plugin.runtime.client, "openStream");
      openStreamSpy.mockImplementationOnce(async () => ({
        async *[Symbol.asyncIterator]() {
          await firstFrameGate;
          yield {
            type: "snapshot",
            header: { version: 1, id: "s-b", createdAt: 2 },
            cursor: 0,
            records: [],
            hasMore: false,
            projections: { asOfSeq: 1, values: { title: "会话 B" } },
          };
          await new Promise<void>(() => {});
        },
      }));
      const resyncSpy = vi.spyOn(plugin.runtime.manager, "resyncSession");

      const openB = plugin.runtime.manager.openSession("s-b");
      await flush();
      state.muxInstances[0].onState?.("connected");
      await flush();
      expect(resyncSpy).not.toHaveBeenCalled();

      releaseFirstFrame();
      await openB;
      await flush();
      expect(plugin.runtime.manager.currentId).toBe("s-b");
      expect(resyncSpy).not.toHaveBeenCalled();

      // 2) s-fail 等待首帧期间连接恢复但随后首帧失败：回退触发 resyncSession('s-b')
      let rejectFirstFrame!: (err: Error) => void;
      const failGate = new Promise<void>((_, reject) => (rejectFirstFrame = reject));
      openStreamSpy.mockImplementationOnce(async () => ({
        async *[Symbol.asyncIterator]() {
          await failGate;
        },
      }));
      const openFail = plugin.runtime.manager.openSession("s-fail").catch(() => {});
      await flush();
      state.muxInstances[0].onState?.("connected");
      await flush();
      rejectFirstFrame(new Error("open failed on connect"));
      await openFail;
      await flush();
      await flush();

      expect(plugin.runtime.manager.currentId).toBe("s-b");
      expect(resyncSpy).toHaveBeenCalledWith("s-b");
    } finally {
      plugin.onunload();
    }
  });

  it("inlineEditSessionId 与旧 currentId 重合时：openSession('s-b') 与重连交错完成后仍补齐原内联会话流并收到编辑结果", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const plugin = new DshPlugin(null as never, null as never);
    try {
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
      state.initialSettings = { dshUrl: "http://127.0.0.1:3080", inlineEditSessionId: "s-a" };
      await plugin.onload();
      await flush();

      await plugin.runtime.manager.openSession("s-a");
      expect(plugin.runtime.manager.currentId).toBe("s-a");

      let releaseSB!: () => void;
      const sbGate = new Promise<void>((r) => (releaseSB = r));
      let restoredFollowWaiter: ((frame: unknown) => void) | null = null;
      const origOpenStream = plugin.runtime.client.openStream.bind(plugin.runtime.client);
      vi.spyOn(plugin.runtime.client, "prompt").mockResolvedValue({ ok: true, value: { accepted: true } });
      vi.spyOn(plugin.runtime.client, "openStream").mockImplementation(async (ep, args, signal) => {
        if (ep !== "session/follow") {
          return origOpenStream(ep, args, signal);
        }
        const sid = (args as { request?: { address?: { sessionId?: string } } })?.request?.address?.sessionId;
        if (sid === "s-b") {
          return {
            async *[Symbol.asyncIterator]() {
              await sbGate;
              yield {
                type: "snapshot",
                header: { version: 1, id: "s-b", createdAt: 2 },
                cursor: 0,
                records: [],
                hasMore: false,
                projections: { asOfSeq: 1, values: { title: "会话 B" } },
              };
              await new Promise<void>(() => {});
            },
          };
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              type: "snapshot",
              header: { version: 1, id: "s-a", createdAt: 1 },
              cursor: 0,
              records: [],
              hasMore: false,
              projections: { asOfSeq: 1, values: { title: "会话 A" } },
            };
            while (!signal?.aborted) {
              const frame = await new Promise<unknown>((resolve) => {
                restoredFollowWaiter = resolve;
                signal?.addEventListener("abort", () => resolve(null), { once: true });
              });
              if (signal?.aborted || frame === null) return;
              yield frame;
            }
          },
        };
      });
      const resyncSpy = vi.spyOn(plugin.runtime.manager, "resyncSession");

      // 1) 启动 s-b 打开（中止了旧 A 前台流），同时开启 s-a 的内联编辑（保持 activeInlineSessionId='s-a' 且 A 流重建），再触发重连
      const openB = plugin.runtime.manager.openSession("s-b");
      await flush();
      const editPromise = plugin.runtime.inlineEdit.edit("原文", "notes/x.md", "润色");
      await vi.waitFor(() => expect(plugin.runtime.manager.hasActiveFollow("s-a")).toBe(true));

      state.muxInstances[0].onState?.("connected");
      await flush();

      releaseSB();
      await openB;
      await flush();
      await flush();

      expect(plugin.runtime.manager.currentId).toBe("s-b");
      expect(resyncSpy).toHaveBeenCalledWith("s-a", { inline: true });
      await vi.waitFor(() => expect(plugin.runtime.manager.hasActiveFollow("s-a")).toBe(true));
      await vi.waitFor(() => expect(restoredFollowWaiter).not.toBeNull());

      // 2) s-b 成为 currentId 后，A 的恢复内联流仍存活并收到完整编辑事件 -> edit() 成功返回
      const pushInline = (frame: unknown) => {
        const w = restoredFollowWaiter;
        restoredFollowWaiter = null;
        w?.(frame);
      };
      pushInline({ type: "event", event: { type: "turn/start", seq: 2, time: 2, data: { turn: 1 } } });
      await vi.waitFor(() => expect(restoredFollowWaiter).not.toBeNull());
      pushInline({
        type: "event",
        event: {
          type: "assistant/message",
          seq: 3,
          time: 3,
          data: {
            turn: 1,
            step: 1,
            message: { id: "m-main-inline", role: "assistant", content: [{ type: "text", text: "重连恢复结果" }], source: { kind: "model", provider: "p", model: "m" } },
          },
        },
      });
      await vi.waitFor(() => expect(restoredFollowWaiter).not.toBeNull());
      pushInline({ type: "event", event: { type: "turn/end", seq: 4, time: 4, data: { turn: 1, reason: { kind: "completed" } } } });

      await vi.advanceTimersByTimeAsync(600);
      await expect(editPromise).resolves.toBe("重连恢复结果");
    } finally {
      vi.useRealTimers();
      plugin.onunload();
    }
  });

  it("saveData 永久挂起期间：DshSettingTab 修改地址并 hide -> syncConnectionConfig 立即切换连接并取消旧内联编辑，新服后续编辑也不被阻塞", async () => {
    const plugin = new DshPlugin(null as never, null as never);
    try {
      state.initialSettings = {
        dshUrl: "http://127.0.0.1:3080",
        inlineEditSessionId: "",
        inlineEditTimeoutSec: 1,
      };
      vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(true);
      await plugin.onload();
      await flush();

      let saveAttempt = 0;
      let hungStarted!: () => void;
      const hungStartedPromise = new Promise<void>((r) => (hungStarted = r));
      let releaseHungDiskWrite!: () => void;
      const hungGate = new Promise<void>((r) => (releaseHungDiskWrite = r));
      state.saveDataOverride = async (_data, record) => {
        saveAttempt += 1;
        if (saveAttempt === 1) {
          hungStarted();
          await hungGate;
        }
        record();
      };

      let createdIdx = 0;
      vi.spyOn(plugin.runtime.client, "create").mockImplementation(async () => ({
        ok: true,
        value: { sessionId: createdIdx++ === 0 ? "s-old" : "s-new" },
      }));

      let releaseTurn2!: () => void;
      const turn2Gate = new Promise<void>((r) => (releaseTurn2 = r));
      let releaseTurn3!: () => void;
      const turn3Gate = new Promise<void>((r) => (releaseTurn3 = r));
      let turnSeq = 0;
      let promptCalls = 0;
      vi.spyOn(plugin.runtime.client, "prompt").mockImplementation(async () => {
        promptCalls += 1;
        if (promptCalls === 1) releaseTurn2();
        else if (promptCalls === 2) releaseTurn3();
        return { ok: true, value: { accepted: true } };
      });
      const origOpenStream = plugin.runtime.client.openStream.bind(plugin.runtime.client);
      vi.spyOn(plugin.runtime.client, "openStream").mockImplementation(async (ep, args, signal) => {
        if (ep !== "session/follow") {
          return origOpenStream(ep, args, signal);
        }
        const req = (args as { request?: { address?: { sessionId?: string }; maxMessages?: number } })?.request;
        const sid = req?.address?.sessionId ?? "";
        if (sid === "s-new" && req?.maxMessages !== 1) {
          const idx = ++turnSeq;
          const gate = idx === 1 ? turn2Gate : turn3Gate;
          const replyText = idx === 1 ? "新服在磁盘挂起期间仍编辑成功" : "新服复用内存会话编辑成功";
          const seqBase = idx === 1 ? 1 : 10;
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: "snapshot",
                header: { version: 1, id: "s-new", createdAt: 1 },
                cursor: seqBase,
                records: [],
                hasMore: false,
                projections: { asOfSeq: seqBase, values: {} },
              };
              await gate;
              yield { type: "event", event: { type: "turn/start", seq: seqBase + 1, time: 2, data: { turn: idx } } };
              yield {
                type: "event",
                event: {
                  type: "assistant/message",
                  seq: seqBase + 2,
                  time: 3,
                  data: {
                    turn: idx,
                    step: 1,
                    message: {
                      id: `m-${idx}`,
                      role: "assistant",
                      content: [{ type: "text", text: replyText }],
                      source: { kind: "model", provider: "p", model: "m" },
                    },
                  },
                },
              };
              yield { type: "event", event: { type: "turn/end", seq: seqBase + 3, time: 4, data: { turn: idx, reason: { kind: "completed" } } } };
              await new Promise<void>((resolve) => {
                if (signal?.aborted) return resolve();
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            },
          };
        }
        return origOpenStream(ep, args, signal);
      });

      // 1) edit1 创建 s-old 并在第一次 saveData 处永久挂起
      const edit1 = plugin.runtime.inlineEdit.edit("旧选区", "notes/a.md", "润色");
      await hungStartedPromise;

      // 2) 在 1st saveData 仍然永久挂起期间，真实经过 DshSettingTab 修改地址并 hide() -> syncConnectionConfig()
      const tab = new DshSettingTab(plugin.app, plugin);
      tab.setControlValue("dshUrl", "http://127.0.0.1:43099");
      tab.hide();

      // 连接立即完成热切并同步通知，edit1 立刻以 connectionChanged 中止（不等待磁盘、不等 1s 超时）
      expect(plugin.runtime.client.baseUrlForTest).toBe("http://127.0.0.1:43099");
      await expect(edit1).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);

      // 3) 在 1st saveData 仍未解除时，新服上的内联编辑能立即创建会话并完成，后续编辑复用内存 inlineEditSessionId
      await expect(plugin.runtime.inlineEdit.edit("新选区", "notes/a.md", "润色")).resolves.toBe("新服在磁盘挂起期间仍编辑成功");
      expect(plugin.settings.values.inlineEditSessionId).toBe("s-new");
      await expect(plugin.runtime.inlineEdit.edit("再次选区", "notes/a.md", "润色")).resolves.toBe("新服复用内存会话编辑成功");

      // 4) 最终慢写入解封并 flush() 后，磁盘最终态必须保留新地址与 s-new（绝不被旧快照倒序覆盖）
      releaseHungDiskWrite();
      await plugin.settings.flush();
      expect(state.savedData.at(-1)).toMatchObject({
        dshUrl: "http://127.0.0.1:43099",
        inlineEditSessionId: "s-new",
      });
    } finally {
      plugin.onunload();
    }
  });

  it("Issue #7 完整复现链路：非回环 HTTPS 不触发本机发现；fullchain 缺 CA 报 tlsFailed 且不降级本机 HTTP → 误填叶子证书报 caInvalid → 填入引号包裹 rootCA.pem 热同步后诊断通过", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-main-issue7-e2e-"));
    const credsPath = join(dir, ".credentials.yaml");
    const rootCaPath = join(dir, "rootCA.pem");
    const leafOnlyPath = join(dir, "leaf-cert.pem");
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    let localHttpRequests = 0;
    let httpsRequests = 0;
    let httpSrv: ReturnType<typeof createServer> | undefined;
    let httpsSrv: ReturnType<typeof createHttpsServer> | undefined;
    let plugin: DshPlugin | undefined;
    const listenLoopback = (srv: ReturnType<typeof createServer> | ReturnType<typeof createHttpsServer>) =>
      new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          srv.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          srv.off("error", onErr);
          resolve();
        };
        srv.once("error", onErr);
        srv.once("listening", onListening);
        srv.listen(0, "127.0.0.1");
      });
    const closeIfListening = async (srv: ReturnType<typeof createServer> | ReturnType<typeof createHttpsServer>) => {
      if (!srv.listening) return;
      await new Promise<void>((r) => srv.close(() => r()));
    };

    try {
      httpSrv = createServer((req, res) => {
        localHttpRequests += 1;
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { rpcId?: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "server-response",
              rpcId: parsed.rpcId ?? "",
              result: { ok: true, value: { items: [] } },
            })
          );
        });
      });
      const fullchainPem = `${TEST_LEAF_CERT_PEM}\n${TEST_ROOT_CA_PEM}`;
      httpsSrv = createHttpsServer({ cert: fullchainPem, key: TEST_LEAF_KEY_PEM }, (req, res) => {
        httpsRequests += 1;
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { rpcId?: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "server-response",
              rpcId: parsed.rpcId ?? "",
              result: { ok: true, value: { items: [] } },
            })
          );
        });
      });
      plugin = new DshPlugin(null as never, null as never);

      writeFileSync(
        credsPath,
        [
          "records:",
          "  client-connection/browser-session:",
          "    kind: grant",
          "    payload:",
          "      version: 1",
          `      secret: ${secretB64}`,
          "",
        ].join("\n")
      );
      writeFileSync(rootCaPath, TEST_ROOT_CA_PEM, "utf8");
      writeFileSync(leafOnlyPath, TEST_LEAF_CERT_PEM, "utf8");

      await listenLoopback(httpSrv);
      await listenLoopback(httpsSrv);
      const localHttpUrl = `http://127.0.0.1:${(httpSrv.address() as { port: number }).port}`;
      const httpsUrl = `https://127.0.0.1:${(httpsSrv.address() as { port: number }).port}`;

      let discoverCalls = 0;
      state.discoverOverride = async () => {
        discoverCalls += 1;
        return [localHttpUrl];
      };
      state.initialSettings = {
        dshUrl: "https://100.64.0.10:3080",
        dshCredentialsPath: credsPath,
        dshCaCertPath: "",
      };
      const probeSpy = vi.spyOn(plugin, "probeDshUrl").mockResolvedValue(false);
      const findSpy = vi.spyOn(plugin, "findWorkingDshUrl");
      await plugin.onload();
      await flush();

      const tab = new DshSettingTab(plugin.app, plugin);
      const runDiag = () => (tab as unknown as { runDiagnosis(): Promise<void> }).runDiagnosis();

      // Phase A：Tailscale 非回环 HTTPS 地址在启动、连续拒绝与诊断失败后均不触发本机发现、不被本机 HTTP 覆盖
      const mux = state.muxInstances[0];
      for (let i = 0; i < REFIND_FAILURES; i++) mux.onRefused?.();
      await flush();
      expect(plugin.settings.values.dshUrl).toBe("https://100.64.0.10:3080");
      expect(mux.rebindCalls).toEqual([]);
      expect(discoverCalls).toBe(0);
      expect(findSpy).not.toHaveBeenCalled();
      expect(localHttpRequests).toBe(0);

      vi.spyOn(plugin.runtime.client, "list").mockRejectedValueOnce(
        Object.assign(new Error("self-signed certificate in certificate chain"), {
          code: "SELF_SIGNED_CERT_IN_CHAIN",
        })
      );
      const noticeBeforeA = state.notices.length;
      await runDiag();
      expect(state.notices).toHaveLength(noticeBeforeA + 1);
      expect(plugin.settings.values.dshUrl).toBe("https://100.64.0.10:3080");
      expect(state.notices.at(-1)).toContain(DEFAULT_STRINGS["diag.tlsFailed"]);
      expect(discoverCalls).toBe(0);
      expect(findSpy).not.toHaveBeenCalled();
      expect(localHttpRequests).toBe(0);
      probeSpy.mockRestore();

      // Phase B：不重启插件，经设置面板直连真实 fullchain HTTPS 服务
      const listSpy = vi.spyOn(plugin.runtime.client, "list");
      // 1) 留空 CA -> 真实 TLS 握手报 SELF_SIGNED_CERT_IN_CHAIN，归类为 tlsFailed 且不降级本机 HTTP
      tab.setControlValue("dshUrl", httpsUrl);
      const noticeBeforeB1 = state.notices.length;
      await runDiag();
      expect(state.notices).toHaveLength(noticeBeforeB1 + 1);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(httpsRequests).toBe(0);
      expect(plugin.settings.values.dshUrl).toBe(httpsUrl);
      expect(state.notices.at(-1)).toContain(DEFAULT_STRINGS["diag.tlsFailed"]);
      expect(state.notices.at(-1)).toContain("SELF_SIGNED_CERT_IN_CHAIN");
      expect(discoverCalls).toBe(0);
      expect(findSpy).not.toHaveBeenCalled();
      expect(localHttpRequests).toBe(0);

      // 2) 误填叶子证书 cert.pem -> 报 caInvalid（transport/ca-invalid）
      tab.setControlValue("dshCaCertPath", leafOnlyPath);
      const noticeBeforeB2 = state.notices.length;
      await runDiag();
      expect(state.notices).toHaveLength(noticeBeforeB2 + 1);
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(httpsRequests).toBe(0);
      expect(state.notices.at(-1)).toContain(DEFAULT_STRINGS["diag.caInvalid"]);
      expect(state.notices.at(-1)).toContain("transport/ca-invalid");

      // 3) 填入引号包裹的 rootCA.pem -> 热同步无需重启即诊断通过
      tab.setControlValue("dshCaCertPath", `"${rootCaPath}"`);
      const noticeBeforeB3 = state.notices.length;
      await runDiag();
      expect(state.notices).toHaveLength(noticeBeforeB3 + 1);
      expect(listSpy).toHaveBeenCalledTimes(3);
      expect(httpsRequests).toBeGreaterThanOrEqual(1);
      expect(state.notices.at(-1)).toContain(DEFAULT_STRINGS["settings.diagnoseOk"]);
      expect((await plugin.runtime.client.list()).ok).toBe(true);
    } finally {
      plugin?.onunload();
      if (httpSrv) await closeIfListening(httpSrv);
      if (httpsSrv) await closeIfListening(httpsSrv);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
