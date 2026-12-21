// Chunk driver — 分片打包存储
// 将大文件按 part_size 切成多个分片，存入底层存储的 `[chunk_prefix]name/` 目录；
// 读取时合并分片为一个虚拟文件。remote_path 指向另一个挂载的存储。
// 移植自 OpenList Go 版 drivers/chunk。
import {
  StorageDriver,
  FileItem,
  calcFileType,
} from "../../internal/driver/base"
import { ChunkAddition, ChunkPart } from "./types"

function joinPath(a: string, b: string): string {
  const left = String(a || "").replace(/\/+$/, "")
  const right = String(b || "").replace(/^\/+/, "")
  if (!left) return "/" + right
  if (!right) return left
  return left + "/" + right
}

function dirname(p: string): string {
  const idx = p.lastIndexOf("/")
  return idx > 0 ? p.slice(0, idx) : "/"
}

function basename(p: string): string {
  return p.split("/").filter(Boolean).pop() || ""
}

export class ChunkDriver implements StorageDriver {
  private addition: ChunkAddition
  private remoteDriver: StorageDriver | null = null
  private remoteRoot = "/"
  private chunkPrefix: string
  private customExt: string
  private partSize: number
  // raw.ts 讀取：單次 Range 回應上限（約 40 個 part ≈ 200MB），
  // 留 10 個 subrequest 給 listParts/get/重試，不撞 Workers Free 50 上限。
  readonly maxStreamRangeBytes: number
  // 分片清單快取：底層 WebDAV 列 ~數百個分片很慢，播放器每個 Range
  // 請求都重列會逾時。driver 實例在 isolate 內快取，TTL 5 分鐘。
  private partsCache = new Map<string, { at: number; parts: ChunkPart[] }>()
  private static PARTS_TTL_MS = 5 * 60 * 1000

  constructor(addition: ChunkAddition) {
    this.addition = addition || {}
    this.chunkPrefix = this.addition.chunk_prefix || "[openlist_chunk]"
    this.customExt = this.addition.custom_ext || ""
    this.partSize = Number(this.addition.part_size) || 0
    this.maxStreamRangeBytes = 40 * (this.partSize > 0 ? this.partSize : 5 * 1024 * 1024)
  }

  async init(): Promise<void> {
    if (this.partSize <= 0) {
      throw new Error("[Chunk] part_size must be positive")
    }
    if (!this.chunkPrefix) {
      throw new Error("[Chunk] chunk_prefix must not be empty")
    }
    // 动态 import 避免循环依赖
    const { resolvePath } = await import("../../internal/model/db")
    const { getDriver } = await import("../../internal/op/storage")
    const resolved = await resolvePath(this.addition.remote_path || "/")
    if (resolved.isVirtual || !resolved.storage) {
      throw new Error(
        `[Chunk] remote_path 未匹配到有效存储: ${this.addition.remote_path}`,
      )
    }
    this.remoteRoot = resolved.physical || "/"
    this.remoteDriver = await getDriver(
      resolved.storage.driver,
      resolved.storage,
    )
  }

  private ensureReady(): void {
    if (!this.remoteDriver) {
      throw new Error("[Chunk] driver not initialized")
    }
  }

  /** chunk 物理路径 → 底层物理路径 */
  private joinRemote(physicalPath: string): string {
    const p = String(physicalPath || "/")
    const base = this.remoteRoot === "/" ? "" : this.remoteRoot
    return (base + p).replace(/\/{2,}/g, "/") || "/"
  }

  private getPartName(part: number): string {
    return `${part}${this.customExt}`
  }

  /** 分片目录底层路径（虚拟文件 → 分片目录） */
  private chunkDirRemote(physicalPath: string): string {
    const dir = dirname(this.joinRemote(physicalPath))
    const name = basename(physicalPath)
    return joinPath(dir, this.chunkPrefix + name)
  }

