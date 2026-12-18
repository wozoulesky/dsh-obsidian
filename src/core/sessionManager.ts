import { DshClient, type DshCallOptions } from "../transport/client";
import { RemoteStreamError } from "../transport/muxStream";
import { SessionStore } from "./store";
import { narrowCommandDescriptors } from "./commands";
import { DshSettings } from "../settings";
import { expandHistoryRecords } from "../transport/chunkRows";
import type {
  CommandDescriptor,
  CommandExecution,
  CommandSubmitAttachment,
  CreateGoalRequest,
  CreateGoalResult,
  EditGoalRequest,
  GoalRef,
  GoalView,
  ModelCatalog,
  ModelSelection,
  PromptContentPart,
  PromptResult,
  RpcResult,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionListResult,
  SessionSelectModelValue,
  SessionSummary,
} from "../transport/types";

/**
 * 会话层本地错误码（**稳定契约**：UI 按 code 映射 i18n 文案）。
 *
 * 与 `RpcError.code` 同构（`域/短横线短语`），但来源是本层自己判定的协议/参数问题，
 * 不是服务端返回的码——两者语义不要混用（服务端码原样透传，不改写）。
 */
export const SESSION_ERROR_CODES = {
  /** follow 流在首帧（snapshot）到达前就结束了：服务端违约或连接瞬断。 */
  followEndedBeforeFirstFrame: "session/follow-ended-before-first-frame",
  /** follow 首帧不是 snapshot：服务端协议违约，无法建立折叠基线。 */
  followFirstFrameNotSnapshot: "session/follow-first-frame-not-snapshot",
  /** 待发送内容为空（本地拒绝，避免 gateway/arguments-invalid 噪音）。 */
  invalidContent: "invalid-content",
} as const;

export type SessionErrorCode = (typeof SESSION_ERROR_CODES)[keyof typeof SESSION_ERROR_CODES];

/**
 * 会话层本地错误：带稳定 `code` + **英文兜底** `message`（不 import i18n，见 auth.ts 同名说明）。
 */
export class SessionError extends Error {
  constructor(readonly code: SessionErrorCode, message: string, readonly cause?: unknown) {
    super(message);
    this.name = "SessionError";
  }
}

export interface SessionManagerDeps {
  client: DshClient;
  store: SessionStore;
  vaultPath: string;
  settings: DshSettings;
  /** 本地化函数；用于会话标题回退等 UI 文案。 */
  t: (key: string, params?: Record<string, string | number>) => string;
  /**
   * 重连对账后，先前正在流式的内容未能复原时回调（TASK-032 C4）。
   *
   * 场景：**服务端重启**时，进行中的回合从未落库（session log 里只有 user/message），
   * 服务端自己也无法续传，故快照里没有这段文本——重连对账会摘掉半截气泡。
   * 这是忠实于 durable log 的正确行为，但"文字静默消失"会造成困惑，故通知一次。
   *
   * 注意与「仅客户端重连」区分：后者服务端仍持有在飞 attempt，快照带
   * `assistantStream.activeAttempt`，由 `seedAssistantStream` 复原文本 → **不触发**本回调。
   */
  onInterruptedTurnDropped?: (sessionId: string) => void;
}

/**
 * 「流式文本是否幸存」的前缀采样长度（TASK-032 C4）。
 * 取 40 字符：短到足以在服务端落库的文本里稳定命中，长到足以避免偶然重合。
 */
const STREAM_LOSS_PREFIX_SAMPLE = 40;

export class SessionManager {
  /** 会话列表（只读；由 `refresh()` 整体替换，索引同步重建）。 */
  private items: SessionSummary[] = [];
  /** sessionId → 摘要索引：`sessionTitle` 每次头部渲染都要调用，避免 O(n) 线性查找。 */
  private byId = new Map<string, SessionSummary>();
  currentId: string | undefined;

  /** 会话列表（vault 绑定置顶，其余按 updatedAt 降序）。 */
  get sessions(): SessionSummary[] {
    return this.items;
  }

  /**
   * 0.1.5 `assistant-stream` 能力位：
   * - `null` 未知 → 首次带参探测；
   * - `true` 服务端接受（0.1.5+）；
   * - `false` 服务端拒绝该字段（0.1.2-rc.1 等旧版对 args 严格校验）→ 之后一律不带参。
   */
  private assistantStreamSupported: boolean | null = null;
  /**
   * 0.2.2 `session/follow` `activate` 能力位：
   * - `null` 未知 → 首次带 `activate: true` 探测；
   * - `true` 服务端接受（0.2.2+）；
   * - `false` 服务端拒绝该字段（≤ 0.2.1 对 args 严格校验）→ 之后不带 `activate`。
   */
  private activateSupported: boolean | null = null;
  /** 列表刷新代次：换绑入口或并发刷新时递增，防止旧入口慢响应倒序覆盖新列表。 */
  private refreshEpoch = 0;
  /** 服务端能力与命令缓存代次：resetCapabilities() 时递增，供视图使旧服务模型目录失效。 */
  private capabilityEpoch = 0;
  /** 跨服务端切换代次：resetForServerSwitch() 时递增，防止旧服滞后分页写回新服空白视图。 */
  private serverScopeEpoch = 0;
  /** 命令清单拉取序号：防止并发/跨重连响应乱序覆盖最新缓存。 */
  private commandLoadSeq = 0;
  private latestCommandSeq = new Map<string, number>();
  private connectionChangeListeners = new Set<() => void>();

