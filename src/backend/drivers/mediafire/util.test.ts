import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { afterEach, test } from "node:test"

import { DriverMediafire } from "./driver"
import { ClientMediafire, mediafireLoginSignature } from "./util"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  form?: URLSearchParams
  multipart?: FormData
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  })
}

test("login signature is sha1(email+password+app_id)", async () => {
  const expected = createHash("sha1")
    .update("user@example.com" + "s3cret" + "42511")
    .digest("hex")
  assert.equal(
    await mediafireLoginSignature("user@example.com", "s3cret"),
    expected,
  )
})

test("put: login, create parent folders, check, simple, poll", async () => {
  const calls: Recorded[] = []
  const folders = new Map<string, { folderkey: string; name: string }[]>()
  folders.set("", [])
  let folderSeq = 0

  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input)
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers || {})) {
      headers[k.toLowerCase()] = String(v)
    }
    const rec: Recorded = { url, method: init.method || "GET", headers }
    if (typeof init.body === "string") rec.form = new URLSearchParams(init.body)
    if (init.body instanceof FormData) rec.multipart = init.body
    calls.push(rec)

    if (url.includes("/api/user/get_session_token.php")) {
      assert.equal(rec.form?.get("email"), "user@example.com")
      assert.equal(rec.form?.get("app_id"), "42511")
      assert.equal(rec.form?.get("token_version"), "1")
      assert.equal(
        rec.form?.get("signature"),
        createHash("sha1")
          .update("user@example.com" + "s3cret" + "42511")
          .digest("hex"),
      )
      return json({ response: { result: "Success", session_token: "tok1" } })
    }
    if (url.includes("/folder/get_content.php")) {
      const key = rec.form?.get("folder_key") || ""
      const type = rec.form?.get("content_type")
      return json({
        response: {
          result: "Success",
          folder_content: {
            folders: type === "folders" ? folders.get(key) || [] : [],
            files: [],
            more_chunks: "no",
          },
        },
      })
    }
    if (url.includes("/folder/create.php")) {
      const parent = rec.form?.get("parent_key") || ""
      const name = rec.form?.get("foldername") || ""
      const key = `folder${++folderSeq}`
      folders.get(parent)?.push({ folderkey: key, name })
      folders.set(key, [])
      return json({ response: { result: "Success", folder_key: key } })
    }
    if (url.includes("/upload/check.php")) {
      return json({
        response: {
          result: "Success",
          file_exists: "no",
          hash_exists: "no",
          storage_limit_exceeded: "no",
        },
      })
    }
    if (url.includes("/upload/simple.php")) {
      return json({
        response: { result: "Success", doupload: { result: 0, key: "upkey1" } },
      })
    }
    if (url.includes("/upload/poll_upload.php")) {
      assert.equal(rec.form?.get("key"), "upkey1")
      return json({
        response: {
          result: "Success",
          doupload: { status: 99, quickkey: "qk123" },
        },
      })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch

  const driver = new DriverMediafire({
    email: "user@example.com",
    password: "s3cret",
  })
  await driver.init()
  const content = new TextEncoder().encode("hello mediafire")
  await driver.put("", "/動漫/[openlist_chunk]E01.mkv/0", content)

  const paths = calls.map((c) => new URL(c.url).pathname)
  assert.deepEqual(paths, [
    "/api/user/get_session_token.php",
    "/api/1.5/folder/get_content.php", // list root (folders)
    "/api/1.5/folder/get_content.php", // list root (files)
    "/api/1.5/folder/create.php", // 動漫
    "/api/1.5/folder/get_content.php",
    "/api/1.5/folder/get_content.php",
    "/api/1.5/folder/create.php", // [openlist_chunk]E01.mkv
    "/api/1.5/upload/check.php",
    "/api/1.5/upload/simple.php",
    "/api/1.5/upload/poll_upload.php",
  ])

  const sha256 = createHash("sha256").update(content).digest("hex")
  const check = calls.find((c) => c.url.includes("/upload/check.php"))!
  assert.equal(check.form?.get("filename"), "0")
  assert.equal(check.form?.get("size"), String(content.byteLength))
  assert.equal(check.form?.get("hash"), sha256)
  assert.equal(check.form?.get("folder_key"), "folder2")
  assert.equal(check.form?.get("session_token"), "tok1")

  const simple = calls.find((c) => c.url.includes("/upload/simple.php"))!
  const simpleUrl = new URL(simple.url)
  assert.equal(simpleUrl.searchParams.get("action_on_duplicate"), "replace")
  assert.equal(simpleUrl.searchParams.get("folder_key"), "folder2")
  assert.equal(simpleUrl.searchParams.get("session_token"), "tok1")
  assert.equal(simple.headers["x-filehash"], sha256)
  assert.equal(simple.headers["x-filesize"], String(content.byteLength))
  const file = simple.multipart?.get("Filedata") as File
  assert.equal(file.name, "0")
  assert.equal(file.size, content.byteLength)
})

test("session error triggers one relogin and retry", async () => {
  const urls: string[] = []
  let contentCalls = 0
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    urls.push(url)
    if (url.includes("/api/user/get_session_token.php")) {
      return json({ response: { result: "Success", session_token: "tok2" } })
    }
    contentCalls++
    if (contentCalls === 1) {
      return json({
        response: { result: "Error", error: 105, message: "Session token expired" },
      })
    }
    return json({
      response: {
        result: "Success",
        folder_content: { folders: [], files: [], more_chunks: "no" },
      },
    })
  }) as typeof fetch

  const client = new ClientMediafire({
    email: "user@example.com",
    password: "s3cret",
    session_token: "stale",
  })
  const entries = await client.list("")
  assert.deepEqual(entries, [])
  assert.equal(
    urls.filter((u) => u.includes("get_session_token")).length,
    1,
  )
})

test("upload aborts when storage limit exceeded", async () => {
  let simpleCalled = false
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url.includes("/upload/check.php")) {
      return json({
        response: { result: "Success", storage_limit_exceeded: "yes" },
      })
    }
    if (url.includes("/upload/simple.php")) simpleCalled = true
    return json({ response: { result: "Success" } })
  }) as typeof fetch

  const client = new ClientMediafire({ session_token: "tok" })
  await assert.rejects(
    client.upload("", "0", new Uint8Array([1, 2, 3])),
    /storage limit exceeded/,
  )
  assert.equal(simpleCalled, false)
})
