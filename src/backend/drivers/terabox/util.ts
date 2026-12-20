import {
  TeraboxAddition,
  TeraboxCheckLoginResp,
  TeraboxDownloadResp,
  TeraboxDownloadResp2,
  TeraboxHomeInfoResp,
} from "./types"

export function teraboxSign(s1: string, s2: string): string {
  const a = new Array(256)
  const p = new Array(256)
  const o: number[] = []
  const v = s1.length

  for (let q = 0; q < 256; q++) {
    a[q] = s1.charCodeAt(q % v)
    p[q] = q
  }

  let u = 0
  for (let q = 0; q < 256; q++) {
    u = (u + p[q] + a[q]) % 256
    const tmp = p[q]
    p[q] = p[u]
    p[u] = tmp
  }

  let i = 0
  u = 0
  for (let q = 0; q < s2.length; q++) {
    i = (i + 1) % 256
    u = (u + p[i]) % 256
    const tmp = p[i]
    p[i] = p[u]
    p[u] = tmp
    const k = p[(p[i] + p[u]) % 256]
    o.push(s2.charCodeAt(q) ^ k)
  }

  let binary = ""
  for (const b of o) {
    binary += String.fromCharCode(b)
  }
  return btoa(binary)
}

export class TeraboxApiClient {
  private addition: TeraboxAddition
  private baseUrl: string = "https://www.terabox.com"
  private urlDomainPrefix: string = "jp"
  private jsToken: string = ""
  private onCookieRefreshed?: (cookie: string) => Promise<void>

  constructor(
    addition: TeraboxAddition,
    onCookieRefreshed?: (cookie: string) => Promise<void>,
  ) {
    this.addition = addition
    this.onCookieRefreshed = onCookieRefreshed
  }

  async resetJsToken(): Promise<void> {
    const res = await fetch(this.baseUrl, {
      method: "GET",
      headers: {
        Cookie: this.addition.cookie,
        Accept: "application/json, text/plain, */*",
        Referer: this.baseUrl,
        "User-Agent":
          "terabox;1.37.0.7;PC;PC-Windows;10.0.22631;WindowsTeraBox",
        "X-Requested-With": "XMLHttpRequest",
      },
    })

    if (!res.ok) {
      throw new Error(`Failed to fetch TeraBox home page: ${res.statusText}`)
    }

    const html = await res.text()
    const match = html.match(
      /`function%20fn%28a%29%7Bwindow.jsToken%20%3D%20a%7D%3Bfn%28%22([^"]+?)%22%29`/,
    )
    if (match && match[1]) {
      this.jsToken = match[1]
      return
    }

    const simpleMatch = html.match(/jsToken\s*=\s*["']([^"']+)["']/)
    if (simpleMatch && simpleMatch[1]) {
      this.jsToken = simpleMatch[1]
      return
    }

    // Default fallback jsToken if present in cookies or empty
    this.jsToken = ""
  }

