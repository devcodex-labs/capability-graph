# OpenAI 与兼容网关

适用于应用主动 match。内置适配器在所有受支持的 Node 版本上通过 Undici 发送 HTTPS Responses 请求。需要有效 API Key 与有权限且支持 strict Structured Outputs 的模型。API 凭据和 Codex CLI 登录分别配置。

| createOpenAIExecutor 字段 | 必填 / 默认 | 说明 |
| --- | --- | --- |
| apiKey | 是 | 显式非空凭据，不自动读某个固定环境变量 |
| model | 是 | 显式非空模型 ID |
| baseURL | 否 / `https://api.openai.com/v1` | 绝对 HTTPS API 根地址，不含凭据、查询参数或片段。适配器追加 `/responses`。 |
| maxOutputBytes | 否 / 65536 | 正安全整数，限制候选 UTF-8 字节 |
| fetch | 否 / 内置 Undici | 应用提供的可信传输负责建立连接、执行 TLS 校验并遵守传入的 `signal`。 |

## 安装与完整调用

在你的应用项目中先按[快速开始](/getting-started/quick-start)保存 `provider.json`，再安装 Capability Graph。

```sh
npm install @devcodex/capability-graph
```

环境变量名由下面的应用脚本读取，不是Graph约定的自动配置项。apiKey/model必填；CG_MODEL_BASE_URL可省略，填写时必须是支持Responses及strict输出的HTTPS API根地址。

Bash：

```bash
export CG_MODEL_API_KEY='你的API凭据'
export CG_MODEL_NAME='你有权限的模型ID'
# 仅自有兼容网关需要：export CG_MODEL_BASE_URL='https://gateway.example.com/v1'
node openai.mjs
```

PowerShell：

```powershell
$env:CG_MODEL_API_KEY='你的API凭据'
$env:CG_MODEL_NAME='你有权限的模型ID'
# 仅自有兼容网关需要：$env:CG_MODEL_BASE_URL='https://gateway.example.com/v1'
node openai.mjs
```

在provider.json旁保存openai.mjs。上面的运行命令会实际调用你的模型并可能产生费用；本地文档校验或受控传输不等于真实账号验证。

```js title="openai.mjs"
import { CapabilityGraph, GraphError } from '@devcodex/capability-graph';
import { createOpenAIExecutor } from '@devcodex/capability-graph/adapters/openai';
import { fileURLToPath } from 'node:url';

const apiKey = process.env.CG_MODEL_API_KEY;
const model = process.env.CG_MODEL_NAME;
const baseURL = process.env.CG_MODEL_BASE_URL;
if (!apiKey || !model) throw new Error('Configure CG_MODEL_API_KEY and CG_MODEL_NAME');
let graph;
try {
  graph = await CapabilityGraph.open({
    providers: [{ file: fileURLToPath(new URL('./provider.json', import.meta.url)) }],
    model: createOpenAIExecutor({ apiKey, model, ...(baseURL ? { baseURL } : {}) })
  });
  const result = await graph.match({
    input: '创建带请求校验的 Acme HTTP 接口',
    context: { facts: { framework: 'acme' } }
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  if (!(error instanceof GraphError)) throw error;
  console.error(JSON.stringify({ code: error.code, phase: error.phase, nextAction: error.nextAction }));
  process.exitCode = 1;
} finally {
  await graph?.close();
}
```

成功stdout为完整MatchResult，结构和四种业务状态见[结果处理](/models/match)。GraphError输出code/phase/nextAction；认证、额度、网关协议不兼容等不得当作no_match。未配置的环境变量会在创建Graph前明确报错。

适配器发送本次 input、Context、授权精简 Catalog 和 Revision。Responses 请求使用 `text.format` 的 `json_schema` 与 `strict:true`，并设置 `store:false`。内置传输只发送一次 POST，收到 421 或重定向也会结束这次请求。内置传输通过 `Accept-Encoding: identity` 请求未压缩的 JSON。等待模型响应头和响应体没有默认期限。连接建立仍受 Undici 的连接保护约束。调用者可通过 `signal`、显式 `timeoutMs` 或 `close()` 结束匹配并取消请求。

内置传输按顺序选用第一个非空的 `HTTPS_PROXY`、`https_proxy`、`HTTP_PROXY`、`http_proxy`。`NO_PROXY` 或 `no_proxy` 指定直连主机，可包括子域、端口或 `*`。传输校验 TLS，代理隧道或直连失败会返回 `CG_MODEL_UNAVAILABLE`。传入自定义 `fetch` 时由应用负责代理和连接策略。

响应体按字节设限。HTTP 失败时取消响应体。HTTP 400 会尝试读取有界错误体以识别上下文耗尽，最多等候 2 秒。错误只返回稳定错误码及恢复建议。

选择结果只接受顶层 `status:'completed'` 且 `error:null` 的最终响应；兼容网关也必须提供这两个字段。`failed` 返回 `CG_MODEL_UNAVAILABLE`，`cancelled` 返回 `CG_MODEL_CANCELLED`；排队、生成中、不完整、未知或缺失状态，以及完成响应中的异常错误字段，都返回 `CG_MODEL_OUTPUT_INVALID`。即使输出包含合法选择JSON，也不会把这些响应当作成功匹配；适配器不轮询后台任务。

输出可包含推理元数据和已完成的 assistant 消息。畸形内容或其他输出类型返回 `CG_MODEL_OUTPUT_INVALID`，合法拒绝返回 `CG_MODEL_REFUSED`。候选 ID 必须来自本次授权目录。按错误的 `nextAction` 调整输入、配置或决定重试。

CLI JSON 使用 model:{type:'openai',apiKeyEnv:'CG_MODEL_API_KEY',model:'你可用的模型'}；环境变量名称由配置决定，不把明文 Key 写入 JSON。

baseURL 不能把 Chat Completions 自动变成 Responses。内置适配器不提供 Chat Completions、xAI 预设或格式自动降级，可在[自定义执行器](/models/custom)中对接现有调用。

官方[Structured Outputs说明](https://developers.openai.com/api/docs/guides/structured-outputs#structured-outputs-vs-json-mode)区分schema约束输出与只保证JSON语法的JSON mode。你的模型和网关必须满足本适配器所需契约；不能仅凭“兼容OpenAI”判断可用。

首次接入时，使用有权限的模型运行一次 match，确认返回 status、selection 和同 Revision 的 graph。遇到认证、额度、协议或结构化输出错误时，按 [GraphError](/reference/errors) 的 code/phase/nextAction 排查；CLI 登录与 OpenAI API 账号凭据分别配置。
