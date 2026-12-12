import { describe, expect, it } from "vitest";
import {
  ApprovalCenter,
  collectBackgroundNotices,
  createBackgroundNoticeState,
  type PendingApproval,
  type PendingQuestion,
} from "../../src/core/approvalCenter";
import type { DshClient } from "../../src/transport/client";
import type { RemoteEventDownlinkFrame, RemoteEventOutcome } from "../../src/transport/types";

/** 只 mock answerEvent：记录 args、可配置返回。 */
type AnswerEventCall = { clientId: string; eventId: string; outcome: RemoteEventOutcome };
function makeClient(opts?: { answerEvent?: (call: AnswerEventCall) => Promise<{ ok: boolean }> }) {
  const calls: AnswerEventCall[] = [];
  const client = {
    answerEvent: async (clientId: string, eventId: string, outcome: RemoteEventOutcome) => {
      const call = { clientId, eventId, outcome };
      calls.push(call);
      if (opts?.answerEvent) return opts.answerEvent(call);
      return { ok: true } as const;
    },
  } as unknown as DshClient;
  return { client, calls };
}

function waterfall(event: string, eventId: string, agentId: string, request: Record<string, unknown>): RemoteEventDownlinkFrame {
  return { type: "waterfall", event, eventId, agentId, request };
}

const approvalRequest = { toolName: "write", callId: "c1", reason: "写入 vault/note.md" };
const questionRequest = {
  questions: [{ id: "q1", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }],
};

