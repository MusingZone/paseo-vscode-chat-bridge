const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;

const ENGLISH_PHRASES = [
  ["claude-sonnet-4.5", "Sonnet 4.5"],
  ["gemini-2.5-pro", "Gemini 2.5 Pro"],
  ["端到端加密", "End-to-end encrypted"],
  ["VS Code 对话", "VS Code Chats"],
  ["本地电脑", "Local PC"],
  ["异常（已阅）", "Error (acknowledged)"],
  ["VS Code 星标", "Pinned in VS Code"],
  ["已星标", "Starred"],
  ["星标", "Star"],
  ["加入星标", "Star"],
  ["取消星标", "Unstar"],
  ["标为已读", "Mark read"],
  ["标为未读", "Mark unread"],
  ["未读", "Unread"],
  ["无工作区", "No workspace"],
  ["上次所选", "Last selected"],
  ["实时同步", "Live sync"],
  ["个对话", "chats"],
  ["全部", "All"],
  ["已星标", "Starred"],
  ["进行中", "Running"],
  ["搜索对话、消息、目录或模型", "Search chats, messages, folders, or models"],
  ["搜索标题、目录、模型或 ID", "Search title, folder, model, or ID"],
  ["清除搜索", "Clear search"],
  ["正在搜索消息内容", "Searching message content"],
  ["已搜索全部", "Searched all"],
  ["需要输入", "Needs input"],
  ["需输入", "Needs input"],
  ["个对话等待处理", "chat waiting"],
  ["等待处理", "waiting"],
  ["等待你的回答或确认", "Waiting for your answer or approval"],
  ["等待人工确认", "Waiting for approval"],
  ["等待输入", "Waiting for input"],
  ["委派任务运行中", "Background task running"],
  ["工具运行中", "Tool running"],
  ["服务端工具正在执行压测脚本。", "Server tool is running the load-test script."],
  ["已暂停，点刷新重连", "Paused; tap Refresh to reconnect"],
  ["立即处理", "Handle now"],
  ["最新待处理", "Latest item waiting"],
  ["仅看需输入", "Needs input only"],
  ["刷新对话列表", "Refresh conversation list"],
  ["刷新", "Refresh"],
  ["新建", "New chat"],
  ["草稿", "Draft"],
  ["实时连接已断开", "Live connection lost"],
  ["正在自动重连", "Reconnecting automatically"],
  ["重新连接", "Reconnect"],
  ["立即重连", "Reconnect now"],
  ["当前为已归档列表，点按返回全部对话", "Archived list; tap to return to all chats"],
  ["尝试换个关键词，或清空搜索和筛选条件。", "Try another query, or clear the search and filters."],
  ["正在继续搜索消息内容，已有匹配会即时显示。", "Still searching message content; current matches appear immediately."],
  ["消息内容搜索暂时不可用；仍可搜索标题、目录和模型。", "Message-content search is temporarily unavailable; title, folder, and model search still work."],
  ["API 鉴权中间件重构", "API auth refactor"],
  ["端到端回归测试分析", "Investigate end-to-end regression tests"],
  ["缓存层并发压测脚本", "Build cache concurrency load test"],
  ["导出模块架构说明文档", "Document the export module architecture"],
  ["默认对话", "Default chat"],
  ["主对话", "Primary chat"],
  ["列表", "List"],
  ["返回", "Back"],
  ["停止", "Stop"],
  ["更多", "More"],
  ["运行中", "Running"],
  ["空闲", "Idle"],
  ["工具调用", "Tool calls"],
  ["编辑 1", "Edited 1 file"],
  ["助手回复", "Assistant reply"],
  ["Markdown 预览", "Markdown Preview"],
  ["引用", "Quote"],
  ["复制", "Copy"],
  ["最终结果", "Final result"],
  ["根因与修复摘要", "Root cause & fix summary"],
  ["模块", "Module"],
  ["问题", "Issue"],
  ["状态", "Status"],
  ["本会话", "This session"],
  ["累计", "Total"],
  ["第 1 轮", "Round 1"],
  ["生成中", "Generating"],
  ["提示词", "Prompt"],
  ["退避上限超网关 10s 预算", "Backoff exceeded the gateway's 10s budget"],
  ["并发锁释放断言竞态", "Race in the concurrent lock-release assertion"],
  ["已修复", "Fixed"],
  ["验证中", "Verifying"],
  ["后台运行中", "Running in background"],
  ["后台委派任务", "Delegated task"],
  ["后台回归验证", "Background regression validation"],
  ["会话初始化中", "Initializing session"],
  ["按目录关联", "Matched by folder"],
  ["当前：", "Current: "],
  ["最后活动", "Last active"],
  ["步", "steps"],
  ["命令", "Command"],
  ["工具", "Tool"],
  ["进度", "Progress"],
  ["收起", "Collapse"],
  ["刷新中", "Refreshing"],
  ["最近进度", "Recent progress"],
  ["已运行", "Running for"],
  ["已更新 tests/e2e/cart.spec.ts (+12 -4)", "Updated tests/e2e/cart.spec.ts (+12 -4)"],
  ["执行结账与支付 E2E 用例 (14/18 通过)", "Running checkout and payment E2E cases (14/18 passed)"],
  ["执行后台回归验证", "Running background regression validation"],
  ["定位结账页偶发超时的根因，并重跑 E2E 套件验证修复。", "Find the intermittent checkout timeout and rerun the E2E suite to verify the fix."],
  ["更新 src/checkout/retry.ts 退避上限", "Update the backoff limit in src/checkout/retry.ts"],
  ["待回答：选择令牌轮换策略", "Answer needed: choose a token rotation strategy"],
  ["选择令牌轮换策略", "Choose a token rotation strategy"],
  ["重构 JWT 校验中间件时，旧签发密钥如何过渡？", "How should we transition the old signing key while refactoring JWT verification?"],
  ["密钥过渡方案", "Key transition strategy"],
  ["（推荐）双密钥平滑过渡 24h", "(Recommended) Dual-key transition for 24h"],
  ["同时校验新旧公钥，零中断完成滚动升级", "Verify both keys for a zero-downtime rolling upgrade"],
  ["立即切换并吊销旧令牌", "Switch immediately and revoke old tokens"],
  ["所有在线客户端需重新登录获取新令牌", "All connected clients must sign in again"],
  ["提交回答", "Submit answer"],
  ["取消", "Cancel"],
  ["待确认工具：运行鉴权集成测试", "Approval needed: run authentication integration tests"],
  ["待确认工具调用", "Tool approval needed"],
  ["终端命令", "Terminal command"],
  ["允许运行鉴权集成测试？", "Allow the authentication integration tests?"],
  ["将在 D:\\Projects\\acme-service 下执行本地测试套件。", "Run the local test suite in D:\\Projects\\acme-service."],
  ["允许执行", "Allow"],
  ["允许本次", "Allow once"],
  ["拒绝", "Deny"],
  ["拆分 JWT 鉴权中间件并跑集成测试。", "Split the JWT authentication middleware and run integration tests."],
  ["请先确认密钥轮换策略并授权运行测试：", "Confirm the key rotation strategy and authorize the tests:"],
  ["输入追问消息", "Enter a follow-up message"],
  ["发送", "Send"],
  ["插队", "Steer"],
  ["排队", "Queue"],
  ["新建 VS Code 对话", "New VS Code chat"],
  ["确认新建对话", "Confirm new chat"],
  ["返回对话列表", "Back to chats"],
  ["工作目录", "Working directory"],
  ["与 VS Code 一致，直接发起不绑定目录的自由对话", "Matches VS Code: start a free-form chat without a bound folder."],
  ["已选目录", "Selected folder"],
  ["筛选已知 VS Code 工作目录…", "Filter known VS Code folders…"],
  ["选择目录时要求目录已在电脑端存在（绝不自动新建目录）；也可选择“不选目录 / 无工作区”。", "A selected folder must already exist on the PC; alternatively choose “No folder / workspaceless”."],
  ["已恢复上次未发送的草稿。", "Restored your unsent draft."],
  ["目标工作目录（必须已存在，不新建）", "Target folder (must already exist)"],
  ["自动根据首条提示生成", "Generated from the first prompt"],
  ["不选目录 / 无工作区", "No folder / workspaceless"],
  ["手动输入路径", "Enter a path"],
  ["从已有目录选择", "Choose an existing folder"],
  ["对话标题", "Chat title"],
  ["（可选）", "(optional)"],
  ["简短标题，留空将自动截取首条提示", "Short title; leave blank to use the first prompt"],
  ["首条提示词", "First prompt"],
  ["添加附件", "Add attachments"],
  ["描述你希望 VS Code 对话执行的任务…", "Describe what you want VS Code to do…"],
  ["补充登录限流边界测试", "Add login rate-limit boundary tests"],
  ["请检查 src/auth/rate-limit.ts 的滑动窗口计数逻辑，补充并发边界单测并运行 npm test。", "Review the sliding-window logic in src/auth/rate-limit.ts, add concurrency boundary tests, and run npm test."],
  ["对接标题", "Title"],
  ["可选", "Optional"],
  ["模型", "Model"],
  ["本机默认", "Local default"],
  ["思考强度（Thinking Level）", "Reasoning level"],
  ["模型默认", "Model default"],
  ["下一步：查看概览", "Next: Review overview"],
  ["创建并发送", "Create and send"],
  ["查看概览", "Review overview"],
  ["预览", "Preview"],
  ["源码", "Source"],
  ["阶段", "Stages"],
  ["底部", "Bottom"],
  ["展开", "Expand"],
  ["收起", "Collapse"],
  ["已选", "Selected"],
  ["输入新消息", "Enter a new message"],
  ["输入新消息（插队 Steer / 排队 Queue）", "Enter a new message (Steer / Queue)"],
  [" 项待处理 · 点击直达底部操作", " pending items · Tap to jump to the bottom"],
  [" 项待处理 · 点击操作", " pending items · Tap to open"],
  ["有 ", ""],
  ["点击直达Bottom操作", "Tap to jump to the bottom"],
  ["（Steer Steer / Queue Queue）", "(Steer / Queue)"],
  ["消息", "Message"],
  ["正在执行后台回归验证", "Running background regression validation"],
  ["后台任务运行中", "Background task running"],
  ["正在生成回复", "Generating response"],
  ["已中断", "Interrupted"],
  ["可能卡住", "May be stalled"],
  ["credits", "credits"],
  ["· 高档", "· High"],
  ["高档", "High"],
  ["默认档", "Default tier"],
  ["刚刚", "Just now"],
];

