import { describe, expect, it } from "vitest";
import { SessionStore } from "../../src/core/store";
import type { SessionControlFrame, SessionFollowFrame } from "../../src/transport/types";

function userEvent(seq: number, text: string, id = `m${seq}`) {
  return {
    type: "user/message",
    seq,
    time: seq,
    data: { id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
  };
}

describe("SessionStore", () => {
  it("applyFollowEvent 折叠事件进对应会话视图", () => {
    const store = new SessionStore();
    store.ensureView("s1");
    store.applyFollowEvent("s1", { type: "event", event: userEvent(1, "hi") });
    const view = store.ensureView("s1");
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({ kind: "user", text: "hi" });
  });

  it("applyControlFrame projection 更新 title 与 plan", () => {
    const store = new SessionStore();
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "标题A", seq: 1 });
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "plan", value: { active: true, pending: true }, seq: 2 });
    const view = store.ensureView("s1");
    expect(view.title).toBe("标题A");
    expect(view.plan).toEqual({ active: true, pending: true });
  });

  it("投影按 higher-seq-wins 覆盖，旧 seq 不覆盖新值", () => {
    const store = new SessionStore();
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "新", seq: 5 });
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "旧", seq: 3 });
    expect(store.ensureView("s1").title).toBe("新");
  });

  it("applyFollowSnapshot 以 snapshot 的 lastSeq 建立基线（lastSeq 跟随最大 seq）", () => {
    const store = new SessionStore();
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 42,
      records: [{ type: "event", event: userEvent(42, "hi") }],
      hasMore: false,
      projections: { asOfSeq: 0, values: {} },
    });
    expect(store.ensureView("s1").lastSeq).toBe(42);
  });

  it("applyFollowSnapshot 播种事件（等价旧 seedHistory 语义）并触发变更回调", () => {
    const store = new SessionStore();
    let changed = 0;
    store.onChange(() => changed++);
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 2,
      records: [
        { type: "event", event: { type: "session/title", seq: 1, time: 1, data: { title: "T", source: "fallback" } } },
        { type: "event", event: userEvent(2, "hello") },
      ],
      hasMore: false,
      projections: { asOfSeq: 0, values: {} },
    });
    const view = store.ensureView("s1");
    expect(view.title).toBe("T");
    expect(view.nodes).toHaveLength(1);
    expect(changed).toBe(1);
  });

  it("applyControlFrame jobs 帧被安全忽略（不触发 notify）", () => {
    const store = new SessionStore();
    let changed = 0;
    store.onChange(() => changed++);
    store.applyControlFrame({ type: "jobs", sessionId: "s1", jobs: [{ id: "j1" }] });
    expect(changed).toBe(0);
    expect(store.getView("s1")).toBeUndefined();
  });

  it("onChange 返回解除函数，解除后不再收到通知", () => {
    const store = new SessionStore();
    let changed = 0;
    const off = store.onChange(() => changed++);
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 1,
      records: [{ type: "event", event: userEvent(1, "a") }],
      hasMore: false,
      projections: { asOfSeq: 0, values: {} },
    });
    expect(changed).toBe(1);
    off();
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 2,
      records: [{ type: "event", event: userEvent(2, "b") }],
      hasMore: false,
      projections: { asOfSeq: 0, values: {} },
    });
    expect(changed).toBe(1);
  });

  it("applyFollowEvent 不会为未打开过的会话物化视图", () => {
    const store = new SessionStore();
    store.applyFollowEvent("never-opened", { type: "event", event: userEvent(1, "hi") });
    expect(store.getView("never-opened")).toBeUndefined();
  });

  it("prependHistory 前插旧页并保持尾部状态", () => {
    const store = new SessionStore();
    let changed = 0;
    store.onChange(() => changed++);
    store.applyFollowSnapshot("s1", {
      type: "snapshot",
      header: { version: 1, id: "s1", createdAt: 1 },
      cursor: 5,
      records: [{ type: "event", event: userEvent(5, "新消息", "m2") }],
      hasMore: false,
      projections: { asOfSeq: 0, values: {} },
    });
    const before = store.ensureView("s1");
    before.running = true;
    before.title = "新标题";
    changed = 0;
    store.prependHistory("s1", [userEvent(1, "旧消息", "m1")]);
    const view = store.ensureView("s1");
    expect(view.nodes.map((n) => (n.kind === "user" ? n.text : ""))).toEqual(["旧消息", "新消息"]);
    expect(view.lastSeq).toBe(5);
    expect(view.running).toBe(true);
    expect(view.title).toBe("新标题");
    expect(changed).toBe(1);
  });

  it("dropView 同时清除投影单元", () => {
    const store = new SessionStore();
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "T", seq: 1 });
    store.dropView("s1");
    store.ensureView("s1");
    // 旧投影单元已清除：更低 seq 的新投影不应被旧的更高 seq 拒绝
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "新T", seq: 0 });
    expect(store.ensureView("s1").title).toBe("新T");
  });
});

