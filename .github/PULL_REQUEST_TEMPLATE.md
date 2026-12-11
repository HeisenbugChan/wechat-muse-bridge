## 变更摘要

<!-- 简述本次修改解决的问题或新增的能力 -->

## 关联路线与兼容性

- [ ] 兼容方案 A：自有机器直连版（`deployments/direct/`）
- [ ] 兼容方案 B：Muse 自带机器版（`deployments/vm-tunnel/`）
- [ ] 仅文档 / 测试 / 工程配置改动，不影响线上运行代码

## 验证情况（请如实勾选）

- [ ] 本地或 CI 已通过：`cd bridge && npm ci && npm run build && npm test`
- [ ] 已通过 Python 网关语法检查：`python3 -m py_compile muse-cli/gateway.py`
- [ ] 已通过自动化隐私守卫测试（无凭据、无个人路径/主机标识泄露）
- [ ] 已按 `docs/ACCEPTANCE.md` 完成手机端实际收发验证（若仅为代码回归，请不要勾选此项，并在下方注明“仅代码验证”）

## 备注

<!-- 如有升级/回滚注意事项或未覆盖边界，请在此说明 -->
