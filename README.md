# 创业板 / 红利低波 轮动信号

基于 `创业板指 (399006)` 与 `中证红利低波动指数 (H30269)` 收盘比值历史分位的轮动信号看板（对应 ETF：`159915` vs `512890`）。

## 本地运行

```bash
# 1. 更新最新历史日线数据（可选，仓库已内置最新快照）
node scripts/update-data.mjs

# 2. 启动本地网页服务
node server.mjs
```

启动后在浏览器打开 `http://127.0.0.1:3456` 即可观看。

## 网页托管部署

本项目为纯静态前端结构（`index.html` + `styles.css` + `app.js` + `data/payload.json`），可直接部署到 GitHub Pages、Cloudflare Pages、Vercel 或任何静态文件服务器。

- 历史日线由 `scripts/update-data.mjs` 从中证指数官网与东方财富拉取生成 `data/payload.json`。
- 盘中实时比值与分位由浏览器直连腾讯行情接口推算，支持手动刷新与每 20 秒盘中轮询。
- 每日首次打开自动记录当日分位至浏览器 `localStorage`。
