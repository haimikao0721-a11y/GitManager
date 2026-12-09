# RPC 方法清单（自动生成）

> 由 `tools/pipeline/rpc_schema.py` 从 `core/src/rpc_engine.cpp` 生成，
> 请勿手工编辑。新增/删除 RPC 后运行 `python tools/pipeline/rpc_schema.py`。

## accounts

- `accounts.delete`
- `accounts.save`
- `accounts.setDefault`

## agent

- `agent.task.cancel`
- `agent.task.clear`
- `agent.task.followUp`
- `agent.task.get`
- `agent.task.list`
- `agent.task.permission`
- `agent.task.start`

## appearance

- `appearance.clearBackground`
- `appearance.deleteCombo`
- `appearance.resolveBackgroundUrl`
- `appearance.saveCombo`
- `appearance.setBackground`

## config

- `config.get`
- `config.save`

## credentials

- `credentials.clearGithub`
- `credentials.delete`
- `credentials.get`
- `credentials.list`
- `credentials.store`

## env

- `env.quickSetupAccount`
- `env.setupGit`
- `env.status`

## extensions

- `extensions.delete`
- `extensions.detect`
- `extensions.list`
- `extensions.models`
- `extensions.probeAcp`
- `extensions.save`

## github

- `github.createRepo`
- `github.listRepos`
- `github.test`

## mcp

- `mcp.info`

## proxy

- `proxy.git.clear`
- `proxy.git.get`
- `proxy.git.set`
- `proxy.system.clear`
- `proxy.system.get`
- `proxy.system.set`

## repo

- `repo.branch.create`
- `repo.branch.delete`
- `repo.branch.switch`
- `repo.branches`
- `repo.checkout`
- `repo.cherryPick`
- `repo.cherryPick.abort`
- `repo.cherryPick.continue`
- `repo.clearLock`
- `repo.commit`
- `repo.commitDetails`
- `repo.conflict.inspect`
- `repo.conflict.resolve`
- `repo.conflict.save`
- `repo.conflict.undo`
- `repo.diff`
- `repo.discard`
- `repo.fetch`
- `repo.file`
- `repo.history`
- `repo.info`
- `repo.init`
- `repo.lockStatus`
- `repo.merge`
- `repo.merge.abort`
- `repo.merge.continue`
- `repo.patch`
- `repo.pull`
- `repo.push`
- `repo.remotes`
- `repo.show`
- `repo.splitPatchToWorktree`
- `repo.stage`
- `repo.stash.apply`
- `repo.stash.diff`
- `repo.stash.drop`
- `repo.stash.pop`
- `repo.stash.push`
- `repo.stashes`
- `repo.status`
- `repo.switchAccount`
- `repo.tree`
- `repo.unstage`
- `repo.workspaceBundle`
- `repo.worktreeAdd`
- `repo.worktreePrune`
- `repo.worktreeRemove`
- `repo.worktrees`

## repos

- `repos.scan`

## ssh

- `ssh.config.upsert`
- `ssh.generate`
- `ssh.list`
- `ssh.test`

## system

- `system.clearBinding`
- `system.clipboard.get`
- `system.clipboard.media`
- `system.clipboard.set`
- `system.git`
- `system.info`
