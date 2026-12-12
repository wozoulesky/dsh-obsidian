import { describe, expect, it } from "vitest";
import { createSessionView, foldEvent, type SessionView } from "../../src/core/eventFold";
import type { SessionEvent } from "../../src/transport/types";

function ev(type: string, seq: number, data: Record<string, unknown>): SessionEvent {
  return { type, seq, time: seq * 1000, data };
}

describe("foldEvent", () => {
  it("user/message 生成用户节点，工具类来源跳过", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("user/message", 1, { id: "m1", role: "user", content: [{ type: "text", text: "你好" }], source: { kind: "user" } }));
    foldEvent(view, ev("user/message", 2, { id: "m2", role: "user", content: [{ type: "text", text: "tool-data" }], source: { kind: "tool", callId: "c1" } }));
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({ kind: "user", text: "你好" });
  });

  it("assistant/chunk 增量流式追加文本", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    foldEvent(view, ev("assistant/chunk", 2, { turn: 1, step: 1, chunk: { type: "block-start", index: 0, blockType: "text" } }));
    foldEvent(view, ev("assistant/chunk", 3, { turn: 1, step: 1, chunk: { type: "text-delta", index: 0, text: "你" } }));
    foldEvent(view, ev("assistant/chunk", 4, { turn: 1, step: 1, chunk: { type: "text-delta", index: 0, text: "好" } }));
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", text: "你好", streaming: true });
  });

  it("assistant/message 终结流式节点并生成工具卡片", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/chunk", 1, { turn: 1, step: 1, chunk: { type: "text-delta", index: 0, text: "查一下" } }));
    foldEvent(view, ev("assistant/message", 2, {
      turn: 1,
      step: 1,
      message: {
        id: "am1",
        role: "assistant",
        content: [
          { type: "text", text: "查一下" },
          { type: "tool-call", id: "c1", name: "read", arguments: '{"path":"a.md"}' },
        ],
        source: { kind: "model", provider: "deepseek", model: "v4" },
      },
    }));
    const node = view.nodes[0];
    expect(node).toMatchObject({ kind: "assistant", streaming: false });
    if (node.kind === "assistant") {
      expect(node.toolCards).toHaveLength(1);
      expect(node.toolCards[0]).toMatchObject({ id: "c1", name: "read", status: "running" });
    }
  });

  it("tool/result 落卡到对应工具卡片", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1, step: 1,
      message: { id: "am1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", arguments: "{}" }], source: { kind: "model", provider: "p", model: "m" } },
    }));
    foldEvent(view, ev("tool/result", 2, {
      turn: 1, step: 1,
      message: { id: "tr1", role: "user", content: [{ type: "tool-result", toolCallId: "c1", content: [{ type: "text", text: "文件内容" }], isError: false }], source: { kind: "tool", callId: "c1" } },
    }));
    const node = view.nodes[0];
    if (node.kind === "assistant") {
      expect(node.toolCards[0]).toMatchObject({ status: "done", resultText: "文件内容" });
    }
  });

  it("assistant/message 只有 reasoning 块时（推理模型答案写在 thinking 里）提升为可见文本", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1,
      step: 1,
      message: { id: "am1", role: "assistant", content: [{ type: "reasoning", text: "简单输出即可。测试成功。" }], source: { kind: "model", provider: "p", model: "m" } },
    }));
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", text: "简单输出即可。测试成功。" });
  });

  it("流式仅 reasoning 播放在 turn/end 兜底提升为文本", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    foldEvent(view, ev("assistant/chunk", 2, { turn: 1, step: 1, chunk: { type: "reasoning-delta", index: 0, text: "答案在这里" } }));
    foldEvent(view, ev("turn/end", 3, { turn: 1, reason: { kind: "completed" } }));
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", text: "答案在这里", streaming: false });
  });

  it("含工具调用时不提升 thinking（等真正的正文）", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1,
      step: 1,
      message: {
        id: "am1",
        role: "assistant",
        content: [{ type: "reasoning", text: "想拿工具" }, { type: "tool-call", id: "c1", name: "read", arguments: "{}" }],
        source: { kind: "model", provider: "p", model: "m" },
      },
    }));
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", text: "", reasoning: "想拿工具" });
  });

  it("command/run 与 command/done 生成命令卡片", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("command/run", 1, { commandId: "cmd1", name: "plan", args: undefined, source: { kind: "user" } }));
    expect(view.nodes[0]).toMatchObject({ kind: "command", status: "running" });
    foldEvent(view, ev("command/done", 2, { commandId: "cmd1", kind: "success", text: "计划模式已开启" }));
    expect(view.nodes[0]).toMatchObject({ kind: "command", status: "success", text: "计划模式已开启" });
  });

  it("session/title 与 plan/mode 更新头部状态", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("session/title", 1, { title: "我的会话", source: "fallback" }));
    expect(view.title).toBe("我的会话");
    foldEvent(view, ev("plan/mode", 2, { active: true }));
    expect(view.plan.active).toBe(true);
  });

  it("turn/start 与 turn/end 维护 running 标志", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    expect(view.running).toBe(true);
    foldEvent(view, ev("turn/end", 2, { turn: 1, reason: { kind: "completed" } }));
    expect(view.running).toBe(false);
  });

  it("回合出错时追加错误节点", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    foldEvent(view, ev("turn/end", 2, { turn: 1, reason: { kind: "error", error: { message: "模型挂了", code: "E1" } } }));
    expect(view.nodes.at(-1)).toMatchObject({ kind: "error", text: "模型挂了" });
  });

  /**
   * 回归（真机发现）：`turn/end` 的 reason 除 `error` 外还有
   * `completed | blocked | aborted | interrupted | max-tokens | forked`
   * （见 DSH `dsh-agent/lib/types/consumed-work.js` 的 accountsForClaim）。
   *
   * 之前只处理 `error`，其余情况**不产生任何节点**。真机后果：给一个已归档/不可执行的
   * 旧会话发消息，`prompt` 返回 accepted:true，服务端立刻 `turn/end {kind:"blocked"}`
   * （pre-step 被 gate 拒绝、消息被丢弃、工作永远不会执行），而界面上那条消息
   * 发出去就消失了，用户完全不知道发生了什么。
   *
   * 修复：非 completed 的异常收尾必须留下可见节点，且要能区分「出错」与「没执行」。
   */
  it("turn/end 为 blocked → 追加 notice 节点（回合未执行，用户必须知情）", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    foldEvent(view, ev("turn/end", 2, { turn: 1, reason: { kind: "blocked" } }));
    const node = view.nodes.at(-1);
    expect(node).toMatchObject({ kind: "notice", reason: "blocked" });
    expect(view.running).toBe(false);
  });

  it("turn/end 为 aborted / interrupted / max-tokens → 也留下 notice 节点", () => {
    for (const reason of ["aborted", "interrupted", "max-tokens"] as const) {
      const view = createSessionView("s1");
      foldEvent(view, ev("turn/start", 1, { turn: 1 }));
      foldEvent(view, ev("turn/end", 2, { turn: 1, reason: { kind: reason } }));
      expect(view.nodes.at(-1)).toMatchObject({ kind: "notice", reason });
    }
  });

  it("turn/end 为 completed → 不得追加 notice（正常收尾不留噪音）", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    foldEvent(view, ev("turn/end", 2, { turn: 1, reason: { kind: "completed" } }));
    expect(view.nodes.filter((n) => n.kind === "notice")).toHaveLength(0);
  });

  it("turn/end 缺 reason → 视作正常收尾，不追加 notice（老服务端/畸形帧不制造噪音）", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/start", 1, { turn: 1 }));
    foldEvent(view, ev("turn/end", 2, { turn: 1 }));
    expect(view.nodes.filter((n) => n.kind === "notice")).toHaveLength(0);
  });

  it("同一回合多步骤生成多个 assistant 节点", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/chunk", 1, { turn: 1, step: 1, chunk: { type: "text-delta", index: 0, text: "第一步" } }));
    foldEvent(view, ev("assistant/message", 2, { turn: 1, step: 1, message: { id: "am1", role: "assistant", content: [{ type: "text", text: "第一步" }], source: { kind: "model", provider: "p", model: "m" } } }));
    foldEvent(view, ev("assistant/chunk", 3, { turn: 1, step: 2, chunk: { type: "text-delta", index: 0, text: "第二步" } }));
    foldEvent(view, ev("assistant/message", 4, { turn: 1, step: 2, message: { id: "am2", role: "assistant", content: [{ type: "text", text: "第二步" }], source: { kind: "model", provider: "p", model: "m" } } }));
    expect(view.nodes.filter((n) => n.kind === "assistant")).toHaveLength(2);
    expect(view.nodes[0]).toMatchObject({ text: "第一步", streaming: false });
    expect(view.nodes[1]).toMatchObject({ text: "第二步", streaming: false });
  });

  it("tool/result 的 isError 信号置为错误状态", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1, step: 1,
      message: { id: "am1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "write", arguments: "{}" }], source: { kind: "model", provider: "p", model: "m" } },
    }));
    foldEvent(view, ev("tool/result", 2, {
      turn: 1, step: 1,
      message: { id: "tr1", role: "user", content: [{ type: "tool-result", toolCallId: "c1", content: [{ type: "text", text: "失败原因" }], isError: true }], source: { kind: "tool", callId: "c1" } },
    }));
    const node = view.nodes[0];
    if (node.kind === "assistant") {
      expect(node.toolCards[0]).toMatchObject({ status: "error", resultText: "失败原因" });
    }
  });

  it("无流式前缀的 assistant/message 填充文本", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1, step: 1,
      message: { id: "am1", role: "assistant", content: [{ type: "text", text: "完整回复" }], source: { kind: "model", provider: "p", model: "m" } },
    }));
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", text: "完整回复", streaming: false });
  });

  it("assistant/message 提取 reasoning 块（历史回放路径）", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1, step: 1,
      message: {
        id: "am1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "思考过程" },
          { type: "text", text: "回复" },
        ],
        source: { kind: "model", provider: "p", model: "m" },
      },
    }));
    expect(view.nodes[0]).toMatchObject({ kind: "assistant", reasoning: "思考过程", text: "回复" });
  });

  it("独立 tool/call 事件创建工具卡片", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("tool/call", 1, { turn: 1, step: 1, callId: "c9", name: "bash", arguments: '{"cmd":"ls"}' }));
    const node = view.nodes[0];
    expect(node.kind).toBe("assistant");
    if (node.kind === "assistant") {
      expect(node.toolCards[0]).toMatchObject({ id: "c9", name: "bash", status: "running" });
    }
  });

  it("dsh-bridge/corrupt-record 折叠为 notice(reason='corrupt-record') 且推进 seq 边界", () => {
    const view = createSessionView("s1");
    foldEvent(view, { type: "dsh-bridge/corrupt-record", seq: 7, time: 7000, data: { error: "bad chunk" } });
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({ kind: "notice", reason: "corrupt-record", seq: 7 });
    expect(view.firstSeq).toBe(7);
    expect(view.lastSeq).toBe(7);
  });

  it("dsh-bridge/corrupt-record 未知 seq(-1) 折叠为 notice 且不覆盖 firstSeq/lastSeq", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("user/message", 5, { id: "m1", role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } }));
    foldEvent(view, { type: "dsh-bridge/corrupt-record", seq: -1, time: 0, data: { error: "bad chunk" } });
    expect(view.nodes).toHaveLength(2);
    expect(view.nodes[1]).toMatchObject({ kind: "notice", reason: "corrupt-record", seq: -1 });
    expect(view.firstSeq).toBe(5);
    expect(view.lastSeq).toBe(5);
  });

  it("foldEvent 对非对象或 null 畸形事件安全跳过不抛错", () => {
    const view = createSessionView("s1");
    expect(() => foldEvent(view, null as unknown as SessionEvent)).not.toThrow();
    expect(() => foldEvent(view, "corrupt" as unknown as SessionEvent)).not.toThrow();
    expect(view.nodes).toHaveLength(0);
    expect(view.firstSeq).toBe(-1);
    expect(view.lastSeq).toBe(-1);
  });

  it("0.3.0 V4 tool/result（role=tool、无包装层、顶层 toolCallId/isError）正确落卡且保留文本与错误态", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("assistant/message", 1, {
      turn: 1,
      step: 1,
      message: {
        id: "am1",
        role: "assistant",
        content: [
          { type: "tool-call", id: "c-ok", name: "read", arguments: "{}" },
          { type: "tool-call", id: "c-err", name: "bash", arguments: "{}" },
        ],
        source: { kind: "model", provider: "p", model: "m" },
      },
    }));
    foldEvent(view, ev("tool/result", 2, {
      turn: 1,
      step: 1,
      message: {
        id: "tr-ok",
        role: "tool",
        toolCallId: "c-ok",
        content: [{ type: "text", text: "V4 文件正文" }],
        source: { kind: "tool", callId: "c-ok" },
      },
    }));
    foldEvent(view, ev("tool/result", 3, {
      turn: 1,
      step: 1,
      message: {
        id: "tr-err",
        role: "tool",
        toolCallId: "c-err",
        isError: true,
        content: [{ type: "text", text: "V4 命令退出码 1" }],
        source: { kind: "tool", callId: "c-err" },
      },
    }));
    const node = view.nodes[0];
    expect(node.kind).toBe("assistant");
    if (node.kind === "assistant") {
      expect(node.toolCards[0]).toMatchObject({ id: "c-ok", status: "done", resultText: "V4 文件正文" });
      expect(node.toolCards[1]).toMatchObject({ id: "c-err", status: "error", resultText: "V4 命令退出码 1" });
    }
  });

  it("0.3.0 V4 tool/result 仅带 message.toolCallId（省略 source.callId）也可匹配卡片", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("tool/call", 1, { turn: 1, step: 1, callId: "c-top", name: "glob", arguments: "{}" }));
    foldEvent(view, ev("tool/result", 2, {
      turn: 1,
      step: 1,
      message: {
        id: "tr-top",
        role: "tool",
        toolCallId: "c-top",
        isError: false,
        content: [{ type: "text", text: "a.md\nb.md" }],
        source: { kind: "tool" },
      },
    }));
    const node = view.nodes[0];
    expect(node.kind).toBe("assistant");
    if (node.kind === "assistant") {
      expect(node.toolCards[0]).toMatchObject({ id: "c-top", status: "done", resultText: "a.md\nb.md" });
    }
  });

  it("0.3.0 user/message source.kind=retry 且无文本无图片时跳过不生成空白气泡，有文本或图片时保留", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("user/message", 1, { id: "r1", role: "user", content: [], source: { kind: "retry" } }));
    foldEvent(view, ev("user/message", 2, { id: "r2", role: "user", content: [{ type: "text", text: "   " }], source: { kind: "retry" } }));
    expect(view.nodes).toHaveLength(0);

    foldEvent(view, ev("user/message", 3, { id: "r3", role: "user", content: [{ type: "text", text: "重试说明" }], source: { kind: "retry" } }));
    foldEvent(view, ev("user/message", 4, { id: "r4", role: "user", content: [{ type: "image", attachment: { attachmentId: "a1" } }], source: { kind: "retry" } }));
    expect(view.nodes).toHaveLength(2);
    expect(view.nodes[0]).toMatchObject({ kind: "user", text: "重试说明", sourceKind: "retry" });
    expect(view.nodes[1]).toMatchObject({ kind: "user", imageCount: 1, sourceKind: "retry" });
  });

  it("0.3.0 user/message source.kind=user-question-reply 格式化 JSON 回答摘要，非 JSON 或非匹配载荷回落原文", () => {
    const view = createSessionView("s1");
    const fullPayload = JSON.stringify({
      kind: "answer_to_pending_question",
      tool: "ask_user_question",
      callId: "q-call-1",
      questions: [
        { id: "q1", header: "框架", question: "选择测试框架" },
        { id: "q2", question: "补充要求" },
      ],
      answers: [
        { id: "q1", selected: ["Vitest"] },
        { id: "q2", selected: [], custom: "保持纯函数" },
      ],
    });
    foldEvent(view, ev("user/message", 1, {
      id: "uq1",
      role: "user",
      content: [{ type: "text", text: fullPayload }],
      source: { kind: "user-question-reply", callId: "q-call-1", outcome: "answered" },
    }));
    const minimalPayload = JSON.stringify({
      kind: "answer_to_pending_question",
      answers: [{ id: "q3", selected: ["A", "B"], custom: "备注" }],
    });
    foldEvent(view, ev("user/message", 2, {
      id: "uq2",
      role: "user",
      content: [{ type: "text", text: minimalPayload }],
      source: { kind: "user-question-reply" },
    }));
    foldEvent(view, ev("user/message", 3, {
      id: "uq3",
      role: "user",
      content: [{ type: "text", text: "plain fallback text" }],
      source: { kind: "user-question-reply" },
    }));
    foldEvent(view, ev("user/message", 4, {
      id: "uq4",
      role: "user",
      content: [{ type: "text", text: '{"kind":"other"}' }],
      source: { kind: "user-question-reply" },
    }));

    expect(view.nodes).toHaveLength(4);
    expect(view.nodes[0]).toMatchObject({ kind: "user", sourceKind: "user-question-reply" });
    const t0 = (view.nodes[0] as { text: string }).text;
    expect(t0).toContain("框架 — 选择测试框架");
    expect(t0).toContain("Vitest");
    expect(t0).toContain("补充要求");
    expect(t0).toContain("保持纯函数");
    expect(t0).not.toContain("answer_to_pending_question");

    const t1 = (view.nodes[1] as { text: string }).text;
    expect(t1).toContain("A, B, 备注");
    expect(t1).not.toContain("answer_to_pending_question");

    expect((view.nodes[2] as { text: string }).text).toBe("plain fallback text");
    expect((view.nodes[3] as { text: string }).text).toBe('{"kind":"other"}');
  });
});

/**
 * P1-3：底层错误国际化。服务端错误正文原样透传（不翻译服务端文案），
 * 但**本地兜底文案**必须是英文，避免英文用户看到中文 `未知错误`。
 * 渲染时的本地化前缀由 UI 层 `chat.turnError` 负责。
 */
describe("错误节点兜底文案（P1-3）", () => {
  /** 汉字扫描：本地兜底文案不得含中文。 */
  const HAN = /[\u4e00-\u9fff]/u;

  it("turn/end 错误缺少服务端正文 → 兜底文案为英文且非空", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/end", 1, { turn: 1, reason: { kind: "error" } }));
    const node = view.nodes.at(-1);
    expect(node).toMatchObject({ kind: "error" });
    const text = (node as { text: string }).text;
    expect(typeof text).toBe("string");
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(HAN);
  });

  it("服务端错误正文仍是原样透传（不因兜底改动被覆盖）", () => {
    const view = createSessionView("s1");
    foldEvent(view, ev("turn/end", 1, { turn: 1, reason: { kind: "error", error: { message: "模型挂了" } } }));
    expect(view.nodes.at(-1)).toMatchObject({ kind: "error", text: "模型挂了" });
  });
});
