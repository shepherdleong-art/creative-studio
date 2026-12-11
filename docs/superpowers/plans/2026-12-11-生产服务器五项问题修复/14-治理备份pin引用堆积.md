# 14 治理备份 pin 引用堆积

**状态：** `ready-for-agent`  
**批次：** 批次 C（P2 深度性能治理）  
**Blocked by：** 无  
**阻塞：** 11 第二阶段（存量删除条件以本票结论为准）

## 背景（2026-12-11 代码与生产核对）

- 生产 `team_file_references` 中 `resourceType = 'backup_pin'` 约 44.6 万行（约 140 MB）。
- `lib/team-service/lifecycle/index.ts`：`createBackupPin` 每次备份为全部就绪文件各写一行 pin 引用，并登记一个根作用域；`releaseBackupPin` 只写 `releasedAt`，从不删行。
- 代码里可见的释放路径：备份失败（`lib/team-service/maintenance/backup.ts`）与每日备份退役（`lib/team-service/maintenance/daily-retirement.ts`）。升级前备份、手动备份在退役或被删除时是否释放 pin，需要核实。
- 文件回收（`lib/team-service/maintenance/cleanup.ts`）只看 `releasedAt IS NULL` 的引用：未释放的 pin 在保护备份仍在用的文件。删掉它们，文件回收就可能清掉备份还要用的文件。

## 涉及文件

- `lib/team-service/lifecycle/index.ts`（pin 的创建与释放）
- `lib/team-service/maintenance/backup.ts`、`daily-retirement.ts`，以及升级备份保留任务（`CreativeStudioUpgradeBackupRetention`）背后的保留逻辑
- 维护任务中新增的定期清理
- 测试：`scripts/team-maintenance-backup.test.ts`、`scripts/team-maintenance-cleanup.test.ts`、`scripts/team-maintenance-rotation.test.ts`

## 改造内容

1. **生产只读统计**：按 `releasedAt` 是否为空、按 pin（关联 `team_backup_pins`）与备份类型统计行数；核对未释放 pin 对应的备份目录是否还存在。结果写进 Comments。
2. **补齐释放**：所有备份退役路径（每日、升级备份保留、手动删除）在删除备份时释放它的 pin。对备份目录已经不存在、pin 却仍未释放的历史记录，提供逐个核对后再释放的运维命令（确认备份确实不存在才释放）。
3. **定期删除已释放的引用**：维护任务分批删除 `releasedAt` 早于 N 天（如 7 天）的 `backup_pin` 引用行；同时处理已释放的 `team_backup_pins` 行与对应作用域行（先核对没有其他依赖）。未释放的一行都不删。
4. **存量清理**：写出给 11 第二阶段使用的分批删除 SQL 与核对查询。
5. （记录，不在本票做）每次备份为全部文件各写一行引用，是堆积的根本来源；是否改成按备份清单引用，另行评估。

## 验收标准

- 每种退役路径都会释放对应的 pin。
- 删除已释放引用前后，文件回收对同一批文件的判定一致。
- 未释放的引用在任何清理路径下都不会被删除。
- 作用域行与 `team_backup_pins` 行的处理有测试覆盖。
- 生产统计结果与存量清理 SQL 写进 Comments。
- 相关维护测试套件通过。

## Comments

- 2026-12-11 审阅修订：由原 09 拆出；明确只删除已释放的引用（未释放的引用在保护备份仍在用的文件）；增加先统计、补齐退役释放路径的步骤。