describe("ApprovalCenter（0.1.2-rc.1 waterfall 契约）", () => {
  it("ready 帧绑定 clientId（可覆盖）", () => {
    const { client, calls } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest({ type: "ready", clientId: "c-1", host: { home: "C:/Users/test" } });
    center.ingest({ type: "ready", clientId: "c-2", host: { home: "C:/Users/test" } }); // 流重开换 id，覆盖
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    void center.decideApproval(center.pendingApprovals[0], "allowed-once");
    expect(calls[0].clientId).toBe("c-2");
  });

  it("approval waterfall 入队：agentId→sessionId、request 字段映射、eventId 为键", () => {
    const { client } = makeClient();
    const center = new ApprovalCenter(client);
    let changed = 0;
    center.onChange(() => changed++);
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    expect(center.pendingApprovals).toEqual([
      { eventId: "e1", sessionId: "s1", toolName: "write", callId: "c1", reason: "写入 vault/note.md" },
    ]);
    expect(changed).toBe(1);
    // eventId 覆盖同键（旧信封键语义已废弃）
    center.ingest(waterfall("approval/request", "e1", "s2", { toolName: "read" }));
    expect(center.pendingApprovals).toHaveLength(1);
    expect(center.pendingApprovals[0].toolName).toBe("read");
  });

  it("0.3.0 approval/request 收窄 displayReason（仅保留有效非空字符串键值，畸形值忽略）", () => {
    const { client } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest(
      waterfall("approval/request", "e-disp", "s1", {
        toolName: "bash",
        reason: "raw",
        displayReason: { en: "Run command", zh: "执行命令", num: 123, empty: "", blank: "   ", arr: ["x"] },
      })
    );
    expect(center.pendingApprovals[0].displayReason).toEqual({ en: "Run command", zh: "执行命令" });

    center.ingest(
      waterfall("approval/request", "e-bad1", "s1", {
        toolName: "bash",
        displayReason: ["not-an-object"],
      })
    );
    expect(center.pendingApprovals[1].displayReason).toBeUndefined();

    center.ingest(
      waterfall("approval/request", "e-bad2", "s1", {
        toolName: "bash",
        displayReason: { num: 42, empty: "" },
      })
    );
    expect(center.pendingApprovals[2].displayReason).toBeUndefined();
  });

  it("question waterfall 入队：questions 原样透传、eventId 为键", () => {
    const { client } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest(waterfall("user-questions/request", "e2", "s1", questionRequest));
    expect(center.pendingQuestions).toEqual([
      { eventId: "e2", sessionId: "s1", questions: questionRequest.questions },
    ]);
  });

  it("cancel 帧按 eventId 移除（approval 与 question 两条）", () => {
    const { client } = makeClient();
    const center = new ApprovalCenter(client);
    let changed = 0;
    center.onChange(() => changed++);
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    center.ingest(waterfall("user-questions/request", "e2", "s1", questionRequest));
    expect(changed).toBe(2);
    center.ingest({ type: "cancel", eventId: "e1" });
    expect(center.pendingApprovals).toHaveLength(0);
    expect(center.pendingQuestions).toHaveLength(1);
    center.ingest({ type: "cancel", eventId: "e2" });
    expect(center.pendingApprovals).toHaveLength(0);
    expect(center.pendingQuestions).toHaveLength(0);
    expect(changed).toBe(4);
  });

  it("emit 帧忽略", () => {
    const { client } = makeClient();
    const center = new ApprovalCenter(client);
    let changed = 0;
    center.onChange(() => changed++);
    center.ingest({ type: "emit", event: "api-session/status", args: [{}] });
    expect(center.pendingApprovals).toHaveLength(0);
    expect(center.pendingQuestions).toHaveLength(0);
    expect(changed).toBe(0);
  });

  it("decideApproval → answerEvent 精确载荷 {clientId,eventId,outcome:{kind:result,value:allowed-once}}；成功认领本地出队", async () => {
    const { client, calls } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest({ type: "ready", clientId: "c-1", host: { home: "C:/Users/test" } });
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    expect(center.pendingApprovals).toHaveLength(1);
    const claimed = await center.decideApproval(center.pendingApprovals[0], "allowed-once");
    expect(claimed).toBe(true);
    // 官方 finishRemoteEvent 只向其它 client 广播 cancel：认领方必须自己移除待决项
    expect(center.pendingApprovals).toHaveLength(0);
    expect(calls).toEqual([
      { clientId: "c-1", eventId: "e1", outcome: { kind: "result", value: "allowed-once" } },
    ]);
  });

  it("answerQuestion → value {answers} 精确载荷；成功认领本地出队", async () => {
    const { client, calls } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest({ type: "ready", clientId: "c-1", host: { home: "C:/Users/test" } });
    center.ingest(waterfall("user-questions/request", "e2", "s1", questionRequest));
    const claimed = await center.answerQuestion(center.pendingQuestions[0], [{ id: "q1", selected: ["A"] }]);
    expect(claimed).toBe(true);
    expect(center.pendingQuestions).toHaveLength(0);
    expect(calls).toEqual([
      { clientId: "c-1", eventId: "e2", outcome: { kind: "result", value: { answers: [{ id: "q1", selected: ["A"] }] } } },
    ]);
  });

  it("answerEvent 失败 → 返回 false 且待决项保留（弹窗可重试）", async () => {
    const { client } = makeClient({ answerEvent: async () => ({ ok: false }) });
    const center = new ApprovalCenter(client);
    center.ingest({ type: "ready", clientId: "c-1", host: { home: "C:/Users/test" } });
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    const claimed = await center.decideApproval(center.pendingApprovals[0], "allowed-once");
    expect(claimed).toBe(false);
    expect(center.pendingApprovals).toHaveLength(1); // 保留供重试
  });

  it("clientId 未绑定时 decideApproval/answerQuestion 抛明确错误", async () => {
    const { client, calls } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    center.ingest(waterfall("user-questions/request", "e2", "s1", questionRequest));
    const p: PendingApproval = center.pendingApprovals[0];
    const q: PendingQuestion = center.pendingQuestions[0];
    await expect(center.decideApproval(p, "rejected")).rejects.toThrow(/clientId unbound/);
    await expect(center.answerQuestion(q, [])).rejects.toThrow(/clientId unbound/);
    expect(calls).toHaveLength(0);
  });

  it("$events 流重开换新 clientId：旧代 pending 项在新代下应答用新 clientId（批 4b 重开竞态语义）", async () => {
    const { client, calls } = makeClient();
    const center = new ApprovalCenter(client);
    center.ingest({ type: "ready", clientId: "gen-1", host: { home: "C:/Users/test" } });
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    // 断线 → 重开：服务端换新 clientId 并重放 pending 事件（官方 openRemoteEvents 语义）
    center.ingest({ type: "ready", clientId: "gen-2", host: { home: "C:/Users/test" } });
    // 重放同一 eventId（服务端 pending 重放）：入队覆盖同键，不产生重复弹窗
    center.ingest(waterfall("approval/request", "e1", "s1", approvalRequest));
    expect(center.pendingApprovals).toHaveLength(1);
    const claimed = await center.decideApproval(center.pendingApprovals[0], "allowed-once");
    expect(claimed).toBe(true);
    expect(calls[0].clientId).toBe("gen-2"); // 应答用最新代 clientId
    expect(calls[0].eventId).toBe("e1");
  });

  it("$events 流重开换新 clientId 时清空上一代遗留的审批与提问待办", () => {
    const center = new ApprovalCenter({} as never);
    let changes = 0;
    center.onChange(() => (changes += 1));

    center.ingest({ type: "ready", clientId: "c1", host: { home: "C:/Users/test" } });
    center.ingest({ type: "waterfall", eventId: "e1", event: "approval/request", agentId: "s1", request: { toolName: "bash" } });
    center.ingest({ type: "waterfall", eventId: "e2", event: "user-questions/request", agentId: "s1", request: { questions: [] } });
    expect(center.pendingApprovals).toHaveLength(1);
    expect(center.pendingQuestions).toHaveLength(1);

    const before = changes;
    center.ingest({ type: "ready", clientId: "c2", host: { home: "C:/Users/test" } });
    expect(center.pendingApprovals).toHaveLength(0);
    expect(center.pendingQuestions).toHaveLength(0);
    expect(changes).toBe(before + 1);
  });

  it("重复相同 clientId 或队列为空时切换 clientId 不误清空也不误触发 notify", () => {
    const center = new ApprovalCenter({} as never);
    let changes = 0;
    center.onChange(() => (changes += 1));

    center.ingest({ type: "ready", clientId: "c1", host: { home: "C:/Users/test" } });
    center.ingest({ type: "ready", clientId: "c2", host: { home: "C:/Users/test" } });
    expect(changes).toBe(0);

    center.ingest({ type: "waterfall", eventId: "e1", event: "approval/request", agentId: "s1", request: { toolName: "bash" } });
    expect(changes).toBe(1);
    center.ingest({ type: "ready", clientId: "c2", host: { home: "C:/Users/test" } });
    expect(center.pendingApprovals).toHaveLength(1);
    expect(changes).toBe(1);
  });
});

