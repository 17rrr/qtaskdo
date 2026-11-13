# qtaskdo DSH 插件

在 DSH 内使用 qtaskdo 的学习通作业能力：作业列表、详情、取题、保存草稿和人工确认提交。

- Host 插件注册 4 个 agent 工具：`qtaskdo_status`、`qtaskdo_list_assignments`、`qtaskdo_get_questions`、`qtaskdo_save_draft`。
- Client 插件在左侧栏增加「作业」面板：左侧待处理作业，右侧作业详情。
- 详情页可手工作答或生成 AI 草稿；保存草稿不会正式提交。
- 正式提交只存在于右侧详情页的两次确认流程，且需要点击「确认提交」；agent 没有提交工具。
- qtaskdo 作为独立 sidecar，通过 `baseUrl`（默认 `http://127.0.0.1:8787`）访问。

## 安装

```powershell
dsh plugin --profile desktop add D:\project\qtaskdo\dsh-plugin
```

安装后 DSH profile 的 `dsh.profile.bundles` 会自动加入 `qtaskdo-dsh-plugin`；Client 改动支持 HMR，Host `index.js` 改动需要重启 DSH 后生效。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8787` | qtaskdo HTTP 地址 |
| `qtaskdoDir` | `D:/project/qtaskdo` | `autoStart=true` 时启动 qtaskdo 的目录 |
| `autoStart` | `true` | 8787 不在跑时由插件启动 qtaskdo（首次打开作业面板或调用工具时） |
| `requestTimeoutMs` | `120000` | HTTP 请求超时 |
| `httpPassword` | 空 | 可改用环境变量 `QTASKDO_HTTP_PASSWORD` |

## 边界

- 代理放行：status、assignments 列表/详情、questions、POST answers、POST draft。
- `POST /qtaskdo-plugin/api/assignments/:id/submit` 只接受 DSH 界面请求：必须带 `x-qtaskdo-ui: 1`，且 qtaskdo 服务端仍要求 `confirm=true`。
- 没有 agent 提交工具；正式提交必须由用户在右侧详情页点击「正式提交」后再点击「确认提交」。

## 测试

```powershell
node --test dsh-plugin/test/proxy.test.mjs
```