const ENGLISH_REPLACEMENTS = [...ENGLISH_PHRASES].sort(
  ([left], [right]) => right.length - left.length,
);

export function localizeScreenshotText(value, locale = "zh-CN") {
  if (locale !== "en" && locale !== "en-US") return String(value ?? "");
  let output = String(value ?? "");
  for (const [source, target] of ENGLISH_REPLACEMENTS) {
    output = output.split(source).join(target);
  }
  output = output
    .replace(/(\d+)\s*分钟前/g, "$1 min ago")
    .replace(/(\d+)\s*秒前/g, "$1 sec ago")
    .replace(/(\d+)\s*小时前/g, "$1 hr ago")
    .replace(/(\d+)\s*天前/g, "$1 days ago")
    .replace(/有\s*(\d+)\s*项待处理/g, "$1 pending item(s)")
    .replace(/已\s*(\d+)\s*分/g, "$1 min")
    .replace(/已运行\s*(\d+)\s*秒/g, "Running for $1 sec")
    .replace(/已运行\s*(\d+)\s*分钟/g, "Running for $1 min")
    .replace(/(\d+)\s*分钟/g, "$1 min")
    .replace(/(\d+)\s*个对话/g, "$1 chats")
    .replace(/（(\d+)）/g, "($1)")
    .replace(/（可选）/g, "(optional)")
    .replace(/\bUnread \((\d+)\)/g, "Unread $1")
    .replace(/ · 已 /g, " · ")
    .replace(/·\s*进行中/g, "· Running")
    .replace(/·\s*空闲/g, "· Idle");
  return output;
}

