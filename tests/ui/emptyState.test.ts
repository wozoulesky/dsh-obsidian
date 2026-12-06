import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { describeConnectionBanner, describeEmptyState } from "../../src/ui/emptyState";
import { I18n } from "../../src/i18n";

const i18n = new I18n();
const t = (k: string, p?: Record<string, string | number>) => i18n.t(k, p);

describe("emptyState 纯函数", () => {
  it("有视图且不在加载中时隐藏空态", () => {
    expect(
      describeEmptyState(
        { hasView: true, loadingSession: false, muxState: "connected", serviceDown: false, baseUrl: "http://127.0.0.1:53123" },
        t
      )
    ).toEqual({
      visible: false,
      text: "",
      showRetry: false,
    });
  });

  it("加载会话中显示 loadingSession 文案且不显示重试按钮", () => {
    const res = describeEmptyState(
      { hasView: false, loadingSession: true, muxState: "connected", serviceDown: false, baseUrl: "http://127.0.0.1:53123" },
      t
    );
    expect(res).toEqual({ visible: true, text: t("chat.loadingSession"), showRetry: false });
  });

  it("DSH 未运行时给出指引并展示重新连接按钮", () => {
    const res = describeEmptyState(
      { hasView: false, loadingSession: false, muxState: "reconnecting", serviceDown: true, baseUrl: "http://127.0.0.1:53123" },
      t
    );
    expect(res.visible).toBe(true);
    expect(res.showRetry).toBe(true);
    expect(res.text).toBe(t("chat.disconnectedHint"));
  });

  it("连接中（非 serviceDown）显示正在连接当前地址", () => {
    const res = describeEmptyState(
      { hasView: false, loadingSession: false, muxState: "reconnecting", serviceDown: false, baseUrl: "http://127.0.0.1:53123" },
      t
    );
    expect(res).toEqual({ visible: true, text: t("chat.connectingHint", { url: "http://127.0.0.1:53123" }), showRetry: false });
  });

  it("已连接且无会话显示尚无会话提示", () => {
    const res = describeEmptyState(
      { hasView: false, loadingSession: false, muxState: "connected", serviceDown: false, baseUrl: "http://127.0.0.1:53123" },
      t
    );
    expect(res).toEqual({ visible: true, text: t("chat.noSession"), showRetry: false });
  });

  it("describeConnectionBanner 仅在断线或重连中显示", () => {
    expect(describeConnectionBanner("connected", false, t).visible).toBe(false);
    expect(describeConnectionBanner(null, false, t).visible).toBe(false);
    expect(describeConnectionBanner("reconnecting", true, t)).toEqual({
      visible: true,
      text: t("chat.connBannerNotRunning"),
      showRetry: true,
    });
    expect(describeConnectionBanner("reconnecting", false, t)).toEqual({
      visible: true,
      text: t("chat.connBannerReconnecting"),
      showRetry: true,
    });
  });

  it("styles.css 中 .dsh-hidden 位于所有 display 声明之后，避免被 flex 规则覆盖", () => {
    const css = readFileSync(resolve(__dirname, "../../styles.css"), "utf8");
    const hiddenIndex = css.lastIndexOf(".dsh-hidden {");
    expect(hiddenIndex).toBeGreaterThan(-1);
    const flexDisplays = [...css.matchAll(/display\s*:\s*(?:flex|inline-flex|grid|block)\b/g)];
    expect(flexDisplays.length).toBeGreaterThan(0);
    for (const match of flexDisplays) {
      expect(match.index ?? -1).toBeLessThan(hiddenIndex);
    }
  });
});
