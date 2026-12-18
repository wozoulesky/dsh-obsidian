import { SessionManager } from "./sessionManager";
import { SessionStore } from "./store";
import { DshSettings } from "../settings";
import { DEFAULT_STRINGS } from "../i18n";
import type { SessionView } from "./eventFold";
import { clearTimer, setTimer } from "../utils/timers";

export interface InlineEditDeps {
  manager: SessionManager;
  store: SessionStore;
  settings: DshSettings;
  /** 可选本地化函数；缺省时使用内置默认中文。 */
  t?: (key: string, params?: Record<string, string | number>) => string;
}

export type TurnState = { kind: "pending" } | { kind: "error"; message: string } | { kind: "ready"; view: SessionView };

/**
 * 依据 sinceSeq 判断一次内联编辑回合的状态：
 * - 本回合（turn/start.seq > sinceSeq）尚未开始 → pending（期间到达的旧回合收尾事件
 *   不能当作本轮结果——上次编辑超时但服务端回合仍在跑时，旧回合的流式内容会先于本回合到达）
 * - 本回合已开始后出现 seq > turnStart 的错误节点 → error（绝不能把旧结果当成新结果）
 * - 本回合已开始且已终结、有文本的 assistant 节点 → ready
 * - 否则 pending
 */
export function classifyTurnState(
  view: SessionView | undefined,
  sinceSeq: number,
  t?: (key: string, params?: Record<string, string | number>) => string
): TurnState {
  if (!view || view.lastSeq <= sinceSeq) return { kind: "pending" };
  if (view.lastTurnStartSeq <= sinceSeq) return { kind: "pending" }; // 本回合尚未开始
  const floor = view.lastTurnStartSeq; // 只扫描本回合产生的新节点（旧回合残留 seq 可能 > sinceSeq）
  if (view.running) return { kind: "pending" };
  for (let i = view.nodes.length - 1; i >= 0; i--) {
    const n = view.nodes[i];
    if (n.seq <= floor) break;
    if (n.kind === "error") return { kind: "error", message: n.text };
    if (n.kind === "assistant" && !n.streaming && n.text.length > 0) return { kind: "ready", view };
  }
  if (view.lastTurnEndSeq > floor) {
    const message = t ? t("inline.turnNoText") : DEFAULT_STRINGS["inline.turnNoText"];
    return { kind: "error", message };
  }
  return { kind: "pending" };
}

/** 提取 seq > sinceSeq 的最后一个已终结 assistant 节点的文本，并剥掉可能包裹的 markdown 围栏。 */
export function extractLastAssistantText(
  view: SessionView,
  sinceSeq: number,
  t?: (key: string, params?: Record<string, string | number>) => string
): string {
  for (let i = view.nodes.length - 1; i >= 0; i--) {
    const n = view.nodes[i];
    if (n.seq <= sinceSeq) break;
    if (n.kind === "assistant" && !n.streaming && n.text.length > 0) {
      let text = n.text.trim();
      const fence = text.match(/^```[^\n]*\r?\n([\s\S]*?)\r?\n```$/);
      if (fence) text = fence[1];
      return text;
    }
  }
  throw new Error(t ? t("inline.noResult") : DEFAULT_STRINGS["inline.noResult"]);
}

/** 内联编辑服务：专用会话 + 只输出替换文本的指令模板 + 等待回合结束。 */
export class InlineEditService {
  constructor(private deps: InlineEditDeps) {}

  private busy = false;

  private tr(key: string, params?: Record<string, string | number>): string {
    if (this.deps.t) return this.deps.t(key, params);
    const text = DEFAULT_STRINGS[key] ?? key;
    return params
      ? text.replace(/\{(\w+)\}/g, (m, name: string) => (params[name] !== undefined ? String(params[name]) : m))
      : text;
  }

  private currentEpoch(): number {
    return this.deps.manager.connectionEpoch ?? 0;
  }

  private assertEpoch(expectedEpoch: number): void {
    if (this.currentEpoch() !== expectedEpoch) {
      throw new Error(this.tr("inline.connectionChanged"));
    }
  }

  private isRealSessionManager(): boolean {
    const manager: object = this.deps.manager;
    return manager instanceof SessionManager;
  }

  private resyncInline(sessionId: string, signal: AbortSignal): Promise<"ok" | "not-found" | "failed"> {
    const opts = this.isRealSessionManager() ? { inline: true, signal } : { inline: true };
    return this.deps.manager.resyncSession(sessionId, opts).catch(() => "failed" as const);
  }