describe("SessionStore 批4 follow/control 帧", () => {
  function makeSnapshot(
    records: Extract<SessionFollowFrame, { type: "snapshot" }>["records"],
    projections: Extract<SessionFollowFrame, { type: "snapshot" }>["projections"] = { asOfSeq: 0, values: {} }
  ): Extract<SessionFollowFrame, { type: "snapshot" }> {
    return { type: "snapshot", header: { version: 1, id: "s1", createdAt: 1 }, cursor: 10, records, hasMore: false, projections };
  }

  it("applyFollowSnapshot 展开 chunkrow 并折叠进视图", () => {
    const store = new SessionStore();
    store.applyFollowSnapshot(
      "s1",
      makeSnapshot([
        {
          type: "chunks",
          event: { type: "chunkrow/text-chunks", seq: 5, time: 100, data: { turn: 1, step: 1, index: 0, dt: [2], texts: ["你", "好"] } },
        },
        { type: "event", event: userEvent(8, "hi") },
      ])
    );
    const view = store.ensureView("s1");
    expect(view.nodes).toHaveLength(2);
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", text: "你好", seq: 5 });
    expect(view.nodes[1]).toMatchObject({ kind: "user", text: "hi" });
  });

  it("applyFollowSnapshot 播种 projections（title/plan，asOfSeq 水位）", () => {
    const store = new SessionStore();
    store.applyFollowSnapshot(
      "s1",
      makeSnapshot([], { asOfSeq: 42, values: { title: "快照标题", plan: { active: true, pending: false } } })
    );
    const view = store.ensureView("s1");
    expect(view.title).toBe("快照标题");
    expect(view.plan).toEqual({ active: true, pending: false });
  });

  it("applyFollowEvent 折叠 event 帧；未打开会话不物化", () => {
    const store = new SessionStore();
    store.ensureView("s1");
    let changed = 0;
    store.onChange(() => changed++);
    store.applyFollowEvent("s1", { type: "event", event: { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } } });
    expect(store.ensureView("s1").running).toBe(true);
    expect(changed).toBe(1);
    changed = 0;
    store.applyFollowEvent("never-opened", { type: "event", event: { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } } });
    expect(store.getView("never-opened")).toBeUndefined();
    expect(changed).toBe(0);
  });

  it("applyControlFrame baseline 播种队列与投影（投影允许播种，队列仅物化已存在视图）", () => {
    const store = new SessionStore();
    store.ensureView("s1"); // s2 未打开
    const baseline: SessionControlFrame = {
      type: "baseline",
      value: {
        queues: {
          s1: [{ id: "q1", placement: "queued", message: { id: "m1", content: [] } }],
          s2: [{ id: "q2", placement: "queued", message: { id: "m2", content: [] } }],
        },
        jobs: {},
        projections: {
          s1: { asOfSeq: 9, values: { title: "基线标题" } },
          s2: { asOfSeq: 9, values: { plan: { active: true, pending: false } } },
        },
      },
    };
    store.applyControlFrame(baseline);
    expect(store.ensureView("s1").title).toBe("基线标题");
    expect(store.ensureView("s1").queueItems).toHaveLength(1);
    expect(store.ensureView("s2").plan).toEqual({ active: true, pending: false }); // 投影播种了未打开会话
    expect(store.ensureView("s2").queueItems).toHaveLength(0); // 队列不物化未打开会话
  });

  /**
   * 回归：DSH 从 0.1.7-rc.1 起，session/control 的 baseline 只剩 projections，
   * 不再下发 queues/jobs。旧实现无条件 Object.entries(frame.value.queues)，
   * 会抛 TypeError: Cannot convert undefined or null to object。
   *
   * 后果比"抛个错"严重：projections 已经在前面应用成功（数据进库），
   * 但异常让本帧剩余逻辑与 notify() 全部跳过（UI 不重绘），
   * 而异常又被 globalStreams 的空 catch 吞掉 → 控制流首帧即死且静默。
   *
   * 这里用真机抓到的原始帧形状（value 只有 projections）做契约测试。
   */
  it("applyControlFrame baseline 缺 queues/jobs 时不抛错，且投影与通知照常生效", () => {
    const store = new SessionStore();
    store.ensureView("s1");
    const realBaseline = {
      type: "baseline",
      value: {
        projections: {
          s1: { asOfSeq: 12, values: { title: "真实帧标题" } },
        },
      },
    } as unknown as SessionControlFrame; // 真机帧就没有 queues/jobs，故穿透类型断言

    expect(() => store.applyControlFrame(realBaseline)).not.toThrow();
    expect(store.getView("s1")?.title).toBe("真实帧标题");
  });

  it("applyControlFrame 增量帧：queue 更新 / projection higher-seq-wins / jobs 忽略", () => {
    const store = new SessionStore();
    store.ensureView("s1");
    store.applyControlFrame({ type: "queue", sessionId: "s1", items: [{ id: "q1", placement: "queued", message: { id: "m1", content: [] } }] });
    expect(store.ensureView("s1").queueItems).toHaveLength(1);
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "新标题", seq: 5 });
    store.applyControlFrame({ type: "projection", sessionId: "s1", key: "title", value: "旧标题", seq: 3 });
    expect(store.ensureView("s1").title).toBe("新标题");
    let changed = 0;
    store.onChange(() => changed++);
    store.applyControlFrame({ type: "jobs", sessionId: "s1", jobs: [{ id: "j1" }] });
    expect(changed).toBe(0); // jobs 忽略且不触发 notify
  });

  it("0.2.2 批量 projection.changes 帧：更新多个键、忽略未知/畸形键、整帧只 notify 一次", () => {
    const store = new SessionStore();
    let notifies = 0;
    store.onChange(() => (notifies += 1));
    store.applyControlFrame({
      type: "projection",
      sessionId: "s1",
      seq: 42,
      changes: [
        { key: "title", val: "新标题" },
        { key: "turnOutline", val: { big: "ignored" } },
        { key: "todos", val: [{ content: "任务一", status: "in_progress" }] },
        { key: "contextPressure", val: {} },
      ],
    });
    expect(notifies).toBe(1);
    expect(store.getView("s1")?.title).toBe("新标题");
    expect(store.getView("s1")?.todos).toEqual([{ content: "任务一", status: "in_progress" }]);
    expect(store.getView("s1")?.contextPressure).toBeUndefined();
  });

  it("空 changes 数组或畸形旧帧/畸形项不抛错也不误触发 notify", () => {
    const store = new SessionStore();
    let notifies = 0;
    store.onChange(() => (notifies += 1));
    expect(() => store.applyControlFrame({ type: "projection", sessionId: "s1", seq: 1, changes: [] })).not.toThrow();
    expect(() =>
      store.applyControlFrame({
        type: "projection",
        sessionId: "s1",
        seq: 2,
        changes: [null, { key: 123, val: "x" }],
      } as unknown as SessionControlFrame)
    ).not.toThrow();
    expect(() =>
      store.applyControlFrame({ type: "projection", sessionId: "s1", seq: 3, key: undefined as unknown as string, value: 1 })
    ).not.toThrow();
    expect(notifies).toBe(0);
    expect(store.getView("s1")).toBeUndefined();
  });

  it("白名单过滤：未消费键（turnOutline/agentTeam）不创建视图且不挤占 LRU 缓存", () => {
    const store = new SessionStore({ maxCachedSessions: 1 });
    store.applyProjection("s1", "title", "keep-me", 1);
    store.applyControlFrame({
      type: "projection",
      sessionId: "s-ignored",
      seq: 10,
      changes: [
        { key: "turnOutline", val: { nodes: [] } },
        { key: "agentTeam", val: { members: [] } },
      ],
    });
    expect(store.getView("s-ignored")).toBeUndefined();
    expect(store.getView("s1")?.title).toBe("keep-me");
  });

  it("LRU 淘汰：超过 maxCachedSessions 淘汰最旧的非受保护视图，受保护会话不淘汰且被淘汰会话仍保留标题与标题水位", () => {
    const store = new SessionStore({ maxCachedSessions: 2 });
    store.setProtectedSessionIds(["s1"]);
    store.applyProjection("s1", "title", "one", 1);
    store.applyProjection("s2", "title", "two", 10);
    store.applyProjection("s3", "title", "three", 1);
    expect(store.getView("s1")?.title).toBe("one");
    expect(store.getView("s2")).toBeUndefined();
    expect(store.getView("s3")?.title).toBe("three");
    // 视图虽被淘汰，标题缓存仍保留且 higher-seq-wins 水位不退化
    expect(store.getTitle("s2")).toBe("two");
    expect(store.applyProjection("s2", "title", "stale-two", 5)).toBe(false);
    expect(store.getTitle("s2")).toBe("two");
    expect(store.ensureView("s2").title).toBe("two");
  });

  it("LRU 访问刷新顺序且淘汰同步清理非标题 projections 水位", () => {
    const store = new SessionStore({ maxCachedSessions: 2 });
    store.applyProjection("s1", "plan", { active: true, pending: false }, 10);
    store.applyProjection("s2", "plan", { active: true, pending: false }, 100);
    // 访问更新 s1，使 s2 成为最旧
    store.applyProjection("s1", "plan", { active: false, pending: false }, 11);
    store.applyProjection("s3", "plan", { active: true, pending: false }, 1);
    expect(store.getView("s1")?.plan.active).toBe(false);
    expect(store.getView("s2")).toBeUndefined();
    expect(store.getView("s3")?.plan.active).toBe(true);

    // s2 被淘汰后其旧 seq=100 非标题水位已清理：重新以 seq=1 写入应成功
    store.applyProjection("s2", "plan", { active: false, pending: true }, 1);
    expect(store.getView("s2")?.plan).toEqual({ active: false, pending: true });
  });

  it("applyFollowSnapshot 写入 hasMore，prependHistory 可更新或保留 hasMore", () => {
    const store = new SessionStore();
    store.applyFollowSnapshot("s1", makeSnapshot([], { asOfSeq: 1, values: {} }));
    expect(store.getView("s1")?.hasMore).toBe(false);

    store.applyFollowSnapshot("s1", { ...makeSnapshot([]), hasMore: true });
    expect(store.getView("s1")?.hasMore).toBe(true);

    store.prependHistory("s1", [userEvent(1, "older")]);
    expect(store.getView("s1")?.hasMore).toBe(true);

    store.prependHistory("s1", [userEvent(0, "oldest")], false);
    expect(store.getView("s1")?.hasMore).toBe(false);
  });

  it("applyFollowSnapshot 遇到损坏记录逐条降级为 corrupt-record 提示且不破坏正常 seq 边界", () => {
    const store = new SessionStore();
    const badChunkRecord = { type: "chunks", event: { type: "chunkrow/text-chunks", data: { broken: true } } };
    store.applyFollowSnapshot(
      "s1",
      makeSnapshot([
        { type: "event", event: userEvent(10, "before") },
        badChunkRecord as unknown as Extract<SessionFollowFrame, { type: "snapshot" }>["records"][number],
        { type: "event", event: userEvent(12, "after") },
      ])
    );
    const view = store.getView("s1");
    expect(view?.nodes).toHaveLength(3);
    expect(view?.nodes[0]).toMatchObject({ kind: "user", text: "before" });
    expect(view?.nodes[1]).toMatchObject({ kind: "notice", reason: "corrupt-record", seq: -1 });
    expect(view?.nodes[2]).toMatchObject({ kind: "user", text: "after" });
    expect(view?.firstSeq).toBe(10);
    expect(view?.lastSeq).toBe(12);

    // 跨页各有一条无 seq（seq=-1）坏记录且位于相同页内索引：合并后节点 id 必须互不重复（防止 nodeCache 覆盖）
    store.prependHistory("s1", [
      userEvent(1, "older-before"),
      { type: "dsh-bridge/corrupt-record", seq: -1, time: 0, data: {} },
    ]);
    const merged = store.getView("s1");
    const corruptIds = (merged?.nodes ?? [])
      .filter((n) => n.kind === "notice" && n.reason === "corrupt-record")
      .map((n) => n.id);
    expect(corruptIds).toHaveLength(2);
    expect(new Set(corruptIds).size).toBe(2);
  });

  it("prependHistory 以尾页视图 running 为权威：跨页结束或旧页孤立 turn/start 均不复活 running=true", () => {
    const store = new SessionStore();
    // 场景 1：尾页有 turn/end（跨页正常结束 → 空闲）
    store.applyFollowSnapshot(
      "s1",
      makeSnapshot([
        { type: "event", event: { type: "turn/end", seq: 20, time: 20, data: { reason: { kind: "completed" } } } },
      ])
    );
    expect(store.getView("s1")?.running).toBe(false);

    store.prependHistory("s1", [
      { type: "turn/start", seq: 10, time: 10, data: {} },
      userEvent(11, "older"),
    ]);
    expect(store.getView("s1")?.running).toBe(false);

    // 场景 2：尾页无 turn/end（如旧回合中途 DSH 崩溃重启），尾页本身 running=false → 前插旧页孤立 turn/start 不得复活 running
    store.applyFollowSnapshot(
      "s2",
      makeSnapshot([
        { type: "event", event: userEvent(20, "after-crash") },
      ])
    );
    expect(store.getView("s2")?.running).toBe(false);
    store.prependHistory("s2", [
      { type: "turn/start", seq: 10, time: 10, data: {} },
    ]);
    expect(store.getView("s2")?.running).toBe(false);

    // 场景 3：尾页本身正在运行（running=true）→ 前插旧页已结束回合仍保持 running=true
    store.applyFollowSnapshot(
      "s3",
      makeSnapshot([
        { type: "event", event: { type: "turn/start", seq: 30, time: 30, data: {} } },
      ])
    );
    expect(store.getView("s3")?.running).toBe(true);
    store.prependHistory("s3", [
      { type: "turn/end", seq: 20, time: 20, data: { reason: { kind: "completed" } } },
    ]);
    expect(store.getView("s3")?.running).toBe(true);
  });
});
