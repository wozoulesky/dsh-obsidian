/**
 * 聊天视图的空态指引与断线横幅纯函数层。
 *
 * 将「什么时候展示提示 / 展示什么文案 / 是否显示重连按钮」从 `chatView` 的 DOM 操作中抽离，
 * 以便在 Node 测试环境下直接覆盖全部连接与加载状态分支。
 */
import type { MuxState } from "../transport/muxStream";
import type { Translate } from "./sessionStatus";

export interface EmptyStateInput {
  hasView: boolean;
  loadingSession: boolean;
  muxState: MuxState | null;
  serviceDown: boolean;
  baseUrl: string;
}

export interface EmptyStateSpec {
  visible: boolean;
  text: string;
  showRetry: boolean;
}

export interface ConnectionBannerSpec {
  visible: boolean;
  text: string;
  showRetry: boolean;
}

/** 计算消息区空态提示与重试按钮规格。 */
export function describeEmptyState(input: EmptyStateInput, t: Translate): EmptyStateSpec {
  if (input.loadingSession) {
    return { visible: true, text: t("chat.loadingSession"), showRetry: false };
  }
  if (input.hasView) {
    return { visible: false, text: "", showRetry: false };
  }
  if (input.serviceDown) {
    return { visible: true, text: t("chat.disconnectedHint"), showRetry: true };
  }
  if (input.muxState === "reconnecting" || input.muxState === null) {
    return { visible: true, text: t("chat.connectingHint", { url: input.baseUrl }), showRetry: false };
  }
  return { visible: true, text: t("chat.noSession"), showRetry: false };
}

/** 计算顶部断线/重连横幅规格（仅在 mux 处于重连状态时展示）。 */
export function describeConnectionBanner(
  muxState: MuxState | null,
  serviceDown: boolean,
  t: Translate
): ConnectionBannerSpec {
  if (muxState !== "reconnecting") {
    return { visible: false, text: "", showRetry: false };
  }
  return {
    visible: true,
    text: serviceDown ? t("chat.connBannerNotRunning") : t("chat.connBannerReconnecting"),
    showRetry: true,
  };
}