  /** 列出分片目录，返回有序分片列表（按分片序号） */
  private async listParts(physicalPath: string): Promise<ChunkPart[]> {
    this.ensureReady()
    const cached = this.partsCache.get(physicalPath)
    if (cached && Date.now() - cached.at < ChunkDriver.PARTS_TTL_MS) {
      return cached.parts
    }
    const chunkDir = this.chunkDirRemote(physicalPath)
    const items = await this.remoteDriver!.list("", chunkDir)
    const parts: ChunkPart[] = []
    for (const item of items) {
      if (item.is_dir) continue
      const idx = parseInt(
        item.name.replace(new RegExp(`${this.customExt}$`), ""),
        10,
      )
      if (Number.isNaN(idx)) continue
      parts[idx] = {
        name: item.name,
        size: item.size,
        modified: item.modified,
        raw_url: item.raw_url || "",
        raw_url_headers: item.raw_url_headers,
      }
    }
    const result = parts.filter((p) => !!p)
    this.partsCache.set(physicalPath, { at: Date.now(), parts: result })
    return result
  }

  /** 分片文件总大小（通过分片目录合并计算） */
  private async totalChunkSize(physicalPath: string): Promise<number> {
    const parts = await this.listParts(physicalPath)
    return parts.reduce((sum, p) => sum + p.size, 0)
  }

  async list(_virtualPath: string, physicalPath: string): Promise<FileItem[]> {
    this.ensureReady()
    const remoteDir = this.joinRemote(physicalPath)
    const items = await this.remoteDriver!.list("", remoteDir)

    const result: FileItem[] = []
    const chunkTasks: Promise<void>[] = []
    for (const item of items) {
      if (item.is_dir) {
        if (item.name.startsWith(this.chunkPrefix)) {
          const name = item.name.slice(this.chunkPrefix.length)
          const idx = result.length
          result.push(null as unknown as FileItem)
          chunkTasks.push(
            (async () => {
              const virtualPath2 = joinPath(physicalPath, name)
              const size = await this.totalChunkSize(virtualPath2)
              result[idx] = {
                name,
                size,
                is_dir: false,
                modified: item.modified,
                sign: this.chunkPrefix + name,
                type: calcFileType(name, false),
                raw_url: "", // 触发 createReadStream 合并分片
              }
            })(),
          )
          continue
        }
      }
      if (!this.addition.show_hidden && item.name.startsWith(".")) continue
      result.push(item)
    }
    await Promise.all(chunkTasks)
    return result.filter((i) => !!i)
  }

  async get(_virtualPath: string, physicalPath: string): Promise<FileItem> {
    this.ensureReady()
    // 已知是分片檔（partsCache 命中）時跳過底層 stat：播放器每個 Range
    // 請求都會走到這裡，省一個 subrequest 和一次上游往返。
    const cachedParts = this.partsCache.get(physicalPath)
    if (cachedParts && Date.now() - cachedParts.at < ChunkDriver.PARTS_TTL_MS) {
      const name = basename(physicalPath)
      return {
        name,
        size: cachedParts.parts.reduce((sum, part) => sum + part.size, 0),
        is_dir: false,
        modified: cachedParts.parts[0]?.modified || new Date().toISOString(),
        sign: this.chunkPrefix + name,
        type: calcFileType(name, false),
        raw_url: "",
      }
    }
    const remotePath = this.joinRemote(physicalPath)
    // 先尝试普通文件
    try {
      const item = await this.remoteDriver!.get("", remotePath)
      if (item && !item.is_dir) return item
      if (item) return item
    } catch {
      // 可能是分片文件
    }

    // 分片文件
    const name = basename(physicalPath)
    const size = await this.totalChunkSize(physicalPath)
    const parts = await this.listParts(physicalPath)
    return {
      name,
      size,
      is_dir: false,
      modified: parts[0]?.modified || new Date().toISOString(),
      sign: this.chunkPrefix + name,
      type: calcFileType(name, false),
      raw_url: "",
    }
  }

