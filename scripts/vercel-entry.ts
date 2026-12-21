import { Hono } from "hono"
import backendApp from "../src/backend/index"

const app = new Hono()

// 挂载整个后端 API 应用
app.route("/", backendApp)

// 导出符合 EdgeOne Makers / Edge Functions / Pages 规范的 onRequest 句柄
export async function onRequest(context: any) {
  return app.fetch(context.request, context.env, context)
}

// 导出符合 Vercel 规范的 Serverless 句柄
const handler = (req) => app.fetch(req, process.env)

export const GET = handler
export const POST = handler
export const PUT = handler
export const DELETE = handler
export const PATCH = handler
export const OPTIONS = handler
export const PROPFIND = handler
export const MKCOL = handler
export const MOVE = handler
export const COPY = handler
export const HEAD = handler

export const maxDuration = 300

// 导出 Cloudflare Workers 原生 Fetch 句柄
export default {
  fetch: app.fetch,
}
