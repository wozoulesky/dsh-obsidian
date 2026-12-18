import { createSessionView, foldAssistantStreamFrame, foldEvent, narrowContextPressure, narrowTodos, narrowTokenUsage, type SessionView } from "./eventFold";
import { narrowGoal, narrowImageLimits, narrowModelSelection } from "./sessionProjections";
import type { AssistantStreamFrame, ProjectionsBlock, SessionControlFrame, SessionEvent, SessionFollowFrame } from "../transport/types";
import { expandHistoryRecords } from "../transport/chunkRows";
import { expandAssistantStream } from "../transport/assistantStream";

interface ProjectionCell {
  value: unknown;
  seq: number;
}

const DEFAULT_MAX_CACHED_SESSIONS = 32;
/** 轻量会话标题缓存上限：独立于重视图 LRU，避免 >32 个会话时下拉退化成「会话 xxxxxxxx」。 */
const MAX_CACHED_TITLES = 512;

const CONSUMED_PROJECTION_KEYS = new Set([
  "title",
  "plan",
  "tokenUsage",
  "contextPressure",
  "todos",
  "modelSelection",
  "imageLimits",
  "goal",
]);

export interface SessionStoreOptions {
  maxCachedSessions?: number;
}

/** 全会话视图模型仓库：follow/control 帧与历史页的统一入口，higher-seq-wins 投影语义。 */
export class SessionStore {
  private views = new Map<string, SessionView>();
  private projections = new Map<string, Map<string, ProjectionCell>>();
  /** 轻量标题缓存（含 higher-seq-wins 水位）：views LRU 淘汰时不丢标题也不退化水位。 */
  private titles = new Map<string, { value: string; seq: number }>();
  private listeners = new Set<() => void>();
  private readonly maxCachedSessions: number;
  private protectedIds = new Set<string>();

  constructor(opts?: SessionStoreOptions) {
    const raw = opts?.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.maxCachedSessions = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_CACHED_SESSIONS;
  }

  /** 登记受保护的会话 ID（如当前打开会话与内联编辑会话），LRU 淘汰时永不驱逐。 */
  setProtectedSessionIds(ids: Iterable<string>): void {
    this.protectedIds = new Set(ids);
    this.evictIfNeeded();
  }

  private touchSession(sessionId: string): void {
    const view = this.views.get(sessionId);
    if (view) {
      this.views.delete(sessionId);
      this.views.set(sessionId, view);
    }
    const proj = this.projections.get(sessionId);
    if (proj) {
      this.projections.delete(sessionId);
      this.projections.set(sessionId, proj);
    }
  }

  private recordTitle(sessionId: string, title: string, seq: number): boolean {
    const prev = this.titles.get(sessionId);
    if (prev && prev.seq > seq) return false;
    this.titles.delete(sessionId);
    this.titles.set(sessionId, { value: title, seq });
    if (this.titles.size > MAX_CACHED_TITLES) {
      for (const id of this.titles.keys()) {
        if (this.titles.size <= MAX_CACHED_TITLES) break;
        if (this.protectedIds.has(id) || this.views.has(id)) continue;
        this.titles.delete(id);
      }
    }
    return true;
  }

  private evictIfNeeded(): void {
    if (this.views.size <= this.maxCachedSessions) return;
    for (const id of this.views.keys()) {
      if (this.views.size <= this.maxCachedSessions) break;
      if (this.protectedIds.has(id)) continue;
      const evicted = this.views.get(id);
      if (evicted?.title && !this.titles.has(id)) {
        this.recordTitle(id, evicted.title, evicted.lastSeq);
      }
      this.views.delete(id);
      this.projections.delete(id);
    }
  }

  /** 注册变更监听，返回解除函数（视图关闭时必须调用，避免泄漏）。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (err) {
        console.error("[dsh-bridge] store 监听器异常:", err);
      }
    }
  }

  ensureView(sessionId: string): SessionView {
    let view = this.views.get(sessionId);
    if (!view) {
      view = createSessionView(sessionId);
      const cachedTitle = this.titles.get(sessionId)?.value;
      if (cachedTitle) view.title = cachedTitle;
      this.views.set(sessionId, view);
      this.evictIfNeeded();
    } else {
      this.touchSession(sessionId);
    }
    return view;
  }

  getView(sessionId: string): SessionView | undefined {
    return this.views.get(sessionId);
  }

  /** 读取会话标题：优先读活视图，视图已被 LRU 淘汰时回退到轻量标题缓存。 */
  getTitle(sessionId: string): string | null {
    return this.views.get(sessionId)?.title ?? this.titles.get(sessionId)?.value ?? null;
  }

