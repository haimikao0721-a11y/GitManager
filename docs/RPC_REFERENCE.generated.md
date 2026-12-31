# RPC 方法清单（自动生成）

> 由 `tools/pipeline/rpc_schema.py` 从 `core/src/rpc_engine.cpp` 生成，
> 请勿手工编辑。新增/删除 RPC 后运行 `python tools/pipeline/rpc_schema.py`。
> 参数类型是从 `S/B/I/SA` 与 `params.value` 调用推断的，未标注 required。

## accounts

### `accounts.delete`

- `id`: `string`

### `accounts.save`

- `account`: `unknown`
- `makeDefault`: `boolean`

### `accounts.setDefault`

- `id`: `string`

## agent

### `agent.artifact.archive`

- `id`: `string`

### `agent.artifact.delete`

- `force`: `boolean`
- `id`: `string`

### `agent.artifact.list`

- 无显式参数

### `agent.artifact.sync`

- 无显式参数

### `agent.artifact.unarchive`

- `id`: `string`

### `agent.asset.index`

- `authorAlias`: `string`
- `authorModel`: `string`
- `kind`: `string`
- `ownerId`: `string`
- `ownerType`: `string`
- `path`: `string`

### `agent.asset.list`

- 无显式参数

### `agent.checkpoint.capture`

- `phase`: `string`
- `repoPath`: `string`

### `agent.checkpoint.compare`

- `fromCheckpointId`: `string`
- `fromNodeId`: `string`
- `mode`: `string`
- `toCheckpointId`: `string`
- `toNodeId`: `string`

### `agent.checkpoint.restore`

- `checkpointId`: `string`

### `agent.checkpoint.rollback`

- `checkpointId`: `string`
- `nodeId`: `string`

### `agent.checkpoint.sync`

- 无显式参数

### `agent.checkpoint.validate`

- `checkpointId`: `string`

### `agent.compaction.record`

- 无显式参数

### `agent.context.get`

- `threadId`: `string`

### `agent.context.sync`

- 无显式参数

### `agent.events.poll`

- `includeSelf`: `boolean`

### `agent.globalState.get`

- 无显式参数

### `agent.grep.index`

- `mime`: `string`
- `sourceId`: `string`
- `sourceType`: `string`
- `text`: `string`
- `title`: `string`

### `agent.grep.search`

- `mode`: `string`
- `query`: `string`
- `sourceType`: `string`

### `agent.grep.stats`

- 无显式参数

### `agent.host.status`

- 无显式参数

### `agent.hosts.list`

- 无显式参数

### `agent.index.backup`

- `path`: `string`

### `agent.index.backups`

- 无显式参数

### `agent.index.diagnostics`

- `deep`: `boolean`

### `agent.index.orphans`

- `apply`: `boolean`

### `agent.index.restore`

- `confirm`: `boolean`
- `name`: `string`
- `path`: `string`

### `agent.index.status`

- 无显式参数

### `agent.index.sweep`

- `includeGrep`: `boolean`

### `agent.node.list`

- 无显式参数

### `agent.node.restore`

- `id`: `string`
- `nodeId`: `string`

### `agent.record.archive`

- `archived`: `boolean`
- `entityType`: `string`
- `id`: `string`

### `agent.record.delete`

- `entityType`: `string`
- `force`: `boolean`
- `id`: `string`

### `agent.retention.get`

- 无显式参数

### `agent.retention.set`

- `patch`: `unknown`

### `agent.task.archive`

- `id`: `string`

### `agent.task.cancel`

- `id`: `string`

### `agent.task.clear`

- `repoPath`: `string`

### `agent.task.delete`

- `force`: `boolean`
- `id`: `string`

### `agent.task.get`

- `id`: `string`

### `agent.task.history`

- 无显式参数

### `agent.task.list`

- `_ownerOnly`: `boolean`

### `agent.task.pause`

- `id`: `string`

### `agent.task.permission`

- `optionId`: `string`
- `outcome`: `string`
- `taskId`: `string`

### `agent.task.records`

- 无显式参数

### `agent.task.rollback`

- `id`: `string`
- `steps`: `unknown`

### `agent.task.start`

