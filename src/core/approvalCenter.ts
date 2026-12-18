import type { DshClient } from "../transport/client";
import type {
  ApprovalDisplayReason,
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
  RemoteEventDownlinkFrame,
} from "../transport/types";
import { isObject } from "./narrow";

/** 审批请求的 waterfall request 载荷（线上形状，批 4a-2 核实；0.3.0 新增可选 displayReason）。 */
interface ApprovalRequestShape {
  toolName: string;
  callId?: string;
  reason?: string;
  displayReason?: unknown;
}

/** 提问请求的 waterfall request 载荷（线上形状）。 */
interface QuestionRequestShape {
  questions: AskUserQuestionItem[];
}

/** 待决审批项：以 $events waterfall 帧的 eventId 为键（旧 rpcId/sessionId/approvalId 键全部废弃）。 */
export interface PendingApproval {
  eventId: string;
  sessionId: string;
  toolName: string;
  callId?: string;
  reason?: string;
  displayReason?: ApprovalDisplayReason;
}

function narrowDisplayReason(value: unknown): ApprovalDisplayReason | undefined {
  if (!isObject(value)) return undefined;
  const out: ApprovalDisplayReason = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof entry === "string" && entry.trim().length > 0) {
      out[key] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 待答提问项：以 eventId 为键。 */
export interface PendingQuestion {
  eventId: string;
  sessionId: string;
  questions: AskUserQuestionItem[];
}

export class ApprovalCenter {
  private approvals = new Map<string, PendingApproval>();
  private questions = new Map<string, PendingQuestion>();
  private listeners = new Set<() => void>();
  /** $events 流 ready 帧下发的 clientId，answerEvent 必填；流重开会换新值。 */
  private clientId?: string;

  constructor(private client: DshClient) {}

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
        console.error("[dsh-bridge] approval 监听器异常:", err);
      }
    }
  }

  get pendingApprovals(): PendingApproval[] {
    return [...this.approvals.values()];
  }

  get pendingQuestions(): PendingQuestion[] {
    return [...this.questions.values()];
  }

  /** 绑定 $events 流 clientId（ready 帧）；流重开换新 id 时清空上一代遗留待决项（服务端会重放仍活跃的 pending）。 */
  bindEventsClient(clientId: string): void {
    const switched = this.clientId !== undefined && this.clientId !== clientId;
    this.clientId = clientId;
    if (switched && (this.approvals.size > 0 || this.questions.size > 0)) {
      this.approvals.clear();
      this.questions.clear();
      this.notify();
    }
  }

  /** 清空上一服务端遗留的 clientId 与待决审批/提问（跨服务端切换时调用）。 */
  clear(): void {
    const hadPending = this.approvals.size > 0 || this.questions.size > 0;
    this.clientId = undefined;
    this.approvals.clear();
    this.questions.clear();
    if (hadPending) {
      this.notify();
    }
  }

  /**
   * 接入一帧 $events 下行帧（0.1.2-rc.1 waterfall 契约）：
   * ready → 绑定 clientId；waterfall → 按 event 入队；cancel → 按 eventId 出队；emit 忽略。
   */
  ingest(frame: RemoteEventDownlinkFrame): void {
    this.handleFrame(frame);
  }

  private handleFrame(frame: RemoteEventDownlinkFrame): void {
    switch (frame.type) {
      case "ready":
        this.bindEventsClient(frame.clientId);
        break;
      case "waterfall":
        this.handleWaterfall(frame);
        break;
      case "cancel":
        // 其它客户端认领后服务端广播；approvals/questions 两处按 eventId 移除。
        if (this.approvals.delete(frame.eventId) || this.questions.delete(frame.eventId)) this.notify();
        break;
      case "emit":
        break; // 本类忽略
      default:
        break;
    }
  }

  private handleWaterfall(frame: Extract<RemoteEventDownlinkFrame, { type: "waterfall" }>): void {
    if (frame.event === "approval/request") {
      const request = frame.request as unknown as ApprovalRequestShape;
      const displayReason = narrowDisplayReason(request.displayReason);
      this.approvals.set(frame.eventId, {
        eventId: frame.eventId,
        sessionId: frame.agentId,
        toolName: request.toolName,
        callId: request.callId,
        reason: request.reason,
        ...(displayReason === undefined ? {} : { displayReason }),
      });
      this.notify();
      return;
    }
    if (frame.event === "user-questions/request") {
      const request = frame.request as unknown as QuestionRequestShape;
      this.questions.set(frame.eventId, {
        eventId: frame.eventId,
        sessionId: frame.agentId,
        questions: request.questions,
      });
      this.notify();
      return;
    }
    // 其它 waterfall 事件忽略
  }

  /**
   * 应答审批（waterfall 三态之 result）：value = "allowed-once" | "rejected"。
   * 返回 true = 应答已被服务端接受（认领成功）——此时本地出队；
   * 官方 finishRemoteEvent 只向其它 client 广播 cancel 帧，认领方必须自己移除待决项。
   * 返回 false = 应答失败（bad-response），调用方可提示重试；clientId 未绑定则抛错。
   */
  async decideApproval(p: PendingApproval, outcome: "allowed-once" | "rejected"): Promise<boolean> {
    const clientId = this.requireClientId();
    const res = await this.client.answerEvent(clientId, p.eventId, { kind: "result", value: outcome });
    if (res.ok && this.approvals.delete(p.eventId)) this.notify();
    return res.ok;
  }

  /**
   * 应答提问：value = {answers:[{id,selected,custom?}]}。
   * 返回语义同 decideApproval：true = 认领成功且本地出队；false = 失败可重试。
   */
  async answerQuestion(p: PendingQuestion, answers: AskUserQuestionAnswerItem[]): Promise<boolean> {
    const clientId = this.requireClientId();
    const res = await this.client.answerEvent(clientId, p.eventId, { kind: "result", value: { answers } });
    if (res.ok && this.questions.delete(p.eventId)) this.notify();
    return res.ok;
  }

  private requireClientId(): string {
    if (this.clientId === undefined) {
      throw new Error("[dsh-bridge] $events ready frame not received yet (clientId unbound)");
    }
    return this.clientId;
  }
}