export function findUnlocalizedScreenshotText(value) {
  const text = String(value ?? "").replace(/<[^>]+>/g, " ");
  const matches = text.match(/[^\n\r<>]*[\u3400-\u9fff\uf900-\ufaff]+[^\n\r<>]*/gu) ?? [];
  return [...new Set(matches.map((match) => match.replace(/\s+/g, " ").trim()).filter(Boolean))];
}

export function hasCjkScreenshotText(value) {
  return CJK_RE.test(String(value ?? ""));
}

export function buildScreenshotInputLayoutCss({
  multiline = false,
  fontSize = 14,
  minHeight = 0,
} = {}) {
  if (multiline) {
    const safeFontSize = Number.isFinite(fontSize) ? Math.max(12, fontSize) : 14;
    const safeMinHeight = Number.isFinite(minHeight) ? Math.max(0, minHeight) : 0;
    return [
      "display:block",
      "height:auto",
      `min-height:${Math.max(safeMinHeight, Math.ceil(safeFontSize * 1.4))}px`,
      `line-height:${Math.ceil(safeFontSize * 1.38)}px`,
      "overflow:visible",
      "white-space:pre-wrap",
      "word-break:break-word",
    ].join(";");
  }
  return [
    "display:block",
    "white-space:nowrap",
    "overflow:hidden",
    "text-overflow:ellipsis",
  ].join(";");
}