  async request<T = any>(
    pathOrUrl: string,
    options: {
      method?: string
      params?: Record<string, string>
      body?: any
      isFormData?: boolean
      retryCount?: number
    } = {},
  ): Promise<T> {
    const {
      method = "GET",
      params,
      body,
      isFormData = false,
      retryCount = 0,
    } = options

    let fullUrl = pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${this.baseUrl}${pathOrUrl}`

    const queryParams: Record<string, string> = {
      app_id: "250528",
      web: "1",
      channel: "dubox",
      clienttype: "0",
      ...(params || {}),
    }
    if (this.jsToken) {
      queryParams.jsToken = this.jsToken
    }

    const q = new URLSearchParams(queryParams).toString()
    fullUrl += (fullUrl.includes("?") ? "&" : "?") + q

    const headers: Record<string, string> = {
      Cookie: this.addition.cookie,
      Accept: "application/json, text/plain, */*",
      Referer: this.baseUrl,
      "User-Agent": "terabox;1.37.0.7;PC;PC-Windows;10.0.22631;WindowsTeraBox",
      "X-Requested-With": "XMLHttpRequest",
    }

    let requestBody: any = body
    if (isFormData && body && !(body instanceof FormData)) {
      const form = new URLSearchParams()
      for (const [k, v] of Object.entries(body)) {
        form.set(k, String(v))
      }
      headers["Content-Type"] = "application/x-www-form-urlencoded"
      requestBody = form.toString()
    } else if (
      body &&
      typeof body === "object" &&
      !(body instanceof FormData) &&
      !(body instanceof Uint8Array)
    ) {
      headers["Content-Type"] = "application/json"
      requestBody = JSON.stringify(body)
    }

    const res = await fetch(fullUrl, {
      method,
      headers,
      body: requestBody,
    })

    const text = await res.text()
    let data: any = {}
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }

    if (data && typeof data === "object" && data.errno !== undefined) {
      const errno = Number(data.errno)
      if ((errno === 4000023 || errno === 450016) && retryCount < 2) {
        await this.resetJsToken()
        return this.request<T>(pathOrUrl, {
          ...options,
          retryCount: retryCount + 1,
        })
      }
      if (errno === -6 && retryCount < 2) {
        const prefix = res.headers.get("url-domain-prefix")
        if (prefix) {
          this.urlDomainPrefix = prefix
          this.baseUrl = `https://${prefix}.terabox.com`
          return this.request<T>(pathOrUrl, {
            ...options,
            retryCount: retryCount + 1,
          })
        }
      }
    }

    return data as T
  }

  async init(): Promise<void> {
    if (!this.addition.cookie && this.addition.email && this.addition.password) {
      this.addition.cookie = await teraboxEmailLogin(
        this.addition.email,
        this.addition.password,
      )
      await this.onCookieRefreshed?.(this.addition.cookie)
    }
    if (!this.addition.cookie) {
      throw new Error(
        "TeraBox: fill email+password or cookie in storage settings",
      )
    }
    let check: TeraboxCheckLoginResp = await this.request("/api/check/login", {
      method: "GET",
    })
    if (
      check.errno !== 0 &&
      check.errno !== 9000 &&
      this.addition.email &&
      this.addition.password
    ) {
      this.addition.cookie = await teraboxEmailLogin(
        this.addition.email,
        this.addition.password,
      )
      await this.onCookieRefreshed?.(this.addition.cookie)
      check = await this.request("/api/check/login", { method: "GET" })
    }
    if (check.errno !== 0) {
      if (check.errno === 9000) {
        throw new Error(
          "TeraBox is not yet available in this area (errno 9000)",
        )
      }
      throw new Error(
        `Failed to verify TeraBox login status according to cookie (errno ${check.errno})`,
      )
    }
  }

  async genSign(): Promise<string> {
    const home: TeraboxHomeInfoResp = await this.request("/api/home/info", {
      method: "GET",
    })
    if (!home.data || !home.data.sign1 || !home.data.sign3) {
      throw new Error("Failed to get TeraBox sign keys from home/info")
    }
    return teraboxSign(home.data.sign3, home.data.sign1)
  }

  async linkOfficial(fsId: string | number): Promise<string> {
    const signString = await this.genSign()
    const params = {
      type: "dlink",
      fidlist: `[${fsId}]`,
      sign: signString,
      vip: "2",
      timestamp: String(Math.floor(Date.now() / 1000)),
    }

    const resp: TeraboxDownloadResp = await this.request("/api/download", {
      method: "GET",
      params,
    })

    if (!resp.dlink || resp.dlink.length === 0) {
      throw new Error(
        `TeraBox fid ${fsId} no dlink found (errno: ${resp.errno})`,
      )
    }

    // Follow first redirect to get direct URL without downloading content
    const dlink = resp.dlink[0].dlink
    const headRes = await fetch(dlink, {
      method: "GET",
      redirect: "manual",
      headers: {
        Cookie: this.addition.cookie,
        "User-Agent":
          "terabox;1.37.0.7;PC;PC-Windows;10.0.22631;WindowsTeraBox",
      },
    })

    const loc = headRes.headers.get("location")
    return loc || dlink
  }

  async linkCrack(path: string): Promise<string> {
    const params = {
      target: JSON.stringify([path]),
      dlink: "1",
      origin: "dlna",
    }

    const resp: TeraboxDownloadResp2 = await this.request("/api/filemetas", {
      method: "GET",
      params,
    })

    if (!resp.info || resp.info.length === 0 || !resp.info[0].dlink) {
      throw new Error(`TeraBox crack download failed for ${path}`)
    }

    return resp.info[0].dlink
  }

  async manage(opera: string, filelist: any): Promise<any> {
    const form = new URLSearchParams()
    form.set("async", "0")
    form.set("filelist", JSON.stringify(filelist))
    form.set("ondup", "newcopy")

    return this.request("/api/filemanager", {
      method: "POST",
      params: {
        onnest: "fail",
        opera,
      },
      isFormData: true,
      body: {
        async: "0",
        filelist: JSON.stringify(filelist),
        ondup: "newcopy",
      },
    })
  }
}

