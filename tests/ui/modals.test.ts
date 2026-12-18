import { createServer } from "http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalModal, DshChatView, QuestionModal } from "../../src/ui/chatView";
import { DEFAULT_STRINGS, I18n } from "../../src/i18n";
import { SessionStore } from "../../src/core/store";
import { SessionManager } from "../../src/core/sessionManager";
import { DshSettings } from "../../src/settings";
import { DshClient } from "../../src/transport/client";
import { DshCookieAuth, encodeBase64Url } from "../../src/transport/auth";
import type { RemoteMuxTransport } from "../../src/transport/muxStream";
import { FALLBACK_IMAGE_LIMITS, type ReadyImage } from "../../src/ui/imageAttach";
import { UnsentDraftStore } from "../../src/ui/inputBox";
import type { DshRuntime } from "../../src/main";
import type { MuxState } from "../../src/transport/muxStream";
import type { PendingApproval, PendingQuestion } from "../../src/core/approvalCenter";
import type { AskUserQuestionAnswerItem, CommandDescriptor, ModelCatalog, RpcResult } from "../../src/transport/types";
import {
  MockElement,
  TFile,
  WorkspaceLeaf,
  mockButtonOnClick,
  mockModals,
  mockNotices,
  resetMockSettingHandlers,
} from "../mocks/obsidian";

describe("QuestionModal 与 ApprovalModal", () => {
  it("QuestionModal 单选改选不残留旧选项（修复原 Set 只加不删 bug）", async () => {
    resetMockSettingHandlers();
    let submitted: AskUserQuestionAnswerItem[] = [];
    const center = {
      answerQuestion: vi.fn(async (_p, answers: AskUserQuestionAnswerItem[]) => {
        submitted = answers;
        return true;
      }),
    };
    const modal = new QuestionModal(
      {} as never,
      {
        eventId: "e1",
        sessionId: "s1",
        questions: [
          {
            id: "q1",
            question: "选一个",
            multiSelect: false,
            options: [{ label: "A" }, { label: "B" }],
          },
        ],
      },
      center,
      () => {},
      new I18n()
    );
    modal.onOpen();
    const inputs = (
      modal.contentEl as unknown as { findAll(tag: string): Array<{ checked: boolean; dispatch(ev: string): void }> }
    ).findAll("input");
    inputs[0].checked = true;
    inputs[0].dispatch("change");
    inputs[0].checked = false;
    inputs[1].checked = true;
    inputs[1].dispatch("change");

    await mockButtonOnClick.at(-1)?.();
    expect(submitted).toEqual([{ id: "q1", selected: ["B"] }]);
  });

  it("QuestionModal 多选与自由输入均正确提交", async () => {
    resetMockSettingHandlers();
    let submitted: AskUserQuestionAnswerItem[] = [];
    const center = {
      answerQuestion: vi.fn(async (_p, answers: AskUserQuestionAnswerItem[]) => {
        submitted = answers;
        return true;
      }),
    };
    const modal = new QuestionModal(
      {} as never,
      {
        eventId: "e2",
        sessionId: "s1",
        questions: [
          { id: "q1", question: "多选", multiSelect: true, options: [{ label: "X" }, { label: "Y" }] },
          { id: "q2", question: "补充", options: [] },
        ],
      },
      center,
      () => {},
      new I18n()
    );
    modal.onOpen();
    const inputs = (
      modal.contentEl as unknown as {
        findAll(tag: string): Array<{ checked: boolean; value: string; dispatch(ev: string): void }>;
      }
    ).findAll("input");
    inputs[0].checked = true;
    inputs[0].dispatch("change");
    inputs[1].checked = true;
    inputs[1].dispatch("change");
    inputs[0].checked = false;
    inputs[0].dispatch("change");
    inputs[2].value = "自定义";
    inputs[2].dispatch("input");

    await mockButtonOnClick.at(-1)?.();
    expect(submitted).toEqual([
      { id: "q1", selected: ["Y"] },
      { id: "q2", selected: [], custom: "自定义" },
    ]);
  });

  it("QuestionModal 选项描述随语言使用对应括号（中文全角 / 英文半角）", () => {
    resetMockSettingHandlers();
    const make = (lang: "zh" | "en") => {
      const modal = new QuestionModal(
        {} as never,
        {
          eventId: `e-desc-${lang}`,
          sessionId: "s1",
          questions: [
            { id: "q1", question: "Pick one", options: [{ label: "Alpha", description: "fast" }] },
          ],
        },
        { answerQuestion: vi.fn(async () => true) },
        () => {},
        new I18n({}, lang)
      );
      modal.onOpen();
      return (modal.contentEl as unknown as { allText(): string }).allText();
    };
    expect(make("zh")).toContain("Alpha（fast）");
    expect(make("en")).toContain("Alpha (fast)");
  });

  it("ApprovalModal 带跨会话标签时展示来源会话提示并能正常批准", async () => {
    resetMockSettingHandlers();
    const decideApproval = vi.fn(async () => true);
    const modal = new ApprovalModal(
      {} as never,
      { eventId: "e3", sessionId: "s2", toolName: "write_file", reason: "写笔记" },
      { decideApproval },
      () => {},
      new I18n(),
      "后台会话 B"
    );
    modal.onOpen();
    const allText = (modal.contentEl as unknown as { allText(): string }).allText();
    expect(allText).toContain("后台会话 B");
    await mockButtonOnClick.at(-1)?.();
    expect(decideApproval).toHaveBeenCalledWith(expect.objectContaining({ eventId: "e3" }), "allowed-once");
  });

  it("ApprovalModal 按当前生效语言解析 displayReason（lang → en → reason → approval.noReason）", () => {
    resetMockSettingHandlers();
    const renderReason = (approval: PendingApproval, lang: "zh" | "en") => {
      const modal = new ApprovalModal({} as never, approval, { decideApproval: vi.fn(async () => true) }, () => {}, new I18n({}, lang));
      modal.onOpen();
      return (modal.contentEl as unknown as { allText(): string }).allText();
    };

    const multi: PendingApproval = {
      eventId: "e-zh-en",
      sessionId: "s1",
      toolName: "bash",
      reason: "raw reason",
      displayReason: { en: "Allow shell command", zh: "允许执行命令" },
    };
    expect(renderReason(multi, "zh")).toContain("允许执行命令");
    expect(renderReason(multi, "en")).toContain("Allow shell command");

    // zh 缺失精确键时匹配 zh-* 区域键
    const zhRegion: PendingApproval = {
      eventId: "e-zh-cn",
      sessionId: "s1",
      toolName: "bash",
      reason: "raw reason",
      displayReason: { en: "Allow shell command", "zh-CN": "允许运行脚本" },
    };
    expect(renderReason(zhRegion, "zh")).toContain("允许运行脚本");

    // 当前语言缺失时退回 en
    const enFallback: PendingApproval = {
      eventId: "e-en-only",
      sessionId: "s1",
      toolName: "bash",
      reason: "raw reason",
      displayReason: { en: "Fallback English" },
    };
    expect(renderReason(enFallback, "zh")).toContain("Fallback English");

    // 连 en 都缺失时退回 reason
    const reasonFallback: PendingApproval = {
      eventId: "e-raw",
      sessionId: "s1",
      toolName: "bash",
      reason: "raw reason",
      displayReason: { fr: "Texte français" },
    };
    expect(renderReason(reasonFallback, "zh")).toContain("raw reason");

    // 全部缺失时兜底 approval.noReason
    const emptyFallback: PendingApproval = { eventId: "e-none", sessionId: "s1", toolName: "bash" };
    expect(renderReason(emptyFallback, "en")).toContain("(no reason given)");
  });
});

interface ChatViewHarnessOptions {
  muxState?: MuxState | null;
  serviceDown?: boolean;
  sessions?: Array<{ sessionId: string; updatedAt: number; cwd?: string }>;
  currentId?: string;
}

