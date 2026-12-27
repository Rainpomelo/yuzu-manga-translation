# Yuzu Manga Translation v1.3.1

面向竖屏条漫 / 切片韩漫的轻量本地 Chrome 扩展（Manifest V3），默认适配 `miwumh.com`（与图床 `*.bakamh.de`），其他漫画站可在弹窗中一键授权并持久化挂载。

A lightweight, local-first Chrome extension (MV3) for translating vertical webtoons and sliced manhwa directly in the browser. Ships with default support for `miwumh.com` and persistent one-click opt-in for any other manga site.

## v1.3.1 更新内容 / What's New

- **后台响应超时收紧 / Tighter Translation Timeouts**: 收敛 Gemini 自动候选轮询上限与单次调用耗时，为后台请求与切片拉取设置硬超时，避免单个慢请求拖垮整个批次或长时间卡在“响应超时”。

## v1.3.0 更新内容

- **全新中英双语界面与品牌重塑 / Brand & Bilingual UI**: 升级为 **Yuzu Manga Translation**，更换暖柚黄极简编辑风图标，并新增 `shared/i18n.js`（`zh` / `en` 全量同步字典，零依赖）。
- **克制原生极简风格 / Minimalist Native Aesthetic**: 重写弹窗、设置页与页面悬浮条样式，自动跟随系统亮/暗色主题，统一状态点与排版。
- **离线 OCR 术语与逻辑清晰化 / Clearer Offline OCR**: 全面移除晦涩术语，统一为“离线 OCR”；AI 失败时默认不静默误翻，可通过角标一键重试或改用离线 OCR。
- **持久化域名挂载与重连提示 / Persistent Host Scripts & Reload Detection**: 额外授权站点通过 `chrome.scripting.registerContentScripts` 持久化保存，重启浏览器或刷新后依然自动挂载；扩展重载导致页面断连时，弹窗直接提示“刷新页面”而不再误导重新授权。
- **保留全部 v1.2.x 核心能力**: Gemini 完整模型列表分页拉取（无正则截断）、免费额度自动轮询与动态 RPM 间隔、OpenAI 兼容视觉接口、原图加载超时自动补图与 IndexedDB 本地缓存。

## 安装与更新 / Load Unpacked

1. 在 Chrome 地址栏打开 `chrome://extensions/`
2. 若已加载旧版，点击 **Yuzu Manga Translation** 卡片右下角的刷新图标（确认版本号为 `1.3.1`）
3. 首次安装：开启右上角 **开发者模式** → **加载已解压的扩展程序** → 选择本仓库根目录（或从 [Releases](../../releases) 下载解压后的目录）
4. 打开扩展 **设置**，填入你的 Gemini API Key（或配置 OpenAI 兼容视觉接口），修改会自动保存并同步。
5. 打开漫画章节页即可阅读；按住 `Alt` 可临时查看原图。

## 许可协议 / License

本项目采用 [MIT + No Capture License (MITNC-1.1)](./LICENSE) 许可协议（`Source-Available`，非 OSI 开源协议）。`vendor/tesseract/` 下的离线 OCR 资源遵循其各自上游开源许可。