  /**
   * 应用一个投影单元（higher-seq-wins）；返回 true 表示视图可见状态发生了变化（调用方才需要 notify）。
   *
   * 消费的投影键（TASK-029/030）：`title` / `plan` / `tokenUsage` / `contextPressure` / `todos` /
   * `modelSelection` / `imageLimits` / `goal`。
   * 其余键（token-meter 的 contextBreakdown、turnOutline、agentTeam、inbox 等）直接忽略，
   * 且不为未消费键分配 `views`/`projections` 条目。
   * 每个新键都先**收窄**再写入：畸形负载一律 return false（视图保持上一个可信值），
   * 于是"字段有值"恒等于"数据可信"，UI 无需再做防御（仍是可选字段）。
   */
  applyProjection(sessionId: string, key: string, value: unknown, seq: number): boolean {
    if (!CONSUMED_PROJECTION_KEYS.has(key)) return false;
    if (key === "title") {
      if (typeof value !== "string" || value.length === 0) return false;
      const prevTitle = this.titles.get(sessionId);
      if (prevTitle && prevTitle.seq > seq) return false;
    }
    const prevCells = this.projections.get(sessionId);
    const prev = prevCells?.get(key);
    if (prev && prev.seq > seq) return false; // higher-seq-wins
    const view = this.ensureView(sessionId);
    const cells = this.projections.get(sessionId) ?? new Map<string, ProjectionCell>();
    cells.set(key, { value, seq });
    this.projections.set(sessionId, cells);
    if (key === "title") {
      if (typeof value === "string" && value.length > 0) {
        this.recordTitle(sessionId, value, seq);
        view.title = value;
        return true;
      }
      return false;
    }
    if (key === "plan") {
      if (typeof value !== "object" || value === null) return false;
      const plan = value as { active?: boolean; pending?: boolean };
      view.plan = { active: plan.active === true, pending: plan.pending === true };
      return true;
    }
    if (key === "tokenUsage") {
      const usage = narrowTokenUsage(value);
      if (!usage) return false;
      view.usage = usage;
      return true;
    }
    if (key === "contextPressure") {
      const pressure = narrowContextPressure(value);
      if (!pressure) return false; // 真机会话确实会下发 `{}`（无样本）——不写入即不渲染
      view.contextPressure = pressure;
      return true;
    }
    if (key === "todos") {
      const todos = narrowTodos(value);
      if (todos === undefined) return false;
      view.todos = todos; // null=已清空，与事件路径（turn/start 清零）语义一致
      return true;
    }
    if (key === "modelSelection") {
      const selection = narrowModelSelection(value);
      if (selection === undefined) return false;
      view.modelSelection = selection;
      return true;
    }
    if (key === "imageLimits") {
      const limits = narrowImageLimits(value);
      if (limits === undefined) return false;
      view.imageLimits = limits;
      return true;
    }
    if (key === "goal") {
      const goal = narrowGoal(value);
      if (goal === undefined) return false;
      view.goal = goal; // null=无目标（合法值，UI 隐藏目标条）
      return true;
    }
    return false;
  }

  /**
   * 播种 follow 快照（批 4）：展开 chunkrow → 折叠进视图；snapshot.projections 逐键播种
   * （title/plan/tokenUsage/contextPressure/todos 以 asOfSeq 为水位，higher-seq-wins）。
   *
   * 顺序要紧：先折叠事件、再播种投影——投影是 asOfSeq 处的**权威折叠结果**，
   * 因此快照里那条 `turn/start`（事件路径会清空 todos）不会盖掉投影里的当前清单。
   */
  applyFollowSnapshot(sessionId: string, frame: Extract<SessionFollowFrame, { type: "snapshot" }>): void {
    const view = this.ensureView(sessionId);
    view.hasMore = frame.hasMore;
    for (const event of expandHistoryRecords(frame.records)) foldEvent(view, event);
    this.applyProjectionsBlock(sessionId, frame.projections);
    this.seedAssistantStream(view, frame);
    this.notify();
  }