  async mkdir(_virtualPath: string, physicalPath: string): Promise<void> {
    this.ensureReady()
    await this.remoteDriver!.mkdir("", this.joinRemote(physicalPath))
  }

  async rename(
    _virtualPath: string,
    physicalPath: string,
    newName: string,
  ): Promise<void> {
    this.ensureReady()
    this.partsCache.clear()
    const remotePath = this.joinRemote(physicalPath)
    try {
      await this.remoteDriver!.get("", remotePath)
      await this.remoteDriver!.rename("", remotePath, newName)
    } catch {
      // 分片文件：rename 分片目录
      const dir = dirname(remotePath)
      const chunkDir = joinPath(dir, this.chunkPrefix + basename(physicalPath))
      await this.remoteDriver!.rename("", chunkDir, this.chunkPrefix + newName)
    }
  }

  async remove(
    _virtualPath: string,
    physicalPath: string,
    names: string[],
  ): Promise<void> {
    this.ensureReady()
    this.partsCache.clear()
    const remotePath = this.joinRemote(physicalPath)
    try {
      await this.remoteDriver!.get("", remotePath)
      await this.remoteDriver!.remove("", remotePath, names)
    } catch {
      await this.remoteDriver!.remove(
        "",
        this.chunkDirRemote(physicalPath),
        names,
      )
    }
  }

  async move(
    srcDir: string,
    dstDir: string,
    names: string[],
    srcPhysical: string,
    dstPhysical: string,
  ): Promise<void> {
    this.ensureReady()
    const srcRemote = this.joinRemote(srcPhysical)
    const dstRemote = this.joinRemote(dstPhysical)
    try {
      await this.remoteDriver!.get("", srcRemote)
      await this.remoteDriver!.move(srcDir, dstDir, names, srcRemote, dstRemote)
    } catch {
      // 分片文件：dst 端必须是目标项自己的分片目录（与虚拟文件同级），
      // 拼成 `<目标项>/<chunkPrefix><name>` 会指向不存在的路径。
      await this.remoteDriver!.move(
        srcDir,
        dstDir,
        names,
        this.chunkDirRemote(srcPhysical),
        this.chunkDirRemote(dstPhysical),
      )
    }
  }

