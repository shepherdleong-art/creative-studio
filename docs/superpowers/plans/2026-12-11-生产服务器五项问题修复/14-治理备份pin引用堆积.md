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
- 2026-12-11 实施记录：
  - **生产只读统计未执行。** 本工作树没有生产机访问权限，不能读取线上 `workbench.db`，因此没有伪造 44.6 万行的分布或备份目录存在性结果。运维应在生产维护窗口前执行下列只读查询，并用 `backup-pins` 预演核对目录：

    ```sql
    SELECT
      CASE WHEN p.releasedAt IS NULL THEN 'active' ELSE 'released' END AS pinState,
      CASE WHEN r.releasedAt IS NULL THEN 'active' ELSE 'released' END AS referenceState,
      COUNT(*) AS rows
    FROM team_file_references r
    LEFT JOIN team_backup_pins p
      ON p.id = r.resourceId
    WHERE r.resourceType = 'backup_pin'
    GROUP BY pinState, referenceState
    ORDER BY pinState, referenceState;

    SELECT p.id, p.releaseId, p.configVersion, p.createdAt, p.releasedAt,
           COUNT(r.fileId) AS referenceRows,
           SUM(CASE WHEN r.releasedAt IS NULL THEN 1 ELSE 0 END) AS activeReferenceRows
    FROM team_backup_pins p
    LEFT JOIN team_file_references r
      ON r.resourceType = 'backup_pin' AND r.resourceId = p.id
    GROUP BY p.id
    ORDER BY p.createdAt
    LIMIT 100;
    ```

  - 已核对释放路径：备份失败会释放已建立的 pin；日备退役在内容删除完成后释放；升级备份保留任务在原子退役完成后释放；新增 `delete-backup` 命令也在备份目录删除完成后释放。删除中断时保留退役回执，重试成功后才释放。
  - 新增周期清理 `pruneReleasedBackupPinHistory`：默认只处理释放超过 7 天的引用，引用分批删除；`team_backup_pins` 与 `backup_pin` 作用域行仅在没有剩余引用、子作用域、根引用、任务作用域或上传目标依赖时删除。未释放引用、未释放 pin、发布中的引用与依赖未清的 pin 都不删除。
  - 维护 worker 每 6 小时执行一次清理；可用 `CREATIVE_STUDIO_BACKUP_PIN_CLEANUP_INTERVAL_HOURS` 调整间隔，`CREATIVE_STUDIO_BACKUP_PIN_RETENTION_DAYS` 调整保留天数，批大小与单轮批次数分别由 `CREATIVE_STUDIO_BACKUP_PIN_REFERENCE_BATCH`、`CREATIVE_STUDIO_BACKUP_PIN_ENTITY_BATCH`、`CREATIVE_STUDIO_BACKUP_PIN_MAX_BATCHES` 控制。
  - 运维命令（均默认只读，`--apply` 才写入）：

    ```powershell
    # 统计 pin/引用与扫描备份目录；外部升级归档和保留任务目录分别追加 --scan-root / --pending-root
    node scripts/team-server/maintenance.mjs backup-pins --config <维护配置>

    # 仅在扫描确认备份目录不存在且无待完成退役时，逐个释放指定 pin
    node scripts/team-server/maintenance.mjs backup-pins --config <维护配置> --pin <pinId> --confirm-scan-complete --apply

    # 预演/执行已释放引用与无依赖 pin、作用域行的分批清理
    node scripts/team-server/maintenance.mjs backup-pins --config <维护配置> --prune
    node scripts/team-server/maintenance.mjs backup-pins --config <维护配置> --prune --apply

    # 手动备份删除：先预演，再删除目录并在删除确认后释放 pin
    node scripts/team-server/maintenance.mjs delete-backup --config <维护配置> --type manual --backup-id <backupId>
    node scripts/team-server/maintenance.mjs delete-backup --config <维护配置> --type manual --backup-id <backupId> --apply
    ```

  - 验证：`node scripts/team-maintenance-backup-pin-lifecycle.test.ts` 覆盖备份失败、日备退役、升级备份保留、手动删除、删除中断重试、已释放引用删除前后文件回收判定、未释放保护、作用域/pin 行依赖与周期 worker；`team-maintenance-backup`、`team-maintenance-cleanup`、`team-maintenance-rotation`、`team-upgrade-backup-retention` 均通过。
  - 2026-12-12 复审修订：释放 pin/作用域行的候选读取移到 `BEGIN IMMEDIATE` 内，并在每次删除前重做文件引用、子/根作用域、任务作用域和上传目标依赖检查；候选读取后并发插入 task/upload/reference 的确定性交错测试已加入，未释放 pin 与新增依赖均不得删除。