  /**
   * 播种快照里的在飞 attempt（0.1.5 `assistantStream.activeAttempt`）：断线重连时正在流式的
   * 文本被恢复，而不是等 durable assistant/message 到达才出现。
   */
  private seedAssistantStream(view: SessionView, frame: Extract<SessionFollowFrame, { type: "snapshot" }>): void {
    const attempt = frame.assistantStream?.activeAttempt;
    if (!attempt) return;
    view.running = true;
    foldAssistantStreamFrame(view, {
      type: "start",
      attemptId: attempt.attemptId,
      revision: frame.assistantStream?.revision ?? 0,
      startedAfterSeq: attempt.startedAfterSeq,
      turn: attempt.turn,
      step: attempt.step,
    });
    for (const chunk of expandAssistantStream(attempt.stream)) {
      foldAssistantStreamFrame(view, { type: "chunk", attemptId: attempt.attemptId, revision: 0, index: attempt.nextIndex, time: 0, chunk });
    }
  }

  /** follow 流的瞬态 assistant 增量帧（0.1.5）：仅折叠进已存在的视图（与 applyFollowEvent 同语义）。 */
  applyFollowAssistantStream(sessionId: string, frame: AssistantStreamFrame): void {
    const view = this.views.get(sessionId);
    if (!view) return;
    this.touchSession(sessionId);
    foldAssistantStreamFrame(view, frame);
    this.notify();
  }

  /** follow 流的事件帧：仅折叠进已存在的视图（未打开会话不物化，沿用旧 session/event 语义）。 */
  applyFollowEvent(sessionId: string, frame: Extract<SessionFollowFrame, { type: "event" }>): void {
    const view = this.views.get(sessionId);
    if (!view) return;
    this.touchSession(sessionId);
    foldEvent(view, frame.event);
    this.notify();
  }

  /**
   * 消费 session/control 流帧（批 4）：baseline 全量播种队列/投影（投影允许播种含未打开会话；
   * 队列仅物化到已存在视图）；增量帧对应更新（兼容 0.2.2 批量 projection.changes 与旧单键帧）。
   * jobs 帧忽略（插件不展示任务）。
   */
  applyControlFrame(frame: SessionControlFrame): void {
    if (typeof frame !== "object" || frame === null) return;
    let changed = false;
    switch (frame.type) {
      case "baseline": {
        const value = frame.value;
        if (typeof value !== "object" || value === null) break;
        // 队列只作用于帧开始前已存在的视图：投影允许播种（会物化未打开会话），
        // 若按播种后的视图集合处理队列，未打开会话也会被队列物化（违反旧语义）。
        const existing = new Set(this.views.keys());
        // DSH 0.1.7-rc.1 起 baseline 只下发 projections，queues/jobs 已移除。
        // 必须容错取默认值：否则 Object.entries(undefined) 抛 TypeError，
        // 且会连带跳过本帧剩余逻辑与 notify()（数据进库但 UI 不重绘）。
        for (const [sessionId, block] of Object.entries(value.projections ?? {})) {
          changed = this.applyProjectionsBlock(sessionId, block) || changed;
        }
        for (const [sessionId, items] of Object.entries(value.queues ?? {})) {
          if (!existing.has(sessionId)) continue;
          const view = this.views.get(sessionId);
          if (!view) continue;
          view.queueItems = items;
          this.touchSession(sessionId);
          changed = true;
        }
        break;
      }
      case "queue": {
        const view = this.views.get(frame.sessionId);
        if (!view) break;
        view.queueItems = frame.items;
        this.touchSession(frame.sessionId);
        changed = true;
        break;
      }
      case "projection": {
        if (typeof frame.sessionId !== "string" || typeof frame.seq !== "number" || !Number.isFinite(frame.seq)) {
          break;
        }
        if ("changes" in frame && Array.isArray(frame.changes)) {
          for (const item of frame.changes) {
            if (typeof item === "object" && item !== null) {
              const key: unknown = Reflect.get(item, "key");
              if (typeof key === "string") {
                const val: unknown = Reflect.get(item, "val");
                changed = this.applyProjection(frame.sessionId, key, val, frame.seq) || changed;
              }
            }
          }
        } else if ("key" in frame && typeof frame.key === "string") {
          changed = this.applyProjection(frame.sessionId, frame.key, frame.value, frame.seq);
        }
        break;
      }
      case "jobs":
        break; // 忽略
    }
    if (changed) this.notify();
  }

