import test from "node:test"
import assert from "node:assert/strict"
import { GoogleDriveClient } from "./util"
import { GOOGLE_DRIVE_FOLDER_MIME } from "./types"

function makeClient(siblings: any[]) {
  const client = new GoogleDriveClient({ refresh_token: "test" } as any)
  const calls: { list: string[]; create: any[] } = { list: [], create: [] }
  ;(client as any).listFiles = async (parentId: string) => {
    calls.list.push(parentId)
    return siblings
  }
  ;(client as any).request = async (url: string, options: any) => {
    calls.create.push({ url, options })
    return { id: "new-folder-id" }
  }
  return { client, calls }
}

test("mkdir reuses existing same-name folder without calling create API", async () => {
  const { client, calls } = makeClient([
    { id: "anime-1", name: "動漫", mimeType: GOOGLE_DRIVE_FOLDER_MIME },
    { id: "anime-2", name: "動漫", mimeType: GOOGLE_DRIVE_FOLDER_MIME },
  ])
  const id = await client.mkdir("root", "動漫", "/動漫")
  assert.equal(id, "anime-1") // first match, same as resolveFileId picks
  assert.equal(calls.create.length, 0)
  // pathCache now resolves the path to the reused folder, no re-list
  assert.equal(await client.resolveFileId("/動漫"), "anime-1")
  assert.equal(calls.list.length, 1)
})

test("mkdir creates folder when no same-name folder exists", async () => {
  const { client, calls } = makeClient([
    { id: "f1", name: "其他", mimeType: GOOGLE_DRIVE_FOLDER_MIME },
    // same-name non-folder must not block folder creation
    { id: "f2", name: "動漫", mimeType: "video/x-matroska" },
  ])
  const id = await client.mkdir("root", "動漫", "/動漫")
  assert.equal(id, "new-folder-id")
  assert.equal(calls.create.length, 1)
  const body = JSON.parse(calls.create[0].options.body)
  assert.equal(body.name, "動漫")
  assert.deepEqual(body.parents, ["root"])
  assert.equal(body.mimeType, GOOGLE_DRIVE_FOLDER_MIME)
  assert.equal(await client.resolveFileId("/動漫"), "new-folder-id")
})

test("mkdir matches URL-encoded name against existing folder", async () => {
  const { client, calls } = makeClient([
    {
      id: "x-1",
      name: "X 相反的你和我",
      mimeType: GOOGLE_DRIVE_FOLDER_MIME,
    },
  ])
  const id = await client.mkdir(
    "anime-1",
    encodeURIComponent("X 相反的你和我"),
    "/動漫/X 相反的你和我",
  )
  assert.equal(id, "x-1")
  assert.equal(calls.create.length, 0)
})
