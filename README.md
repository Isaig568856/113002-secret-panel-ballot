# 科研委员会匿名表决的资格和重开

本地资料供登记核对使用。姓名、机构、稿件、材料与凭据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `rolls.json` 存放委员名册、账号与主体证据更正。
- `agenda.json` 存放各议题回避条件、参与门槛与轮次。
- `ballot_events.json` 存放已受理的历史票据与公开汇总引用。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 本地开票与计票

`ballot.cjs` 提供不依赖第三方的本地表决状态机，记录全部来自 `records/` 的合成资料。

```js
const { Ballot } = require('./ballot.cjs');
const ballot = Ballot.fromDirectory();

ballot.cast({ issue: 'issue-y', account: 'local-3', option: 'approve', at: 36 });
ballot.resubmit({ issue: 'issue-y', account: 'local-3', option: 'approve', at: 37 });
ballot.closeRound('issue-y', { at: 40 });
```

### 视图划分

| 视图 | 用途 | 可见内容 |
| --- | --- | --- |
| `publicView(issue, round)` | 投票进行中 | 仅 `participants` 参与人数 |
| `publicView` 封票后 | 公开结论 | 汇总结果与 `pendingReconsideration`，不含个人选择 |
| `hostView(issue, round)` | 主持人 | 席位可用数、参与人数、还缺几票、需要处理的资格问题 |
| `secretaryView()` | 研究秘书 | 由合成核验资料确认的主体与账号合并关系 |
| `memberStatus({ issue, round, account })` | 委员本人 | 本人是否已投、受理回执；重传不改变回执 |
| `audit(issue)` | 主持人回查 | 封票时的资格范围、争议票、重开原因 |
| `publicAudit(issue)` | 公开回查 | 各轮汇总结果与是否待复议 |

### 规则

- 同一议题同一轮，同一个人只能有一张计入的选票；重复提交返回 `already_voted` 和原回执，选票不必交回。
- 参与门槛取自议题的 `minimum_participation`；只有通过资格确认的选票计入，争议身份转入 `disputed`。
- 回避记录（`person` + `topic`/`issue` + 时间）生效期间该委员不能投票，也不占可用席位。
- 封票前若确认校内外两个账号属于同一委员且他已分别投票，两张都暂不计入，须由确认后的本人通过 `resubmit` 重新提交；他在其他议题上的有效票不受影响。
- 封票后出现影响结果的更正时，原公开结论保留并标记 `pending_reconsideration`；`reopenRound` 使用修正后的名册开启下一轮，旧票不自动带入。
- 更正期间不返回任何个人选项；主持人只能回查资格范围与重开原因，公开查看只见汇总结果。
- 全部姓名、账号、稿件与凭据引用均为合成的模拟数据。
