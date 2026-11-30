# workbench-sidecar

本机专用的小型 HTTP 服务，为 Web 工作台提供 skills.sh 搜索与本机 Skill 安装能力。
它只监听回环地址，不接入 pnpm workspace，也不属于 T3 服务端。它还以严格只读方式读取
`statev2.sqlite`，为右侧线程面板提供本机 `t3_thread_launch` 父子关系。

## 运行

```bash
cd workbench-sidecar
npm install
npm run build
node dist/index.mjs
```

环境变量：

| 名称                            | 默认值                        | 说明                                                                                                     |
| ------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| `PORT` / `HOST`                 | `3880` / `127.0.0.1`          | 监听地址                                                                                                 |
| `T3_SERVER_ORIGIN`              | `http://127.0.0.1:5733`       | 本机 T3 服务，用于登录校验与环境 id                                                                      |
| `T3_STATE_DIR`                  | `~/.t3/userdata`              | 只读读取 `settings.json` 与 `statev2.sqlite`                                                             |
| `MAGPIE_URL`                    | `http://127.0.0.1:3881`       | Magpie 地址                                                                                              |
| `MAGPIE_WEB_KEY`                | 从 `magpie.service` 读取      | Magpie Web key                                                                                           |
| `MAGPIE_CONFIG_DIR`             | `~/.config/magpie`            | Magpie 配置目录；`library.json` 就在这里                                                                 |
| `MAGPIE_LIBRARY_DIR`            | `<MAGPIE_CONFIG_DIR>/library` | Magpie 资源库目录（`skills/` 在其下）                                                                    |
| `WORKBENCH_ALLOWED_ORIGINS`     | 无                            | 额外信任的 Web Origin，逗号分隔（默认信任 `T3_SERVER_ORIGIN` 与请求 Host）                               |
| `WORKBENCH_TRUSTED_PROXY_PROTO` | 无                            | 设为 `1` 时才用 `X-Forwarded-Proto` 决定浏览器侧协议；默认只信任 TLS socket 或 `T3_SERVER_ORIGIN` 的协议 |
| `GITHUB_TOKEN`                  | 无                            | 可选，提高 GitHub API 配额                                                                               |

Web 开发时由 `apps/web/vite.config.ts` 把 `/api/workbench` 转发到这里；可用
`WORKBENCH_SIDECAR_URL` 覆盖目标。

线程关系接口：

```text
GET /api/workbench/thread-launches?environmentId=<本机环境>&threadId=<线程>
```

它返回当前线程通过 `t3_thread_launch` 直接启动或发起它的线程元数据，最多 100 条。
关系读取需要 Linux 的 bubblewrap（`bwrap`）及可用的挂载命名空间。只有查询进程看到只读文件系统；SQLite 即使在 WAL 切换时也不能创建文件。无法建立隔离时关系接口返回 503，不回退到非隔离读取，也不影响 skills 接口。

Magpie 的标准布局把 `library.json` 放在 `library/` 的兄弟位置；旧的嵌套
`library/library.json` 仍可读取。登录沿用 Magpie 的 `GET /?k=<key>` 握手：
侧车不跟随 `303 See Other`，直接从首个响应取 `Set-Cookie`。

## 安全边界

- 只有 `environmentId === localEnvironmentId` 的操作才会执行。
- 线程关系接口要求登录会话持有 `orchestration:read`；旧服务没有权限字段时才按已登录放行。
- `statev2.sqlite` 只以 `readOnly` + `query_only` 打开；不写入、不建表/索引、不 checkpoint，
  也不补建 WAL 共享内存文件。关系响应只含线程 id、方向、时间和归档状态，不含消息或工具内容。
- Magpie 写入前必须实时读取 `GET /api/library`；读不到、被重定向或用旧磁盘副本都不能授权写入。
- 目标目录只从本机 `settings.json` 解析，绝不接受前端传入的路径。
- Skill 归档固定 40 位 commit SHA，解压前校验路径、软链、硬链与大小上限。
- 写入使用同盘暂存与可回滚替换；覆盖链接时只删除链接本身。
- Magpie 共享目录模式下拒绝按智能体安装。

测试：`npm run typecheck && npm test && npm run build`。