function createChatViewHarness(opts: ChatViewHarnessOptions = {}) {
  const store = new SessionStore();
  const i18n = new I18n();
  const connListeners = new Set<() => void>();
  const approvalListeners = new Set<() => void>();
  const pendingApprovals: PendingApproval[] = [];
  const pendingQuestions: PendingQuestion[] = [];
  const titles = new Map<string, string>();
  const sessions = [...(opts.sessions ?? [])];

  const manager = {
    sessions,
    currentId: opts.currentId as string | undefined,
    sessionTitle: vi.fn((id: string) => titles.get(id) ?? store.getView(id)?.title ?? `会话 ${id}`),
    refresh: vi.fn(async () => {}),
    openSession: vi.fn(async (id: string) => {
      manager.currentId = id;
      store.applyFollowSnapshot(id, {
        type: "snapshot",
        header: { version: 1, id, createdAt: 1 },
        cursor: 1,
        records: [
          {
            type: "event",
            event: {
              seq: 1,
              time: 1,
              type: "user/message",
              data: { id: "u1", content: [{ type: "text", text: `hi ${id}` }], source: { kind: "user" } },
            },
          },
        ],
        hasMore: false,
        projections: { asOfSeq: 1, values: { title: titles.get(id) ?? `标题 ${id}` } },
      });
    }),
    loadOlder: vi.fn(async (_id: string) => false),
    loadCommands: vi.fn(async (_id: string): Promise<CommandDescriptor[]> => []),
    cachedCommands: vi.fn((): CommandDescriptor[] | null => null),
    invalidateCommands: vi.fn(() => {}),
    newSession: vi.fn(async () => "s-new"),
    cancel: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
    modelCatalog: vi.fn(
      async (): Promise<RpcResult<ModelCatalog>> => ({
        ok: true as const,
        value: { default: { provider: "ds", model: "chat" }, routableProviders: [], groups: [], failures: [] },
      })
    ),
    selectModel: vi.fn(),
    promptContent: vi.fn(),
    runCommand: vi.fn(),
  };

  const approvals = {
    get pendingApprovals() {
      return [...pendingApprovals];
    },
    get pendingQuestions() {
      return [...pendingQuestions];
    },
    onChange(listener: () => void) {
      approvalListeners.add(listener);
      return () => approvalListeners.delete(listener);
    },
    decideApproval: vi.fn(async (p: PendingApproval) => {
      const idx = pendingApprovals.findIndex((x) => x.eventId === p.eventId);
      if (idx >= 0) pendingApprovals.splice(idx, 1);
      return true;
    }),
    answerQuestion: vi.fn(async (q: PendingQuestion) => {
      const idx = pendingQuestions.findIndex((x) => x.eventId === q.eventId);
      if (idx >= 0) pendingQuestions.splice(idx, 1);
      return true;
    }),
  };

  const workspaceListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const pluginApp = {
    vault: {
      on: vi.fn(() => ({})),
      offref: vi.fn(),
      getFiles: vi.fn(() => []),
      getAllFolders: vi.fn(() => []),
      getAbstractFileByPath: vi.fn((_path?: string) => null as unknown),
      cachedRead: vi.fn(async (_file?: unknown) => "secret vault note"),
      adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
    },
    workspace: {
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const set = workspaceListeners.get(event) ?? new Set();
        set.add(cb);
        workspaceListeners.set(event, set);
        return { event, cb };
      }),
      offref: vi.fn((ref: { event?: string; cb?: (...args: unknown[]) => void }) => {
        if (ref?.event && ref?.cb) {
          workspaceListeners.get(ref.event)?.delete(ref.cb);
        }
      }),
    },
  };

  const runtime = {
    plugin: {
      app: pluginApp,
    },
    settings: {
      values: { mentionMaxChars: 8000, inlineEditSessionId: "" },
      dshUrl: "http://127.0.0.1:53123",
      save: vi.fn(async () => {}),
    },
    i18n,
    muxState: opts.muxState === undefined ? "connected" : opts.muxState,
    mux: { serviceDown: opts.serviceDown ?? false },
    store,
    manager,
    approvals,
    onConnectionChange(listener: () => void) {
      connListeners.add(listener);
      return () => connListeners.delete(listener);
    },
    retryConnection: vi.fn(async () => false),
  } as unknown as DshRuntime & {
    muxState: MuxState | null;
    mux: { serviceDown: boolean };
  };

  const leaf = new WorkspaceLeaf() as unknown as { app?: unknown };
  leaf.app = pluginApp;
  const view = new DshChatView(leaf as never, runtime);

  const emitConnectionChange = () => {
    for (const l of connListeners) l();
  };
  const emitApprovalsChange = () => {
    for (const l of approvalListeners) l();
  };
  const emitWorkspaceEvent = (event: "active-leaf-change" | "layout-change") => {
    for (const cb of workspaceListeners.get(event) ?? []) cb();
  };

  return {
    view,
    runtime,
    pluginApp,
    store,
    manager,
    approvals,
    pendingApprovals,
    pendingQuestions,
    titles,
    sessions,
    emitConnectionChange,
    emitApprovalsChange,
    emitWorkspaceEvent,
  };
}