// ─── Email/password passport login (no manual cookie needed) ────────────────
import { md5, sha1 } from "../../pkg/crypto"

const LOGIN_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
function bytesToB64(bytes: Uint8Array): string {
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

// Minimal DER TLV walker to pull RSA modulus/exponent out of a SPKI PEM.
function readTlv(buf: Uint8Array, off: number): { tag: number; start: number; len: number; next: number } {
  const tag = buf[off]
  let len = buf[off + 1]
  let hdr = 2
  if (len & 0x80) {
    const n = len & 0x7f
    len = 0
    for (let i = 0; i < n; i++) len = (len << 8) | buf[off + 2 + i]
    hdr = 2 + n
  }
  return { tag, start: off + hdr, len, next: off + hdr + len }
}
function rsaParamsFromPem(pem: string): { n: bigint; e: bigint; k: number } {
  const der = b64ToBytes(pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""))
  const ints: Uint8Array[] = []
  const walk = (off: number, end: number) => {
    while (off < end) {
      const t = readTlv(der, off)
      if (t.tag === 0x02) ints.push(der.slice(t.start, t.start + t.len))
      else if (t.tag === 0x30 || t.tag === 0x03) {
        const inner = t.tag === 0x03 ? t.start + 1 : t.start
        walk(inner, t.start + t.len)
      }
      off = t.next
    }
  }
  walk(0, der.length)
  if (ints.length < 2) throw new Error("TeraBox pubkey parse failed")
  const toBig = (b: Uint8Array) => {
    let v = 0n
    for (const x of b) v = (v << 8n) | BigInt(x)
    return v
  }
  const nBytes = ints[0][0] === 0 ? ints[0].slice(1) : ints[0]
  return { n: toBig(ints[0]), e: toBig(ints[1]), k: nBytes.length }
}
function rsaPkcs1Encrypt(message: string, pem: string): string {
  const { n, e, k } = rsaParamsFromPem(pem)
  const msg = new TextEncoder().encode(message)
  if (msg.length > k - 11) throw new Error("RSA message too long")
  const psLen = k - msg.length - 3
  const em = new Uint8Array(k)
  em[0] = 0x00
  em[1] = 0x02
  const ps = new Uint8Array(psLen)
  crypto.getRandomValues(ps)
  for (let i = 0; i < psLen; i++) if (ps[i] === 0) ps[i] = 1
  em.set(ps, 2)
  em[2 + psLen] = 0x00
  em.set(msg, 3 + psLen)
  let m = 0n
  for (const x of em) m = (m << 8n) | BigInt(x)
  let result = 1n
  let base = m % n
  let exp = e
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % n
    base = (base * base) % n
    exp >>= 1n
  }
  const out = new Uint8Array(k)
  let v = result
  for (let i = k - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return bytesToB64(out)
}

async function decryptPubkey(pp1: string, pp2: string): Promise<string> {
  const std = pp1.replace(/-/g, "+").replace(/_/g, "/")
  const iv = new TextEncoder().encode(std.substring(0, 16))
  const keyBytes = new TextEncoder().encode(pp2.replace(/-/g, "+").replace(/_/g, "/"))
  const ct = b64ToBytes(std.substring(16))
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"])
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, ct)
  return new TextDecoder().decode(plain)
}

