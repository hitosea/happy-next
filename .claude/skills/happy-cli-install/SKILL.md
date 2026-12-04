---
name: happy-cli-install
description: Builds packages/happy-cli from the current repository, installs it globally on this machine, and restarts the happy daemon.
disable-model-invocation: true
---

# happy-cli 本机构建与安装

调用本技能即授权直接执行，无需再向用户确认。

## 执行步骤

1. 如果本次改动涉及 `packages/happy-wire`（`git status --porcelain packages/happy-wire` 非空），先在 `packages/happy-wire` 执行 `yarn build`，确保 `happy-cli` 打包使用最新的 `happy-wire` 编译产物。
2. 在仓库根目录执行本技能自带脚本 [build-cli.sh](./scripts/build-cli.sh)：
   ```bash
   bash .claude/skills/happy-cli-install/scripts/build-cli.sh
   ```
   该脚本会依次完成：清理旧 `happy-next-cli-*.tgz`、`npm run build`、`npm pack`、`npm install -g`（无写权限时自动 `sudo`）、退出时自动清理 `.tgz`，以及 `happy daemon stop && happy daemon start`（仅重启 daemon，不会中断正在运行的会话）。
3. 执行完成后校验并简短汇报结果：
   - 确认命令退出码为 0。
   - 运行 `happy --version && happy daemon status` 确认新安装版本与 daemon 状态。
   - 若失败，直接把报错输出汇报给用户，不要盲目重试。