describe("DshChatView 体验打磨与生命周期回归", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockModals.length = 0;
    mockNotices.length = 0;
    resetMockSettingHandlers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("isPanelVisible 反映 containerEl.isShown()，并在 onClose 后始终返回 false", async () => {
    const { view } = createChatViewHarness();
    const container = view.containerEl as unknown as MockElement;

    container.shown = true;
    expect(view.isPanelVisible()).toBe(true);

    container.shown = false;
    expect(view.isPanelVisible()).toBe(false);

    container.shown = true;
    await view.onOpen();
    expect(view.isPanelVisible()).toBe(true);

    await view.onClose();
    expect(view.isPanelVisible()).toBe(false);
  });

  it("断线空态展示指引与重连按钮，点击重连显示连接中状态，连上后自动隐藏横幅并拉取会话", async () => {
    const { view, runtime, manager, sessions, emitConnectionChange } = createChatViewHarness({
      muxState: "reconnecting",
      serviceDown: true,
    });
    manager.refresh.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:53123"));

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    // 1. 失败 Notice 使用人话诊断文案
    expect(mockNotices.at(-1)).toContain("本机 DSH 似乎没有在运行");
    expect(mockNotices.at(-1)).toContain("ECONNREFUSED");

    const content = view.contentEl as unknown as MockElement;
    const banner = content.findByClass("dsh-conn-banner")[0];
    const emptyWrap = content.findByClass("dsh-empty-wrap")[0];
    expect(banner.hasClass("dsh-hidden")).toBe(false);
    expect(banner.allText()).toContain("DSH 未运行");
    expect(emptyWrap.hasClass("dsh-hidden")).toBe(false);
    expect(emptyWrap.allText()).toContain("当前未连接到 DSH");

    const retryBtns = emptyWrap.findAll("button");
    expect(retryBtns).toHaveLength(1);
    expect(retryBtns[0].hasClass("dsh-hidden")).toBe(false);

    // 2. 点击「重新连接」：立即禁用并显示「正在连接…」
    let resolveRetry!: (ok: boolean) => void;
    (runtime.retryConnection as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<boolean>((r) => (resolveRetry = r))
    );
    retryBtns[0].dispatch("click");
    expect(retryBtns[0].disabled).toBe(true);
    expect(retryBtns[0].text).toBe("正在连接…");

    // 3. 重连成功：模拟 mux 连上并存在会话 -> 自动打开首个会话，横幅/空态收起
    sessions.push({ sessionId: "s-recovered", updatedAt: 10 });
    manager.refresh.mockResolvedValueOnce(undefined);
    runtime.muxState = "connected";
    runtime.mux.serviceDown = false;
    emitConnectionChange();
    resolveRetry(true);
    await vi.advanceTimersByTimeAsync(200);

    expect(manager.openSession).toHaveBeenCalledWith("s-recovered");
    expect(banner.hasClass("dsh-hidden")).toBe(true);
    expect(emptyWrap.hasClass("dsh-hidden")).toBe(true);

    await view.onClose();
  });

  it("openSession 进行中显示加载会话提示；并发切换仅最新 epoch 生效", async () => {
    const { view, manager } = createChatViewHarness({
      sessions: [
        { sessionId: "s1", updatedAt: 2 },
        { sessionId: "s2", updatedAt: 1 },
      ],
    });

    let resolveS1!: () => void;
    let resolveS2!: () => void;
    manager.openSession.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveS1 = r;
        })
    );

    const openPromise = view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const emptyWrap = content.findByClass("dsh-empty-wrap")[0];
    expect(emptyWrap.hasClass("dsh-hidden")).toBe(false);
    expect(emptyWrap.allText()).toContain("正在加载会话");

    // 在 s1 尚在加载时，从下拉框切换到 s2
    const select = content.findAll("select")[0];
    manager.openSession.mockImplementationOnce(
      (id: string) =>
        new Promise<void>((r) => {
          resolveS2 = () => {
            manager.currentId = id;
            r();
          };
        })
    );
    select.value = "s2";
    select.dispatch("change");

    // s1 晚到完成不应覆盖 s2 的加载状态
    resolveS1();
    await vi.advanceTimersByTimeAsync(20);
    expect(emptyWrap.hasClass("dsh-hidden")).toBe(false);
    expect(emptyWrap.allText()).toContain("正在加载会话");

    resolveS2();
    await openPromise;
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.currentId).toBe("s2");

    await view.onClose();
  });

  it("停止按钮进入「正在停止…」，随 !running、5s 兜底、cancel 失败复位，并在 onClose 清理定时器", async () => {
    const { view, manager, store } = createChatViewHarness({
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
    });
    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const stopBtn = content.findAll("button").find((b) => b.text === "停止");
    expect(stopBtn).toBeDefined();

    // 让会话处于运行中
    store.applyFollowEvent("s1", {
      type: "event",
      event: { seq: 2, time: 2, type: "turn/start", data: { turn: 1 } },
    });
    await vi.advanceTimersByTimeAsync(200);

    // 1. 点击停止 -> 进入 pending，超过 5s 自动兜底恢复
    stopBtn!.dispatch("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(stopBtn!.disabled).toBe(true);
    expect(stopBtn!.text).toBe("正在停止…");

    await vi.advanceTimersByTimeAsync(5000);
    expect(stopBtn!.disabled).toBe(false);
    expect(stopBtn!.text).toBe("停止");

    // 2. 再次点击停止，收到 turn/end (!view.running) 立即恢复
    stopBtn!.dispatch("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(stopBtn!.disabled).toBe(true);
    store.applyFollowEvent("s1", {
      type: "event",
      event: { seq: 3, time: 3, type: "turn/end", data: { reason: { kind: "aborted" } } },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(stopBtn!.disabled).toBe(false);
    expect(stopBtn!.text).toBe("停止");

    // 3. cancel 抛错时立刻恢复并弹人话错误
    store.applyFollowEvent("s1", {
      type: "event",
      event: { seq: 4, time: 4, type: "turn/start", data: { turn: 2 } },
    });
    await vi.advanceTimersByTimeAsync(200);
    manager.cancel.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:53123"));
    stopBtn!.dispatch("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(stopBtn!.disabled).toBe(false);
    expect(stopBtn!.text).toBe("停止");
    expect(mockNotices.at(-1)).toContain("本机 DSH 似乎没有在运行");

    // 4. pending 中途 onClose() 清理定时器且不抛错
    stopBtn!.dispatch("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(stopBtn!.disabled).toBe(true);
    await view.onClose();
    await vi.advanceTimersByTimeAsync(6000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("view.hasMore=false 立即隐藏「加载更早」；loadOlder 前插补偿滚动高度且普通流式渲染绝不在 DOM 变更后读 scrollHeight", async () => {
    const { view, manager, store } = createChatViewHarness({
      sessions: [{ sessionId: "s-long", updatedAt: 1 }],
    });
    manager.openSession.mockImplementationOnce(async (id: string) => {
      manager.currentId = id;
      store.applyFollowSnapshot(id, {
        type: "snapshot",
        header: { version: 1, id, createdAt: 1 },
        cursor: 5,
        records: [
          {
            type: "event",
            event: {
              seq: 5,
              time: 5,
              type: "user/message",
              data: { id: "u5", content: [{ type: "text", text: "latest" }], source: { kind: "user" } },
            },
          },
        ],
        hasMore: true,
        projections: { asOfSeq: 5, values: { title: "长会话" } },
      });
    });

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const msgEl = content.findByClass("dsh-chat-messages")[0];
    const olderBtn = msgEl.findAll("button")[0];
    expect(olderBtn.hasClass("dsh-hidden-visually")).toBe(false);

    // 模拟用户滚到顶部附近并设置可观测的 scrollHeight 属性
    let currentHeight = 300;
    let heightReads = 0;
    Object.defineProperty(msgEl, "scrollHeight", {
      configurable: true,
      get() {
        heightReads += 1;
        return currentHeight;
      },
    });
    msgEl.clientHeight = 200;
    msgEl.scrollTop = 10;

    // 1. 普通流式事件到达：renderNow 只在 DOM 变更前读 1 次 scrollHeight，变更后绝不再读！
    heightReads = 0;
    store.applyFollowEvent("s-long", {
      type: "event",
      event: { seq: 6, time: 6, type: "assistant/message", data: { message: { id: "a6", content: [{ type: "text", text: "stream" }] } } },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(heightReads).toBe(1);

    // 2. 点击「加载更早」：prepend 后高度从 300 涨到 750 -> scrollTop 应补偿 +450 (=460)
    msgEl.scrollTop = 10;
    manager.loadOlder.mockImplementationOnce(async (id: string) => {
      store.prependHistory(
        id,
        [{ seq: 1, time: 1, type: "user/message", data: { id: "u1", content: [{ type: "text", text: "old" }], source: { kind: "user" } } }],
        false
      );
      currentHeight = 750;
      return false;
    });

    heightReads = 0;
    olderBtn.dispatch("click");
    await vi.advanceTimersByTimeAsync(200);

    // 仅在点击捕获(1) + renderNow 前(1) + renderNow 后补偿(1) 读取，且 scrollTop 精确补偿
    expect(msgEl.scrollTop).toBe(460);
    expect(olderBtn.hasClass("dsh-hidden-visually")).toBe(true);

    // 3. 下一帧普通渲染不再走补偿分支（只读 1 次）
    heightReads = 0;
    store.applyFollowEvent("s-long", {
      type: "event",
      event: { seq: 7, time: 7, type: "user/message", data: { id: "u7", content: [{ type: "text", text: "next" }], source: { kind: "user" } } },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(heightReads).toBe(1);

    // 4. 新打开 hasMore=false 的短会话，初次渲染即隐藏「加载更早」
    manager.openSession.mockImplementationOnce(async (id: string) => {
      manager.currentId = id;
      store.applyFollowSnapshot(id, {
        type: "snapshot",
        header: { version: 1, id, createdAt: 1 },
        cursor: 1,
        records: [
          {
            type: "event",
            event: {
              seq: 1,
              time: 1,
              type: "user/message",
              data: { id: "u1", content: [{ type: "text", text: "short" }], source: { kind: "user" } },
            },
          },
        ],
        hasMore: false,
        projections: { asOfSeq: 1, values: { title: "短会话" } },
      });
    });
    const select = content.findAll("select")[0];
    select.value = "s-short";
    // 预设 options 允许切换
    await (view as unknown as { openConversation(id: string): Promise<void> }).openConversation("s-short");
    await vi.advanceTimersByTimeAsync(200);
    expect(olderBtn.hasClass("dsh-hidden-visually")).toBe(true);

    await view.onClose();
  });

  it("连续审批队列自动推进且后台会话附带来源标签；onClose 后不再弹出后续审批框", async () => {
    const { view, pendingApprovals, titles, emitApprovalsChange } = createChatViewHarness({
      sessions: [
        { sessionId: "s1", updatedAt: 2 },
        { sessionId: "s2", updatedAt: 1 },
      ],
    });
    titles.set("s2", "后台会话 Two");
    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    pendingApprovals.push(
      { eventId: "a1", sessionId: "s1", toolName: "read_file", reason: "读当前" },
      { eventId: "a2", sessionId: "s2", toolName: "write_file", reason: "写后台" },
      { eventId: "a3", sessionId: "s2", toolName: "bash", reason: "关窗后不弹" }
    );
    emitApprovalsChange();

    // 首个弹窗是当前会话 s1（不带后台标签）
    expect(mockModals).toHaveLength(1);
    const modal1 = mockModals[0];
    expect((modal1.contentEl as unknown as MockElement).allText()).not.toContain("来自后台会话");

    // 批准 a1 -> 关闭后微任务立即弹出 a2（带后台会话标签）
    await mockButtonOnClick.at(-1)?.();
    await Promise.resolve();
    expect(mockModals).toHaveLength(2);
    const modal2 = mockModals[1];
    expect((modal2.contentEl as unknown as MockElement).allText()).toContain("后台会话 Two");

    // 先关闭 ChatView，再关闭/批准 modal2 -> queueMicrotask 守卫生效，不会弹出 a3
    await view.onClose();
    await mockButtonOnClick.at(-1)?.();
    await Promise.resolve();
    expect(mockModals).toHaveLength(2);
  });

  it("手动关闭 ApprovalModal / QuestionModal 不得触发无限重弹死循环，仅在决定或已消失后推进队列", async () => {
    const { view, pendingApprovals, pendingQuestions, emitApprovalsChange } = createChatViewHarness({
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
    });
    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    // 1. ApprovalModal：手动 close() 未做决定 -> 下一个微任务不得重新弹出
    pendingApprovals.push(
      { eventId: "a1", sessionId: "s1", toolName: "read_file", reason: "读文件" },
      { eventId: "a2", sessionId: "s1", toolName: "write_file", reason: "写文件" }
    );
    emitApprovalsChange();
    expect(mockModals).toHaveLength(1);

    mockModals[0].close();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);
    expect(mockModals).toHaveLength(1);

    // 再次可见检查打开 a1，此次点击批准 -> resolved=true 立即推进到 a2
    (view as unknown as { maybeShowNextApproval(): void }).maybeShowNextApproval();
    expect(mockModals).toHaveLength(2);
    await mockButtonOnClick.at(-1)?.();
    await Promise.resolve();
    expect(mockModals).toHaveLength(3);

    // 若远端已提前消解 a2，随后用户手动 close() 也应继续推进（此时队列为空，不抛错）
    pendingApprovals.splice(0, pendingApprovals.length);
    mockModals[2].close();
    await Promise.resolve();
    expect(mockModals).toHaveLength(3);

    // 2. QuestionModal：手动 close() 未提交 -> 下一个微任务不得重新弹出
    pendingQuestions.push(
      { eventId: "q1", sessionId: "s1", questions: [{ id: "k1", question: "选", options: [] }] },
      { eventId: "q2", sessionId: "s1", questions: [{ id: "k2", question: "再选", options: [] }] }
    );
    emitApprovalsChange();
    expect(mockModals).toHaveLength(4);

    mockModals[3].close();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);
    expect(mockModals).toHaveLength(4);

    // 再次可见检查打开 q1，此次点击提交 -> resolved=true 立即推进到 q2
    (view as unknown as { maybeShowNextApproval(): void }).maybeShowNextApproval();
    expect(mockModals).toHaveLength(5);
    await mockButtonOnClick.at(-1)?.();
    await Promise.resolve();
    expect(mockModals).toHaveLength(6);

    await view.onClose();
  });

  it("非阻塞启动初连失败后，后台热切/自动连上触发 onConnectionChange 时自动刷新列表、填充下拉并打开首会话（并发守卫不重跑）", async () => {
    const { view, runtime, manager, sessions, emitConnectionChange } = createChatViewHarness({
      muxState: "reconnecting",
      serviceDown: true,
    });
    manager.refresh.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:53123"));

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const select = content.findAll("select")[0];
    expect(select.options.map((o) => o.value)).toEqual([""]);
    expect(manager.currentId).toBeUndefined();

    // 模拟后台连接恢复：refresh 拉回两条会话，且连续两次触发 onConnectionChange
    let resolveRefresh!: () => void;
    manager.refresh.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = () => {
            sessions.push(
              { sessionId: "s-auto-1", updatedAt: 20 },
              { sessionId: "s-auto-2", updatedAt: 10 }
            );
            resolve();
          };
        })
    );
    runtime.muxState = "connected";
    runtime.mux.serviceDown = false;
    emitConnectionChange();
    emitConnectionChange();

    resolveRefresh();
    await vi.advanceTimersByTimeAsync(200);

    expect(manager.refresh).toHaveBeenCalledTimes(2); // 初次失败 1 次 + 连上并发守卫同步 1 次
    expect(manager.openSession).toHaveBeenCalledTimes(1);
    expect(manager.openSession).toHaveBeenCalledWith("s-auto-1");
    expect(select.options.map((o) => o.value)).toEqual(["", "s-auto-1", "s-auto-2"]);
    expect(select.value).toBe("s-auto-1");
    expect(content.findByClass("dsh-empty-wrap")[0].hasClass("dsh-hidden")).toBe(true);

    await view.onClose();
  });

  it("applyBaseUrl 已先刷新会话列表后连接变为 connected 时，renderConnectionState 同步下拉并自动打开首会话", async () => {
    const { view, runtime, manager, sessions, emitConnectionChange } = createChatViewHarness({
      muxState: "reconnecting",
      serviceDown: false,
    });
    manager.refresh.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:53123"));

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    // 模拟 main.ts applyBaseUrl 已经把会话放进 manager.sessions，随后 mux 变为 connected
    sessions.push({ sessionId: "s-hot", updatedAt: 30 });
    runtime.muxState = "connected";
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);

    const select = (view.contentEl as unknown as MockElement).findAll("select")[0];
    expect(select.options.map((o) => o.value)).toEqual(["", "s-hot"]);
    expect(select.value).toBe("s-hot");
    expect(manager.openSession).toHaveBeenCalledWith("s-hot");

    await view.onClose();
  });

  it("面板折叠/隐藏（isShown=false）时不弹审批与提问弹窗；切回可见后自动补弹", async () => {
    const { view, pendingApprovals, pendingQuestions, emitApprovalsChange, emitWorkspaceEvent } =
      createChatViewHarness({
        sessions: [{ sessionId: "s1", updatedAt: 1 }],
      });
    const container = view.containerEl as unknown as MockElement;
    container.shown = false;

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    pendingApprovals.push({ eventId: "a-hide", sessionId: "s1", toolName: "bash", reason: "隐藏时" });
    pendingQuestions.push({ eventId: "q-hide", sessionId: "s1", questions: [{ id: "k1", question: "问", options: [] }] });
    emitApprovalsChange();

    expect(mockModals).toHaveLength(0);

    // 面板恢复可见并触发 layout-change：挂起的审批与提问弹窗随即弹出
    container.shown = true;
    emitWorkspaceEvent("layout-change");
    expect(mockModals).toHaveLength(2);

    await view.onClose();
  });

  it("openSession 失败时头部 <select> 必须回弹到原 currentId，避免下拉与正文会话错位", async () => {
    const { view, manager } = createChatViewHarness({
      sessions: [
        { sessionId: "s1", updatedAt: 2 },
        { sessionId: "s2", updatedAt: 1 },
      ],
    });
    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const select = (view.contentEl as unknown as MockElement).findAll("select")[0];
    expect(select.value).toBe("s1");
    expect(manager.currentId).toBe("s1");

    manager.openSession.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:53123"));
    select.value = "s2";
    select.dispatch("change");
    await vi.advanceTimersByTimeAsync(200);

    expect(manager.currentId).toBe("s1");
    expect(select.value).toBe("s1");
    expect(mockNotices.at(-1)).toContain("本机 DSH 似乎没有在运行");

    await view.onClose();
  });

  it("loadOlder 在途切换会话时，旧会话返回的 hasMore 不得污染新会话的「加载更早」按钮状态", async () => {
    const { view, manager, store } = createChatViewHarness({
      sessions: [
        { sessionId: "s-old", updatedAt: 2 },
        { sessionId: "s-new", updatedAt: 1 },
      ],
    });
    manager.openSession.mockImplementation(async (id: string) => {
      manager.currentId = id;
      store.applyFollowSnapshot(id, {
        type: "snapshot",
        header: { version: 1, id, createdAt: 1 },
        cursor: 2,
        records: [
          {
            type: "event",
            event: {
              seq: 2,
              time: 2,
              type: "user/message",
              data: { id: `u-${id}`, content: [{ type: "text", text: id }], source: { kind: "user" } },
            },
          },
        ],
        hasMore: (id === "s-old" ? true : undefined) as unknown as boolean,
        projections: { asOfSeq: 2, values: { title: id } },
      });
    });

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const msgEl = content.findByClass("dsh-chat-messages")[0];
    const olderBtn = msgEl.findAll("button")[0];
    const select = content.findAll("select")[0];

    let resolveOlder!: (hasMore: boolean) => void;
    manager.loadOlder.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (resolveOlder = resolve))
    );
    olderBtn.dispatch("click");

    // loadOlder("s-old") 未返回前，用户切换到 s-new（hasMore=undefined）
    select.value = "s-new";
    select.dispatch("change");
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.currentId).toBe("s-new");
    expect(olderBtn.hasClass("dsh-hidden-visually")).toBe(false);

    // s-old 的 loadOlder 返回 hasMore=false：不得隐藏 s-new 的按钮
    resolveOlder(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(olderBtn.hasClass("dsh-hidden-visually")).toBe(false);

    await view.onClose();
  });

  it("冷启动 bootstrapping=true 期间旧端口 ECONNREFUSED 不弹误报 Notice，且空态保持「正在连接」直到引导完成", async () => {
    const { view, runtime, manager, emitConnectionChange } = createChatViewHarness({
      muxState: "reconnecting",
      serviceDown: true,
    });
    runtime.bootstrapping = true;
    manager.refresh.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:49876"));

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    // 引导期间绝不误弹「会话列表拉取失败：DSH 未运行」
    expect(mockNotices).toHaveLength(0);
    const content = view.contentEl as unknown as MockElement;
    const emptyWrap = content.findByClass("dsh-empty-wrap")[0];
    expect(emptyWrap.allText()).toContain("正在连接 DSH");

    // 引导结束仍未连上：空态自然切换为「未连接到 DSH」指引
    runtime.bootstrapping = false;
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);
    expect(emptyWrap.allText()).toContain("当前未连接到 DSH");

    await view.onClose();
  });

  it("refreshLanguage 切换为英文后原地刷新头部按钮、输入提示、附件按钮、运行状态与节点文案", async () => {
    const { view, runtime, store } = createChatViewHarness({
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
    });
    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    store.applyFollowEvent("s1", {
      type: "event",
      event: {
        seq: 2,
        time: 2,
        type: "assistant/message",
        data: {
          message: {
            id: "a2",
            content: [{ type: "tool-call", id: "t1", name: "read_file", arguments: "{}" }],
          },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    expect(content.allText()).toContain("新建");
    expect(content.allText()).toContain("停止");
    expect(content.allText()).toContain("read_file（执行中）");
    expect(content.allText()).toContain("📎 添加图片");

    // 模拟用户向上翻看历史（未在底部）：切语言不应提前摘空 DOM 导致跳回底部
    const msgEl = content.findByClass("dsh-chat-messages")[0];
    const nodesEl = content.findByClass("dsh-chat-nodes")[0];
    msgEl.clientHeight = 200;
    msgEl.scrollTop = 40;
    Object.defineProperty(msgEl, "scrollHeight", {
      configurable: true,
      get() {
        // 如果 DOM 在量取前被提前掏空，高度会塌缩回 0（模拟真实浏览器塌缩成 atBottom=true）
        return nodesEl.children.length > 0 ? 800 : 0;
      },
    });

    // 切换为英文并原地刷新
    runtime.i18n = new I18n({}, "en");
    view.refreshLanguage();

    expect(msgEl.scrollTop).toBe(40);
    const textAfter = content.allText();
    expect(textAfter).toContain("New");
    expect(textAfter).toContain("Stop");
    expect(textAfter).toContain("read_file (running)");
    expect(textAfter).toContain("DSH is working…");
    expect(textAfter).toContain("📎 Add image");
    expect(textAfter).not.toContain("新建");
    expect(textAfter).not.toContain("执行中");
    const textarea = content.findAll("textarea")[0] as unknown as { placeholder?: string };
    expect(textarea.placeholder).toContain("Give DSH a task");

    await view.onClose();
  });

  it("服务重绑后立即清空旧模型目录缓存并在新连接就绪时重新拉取新服目录", async () => {
    const { view, runtime, manager, emitConnectionChange } = createChatViewHarness({
      muxState: "connected",
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
      currentId: "s1",
    });
    const makeCat = (id: string) => ({
      ok: true as const,
      value: {
        default: { provider: "p", model: id },
        routableProviders: ["p"],
        groups: [{ id: "p", name: "Provider", models: [{ id, name: id }] }],
        failures: [],
      },
    });
    manager.modelCatalog.mockResolvedValueOnce(makeCat("model-A"));
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 0;

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const modelRow = content.findByClass("dsh-model-row")[0];
    const modelSelect = content.findByClass("dsh-model-select")[0];
    expect(modelRow.hasClass("dsh-hidden")).toBe(false);
    expect(modelSelect.options.map((o) => (o as unknown as MockElement).text)).toEqual(["model-A · Provider"]);

    // 模拟切换连接配置（断开重连中，epoch/url 改变）：应立即清掉旧目录，不继续展示 model-A
    runtime.muxState = "reconnecting";
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://100.64.0.10:8443";
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 1;
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);
    expect(modelRow.hasClass("dsh-hidden")).toBe(true);

    // 新连接就绪：自动拉取并渲染 model-B
    manager.modelCatalog.mockResolvedValueOnce(makeCat("model-B"));
    runtime.muxState = "connected";
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);
    expect(modelRow.hasClass("dsh-hidden")).toBe(false);
    expect(modelSelect.options.map((o) => (o as unknown as MockElement).text)).toEqual(["model-B · Provider"]);

    await view.onClose();
  });

  it("modelCatalog 在途延迟返回时遇到服务切换：立即允许新服拉取且丢弃旧服滞后响应", async () => {
    const { view, runtime, manager, emitConnectionChange } = createChatViewHarness({
      muxState: "connected",
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
      currentId: "s1",
    });
    const makeCat = (id: string) => ({
      ok: true as const,
      value: {
        default: { provider: "p", model: id },
        routableProviders: ["p"],
        groups: [{ id: "p", name: "Provider", models: [{ id, name: id }] }],
        failures: [],
      },
    });
    let resolveSlowA!: (v: ReturnType<typeof makeCat>) => void;
    manager.modelCatalog
      .mockImplementationOnce(() => new Promise((r) => (resolveSlowA = r)))
      .mockResolvedValueOnce(makeCat("model-B"));
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 0;

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(50);

    // 旧服请求尚在途中，用户切换到服务 B 并连接成功
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://100.64.0.10:8443";
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 1;
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);

    const content = view.contentEl as unknown as MockElement;
    const modelSelect = content.findByClass("dsh-model-select")[0];
    expect(modelSelect.options.map((o) => (o as unknown as MockElement).text)).toEqual(["model-B · Provider"]);

    // 旧服延迟返回 model-A：必须被丢弃，不得覆盖 model-B
    resolveSlowA(makeCat("model-A"));
    await vi.advanceTimersByTimeAsync(200);
    expect(modelSelect.options.map((o) => (o as unknown as MockElement).text)).toEqual(["model-B · Provider"]);

    await view.onClose();
  });

  it("跨服切换清空 currentId 与 store 后，新服务会话到达自动打开新会话（避免停留在空白旧页）", async () => {
    const { view, runtime, manager, store, sessions, emitConnectionChange } = createChatViewHarness({
      sessions: [{ sessionId: "old-s1", updatedAt: 1 }],
      currentId: "old-s1",
    });
    store.applyFollowSnapshot("old-s1", {
      type: "snapshot",
      header: { version: 1, id: "old-s1", createdAt: 1 },
      cursor: 0,
      records: [],
      hasMore: false,
      projections: { asOfSeq: 1, values: { title: "旧服会话" } },
    });
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://100.64.0.1:8443";
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 0;

    await view.onOpen();
    expect(manager.openSession).not.toHaveBeenCalled();

    // 模拟跨服切换（syncConnectionConfig 清空 currentId/store，随后新服列表到位）
    sessions.length = 0;
    sessions.push({ sessionId: "new-s1", updatedAt: 10 });
    manager.currentId = undefined;
    store.clearAll();
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://100.64.0.2:8443";
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 1;
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);

    expect(manager.openSession).toHaveBeenCalledWith("new-s1");
    expect(manager.currentId).toBe("new-s1");
    const select = (view.contentEl as unknown as MockElement).findAll("select")[0];
    expect(select.value).toBe("new-s1");

    await view.onClose();
  });

  it("普通 WS 断线重连（含已有命令缓存与在途旧请求滞后失败）及同服 CA 重绑时自动失效并重拉斜杠命令", async () => {
    let cached: CommandDescriptor[] | null = [{ name: "old-cmd", description: "old" }];
    const { view, runtime, manager, store, emitConnectionChange } = createChatViewHarness({
      sessions: [{ sessionId: "s1", updatedAt: 1 }],
      currentId: "s1",
      muxState: "reconnecting",
    });
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 0,
      records: [],
      hasMore: false,
      projections: { asOfSeq: 1, values: { title: "当前会话" } },
    });
    let cmdSeq = 0;
    let activeCmdSeq = 0;
    manager.cachedCommands.mockImplementation(() => cached);
    manager.invalidateCommands.mockImplementation(() => {
      cmdSeq += 1;
      cached = null;
    });

    let rejectSlow!: (err: Error) => void;
    manager.loadCommands
      .mockImplementationOnce(async () => {
        const mySeq = ++cmdSeq;
        activeCmdSeq = mySeq;
        const list = [{ name: "new-cmd", description: "after ws reconnect" }];
        if (mySeq === activeCmdSeq) cached = list;
        return list;
      })
      .mockImplementationOnce(
        () =>
          new Promise<CommandDescriptor[]>((_, reject) => {
            rejectSlow = reject;
          })
      )
      .mockImplementationOnce(async () => {
        const mySeq = ++cmdSeq;
        activeCmdSeq = mySeq;
        const list = [{ name: "recovered-cmd", description: "fresh after in-flight failure" }];
        if (mySeq === activeCmdSeq) cached = list;
        return list;
      });
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://100.64.0.10:8443";
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 0;

    await view.onOpen();
    expect(manager.loadCommands).not.toHaveBeenCalled();

    // 1) 普通 WS 恢复连接（connectionEpoch 不变，且重连前 cached 已有 old-cmd）：必须使旧缓存失效并重拉 new-cmd
    runtime.muxState = "connected";
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.invalidateCommands).toHaveBeenCalledTimes(1);
    expect(manager.loadCommands).toHaveBeenCalledTimes(1);
    expect(cached?.map((c) => c.name)).toEqual(["new-cmd"]);

    // 2) 同服 CA 重绑（connectionEpoch 变更）发起第 2 次请求且尚在途挂起，此时再次 WS 断线重连：
    //    不得因同 sessionId 去重跳过；第 3 次请求立即发出并落地 recovered-cmd，且第 2 次滞后失败不得阻断
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 1;
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(10);
    expect(manager.loadCommands).toHaveBeenCalledTimes(2);

    runtime.muxState = "reconnecting";
    emitConnectionChange();
    runtime.muxState = "connected";
    emitConnectionChange();
    await vi.advanceTimersByTimeAsync(50);
    expect(manager.loadCommands).toHaveBeenCalledTimes(3);
    expect(cached?.map((c) => c.name)).toEqual(["recovered-cmd"]);

    rejectSlow(new Error("stale request rejected"));
    await vi.advanceTimersByTimeAsync(200);
    expect(cached?.map((c) => c.name)).toEqual(["recovered-cmd"]);

    await view.onClose();
  });

  it("openSession 因并发代次提前退出未切换 currentId 时，不加载目标会话命令且标题下拉回正", async () => {
    const { view, manager, store } = createChatViewHarness({
      sessions: [
        { sessionId: "s1", updatedAt: 2 },
        { sessionId: "s2", updatedAt: 1 },
      ],
      currentId: "s1",
    });
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 0,
      records: [],
      hasMore: false,
      projections: { asOfSeq: 1, values: { title: "会话一" } },
    });

    await view.onOpen();
    manager.loadCommands.mockClear();

    // 模拟 openSession("s2") 返回时实际 currentId 仍停留在 "s1"（例如在途打开被竞态取消）
    manager.openSession.mockResolvedValueOnce(undefined);
    const select = (view.contentEl as unknown as MockElement).findAll("select")[0];
    select.value = "s2";
    select.dispatch("change");
    await vi.advanceTimersByTimeAsync(200);

    expect(manager.openSession).toHaveBeenCalledWith("s2");
    expect(manager.loadCommands).not.toHaveBeenCalled();
    expect(manager.currentId).toBe("s1");
    expect(select.value).toBe("s1");

    // 正常切换使 currentId === "s2" 后，必须加载 "s2" 的命令清单
    select.value = "s2";
    select.dispatch("change");
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.currentId).toBe("s2");
    expect(manager.loadCommands).toHaveBeenCalledTimes(1);
    expect(manager.loadCommands).toHaveBeenCalledWith("s2");
    expect(select.value).toBe("s2");

    await view.onClose();
  });

  it("发送含 @file: 消息或未注册斜杠命令回退普通消息期间若连接切换（connectionEpoch / baseUrl 变更），取消向新服务端发送笔记正文、提示用户并回填输入框草稿", async () => {
    const { view, manager, runtime, pluginApp, store } = createChatViewHarness({
      sessions: [{ sessionId: "s-server-a", updatedAt: 1 }],
      currentId: "s-server-a",
    });
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://server-a:8443";
    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 0;

    await view.onOpen();
    await vi.advanceTimersByTimeAsync(50);

    const textarea = (view.contentEl as unknown as MockElement).findAll("textarea")[0];
    expect(textarea).toBeDefined();

    // Case A: 普通消息读取 @file:notes/secret.md 挂起期间切换服务端 -> 不发送 promptContent，提示并回填草稿
    let releaseRead!: (text: string) => void;
    pluginApp.vault.getAbstractFileByPath.mockImplementation((path?: string) =>
      path === "notes/secret.md" ? new TFile() : null
    );
    pluginApp.vault.cachedRead.mockImplementationOnce(
      () => new Promise<string>((resolve) => (releaseRead = resolve))
    );

    mockNotices.length = 0;
    textarea.value = "请总结 @file:notes/secret.md";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);
    expect(pluginApp.vault.cachedRead).toHaveBeenCalledTimes(1);

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 1;
    (runtime.settings as unknown as { dshUrl: string }).dshUrl = "https://server-b:8443";
    releaseRead("机密笔记正文");
    await vi.advanceTimersByTimeAsync(50);

    expect(manager.promptContent).not.toHaveBeenCalled();
    expect(mockNotices).toContain(DEFAULT_STRINGS["chat.connectionChanged"]);
    expect(textarea.value).toBe("请总结 @file:notes/secret.md");

    // Case B: 斜杠命令在服务端判定期间切换服务端并回退为普通消息 -> 不读取文件、不发送 promptContent，提示并回填草稿
    let releaseCmd!: (res: RpcResult<undefined>) => void;
    manager.runCommand.mockImplementationOnce(
      () => new Promise<RpcResult<undefined>>((resolve) => (releaseCmd = resolve))
    );
    mockNotices.length = 0;
    pluginApp.vault.cachedRead.mockClear();
    textarea.value = "/unknown @file:notes/secret.md";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);
    expect(manager.runCommand).toHaveBeenCalledTimes(1);

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 2;
    releaseCmd({ ok: true, value: undefined });
    await vi.advanceTimersByTimeAsync(50);

    expect(pluginApp.vault.cachedRead).not.toHaveBeenCalled();
    expect(manager.promptContent).not.toHaveBeenCalled();
    expect(mockNotices).toContain(DEFAULT_STRINGS["chat.connectionChanged"]);
    expect(textarea.value).toBe("/unknown @file:notes/secret.md");

    // Case C: 发送因连接切换失败时若用户已开始输入下一条内容，保留新输入并在恢复条暂存旧草稿
    let releaseReadC!: (text: string) => void;
    pluginApp.vault.cachedRead.mockImplementationOnce(
      () => new Promise<string>((resolve) => (releaseReadC = resolve))
    );
    mockNotices.length = 0;
    textarea.value = "请总结 @file:notes/secret.md";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);
    textarea.value = "下一条新草稿";

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 3;
    releaseReadC("机密笔记正文");
    await vi.advanceTimersByTimeAsync(50);

    expect(manager.promptContent).not.toHaveBeenCalled();
    expect(mockNotices).toContain(DEFAULT_STRINGS["chat.connectionChanged"]);
    expect(textarea.value).toBe("下一条新草稿");
    const restoreButtons = (view.contentEl as unknown as MockElement).findByClass("dsh-unsent-draft-restore");
    expect(restoreButtons).toHaveLength(1);
    restoreButtons[0].dispatch("click");
    expect(textarea.value).toBe("请总结 @file:notes/secret.md\n下一条新草稿");
    expect((view.contentEl as unknown as MockElement).findByClass("dsh-unsent-draft-bar")).toHaveLength(0);

    // Case D: /clear 与「新建」按钮在连接切换/失败时不静默吞掉操作，且 /clear 会保留输入便于重试
    let releaseNewClear!: (id: string) => void;
    manager.newSession.mockImplementationOnce(
      () => new Promise<string>((resolve) => (releaseNewClear = resolve))
    );
    manager.openSession.mockClear();
    mockNotices.length = 0;
    textarea.value = "/clear";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 4;
    releaseNewClear("s-old-server");
    await vi.advanceTimersByTimeAsync(50);

    expect(manager.openSession).not.toHaveBeenCalled();
    expect(mockNotices).toContain(DEFAULT_STRINGS["chat.actionCancelledByConnectionChange"]);
    expect(mockNotices).not.toContain(DEFAULT_STRINGS["chat.clearDone"]);
    expect(textarea.value).toBe("/clear");

    // 同一连接下 /clear 执行失败也应返还输入并提示清空失败
    mockNotices.length = 0;
    manager.newSession.mockRejectedValueOnce(new Error("clear rpc failed"));
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(50);
    expect(mockNotices.some((msg) => msg.includes("清空会话失败"))).toBe(true);
    expect(textarea.value).toBe("/clear");

    // 同一连接下 /clear 写盘明确失败时，不得假报成功：回滚 inlineEditSessionId、不切会话、返还 /clear 并提示失败
    mockNotices.length = 0;
    manager.openSession.mockClear();
    runtime.settings.values.inlineEditSessionId = "s-inline-old";
    (runtime.settings.save as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("disk failed"));
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(50);
    expect(manager.openSession).not.toHaveBeenCalled();
    expect(mockNotices.some((msg) => msg.includes("清空会话失败") && msg.includes("disk failed"))).toBe(true);
    expect(mockNotices).not.toContain(DEFAULT_STRINGS["chat.clearDone"]);
    expect(runtime.settings.values.inlineEditSessionId).toBe("s-inline-old");
    expect(textarea.value).toBe("/clear");

    // 若前序写盘挂起超时（>100ms 而非抛错），仍放行切会话并提示清空完成（后台 writeChain 继续写最新快照）
    mockNotices.length = 0;
    manager.openSession.mockClear();
    runtime.settings.values.inlineEditSessionId = "s-inline-old";
    (runtime.settings.save as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>(() => {}));
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(150);
    expect(manager.openSession).toHaveBeenCalled();
    expect(mockNotices).toContain(DEFAULT_STRINGS["chat.clearDone"]);
    expect(runtime.settings.values.inlineEditSessionId).toBe("");

    // 头部「新建」按钮在新建途中遇连接切换也应给出取消提示
    let releaseHeaderNew!: (id: string) => void;
    manager.newSession.mockImplementationOnce(
      () => new Promise<string>((resolve) => (releaseHeaderNew = resolve))
    );
    manager.openSession.mockClear();
    mockNotices.length = 0;
    const newBtn = (view.contentEl as unknown as MockElement)
      .findAll("button")
      .find((btn) => btn.text === DEFAULT_STRINGS["chat.new"]);
    expect(newBtn).toBeDefined();
    newBtn!.dispatch("click");
    await vi.advanceTimersByTimeAsync(10);

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 5;
    releaseHeaderNew("s-header-old-server");
    await vi.advanceTimersByTimeAsync(50);

    expect(manager.openSession).not.toHaveBeenCalled();
    expect(mockNotices).toContain(DEFAULT_STRINGS["chat.actionCancelledByConnectionChange"]);

    // Case E: 已提交且服务端已返回成功结果时遇到连接切换（如 /goal 或 prompt 响应返回前刚重绑），
    // 不得假报失败并恢复草稿导致用户重试重复执行；但“未命中命令(fallback)”仍必须阻断向新连接发 prompt
    let releaseGoal!: (res: RpcResult<{ result: { kind: "success"; text: string } }>) => void;
    manager.runCommand.mockImplementationOnce(
      () => new Promise<RpcResult<{ result: { kind: "success"; text: string } }>>((resolve) => (releaseGoal = resolve))
    );
    mockNotices.length = 0;
    textarea.value = "/goal 完成测试";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 6;
    releaseGoal({ ok: true, value: { result: { kind: "success", text: "created" } } });
    await vi.advanceTimersByTimeAsync(50);

    expect(textarea.value).toBe("");
    expect((view.contentEl as unknown as MockElement).findByClass("dsh-unsent-draft-bar")).toHaveLength(0);
    expect(mockNotices).not.toContain(DEFAULT_STRINGS["chat.connectionChanged"]);
    expect(mockNotices.some((msg) => msg.includes("/goal") && msg.includes("已执行"))).toBe(true);

    let releasePrompt!: (res: RpcResult<{ accepted: true }>) => void;
    manager.promptContent.mockImplementationOnce(
      () => new Promise<RpcResult<{ accepted: true }>>((resolve) => (releasePrompt = resolve))
    );
    mockNotices.length = 0;
    textarea.value = "已执行的普通消息";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);

    (manager as unknown as { connectionEpoch: number }).connectionEpoch = 7;
    releasePrompt({ ok: true, value: { accepted: true } });
    await vi.advanceTimersByTimeAsync(50);

    expect(textarea.value).toBe("");
    expect((view.contentEl as unknown as MockElement).findByClass("dsh-unsent-draft-bar")).toHaveLength(0);
    expect(mockNotices).not.toContain(DEFAULT_STRINGS["chat.connectionChanged"]);

    // Case F: Enter 提交时通过 imageLimits 校验，但在异步读取 @file: 期间目标会话的 imageLimits 变严（2→1），
    // 实际发包前必须针对目标会话最新限制拦截，不调用 promptContent、只提示一次，并完整保留文本与全部图片
    const targetSessionId = manager.currentId!;
    store.applyFollowSnapshot(targetSessionId, {
      type: "snapshot",
      header: { version: 1, id: targetSessionId, createdAt: 1 },
      cursor: 1,
      records: [],
      hasMore: false,
      projections: {
        asOfSeq: 1,
        values: {
          title: "图片限制测试",
          imageLimits: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 2 },
        },
      },
    });
    const inputInternal = (
      view as unknown as { input: { pendingImages: ReadyImage[]; renderChips(): void; unsentDraft: string | null; unsentImages: readonly ReadyImage[] } }
    ).input;
    const imgA: ReadyImage = { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 10 };
    const imgB: ReadyImage = { path: "b.png", mediaType: "image/png", data: "BBBB", byteLength: 10 };
    inputInternal.pendingImages = [imgA, imgB];
    inputInternal.renderChips();

    let releaseImageNote!: (text: string) => void;
    pluginApp.vault.cachedRead.mockImplementationOnce(
      () => new Promise<string>((resolve) => (releaseImageNote = resolve))
    );
    manager.promptContent.mockClear();
    mockNotices.length = 0;

    textarea.value = "请看图 @file:notes/secret.md";
    textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(10);
    expect(manager.promptContent).not.toHaveBeenCalled();

    // 异步读文件期间目标会话限制收紧为最多 1 张
    store.applyControlFrame({
      type: "projection",
      sessionId: targetSessionId,
      seq: 2,
      key: "imageLimits",
      value: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 1 },
    });
    releaseImageNote("笔记内容");
    await vi.advanceTimersByTimeAsync(50);

    expect(manager.promptContent).not.toHaveBeenCalled();
    const limitNotices = mockNotices.filter((msg) => msg === "一次最多发送 1 张图片");
    expect(limitNotices).toHaveLength(1);
    expect(textarea.value).toBe("");
    expect(inputInternal.pendingImages).toHaveLength(0);
    expect(inputInternal.unsentDraft).toBe("请看图 @file:notes/secret.md");
    expect(inputInternal.unsentImages).toEqual([imgA, imgB]);

    await view.onClose();
  });
});