  private async runBeforeDeadline<T>(
    deadline: number,
    timeoutMs: number,
    epoch: number,
    op: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    this.assertEpoch(epoch);
    const timeoutErr = (): Error => {
      try {
        this.assertEpoch(epoch);
        return new Error(this.tr("inline.timeout", { seconds: Math.round(timeoutMs / 1000) }));
      } catch (err) {
        return err instanceof Error ? err : new Error(String(err));
      }
    };
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw timeoutErr();
    }
    const ctrl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimer> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimer(() => {
        timedOut = true;
        reject(timeoutErr());
        ctrl.abort();
      }, remaining);
    });
    try {
      const result = await Promise.race([op(ctrl.signal), timeoutPromise]);
      if (timedOut) throw timeoutErr();
      return result;
    } finally {
      if (timer !== undefined) clearTimer(timer);
    }
  }

  async edit(selection: string, notePath: string, instruction: string): Promise<string> {
    if (this.busy) throw new Error(this.tr("inline.busy"));
    this.busy = true;
    const epoch = this.currentEpoch();
    const timeoutMs = this.deps.settings.values.inlineEditTimeoutSec * 1000;
    const deadline = Date.now() + timeoutMs;
    try {
      const sessionId = await this.ensureSession(epoch, deadline, timeoutMs);
      this.assertEpoch(epoch);
      const view = this.deps.store.ensureView(sessionId);
      const sinceSeq = view.lastSeq;
      const prompt = renderInlineEditPrompt(notePath, selection, instruction);
      const res = await this.deps.manager.prompt(sessionId, prompt, "queue");
      this.assertEpoch(epoch);
      if (!res.ok) throw new Error(res.error.message);
      const done = await this.waitForTurnEnd(sessionId, sinceSeq, deadline, timeoutMs, epoch);
      this.assertEpoch(epoch);
      return extractLastAssistantText(done, sinceSeq, this.deps.t);
    } finally {
      this.deps.manager.setActiveInlineSession?.(undefined);
      this.busy = false;
    }
  }

  private async ensureSession(epoch: number, deadline: number, timeoutMs: number): Promise<string> {
    this.assertEpoch(epoch);
    const stored = this.deps.settings.values.inlineEditSessionId;
    const storedExists = stored
      ? await this.runBeforeDeadline(deadline, timeoutMs, epoch, (signal) =>
          this.isRealSessionManager()
            ? this.deps.manager.exists(stored, signal)
            : this.deps.manager.exists(stored)
        )
      : false;
    if (stored && storedExists) {
      this.assertEpoch(epoch);
      this.deps.manager.setActiveInlineSession?.(stored);
      // 新契约没有全会话广播：内联编辑专用会话的 follow 需主动开（0.1.4 靠 events.mux 兜底，0.1.2 已删除）。
      // resyncSession 不改变 currentId，只重建该会话视图并挂 follow 消费循环（事件源）。
      const outcome = await this.runBeforeDeadline(deadline, timeoutMs, epoch, (signal) => this.resyncInline(stored, signal));
      this.assertEpoch(epoch);
      if (outcome === "ok" || (outcome as unknown) === undefined) {
        return stored;
      }
      if (outcome === "failed") {
        throw new Error(this.tr("inline.followFailed"));
      }
      this.deps.manager.setActiveInlineSession?.(undefined);
    }
    this.assertEpoch(epoch);
    const id = await this.deps.manager.newSession();
    this.assertEpoch(epoch);
    this.deps.settings.values.inlineEditSessionId = id;
    await this.deps.settings.save().catch(() => undefined); // 保存失败不阻塞（下次重建即可）
    this.assertEpoch(epoch);
    this.deps.manager.setActiveInlineSession?.(id);
    const createdOutcome = await this.runBeforeDeadline(deadline, timeoutMs, epoch, (signal) => this.resyncInline(id, signal));
    this.assertEpoch(epoch);
    if (createdOutcome === "failed" || createdOutcome === "not-found") {
      throw new Error(this.tr("inline.followFailed"));
    }
    return id;
  }

  /** 轮询 store，直到该会话的新回合出现确定性结果；错误立即抛出，断流按需重连，连接变更/超时抛错。 */
  private async waitForTurnEnd(
    sessionId: string,
    sinceSeq: number,
    deadline: number,
    timeoutMs: number,
    epoch: number
  ): Promise<SessionView> {
    while (Date.now() < deadline) {
      this.assertEpoch(epoch);
      let state = classifyTurnState(this.deps.store.getView(sessionId), sinceSeq, this.deps.t);
      if (state.kind === "ready") return state.view;
      if (state.kind === "error") throw new Error(state.message);
      if (typeof this.deps.manager.hasActiveFollow === "function" && !this.deps.manager.hasActiveFollow(sessionId)) {
        const recovered = await this.runBeforeDeadline(deadline, timeoutMs, epoch, (signal) => this.resyncInline(sessionId, signal));
        this.assertEpoch(epoch);
        if (recovered === "not-found") {
          throw new Error(this.tr("inline.followFailed"));
        }
        if (recovered === "ok") {
          state = classifyTurnState(this.deps.store.getView(sessionId), sinceSeq, this.deps.t);
          if (state.kind === "ready") return state.view;
          if (state.kind === "error") throw new Error(state.message);
        }
      }
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      await sleep(Math.min(500, rem));
      this.assertEpoch(epoch);
    }
    this.assertEpoch(epoch);
    throw new Error(this.tr("inline.timeout", { seconds: Math.round(timeoutMs / 1000) }));
  }
}

export function renderInlineEditPrompt(notePath: string, selection: string, instruction: string): string {
  return [
    "你是 Obsidian 内联编辑助手。只输出替换后的文本：不要调用任何工具，不要解释，不要输出 markdown 代码块，不要省略原文的任何部分。",
    `文件：${notePath}`,
    "以下引号内是原始文本，请完整输出修改后的版本：",
    `<<<${selection}>>>`,
    `指令：${instruction}`,
  ].join("\n");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimer(resolve, ms));
}
