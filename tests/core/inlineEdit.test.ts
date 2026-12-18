import { describe, expect, it, vi } from "vitest";
import { classifyTurnState, extractLastAssistantText, InlineEditService, renderInlineEditPrompt, sleep } from "../../src/core/inlineEdit";
import { createSessionView, foldEvent } from "../../src/core/eventFold";
import { SessionStore } from "../../src/core/store";
import { SessionManager } from "../../src/core/sessionManager";
import { DshClient, TransportFailure } from "../../src/transport/client";
import type { RemoteMuxTransport } from "../../src/transport/muxStream";
import type { SessionFollowFrame } from "../../src/transport/types";
import { DshSettings } from "../../src/settings";
import { DEFAULT_STRINGS } from "../../src/i18n";

describe("renderInlineEditPrompt", () => {
  it("包含路径、选区与指令", () => {
    const p = renderInlineEditPrompt("notes/a.md", "原文", "改简洁");
    expect(p).toContain("notes/a.md");
    expect(p).toContain("原文");
    expect(p).toContain("改简洁");
    expect(p).toContain("只输出替换后的文本");
  });
});

describe("extractLastAssistantText", () => {
  it("提取最后一条已终结的 assistant 文本", () => {
    const view = createSessionView("s");
    view.nodes.push({ kind: "user", id: "u", text: "x", sourceKind: "user", imageCount: 0, seq: 1, rev: 0 });
    view.nodes.push({ kind: "assistant", id: "a1", text: "```markdown\n结果A\n```", reasoning: "", toolCards: [], streaming: false, seq: 2, rev: 0 });
    view.nodes.push({ kind: "assistant", id: "a2", text: "结果B", reasoning: "", toolCards: [], streaming: false, seq: 3, rev: 0 });
    expect(extractLastAssistantText(view, 0)).toBe("结果B");
  });

  it("去掉 markdown 代码围栏", () => {
    const view = createSessionView("s");
    view.nodes.push({ kind: "assistant", id: "a", text: "```\n纯文本\n```", reasoning: "", toolCards: [], streaming: false, seq: 1, rev: 0 });
    expect(extractLastAssistantText(view, 0)).toBe("纯文本");
  });

  it("无 assistant 节点时抛错", () => {
    const view = createSessionView("s");
    expect(() => extractLastAssistantText(view, 0)).toThrow();
  });
});

describe("sleep", () => {
  it("大约等待指定毫秒", async () => {
    const t0 = Date.now();
    await sleep(30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
  });
});

describe("classifyTurnState", () => {
  it("running 或未推进时为 pending", () => {
    const view = createSessionView("s");
    expect(classifyTurnState(view, 0).kind).toBe("pending");
    view.running = true;
    view.lastSeq = 5;
    expect(classifyTurnState(view, 0).kind).toBe("pending");
  });

  it("本回合（turn/start 在 sinceSeq 之后）未开始前恒为 pending，旧回合收尾不算结果", () => {
    // 上次内联编辑超时但服务端回合仍在跑：sinceSeq 后到达的旧回合节点（seq > sinceSeq）
    // 绝不能判 ready/error——本回合的 turn/start 还没出现。
    const view = createSessionView("s");
    view.lastSeq = 6;
    view.lastTurnStartSeq = 2; // 旧回合的 start，早于 sinceSeq
    view.lastTurnEndSeq = 6; // 旧回合已结束
    view.nodes.push({ kind: "assistant", id: "a5", text: "旧结果", reasoning: "", toolCards: [], streaming: false, seq: 5, rev: 0 });
    expect(classifyTurnState(view, 2).kind).toBe("pending");
  });

  it("本轮错误节点立即判 error，不回落旧文本", () => {
    const view = createSessionView("s");
    view.nodes.push({ kind: "assistant", id: "a0", text: "旧结果", reasoning: "", toolCards: [], streaming: false, seq: 1, rev: 0 });
    view.lastSeq = 3;
    view.lastTurnStartSeq = 2; // 本回合已开始
    view.nodes.push({ kind: "error", id: "e2", text: "回合错误：模型挂了", seq: 3, rev: 0 });
    const state = classifyTurnState(view, 1);
    expect(state.kind).toBe("error");
  });

  it("轮内旧回合残留（seq > sinceSeq 但早于本轮 turn/start）不参与判定", () => {
    const view = createSessionView("s");
    view.lastSeq = 8;
    view.lastTurnStartSeq = 5;
    view.lastTurnEndSeq = 6;
    // 旧回合残留：seq 3 > sinceSeq 2，但早于本回合 start（5）
    view.nodes.push({ kind: "assistant", id: "a3", text: "旧回合残留", reasoning: "", toolCards: [], streaming: false, seq: 3, rev: 0 });
    // 本回合结束但无文本 → error（而不是拿旧残留判 ready）
    expect(classifyTurnState(view, 2).kind).toBe("error");
  });

  it("本轮已终结 assistant 判 ready，旧 assistant 不算", () => {
    const view = createSessionView("s");
    view.nodes.push({ kind: "assistant", id: "a0", text: "旧结果", reasoning: "", toolCards: [], streaming: false, seq: 1, rev: 0 });
    view.lastSeq = 4;
    view.lastTurnStartSeq = 3;
    view.nodes.push({ kind: "assistant", id: "a2", text: "新结果", reasoning: "", toolCards: [], streaming: false, seq: 4, rev: 0 });
    expect(classifyTurnState(view, 2).kind).toBe("ready");
    // 旧节点不越过 sinceSeq：无新 assistant 时回落 pending 而非旧文本
    expect(classifyTurnState(view, 5).kind).toBe("pending");
  });

  it("extractLastAssistantText 不越过 sinceSeq", () => {
    const view = createSessionView("s");
    view.nodes.push({ kind: "assistant", id: "a0", text: "旧结果", reasoning: "", toolCards: [], streaming: false, seq: 1, rev: 0 });
    expect(() => extractLastAssistantText(view, 2)).toThrow();
  });

  it("本轮回合已结束但无文本时立即判 error", () => {
    const view = createSessionView("s");
    view.lastSeq = 5;
    view.lastTurnStartSeq = 4; // 本回合已开始
    view.lastTurnEndSeq = 5;
    const state = classifyTurnState(view, 0);
    expect(state.kind).toBe("error");
  });

  it("推理模型答案写在 thinking 里（真实线上形状）时全链路可判 ready 并提取文本", () => {
    const view = createSessionView("s");
    const ev = (type: string, seq: number, data: Record<string, unknown>) => ({ type, seq, time: seq * 1000, data });
    foldEvent(view, ev("turn/start", 10, { turn: 1 }));
    foldEvent(view, ev("assistant/message", 11, {
      turn: 1,
      step: 1,
      message: {
        id: "am1",
        role: "assistant",
        content: [{ type: "reasoning", text: "简单输出即可。成功。" }],
        source: { kind: "model", provider: "p", model: "m" },
      },
    }));
    foldEvent(view, ev("turn/end", 12, { turn: 1, reason: { kind: "completed" } }));
    const state = classifyTurnState(view, 9);
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") {
      expect(extractLastAssistantText(state.view, 9)).toBe("简单输出即可。成功。");
    }
  });
});