describe("DshChatView + SessionManager + DshClient 发包前 imageLimits 同步复核", () => {
  beforeEach(() => {
    vi.useRealTimers();
    mockModals.length = 0;
    mockNotices.length = 0;
    resetMockSettingHandlers();
  });

  it("在凭据获取与 401 重试 TLS 等待期间目标会话收紧 imageLimits：阻断实际 HTTP 发包并完整保留草稿与图片", async () => {
    const requests: string[] = [];
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string; method: string };
        requests.push(parsed.method);
        if (parsed.method === "commands/execute") {
          res.writeHead(401);
          res.end("unauthorized");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "server-response",
            rpcId: parsed.rpcId,
            result: { ok: true, value: { accepted: true } },
          })
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      const store = new SessionStore();
      store.applyFollowSnapshot("s1", {
        type: "snapshot",
        header: { version: 1, id: "s1", createdAt: 1 },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: {
          asOfSeq: 1,
          values: {
            title: "全链路限制测试",
            imageLimits: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 2 },
          },
        },
      });
      const i18n = new I18n();
      const settings = new DshSettings({ loadData: async () => ({}), saveData: async () => {} });
      await settings.load();
      const fakeStream = { rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;

      // 1) session/prompt 在 cookieHeader 异步挂起期间收紧限制（2→1）：服务器收到 0 次请求，完整保留文本与双图
      {
        let cookieStarted!: () => void;
        const cookieStartedPromise = new Promise<void>((r) => (cookieStarted = r));
        let releaseCookie!: () => void;
        const client = new DshClient({
          baseUrl: url,
          cookieHeader: async () => {
            cookieStarted();
            await new Promise<void>((r) => (releaseCookie = r));
            return "cookie-a";
          },
          streamTransport: fakeStream,
        });
        const manager = new SessionManager({
          client,
          store,
          vaultPath: "/vault",
          settings,
          t: (k, p) => i18n.t(k, p),
        });
        manager.currentId = "s1";
        vi.spyOn(manager, "refresh").mockResolvedValue(undefined);
        vi.spyOn(manager, "modelCatalog").mockResolvedValue({
          ok: true,
          value: { default: { provider: "p", model: "m" }, routableProviders: [], groups: [], failures: [] },
        });
        vi.spyOn(manager, "loadCommands").mockResolvedValue([]);

        const pluginApp = {
          vault: {
            on: vi.fn(() => ({})),
            offref: vi.fn(),
            getFiles: vi.fn(() => []),
            getAllFolders: vi.fn(() => []),
            getAbstractFileByPath: vi.fn(() => null),
            cachedRead: vi.fn(async () => ""),
            adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
          },
          workspace: { on: vi.fn(() => ({})), offref: vi.fn() },
        };
        const runtime = {
          plugin: { app: pluginApp },
          settings,
          i18n,
          muxState: "connected" as const,
          mux: { serviceDown: false },
          store,
          manager,
          client,
          approvals: { pendingApprovals: [], pendingQuestions: [], onChange: () => () => {} },
          onConnectionChange: () => () => {},
          retryConnection: vi.fn(async () => false),
        } as unknown as DshRuntime;

        const leaf = new WorkspaceLeaf() as unknown as { app?: unknown };
        leaf.app = pluginApp;
        const view = new DshChatView(leaf as never, runtime);
        await view.onOpen();

        const textarea = (view.contentEl as unknown as MockElement).findAll("textarea")[0];
        const inputInternal = (
          view as unknown as {
            input: {
              pendingImages: ReadyImage[];
              renderChips(): void;
              unsentDraft: string | null;
              unsentImages: readonly ReadyImage[];
            };
          }
        ).input;
        const imgA: ReadyImage = { path: "a.png", mediaType: "image/png", data: "AA", byteLength: 10 };
        const imgB: ReadyImage = { path: "b.png", mediaType: "image/png", data: "BB", byteLength: 10 };
        inputInternal.pendingImages = [imgA, imgB];
        inputInternal.renderChips();
        textarea.value = "看图说明";
        textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });

        await cookieStartedPromise;
        store.applyControlFrame({
          type: "projection",
          sessionId: "s1",
          seq: 2,
          key: "imageLimits",
          value: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 1 },
        });
        releaseCookie();
        await vi.waitFor(() => {
          expect(mockNotices).toContain("一次最多发送 1 张图片");
        });

        expect(requests).toHaveLength(0);
        expect(mockNotices.filter((m) => m === "一次最多发送 1 张图片")).toHaveLength(1);
        expect(inputInternal.unsentDraft).toBe("看图说明");
        expect(inputInternal.unsentImages).toEqual([imgA, imgB]);
        await view.onClose();
      }

      // 2) 带图斜杠命令遇到首次 401 后，在重试 TLS 解析期间限制收紧（2→1）：阻断重试发包，保留文本与双图
      {
        store.applyControlFrame({
          type: "projection",
          sessionId: "s1",
          seq: 3,
          key: "imageLimits",
          value: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 2 },
        });
        mockNotices.length = 0;
        const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
        const yaml = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n");
        const auth = new DshCookieAuth({ baseUrl: url, readCredentialsFile: async () => yaml });
        let tlsCalls = 0;
        let retryTlsStarted!: () => void;
        const retryTlsStartedPromise = new Promise<void>((r) => (retryTlsStarted = r));
        let releaseRetryTls!: () => void;
        const client = new DshClient({
          baseUrl: url,
          auth,
          tls: async () => {
            tlsCalls += 1;
            if (tlsCalls === 2) {
              retryTlsStarted();
              await new Promise<void>((r) => (releaseRetryTls = r));
            }
            return {};
          },
          streamTransport: fakeStream,
        });
        const manager = new SessionManager({
          client,
          store,
          vaultPath: "/vault",
          settings,
          t: (k, p) => i18n.t(k, p),
        });
        manager.currentId = "s1";
        vi.spyOn(manager, "refresh").mockResolvedValue(undefined);
        vi.spyOn(manager, "modelCatalog").mockResolvedValue({
          ok: true,
          value: { default: { provider: "p", model: "m" }, routableProviders: [], groups: [], failures: [] },
        });
        vi.spyOn(manager, "loadCommands").mockResolvedValue([]);

        const pluginApp = {
          vault: {
            on: vi.fn(() => ({})),
            offref: vi.fn(),
            getFiles: vi.fn(() => []),
            getAllFolders: vi.fn(() => []),
            getAbstractFileByPath: vi.fn(() => null),
            cachedRead: vi.fn(async () => ""),
            adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
          },
          workspace: { on: vi.fn(() => ({})), offref: vi.fn() },
        };
        const runtime = {
          plugin: { app: pluginApp },
          settings,
          i18n,
          muxState: "connected" as const,
          mux: { serviceDown: false },
          store,
          manager,
          client,
          approvals: { pendingApprovals: [], pendingQuestions: [], onChange: () => () => {} },
          onConnectionChange: () => () => {},
          retryConnection: vi.fn(async () => false),
        } as unknown as DshRuntime;

        const leaf = new WorkspaceLeaf() as unknown as { app?: unknown };
        leaf.app = pluginApp;
        const view = new DshChatView(leaf as never, runtime);
        await view.onOpen();

        const textarea = (view.contentEl as unknown as MockElement).findAll("textarea")[0];
        const inputInternal = (
          view as unknown as {
            input: {
              pendingImages: ReadyImage[];
              renderChips(): void;
              unsentDraft: string | null;
              unsentImages: readonly ReadyImage[];
            };
          }
        ).input;
        const imgA: ReadyImage = { path: "a.png", mediaType: "image/png", data: "AA", byteLength: 10 };
        const imgB: ReadyImage = { path: "b.png", mediaType: "image/png", data: "BB", byteLength: 10 };
        inputInternal.pendingImages = [imgA, imgB];
        inputInternal.renderChips();
        textarea.value = "/goal 看图";
        textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });

        await retryTlsStartedPromise;
        store.applyControlFrame({
          type: "projection",
          sessionId: "s1",
          seq: 4,
          key: "imageLimits",
          value: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 1 },
        });
        releaseRetryTls();
        await vi.waitFor(() => {
          expect(mockNotices).toContain("一次最多发送 1 张图片");
        });

        expect(requests).toEqual(["commands/execute"]);
        expect(mockNotices.filter((m) => m === "一次最多发送 1 张图片")).toHaveLength(1);
        expect(inputInternal.unsentDraft).toBe("/goal 看图");
        expect(inputInternal.unsentImages).toEqual([imgA, imgB]);
        await view.onClose();
      }

      // 3) 关闭 ChatView 时正在等待凭据，随后放行凭据但因视图已关闭被同步阻断 → 重新打开 ChatView 可立即恢复在途失败草稿与图片
      {
        store.applyControlFrame({
          type: "projection",
          sessionId: "s1",
          seq: 5,
          key: "imageLimits",
          value: { ...FALLBACK_IMAGE_LIMITS, maxImagesPerMessage: 2 },
        });
        const requestsBefore = requests.length;
        let cookieStarted!: () => void;
        const cookieStartedPromise = new Promise<void>((r) => (cookieStarted = r));
        let releaseCookie!: () => void;
        const client = new DshClient({
          baseUrl: url,
          cookieHeader: async () => {
            cookieStarted();
            await new Promise<void>((r) => (releaseCookie = r));
            return "cookie-closed";
          },
          streamTransport: fakeStream,
        });
        const manager = new SessionManager({
          client,
          store,
          vaultPath: "/vault",
          settings,
          t: (k, p) => i18n.t(k, p),
        });
        manager.currentId = "s1";
        vi.spyOn(manager, "refresh").mockResolvedValue(undefined);
        vi.spyOn(manager, "modelCatalog").mockResolvedValue({
          ok: true,
          value: { default: { provider: "p", model: "m" }, routableProviders: [], groups: [], failures: [] },
        });
        vi.spyOn(manager, "loadCommands").mockResolvedValue([]);

        const pluginApp = {
          vault: {
            on: vi.fn(() => ({})),
            offref: vi.fn(),
            getFiles: vi.fn(() => []),
            getAllFolders: vi.fn(() => []),
            getAbstractFileByPath: vi.fn(() => null),
            cachedRead: vi.fn(async () => ""),
            adapter: { list: vi.fn(async () => ({ files: [], folders: [] })) },
          },
          workspace: { on: vi.fn(() => ({})), offref: vi.fn() },
        };
        const runtime = {
          plugin: { app: pluginApp },
          settings,
          i18n,
          muxState: "connected" as const,
          mux: { serviceDown: false },
          store,
          manager,
          client,
          unsentDrafts: new UnsentDraftStore(),
          approvals: { pendingApprovals: [], pendingQuestions: [], onChange: () => () => {} },
          onConnectionChange: () => () => {},
          retryConnection: vi.fn(async () => false),
        } as unknown as DshRuntime;

        const leaf1 = new WorkspaceLeaf() as unknown as { app?: unknown };
        leaf1.app = pluginApp;
        const view1 = new DshChatView(leaf1 as never, runtime);
        await view1.onOpen();

        const textarea1 = (view1.contentEl as unknown as MockElement).findAll("textarea")[0];
        const inputInternal1 = (
          view1 as unknown as {
            input: { pendingImages: ReadyImage[]; renderChips(): void };
          }
        ).input;
        const imgA: ReadyImage = { path: "close-a.png", mediaType: "image/png", data: "CC", byteLength: 10 };
        inputInternal1.pendingImages = [imgA];
        inputInternal1.renderChips();
        textarea1.value = "关窗在途草稿";
        textarea1.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false, preventDefault: vi.fn() });

        await cookieStartedPromise;
        await view1.onClose();
        releaseCookie();
        await vi.waitFor(() => {
          expect(runtime.unsentDrafts?.batches).toHaveLength(1);
        });
        expect(requests).toHaveLength(requestsBefore);

        // 重开全新 ChatView：立即展示暂存草稿与图片，点击恢复即可回到输入框继续编辑发送
        const leaf2 = new WorkspaceLeaf() as unknown as { app?: unknown };
        leaf2.app = pluginApp;
        const view2 = new DshChatView(leaf2 as never, runtime);
        await view2.onOpen();

        const content2 = view2.contentEl as unknown as MockElement;
        const restoreBtn = content2.findByClass("dsh-unsent-draft-restore");
        expect(restoreBtn).toHaveLength(1);
        restoreBtn[0].dispatch("click");

        const textarea2 = content2.findAll("textarea")[0];
        const inputInternal2 = (
          view2 as unknown as {
            input: { pendingImages: ReadyImage[] };
          }
        ).input;
        expect(textarea2.value).toBe("关窗在途草稿");
        expect(inputInternal2.pendingImages).toEqual([imgA]);
        expect(content2.findByClass("dsh-unsent-draft-bar")).toHaveLength(0);

        // 恢复后尚未发送就再次关闭视图，第三次重开仍可找回编辑区未发的正文与图片
        await view2.onClose();
        expect(runtime.unsentDrafts?.batches).toEqual([{ text: "关窗在途草稿", images: [imgA] }]);

        const leaf3 = new WorkspaceLeaf() as unknown as { app?: unknown };
        leaf3.app = pluginApp;
        const view3 = new DshChatView(leaf3 as never, runtime);
        await view3.onOpen();
        const content3 = view3.contentEl as unknown as MockElement;
        const restoreBtn3 = content3.findByClass("dsh-unsent-draft-restore");
        expect(restoreBtn3).toHaveLength(1);
        restoreBtn3[0].dispatch("click");
        expect(content3.findAll("textarea")[0].value).toBe("关窗在途草稿");
        expect(
          (view3 as unknown as { input: { pendingImages: ReadyImage[] } }).input.pendingImages
        ).toEqual([imgA]);
        runtime.unsentDrafts?.dispose();
        await view3.onClose();
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
