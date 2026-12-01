# eval-datasets

F302 的题集。一个目录 = 一个 set，一个 YAML = 一道题。

题只有一种来源：**真实发生过的调用**。`source.ref` 指向那条 invocation，可回读 transcript。
手写的假设题没有出处，会慢慢漂移成「我以为 agent 应该这样」，而不是「它实际上会这样」。

## 怎么加一道题

```bash
cd <repo>
pnpm --filter @cat-cafe/api build

# 1. 冻结：把一次跑得不对（或跑得对、想守住）的调用搬进来
node packages/api/dist/scripts/eval-case-freeze.js inv_01J... \
  --set agent-run-core \
  --kind bad-case \
  --title "溢出之后应复用已有区间，而不是逐条捞"

# 2. 写期望：打开生成的 YAML，把 expectation.assertions 里的注释变成真断言
#    observed 是记录，不是期望；照抄它等于写一个只会通过的用例。

# 3. 判分
node packages/api/dist/scripts/eval-score.js --set agent-run-core
```

第一次先加 `--dry-run`：它把 YAML 打到终端，不写任何文件。确认 `observed` 里那轮确实是你想记的那个再落盘。

两个真机上常见、但干净 fixture 里不会出现的形状，现在都能处理：

- **会话没封存**（只有 `events.live.jsonl`，Ctrl-C / 崩溃 / 容器被杀留下的）：冻结会把它当 transcript 读。
  但这类轮次没有 `done`，`observed.status` 会是 `failed`——先看 `terminalReason`，`provider_error` 是基础设施故障，不值得当 bad case。
- **账本早于 F302**（库文件在、`eval_runs` 表不在）：只读句柄当「没有行」处理，直接走 transcript 扫描，不报错。

真正值得冻结的是**「账本说成功、但结果不对」**那一轮。账本说失败的，大多看日志就够了。

`--kind` 只有两种：

| kind | 含义 | 红了意味着 |
|---|---|---|
| `bad-case` | 曾经错过的场景 | 回归了，必须修 |
| `baseline` | 正常样本 | 行为漂移了，需要判断是否有意 |

## 断言语义

全部来自账本已有字段，不调模型：

```yaml
expectation:
  assertions:
    - { type: status, in: [succeeded] }
    - { type: tool-called, name: read_thread_context, atLeast: 1 }
    - { type: no-tool, name: get_message, reason: "已有精确区间" }
    - { type: max-tool-count, value: 12 }
    - { type: max-repeats, name: Bash, value: 3 }
    - { type: no-tool-errors }
    - { type: tool-order, before: read_thread_context, after: send_message }
    - { type: max-input-tokens, value: 60000 }
    - { type: max-cost-usd, value: 0.5 }
    - { type: max-duration-ms, value: 30000 }
```

## 三种「不是绿」的结果

| 结果 | 含义 | 处理 |
|---|---|---|
| `EMPTY` | 一条断言都没有 | 写期望；这本来就是 TODO 红 |
| `UNKN` | 账本证明不了（没扫过工具 / provider 没报数） | 补扫描或补 usage，不要当通过 |
| `MISS` | case 指向的 invocation 已不在账本 | 重新指向，或归档这道题 |

## 规矩

- **改断言必须 bump `version`**，否则 `caseSetHash` 不变，两次实验会被误认为可比。
- **不要手改 `observed`**：它是冻结时的事实记录，改了就没法审计。
- **fixture 含原始对话**。冻结前会扫密钥（`sk-`/`AKIA`/`ghp_`/`Bearer`/私钥块），命中就拒写；
  `--no-fixture` 可以只留 case 不留 transcript。
- **不能重放新代码**：判的是历史那一轮，不是今天的代码路径。要跑新行为得等 Phase D runner。

## CI 门禁

CI 里没有账本，所以门禁**不用账本**：它重放每道题归档的 `fixtures/<caseId>/transcript.jsonl`，
再用同一套 structural scorer 判分。零数据库、零网络、零模型调用。

```bash
pnpm --filter @cat-cafe/api build

# 第一次/改了题集后：写 baseline.json 并提交（配对差就是审阅内容）
pnpm --filter @cat-cafe/api eval:gate --all --update

# 本地检查（等价于 CI 跑的那条）
pnpm --filter @cat-cafe/api eval:gate --all --markdown eval-gate-report.md
```

| 结果 | 门禁 |
|---|---|
| `FAIL` / `EMPTY` / `broken`（fixture 丢失、损坏、含密钥、不属于这道题） | 红，**除非 baseline 里它已经是红的** |
| `unbacked`（冻结时 `--no-fixture`，离线判不了） | 黄：列出但不拦 |
| `VACUOUS`（整个 set 一道题都没有） | 不红，但报告明说"绿是因为什么都没检查" |
| 相对 baseline `regressed` / `unchecked`（证据被删） / `removed` | 红 |

**bad case 天生是红的。** 它冻结自一次真实翻车，对着自己的 fixture 永远不满足断言——除非哪天真修好了并重放了一轮。
所以 `--update` 会把这个红一并记进 baseline，之后它算「已知红（known red）」：每次报告都列出来，
但不改退出码。否则第一道真题落地的那一刻，门禁就永久变红，而永久红的门禁等于没有。

这条豁免不能变成删证据的捷径：已知红的题如果丢了 fixture，仍然按 `unchecked` 判红。

**门禁守的是评测面，不是被测物**：它能抓出证据损坏、断言落空、以及判分/抽取代码被改坏后历史题被改判；
它**抓不到**「新代码改变了 agent 行为」—— 那需要把 fixture 重新执行一遍（Phase D）。

`baseline.json` 与题集一起提交；`caseSetHash` 覆盖 `caseId@version`，所以删题一定改 hash，门禁先撞这条检查。
给某道题临时开口子用 `--allow-regression <caseId>`：它照样在报告里印成 `(allowed)`，只是不改退出码。

细节见 `docs/features/F302-eval-run-plane.md` §17。
