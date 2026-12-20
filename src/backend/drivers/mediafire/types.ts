// mediafire (MediaFire 网盘) - email/password 或 cookie 认证
// API base: https://www.mediafire.com/api/1.5

export interface DriverMediafireAddition {
  /** 登录邮箱（与 password 一起用于 user/get_session_token） */
  email?: string
  /** 登录密码（只存 addition/KV，不写 log） */
  password?: string
  /** 登录 Cookie（可选，与 email/password 二选一；用于获取 session_token） */
  cookie?: string
  /** 会话 token（可选，缺省登录获取） */
  session_token?: string
  /** 每页数量 */
  chunk_size?: number
  /** 排序字段 */
  order_by?: string
  /** 排序方向 */
  order_direction?: string
}

export interface MediafireFile {
  quickkey?: string
  folderkey?: string
  filename?: string
  name?: string
  size?: string
  created?: string
  isFolder: boolean
}

export interface MediafireApiResp<T = any> {
  response?: T & {
    result?: string
    error?: number | string
    message?: string
  }
}

export interface MediafireContent {
  folder_content?: {
    folders?: { folderkey: string; name: string; created: string }[]
    files?: { quickkey: string; filename: string; size: string; created: string }[]
    more_chunks?: string
    chunk_size?: number
    chunk?: number
  }
  result?: string
}

export interface MediafireLinks {
  links?: { direct_download?: string; normal_download?: string }[]
  result?: string
}

export interface MediafireFolderCreate {
  folder_key?: string
  name?: string
  result?: string
}

export interface MediafireSessionToken {
  session_token?: string
  result?: string
}

export interface MediafireUploadCheck {
  file_exists?: string
  hash_exists?: string
  in_account?: string
  in_folder?: string
  different_hash?: string
  storage_limit_exceeded?: string
  result?: string
}

export interface MediafireDoUpload {
  doupload?: {
    result?: number | string
    key?: string
    status?: number | string
    quickkey?: string
    fileerror?: string
    description?: string
  }
  result?: string
}
