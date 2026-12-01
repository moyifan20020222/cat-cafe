# 各 Registry 数据来源（Tier 1 取数参考）

> SKILL.md 正文只放通用流程；各生态的端点、字段映射、限流、provenance 说明下沉此处，按需读。
> 首版覆盖 **PyPI + npm + Maven/JDK**。cargo / go / HuggingFace 可后续扩展。

## 通用红线（跨生态）

- 任何查询得到的下载/版本数据都**不替代**五轴判定；只作相对比较与证据补充。
- 官方主域白名单：
  - PyPI：`https://pypi.org`
  - npm：`https://registry.npmjs.org`、`https://api.npmjs.org`（下载量）
  - Maven Central：`https://search.maven.org`、`https://repo1.maven.org`
  - JDK：**只认官方/授权域名**（`adoptium.net`、`openjdk.org`、各 OS 厂商官方源），必须校验 checksum / 签名
- 凡查询用到带凭证的请求 → 不写死 token，从环境读。

---

## PyPI (`pypi.org`)

**元数据源**：`GET https://pypi.org/pypi/{name}/json`（无需鉴权，限流宽松）

| 五轴 | 字段路径 | 说明 |
|---|---|---|
| 身份 | `info.name`（大小写不敏感，PyPI 归一） | 注意 PyPI 名称规范化会折叠 `_`/`-`/`.`，typosquat 常利用这点 |
| 时效 | `releases[<ver>][0].upload_time_iso_8601` | 遍历所有版本取最早=首次发布，取最晚=最近更新 |
| 时效 | `info.version` | 当前 latest |
| 创建者 | `info.maintainer` / `info.author` / `info.maintainer_email` | 仅作者/维护者名，**无账号年龄**；PyPI 无公开账号注册时间 API |
| 仓库 | `info.project_urls`（含 `Source` 键） | 需二次核对 repo 真实存在且包含该代码 |
| provenance | `info.provides_extra` 无关；签名走 Trusted Publishing | PyPI 无统一 provenance 字段；缺失记弱信号 |

**下载量**：PyPI 已于 2023 移除 `info.downloads`，需走 `pypistats.org/api/packages/{name}/recent`（按天/周/月），相对量级参考即可。

**包体检查（Tier 2）**：`https://files.pythonhosted.org/packages/source/<first-letter>/<name>/...` 取 sdist 后重点看 `setup.py` / `setup.cfg` / `pyproject.toml` 的 install-time 代码（build 阶段可执行任意 Python）。

---

## npm (`registry.npmjs.org`)

**元数据源**：`GET https://registry.npmjs.org/{name}`（无需鉴权）

| 五轴 | 字段路径 | 说明 |
|---|---|---|
| 身份 | `name` | 与热门包比对编辑距离 |
| 时效 | `time.created` / `time.modified` / `time[version]` | 创建、最近、各版本时间 |
| 创建者 | `maintainers[]`（数组，含 `name`/`email`） | 数量；单 maintainer 风险高 |
| 仓库 | `repository.url` | 可能为 git+https 形式，需解包核对 |
| integrity | `versions[latest].dist.integrity` | Subresource Integrity hash，**pin 时要用** |
| provenance | 不在此端点；走 `GET https://registry.npmjs.org/-/npm/v1/attestations/{name}@{version}` | npm provenance（Sigstore）签名存在与否 → 弱信号 |

**下载量**：`GET https://api.npmjs.org/downloads/point/last-week/{name}`（返回 `{ downloads, start, end, package }`）。

**包体检查（Tier 2）**：`versions[latest].scripts`（尤其 `postinstall` / `preinstall` / `install`）含网络请求、eval、exec、`child_process` → 恶意载荷嫌疑；`dist.fileCount` 异常少但体积大也值得查。

---

## Maven Central / JDK (`search.maven.org` + `repo1.maven.org`)

**坐标**：`groupId:artifactId:version`（GAV）。包名对应 `artifactId`，"名字拼写"需同时核对 `groupId`（typosquat 常伪造相似 groupId，如 `com.google.guava` vs `com.googel.guava`）。

**查询**：`GET https://search.maven.org/solrsearch/select?q=g:"{group}"+AND+a:"{artifact}"&core=gav&rows=5&wt=json`
- 返回 `response.docs[]`：`timestamp`（毫秒）、`latestVersion`、`g`、`a`、`v`、`ec`（打包类型）
- 首次发布 ≈ 该 `artifactId` 最早 doc 的 `timestamp`；版本号异常跳跃（如 `999.x`）→ 依赖混淆嫌疑

**下载 artifact**：`GET https://repo1.maven.org/maven2/{groupPath}/{artifact}/{version}/{artifact}-{version}.{ext}`（`.jar` / `.pom`）
- `.pom` 可读 `<developers>`、`<organization>`、`<scm>`（仓库轴）
- 必须校验 `.jar.sha1` / `.asc`（GPG 签名）

**JDK 本体**：Maven Central 不放 JDK 二进制；JDK 走官方/授权域名（Adoptium/Eclipse Temurin、OpenJDK、各厂商）。**规则**：只从官方域下载、强制校验 checksum（SHA-256）与可选 GPG 签名，拒绝 http / 短链 / 不明镜像。

**包体检查（Tier 2）**：`.jar` 解包后查 `META-INF/` 外的 `.class` 是否有 `Runtime.exec` / 反射加载远程类 / 静态初始化块里的网络外联。

---

## 取数脚本

`scripts/vet_package.mjs`（无依赖，Node 22+ 自带 `fetch`）可批量拉取上述原始信号：

```bash
node scripts/vet_package.mjs pypi <name>
node scripts/vet_package.mjs npm <name>
node scripts/vet_package.mjs maven <groupId> <artifactId>
```

输出 JSON：是否命中、首次发布、最近更新、最新版本、maintainers、repository、integrity/provenance 提示、以及 `source_official` 是否官方域。判定（红灯/Verdict）仍由 agent 基于 SKILL.md 的红灯特征组合给出，脚本只取数。
