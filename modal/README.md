# Modal 独立文件接收

本目录是从 `modal-comfyui-caru-ini` 的 R2 图片导入经验提取出的**通用 CPU 接收端**，不是 GPU 推理服务，也不依赖 ComfyUI 或其原有的 R2 Secret。

项目根目录的 `pyproject.toml` 使用 `modal[api-proxy-support]`，`uv.lock` 锁定实际解析版本。安装依赖并检查 Modal 登录：

```powershell
uv sync
uv run modal profile current
uv run modal run modal/receive.py --smoke
```

Windows PowerShell 如出现 `gbk codec can't encode character`，先执行 `$env:PYTHONIOENCODING="utf-8"`，再运行 Modal CLI。

正式传输时：

```powershell
uv run modal run modal/receive.py --url "<临时下载链接>" --sha256 "<64位哈希>" --name "image.png"
```

ZIP 可增加 `--name frames.zip --extract`。下载内容写入 Modal Volume `chatgpt-r2-transfer-inputs`：

- `/data/inputs/<name>`：验证 SHA-256 后的文件
- `/data/extracted/<zip名>/`：可选解压结果

资源请求：0.125 CPU / 128 MiB，2 秒缩容窗口，接收函数超时 2100 秒（源下载预算 30 分钟）；这是最低资源**预留**，不是硬性上限。无 GPU、无公网服务接口，也不需要 `cloudflare-r2` Modal Secret。支持原 Worker 签名及本账户私有 R2 S3 GET 直签 URL，单文件传输上限 5 GiB；解压上限另计。

2026-11-15 实测：Modal 1.6.4 的远程 `--smoke` 运行成功，25 MiB 测试文件写入/回读与 SHA-256 校验通过，进程峰值 RSS 约 64.4 MiB。使用伪造签名 URL 调用实际 `receive` 函数会按预期失败（拒绝下载），确认远程函数及 Volume 挂载链路可以启动；此轮为负向验证，真实签名下载随后另行验证。

2026-11-15 后续端到端验证已通过：通过独立 R2 Bucket `chatgpt-transfer` 上传 1 MiB 测试文件，经 MCP `get_download_url` 获取真实 10 分钟签名链接，使用上述最低资源配置在 Modal `receive` 中下载并校验 SHA-256。随后通过 `modal volume get` 从持久化 Volume 重新下载，检查 1,048,576 字节和 SHA-256 与源对象完全一致。测试结束后通过 MCP 删除 R2 测试对象，并删除 Volume 中的测试文件；未修改任何业务文件。运行记录：https://modal.com/apps/yuqueaaa/main/ap-Nc2vbRcioH1G14YlqE8FCm

这是一条独立存储链路；不会自动将文件注入 `modal-comfyui-caru-ini` 的 ComfyUI input，也不会共享原项目的 `modal-comfyui-models-output` Volume。如需让具体 ComfyUI 容器直接接收图片，可使用 `integrations/comfyui/` 中的适配器。

注意：命令行参数含临时签名 URL，不要把命令、终端历史或日志公开。默认链接有效期 1 小时，可按需配置；过期后重新通过 `get_download_url` 获取。