- `alias`: `string`
- `attachments`: `unknown`
- `autoApprove`: `boolean`
- `autonomy`: `string`
- `configValues`: `unknown`
- `contextLimitTokens`: `integer`
- `displayPrompt`: `string`
- `extensionId`: `string`
- `filePath`: `string`
- `mcpServers`: `unknown`
- `parentId`: `string`
- `prompt`: `string`
- `repoPath`: `string`
- `resumePrompt`: `string`
- `selectedText`: `string`
- `taskRole`: `string`
- `threadId`: `string`

### `agent.task.transcript`

- `kind`: `string`
- `taskId`: `string`

### `agent.task.unarchive`

- `id`: `string`

### `agent.thread.archive`

- `id`: `string`

### `agent.thread.delete`

- `force`: `boolean`
- `id`: `string`

### `agent.thread.get`

- `id`: `string`

### `agent.thread.list`

- 无显式参数

### `agent.thread.timeline`

- `id`: `string`

### `agent.thread.unarchive`

- `id`: `string`

### `agent.usage.export`

- 无显式参数

### `agent.usage.report`

- 无显式参数

## app

### `app.state.get`

- 无显式参数

### `app.state.set`

- `patch`: `unknown`

## appearance

### `appearance.clearBackground`

- 无显式参数

### `appearance.deleteCombo`

- `id`: `string`

### `appearance.resolveBackgroundUrl`

- `url`: `string`

### `appearance.saveCombo`

- `appearance`: `unknown`
- `combo`: `unknown`
- `id`: `string`
- `name`: `string`
- `theme`: `string`

### `appearance.setBackground`

- `path`: `string`
- `sourcePath`: `string`

## config

### `config.get`

- 无显式参数

### `config.save`

- `config`: `unknown`

## credentials

### `credentials.clearGithub`

- 无显式参数

### `credentials.delete`

- `target`: `string`

### `credentials.get`

- 无显式参数

### `credentials.list`

- 无显式参数

### `credentials.store`

- `localMachine`: `boolean`
- `secret`: `string`
- `target`: `string`
- `userName`: `string`

## env

### `env.quickSetupAccount`

- 无显式参数

### `env.setupGit`

- 无显式参数

### `env.status`

- 无显式参数

## extensions

### `extensions.authenticate`

- `cwd`: `string`
- `id`: `string`
- `methodId`: `string`

### `extensions.autoConfigure`

- `cwd`: `string`
- `enable`: `boolean`
- `id`: `string`

### `extensions.delete`

- `id`: `string`

### `extensions.detect`

- `id`: `string`

### `extensions.list`

- 无显式参数

### `extensions.models`

- `cwd`: `string`
- `id`: `string`

### `extensions.probeAcp`

- `cwd`: `string`
- `id`: `string`

### `extensions.save`

- `extension`: `unknown`

## github

### `github.createRepo`

- `autoInit`: `boolean`
- `description`: `string`
- `name`: `string`
- `private`: `boolean`
- `token`: `string`

### `github.listRepos`

- 无显式参数

### `github.test`

- 无显式参数

## mcp

### `mcp.info`

- `autonomy`: `string`
- `coordinatorId`: `string`
- `repoPath`: `string`
- `workerAliases`: `unknown`
- `workerConfigs`: `unknown`

## proxy

### `proxy.git.clear`

- 无显式参数

### `proxy.git.get`

- 无显式参数

### `proxy.git.set`

- `url`: `string`

### `proxy.system.clear`

- `target`: `string`

### `proxy.system.get`

- 无显式参数

### `proxy.system.set`

- `server`: `string`

## repo

### `repo.branch.create`

- `base`: `string`
- `name`: `string`
- `path`: `string`
- `switch`: `boolean`

### `repo.branch.delete`

- `force`: `boolean`
- `name`: `string`
- `path`: `string`

### `repo.branch.switch`

- `name`: `string`
- `path`: `string`

### `repo.branches`

- `path`: `string`

### `repo.checkout`

- `path`: `string`
- `target`: `string`

### `repo.cherryPick`

- `hash`: `string`
- `path`: `string`
- `target`: `string`

### `repo.cherryPick.abort`

- `path`: `string`

### `repo.cherryPick.continue`

- `path`: `string`

### `repo.clearLock`

- `force`: `boolean`
- `path`: `string`

### `repo.commit`