  async copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    srcPhysical: string,
    dstPhysical: string,
  ): Promise<void> {
    this.ensureReady()
    const srcRemote = this.joinRemote(srcPhysical)
    const dstRemote = this.joinRemote(dstPhysical)
    try {
      await this.remoteDriver!.get("", srcRemote)
      await this.remoteDriver!.copy(srcDir, dstDir, names, srcRemote, dstRemote)
    } catch {
      // 分片文件：同 move，dst 端用目标项自己的分片目录。
      await this.remoteDriver!.copy(
        srcDir,
        dstDir,
        names,
        this.chunkDirRemote(srcPhysical),
        this.chunkDirRemote(dstPhysical),
      )
    }
  }

  async put(
    _virtualPath: string,
    physicalPath: string,
    content: Uint8Array,
  ): Promise<void> {
    this.ensureReady()
    this.partsCache.clear()
    const size = content.length
    const remotePath = this.joinRemote(physicalPath)

    // 小文件直接透传（不分片）
    if (this.addition.chunk_large_file_only && size <= this.partSize) {
      await this.remoteDriver!.put("", remotePath, content)
      return
    }
    // 空文件或小于分片大小，直接透传
    if (size <= this.partSize) {
      await this.remoteDriver!.put("", remotePath, content)
      return
    }

    // 分片存储
    const chunkDir = this.chunkDirRemote(physicalPath)
    // 创建分片目录（忽略已存在错误）
    try {
      await this.remoteDriver!.mkdir("", chunkDir)
    } catch {
      // 目录可能已存在
    }

    let offset = 0
    let partIndex = 0
    while (offset < size) {
      const end = Math.min(offset + this.partSize, size)
      const partContent = content.subarray(offset, end)
      const partPath = joinPath(chunkDir, this.getPartName(partIndex))
      await this.remoteDriver!.put("", partPath, partContent)
      offset = end
      partIndex++
    }
  }

  /** 合并分片下载，支持 Range。
   * 平行預取：把輸出切成 SEGMENT_BYTES 小段，同時抓 WINDOW 段排隊，
   * 依序輸出。底層單連線很慢（實測 ~32KB/s）時，平行段能把總速拉高
   * 約 WINDOW 倍；段夠小，首段完成時間也短。緩衝上限約
   * WINDOW * SEGMENT_BYTES = 12MB，遠低於 Worker 128MB 記憶體上限。
   * 上游忽略 Range 回 200（整段分片）時，快取該分片全文供同分片的
   * 其他小段切片使用，不重抓。cancel 時 AbortController 中止所有預取。
   */
  async createReadStream(
    physicalPath: string,
    range?: { start: number; end: number },
  ): Promise<ReadableStream<Uint8Array>> {
    this.ensureReady()
    const parts = await this.listParts(physicalPath)
    const totalSize = parts.reduce((sum, part) => sum + part.size, 0)
    const remoteDriver = this.remoteDriver
    const chunkPrefix = this.chunkPrefix

    // Cloudflare Workers Free 每個 invocation 只有 50 個 subrequest，
    // 每段 fetch 都算一個。段大小對齊 part_size：一 part 一段、一段
    // 一次 fetch，永不跨 part 多燒配額（下方 segments 本來就逐 part
    // 切，這裡把段上限釘在 part 邊界）。WINDOW 6 對齊 Worker 同時
    // 6 條對外連線的上限，平行度拉滿但不排隊浪費配額。
    // 單次回應長度由 raw.ts 依 maxStreamRangeBytes 優雅截斷
    // （約 40 個 part），播放器發下一個 Range 續播（新 invocation、
    // 配額重置），而不是撞 50 上限被砍連線。
    const SEGMENT_BYTES = this.partSize > 0 ? this.partSize : 5 * 1024 * 1024
    const WINDOW = 6

    const rangeStart = range?.start ?? 0
    const rangeEnd = range ? Math.min(range.end, totalSize - 1) : totalSize - 1

    interface Segment {
      part: ChunkPart
      partOffset: number // 段在分片內的起始位元組
      length: number
    }
    const segments: Segment[] = []
    if (rangeEnd >= rangeStart) {
      let partStart = 0 // 分片在虛擬檔中的起始位元組
      for (const part of parts) {
        const partEnd = partStart + part.size - 1
        if (partEnd >= rangeStart && partStart <= rangeEnd && part.size > 0) {
          let off = Math.max(rangeStart, partStart) - partStart
          const lastOff = Math.min(rangeEnd, partEnd) - partStart
          while (off <= lastOff) {
            const length = Math.min(SEGMENT_BYTES, lastOff - off + 1)
            segments.push({ part, partOffset: off, length })
            off += length
          }
        }
        partStart += part.size
      }
    }

    const abort = new AbortController()
    // 分片下載 URL 快取（raw_url 缺失時需 remoteDriver.get 解析）
    const urlCache = new Map<
      string,
      Promise<{ url: string; headers: Record<string, string> }>
    >()
    const resolveUrl = (part: ChunkPart) => {
      let cached = urlCache.get(part.name)
      if (!cached) {
        cached = (async () => {
          let url = part.raw_url
          let headers: Record<string, string> = {
            ...(part.raw_url_headers || {}),
          }
          if (!url) {
            const dir = dirname(physicalPath)
            const partPath = joinPath(
              joinPath(dir, chunkPrefix + basename(physicalPath)),
              part.name,
            )
            const item = await remoteDriver!.get("", partPath)
            url = item.raw_url || ""
            if (item.raw_url_headers)
              headers = { ...headers, ...item.raw_url_headers }
          }
          if (!url)
            throw new Error(
              `[Chunk] failed to resolve download url for ${part.name}`,
            )
          return { url, headers }
        })()
        urlCache.set(part.name, cached)
      }
      return cached
    }
    // 回傳串流 reader，邊收邊輸出：不要 arrayBuffer 等整段下載完才出
    // 第一個 byte（上游慢時播放器會長時間 0KB/s）。
    const openSegment = async (
      seg: Segment,
    ): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
      const { url, headers } = await resolveUrl(seg.part)
      let lastErr: unknown
      // 重試也吃 subrequest 配額：最多 2 次，撞配額上限直接放棄讓
      // 播放器重連（新 invocation 有新配額）。
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const resp = await fetch(url, {
            headers: {
              ...headers,
              Range: `bytes=${seg.partOffset}-${seg.partOffset + seg.length - 1}`,
            },
            signal: abort.signal,
          })
          if (!resp.ok || !resp.body) {
            throw new Error(
              `[Chunk] download part ${seg.part.name} failed: HTTP ${resp.status}`,
            )
          }
          if (resp.status === 206) return resp.body.getReader()
          // 上游忽略 Range 回整分片：串流中丟棄 seg.partOffset 之前、
          // seg.length 之後的位元組。
          const reader = resp.body.getReader()
          let skip = seg.partOffset
          let remaining = seg.length
          return {
            read: async () => {
              while (remaining > 0) {
                const { done, value } = await reader.read()
                if (done) return { done: true, value: undefined }
                let chunk = value
                if (skip > 0) {
                  if (chunk.length <= skip) {
                    skip -= chunk.length
                    continue
                  }
                  chunk = chunk.subarray(skip)
                  skip = 0
                }
                if (chunk.length > remaining)
                  chunk = chunk.subarray(0, remaining)
                remaining -= chunk.length
                return { done: false, value: chunk }
              }
              await reader.cancel().catch(() => {})
              return { done: true, value: undefined }
            },
            cancel: () => reader.cancel(),
            releaseLock: () => reader.releaseLock(),
            closed: reader.closed,
          } as ReadableStreamDefaultReader<Uint8Array>
        } catch (e) {
          lastErr = e
          if (abort.signal.aborted) throw e
          if (String((e as Error)?.message || e).includes("subrequest"))
            throw e
          await new Promise((r) => setTimeout(r, 500))
        }
      }
      throw lastErr
    }

    let outputIdx = 0
    let startedIdx = 0
    const inflight = new Map<
      number,
      Promise<ReadableStreamDefaultReader<Uint8Array>>
    >()
    const fillWindow = () => {
      while (
        startedIdx < segments.length &&
        startedIdx < outputIdx + WINDOW
      ) {
        const idx = startedIdx++
        const promise = openSegment(segments[idx])
        promise.catch(() => {})
        inflight.set(idx, promise)
      }
    }
    let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = null
    let currentRemaining = 0

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          while (true) {
            if (!currentReader) {
              if (outputIdx >= segments.length) {
                controller.close()
                return
              }
              fillWindow()
              currentReader = await inflight.get(outputIdx)!
              inflight.delete(outputIdx)
              currentRemaining = segments[outputIdx].length
              outputIdx++
              fillWindow()
            }
            const { done, value } = await currentReader.read()
            if (done) {
              if (currentRemaining > 0)
                throw new Error("[Chunk] part stream ended early")
              currentReader = null
              continue
            }
            if (value && value.length > 0) {
              const chunk =
                value.length > currentRemaining
                  ? value.subarray(0, currentRemaining)
                  : value
              currentRemaining -= chunk.length
              controller.enqueue(chunk)
              if (currentRemaining <= 0) {
                await currentReader.cancel().catch(() => {})
                currentReader = null
              }
              return
            }
          }
        } catch (e) {
          abort.abort()
          controller.error(e)
        }
      },
      cancel: async () => {
        abort.abort()
        inflight.clear()
        if (currentReader) await currentReader.cancel().catch(() => {})
      },
    })
  }
}