export interface BackgroundNoticeState {
  approvalIds: Set<string>;
  questionIds: Set<string>;
}

export interface BackgroundNoticeDescriptor {
  key: "approval.bgNotice" | "question.bgNotice";
  params?: { toolName: string };
}

/** 后台审批/提问去重集合上限（FIFO 淘汰，防止长期运行内存增长，同时容忍 $events 重连重放）。 */
const MAX_TRACKED_NOTICE_IDS = 256;

export function createBackgroundNoticeState(): BackgroundNoticeState {
  return { approvalIds: new Set<string>(), questionIds: new Set<string>() };
}

function trackSeenId(tracked: Set<string>, id: string): boolean {
  if (tracked.has(id)) return false;
  tracked.add(id);
  while (tracked.size > MAX_TRACKED_NOTICE_IDS) {
    const oldest = tracked.values().next().value;
    if (oldest === undefined) break;
    tracked.delete(oldest);
  }
  return true;
}

/**
 * 同步后台审批/提问去重状态并返回面板不可见时应弹出的 Notice 描述。
 * - 不在 pending 列表变空时清空去重集（否则 $events 重连换 clientId 清空再重放会重复弹窗），改为有界 FIFO；
 * - 面板可见期间到达的项也登记为已见，避免用户之后隐藏面板时被旧项补弹打扰。
 */
export function collectBackgroundNotices(
  state: BackgroundNoticeState,
  pendingApprovals: readonly PendingApproval[],
  pendingQuestions: readonly PendingQuestion[],
  panelVisible: boolean
): BackgroundNoticeDescriptor[] {
  const notices: BackgroundNoticeDescriptor[] = [];
  for (const p of pendingApprovals) {
    if (!trackSeenId(state.approvalIds, p.eventId)) continue;
    if (!panelVisible) {
      notices.push({ key: "approval.bgNotice", params: { toolName: p.toolName } });
    }
  }
  for (const q of pendingQuestions) {
    if (!trackSeenId(state.questionIds, q.eventId)) continue;
    if (!panelVisible) {
      notices.push({ key: "question.bgNotice" });
    }
  }
  return notices;
}