- `amend`: `boolean`
- `message`: `string`
- `path`: `string`

### `repo.commitDetails`

- `hash`: `string`
- `path`: `string`

### `repo.conflict.inspect`

- `file`: `string`
- `path`: `string`

### `repo.conflict.resolve`

- `file`: `string`
- `path`: `string`
- `side`: `string`

### `repo.conflict.save`

- `content`: `string`
- `file`: `string`
- `path`: `string`

### `repo.conflict.undo`

- `file`: `string`
- `path`: `string`

### `repo.diff`

- `file`: `string`
- `path`: `string`
- `staged`: `boolean`

### `repo.discard`

- `files`: `unknown`
- `path`: `string`

### `repo.fetch`

- `path`: `string`

### `repo.file`

- `file`: `string`
- `path`: `string`
- `ref`: `string`

### `repo.history`

- `filter`: `string`
- `limit`: `integer`
- `path`: `string`

### `repo.info`

- `includeStatus`: `boolean`
- `path`: `string`

### `repo.init`

- `path`: `string`
- `remoteUrl`: `string`

### `repo.lockStatus`

- `path`: `string`

### `repo.merge`

- `noFf`: `boolean`
- `path`: `string`
- `target`: `string`

### `repo.merge.abort`

- `path`: `string`

### `repo.merge.continue`

- `path`: `string`

### `repo.patch`

- `cached`: `boolean`
- `patch`: `string`
- `path`: `string`
- `reverse`: `boolean`

### `repo.pull`

- `path`: `string`

### `repo.push`

- `path`: `string`

### `repo.remotes`

- `path`: `string`

### `repo.show`

- `file`: `string`
- `hash`: `string`
- `path`: `string`

### `repo.splitPatchToWorktree`

- `path`: `string`

### `repo.stage`

- `path`: `string`
- `paths`: `string[]`

### `repo.stash.apply`

- 无显式参数

### `repo.stash.diff`

- `index`: `integer`
- `path`: `string`

### `repo.stash.drop`

- 无显式参数

### `repo.stash.pop`

- 无显式参数

### `repo.stash.push`

- `includeUntracked`: `boolean`
- `index`: `integer`
- `message`: `string`
- `path`: `string`

### `repo.stashes`

- `path`: `string`

### `repo.status`

- `path`: `string`

### `repo.switchAccount`

- `accountId`: `string`
- `path`: `string`
- `protocol`: `string`

### `repo.tree`

- `path`: `string`
- `ref`: `string`

### `repo.unstage`

- `path`: `string`
- `paths`: `string[]`

### `repo.workspaceBundle`

- `path`: `string`

### `repo.worktreeAdd`

- `baseRef`: `string`
- `branch`: `string`
- `path`: `string`

### `repo.worktreePrune`

- `path`: `string`

### `repo.worktreeRemove`

- `branchName`: `string`
- `deleteBranch`: `boolean`
- `force`: `boolean`
- `path`: `string`
- `targetPath`: `string`

### `repo.worktrees`

- `path`: `string`

## repos

### `repos.scan`

- `roots`: `string[]`

## ssh

### `ssh.config.optimize`

- `enabled`: `boolean`
- `host`: `string`
- `multiplex`: `boolean`
- `token`: `string`

### `ssh.config.upsert`

- `host`: `string`
- `hostName`: `string`
- `identityFile`: `string`
- `user`: `string`

### `ssh.generate`

- `comment`: `string`
- `keyPath`: `string`
- `overwrite`: `boolean`

### `ssh.list`

- 无显式参数

### `ssh.test`

- 无显式参数

## system

### `system.clearBinding`

- 无显式参数

### `system.clipboard.get`

- 无显式参数

### `system.clipboard.media`

- `refresh`: `boolean`

### `system.clipboard.set`

- `text`: `string`

### `system.diagnostics`

- 无显式参数

### `system.git`

- 无显式参数

### `system.info`

- 无显式参数

### `system.resources`

- 无显式参数

## terminal

### `terminal.blocks.sync`

- `blocks`: `unknown`
- `repoPath`: `string`
- `tabId`: `string`

### `terminal.evidence.sync`

- `packs`: `unknown`

### `terminal.saveTextAttachment`

- `content`: `string`
- `name`: `string`