describe("InlineEditService 跨服/连接代次隔离", () => {
  it("exists 等待期间 connectionEpoch 变更并误判离线时，立即中止，绝不新建/复用会话或发送旧笔记 prompt", async () => {
    const store = new SessionStore();
    let releaseExists!: (v: boolean) => void;
    const manager = {
      connectionEpoch: 0,
      exists: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            releaseExists = resolve;
          })
      ),
      resyncSession: vi.fn(async () => "ok" as const),
      newSession: vi.fn(async () => "new-server-s"),
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
    };
    const settings = {
      values: { inlineEditSessionId: "old-inline", inlineEditTimeoutSec: 30 },
      save: vi.fn(async () => {}),
    } as unknown as DshSettings;
    const svc = new InlineEditService({
      manager: manager as unknown as SessionManager,
      store,
      settings,
    });

    const editPromise = svc.edit("选区", "notes/secret.md", "润色");
    await Promise.resolve();
    expect(manager.exists).toHaveBeenCalledWith("old-inline");

    manager.connectionEpoch = 1;
    releaseExists(false);

    await expect(editPromise).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
    expect(manager.newSession).not.toHaveBeenCalled();
    expect(manager.prompt).not.toHaveBeenCalled();
    expect(settings.values.inlineEditSessionId).toBe("old-inline");
  });

  it("waitForTurnEnd 轮询期间 connectionEpoch 变更时，下一次唤醒立即中止而非等满超时", async () => {
    vi.useFakeTimers();
    try {
      const store = new SessionStore();
      const manager = {
        connectionEpoch: 0,
        exists: vi.fn(async () => true),
        resyncSession: vi.fn(async () => "ok" as const),
        newSession: vi.fn(async () => "s-new"),
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      };
      const settings = {
        values: { inlineEditSessionId: "s-inline", inlineEditTimeoutSec: 60 },
        save: vi.fn(async () => {}),
      } as unknown as DshSettings;
      const svc = new InlineEditService({
        manager: manager as unknown as SessionManager,
        store,
        settings,
      });

      const editPromise = svc.edit("选区", "notes/a.md", "润色");
      const assertion = expect(editPromise).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
      await vi.advanceTimersByTimeAsync(100);
      expect(manager.prompt).toHaveBeenCalledTimes(1);

      manager.connectionEpoch = 1;
      await vi.advanceTimersByTimeAsync(500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("resyncSession / newSession / settings.save / prompt 各异步阶段 connectionEpoch 变更均立即中止且不落盘污染", async () => {
    // 1) resyncSession 期间变更：不调用 prompt
    {
      const store = new SessionStore();
      let releaseResync!: (v: "ok") => void;
      const manager = {
        connectionEpoch: 0,
        exists: vi.fn(async () => true),
        resyncSession: vi.fn(() => new Promise<"ok">((r) => (releaseResync = r))),
        newSession: vi.fn(async () => "n1"),
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      };
      const settings = { values: { inlineEditSessionId: "s-old", inlineEditTimeoutSec: 30 }, save: vi.fn(async () => {}) } as unknown as DshSettings;
      const svc = new InlineEditService({ manager: manager as unknown as SessionManager, store, settings });
      const p = svc.edit("选区", "n.md", "改");
      await vi.waitFor(() => expect(manager.resyncSession).toHaveBeenCalledTimes(1));
      manager.connectionEpoch = 1;
      releaseResync("ok");
      await expect(p).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
      expect(manager.prompt).not.toHaveBeenCalled();
    }

    // 2) newSession 期间变更：不覆盖 inlineEditSessionId、不 save、不 prompt
    {
      const store = new SessionStore();
      let releaseNew!: (id: string) => void;
      const manager = {
        connectionEpoch: 0,
        exists: vi.fn(async () => false),
        resyncSession: vi.fn(async () => "ok" as const),
        newSession: vi.fn(() => new Promise<string>((r) => (releaseNew = r))),
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      };
      const saveSpy = vi.fn(async () => {});
      const settings = { values: { inlineEditSessionId: "", inlineEditTimeoutSec: 30 }, save: saveSpy } as unknown as DshSettings;
      const svc = new InlineEditService({ manager: manager as unknown as SessionManager, store, settings });
      const p = svc.edit("选区", "n.md", "改");
      await vi.waitFor(() => expect(manager.newSession).toHaveBeenCalledTimes(1));
      manager.connectionEpoch = 1;
      releaseNew("created-on-old-server");
      await expect(p).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
      expect(settings.values.inlineEditSessionId).toBe("");
      expect(saveSpy).not.toHaveBeenCalled();
      expect(manager.prompt).not.toHaveBeenCalled();
    }

    // 3) settings.save 期间变更：不 resync 新建会话、不 prompt
    {
      const store = new SessionStore();
      let releaseSave!: () => void;
      const manager = {
        connectionEpoch: 0,
        exists: vi.fn(async () => false),
        resyncSession: vi.fn(async () => "ok" as const),
        newSession: vi.fn(async () => "s-new"),
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      };
      const settings = {
        values: { inlineEditSessionId: "", inlineEditTimeoutSec: 30 },
        save: vi.fn(() => new Promise<void>((r) => (releaseSave = r))),
      } as unknown as DshSettings;
      const svc = new InlineEditService({ manager: manager as unknown as SessionManager, store, settings });
      const p = svc.edit("选区", "n.md", "改");
      await vi.waitFor(() => expect(settings.save).toHaveBeenCalledTimes(1));
      manager.connectionEpoch = 1;
      releaseSave();
      await expect(p).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
      expect(manager.resyncSession).not.toHaveBeenCalled();
      expect(manager.prompt).not.toHaveBeenCalled();
    }

    // 4) prompt 返回前变更：不进入 waitForTurnEnd
    {
      const store = new SessionStore();
      let releasePrompt!: (v: { ok: true; value: { accepted: true } }) => void;
      const manager = {
        connectionEpoch: 0,
        exists: vi.fn(async () => true),
        resyncSession: vi.fn(async () => "ok" as const),
        newSession: vi.fn(async () => "n1"),
        prompt: vi.fn(() => new Promise<{ ok: true; value: { accepted: true } }>((r) => (releasePrompt = r))),
      };
      const settings = { values: { inlineEditSessionId: "s-inline", inlineEditTimeoutSec: 30 }, save: vi.fn(async () => {}) } as unknown as DshSettings;
      const svc = new InlineEditService({ manager: manager as unknown as SessionManager, store, settings });
      const p = svc.edit("选区", "n.md", "改");
      await vi.waitFor(() => expect(manager.prompt).toHaveBeenCalledTimes(1));
      manager.connectionEpoch = 1;
      releasePrompt({ ok: true, value: { accepted: true } });
      await expect(p).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
    }
  });

  it("resyncSession 返回 failed 时立即拒绝并抛出 inline.followFailed，绝不发送无流 prompt", async () => {
    const store = new SessionStore();
    const manager = {
      connectionEpoch: 0,
      exists: vi.fn(async () => true),
      resyncSession: vi.fn(async () => "failed" as const),
      setActiveInlineSession: vi.fn(),
      hasActiveFollow: vi.fn(() => false),
      newSession: vi.fn(async () => "n1"),
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
    };
    const settings = { values: { inlineEditSessionId: "s-inline", inlineEditTimeoutSec: 30 }, save: vi.fn(async () => {}) } as unknown as DshSettings;
    const svc = new InlineEditService({ manager: manager as unknown as SessionManager, store, settings });

    await expect(svc.edit("选区", "notes/a.md", "润色")).rejects.toThrow(DEFAULT_STRINGS["inline.followFailed"]);
    expect(manager.prompt).not.toHaveBeenCalled();
    expect(manager.setActiveInlineSession).toHaveBeenLastCalledWith(undefined);
  });

  it("当前会话 s-a 与内联会话重合时，打开 s-b 在途且随后切至 s-c 仍保留内联事件流并完成编辑", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const makeControllableStream = () => {
        const queue: Array<IteratorResult<SessionFollowFrame>> = [];
        const waiters: Array<() => void> = [];
        let closed = false;
        const push = (frame: SessionFollowFrame) => {
          if (closed) return;
          queue.push({ done: false, value: frame });
          for (const w of waiters.splice(0)) w();
        };
        const iterator: AsyncIterator<SessionFollowFrame> = {
          next: () =>
            new Promise<IteratorResult<SessionFollowFrame>>((resolve) => {
              const take = () => {
                if (queue.length > 0) {
                  resolve(queue.shift()!);
                  return;
                }
                if (closed) {
                  resolve({ done: true, value: undefined as never });
                  return;
                }
                waiters.push(take);
              };
              take();
            }),
          return: async () => {
            closed = true;
            queue.length = 0;
            for (const w of waiters.splice(0)) w();
            return { done: true, value: undefined as never };
          },
        };
        return {
          push,
          isClosed: () => closed,
          iterable: { [Symbol.asyncIterator]: () => iterator } as AsyncIterable<SessionFollowFrame>,
        };
      };

      const streamsBySession = new Map<string, Array<ReturnType<typeof makeControllableStream>>>();
      const client = {
        openStream: async (_ep: string, args?: { request?: { address?: { sessionId?: string } } }, signal?: AbortSignal) => {
          const sid = args?.request?.address?.sessionId ?? "s-a";
          const st = makeControllableStream();
          signal?.addEventListener("abort", () => void st.iterable[Symbol.asyncIterator]().return?.(), { once: true });
          const list = streamsBySession.get(sid) ?? [];
          list.push(st);
          streamsBySession.set(sid, list);
          return st.iterable;
        },
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      } as unknown as DshClient;

      const store = new SessionStore();
      const settings = {
        values: { historyPageSize: 20, inlineEditSessionId: "s-a", inlineEditTimeoutSec: 30 },
        save: async () => {},
      } as unknown as DshSettings;
      const manager = new SessionManager({
        client,
        store,
        vaultPath: "/vault",
        settings,
        t: (k) => k,
      });
      const svc = new InlineEditService({ manager, store, settings });

      // 1) 打开前景会话 s-a（与 inlineEditSessionId 重合）
      const openA = manager.openSession("s-a");
      streamsBySession.get("s-a")![0].push({
        type: "snapshot",
        header: { version: 1, id: "s-a", createdAt: 1 },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
      await openA;
      expect(manager.currentId).toBe("s-a");

      // 2) 用户切换打开 s-b（s-b 首帧未提交前保留已提交 s-a 实时流），同时触发内联编辑（使用 s-a）
      const openB = manager.openSession("s-b");
      expect(streamsBySession.get("s-a")![0].isClosed()).toBe(false);

      const editPromise = svc.edit("原文", "notes/a.md", "润色");
      await vi.waitFor(() => expect(streamsBySession.get("s-a")?.length).toBeGreaterThanOrEqual(2));
      // 1) exists("s-a") 探测流推送 snapshot，放行到 resyncSession("s-a", { inline: true })
      streamsBySession.get("s-a")![1].push({
        type: "snapshot",
        header: { version: 1, id: "s-a", createdAt: 1 },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
      await vi.waitFor(() => expect(streamsBySession.get("s-a")?.length).toBeGreaterThanOrEqual(3));
      // 2) resyncSession("s-a", { inline: true }) 推送 snapshot，建立内联结果流后发 prompt
      streamsBySession.get("s-a")![2].push({
        type: "snapshot",
        header: { version: 1, id: "s-a", createdAt: 1 },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
      await vi.waitFor(() => expect((client.prompt as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1));

      // 3) s-b 首帧到达并随后再切到 s-c：s-a 的在途内联 follow 流必须始终存活
      streamsBySession.get("s-b")![0].push({
        type: "snapshot",
        header: { version: 1, id: "s-b", createdAt: 2 },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
      await openB;
      expect(manager.currentId).toBe("s-b");
      expect(manager.hasActiveFollow("s-a")).toBe(true);

      const openC = manager.openSession("s-c");
      streamsBySession.get("s-c")![0].push({
        type: "snapshot",
        header: { version: 1, id: "s-c", createdAt: 3 },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 1, values: {} },
      });
      await openC;
      expect(manager.currentId).toBe("s-c");
      expect(manager.hasActiveFollow("s-a")).toBe(true);

      // 4) 内联编辑结果事件到达 s-a 后台流，edit() 成功返回且随后回收 s-a 后台流
      const inlineFollow = streamsBySession.get("s-a")!.at(-1)!;
      inlineFollow.push({ type: "event", event: { type: "turn/start", seq: 2, time: 2, data: { turn: 1 } } });
      inlineFollow.push({
        type: "event",
        event: {
          type: "assistant/message",
          seq: 3,
          time: 3,
          data: {
            turn: 1,
            step: 1,
            message: { id: "am-inline", role: "assistant", content: [{ type: "text", text: "润色后内容" }], source: { kind: "model", provider: "p", model: "m" } },
          },
        },
      });
      inlineFollow.push({ type: "event", event: { type: "turn/end", seq: 4, time: 4, data: { turn: 1, reason: { kind: "completed" } } } });

      await vi.advanceTimersByTimeAsync(600);
      await expect(editPromise).resolves.toBe("润色后内容");
      expect(manager.currentId).toBe("s-c");
      expect(manager.hasActiveFollow("s-a")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForTurnEnd 掉流恢复首次遇空流失败后，下一轮询继续重建并成功接收编辑结果", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const makeStream = () => {
        const q: Array<IteratorResult<SessionFollowFrame>> = [];
        const w: Array<() => void> = [];
        let closed = false;
        let failed: unknown = null;
        return {
          push: (f: SessionFollowFrame) => {
            if (closed) return;
            q.push({ done: false, value: f });
            for (const r of w.splice(0)) r();
          },
          end: () => {
            closed = true;
            for (const r of w.splice(0)) r();
          },
          fail: (e: unknown) => {
            failed = e;
            for (const r of w.splice(0)) r();
          },
          iterable: {
            [Symbol.asyncIterator]: (): AsyncIterator<SessionFollowFrame> => ({
              next: () =>
                new Promise((resolve, reject) => {
                  const take = () => {
                    if (q.length > 0) return resolve(q.shift()!);
                    if (failed) return reject(failed);
                    if (closed) return resolve({ done: true, value: undefined as never });
                    w.push(take);
                  };
                  take();
                }),
              return: async () => {
                closed = true;
                for (const r of w.splice(0)) r();
                return { done: true, value: undefined as never };
              },
            }),
          },
        };
      };

      const streams: Array<ReturnType<typeof makeStream>> = [];
      const client = {
        openStream: async () => {
          const s = makeStream();
          streams.push(s);
          return s.iterable;
        },
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      } as unknown as DshClient;
      const store = new SessionStore();
      const settings = { values: { historyPageSize: 20, inlineEditSessionId: "s-in", inlineEditTimeoutSec: 30 }, save: async () => {} } as unknown as DshSettings;
      const manager = new SessionManager({ client, store, vaultPath: "/vault", settings, t: (k) => k });
      const svc = new InlineEditService({ manager, store, settings });

      const editPromise = svc.edit("原文", "notes/r.md", "润色");
      await vi.waitFor(() => expect(streams).toHaveLength(1));
      streams[0].push({ type: "snapshot", header: { version: 1, id: "s-in", createdAt: 1 }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} } });
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      streams[1].push({ type: "snapshot", header: { version: 1, id: "s-in", createdAt: 1 }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} } });
      await vi.waitFor(() => expect((client.prompt as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1));

      // 第 2 条流断线，且第 1 次恢复拿到空流（end）-> hasActiveFollow 变 false
      streams[1].fail(new Error("transient drop"));
      await vi.waitFor(() => expect(streams).toHaveLength(3));
      streams[2].end();

      // 下一轮询重建第 4 条流并下发完成结果
      await vi.advanceTimersByTimeAsync(600);
      await vi.waitFor(() => expect(streams).toHaveLength(4));
      streams[3].push({
        type: "snapshot",
        header: { version: 1, id: "s-in", createdAt: 1 },
        cursor: 4,
        records: [
          { type: "event", event: { type: "turn/start", seq: 2, time: 2, data: { turn: 1 } } },
          { type: "event", event: { type: "assistant/message", seq: 3, time: 3, data: { turn: 1, step: 1, message: { id: "m-rec", role: "assistant", content: [{ type: "text", text: "重建后成功" }], source: { kind: "model", provider: "p", model: "m" } } } } },
          { type: "event", event: { type: "turn/end", seq: 4, time: 4, data: { turn: 1, reason: { kind: "completed" } } } },
        ],
        hasMore: false,
        projections: { asOfSeq: 4, values: {} },
      });

      await expect(editPromise).resolves.toBe("重建后成功");
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForTurnEnd 断流后恢复流始终不返回首帧时，受 inlineEditTimeoutSec 约束按时超时并清理挂起流、释放 busy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const makeStream = () => {
        const q: Array<IteratorResult<SessionFollowFrame>> = [];
        const w: Array<() => void> = [];
        let closed = false;
        let failed: unknown = null;
        const rejectAll = (err: unknown) => {
          failed = err;
          for (const r of w.splice(0)) r();
        };
        return {
          push: (f: SessionFollowFrame) => {
            if (closed) return;
            q.push({ done: false, value: f });
            for (const r of w.splice(0)) r();
          },
          fail: rejectAll,
          isClosed: () => closed,
          iterable: {
            [Symbol.asyncIterator]: (): AsyncIterator<SessionFollowFrame> => ({
              next: () =>
                new Promise((resolve, reject) => {
                  const take = () => {
                    if (q.length > 0) return resolve(q.shift()!);
                    if (failed) return reject(failed);
                    if (closed) return resolve({ done: true, value: undefined as never });
                    w.push(take);
                  };
                  take();
                }),
              return: async () => {
                closed = true;
                for (const r of w.splice(0)) r();
                return { done: true, value: undefined as never };
              },
            }),
          },
        };
      };

      const streams: Array<ReturnType<typeof makeStream>> = [];
      const streamAborted: boolean[] = [];
      const client = {
        openStream: async (_ep: string, _args?: Record<string, unknown>, signal?: AbortSignal) => {
          const idx = streams.length;
          const s = makeStream();
          streamAborted[idx] = false;
          signal?.addEventListener(
            "abort",
            () => {
              streamAborted[idx] = true;
              void s.iterable[Symbol.asyncIterator]().return?.();
            },
            { once: true }
          );
          streams.push(s);
          return s.iterable;
        },
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      } as unknown as DshClient;
      const store = new SessionStore();
      const settings = { values: { historyPageSize: 20, inlineEditSessionId: "s-in", inlineEditTimeoutSec: 2 }, save: async () => {} } as unknown as DshSettings;
      const manager = new SessionManager({ client, store, vaultPath: "/vault", settings, t: (k) => k });
      const svc = new InlineEditService({ manager, store, settings });

      const editPromise = svc.edit("原文", "notes/hang.md", "润色");
      const expectTimeout = expect(editPromise).rejects.toThrow(DEFAULT_STRINGS["inline.timeout"].replace("{seconds}", "2"));
      await vi.waitFor(() => expect(streams).toHaveLength(1));
      streams[0].push({ type: "snapshot", header: { version: 1, id: "s-in", createdAt: 1 }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} } });
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      streams[1].push({ type: "snapshot", header: { version: 1, id: "s-in", createdAt: 1 }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} } });
      await vi.waitFor(() => expect((client.prompt as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1));

      // 断流触发恢复 stream[2]，但它始终不返回首帧（模拟服务端 WS 不断线但流挂死）
      streams[1].fail(new Error("transient drop"));
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(streams).toHaveLength(3));

      // 推进越过 2s 总预算，必须按时超时并取消 stream[2]，且释放 busy
      await vi.advanceTimersByTimeAsync(2000);
      await expectTimeout;
      expect(streamAborted[2]).toBe(true);
      expect(manager.hasActiveFollow("s-in")).toBe(false);

      // 验证 busy 已释放，后续新编辑不被 inline.busy 锁死
      const nextEdit = svc.edit("新原文", "notes/hang.md", "润色");
      await vi.waitFor(() => expect(streams).toHaveLength(4));
      streams[3].push({ type: "snapshot", header: { version: 1, id: "s-in", createdAt: 1 }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} } });
      await vi.waitFor(() => expect(streams).toHaveLength(5));
      streams[4].push({ type: "snapshot", header: { version: 1, id: "s-in", createdAt: 1 }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} } });
      await vi.waitFor(() => expect((client.prompt as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2));
      streams[4].push({ type: "event", event: { type: "turn/start", seq: 2, time: 2, data: { turn: 2 } } });
      streams[4].push({
        type: "event",
        event: {
          type: "assistant/message",
          seq: 3,
          time: 3,
          data: {
            turn: 2,
            step: 1,
            message: { id: "m-next", role: "assistant", content: [{ type: "text", text: "恢复后可再次编辑" }], source: { kind: "model", provider: "p", model: "m" } },
          },
        },
      });
      streams[4].push({ type: "event", event: { type: "turn/end", seq: 4, time: 4, data: { turn: 2, reason: { kind: "completed" } } } });
      await vi.advanceTimersByTimeAsync(550);
      await expect(nextEdit).resolves.toBe("恢复后可再次编辑");
    } finally {
      vi.useRealTimers();
    }
  });

  it("newSession 在凭据/TLS 解析阶段挂起且超过 inlineEditTimeoutSec 时，按时超时、释放 busy、不写设置且迟到解析不再发 HTTP 请求", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let releaseCookie!: (cookie: string) => void;
      const cookieHeader = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            releaseCookie = resolve;
          })
      );
      const requestUrls: string[] = [];
      const http = await import("http");
      const server = http.createServer((req, res) => {
        requestUrls.push(req.url ?? "");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ type: "server-response", rpcId: "x", result: { ok: true, value: { sessionId: "late-s" } } }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      try {
        const fakeStreamTransport = { open: vi.fn(), rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;
        const client = new DshClient({
          baseUrl: `http://127.0.0.1:${port}`,
          timeoutMs: 30_000,
          cookieHeader,
          streamTransport: fakeStreamTransport,
        });
        const store = new SessionStore();
        const saveSpy = vi.fn(async () => {});
        const settings = {
          values: { historyPageSize: 20, inlineEditSessionId: "", inlineEditTimeoutSec: 1 },
          save: saveSpy,
        } as unknown as DshSettings;
        const manager = new SessionManager({ client, store, vaultPath: "/vault", settings, t: (k) => k });
        const svc = new InlineEditService({ manager, store, settings });

        const editPromise = svc.edit("原文", "notes/auth-hang.md", "润色");
        const expectTimeout = expect(editPromise).rejects.toThrow(DEFAULT_STRINGS["inline.timeout"].replace("{seconds}", "1"));
        await vi.waitFor(() => expect(cookieHeader).toHaveBeenCalledTimes(1));

        await vi.advanceTimersByTimeAsync(1100);
        await expectTimeout;
        expect(settings.values.inlineEditSessionId).toBe("");
        expect(saveSpy).not.toHaveBeenCalled();

        // 挂起的 cookieHeader 迟到返回后，绝不得继续发送 /api/session/create HTTP 请求
        releaseCookie("late=cookie");
        await vi.advanceTimersByTimeAsync(100);
        expect(requestUrls).toEqual([]);

        // 验证 busy 已释放：下一次编辑不会被 inline.busy 阻断（未卡在 busy）
        cookieHeader.mockImplementationOnce(async () => {
          throw new Error("auth failed fast");
        });
        await expect(svc.edit("原文", "notes/auth-hang.md", "再试")).rejects.toThrow(/auth failed fast/);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("prompt HTTP 请求挂起超过 inlineEditTimeoutSec 时，按时中止底层 HTTP 并释放 busy，绝不等待传输层 30s 默认超时", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const http = await import("http");
      let serverPromptRequests = 0;
      let serverAborts = 0;
      const openSockets = new Set<import("net").Socket>();
      const server = http.createServer((req, res) => {
        if (req.url === "/api/session/prompt") {
          serverPromptRequests += 1;
          req.on("close", () => {
            if (!res.writableEnded) serverAborts += 1;
          });
          // 刻意不结束响应，模拟服务端请求挂死
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      server.on("connection", (sock) => {
        openSockets.add(sock);
        sock.on("close", () => openSockets.delete(sock));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      try {
        const makeSnapStream = () => ({
          async *[Symbol.asyncIterator](): AsyncIterator<SessionFollowFrame> {
            yield {
              type: "snapshot",
              header: { version: 1, id: "s-in", createdAt: 1 },
              cursor: 1,
              records: [],
              hasMore: false,
              projections: { asOfSeq: 1, values: {} },
            };
            await new Promise<void>(() => {});
          },
        });
        const fakeStreamTransport = {
          open: vi.fn((_ep: string, args: { request?: { maxMessages?: number } }) => {
            if (args?.request?.maxMessages === 1) {
              return {
                async *[Symbol.asyncIterator](): AsyncIterator<SessionFollowFrame> {
                  yield {
                    type: "snapshot",
                    header: { version: 1, id: "s-in", createdAt: 1 },
                    cursor: 1,
                    records: [],
                    hasMore: false,
                    projections: { asOfSeq: 1, values: {} },
                  };
                },
              };
            }
            return makeSnapStream();
          }),
          rebindBaseUrl: vi.fn(),
          reconnectAfterAuthRotation: vi.fn(),
        } as unknown as RemoteMuxTransport;

        const client = new DshClient({
          baseUrl: `http://127.0.0.1:${port}`,
          timeoutMs: 30_000,
          cookieHeader: async () => "ok=1",
          streamTransport: fakeStreamTransport,
        });
        const store = new SessionStore();
        const settings = {
          values: { historyPageSize: 20, inlineEditSessionId: "s-in", inlineEditTimeoutSec: 1 },
          save: async () => {},
        } as unknown as DshSettings;
        const manager = new SessionManager({ client, store, vaultPath: "/vault", settings, t: (k) => k });
        const svc = new InlineEditService({ manager, store, settings });

        const editPromise = svc.edit("原文", "notes/prompt-hang.md", "润色");
        const expectTimeout = expect(editPromise).rejects.toThrow(DEFAULT_STRINGS["inline.timeout"].replace("{seconds}", "1"));
        await vi.waitFor(() => expect(serverPromptRequests).toBe(1));

        await vi.advanceTimersByTimeAsync(1100);
        await expectTimeout;
        await vi.waitFor(() => expect(serverAborts).toBeGreaterThanOrEqual(1));

        // 确认 busy 已释放：可立即触发下一次编辑，不会报 inline.busy
        const secondEdit = svc.edit("新原文", "notes/prompt-hang.md", "润色2");
        const expectSecondTimeout = expect(secondEdit).rejects.toThrow(DEFAULT_STRINGS["inline.timeout"].replace("{seconds}", "1"));
        await vi.waitFor(() => expect(serverPromptRequests).toBe(2));
        await vi.advanceTimersByTimeAsync(1100);
        await expectSecondTimeout;
      } finally {
        for (const sock of openSockets) sock.destroy();
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("settings.save() 挂起期间切换连接（resetForServerSwitch / mock epoch++）立即以 connectionChanged 拒绝并释放 busy，且迟到旧写入不覆盖新设置", async () => {
    // Part A: 真实 SessionManager + 真实 DshSettings（延迟的第一次 saveData 不得覆写切服后的新设置）
    {
      let diskData: Record<string, unknown> = { dshUrl: "http://old-host:3080" };
      let saveCall = 0;
      let firstStarted!: () => void;
      const firstStartedPromise = new Promise<void>((r) => (firstStarted = r));
      let releaseFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((r) => (releaseFirstWrite = r));
      const settings = new DshSettings({
        loadData: async () => diskData,
        saveData: async (data) => {
          saveCall += 1;
          if (saveCall === 1) {
            firstStarted();
            await firstWriteGate;
          }
          diskData = { ...(data as Record<string, unknown>) };
        },
      });
      await settings.load();

      let nextId = 0;
      let releaseTurnEvents!: () => void;
      const turnEventsGate = new Promise<void>((r) => (releaseTurnEvents = r));
      const client = {
        create: vi.fn(async () => ({ ok: true as const, value: { sessionId: nextId++ === 0 ? "s-old" : "s-new" } })),
        list: vi.fn(async () => ({ ok: true as const, value: { items: [] } })),
        openStream: vi.fn(async () => ({
          async *[Symbol.asyncIterator](): AsyncIterator<SessionFollowFrame> {
            yield {
              type: "snapshot",
              header: { version: 1, id: "s-new", createdAt: 1 },
              cursor: 1,
              records: [],
              hasMore: false,
              projections: { asOfSeq: 1, values: {} },
            };
            await turnEventsGate;
            yield { type: "event", event: { type: "turn/start", seq: 2, time: 2, data: { turn: 1 } } };
            yield {
              type: "event",
              event: {
                type: "assistant/message",
                seq: 3,
                time: 3,
                data: {
                  turn: 1,
                  step: 1,
                  message: {
                    id: "m-new",
                    role: "assistant",
                    content: [{ type: "text", text: "新服编辑完成" }],
                    source: { kind: "model", provider: "p", model: "m" },
                  },
                },
              },
            };
            yield { type: "event", event: { type: "turn/end", seq: 4, time: 4, data: { turn: 1, reason: { kind: "completed" } } } };
            await new Promise<void>(() => {});
          },
        })),
        prompt: vi.fn(async () => {
          releaseTurnEvents();
          return { ok: true as const, value: { accepted: true as const } };
        }),
      } as unknown as DshClient;

      const store = new SessionStore();
      const manager = new SessionManager({ client, store, vaultPath: "/vault", settings, t: (k) => k });
      const svc = new InlineEditService({ manager, store, settings });

      const edit1 = svc.edit("旧原文", "notes/switch.md", "润色");
      await firstStartedPromise;

      // 写盘挂起期间切换服务器并保存新设置：edit1 必须在 0ms 立即中止（不等 180s 超时）
      manager.resetForServerSwitch();
      settings.values.dshUrl = "https://new-host:8443";
      settings.values.inlineEditSessionId = "";
      const switchSave = settings.save();

      await expect(edit1).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);

      // 释放迟到的第一次磁盘写入，验证串行队列确保新服设置不被旧快照覆盖，且后续新编辑不被 busy 锁死
      releaseFirstWrite();
      await switchSave;
      expect(diskData.dshUrl).toBe("https://new-host:8443");
      expect(diskData.inlineEditSessionId).toBe("");

      await expect(svc.edit("新原文", "notes/switch.md", "润色")).resolves.toBe("新服编辑完成");
      expect(diskData.dshUrl).toBe("https://new-host:8443");
      expect(diskData.inlineEditSessionId).toBe("s-new");
    }

    // Part B: 精简 mock manager（无 onConnectionEpochChange，直接递增 connectionEpoch）在 settings.save() 永久挂起时仍快速释放 busy
    {
      let saveStarted!: () => void;
      const started = new Promise<void>((r) => (saveStarted = r));
      const store = new SessionStore();
      const settings = {
        values: { inlineEditSessionId: "", inlineEditTimeoutSec: 30 },
        save: vi.fn(() => {
          saveStarted();
          return new Promise<void>(() => {});
        }),
      } as unknown as DshSettings;
      const manager = {
        connectionEpoch: 0,
        exists: vi.fn(async () => false),
        newSession: vi.fn(async () => "s-mock"),
        setActiveInlineSession: vi.fn(),
        resyncSession: vi.fn(async () => "ok" as const),
      };
      const svc = new InlineEditService({
        manager: manager as unknown as SessionManager,
        store,
        settings,
      });

      const edit1 = svc.edit("选区", "notes/mock.md", "润色");
      await started;
      manager.connectionEpoch += 1;
      await expect(edit1).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);

      // 确认 busy 已释放（第二次调用立即进入并按新代次退出，不会报 inline.busy）
      const second = svc.edit("选区", "notes/mock.md", "润色");
      manager.connectionEpoch += 1;
      await expect(second).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);
    }
  });

  it("前序 saveData 永久挂起（永不 resolve）且切换连接后，新服的后续编辑跳过阻塞并按时完成 prompt，不因排队写盘而超时", async () => {
    const hungStartedPromise = (() => {
      let fire!: () => void;
      const p = new Promise<void>((r) => (fire = r));
      return { promise: p, fire };
    })();
    const settings = new DshSettings({
      loadData: async () => ({}),
      saveData: async () => {
        hungStartedPromise.fire();
        return new Promise<void>(() => {});
      },
    });
    settings.values.inlineEditTimeoutSec = 1;
    settings.values.inlineEditSessionId = "";

    let ids = 0;
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => (releaseTurn = r));
    const client = {
      create: vi.fn(async () => ({ ok: true as const, value: { sessionId: `s-${++ids}` } })),
      list: vi.fn(async () => ({ ok: true as const, value: { items: [] } })),
      openStream: vi.fn(async () => ({
        async *[Symbol.asyncIterator](): AsyncIterator<SessionFollowFrame> {
          yield {
            type: "snapshot",
            header: { version: 1, id: "s-2", createdAt: 1 },
            cursor: 1,
            records: [],
            hasMore: false,
            projections: { asOfSeq: 1, values: {} },
          };
          await turnGate;
          yield { type: "event", event: { type: "turn/start", seq: 2, time: 2, data: { turn: 1 } } };
          yield {
            type: "event",
            event: {
              type: "assistant/message",
              seq: 3,
              time: 3,
              data: {
                turn: 1,
                step: 1,
                message: { id: "m-fast", role: "assistant", content: [{ type: "text", text: "绕过永久挂起写盘完成" }], source: { kind: "model", provider: "p", model: "m" } },
              },
            },
          };
          yield { type: "event", event: { type: "turn/end", seq: 4, time: 4, data: { turn: 1, reason: { kind: "completed" } } } };
          await new Promise<void>(() => {});
        },
      })),
      prompt: vi.fn(async () => {
        releaseTurn();
        return { ok: true as const, value: { accepted: true as const } };
      }),
    } as unknown as DshClient;

    const store = new SessionStore();
    const manager = new SessionManager({ client, store, vaultPath: "/vault", settings, t: (k) => k });
    const svc = new InlineEditService({ manager, store, settings });

    const edit1 = svc.edit("旧选区", "notes/hung.md", "润色");
    await hungStartedPromise.promise;
    manager.resetForServerSwitch();
    await expect(edit1).rejects.toThrow(DEFAULT_STRINGS["inline.connectionChanged"]);

    // 1st saveData 永远不会完成，但新服编辑不得在其写队列后等待 1s 超时
    await expect(svc.edit("新选区", "notes/hung.md", "润色")).resolves.toBe("绕过永久挂起写盘完成");
    expect(settings.values.inlineEditSessionId).toBe("s-2");
    expect(settings.hasUnpersistedChanges).toBe(true);
  });
});