describe("collectBackgroundNotices（面板外后台提醒去重与防重连重复）", () => {
  it("面板不可见时按 eventId 仅提醒一次，且 $events 重连清空再重放同一 eventId 不重复弹 Notice", () => {
    const state = createBackgroundNoticeState();
    const a1: PendingApproval = { eventId: "a1", sessionId: "s1", toolName: "bash" };
    const a2: PendingApproval = { eventId: "a2", sessionId: "s2", toolName: "write_file" };
    const q1: PendingQuestion = { eventId: "q1", sessionId: "s1", questions: [] };

    expect(collectBackgroundNotices(state, [a1], [q1], false)).toEqual([
      { key: "approval.bgNotice", params: { toolName: "bash" } },
      { key: "question.bgNotice" },
    ]);

    // 同一批未决再次触发：严格去重不重复弹窗
    expect(collectBackgroundNotices(state, [a1, a2], [q1], false)).toEqual([
      { key: "approval.bgNotice", params: { toolName: "write_file" } },
    ]);

    // 模拟 $events 重连换 clientId：bindEventsClient 先清空队列（[]），随后服务端重放同一批 eventId
    expect(collectBackgroundNotices(state, [], [], false)).toEqual([]);
    expect(collectBackgroundNotices(state, [a1, a2], [q1], false)).toEqual([]);
  });

  it("面板可见期间到达的项登记为已见但不弹 Notice，之后隐藏面板也不补弹旧项，且集合受 FIFO 上限约束", () => {
    const state = createBackgroundNoticeState();
    const a1: PendingApproval = { eventId: "a1", sessionId: "s1", toolName: "bash" };
    const a2: PendingApproval = { eventId: "a2", sessionId: "s1", toolName: "write_file" };
    const q1: PendingQuestion = { eventId: "q1", sessionId: "s1", questions: [] };

    // 面板可见期间新到审批与提问：不弹后台 Notice，同时登记为已见
    expect(collectBackgroundNotices(state, [a1], [q1], true)).toEqual([]);

    // 随后用户隐藏面板，再有新审批 a2 到达：仅提醒新项 a2，不补弹已见过的 a1/q1
    expect(collectBackgroundNotices(state, [a1, a2], [q1], false)).toEqual([
      { key: "approval.bgNotice", params: { toolName: "write_file" } },
    ]);

    // 有界 FIFO：持续涌入 >256 条不同 eventId 时集合大小封顶，不无限增长
    for (let i = 0; i < 300; i++) {
      collectBackgroundNotices(state, [{ eventId: `bulk-${i}`, sessionId: "s1", toolName: "bash" }], [], true);
    }
    expect(state.approvalIds.size).toBeLessThanOrEqual(256);
  });
});