  get connectionEpoch(): number {
    return this.capabilityEpoch;
  }

  /** 订阅连接/服务端能力代次变更（resetCapabilities / resetForServerSwitch 时同步触发，供在途任务立即中止）。 */
  onConnectionEpochChange(listener: () => void): () => void {
    this.connectionChangeListeners.add(listener);
    return () => {
      this.connectionChangeListeners.delete(listener);
    };
  }

  /** 使已缓存的斜杠命令清单与在途拉取序号整体失效（物理重连或配置重绑时调用）。 */
  invalidateCommands(): void {
    this.commandLoadSeq += 1;
    this.commands.clear();
    this.latestCommandSeq.clear();
  }

  /** 重置服务端能力记忆位（换绑 DSH 地址或升级服务端后调用，使下次 follow 重新协商）；同时使在途列表刷新与命令缓存失效。 */
  resetCapabilities(): void {
    this.assistantStreamSupported = null;
    this.activateSupported = null;
    this.refreshEpoch += 1;
    this.capabilityEpoch += 1;
    this.invalidateCommands();
    for (const listener of Array.from(this.connectionChangeListeners)) {
      try {
        listener();
      } catch {
        /* 单个监听器异常不影响其余状态重置 */
      }
    }
  }

  /** 跨服务端切换时重置会话列表、当前会话、持久化内联会话 ID 与视图缓存，避免新服务复用旧服务残留会话。 */
  resetForServerSwitch(): void {
    this.resetCapabilities();
    this.serverScopeEpoch += 1;
    this.openEpoch += 1;
    const prevOpen = this.activeOpen;
    this.activeOpen = null;
    if (prevOpen) {
      for (const listener of Array.from(prevOpen.listeners)) {
        prevOpen.listeners.delete(listener);
        listener({ epoch: prevOpen.epoch, sessionId: prevOpen.sessionId, succeeded: false });
      }
    }
    for (const entry of this.inFlightResyncs.values()) {
      entry.waitersAbort.abort();
    }
    this.inFlightResyncs.clear();
    this.sessionFollowEpoch.clear();
    this.activeInlineSessionId = undefined;
    this.abortAllFollows();
    this.currentId = undefined;
    this.items = [];
    this.byId.clear();
    if (this.deps.settings.values.inlineEditSessionId) {
      this.deps.settings.values.inlineEditSessionId = "";
      void this.deps.settings.save().catch(() => undefined);
    }
    this.deps.store.clearAll();
  }

  constructor(private deps: SessionManagerDeps) {}

  private get client(): DshClient {
    return this.deps.client;
  }

  private isVaultBound(s: SessionSummary): boolean {
    if (!s.cwd) return false;
    // 统一成 "/" 归一：Windows 用 "\\"，macOS/Linux 用 "/"，不能硬编码一种分隔符
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const cwd = norm(s.cwd);
    const vault = norm(this.deps.vaultPath);
    return cwd === vault || cwd.startsWith(vault + "/");
  }

  private displayTitle(s: SessionSummary): string {
    // 标题优先读 store（含轻量标题缓存，不受重视图 LRU 淘汰影响），list 字段作兜底。
    const viewTitle = this.deps.store.getTitle(s.sessionId);
    if (typeof viewTitle === "string" && viewTitle.length > 0) return viewTitle;
    const title = s.projections?.values?.title;
    if (typeof title === "string" && title.length > 0) return title;
    return this.deps.t("chat.sessionFallback", { id: s.sessionId.slice(0, 8) });
  }

  /** 拉取会话列表；过滤 subagent / side 内部会话，vault 绑定置顶，其余按 updatedAt 降序。 */
  async refresh(): Promise<void> {
    const epoch = ++this.refreshEpoch;
    let res: RpcResult<SessionListResult>;
    try {
      res = await this.client.list();
    } catch (err) {
      if (epoch !== this.refreshEpoch) return;
      throw err;
    }
    if (epoch !== this.refreshEpoch) return;
    if (!res.ok) throw new Error(res.error.message);
    const items = res.value.items.filter((s) => s.origin !== "subagent" && s.origin !== "side");
    items.sort((a, b) => {
      const va = this.isVaultBound(a) ? 0 : 1;
      const vb = this.isVaultBound(b) ? 0 : 1;
      if (va !== vb) return va - vb;
      return b.updatedAt - a.updatedAt;
    });
    this.items = items;
    // 索引与列表同源重建：两者永远一起更新，避免索引陈旧导致标题错配
    this.byId.clear();
    for (const s of items) this.byId.set(s.sessionId, s);
  }

