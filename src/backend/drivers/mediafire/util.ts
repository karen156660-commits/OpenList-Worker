// MediaFire API 客户端
// 认证：email+password（user/get_session_token，app_id 42511 公开应用，
// signature = sha1(email+password+app_id)，token_version=1）或 cookie 换 token。
// 上传：upload/check → upload/simple（multipart）→ upload/poll_upload。
import { sha1, sha256 } from "../../pkg/crypto"
import {
  DriverMediafireAddition,
  MediafireApiResp,
  MediafireContent,
  MediafireDoUpload,
  MediafireLinks,
  MediafireFolderCreate,
  MediafireSessionToken,
  MediafireUploadCheck,
} from "./types"

const API_BASE = "https://www.mediafire.com/api/1.5"
const HOST_BASE = "https://www.mediafire.com"
/** MediaFire 公开应用 app_id（无 api_key，签名不含 key） */
const APP_ID = "42511"
const POLL_INTERVAL_MS = 2000
const POLL_MAX_ATTEMPTS = 60

export interface MFEntry {
  id: string
  name: string
  size: number
  isDir: boolean
  created: string
}

/** 登录签名：sha1(email + password + app_id) */
export async function mediafireLoginSignature(
  email: string,
  password: string,
  appId: string = APP_ID,
): Promise<string> {
  return sha1(`${email}${password}${appId}`)
}

/**
 * folder_content.folders/files 在 JSON 下可能是陣列，也可能是
 * { folder: [...] } / { file: {...} }（XML 轉 JSON 的形狀），統一成陣列。
 */
function asArray<T>(value: any, singular: string): T[] {
  if (!value) return []
  if (Array.isArray(value)) return value
  const inner = value[singular]
  if (Array.isArray(inner)) return inner
  if (inner) return [inner]
  return [value]
}

function isSessionError(resp: any): boolean {
  const r = resp?.response
  if (!r || r.result !== "Error") return false
  const msg = String(r.message || "").toLowerCase()
  return (
    msg.includes("session") ||
    msg.includes("token") ||
    msg.includes("access denied") ||
    msg.includes("not logged")
  )
}

export class ClientMediafire {
  private email: string
  private password: string
  private cookie: string
  private sessionToken: string
  private chunkSize: number
  private orderBy: string
  private orderDirection: string
  private loginPromise: Promise<void> | null = null

  // 保存刷新后的 token 供上层持久化
  addition_session_token = ""

  constructor(addition: DriverMediafireAddition) {
    this.email = addition.email || ""
    this.password = addition.password || ""
    this.cookie = addition.cookie || ""
    this.sessionToken = addition.session_token || ""
    this.chunkSize = addition.chunk_size || 200
    this.orderBy = addition.order_by || "name"
    this.orderDirection = addition.order_direction || "asc"
  }

  async init(): Promise<void> {
    if (!this.email && !this.cookie && !this.sessionToken) {
      throw new Error("[MediaFire] email+password or cookie is required")
    }
    if (!this.sessionToken) {
      await this.login()
    }
  }

  /** 重新登录（email/password 优先，其次 cookie 换 token）；并发合并 */
  private async login(): Promise<void> {
    if (!this.loginPromise) {
      this.loginPromise = (async () => {
        if (this.email && this.password) {
          await this.loginWithPassword()
        } else if (this.cookie) {
          await this.getSessionTokenFromCookie()
        } else {
          throw new Error("[MediaFire] no credentials to (re)login")
        }
      })().finally(() => {
        this.loginPromise = null
      })
    }
    return this.loginPromise
  }

