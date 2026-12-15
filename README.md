# Family Storage (`app_family_storage`)

家庭日用品储藏与补货管理 PWA，挂载于 `/app_family_storage/`。

- **数据来源与存储**：基于共享 `/family/family-db.js`（sql.js），在浏览器本地以 SQLite 模型读写，并通过分片事件日志同步至 `jonathanzhuxh/meta_family` 仓库（`storage/`）。
- **离线与缓存**：Service Worker（`sw.js`）仅缓存应用外壳静态资源，严格绕过 `/private/`、`/family/` 及敏感接口，离线优先读取本地加密/作用域缓存。
- **手机端回写**：在家庭空间「账号与同步设置」配置 `meta_family` 专属 Fine-Grained PAT 后，增删改库存与补货会自动同步至对应成员分片。
