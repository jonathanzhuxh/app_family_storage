# Family Storage (`app_family_storage`)

私人端到端加密家庭日用品储藏管理 PWA，挂载于 `/app_family_storage/`。

- **数据来源**：明文 Markdown 表格存放于 `jonathanzhuxh/meta_obsidian/app/family_storage/inventory.md`（可在 Obsidian 中直接查看/编辑）。
- **加密发布**：通过 `meta_obsidian/.github/workflows/sync-family-storage.yml` 使用公钥 `storage-key.json` 加密生成 `storage-data.enc.json`。
- **手机端回写**：在私人领域 `Profile`（`/private/settings/`）配置统一的 Obsidian 回写 PAT 后，手机端每次增删改库存与补货均自动回写 `meta_obsidian` 并触发重建。