  private async loginWithPassword(): Promise<void> {
    const signature = await mediafireLoginSignature(this.email, this.password)
    const form = new URLSearchParams({
      email: this.email,
      password: this.password,
      application_id: APP_ID,
      signature,
      token_version: "1",
      response_format: "json",
    })
    const resp = await fetch(`${API_BASE}/user/get_session_token.php`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
      body: form.toString(),
    })
    const data = (await resp.json().catch(() => ({}))) as MediafireApiResp<MediafireSessionToken>
    const token = data?.response?.session_token
    if (!token) {
      // 不带密码/签名细节，避免进 log
      const msg = data?.response?.message || data?.response?.result || `HTTP ${resp.status}`
      throw new Error(`[MediaFire] login failed: ${msg}`)
    }
    this.sessionToken = token
    this.addition_session_token = token
  }

  private async getSessionTokenFromCookie(): Promise<void> {
    const resp = await fetch(`${HOST_BASE}/application/get_session_token.php`, {
      method: "POST",
      headers: {
        Cookie: this.cookie,
        Origin: HOST_BASE,
        Referer: `${HOST_BASE}/`,
        "Content-Length": "0",
      },
    })
    const data: any = await resp.json().catch(() => ({}))
    const token = data?.response?.session_token
    if (!token) throw new Error("[MediaFire] failed to get session token from cookie")
    this.sessionToken = token
    this.addition_session_token = token
  }

  private async postFormOnce<T = any>(
    endpoint: string,
    data: Record<string, string>,
  ): Promise<T> {
    const form = new URLSearchParams({
      session_token: this.sessionToken,
      response_format: "json",
      ...data,
    })
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      Origin: HOST_BASE,
      Referer: `${HOST_BASE}/`,
    }
    if (this.cookie) headers.Cookie = this.cookie
    const resp = await fetch(`${API_BASE}${endpoint}`, {
      method: "POST",
      headers,
      body: form.toString(),
    })
    return (await resp.json().catch(() => ({}))) as T
  }

  /** session 失效时自动重新登录一次再重试 */
  private async postForm<T = any>(
    endpoint: string,
    data: Record<string, string>,
  ): Promise<T> {
    const first = await this.postFormOnce<T>(endpoint, data)
    if (!isSessionError(first)) return first
    await this.login()
    return this.postFormOnce<T>(endpoint, data)
  }

  private checkResult(result?: string, message?: string): void {
    if (result && result !== "Success") {
      throw new Error(`[MediaFire] API error: ${message || result}`)
    }
  }

  async list(folderKey: string): Promise<MFEntry[]> {
    const entries: MFEntry[] = []
    let chunk = 1
    let more = true
    while (more) {
      const base = {
        // root 必須用 myfiles moniker；傳空字串會被當成無效 folder_key
        folder_key: folderKey || "myfiles",
        chunk: String(chunk),
        chunk_size: String(this.chunkSize),
        details: "yes",
        order_direction: this.orderDirection,
        order_by: this.orderBy,
        // 不傳 filter：空字串會被 API 當成過濾條件而回空清單
      }
      const foldersResp = await this.postForm<MediafireApiResp<MediafireContent>>(
        "/folder/get_content.php",
        { ...base, content_type: "folders" },
      )
      const filesResp = await this.postForm<MediafireApiResp<MediafireContent>>(
        "/folder/get_content.php",
        { ...base, content_type: "files" },
      )
      // API 錯誤不可靜默吞掉，否則上層會把空清單當成真的空資料夾
      this.checkResult(foldersResp.response?.result, foldersResp.response?.message)
      this.checkResult(filesResp.response?.result, filesResp.response?.message)
      const folders = asArray(foldersResp.response?.folder_content?.folders, "folder")
      const files = asArray(filesResp.response?.folder_content?.files, "file")
      for (const f of folders) {
        entries.push({ id: f.folderkey, name: f.name, size: 0, isDir: true, created: f.created })
      }
      for (const f of files) {
        entries.push({
          id: f.quickkey,
          name: f.filename,
          size: parseInt(f.size, 10) || 0,
          isDir: false,
          created: f.created,
        })
      }
      more =
        foldersResp.response?.folder_content?.more_chunks === "yes" ||
        filesResp.response?.folder_content?.more_chunks === "yes"
      chunk++
    }
    return entries
  }

  async getDownloadUrl(quickKey: string): Promise<string> {
    const resp = await this.postForm<MediafireApiResp<MediafireLinks>>("/file/get_links.php", {
      quick_key: quickKey,
      link_type: "direct_download",
    })
    this.checkResult(resp.response?.result)
    const url = resp.response?.links?.[0]?.direct_download || resp.response?.links?.[0]?.normal_download
    if (!url) throw new Error("[MediaFire] no download link found")
    return url
  }

  async mkdir(parentKey: string, name: string): Promise<string> {
    const resp = await this.postForm<MediafireApiResp<MediafireFolderCreate>>(
      "/folder/create.php",
      {
        parent_key: parentKey || "myfiles",
        foldername: name,
        // 同名已存在時回傳既有資料夾，避免建出 "name(2)" 讓分段散落
        action_on_duplicate: "replace",
      },
    )
    this.checkResult(resp.response?.result)
    return resp.response?.folder_key || ""
  }

  async rename(id: string, name: string, isDir: boolean): Promise<void> {
    if (isDir) {
      const resp = await this.postForm<MediafireApiResp<any>>("/folder/update.php", {
        folder_key: id,
        foldername: name,
      })
      this.checkResult(resp.response?.result)
    } else {
      const resp = await this.postForm<MediafireApiResp<any>>("/file/update.php", {
        quick_key: id,
        filename: name,
      })
      this.checkResult(resp.response?.result)
    }
  }

  async move(id: string, dstKey: string, isDir: boolean): Promise<void> {
    if (isDir) {
      const resp = await this.postForm<MediafireApiResp<any>>("/folder/move.php", {
        folder_key_src: id,
        folder_key_dst: dstKey,
      })
      this.checkResult(resp.response?.result)
    } else {
      const resp = await this.postForm<MediafireApiResp<any>>("/file/move.php", {
        quick_key: id,
        folder_key: dstKey,
      })
      this.checkResult(resp.response?.result)
    }
  }

  async copy(id: string, dstKey: string, isDir: boolean): Promise<void> {
    if (isDir) {
      const resp = await this.postForm<MediafireApiResp<any>>("/folder/copy.php", {
        folder_key_src: id,
        folder_key_dst: dstKey,
      })
      this.checkResult(resp.response?.result)
    } else {
      const resp = await this.postForm<MediafireApiResp<any>>("/file/copy.php", {
        quick_key: id,
        folder_key: dstKey,
      })
      this.checkResult(resp.response?.result)
    }
  }

  async remove(id: string, isDir: boolean): Promise<void> {
    if (isDir) {
      const resp = await this.postForm<MediafireApiResp<any>>("/folder/delete.php", {
        folder_key: id,
      })
      this.checkResult(resp.response?.result)
    } else {
      const resp = await this.postForm<MediafireApiResp<any>>("/file/delete.php", {
        quick_key: id,
      })
      this.checkResult(resp.response?.result)
    }
  }

  /**
   * 上传单个文件到 folderKey（"" = 根目录）。
   * check（容量/重名预检）→ simple（multipart）→ poll_upload 到 quickkey。
   * 同名一律 replace（chunk 分段重传需要覆盖）。
   */
  async upload(
    folderKey: string,
    filename: string,
    content: Uint8Array,
  ): Promise<string> {
    const hash = await sha256(content)
    const check = await this.postForm<MediafireApiResp<MediafireUploadCheck>>(
      "/upload/check.php",
      {
        filename,
        size: String(content.byteLength),
        hash,
        folder_key: folderKey,
      },
    )
    this.checkResult(check.response?.result)
    if (check.response?.storage_limit_exceeded === "yes") {
      throw new Error("[MediaFire] storage limit exceeded")
    }

    const key = await this.uploadSimple(folderKey, filename, content, hash)
    return this.pollUpload(key)
  }

  private async uploadSimpleOnce(
    folderKey: string,
    filename: string,
    content: Uint8Array,
    hash: string,
  ): Promise<MediafireApiResp<MediafireDoUpload>> {
    const params = new URLSearchParams({
      session_token: this.sessionToken,
      response_format: "json",
      action_on_duplicate: "replace",
    })
    if (folderKey) params.set("folder_key", folderKey)
    const form = new FormData()
    // 复制成独立 ArrayBuffer，避免底层 buffer 偏移问题
    const bytes = new Uint8Array(content.byteLength)
    bytes.set(content)
    form.append("Filedata", new Blob([bytes]), filename)
    const headers: Record<string, string> = {
      "x-filehash": hash,
      "x-filesize": String(content.byteLength),
      "x-filename": filename,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    }
    if (this.cookie) headers.Cookie = this.cookie
    const resp = await fetch(`${API_BASE}/upload/simple.php?${params.toString()}`, {
      method: "POST",
      headers,
      body: form,
    })
    return (await resp.json().catch(() => ({}))) as MediafireApiResp<MediafireDoUpload>
  }

  private async uploadSimple(
    folderKey: string,
    filename: string,
    content: Uint8Array,
    hash: string,
  ): Promise<string> {
    let resp = await this.uploadSimpleOnce(folderKey, filename, content, hash)
    if (isSessionError(resp)) {
      await this.login()
      resp = await this.uploadSimpleOnce(folderKey, filename, content, hash)
    }
    this.checkResult(resp.response?.result)
    const doupload = resp.response?.doupload
    const code = Number(doupload?.result ?? 0)
    if (code !== 0) {
      throw new Error(`[MediaFire] upload/simple failed: doupload result ${code}`)
    }
    const key = doupload?.key
    if (!key) throw new Error("[MediaFire] upload/simple returned no upload key")
    return key
  }

  private async pollUpload(key: string): Promise<string> {
    for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
      const resp = await this.postForm<MediafireApiResp<MediafireDoUpload>>(
        "/upload/poll_upload.php",
        { key },
      )
      this.checkResult(resp.response?.result)
      const doupload = resp.response?.doupload
      if (doupload?.fileerror) {
        throw new Error(
          `[MediaFire] upload failed: ${doupload.fileerror} ${doupload.description || ""}`.trim(),
        )
      }
      const status = Number(doupload?.status ?? 0)
      if (status === 99 || doupload?.quickkey) {
        if (!doupload?.quickkey) {
          throw new Error("[MediaFire] upload complete but no quickkey returned")
        }
        return doupload.quickkey
      }
      if (attempt < POLL_MAX_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      }
    }
    throw new Error("[MediaFire] upload/poll_upload timed out")
  }
}