  /** 播种一个投影块（逐键 applyProjection，水位为 block.asOfSeq）。 */
  private applyProjectionsBlock(sessionId: string, block: ProjectionsBlock): boolean {
    if (typeof block !== "object" || block === null || typeof block.values !== "object" || block.values === null) {
      return false;
    }
    let changed = false;
    for (const [key, value] of Object.entries(block.values)) {
      changed = this.applyProjection(sessionId, key, value, block.asOfSeq) || changed;
    }
    return changed;
  }

  /**
   * 前插一页更早的历史：在 store 内重建视图（折叠旧页 + 拼接现有节点），
   * 保证 lastSeq/running/title/plan/queueItems 状态一致，并 notify 一次。
   * 计划状态启发式：现有页若未观察到任何计划状态则沿用旧页的。
   */
  prependHistory(sessionId: string, events: SessionEvent[], hasMore?: boolean): void {
    const current = this.views.get(sessionId);
    const rebuilt = createSessionView(sessionId);
    for (const event of events) foldEvent(rebuilt, event);
    if (current) {
      rebuilt.nodes = [...rebuilt.nodes, ...current.nodes];
      if (current.lastSeq > rebuilt.lastSeq) rebuilt.lastSeq = current.lastSeq;
      if (rebuilt.firstSeq === -1 && current.firstSeq >= 0) rebuilt.firstSeq = current.firstSeq;
      // 尾页视图代表会话当前的权威运行态（含在飞 assistantStream 播种），
      // 前插更早的历史页绝不能把已空闲会话复活成 running=true（如旧页残留未配对的崩溃 turn/start）。
      rebuilt.running = current.running;
      if (current.lastTurnStartSeq > rebuilt.lastTurnStartSeq) rebuilt.lastTurnStartSeq = current.lastTurnStartSeq;
      if (current.lastTurnEndSeq > rebuilt.lastTurnEndSeq) rebuilt.lastTurnEndSeq = current.lastTurnEndSeq;
      rebuilt.title = current.title ?? rebuilt.title;
      rebuilt.plan = current.plan.active || current.plan.pending ? current.plan : rebuilt.plan;
      rebuilt.queueItems = current.queueItems;
      if (current.hasMore !== undefined) rebuilt.hasMore = current.hasMore;
      // 投影态一律以尾页视图为准（前插的是更早的事件，旧页可能折叠出过期的 todo/write）。
      // 仅在新字段**有值**时覆盖：undefined 表示"从未收到该投影"，此时保留旧页折叠结果更接近真相。
      if (current.usage !== undefined) rebuilt.usage = current.usage;
      if (current.contextPressure !== undefined) rebuilt.contextPressure = current.contextPressure;
      if (current.todos !== undefined) rebuilt.todos = current.todos;
      // 注意 goal 的 `null`（无目标）也是明确语义，故判定用 !== undefined 而非真值判断
      if (current.modelSelection !== undefined) rebuilt.modelSelection = current.modelSelection;
      if (current.imageLimits !== undefined) rebuilt.imageLimits = current.imageLimits;
      if (current.goal !== undefined) rebuilt.goal = current.goal;
    }
    if (hasMore !== undefined) rebuilt.hasMore = hasMore;
    this.views.delete(sessionId);
    this.views.set(sessionId, rebuilt);
    this.touchSession(sessionId);
    this.evictIfNeeded();
    this.notify();
  }

  /** 在 store 内设置标题并 notify（供历史尾页投影播种使用）。 */
  setTitle(sessionId: string, title: string): void {
    const view = this.views.get(sessionId);
    if (!view) return;
    this.touchSession(sessionId);
    view.title = title;
    if (title.length > 0) {
      const prevSeq = this.titles.get(sessionId)?.seq ?? view.lastSeq;
      this.recordTitle(sessionId, title, prevSeq);
    }
    this.notify();
  }

  /** 清空单个会话视图与其投影单元（重连重建用）。 */
  dropView(sessionId: string): void {
    this.views.delete(sessionId);
    this.projections.delete(sessionId);
    this.titles.delete(sessionId);
    this.notify();
  }

  /** 清空全部会话视图、投影与标题缓存（跨服务端切换时重置视图）。 */
  clearAll(): void {
    if (this.views.size === 0 && this.projections.size === 0 && this.titles.size === 0) return;
    this.views.clear();
    this.projections.clear();
    this.titles.clear();
    this.notify();
  }
}
