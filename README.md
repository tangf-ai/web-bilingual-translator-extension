# 网页双语翻译 Chrome 扩展

这是一个独立的 Chrome Manifest V3 扩展，只做网页正文双语翻译。它通过用户自己的自定义大模型调用 OpenAI 兼容接口，把译文插入原文下方并保留原文。

## 安装

1. [下载 main 分支的 ZIP 压缩包](https://github.com/tangf-ai/web-bilingual-translator-extension/archive/refs/heads/main.zip) 并解压到长期保留的位置，或用 Git 克隆本仓库。扩展无需构建。
2. 使用 Chrome 102 或更高版本打开 `chrome://extensions/`，开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择直接包含 `manifest.json` 的目录。下载 ZIP 后通常是 `web-bilingual-translator-extension-main/`，克隆后通常是 `web-bilingual-translator-extension/`。
4. 点击工具栏中的双色书页图标，打开弹窗右上角「设置」。从分组导航进入模型连接、翻译要求、滚动翻译、网页提取或快捷键，在顶部「保存设置」。

扩展管理页和工具栏使用 `icons/reader-16.png`、`reader-32.png`、`reader-48.png`、`reader-128.png`。`icons/reader.svg` 是图标源文件。更新图标或代码后，到 `chrome://extensions/` 点击「重新加载」，再刷新已打开的网页和设置页。

## 界面预览

以下截图来自隔离的 Chrome 测试配置和本地模拟 OpenAI 兼容服务。示例只展示界面和测试译文，不包含真实账号、API Key、Token 或个人路径，也不代表任何真实模型服务。

![Popup 阅读控制台](docs/screenshots/popup-console.png)

Popup 阅读控制台提供整页、选中文字和当前段落三种入口，也可以在双语对照、仅译文和仅原文之间切换，并查看暂停、恢复和重试操作。

![Options 设置页](docs/screenshots/options-settings.png)

Options 设置页按模型连接、翻译要求、滚动翻译、网页提取和快捷键分组。截图中的 API Key 保持为空，服务地址使用文档示例地址，模型名为本地演示占位符。

![双语对照阅读层](docs/screenshots/bilingual-reading.png)

普通示例页面展示标题、正文和译文逐段排列，右上角状态条显示滚动自动翻译已开启、队列、处理中和失败数量。

## 配置自定义大模型

在设置页填写以下内容并保存。

- `自定义大模型 Base URL` 填服务根地址，例如 `https://your-model-service.example.com`。扩展默认请求 `${baseUrl}/v1/chat/completions`。
- `API Key` 填用户自己的密钥。密钥保存在 Chrome `storage.local`，不会写入源码。
- `模型名` 填 自定义大模型 可用的模型 ID。
- `源语言` 默认为 `auto`，也可以填写 `English`、`日语` 等语言名。
- `目标语言` 默认为 `中文`。
- `翻译风格` 可选「忠实」「自然」「简洁」，会写入 system message。
- 「保留段落格式」控制发送给模型的换行、段落格式和标点要求。
- 「自定义系统提示词」会替换默认系统提示词。可以使用 `{{sourceLanguage}}`、`{{targetLanguage}}`、`{{style}}`、`{{preserveFormatting}}`、`{{glossary}}` 和 `{{count}}` 变量，扩展最后始终追加仅返回 JSON 字符串数组的约束。
- 「术语表」每行使用 `源词=目标词`，有效行会加入 system message。
- 「跳过短段落字符数」会让正文提取跳过短于该值的段落。默认值为 10。
- 「排除 CSS 选择器」按逗号或换行分隔，会在基础排除项之外跳过匹配节点。

设置页的「拉取模型列表」会使用同一 Base URL 请求 `${baseUrl}/v1/models`，读取响应中的 `data[].id` 并填入可选模型。可以用「测试连接」验证 models 接口并显示模型数量，再用「测试翻译」发送一条固定短文本到 `${baseUrl}/v1/chat/completions`，检查响应是否为单项 JSON 字符串数组。按钮执行期间会显示处理中并禁止重复点击，失败时显示 HTTP 状态码或通用连接错误。API Key 只由扩展 service worker 放入请求头，页面不会展示或记录密钥。

请求使用 `Authorization: Bearer <API Key>` 和 OpenAI 兼容 JSON。翻译请求体包含 `model`、`stream` 和 `messages`。扩展要求模型仅返回与输入段落数量一致的 JSON 字符串数组，例如 `["第一段译文", "第二段译文"]`。

## 使用方式

打开普通网页后点击扩展图标，可以选择以下范围。

- 「翻译当前网页」提取可见的 `p`、列表项、引用和标题，按最多 8 段一批请求，译文插入每段原文下方。
- 「选中文字」只翻译当前选择，长译文可在浮层内滚动。
- 「当前段落」优先翻译选择锚点、当前焦点或视口中心所在的正文段落。

设置页的「滚动时自动翻译」默认关闭。明确开启并保存后，扩展使用滚动、窗口尺寸和动态 DOM 变化触发的合并扫描，优先处理当前视口内已渲染正文，并按「视口上下各预加载几屏」扩大范围。预加载范围为 0 到 3 屏，默认上下各 1 屏。网页右上角状态条会显示开启或关闭、队列、处理中和失败数量，提供暂停、恢复和重试失败操作。

自动翻译只处理已经渲染、可见且符合正文提取规则的段落。浏览器内置页面和尚未加载的内容不能翻译。每批最多 8 段、总计 6000 字符，发送到自定义模型可能产生费用。手动整页、当前段落和自动翻译共享去重和显示模式。

点击网页右上角阅读工具的状态文字，展开或收起队列、处理中和失败数量。可直接暂停、恢复或重试失败批次。译文直接跟随原文显示，不添加额外标识。

整页翻译完成后可以切换显示模式，默认是「双语对照」。

- 「双语对照」显示原文和译文。
- 「仅译文」隐藏原文文字但保留原段落的布局位置和译文位置。
- 「仅原文」隐藏译文并恢复原文。

点击阅读工具的模式按钮可循环切换，也可在扩展弹窗的「显示模式」中直接选择。键盘用户可按 Tab 移到模式组，再用方向键选择。切换模式无需再次请求模型。

### 快捷键

扩展定义了两个 Chrome Commands 命令。

- `翻译当前网页`，默认 Windows/Linux 为 `Ctrl+Shift+Y`，macOS 为 `Command+Shift+Y`。
- `切换显示模式`，默认 Windows/Linux 为 `Ctrl+Shift+K`，macOS 为 `Command+Shift+K`。

可以打开 `chrome://extensions/shortcuts` 为这两个命令设置或修改快捷键。设置会由 Chrome 立即保存，扩展通过 `chrome.commands.onCommand` 接收实际绑定的 command，再作用于当前前台的 HTTP/HTTPS 网页。扩展会在设置页显示 Chrome 当前保存的按键。首次使用时会自动注入扩展脚本。

修改 `manifest.json`、Service Worker 或内容脚本后，请在 `chrome://extensions/` 点击扩展「重新加载」，再刷新已经打开的网页。只修改 `chrome://extensions/shortcuts` 中的按键不需要重新加载扩展，但如果网页是在扩展重载前打开的，刷新网页可以清理旧的内容脚本实例。

Chrome 和 macOS 可能保留某些组合或被其他扩展占用。扩展不能强制覆盖系统级快捷键。若 `chrome://extensions/shortcuts` 显示已绑定但按键没有触发，请先换一个未占用的组合，例如 macOS 可将默认的 `⇧⌘Y` 改为 `⇧⌘U`，并在普通 HTTP/HTTPS 网页测试。

网页内快捷键默认未设置。在扩展设置页选择「点击录制」，按下组合键并保存。组合键至少包含 Ctrl/Command 或 Alt，两个功能需使用不同组合。网页内快捷键保存在 `storage.local`，由内容脚本在普通网页监听，独立于 Chrome Commands。若浏览器或操作系统截获按键，即使保存成功，网页也收不到按键，请换一个组合。

「强制拦截网页内快捷键」默认关闭。开启后，匹配的网页内快捷键即使焦点在普通输入框、可编辑区域，或网页已有键盘监听器，也会尽量调用 `preventDefault()` 和 `stopImmediatePropagation()` 后触发扩展动作。这可能阻止网页输入和原有快捷键，请只为明确需要的组合开启。该开关只作用于 content script 的网页内监听，不能覆盖 Chrome Commands、操作系统或浏览器保留快捷键，系统级命令仍需在 `chrome://extensions/shortcuts` 管理。

## 权限说明

- `storage` 保存 Base URL、模型和用户配置。API Key 也只保存于本机扩展存储，并通过 `setAccessLevel` 限制为扩展可信上下文。
- `activeTab` 和 `scripting` 用于弹窗操作或快捷键触发时补充注入正文脚本和样式。
- `host_permissions` 允许扩展访问网页和用户填写的大模型地址。内容脚本在网页加载后自动注册，滚动翻译默认关闭。
- 自定义系统提示词、术语表、翻译风格、提取规则和网页内快捷键都保存在 Chrome `storage.local`。内容脚本不会读取 API Key，API Key 只在 service worker 中用于向填写的模型地址发请求。

## 隐私说明

- API Key 保存在当前 Chrome 配置的扩展 `storage.local` 中。拉取模型列表、测试连接或翻译时，扩展会把密钥放入发往所填服务地址的请求头。请使用可信的 HTTPS 服务。
- 手动翻译时，扩展会将选中文字或提取的段落、模型名和系统提示词发送给该服务。提示词可能包含你填写的术语表。译文会插入网页，网页脚本也可能读取这些内容。
- 「滚动时自动翻译」默认关闭。开启后，普通 HTTP/HTTPS 网页加载或滚动时，扩展会自动发送视口及预加载范围内符合规则的正文。浏览敏感内容前请关闭此选项。
- 扩展没有独立的统计、广告或遥测代码。模型服务商对请求内容的处理、留存和收费方式以其服务条款为准。

## 贡献

欢迎通过 [GitHub Issues](https://github.com/tangf-ai/web-bilingual-translator-extension/issues) 报告问题或提出改进建议，也可以提交 [Pull Request](https://github.com/tangf-ai/web-bilingual-translator-extension/pulls)。提交代码前请运行下方的语法和 Manifest 检查，并避免提交 API Key、Token、个人路径、浏览器 profile、截图或测试输出。

## 开源许可

本项目采用 [MIT License](LICENSE)，版权所有者为 Tangf，版权年份为 2026。

## 已知限制

- Chrome 内置页面、扩展商店、受浏览器保护的页面可能禁止脚本注入。
- 当前只处理可见的常见正文节点。脚本、样式、输入框、按钮、`contenteditable` 和 aria-hidden 节点会跳过，复杂虚拟滚动页面可能只能提取视口中已经渲染的内容。
- 显示模式依赖原段落和译文的 DOM 关联。页面自身重绘、移除或替换这些节点后，扩展会跳过失效段落，需重新翻译。
- 模型必须遵守 JSON 数组输出格式。格式错误会把当前批次标记为失败，可通过「重试失败」再次请求。
- 自定义提示词可能覆盖模型的翻译行为，但扩展会在 system message 末尾追加 JSON 数组格式要求。复杂模板和无效 CSS 选择器会显示校验或跳过提示。
- 选中文字译文是网页右上方附近的浮层，滚动后不会跟随原选择位置。
- 扩展不处理 PDF、视频、漫画、会议、账号系统或计费。

## 手工验证步骤

1. 在扩展页加载本目录，确认没有 Manifest 错误，并在普通网页点击扩展按钮确认脚本能注入。
2. 在设置页填写可用的 自定义大模型 Base URL、API Key 和模型名，保存后重新打开页面确认字段仍在。
3. 打开含有多个段落的普通网页，点击「翻译当前网页」，检查原文仍在，译文逐段出现在原文下方。
4. 在网页选中一小段文字，点击「翻译选中文字」，检查浮层和成功状态。
5. 把 Base URL 临时改成不可用地址，验证页面出现失败状态，再点「重试失败」。翻译进行中点击「停止」，确认状态变为暂停，点「恢复」后继续。
6. 翻译完成后从弹窗依次选择「仅译文」「仅原文」「双语对照」，确认不产生新 API 请求，且原文和译文位置能够恢复。
7. 在 `chrome://extensions/shortcuts` 查看两个命令，触发翻译和模式切换，确认作用于当前网页。
8. 在设置页拉取模型列表，确认请求 `${baseUrl}/v1/models`、模型 ID 可选并能回填。依次点击「测试连接」和「测试翻译」，确认处理中、成功、失败状态以及数组格式检查。
9. 在设置页录制网页内快捷键并保存，重开设置页核对组合。确认单独字母和两个功能使用相同组合时出现提示。普通网页收到组合键后应触发翻译或显示模式切换。输入框中默认跳过，开启强制拦截后再试。若录制页能收到 `Ctrl+L`，确认可以保存。
10. 打开开发者工具的 Service Worker 控制台，检查请求目标为填写的 `${baseUrl}/v1/chat/completions`，确认自定义提示词、翻译风格和术语表进入 system message，且没有把 API Key 写入页面 DOM、扩展状态文字或错误文本。
11. 修改跳过短段落字符数和排除 CSS 选择器后重新翻译，确认短段落和匹配节点没有新的译文节点。点击「恢复默认设置」确认表单恢复默认值。

本目录没有构建步骤和第三方依赖。可用 `node --check` 检查 JavaScript，用 Python 解析 Manifest JSON。
