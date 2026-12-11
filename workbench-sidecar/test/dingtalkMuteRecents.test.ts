import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import type { DingTalkAgentCatalog, DingTalkAgentSettingsStore } from "../src/dingtalk/agents.ts";
import type { DingTalkDispatcher } from "../src/dingtalk/dispatch.ts";
import { DingTalkDwsClient } from "../src/dingtalk/dws/client.ts";
import { DingTalkDwsInstaller } from "../src/dingtalk/dws/install.ts";
import { DingTalkLiveStore } from "../src/dingtalk/liveStore.ts";
import type { DingTalkMentionService } from "../src/dingtalk/mentions.ts";
import {
  parseGroupUserSettings,
  parseRecentSentConversations,
  parseTopConversations,
} from "../src/dingtalk/parse.ts";
import { DingTalkRecentsStore } from "../src/dingtalk/recentsStore.ts";
import { DingTalkService } from "../src/dingtalk/service.ts";
import type { DingTalkSettingsView } from "../src/dingtalk/types.ts";
import { createServer } from "../src/server.ts";
import { Logger } from "../src/shared/logger.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dingtalk-mute-recents-"));
  return {
    path: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

async function listen(
  server: http.Server,
): Promise<{ origin: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

async function writeFakeDws(dir: string, logPath: string): Promise<string> {
  const scriptPath = path.join(dir, "fake-dws.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
const out = (v) => process.stdout.write(JSON.stringify(v));
if (args[0] === "--version") {
  process.stdout.write("dws version v1.0.68\\n");
} else if (args[0] === "auth" && args[1] === "status") {
  out({ authenticated: true, user_id: "u-self", user_name: "测试用户", corp_name: "测试企业" });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list-unread-conversations") {
  out({
    result: {
      conversations: [
        { openConversationId: "cid-alert", title: "报警群", singleChat: false, unreadPoint: 4, lastMsgCreateAt: 1760000010000, notificationOff: 1 },
        { openConversationId: "cid-dev", title: "研发群", singleChat: false, unreadPoint: 2, lastMsgCreateAt: 1760000020000, notificationOff: 0 },
      ],
    },
  });
} else if (args[0] === "chat" && args[1] === "+at-me") {
  out({ items: [] });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list-by-sender") {
  out({
    result: {
      conversationMessagesList: [
        {
          openConversationId: "cid-dm-1",
          title: "董铭泽",
          singleChat: true,
          messages: [
            { openConversationId: "cid-dm-1", conversationTitle: "董铭泽", createTime: "2026-12-11 12:15:26", singleChat: true, content: "发下代码" },
          ],
        },
        {
          openConversationId: "cid-ops",
          title: "运营中心-查码",
          singleChat: false,
          messages: [
            { openConversationId: "cid-ops", conversationTitle: "运营中心-查码", createTime: "2026-12-11 11:30:45", singleChat: false, content: "看下" },
          ],
        },
      ],
    },
  });
} else if (args[0] === "chat" && args[1] === "+conversation-list-top") {
  out({
    complete: true,
    conversations: [
      {
        openConversationId: "cid-pinned",
        conversationName: "【线上系统问题反馈群】",
        singleChat: false,
        lastMsgCreateAt: 1760000005000,
        notificationOff: 0,
        unreadPoint: 0,
        detail: { title: "【线上系统问题反馈群】", memberCount: 113, singleChat: false },
      },
    ],
  });
} else if (args[0] === "chat" && args[1] === "group" && args[2] === "user-settings" && args[3] === "query") {
  out({
    success: true,
    result: {
      settings: [
        { openConversationId: "cid-ops", notificationOff: 1, top: 0, success: true },
      ],
    },
  });
} else if (args[0] === "chat" && args[1] === "mute") {
  if (args.includes("cid-fail")) {
    out({ success: false, error: { code: "mute_denied", message: "permission denied" } });
  } else {
    out({ success: true });
  }
} else if (args[0] === "chat" && args[1] === "+chat-members-list") {
  out({
    users: [
      { openDingTalkId: "dt-self", memberEmpName: "测试用户" },
      { openDingTalkId: "dt-dm-1", memberEmpName: "董铭泽" },
    ],
  });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "send") {
  out({ success: true, openTaskId: "task-quick-1" });
} else if (args[0] === "chat" && args[1] === "message" && args[2] === "list") {
  out({ messages: [], hasMore: false });
} else if (args[0] === "chat" && args[1] === "+conversation-info") {
  out({
    result: {
      conversationInfo: {
        openConversationId: "cid-alert",
        title: "报警群",
        singleChat: false,
        memberCount: 12,
        groupType: "internal",
      },
    },
  });
} else if (args[0] === "event" && args[1] === "consume") {
  setInterval(() => {}, 10_000);
} else {
  out({ success: true });
}
`;
  await writeFile(scriptPath, script, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("DingTalk native mute & recent sent conversations", () => {
  it("parses list-by-sender, top conversations, and group user-settings payloads", () => {
    const recents = parseRecentSentConversations({
      result: {
        conversationMessagesList: [
          {
            openConversationId: "cid-old",
            title: "老群",
            singleChat: false,
            messages: [{ createTime: "2026-12-10 10:00:00" }],
          },
          {
            openConversationId: "cid-new",
            title: "董铭泽",
            singleChat: true,
            messages: [
              { createTime: "2026-12-11 12:10:00" },
              { createTime: "2026-12-11 12:15:26" },
            ],
          },
        ],
      },
    });
    assert.equal(recents.length, 2);
    assert.equal(recents[0]?.conversationId, "cid-new");
    assert.equal(recents[0]?.singleChat, true);
    assert.ok((recents[0]?.lastSentAt ?? 0) > (recents[1]?.lastSentAt ?? 0));

    const pinned = parseTopConversations({
      conversations: [
        {
          openConversationId: "cid-top",
          conversationName: "置顶群",
          singleChat: false,
          lastMsgCreateAt: 1760000000000,
          notificationOff: 1,
          unreadPoint: 3,
          detail: { memberCount: 42 },
        },
      ],
    });
    assert.equal(pinned.length, 1);
    assert.equal(pinned[0]?.pinned, true);
    assert.equal(pinned[0]?.muted, true);
    assert.equal(pinned[0]?.memberCount, 42);

    const settings = parseGroupUserSettings({
      result: {
        settings: [
          { openConversationId: "cid-1", notificationOff: 1, top: 0, success: true },
          { openConversationId: "cid-2", notificationOff: 0, top: 1, success: true },
          { openConversationId: "cid-bad", notificationOff: 1, top: 1, success: false },
        ],
      },
    });
    assert.deepEqual(settings.get("cid-1"), { muted: true, pinned: false });
    assert.deepEqual(settings.get("cid-2"), { muted: false, pinned: true });
    assert.equal(settings.has("cid-bad"), false);
  });

  it("preserves muted across applyDetails and protects setMuted against stale reconcile", () => {
    const store = new DingTalkLiveStore();
    store.applyConversations(
      [
        {
          conversationId: "cid-1",
          title: "报警群",
          singleChat: false,
          unreadCount: 4,
          lastMessageAt: 1000,
          muted: true,
        },
      ],
      { now: 2000 },
    );
    // conversationInfo lacks notificationOff -> muted: false must NOT clobber muted: true
    store.applyDetails([
      {
        conversationId: "cid-1",
        title: "报警群",
        singleChat: false,
        unreadCount: 0,
        lastMessageAt: null,
        muted: false,
        memberCount: 20,
      },
    ]);
    assert.equal(store.row("cid-1")?.muted, true);
    assert.equal(store.row("cid-1")?.memberCount, 20);

    // Concurrent setMuted beats an earlier reconcile snapshot
    const markBeforeMute = store.eventMark();
    assert.equal(store.setMuted("cid-1", false, 3000), true);
    assert.equal(store.row("cid-1")?.muted, false);
    store.applyConversations(
      [
        {
          conversationId: "cid-1",
          title: "报警群",
          singleChat: false,
          unreadCount: 4,
          lastMessageAt: 1000,
          muted: true,
        },
      ],
      { now: 3100, eventsAfter: markBeforeMute },
    );
    assert.equal(store.row("cid-1")?.muted, false);
  });

  it("persists recent metadata without message bodies and clears on user switch", async () => {
    const tmp = await makeTempDir();
    try {
      const storeA = new DingTalkRecentsStore(tmp.path);
      await storeA.ensureLoaded("u-1");
      storeA.recordSent({
        conversationId: "cid-dm-1",
        title: "董铭泽",
        singleChat: true,
        sentAt: 1760000100000,
        peerOpenDingTalkId: "dt-dm-1",
      });
      await storeA.flush();

      const raw = await readFile(path.join(tmp.path, "dingtalk-recents.json"), "utf8");
      assert.ok(raw.includes("cid-dm-1"));
      assert.ok(!raw.includes("preview"));

      const storeB = new DingTalkRecentsStore(tmp.path);
      await storeB.ensureLoaded("u-1");
      assert.equal(storeB.list().length, 1);
      assert.equal(storeB.peerId("cid-dm-1"), "dt-dm-1");

      // Switching user clears previous user's metadata
      await storeB.ensureLoaded("u-2");
      assert.equal(storeB.list().length, 0);
      await storeB.flush();
    } finally {
      await tmp.cleanup();
    }
  });

  it("serves GET /dingtalk/recents, POST /dingtalk/mute, and caches direct peerId on quick-send", async () => {
    const tmp = await makeTempDir();
    const logPath = path.join(tmp.path, "dws.log");
    const fakeDws = await writeFakeDws(tmp.path, logPath);
    const t3Server = await listen(
      http.createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.url === "/api/auth/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authenticated: true,
              permissions: ["orchestration:read", "orchestration:operate"],
            }),
          );
          return;
        }
        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: "env-local" }));
          return;
        }
        res.writeHead(404).end();
      }),
    );

    const logger = new Logger(path.join(tmp.path, "logs"));
    const getSettings = async (): Promise<DingTalkSettingsView> => ({
      dwsVersion: "v1.0.68",
      dwsDownloadUrl: "https://example.invalid/dws.tar.gz",
      dwsSha256: "0".repeat(64),
      dwsChecksumsUrl: "https://example.invalid/checksums.txt",
      dwsExecutable: fakeDws,
      home: tmp.path,
      codexHome: tmp.path,
    });
    const installer = new DingTalkDwsInstaller({ dataDir: tmp.path, logger, getSettings });
    const client = new DingTalkDwsClient({ dataDir: tmp.path, logger, getSettings, installer });
    let clock = 1760000100000;
    const service = new DingTalkService({
      logger,
      client,
      installer,
      dataDir: tmp.path,
      now: () => clock,
    });

    const config: SidecarConfig = {
      host: "127.0.0.1",
      port: 0,
      t3ServerOrigin: t3Server.origin,
      allowedOrigins: [],
      trustedProxyProto: false,
      t3StateDir: tmp.path,
      t3DatabasePath: path.join(tmp.path, "statev2.sqlite"),
      homeDir: tmp.path,
      magpieBaseUrl: "http://127.0.0.1:1",
      magpieWebKey: null,
      magpieConfigDir: path.join(tmp.path, "mc"),
      magpieLibraryDir: path.join(tmp.path, "ml"),
      workbenchDataDir: tmp.path,
      githubToken: null,
      geminiTestOrigin: null,
      fetchTimeoutMs: 5_000,
    };

    const sidecar = createServer({
      config,
      skills: {} as SkillsShService,
      installer: {} as Installer,
      auth: new SessionAuthenticator({ origin: t3Server.origin, timeoutMs: 5_000 }),
      localEnvironment: new LocalEnvironmentResolver({
        origin: t3Server.origin,
        timeoutMs: 5_000,
      }),
      threadLaunchRelations: {
        listForThread: async ({ threadId }) => ({ threadId, relations: [], truncated: false }),
      },
      dingtalk: {
        installer,
        client,
        service,
        agentSettings: {} as DingTalkAgentSettingsStore,
        agentCatalog: {} as DingTalkAgentCatalog,
        dispatcher: {} as DingTalkDispatcher,
        mentions: {} as DingTalkMentionService,
      },
    });
    const server = await listen(sidecar);
    try {
      // 1. Fetch recents (merges list-by-sender + topConversations + groupUserSettings)
      const recentsRes = await fetch(
        `${server.origin}/api/workbench/dingtalk/recents?environmentId=env-local`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(recentsRes.status, 200);
      const recentsJson = (await recentsRes.json()) as {
        conversations: {
          conversationId: string;
          title: string;
          singleChat: boolean;
          muted: boolean;
          pinned?: boolean;
        }[];
      };
      assert.equal(recentsJson.conversations.length, 3);
      const dm = recentsJson.conversations.find((c) => c.conversationId === "cid-dm-1");
      const ops = recentsJson.conversations.find((c) => c.conversationId === "cid-ops");
      const pinned = recentsJson.conversations.find((c) => c.conversationId === "cid-pinned");
      assert.equal(dm?.singleChat, true);
      assert.equal(ops?.muted, true);
      assert.equal(pinned?.pinned, true);
      assert.equal(pinned?.muted, false);

      // 2. Load unread list, then toggle native mute via POST /dingtalk/mute
      const convsRes = await fetch(
        `${server.origin}/api/workbench/dingtalk/conversations?environmentId=env-local`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(convsRes.status, 200);

      const muteOnRes = await fetch(`${server.origin}/api/workbench/dingtalk/mute`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=ok",
          origin: server.origin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          conversationId: "cid-dev",
          muted: true,
        }),
      });
      assert.equal(muteOnRes.status, 200);
      const muteOnJson = (await muteOnRes.json()) as { ok: boolean; muted: boolean };
      assert.equal(muteOnJson.ok, true);
      assert.equal(muteOnJson.muted, true);

      const muteOffRes = await fetch(`${server.origin}/api/workbench/dingtalk/mute`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=ok",
          origin: server.origin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          conversationId: "cid-ops",
          muted: false,
        }),
      });
      assert.equal(muteOffRes.status, 200);
      const muteOffJson = (await muteOffRes.json()) as { ok: boolean; muted: boolean };
      assert.equal(muteOffJson.muted, false);

      // Failure surfaces 502 with error code
      const muteFailRes = await fetch(`${server.origin}/api/workbench/dingtalk/mute`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=ok",
          origin: server.origin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          conversationId: "cid-fail",
          muted: true,
        }),
      });
      assert.equal(muteFailRes.status, 502);

      // 3. Send twice to cid-dm-1 -> second send reuses cached peerId without calling +chat-members-list again
      clock += 1000;
      const send1 = await fetch(`${server.origin}/api/workbench/dingtalk/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=ok",
          origin: server.origin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          conversationId: "cid-dm-1",
          text: "第一条",
        }),
      });
      assert.equal(send1.status, 200);
      clock += 1000;
      const send2 = await fetch(`${server.origin}/api/workbench/dingtalk/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3_session=ok",
          origin: server.origin,
        },
        body: JSON.stringify({
          environmentId: "env-local",
          conversationId: "cid-dm-1",
          text: "第二条",
        }),
      });
      assert.equal(send2.status, 200);

      const calls = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      assert.ok(
        calls.some(
          (args) =>
            args[0] === "chat" &&
            args[1] === "mute" &&
            args.includes("cid-dev") &&
            !args.includes("--off"),
        ),
      );
      assert.ok(
        calls.some(
          (args) =>
            args[0] === "chat" &&
            args[1] === "mute" &&
            args.includes("cid-ops") &&
            args.includes("--off"),
        ),
      );
      const memberLookups = calls.filter(
        (args) => args[0] === "chat" && args[1] === "+chat-members-list",
      );
      assert.equal(memberLookups.length, 1);
    } finally {
      await service.dispose();
      await server.close();
      await t3Server.close();
      await tmp.cleanup();
    }
  });
});
