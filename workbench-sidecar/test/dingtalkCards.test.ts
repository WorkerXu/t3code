import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  compactDingTalkPreview,
  normalizeSafeHttpUrl,
  parseDingTalkCard,
  trimExtractedUrlCandidate,
} from "../src/dingtalk/cardSummary.ts";
import type { DingTalkDwsClient } from "../src/dingtalk/dws/client.ts";
import type { DingTalkDwsInstaller } from "../src/dingtalk/dws/install.ts";
import { DingTalkLiveStore } from "../src/dingtalk/liveStore.ts";
import {
  dingtalkMessageSummary,
  parseDingTalkMessageContent,
  parseMessages,
  previewOfMessage,
} from "../src/dingtalk/parse.ts";
import { DingTalkService } from "../src/dingtalk/service.ts";
import type { DwsEventRecord } from "../src/dingtalk/types.ts";
import { Logger } from "../src/shared/logger.ts";

function makeMessageRow(id: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    messageId: id,
    conversationId: "cid-1",
    sender: "张三",
    senderOpenDingTalkId: "dt-1",
    createTime: 1760000000000,
    text,
    ...extra,
  };
}

describe("DingTalk URL normalization, share/link cards, JSON cards & live parity", () => {
  it("normalizes safe HTTP(S) URLs, unwraps dingtalk page/link, rejects unsafe schemes, and trims boundaries", () => {
    assert.deepEqual(normalizeSafeHttpUrl("https://activity.aihuishou.com/n/minions-download"), {
      url: "https://activity.aihuishou.com/n/minions-download",
      host: "activity.aihuishou.com",
    });

    assert.deepEqual(
      normalizeSafeHttpUrl(
        "dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Fmonitor.example.com%2Falert%2F42%3Fenv%3Dprod&pc_slide=true",
      ),
      {
        url: "https://monitor.example.com/alert/42?env=prod",
        host: "monitor.example.com",
      },
    );

    assert.equal(normalizeSafeHttpUrl("javascript:alert(1)"), null);
    assert.equal(normalizeSafeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(normalizeSafeHttpUrl("file:///etc/passwd"), null);
    assert.equal(normalizeSafeHttpUrl("dingtalk://dingtalkclient/page/calendar?id=123"), null);
    assert.equal(
      normalizeSafeHttpUrl("dingtalk://dingtalkclient/page/link?url=javascript%3Aalert(1)"),
      null,
    );

    assert.equal(
      trimExtractedUrlCandidate("https://www.figma.com/design/abc?node-id=1-2&t=abc@靳春(靳春)"),
      "https://www.figma.com/design/abc?node-id=1-2&t=abc",
    );
    assert.equal(
      trimExtractedUrlCandidate("https://www.figma.com/design/abc?t=abc@Alice(Alice)"),
      "https://www.figma.com/design/abc?t=abc",
    );
    assert.equal(
      trimExtractedUrlCandidate("https://medium.com/@author/post"),
      "https://medium.com/@author/post",
    );
    assert.equal(
      trimExtractedUrlCandidate("https://en.wikipedia.org/wiki/Foo_(bar))."),
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    );
    assert.equal(
      trimExtractedUrlCandidate("https://example.com/docs，请查看"),
      "https://example.com/docs",
    );
  });

  it("parses real dws [分享] triple-URL share links and [链接] payloads cleanly", () => {
    const messages = parseMessages(
      {
        messages: [
          makeMessageRow(
            "m-ahs",
            "[分享] 爱回收 https://activity.aihuishou.com/n/minions-download https://activity.aihuishou.com/n/minions-download url: https://activity.aihuishou.com/n/minions-download",
            { createTime: 1760000005000 },
          ),
          makeMessageRow(
            "m-data",
            "[分享] Data System https://data-system.eshetang.com/product/ahs-synced-product/list https://data-system.eshetang.com/product/ahs-synced-product/list url: https://data-system.eshetang.com/product/ahs-synced-product/list",
            { createTime: 1760000004000 },
          ),
          makeMessageRow(
            "m-swagger",
            "[分享] Swagger UI http://stage.recycle-xy.service.t.zhixiangyao.com/swagger-ui/#/C2B%E5%9B%9E%E6%94%B6/getQualityItemsUsingPOST http://stage.recycle-xy.service.t.zhixiangyao.com/swagger-ui/#/C2B%E5%9B%9E%E6%94%B6/getQualityItemsUsingPOST url: http://stage.recycle-xy.service.t.zhixiangyao.com/swagger-ui/#/C2B%E5%9B%9E%E6%94%B6/getQualityItemsUsingPOST",
            { createTime: 1760000003000 },
          ),
          makeMessageRow(
            "m-desc",
            "[分享] 回收链路评审文档\n2026 Q4 质检接口优化方案\nurl: https://docs.example.com/prd/q4",
            { createTime: 1760000002000 },
          ),
          makeMessageRow(
            "m-link",
            "[链接] 监控看板 url: dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Fgrafana.example.com%2Fd%2F123&pc_slide=true",
            { createTime: 1760000001000 },
          ),
          makeMessageRow("m-nourl", "[分享] 内部会议纪要汇总", { createTime: 1760000000500 }),
          makeMessageRow("m-quoted", "请看一下这个链接", {
            createTime: 1760000000100,
            quotedMessage: {
              sender: "李四",
              content:
                "[分享] 爱回收 https://activity.aihuishou.com/n/minions-download https://activity.aihuishou.com/n/minions-download url: https://activity.aihuishou.com/n/minions-download",
              openMessageId: "m-ahs",
            },
          }),
        ],
      },
      null,
    );

    const byId = new Map(messages.map((m) => [m.messageId, m]));

    const ahs = byId.get("m-ahs")!;
    assert.equal(ahs.text, "");
    assert.equal(ahs.unsupported, false);
    assert.equal(ahs.cardTitle, "[分享] 爱回收");
    assert.deepEqual(ahs.card, {
      kind: "link",
      label: "分享",
      title: "爱回收",
      url: "https://activity.aihuishou.com/n/minions-download",
      host: "activity.aihuishou.com",
    });
    assert.equal(dingtalkMessageSummary(ahs), "[分享] 爱回收");
    assert.equal(previewOfMessage(ahs), "张三：[分享] 爱回收");

    const data = byId.get("m-data")!;
    assert.deepEqual(data.card, {
      kind: "link",
      label: "分享",
      title: "Data System",
      url: "https://data-system.eshetang.com/product/ahs-synced-product/list",
      host: "data-system.eshetang.com",
    });
    assert.equal(data.unsupported, false);

    const swagger = byId.get("m-swagger")!;
    assert.deepEqual(swagger.card, {
      kind: "link",
      label: "分享",
      title: "Swagger UI",
      url: "http://stage.recycle-xy.service.t.zhixiangyao.com/swagger-ui/#/C2B%E5%9B%9E%E6%94%B6/getQualityItemsUsingPOST",
      host: "stage.recycle-xy.service.t.zhixiangyao.com",
    });

    const desc = byId.get("m-desc")!;
    assert.deepEqual(desc.card, {
      kind: "link",
      label: "分享",
      title: "回收链路评审文档",
      description: "2026 Q4 质检接口优化方案",
      url: "https://docs.example.com/prd/q4",
      host: "docs.example.com",
    });

    const link = byId.get("m-link")!;
    assert.deepEqual(link.card, {
      kind: "link",
      label: "链接",
      title: "监控看板",
      url: "https://grafana.example.com/d/123",
      host: "grafana.example.com",
    });
    assert.equal(link.cardTitle, "[链接] 监控看板");

    const noUrl = byId.get("m-nourl")!;
    assert.equal(noUrl.unsupported, false);
    assert.deepEqual(noUrl.card, {
      kind: "card",
      label: "分享",
      title: "内部会议纪要汇总",
    });
    assert.notEqual(noUrl.cardTitle, "[卡片] 在手机上查看");

    const quoted = byId.get("m-quoted")!;
    assert.equal(quoted.quotedMessage?.text, "[分享] 爱回收");
  });

  it("preserves bracket-prefixed text and developer-pasted JSON instead of collapsing them to opaque cards", () => {
    const pastedJson = '{"requestId":"req-001","categoryId":576,"brandName":"RIMOWA"}';
    const pastedArray = '[{"id":1,"name":"demo"}]';
    const messages = parseMessages(
      {
        messages: [
          makeMessageRow("m-notice", "[通知] 明天10点开会", { createTime: 1760000003000 }),
          makeMessageRow("m-idea", "[灵感] 支持快捷键跳转", { createTime: 1760000002000 }),
          makeMessageRow("m-json", pastedJson, { createTime: 1760000001000 }),
          makeMessageRow("m-arr", pastedArray, { createTime: 1760000000500 }),
        ],
      },
      null,
    );
    const byId = new Map(messages.map((m) => [m.messageId, m]));

    assert.equal(byId.get("m-notice")?.text, "[通知] 明天10点开会");
    assert.equal(byId.get("m-notice")?.card, undefined);
    assert.equal(byId.get("m-notice")?.cardTitle, undefined);
    assert.equal(byId.get("m-notice")?.unsupported, false);

    assert.equal(byId.get("m-idea")?.text, "[灵感] 支持快捷键跳转");
    assert.equal(byId.get("m-idea")?.card, undefined);

    assert.equal(byId.get("m-json")?.text, pastedJson);
    assert.equal(byId.get("m-json")?.card, undefined);
    assert.equal(byId.get("m-json")?.cardTitle, undefined);
    assert.equal(byId.get("m-json")?.unsupported, false);

    assert.equal(byId.get("m-arr")?.text, pastedArray);
    assert.equal(byId.get("m-arr")?.card, undefined);
  });

  it("parses structured DingTalk JSON cards (zh_Hans, chains, actionCard, link, oa, interactiveCard, CardKit) and truly opaque cards", () => {
    const chainRaw = [
      "chains",
      JSON.stringify({ id: "chains", text: { zh_Hans: "周五团建接龙" }, type: "TITLE" }),
      JSON.stringify({ text: { zh_Hans: "张三发起，已有 5 人参与" }, type: "DESCRIPTION" }),
    ].join("\n");
    const chainCard = parseDingTalkCard(chainRaw);
    assert.deepEqual(chainCard, {
      kind: "chain",
      label: "群接龙",
      title: "周五团建接龙",
      description: "已有 5 人参与",
    });

    const zhUrlCard = parseDingTalkCard(
      JSON.stringify({
        text: { zh_Hans: "审批待办" },
        type: "TITLE",
        pcUrl: "dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Foa.example.com%2Ftodo%2F9",
      }),
    );
    assert.deepEqual(zhUrlCard, {
      kind: "card",
      label: "卡片",
      title: "审批待办",
      url: "https://oa.example.com/todo/9",
      host: "oa.example.com",
    });

    const actionCard = parseDingTalkCard(
      JSON.stringify({
        msgtype: "actionCard",
        actionCard: {
          title: "生产发布单 #42",
          text: "请确认回收核心服务发布",
          singleURL:
            "dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Fdeploy.example.com%2F42",
        },
      }),
    );
    assert.deepEqual(actionCard, {
      kind: "card",
      label: "卡片",
      title: "生产发布单 #42",
      description: "请确认回收核心服务发布",
      url: "https://deploy.example.com/42",
      host: "deploy.example.com",
    });

    const linkJsonCard = parseDingTalkCard(
      JSON.stringify({
        msgtype: "link",
        link: {
          title: "OpenAPI 文档",
          text: "C2B 回收质检接口",
          messageUrl: "https://api.example.com/docs",
        },
      }),
    );
    assert.deepEqual(linkJsonCard, {
      kind: "link",
      label: "链接",
      title: "OpenAPI 文档",
      description: "C2B 回收质检接口",
      url: "https://api.example.com/docs",
      host: "api.example.com",
    });

    const oaCard = parseDingTalkCard(
      JSON.stringify({
        msgtype: "oa",
        oa: {
          pc_message_url: "https://oa.example.com/ticket/108",
          head: { text: "工单提醒" },
          body: {
            title: "工单 #108 待处理",
            content: "请及时跟进客户反馈",
            form: [{ key: "优先级", value: "P1" }],
          },
        },
      }),
    );
    assert.deepEqual(oaCard, {
      kind: "card",
      label: "工单提醒",
      title: "工单 #108 待处理",
      description: "请及时跟进客户反馈\n优先级：P1",
      url: "https://oa.example.com/ticket/108",
      host: "oa.example.com",
    });

    const interactiveCard = parseDingTalkCard(
      JSON.stringify({
        cardTemplateId: "tpl_daily",
        cardData: {
          cardParamMap: {
            title: "研发日报汇总",
            summary: "今日完成 3 项需求上线",
            openUrl: "https://report.example.com/daily",
          },
        },
      }),
    );
    assert.deepEqual(interactiveCard, {
      kind: "card",
      label: "卡片",
      title: "研发日报汇总",
      description: "今日完成 3 项需求上线",
      url: "https://report.example.com/daily",
      host: "report.example.com",
    });

    const cardKit = parseDingTalkCard(
      JSON.stringify({
        header: { title: { text: "构建通知" } },
        contents: [{ type: "markdown", text: "分支 main 构建成功" }],
      }),
    );
    assert.deepEqual(cardKit, {
      kind: "card",
      label: "卡片",
      title: "构建通知",
      description: "分支 main 构建成功",
    });

    // Opaque DingTalk card JSON -> unsupported
    const opaqueJson = parseDingTalkMessageContent(
      JSON.stringify({ templateId: "tpl_1", cardData: {} }),
    );
    assert.deepEqual(opaqueJson, {
      text: "",
      cardTitle: "[卡片] 在钉钉中查看",
      card: { kind: "unsupported", label: "卡片", title: "在钉钉中查看" },
      format: "text",
      unsupported: true,
    });

    // Bare [卡片] marker -> unsupported
    const bareCard = parseDingTalkMessageContent("[卡片]");
    assert.equal(bareCard.card?.kind, "unsupported");
    assert.equal(bareCard.cardTitle, "[卡片] 在钉钉中查看");
    assert.equal(bareCard.unsupported, true);
    assert.equal(
      compactDingTalkPreview(JSON.stringify({ templateId: "tpl_1", cardData: {} })),
      "[卡片] 在钉钉中查看",
    );
  });

  it("rejects unsafe URL schemes in share links and JSON cards", () => {
    const jsShare = parseDingTalkMessageContent("[分享] 恶意脚本 url: javascript:alert(1)");
    assert.equal(jsShare.card?.url, undefined);
    assert.equal(jsShare.card?.title, "恶意脚本");
    assert.equal(jsShare.unsupported, false);

    const dataShare = parseDingTalkMessageContent(
      "[链接] 数据页 url: data:text/html,<script>alert(1)</script>",
    );
    assert.equal(dataShare.card?.url, undefined);
    assert.equal(dataShare.card?.title, "数据页");
    assert.equal(dataShare.card?.description, undefined);

    const jsActionCard = parseDingTalkCard(
      JSON.stringify({
        msgtype: "actionCard",
        actionCard: {
          title: "安全测试卡片",
          text: "说明文字",
          singleURL: "javascript:alert(1)",
        },
      }),
    );
    assert.equal(jsActionCard?.url, undefined);
    assert.equal(jsActionCard?.title, "安全测试卡片");
  });

  it("parses bot Markdown alert cards with <imageContent> and dingtalk:// links", () => {
    const raw = [
      "<imageContent>图片内容: 折线图</imageContent>",
      "【云监控】生产环境节点告警",
      ">**告警名称:** [节点内存使用率_saas](dingtalk://dingtalkclient/page/link?url=https%3A%2F%2Fmonitor.example.com%2Falert%2F7)",
      ">- **当前值:** `92.5%`",
    ].join("\n");
    const parsed = parseDingTalkMessageContent(raw);
    assert.equal(parsed.card, null);
    assert.equal(parsed.cardTitle, "【云监控】生产环境节点告警");
    assert.equal(parsed.format, "markdown");
    assert.equal(parsed.unsupported, false);
    assert.ok(parsed.text.includes("**告警名称:**"));
    assert.ok(!parsed.text.includes("<imageContent>"));
  });

  it("produces identical card metadata for live SSE events and historical list responses, preserved in live store", async () => {
    const sharePayload =
      "[分享] 爱回收 https://activity.aihuishou.com/n/minions-download https://activity.aihuishou.com/n/minions-download url: https://activity.aihuishou.com/n/minions-download";
    const [fromHistory] = parseMessages(
      { messages: [makeMessageRow("m-live-1", sharePayload)] },
      null,
    );
    assert.ok(fromHistory);

    let emitEvent: ((event: DwsEventRecord) => void) | null = null;
    const mockClient = {
      authStatus: async () => ({
        installed: true,
        authenticated: true,
        userId: "u-self",
        userName: "测试用户",
        corpName: "测试企业",
        errorCode: null,
      }),
      startEvents: async (onEvent: (event: DwsEventRecord) => void) => {
        emitEvent = onEvent;
        return true;
      },
      stopEvents: async () => {},
      messages: async () => ({
        messages: [],
        hasMore: false,
        nextCursor: null,
        errorCode: null,
      }),
      conversationInfo: async () => null,
      unreadConversations: async () => ({ conversations: [], errorCode: null }),
      atMeHits: async () => ({ hits: [], errorCode: null }),
    } as unknown as DingTalkDwsClient;

    const mockInstaller = {
      status: async () => ({
        installed: true,
        managed: true,
        version: "v1.0.68",
        expectedVersion: "v1.0.68",
        executable: "/tmp/dws",
        installing: false,
        installError: null,
        downloadedBytes: 0,
        totalBytes: null,
      }),
    } as unknown as DingTalkDwsInstaller;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dingtalk-cards-test-"));
    try {
      const service = new DingTalkService({
        logger: new Logger(tmpDir),
        client: mockClient,
        installer: mockInstaller,
        now: () => 1760000010000,
      });

      await service.startEvents();
      assert.ok(emitEvent);

      // Seed message page cache first so #onEvent appends into live messages
      const store = new DingTalkLiveStore();
      store.applyMessages({
        conversationId: "cid-1",
        messages: [fromHistory],
        hasMore: false,
        nextCursor: null,
        preview: previewOfMessage(fromHistory),
        now: 1760000001000,
      });
      const storedMsg = store.message("cid-1", "m-live-1");
      assert.deepEqual(storedMsg?.card, fromHistory.card);

      // Emit the live SSE event into DingTalkService
      (emitEvent as (event: DwsEventRecord) => void)({
        messageId: "m-live-1",
        conversationId: "cid-1",
        senderName: "张三",
        senderId: "dt-1",
        text: sharePayload,
        createdAt: 1760000000000,
        kind: "group",
        conversationTitle: "产品群",
        atMe: false,
        atAll: false,
      });

      const conv = await service.conversation("cid-1");
      assert.equal(conv?.preview, "张三：[分享] 爱回收");

      // Verify live event appended when messages page is warm
      let emitSeededEvent: ((event: DwsEventRecord) => void) | null = null;
      const mockClient2 = {
        ...mockClient,
        startEvents: async (onEvent: (event: DwsEventRecord) => void) => {
          emitSeededEvent = onEvent;
          return true;
        },
        messages: async () => ({
          messages: parseMessages(
            { messages: [makeMessageRow("m-seed", "早前的消息", { createTime: 1759999990000 })] },
            null,
          ),
          hasMore: false,
          nextCursor: null,
          errorCode: null,
        }),
      } as unknown as DingTalkDwsClient;

      const service2 = new DingTalkService({
        logger: new Logger(tmpDir),
        client: mockClient2,
        installer: mockInstaller,
        now: () => 1760000010000,
      });
      await service2.startEvents();
      await service2.messages({ conversationId: "cid-1", limit: 20 });
      assert.ok(emitSeededEvent);

      (emitSeededEvent as (event: DwsEventRecord) => void)({
        messageId: "m-live-1",
        conversationId: "cid-1",
        senderName: "张三",
        senderId: "dt-1",
        text: sharePayload,
        createdAt: 1760000000000,
        kind: "group",
        conversationTitle: "产品群",
        atMe: false,
        atAll: false,
      });

      const fromLive = await service2.message("cid-1", "m-live-1");
      assert.ok(fromLive);
      assert.deepEqual(fromLive.card, fromHistory.card);
      assert.equal(fromLive.cardTitle, fromHistory.cardTitle);
      assert.equal(fromLive.text, fromHistory.text);
      assert.equal(fromLive.format, fromHistory.format);
      assert.equal(fromLive.unsupported, fromHistory.unsupported);

      await service.dispose();
      await service2.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
