// EdgeOne Makers 边缘中间件：SPA 路由回退
//
// cloud-functions/[[default]].js（构建产物，见 scripts/build-edge.mjs）是根级
// catch-all，会接管所有未命中静态文件的
// 请求（包括 /add、/@manage/* 等前端路由），而 Node 函数内没有 ASSETS 绑定，
// Hono 兜底只能返回 404 —— 这就是「访问 /add 404 后整站打不开」的原因。
// 此中间件在边缘层先行拦截：浏览器导航请求（Accept: text/html）且不属于
// 后端路径时，透明改写为 /index.html，由静态 CDN 直接返回页面壳；
// /api、/d、/p、/sd、/health 等后端路径照常放行到云函数。
//
// 注意：EdgeOne 的 middleware 属于轻量中间件，context 仅提供
// request / next / redirect / rewrite / geo / clientIp，**没有 env**，
// 因此无法访问 KV 或环境变量。KV 代理请使用 functions/ 目录下的
// Edge Functions（见 functions/kv-get 等），那里才具备 KV 能力。
// EdgeOne 约定 middleware.js 需显式导出 config 声明匹配范围；缺失时 CLI
// 报「Could not find config in middleware file, using defaults」并回退
// 默认 matcher。这里显式声明与默认值一致的 /:path*，消除警告并锁定行为。
//
// Vercel 兼容（2026-12-21）：Vercel 也会拾取根目录 middleware.js，但它的
// config.matcher 只接受字串/字串陣列（[{source}] 物件陣列會 BUILD_FAILED），
// 且呼叫簽名是 middleware(request: Request) + default export，
// rewrite/next 靠 x-middleware-rewrite / x-middleware-next 回應標頭。
// EdgeOne 官方 matcher 同樣是字串陣列 ['/:path*']，故兩邊共用此寫法；
// 函數依參數形狀分流：有 context.request 走 EdgeOne，否則走 Vercel。
// Vercel 的 SPA 回退另有 vercel.json rewrites 兜底，此處行為與其一致。
export const config = {
  matcher: ["/:path*"],
}

function isSpaNavigation(request) {
  const { pathname } = new URL(request.url)
  const accept = request.headers.get("accept") || ""
  const isBackend =
    pathname === "/health" ||
    /^\/(api|dav|d|p|sd|kv-get|kv-put|kv-delete|kv-list)(\/|$)/.test(pathname)
  return (
    !isBackend &&
    (request.method === "GET" || request.method === "HEAD") &&
    accept.includes("text/html")
  )
}

export function middleware(contextOrRequest) {
  // EdgeOne：context 物件 { request, next, rewrite, ... }
  if (contextOrRequest && contextOrRequest.request) {
    const { request, next, rewrite } = contextOrRequest
    return isSpaNavigation(request) ? rewrite("/index.html") : next()
  }
  // Vercel Routing Middleware：參數即 Request
  const request = contextOrRequest
  if (isSpaNavigation(request)) {
    const url = new URL(request.url)
    url.pathname = "/index.html"
    return new Response(null, {
      headers: { "x-middleware-rewrite": url.toString() },
    })
  }
  return new Response(null, { headers: { "x-middleware-next": "1" } })
}

export default middleware