  sessionTitle(sessionId: string): string {
    const summary = this.byId.get(sessionId);
    if (summary) return this.displayTitle(summary);
    // 列表尚无该会话（新建未刷新）时也读 store 标题兜底
    const viewTitle = this.deps.store.getTitle(sessionId);
    if (typeof viewTitle === "string" && viewTitle.length > 0) return viewTitle;
    return this.deps.t("chat.sessionFallback", { id: sessionId.slice(0, 8) });
  }

  /** 创建 cwd=vault 的新会话。 */
  async newSession(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    const scopeEpoch = this.serverScopeEpoch;
    const res = opts
      ? await this.client.create({ cwd: this.deps.vaultPath }, opts)
      : await this.client.create({ cwd: this.deps.vaultPath });
    if (!res.ok) throw new Error(res.error.message);
    if (this.serverScopeEpoch === scopeEpoch) {
      if (opts?.signal || opts?.timeoutMs !== undefined) {
        if (!opts.signal?.aborted) {
          void this.refresh().catch(() => undefined);
        }
      } else {
        await this.refresh().catch(() => undefined); // 创建已成功，列表刷新失败不阻塞
      }
    }
    return res.value.sessionId;
  }

  /** 会话是否存在：follow 探测（maxMessages:1）——snapshot → true；session/not-found → false。 */
  async exists(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const stream = await this.client.openStream<SessionFollowFrame>(
        "session/follow",
        { request: { address: { kind: "session", sessionId }, maxMessages: 1 } },
        controller.signal
      );
      const iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      await iterator.return?.(undefined);
      controller.abort(); // 探测完即断，避免残留订阅
      return !first.done && first.value.type === "snapshot";
    } catch (err) {
      // 新契约错误码带斜杠：session/not-found（旧码 session-not-found 已失效）
      if (err instanceof RemoteStreamError && err.code === "session/not-found") return false;
      return false; // 其它错误（transport/断线）按"不可用"处理，触发重建
    } finally {
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
    }
  }

  private openEpoch = 0;
  private activeOpen: {
    readonly epoch: number;
    readonly sessionId: string;
    readonly listeners: Set<(res: { epoch: number; sessionId: string; succeeded: boolean }) => void>;
  } | null = null;
  private activeInlineSessionId: string | undefined;
  /** 每个会话的活跃 follow 句柄（AbortController）；切换/重开/resync 时 abort 旧代。 */
  private followControllers = new Map<string, AbortController>();
  /** 每个会话独立的 follow 代次：防止滞后 resync 与新 openSession / 新 resync 互相覆盖。 */
  private sessionFollowEpoch = new Map<string, number>();
  /** 同会话同能力代次下的在途重同步任务，避免并发重同步互相中止。 */
  private inFlightResyncs = new Map<
    string,
    {
      readonly capabilityEpoch: number;
      readonly controller: AbortController;
      readonly waitersAbort: AbortController;
      inline: boolean;
      waiters: number;
      readonly promise: Promise<"ok" | "not-found" | "failed">;
    }
  >();

  private nextSessionFollowEpoch(sessionId: string): number {
    const next = (this.sessionFollowEpoch.get(sessionId) ?? 0) + 1;
    this.sessionFollowEpoch.set(sessionId, next);
    return next;
  }

  get pendingOpenSessionId(): string | undefined {
    return this.activeOpen?.sessionId;
  }

  get pendingOpenWaiterCount(): number {
    return this.activeOpen?.listeners.size ?? 0;
  }

  hasActiveFollow(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return false;
    const controller = this.followControllers.get(sessionId);
    return controller !== undefined && !controller.signal.aborted;
  }

  /** 标记当前正在执行内联编辑的会话，避免切换前台会话时误断其结果事件流；结束时若既非当前前台会话也非在途打开目标会话则立即回收后台流。 */
  setActiveInlineSession(sessionId: string | undefined): void {
    const prev = this.activeInlineSessionId;
    this.activeInlineSessionId = sessionId;
    if (
      prev &&
      prev !== sessionId &&
      prev !== this.currentId &&
      prev !== this.activeOpen?.sessionId
    ) {
      this.abortFollow(prev);
    }
  }

  private awaitPendingOpenOnce(
    target: NonNullable<SessionManager["activeOpen"]>,
    signal?: AbortSignal
  ): Promise<
    | { aborted: true }
    | { aborted: false; result: { epoch: number; sessionId: string; succeeded: boolean } }
  > {
    if (signal?.aborted) {
      return Promise.resolve({ aborted: true });
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        target.listeners.delete(onDone);
        resolve({ aborted: true });
      };
      const onDone = (result: { epoch: number; sessionId: string; succeeded: boolean }) => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ aborted: false, result });
      };
      target.listeners.add(onDone);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 等待当前在途的 openSession 收敛（若无在途打开则立即返回 hadPending=false；signal 中止时立即移除监听并返回 aborted=true）。 */
  async waitForPendingOpen(
    signal?: AbortSignal
  ): Promise<{ hadPending: boolean; succeeded: boolean; aborted?: boolean }> {
    type PendingOpen = NonNullable<SessionManager["activeOpen"]>;
    let current: PendingOpen | null = this.activeOpen;
    if (!current) return { hadPending: false, succeeded: false };
    if (signal?.aborted) return { hadPending: true, succeeded: false, aborted: true };
    let last = { epoch: 0, sessionId: "", succeeded: false };
    while (current) {
      const awaited: PendingOpen = current;
      const step = await this.awaitPendingOpenOnce(awaited, signal);
      if (step.aborted) {
        return { hadPending: true, succeeded: false, aborted: true };
      }
      last = step.result;
      const next: PendingOpen | null = this.activeOpen;
      if (!next || next === awaited) break;
      current = next;
    }
    return { hadPending: true, succeeded: last.succeeded };
  }

  /** 中止并按控制器身份清理对应会话 follow 句柄，防止失效控制器残留在映射中。 */
  private releaseFollowController(sessionId: string, controller: AbortController): void {
    controller.abort();
    if (this.followControllers.get(sessionId) === controller) {
      this.followControllers.delete(sessionId);
    }
  }

  /** 中止指定会话的活跃 follow。 */
  private abortFollow(sessionId: string): void {
    const old = this.followControllers.get(sessionId);
    if (old) {
      this.releaseFollowController(sessionId, old);
    }
  }

  /** 切换当前会话：在 nextSessionId 首帧提交前保留已提交 currentId 与在途内联编辑流，仅回收未提交的旧在途打开或孤儿流。 */
  private abortForegroundFollows(nextSessionId: string): void {
    for (const [id, controller] of Array.from(this.followControllers.entries())) {
      if (
        id !== nextSessionId &&
        (id === this.currentId ||
          id === this.activeInlineSessionId ||
          this.inFlightResyncs.get(id)?.inline === true)
      ) {
        continue;
      }
      this.releaseFollowController(id, controller);
    }
  }

  /** 切换服务端等全局清理场景：中止全部 follow。 */
  private abortAllFollows(): void {
    for (const controller of this.followControllers.values()) controller.abort();
    this.followControllers.clear();
  }

  /**
   * 打开 follow 流并取首帧（含 0.2.2 `activate` 与 0.1.5 `assistant-stream` 两级能力探测）。
   *
   * - 0.2.2+ 新增可选 `activate: true`（在后台激活非运行会话），≤ 0.2.1 不认识会报 `gateway/arguments-invalid`；
   * - 0.1.5+ 新增可选 `assistantStream: true`（流式增量帧），0.1.2-rc.1 不认识也会报 `gateway/arguments-invalid`。
   * 降级顺序：先去掉 `activate`（保留 `assistantStream`），若仍被拒再去掉 `assistantStream`。
   * 注意：错误帧在**迭代时**才抛出（不是 openStream 时），故探测必须包住首次 next()。
   */
  private async openFollowSeeded(
    sessionId: string,
    signal: AbortSignal,
    opts: { activate?: boolean } = {}
  ): Promise<{ iterator: AsyncIterator<SessionFollowFrame>; first: IteratorResult<SessionFollowFrame> }> {
    const attempt = async (withAssistantStream: boolean, withActivate: boolean) => {
      const request: SessionFollowRequest = {
        address: { kind: "session", sessionId },
        maxMessages: this.deps.settings.values.historyPageSize,
        ...(withAssistantStream ? { assistantStream: true as const } : {}),
        ...(withActivate ? { activate: true } : {}),
      };
      const stream = await this.client.openStream<SessionFollowFrame>("session/follow", { request }, signal);
      const iterator = stream[Symbol.asyncIterator]();
      if (signal.aborted) {
        await iterator.return?.().catch(() => undefined);
        return { iterator, first: { done: true, value: undefined as never } };
      }
      return { iterator, first: await iterator.next() };
    };

    let withAssistantStream = this.assistantStreamSupported !== false;
    let withActivate = opts.activate === true && this.activateSupported !== false;

    while (true) {
      try {
        const opened = await attempt(withAssistantStream, withActivate);
        if (withAssistantStream) this.assistantStreamSupported = true;
        if (withActivate) this.activateSupported = true;
        return opened;
      } catch (err) {
        if (err instanceof RemoteStreamError && err.code === "gateway/arguments-invalid") {
          if (withActivate) {
            this.activateSupported = false;
            withActivate = false;
            continue;
          }
          if (withAssistantStream) {
            this.assistantStreamSupported = false;
            withAssistantStream = false;
            continue;
          }
        }
        throw err;
      }
    }
  }

  /** 切换当前会话：follow 首帧 snapshot 播种视图，后台消费 event 帧。 */
  async openSession(sessionId: string): Promise<void> {
    const epoch = ++this.openEpoch;
    const followEpoch = this.nextSessionFollowEpoch(sessionId);
    const listeners = new Set<(res: { epoch: number; sessionId: string; succeeded: boolean }) => void>();
    const pendingOpen = { epoch, sessionId, listeners };
    this.activeOpen = pendingOpen;
    this.abortForegroundFollows(sessionId);
    const controller = new AbortController();
    this.followControllers.set(sessionId, controller);
    let succeeded = false;
    try {
      const { iterator, first } = await this.openFollowSeeded(sessionId, controller.signal, { activate: true });
      if (epoch !== this.openEpoch || this.sessionFollowEpoch.get(sessionId) !== followEpoch) {
        this.releaseFollowController(sessionId, controller);
        void iterator.return?.().catch(() => undefined); // 驱动物理层 cancel（终审 M-4 收口）
        return; // 竞态守卫：期间已切换到其他会话或服务端切换
      }
      this.deps.store.dropView(sessionId); // 重建干净视图再播种
      if (controller.signal.aborted) {
        this.releaseFollowController(sessionId, controller);
        void iterator.return?.().catch(() => undefined); // 丢弃路径收口：驱动 cancel，避免 inbox 残留至断线
        return;
      }
      if (first.done) {
        void iterator.return?.().catch(() => undefined);
        throw new SessionError(
          SESSION_ERROR_CODES.followEndedBeforeFirstFrame,
          "DSH follow stream ended before the first frame"
        );
      }
      const frame = first.value;
      if (frame.type !== "snapshot") {
        // 协议违约：首帧必须是 snapshot（服务端保证），否则后续折叠无基线
        void iterator.return?.().catch(() => undefined);
        throw new SessionError(
          SESSION_ERROR_CODES.followFirstFrameNotSnapshot,
          "DSH follow stream first frame is not a snapshot"
        );
      }
      const prevCurrentId = this.currentId;
      this.currentId = sessionId;
      if (
        prevCurrentId &&
        prevCurrentId !== sessionId &&
        prevCurrentId !== this.activeInlineSessionId &&
        this.inFlightResyncs.get(prevCurrentId)?.inline !== true
      ) {
        this.abortFollow(prevCurrentId);
      }
      this.deps.store.applyFollowSnapshot(sessionId, frame);
      this.consumeFollow(sessionId, controller, iterator);
      succeeded = true;
    } catch (err) {
      this.releaseFollowController(sessionId, controller);
      if (this.activeOpen === pendingOpen) {
        this.activeOpen = null;
      }
      if (
        epoch === this.openEpoch &&
        this.currentId !== undefined &&
        this.currentId !== sessionId &&
        !this.hasActiveFollow(this.currentId)
      ) {
        void this.resyncSession(this.currentId).catch(() => undefined);
      }
      if (epoch === this.openEpoch) throw err; // 本代仍是最新：错误抛给调用方（chatView Notice）
    } finally {
      if (this.activeOpen === pendingOpen) {
        this.activeOpen = null;
      }
      const openResult = { epoch, sessionId, succeeded };
      for (const listener of Array.from(listeners)) {
        listeners.delete(listener);
        listener(openResult);
      }
    }
  }

  /** 后台消费 follow 的 event / assistant-stream 帧；异常静默清理句柄（重连由 main.ts 触发 resync）。 */
  private consumeFollow(
    sessionId: string,
    controller: AbortController,
    iterator: AsyncIterator<SessionFollowFrame>
  ): void {
    void (async () => {
      try {
        while (true) {
          const next = await iterator.next();
          if (controller.signal.aborted) return;
          if (next.done) return;
          const frame = next.value;
          if (frame.type === "event") {
            this.deps.store.applyFollowEvent(sessionId, frame);
          } else if (frame.type === "assistant-stream") {
            // 0.1.5 瞬态增量通道（带参成功时才有帧）
            this.deps.store.applyFollowAssistantStream(sessionId, frame.frame);
          }
          // snapshot 不应在首帧之后再次出现：忽略
        }
      } catch {
        /* RemoteStreamError / RemoteStreamCarrierError / abort：静默结束 */
      } finally {
        await iterator.return?.().catch(() => undefined); // 触发物理层 cancel 帧
        if (this.followControllers.get(sessionId) === controller) {
          this.followControllers.delete(sessionId);
        }
        controller.abort();
      }
    })();
  }

  private attachResyncWaiter(
    sessionId: string,
    entry: {
      readonly capabilityEpoch: number;
      readonly controller: AbortController;
      readonly waitersAbort: AbortController;
      inline: boolean;
      waiters: number;
      readonly promise: Promise<"ok" | "not-found" | "failed">;
    },
    signal?: AbortSignal,
    mapResult?: (res: "ok" | "not-found" | "failed") => "ok" | "not-found" | "failed"
  ): Promise<"ok" | "not-found" | "failed"> {
    if (signal?.aborted) {
      return Promise.resolve("failed");
    }
    entry.waiters += 1;
    let settled = false;
    const releaseWaiter = (abortedByCaller: boolean) => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortedByCaller && entry.waiters === 0) {
        if (this.inFlightResyncs.get(sessionId) === entry) {
          this.inFlightResyncs.delete(sessionId);
        }
        entry.waitersAbort.abort();
        this.releaseFollowController(sessionId, entry.controller);
      }
    };
    if (!signal) {
      return entry.promise.then((res) => {
        releaseWaiter(false);
        return mapResult ? mapResult(res) : res;
      });
    }
    return new Promise<"ok" | "not-found" | "failed">((resolve) => {
      const onAbort = () => {
        releaseWaiter(true);
        resolve("failed");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then((res) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        releaseWaiter(false);
        resolve(mapResult ? mapResult(res) : res);
      });
    });
  }

  /** 同会话并发重同步入口的同步检查：若已有有效在途重同步则返回合并 Promise，无则同步返回 null 以便零微任务窗口抢占登记。 */
  private findJoinableResync(
    sessionId: string,
    isInline: boolean,
    signal?: AbortSignal
  ): Promise<"ok" | "not-found" | "failed"> | null {
    const existing = this.inFlightResyncs.get(sessionId);
    if (!existing || existing.capabilityEpoch !== this.capabilityEpoch || existing.controller.signal.aborted) {
      return null;
    }
    if (isInline) {
      existing.inline = true;
    }
    return this.attachResyncWaiter(sessionId, existing, signal, (shared) => {
      if (shared !== "failed") return shared;
      return this.hasActiveFollow(sessionId) ? "ok" : "failed";
    });
  }

  private async waitOpenThenResync(
    sessionId: string,
    computeIsInline: () => boolean,
    signal?: AbortSignal
  ): Promise<"ok" | "not-found" | "failed"> {
    if (signal?.aborted) return "failed";
    const pending = await this.waitForPendingOpen(signal);
    if (pending.aborted || signal?.aborted) return "failed";
    if (this.currentId === sessionId && pending.succeeded && this.hasActiveFollow(sessionId)) {
      return "ok";
    }
    const raced = this.findJoinableResync(sessionId, computeIsInline(), signal);
    if (raced) return raced;
    return this.startSingleResync(sessionId, computeIsInline, signal);
  }

  /** 重连后重新拉取尾页并重建视图（用于 current 会话与内联编辑会话）；合并同会话并发重同步并清理失败句柄。 */
  resyncSession(
    sessionId: string,
    opts?: { inline?: boolean; signal?: AbortSignal }
  ): Promise<"ok" | "not-found" | "failed"> {
    if (opts?.signal?.aborted) {
      return Promise.resolve("failed");
    }
    const computeIsInline = (): boolean => {
      const inlineId = this.deps.settings.values.inlineEditSessionId;
      return (
        opts?.inline === true ||
        this.activeInlineSessionId === sessionId ||
        (Boolean(inlineId) && sessionId === inlineId && (this.currentId !== sessionId || this.activeOpen !== null))
      );
    };
    const joinPromise = this.findJoinableResync(sessionId, computeIsInline(), opts?.signal);
    if (joinPromise) {
      return joinPromise;
    }
    if (this.activeOpen?.sessionId === sessionId) {
      if (!computeIsInline()) {
        return Promise.resolve("failed");
      }
      return this.waitOpenThenResync(sessionId, computeIsInline, opts?.signal);
    }
    return this.startSingleResync(sessionId, computeIsInline, opts?.signal);
  }

  private startSingleResync(
    sessionId: string,
    computeIsInline: () => boolean,
    signal?: AbortSignal
  ): Promise<"ok" | "not-found" | "failed"> {
    if (signal?.aborted) {
      return Promise.resolve("failed");
    }
    const entryInline = computeIsInline();
    if (!entryInline && (this.activeOpen !== null || (this.currentId !== undefined && this.currentId !== sessionId))) {
      return Promise.resolve("failed");
    }

    const followEpoch = this.nextSessionFollowEpoch(sessionId);
    this.abortFollow(sessionId);
    // 重连前正在流式、且已有内容的文本（用于判定它是否被服务端丢弃）
    const streamedText = this.streamingTextOf(sessionId);
    const controller = new AbortController();
    this.followControllers.set(sessionId, controller);

    let resolveShared!: (res: "ok" | "not-found" | "failed") => void;
    const sharedPromise = new Promise<"ok" | "not-found" | "failed">((r) => {
      resolveShared = r;
    });
    const entry = {
      capabilityEpoch: this.capabilityEpoch,
      controller,
      waitersAbort: new AbortController(),
      inline: entryInline,
      waiters: 0,
      promise: sharedPromise,
    };
    this.inFlightResyncs.set(sessionId, entry);
    const isEffectiveInline = (): boolean => entry.inline || computeIsInline();

    void (async () => {
      let outcome: "ok" | "not-found" | "failed" = "failed";
      try {
        const { iterator, first } = await this.openFollowSeeded(sessionId, controller.signal, { activate: true });
        const effectiveInline = isEffectiveInline();
        if (
          controller.signal.aborted ||
          this.sessionFollowEpoch.get(sessionId) !== followEpoch ||
          (!effectiveInline && (this.activeOpen !== null || (this.currentId !== undefined && this.currentId !== sessionId)))
        ) {
          this.releaseFollowController(sessionId, controller);
          void iterator.return?.().catch(() => undefined);
          if (
            entry.waiters > 0 &&
            !entry.waitersAbort.signal.aborted &&
            effectiveInline &&
            this.activeOpen?.sessionId === sessionId
          ) {
            const pending = await this.waitForPendingOpen(entry.waitersAbort.signal);
            if (!pending.aborted && this.currentId === sessionId && pending.succeeded && this.hasActiveFollow(sessionId)) {
              outcome = "ok";
              return outcome;
            }
          }
          outcome = "failed";
          return outcome;
        }
        if (first.done || first.value.type !== "snapshot") {
          this.releaseFollowController(sessionId, controller);
          void iterator.return?.().catch(() => undefined);
          outcome = "failed"; // 服务端暂不可用/协议异常时清除失败句柄并静默放弃，允许下一次恢复重试
          return outcome;
        }
        this.deps.store.dropView(sessionId);
        this.deps.store.applyFollowSnapshot(sessionId, first.value);
        this.notifyIfStreamedTextLost(sessionId, streamedText);
        this.consumeFollow(sessionId, controller, iterator);
        outcome = "ok";
        return outcome;
      } catch (err) {
        const wasAborted = controller.signal.aborted;
        this.releaseFollowController(sessionId, controller);
        const effectiveInline = isEffectiveInline();
        if (
          wasAborted &&
          entry.waiters > 0 &&
          !entry.waitersAbort.signal.aborted &&
          effectiveInline &&
          this.activeOpen?.sessionId === sessionId
        ) {
          const pending = await this.waitForPendingOpen(entry.waitersAbort.signal);
          if (!pending.aborted && this.currentId === sessionId && pending.succeeded && this.hasActiveFollow(sessionId)) {
            outcome = "ok";
            return outcome;
          }
        }
        if (
          !wasAborted &&
          this.sessionFollowEpoch.get(sessionId) === followEpoch &&
          err instanceof RemoteStreamError &&
          err.code === "session/not-found"
        ) {
          if (this.currentId === sessionId) {
            this.currentId = undefined;
          }
          if (this.deps.settings.values.inlineEditSessionId === sessionId) {
            this.deps.settings.values.inlineEditSessionId = "";
            void this.deps.settings.save().catch(() => undefined);
          }
          this.deps.store.dropView(sessionId);
          outcome = "not-found";
          return outcome;
        }
        outcome = "failed";
        return outcome;
      } finally {
        if (this.inFlightResyncs.get(sessionId) === entry) {
          this.inFlightResyncs.delete(sessionId);
        }
        resolveShared(outcome);
      }
    })();

    return this.attachResyncWaiter(sessionId, entry, signal);
  }

  /** 当前是否有一个正在流式、且已产出文本的 assistant 节点；返回其文本（无则空串）。 */
  private streamingTextOf(sessionId: string): string {
    const view = this.deps.store.getView(sessionId);
    if (!view) return "";
    for (let i = view.nodes.length - 1; i >= 0; i--) {
      const node = view.nodes[i];
      if (node.kind !== "assistant") continue;
      return node.streaming ? node.text : "";
    }
    return "";
  }

  /**
   * 重连对账后判断先前流式文本是否已不在视图中，是则通知一次。
   *
   * 用前缀采样而非全等：服务端若在断线期间正常落库了同一回合，快照里的文本会以相同前缀出现
   * （那种情况不算丢失，不该打扰用户）。文本很短时采样即全文，等价于全等。
   */
  private notifyIfStreamedTextLost(sessionId: string, streamedText: string): void {
    if (streamedText.length === 0) return;
    const sample = streamedText.slice(0, STREAM_LOSS_PREFIX_SAMPLE);
    const view = this.deps.store.getView(sessionId);
    const survived = (view?.nodes ?? []).some((n) => n.kind === "assistant" && n.text.includes(sample));
    if (!survived) this.deps.onInterruptedTurnDropped?.(sessionId);
  }

  /** 加载更早一页；返回是否还有更早内容。 */
  async loadOlder(sessionId: string): Promise<boolean> {
    const scopeEpoch = this.serverScopeEpoch;
    const view = this.deps.store.ensureView(sessionId);
    // 新契约 page：throughSeq 必填（窗口尾 cursor，恒 ≤ 服务端 log 尾）；beforeSeq 为窗口最小 seq，
    // host 取严格早于 beforeSeq 的更早页。throughSeq:-1 恒空页，勿用。
    const throughSeq = view.lastSeq;
    const beforeSeq = view.firstSeq >= 0 ? view.firstSeq : 0;
    const res = await this.client.page({
      address: { kind: "session", sessionId },
      throughSeq,
      beforeSeq,
      maxMessages: this.deps.settings.values.historyPageSize,
    });
    if (this.serverScopeEpoch !== scopeEpoch) {
      return this.deps.store.getView(sessionId)?.hasMore ?? false;
    }
    if (!res.ok) throw new Error(res.error.message);
    this.deps.store.prependHistory(sessionId, expandHistoryRecords(res.value.records), res.value.hasMore);
    return res.value.hasMore;
  }

  async prompt(
    sessionId: string,
    text: string,
    mode: "queue" | "steer" = "queue",
    opts?: DshCallOptions
  ): Promise<RpcResult<PromptResult>> {
    return this.promptContent(sessionId, [{ type: "text", text }], mode, opts);
  }

  /**
   * 发送富内容 prompt（TASK-030 项 3）：文本 + 图片（内联 base64）content 块。
   *
   * 线上要求"至少一个非空白 text 块或附件"，故**空数组不发**（返回一个本地错误结果，
   * 不浪费一次 RPC，也避免服务端 gateway/arguments-invalid 的噪音）。
   */
  async promptContent(
    sessionId: string,
    content: readonly PromptContentPart[],
    mode: "queue" | "steer" = "queue",
    opts?: DshCallOptions
  ): Promise<RpcResult<PromptResult>> {
    if (content.length === 0) {
      return {
        ok: false,
        error: { code: SESSION_ERROR_CODES.invalidContent, message: "Nothing to send" },
      };
    }
    const payload = { sessionId, mode, content: [...content] };
    return opts ? this.client.prompt(payload, opts) : this.client.prompt(payload);
  }

  async cancel(sessionId: string): Promise<RpcResult<{ accepted: true }>> {
    return this.client.cancel({ sessionId });
  }

  /* ---- TASK-030 项 1：模型目录 / 切换 ---- */

  /**
   * 目录拉取（宿主级，与会话无关）。
   * 刻意**不缓存**：目录会随 `llm/adapters-updated`、设置变更而变，调用点是"打开面板"与
   * "用户重新选择"，频率极低，缓存只会带来陈旧数据。
   */
  async modelCatalog(): Promise<RpcResult<ModelCatalog>> {
    return this.client.modelCatalog();
  }

  /** 切换当前会话的模型 / 推理档位（host 在下一次提示词组装边界消费该选择）。 */
  async selectModel(
    sessionId: string,
    selection: ModelSelection
  ): Promise<RpcResult<SessionSelectModelValue>> {
    return this.client.selectModel({ sessionId, ...selection });
  }

  /* ---- TASK-030 项 2：命令 ---- */

  /** 命令清单缓存（按会话：命令可注册在 agent 作用域，不同会话清单可能不同）。 */
  private commands = new Map<string, CommandDescriptor[]>();

  /** 已缓存的命令清单；`null` = 尚未成功拉取（UI 退回内置兜底清单）。 */
  cachedCommands(sessionId: string): CommandDescriptor[] | null {
    return this.commands.get(sessionId) ?? null;
  }

  /**
   * 拉取并缓存命令清单（`commands/list`，参数平铺 `{agentId}`）。
   * 失败时抛错但**保留旧缓存**——联想退回上一次可信清单比清空更接近真相。
   */
  async loadCommands(sessionId: string): Promise<CommandDescriptor[]> {
    const epoch = this.capabilityEpoch;
    const seq = ++this.commandLoadSeq;
    this.latestCommandSeq.set(sessionId, seq);
    const res = await this.client.listCommands(sessionId);
    if (!res.ok) throw new Error(res.error.message);
    const list = narrowCommandDescriptors(res.value);
    if (this.capabilityEpoch === epoch && this.latestCommandSeq.get(sessionId) === seq) {
      this.commands.set(sessionId, list);
    }
    return list;
  }

  /**
   * 执行一条斜杠命令（`commands/execute`，参数平铺 `{agentId,line,submittedAttachments}`）。
   * 返回 `undefined` 值表示未命中任何命令（调用方回退为普通 prompt）。
   */
  async runCommand(
    sessionId: string,
    line: string,
    submittedAttachments: CommandSubmitAttachment[] = [],
    opts?: DshCallOptions
  ): Promise<RpcResult<CommandExecution | undefined>> {
    return opts
      ? this.client.executeCommand(sessionId, line, submittedAttachments, opts)
      : this.client.executeCommand(sessionId, line, submittedAttachments);
  }

  /* ---- TASK-030 项 4：目标（goals/*，参数全部平铺） ---- */

  async goalGet(sessionId: string): Promise<RpcResult<GoalView | undefined>> {
    return this.client.goalGet(sessionId);
  }

  async goalCreate(sessionId: string, request: CreateGoalRequest): Promise<RpcResult<CreateGoalResult>> {
    return this.client.goalCreate(sessionId, request);
  }

  async goalEdit(sessionId: string, ref: GoalRef, request: EditGoalRequest): Promise<RpcResult<GoalView>> {
    return this.client.goalEdit(sessionId, ref, request);
  }

  async goalPause(sessionId: string, ref: GoalRef): Promise<RpcResult<GoalView>> {
    return this.client.goalPause(sessionId, ref);
  }

  async goalResume(sessionId: string, ref: GoalRef): Promise<RpcResult<GoalView>> {
    return this.client.goalResume(sessionId, ref);
  }

  async goalComplete(sessionId: string, ref: GoalRef): Promise<RpcResult<GoalView>> {
    return this.client.goalComplete(sessionId, ref);
  }

  async goalClear(sessionId: string, ref: GoalRef): Promise<RpcResult<GoalRef>> {
    return this.client.goalClear(sessionId, ref);
  }
}