export async function teraboxEmailLogin(
  email: string,
  password: string,
): Promise<string> {
  const host = "https://www.terabox.com"
  const jar = new Map<string, string>()
  const collect = (res: Response) => {
    const list: string[] =
      typeof (res.headers as any).getSetCookie === "function"
        ? (res.headers as any).getSetCookie()
        : [res.headers.get("set-cookie") || ""].filter(Boolean)
    for (const c of list) {
      const pair = c.split(";")[0]
      const eq = pair.indexOf("=")
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  const cookieHeader = () =>
    [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ")

  // 1) Warm up session: get browserid etc. + pcftoken
  let url = `${host}/wap/outlogin/login`
  let pcftoken = ""
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetch(url, {
      headers: { "User-Agent": LOGIN_UA, Cookie: cookieHeader(), Referer: host },
      redirect: "manual",
    })
    collect(res)
    const loc = res.headers.get("location")
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, host).toString()
      await res.text().catch(() => "")
      continue
    }
    const html = await res.text()
    const m = html.match(/var templateData = (\{.*?\});<\/script>/s)
    if (m) {
      try {
        pcftoken = JSON.parse(m[1]).pcftoken || ""
      } catch {}
    }
    if (!pcftoken) {
      const m2 = html.match(/pcftoken["']?\s*[:=]\s*["']([^"']+)["']/)
      if (m2) pcftoken = m2[1]
    }
    break
  }

  const formPost = async (path: string, fields: Record<string, string>) => {
    const res = await fetch(`${host}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": LOGIN_UA,
        Cookie: cookieHeader(),
        Referer: host,
      },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    })
    collect(res)
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`TeraBox ${path} non-JSON response (HTTP ${res.status})`)
    }
  }
  const baseFields = {
    client: "web",
    pass_version: "2.8",
    clientfrom: "h5",
    pcftoken,
  }

  // 2) Public key
  const pkRes = await fetch(`${host}/passport/getpubkey`, {
    headers: { "User-Agent": LOGIN_UA, Cookie: cookieHeader(), Referer: host },
  })
  collect(pkRes)
  const pk = await pkRes.json()
  if (pk.code !== 0 || !pk.data?.pp1) {
    throw new Error(`TeraBox getpubkey failed (code ${pk.code})`)
  }
  const pubkeyPem = await decryptPubkey(pk.data.pp1, pk.data.pp2)

  // 3) Prelogin
  const pre = await formPost("/passport/prelogin", { ...baseFields, email })
  const preData = pre.data || pre
  if (!preData.seval || !preData.random) {
    throw new Error(
      `TeraBox prelogin failed (code ${pre.code ?? "?"} ${pre.msg || pre.message || ""})`.trim(),
    )
  }

  // 4) Login
  const md5hex = md5(password)
  const plain = md5hex + (md5hex.length < 10 ? "0" : "") + md5hex.length
  const encpwd = rsaPkcs1Encrypt(plain, pubkeyPem)
  const browserid = jar.get("browserid") || ""
  const prand = await sha1(
    `web-${preData.seval}-${encpwd}-${email}-${browserid}-${preData.random}`,
  )
  const loginFields = {
    ...baseFields,
    prand,
    email,
    pwd: encpwd,
    seval: String(preData.seval),
    random: String(preData.random),
    timestamp: String(preData.timestamp ?? ""),
    lang: "en",
    vcode: "",
    vcode_str: "",
  }
  let login = await formPost("/passport/login", loginFields)
  for (let attempt = 0; attempt < 5; attempt++) {
    const c = login.code ?? login.errno
    if (c === 0) break
    const needVerify =
      c === 424629 || c === 460030 || login.errmsg === "need verify" || login.msg === "need verify"
    if (!needVerify) break
    const sv = await fetch(`${host}/simple-verify`, {
      headers: { "User-Agent": LOGIN_UA, Cookie: cookieHeader(), Referer: `${host}/simple-verify` },
      redirect: "manual",
    })
    collect(sv)
    await sv.text().catch(() => "")
    login = await formPost("/passport/login", loginFields)
  }
  if ((login.code ?? login.errno) !== 0) {
    const code = login.code ?? login.errno
    if (code === 424629 || code === 460030) {
      throw new Error(
        `TeraBox login blocked by risk control / slider verification (code ${code}). Cloudflare IP may be flagged; try again later or fill cookie manually.`,
      )
    }
    throw new Error(
      `TeraBox email login failed (code ${code} ${login.msg || login.errmsg || login.message || ""})`.trim(),
    )
  }
  if (!jar.has("ndus")) {
    throw new Error("TeraBox login succeeded but no ndus cookie returned")
  }
  return cookieHeader()
}
