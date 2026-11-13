# 换电脑 / 迁移到另一台机器

这个仓库本身是自包含的（零运行时依赖、无构建步骤），换机器主要注意三件事：
**装 Node、拷本地数据、重装插件**。下面逐条说。

## 1. 代码：git clone 即可

```powershell
git clone <repo> D:\project\qtaskdo
cd D:\project\qtaskdo
```

零构建、零运行时依赖，只要有 Node 24+ 就能直接跑：

```powershell
node --env-file-if-exists=.env src/main.ts
```

**不需要 `npm install`**（`node:sqlite` / `node:http` / `node:test` 都是内置的）。
`npx tsc --noEmit` 只用于类型检查，会临时拉 TypeScript。

## 2. 本地数据：`.env` 和 `data/` 不进 git，要手动带

这些文件在 `.gitignore` 里，`git clone` 拿不到：

| 文件 | 内容 | 丢了会怎样 |
| --- | --- | --- |
| `.env` | 学习通账号密码、端口、时区 | 得重新配 |
| `data/settings.json` | 面板里填的账号（如果用的是面板而不是 `.env`） | 得重新填 |
| `data/qtaskdo.db` | 作业本地库 | 会重新从学习通同步，历史「完成/忽略」标记丢失 |

拷过去就行，`data/` 目录不存在时程序会自己建。

> 安全提醒：`.env` 和 `data/settings.json` 含明文密码。用 U 盘/网盘传的时候
> 注意别顺手传到公开位置。到新机器后可以只保留其中一种（`.env` 优先）。

## 3. 插件：路径会自动推导，但要重新 `plugin add`

插件**不需要改任何配置**。`qtaskdoDir` 和 `homeworkDir` 都从插件自身位置推导：

- 插件装在 `<qtaskdo>/dsh-plugin`
- `dsh plugin add` 装的是符号链接，Node 把 `import.meta.url` 解析到真实路径
- 所以父目录就是 qtaskdo 源码目录，`<qtaskdo>/data/homework` 就是作业目录

换盘符（`D:` → `E:`）、换用户名、把项目挪到别的目录，都不用改 `cordis.patch.yml`。

**但插件本身要重新装一次**，因为它注册在 profile 里，是绝对路径符号链接：

```powershell
dsh plugin --profile desktop add <新路径>\dsh-plugin
```

如果新机器上旧路径的链接还在，先移除：

```powershell
dsh plugin --profile desktop remove qtaskdo-dsh-plugin
```

## 4. 会断的、和机器绑定的东西

| 项 | 换机器后 |
| --- | --- |
| 插件符号链接 | **要重装**（指向旧绝对路径） |
| `data/homework` 里的实验作业产物 | 不进 git，需要的话自己拷 |
| `data/sidecar.log` | 不用带，新机器会重新写 |
| DSH profile 的其他插件 | 与 qtaskdo 无关，但新机器要重新配 DSH |
| 学习通登录态 | 靠 `.env` 或面板里的账号密码重新登录，不需要迁 Cookie |

## 5. 新机器上的验收步骤

```powershell
cd <qtaskdo 目录>

# 1) 类型检查与测试
npx tsc --noEmit
node --test                      # 应该全绿

# 2) 单独起服务，确认能连学习通
node --env-file-if-exists=.env src/main.ts
# 另开一个窗口：
curl http://127.0.0.1:8787/api/status
# 期望 credentialSource 是 env 或 settings，login.kind 是 ok

# 3) 装插件并重启 DSH
dsh plugin --profile desktop add <qtaskdo 目录>\dsh-plugin
```

重启 DSH 后在左侧栏打开「作业」面板，能看到作业列表就算通了。
点「交给 agent 作答」时，新会话的工作目录应该是
`<qtaskdo 目录>/data/homework`——**不是**源码目录。
如果它又开始翻源码，说明 `homeworkDir` 被配到了错误的位置。
