# 可选 ComfyUI 适配器

源自原项目的 `vendor_nodes/r2_input`，只迁移独立的文件导入能力，不包含 GPU 推理、工作流和 ComfyUI 镜像。

将 `r2_input/` 复制到 ComfyUI 的 `custom_nodes/r2_input/`，并在 ComfyUI 服务端环境变量配置专用的 `R2_IMPORT_TOKEN`（至少 24 字符）。不能使用原项目公开的固定标记。

```http
POST /inputs/from_url
X-Import-Key: <R2_IMPORT_TOKEN>
Content-Type: application/json

{"url":"<get_download_url 返回的完整 HTTPS URL>","sha256":"<返回的 SHA-256>"}
```

成功响应为 ComfyUI 的 `{"name":"r2_<sha256>.png","subfolder":"","type":"input"}`，可交给 `LoadImage` 使用。支持 PNG、JPEG、WebP，图片下载上限 512 MiB，最多 3600 万像素。支持同一私有 R2 Bucket 的 S3 直签链接（必须传入 SHA-256）；旧 Worker URL 可以从响应的 SHA-256 头获取校验值。

此适配器不会自动改变原仓库的 `vendor_nodes/r2_input`。如果要在原 ComfyUI 部署中启用新鉴权逻辑，必须主动替换该节点、通过 Modal Secret 注入 Token，并重新部署 ComfyUI。
