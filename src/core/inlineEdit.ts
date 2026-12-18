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

interface EditRun {
  readonly epoch: number;
  readonly deadline: number;
  readonly timeoutMs: number;
  readonly abort: AbortController;
  readonly epochCancelPromise: Promise<never>;
  readonly cancelByEpochChange: () => void;
}

/** 内联编辑服务：专用会话 + 只输出替换文本的指令模板 + 等待回合结束。 */
export class InlineEditService {
  constructor(private deps: InlineEditDeps) {}

  private activeRun: EditRun | null = null;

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

  private assertRunActive(run: EditRun): void {
    if (this.currentEpoch() !== run.epoch) {
      run.cancelByEpochChange();
      throw new Error(this.tr("inline.connectionChanged"));
    }
    if (run.abort.signal.aborted) {
      throw new Error(this.tr("inline.timeout", { seconds: Math.round(run.timeoutMs / 1000) }));
    }
  }

  private async runStep<T>(
    run: EditRun,
    op: (signal: AbortSignal, remainingMs: number) => Promise<T>
  ): Promise<T> {
    this.assertRunActive(run);
    const timeoutErr = (): Error => {
      try {
        this.assertEpoch(run.epoch);
        return new Error(this.tr("inline.timeout", { seconds: Math.round(run.timeoutMs / 1000) }));
      } catch (err) {
        return err instanceof Error ? err : new Error(String(err));
      }
    };
    const remaining = run.deadline - Date.now();
    if (remaining <= 0) {
      const err = timeoutErr();
      run.abort.abort();
      throw err;
    }
    const ctrl = new AbortController();
    const onRunAbort = () => ctrl.abort();
    run.abort.signal.addEventListener("abort", onRunAbort, { once: true });
    let timedOut = false;
    let timer: ReturnType<typeof setTimer> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimer(() => {
        timedOut = true;
        reject(timeoutErr());
        run.abort.abort();
        ctrl.abort();
      }, remaining);
    });
    try {
      const result = await Promise.race([op(ctrl.signal, remaining), timeoutPromise, run.epochCancelPromise]);
      if (timedOut) throw timeoutErr();
      this.assertRunActive(run);
      return result;
    } finally {
      if (timer !== undefined) clearTimer(timer);
      run.abort.signal.removeEventListener("abort", onRunAbort);
    }
  }

  async edit(selection: string, notePath: string, instruction: string): Promise<string> {
    if (this.activeRun && this.currentEpoch() !== this.activeRun.epoch) {
      this.activeRun.cancelByEpochChange();
    }
    if (this.activeRun) throw new Error(this.tr("inline.busy"));
    const epoch = this.currentEpoch();
    const timeoutMs = this.deps.settings.values.inlineEditTimeoutSec * 1000;
    const deadline = Date.now() + timeoutMs;
    const editAbort = new AbortController();
    let rejectEpoch!: (err: Error) => void;
    const epochCancelPromise = new Promise<never>((_resolve, reject) => {
      rejectEpoch = reject;
    });
    void epochCancelPromise.catch(() => undefined);
    let epochCancelled = false;
    const run: EditRun = {
      epoch,
      deadline,
      timeoutMs,
      abort: editAbort,
      epochCancelPromise,
      cancelByEpochChange: () => {
        if (epochCancelled) return;
        epochCancelled = true;
        if (this.activeRun === run) {
          this.activeRun = null;
          this.deps.manager.setActiveInlineSession?.(undefined);
        }
        rejectEpoch(new Error(this.tr("inline.connectionChanged")));
        editAbort.abort();
      },
    };
    this.activeRun = run;

    let unsubEpoch: (() => void) | undefined;
    let pollTimer: ReturnType<typeof setTimer> | undefined;
    if (typeof this.deps.manager.onConnectionEpochChange === "function") {
      unsubEpoch = this.deps.manager.onConnectionEpochChange(() => {
        if (this.currentEpoch() !== epoch) {
          run.cancelByEpochChange();
        }
      });
    } else {
      const schedulePoll = () => {
        if (editAbort.signal.aborted) return;
        pollTimer = setTimer(() => {
          if (this.currentEpoch() !== epoch) {
            run.cancelByEpochChange();
            return;
          }
          schedulePoll();
        }, 15);
      };
      schedulePoll();
    }

    try {
      const sessionId = await this.ensureSession(run);
      this.assertRunActive(run);
      const view = this.deps.store.ensureView(sessionId);
      const sinceSeq = view.lastSeq;
      const prompt = renderInlineEditPrompt(notePath, selection, instruction);
      const res = await this.runStep(run, (signal) =>
        this.isRealSessionManager()
          ? this.deps.manager.prompt(sessionId, prompt, "queue", { signal })
          : this.deps.manager.prompt(sessionId, prompt, "queue")
      );
      this.assertRunActive(run);
      if (!res.ok) throw new Error(res.error.message);
      const done = await this.waitForTurnEnd(sessionId, sinceSeq, run);
      this.assertRunActive(run);
      return extractLastAssistantText(done, sinceSeq, this.deps.t);
    } finally {
      unsubEpoch?.();
      if (pollTimer !== undefined) clearTimer(pollTimer);
      editAbort.abort();
      if (this.activeRun === run) {
        this.activeRun = null;
        this.deps.manager.setActiveInlineSession?.(undefined);
      }
    }
  }

  private async ensureSession(run: EditRun): Promise<string> {
    this.assertRunActive(run);
    const stored = this.deps.settings.values.inlineEditSessionId;
    const storedExists = stored
      ? await this.runStep(run, (signal) =>
          this.isRealSessionManager()
            ? this.deps.manager.exists(stored, signal)
            : this.deps.manager.exists(stored)
        )
      : false;
    if (stored && storedExists) {
      this.assertRunActive(run);
      this.deps.manager.setActiveInlineSession?.(stored);
      // 新契约没有全会话广播：内联编辑专用会话的 follow 需主动开（0.1.4 靠 events.mux 兜底，0.1.2 已删除）。
      // resyncSession 不改变 currentId，只重建该会话视图并挂 follow 消费循环（事件源）。
      const outcome = await this.runStep(run, (signal) => this.resyncInline(stored, signal));
      this.assertRunActive(run);
      if (outcome === "ok" || (outcome as unknown) === undefined) {
        return stored;
      }
      if (outcome === "failed") {
        throw new Error(this.tr("inline.followFailed"));
      }
      this.deps.manager.setActiveInlineSession?.(undefined);
    }
    this.assertRunActive(run);
    const id = await this.runStep(run, (signal) =>
      this.isRealSessionManager()
        ? this.deps.manager.newSession({ signal })
        : this.deps.manager.newSession()
    );
    this.assertRunActive(run);
    const settingsObj: object = this.deps.settings;
    const alreadyBlocked = settingsObj instanceof DshSettings && settingsObj.isPersisting;
    this.deps.settings.values.inlineEditSessionId = id;
    const savePromise = this.deps.settings.save();
    void savePromise.catch(() => undefined);
    const graceMs = alreadyBlocked ? 0 : Math.min(100, Math.max(20, Math.floor(run.timeoutMs / 20)));
    if (graceMs > 0) {
      await this.runStep(
        run,
        (signal) =>
          new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimer(timer);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimer(finish, Math.min(graceMs, Math.max(1, run.deadline - Date.now())));
            signal.addEventListener("abort", finish, { once: true });
            void savePromise.then(finish, finish);
          })
      );
    } else {
      await Promise.resolve();
    }
    this.assertRunActive(run);
    this.deps.manager.setActiveInlineSession?.(id);
    const createdOutcome = await this.runStep(run, (signal) => this.resyncInline(id, signal));
    this.assertRunActive(run);
    if (createdOutcome === "failed" || createdOutcome === "not-found") {
      throw new Error(this.tr("inline.followFailed"));
    }
    return id;
  }

  /** 轮询 store，直到该会话的新回合出现确定性结果；错误立即抛出，断流按需重连，连接变更/超时抛错。 */
  private async waitForTurnEnd(sessionId: string, sinceSeq: number, run: EditRun): Promise<SessionView> {
    while (Date.now() < run.deadline) {
      this.assertRunActive(run);
      let state = classifyTurnState(this.deps.store.getView(sessionId), sinceSeq, this.deps.t);
      if (state.kind === "ready") return state.view;
      if (state.kind === "error") throw new Error(state.message);
      if (typeof this.deps.manager.hasActiveFollow === "function" && !this.deps.manager.hasActiveFollow(sessionId)) {
        const recovered = await this.runStep(run, (signal) => this.resyncInline(sessionId, signal));
        this.assertRunActive(run);
        if (recovered === "not-found") {
          throw new Error(this.tr("inline.followFailed"));
        }
        if (recovered === "ok") {
          state = classifyTurnState(this.deps.store.getView(sessionId), sinceSeq, this.deps.t);
          if (state.kind === "ready") return state.view;
          if (state.kind === "error") throw new Error(state.message);
        }
      }
      const rem = run.deadline - Date.now();
      if (rem <= 0) break;
      await this.runStep(
        run,
        (signal) =>
          new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimer(timer);
              resolve();
            };
            const timer = setTimer(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            }, Math.min(500, rem));
            signal.addEventListener("abort", onAbort, { once: true });
          })
      );
      this.assertRunActive(run);
    }
    this.assertRunActive(run);
    throw new Error(this.tr("inline.timeout", { seconds: Math.round(run.timeoutMs / 1000) }));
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
