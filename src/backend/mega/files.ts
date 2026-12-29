import { megaFindFile, getClient, getFolderIfExists, getOrCreateFolder, megaGetLink, megaWrite, megaDelete, normalizePath } from "./mega.js";
import { logError, errMsg } from "../../log.js";

const FILES_ROOT = "files";
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

function filePath(path:string) {
  if (typeof path !== "string" || path.split("/").some(part => !part.trim() || [".",".."].includes(part.trim()) || /[\\\u0000-\u001f]/.test(part)))
    throw new Error("Invalid file path");
  return normalizePath(FILES_ROOT + "/" + path);
}


// Initialize the folder architecture on first load
export async function initializeFolderArchitecture(env) {
  try {
    const storage = await getClient(env);

    // Create the root "files" folder if it doesn't exist
    await getOrCreateFolder(storage, FILES_ROOT);

    return { success: true };
  } catch (error) {
    logError("mega.files.init_failed", { error: errMsg(error) });
    throw error;
  }
}

function getFileExtension(filename) {
  const parts = filename.split(".");
  return parts.length > 1 ? parts.pop().toLowerCase() : "";
}

function formatDate(timestamp) {
  if (!timestamp) return "";
  const date = new Date(Number(timestamp) < 1e12 ? Number(timestamp) * 1000 : timestamp);
  return date.toLocaleDateString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

async function listDirectory(env, relativePath = "") {
  const storage = await getClient(env);
  const fullPath = relativePath === "" ? FILES_ROOT : filePath(relativePath);

  const folder = await getFolderIfExists(storage, fullPath);
  const children = folder ? (await folder.children) || [] : [];
  return directoryListing(children, relativePath);
}

export function directoryListing(children, relativePath = "") {
  const files = [];
  const folders = [];
  for (const child of children) {
    const item = {
      name: child.name,
      nodeId: child.nodeId,
      timestamp: child.timestamp,
      path: relativePath ? `${relativePath}/${child.name}` : child.name,
      size: child.size || 0,
      modified: formatDate(child.timestamp),
      extension: child.directory ? "" : getFileExtension(child.name),
    };
    (child.directory ? folders : files).push(item);
  }
  for (const group of [folders, files]) group.sort((a, b) => a.name.localeCompare(b.name, "fr", { numeric: true }));
  return { files, folders, path: relativePath, truncated: false };
}

// Returns a PUBLIC MEGA download URL — the file content is never loaded
// inside this worker (CPU limits). The client downloads directly from MEGA.
async function readFile(env, relativePath) {
  const fullPath = filePath(relativePath);
  try {
    const fileInfo = await megaGetLink(env, fullPath);
    return { success: true, url: fileInfo.url, name: fileInfo.name, size: fileInfo.size };
  } catch (e) {
    if (String(e?.message || "").toLowerCase().includes("file not found")) {
      return { success: false, error: "File not found" };
    }
    throw e;
  }
}

// Helper: dynamic chunk sizing shared by URL and buffer uploads
function uploadChunkConfig(fileSizeMB) {
  let initialChunkSize = 1048576; // 1MB default
  let chunkSizeIncrement = 1048576; // 1MB increment
  let maxChunkSize = 8388608; // 8MB max
  let maxConnections = 2;

  if (fileSizeMB > 100) {
    initialChunkSize = 2097152; // 2MB
    chunkSizeIncrement = 2097152; // 2MB
    maxChunkSize = 16777216; // 16MB
    maxConnections = 3;
  } else if (fileSizeMB > 50) {
    initialChunkSize = 1048576; // 1MB
    chunkSizeIncrement = 1048576; // 1MB
    maxChunkSize = 8388608; // 8MB
    maxConnections = 2;
  }

  return { initialChunkSize, chunkSizeIncrement, maxChunkSize, maxConnections };
}

function makeUploadStream(folder, fileName, size, fileSizeMB) {
  const { initialChunkSize, chunkSizeIncrement, maxChunkSize, maxConnections } = uploadChunkConfig(fileSizeMB);
  const timeoutMs = Math.max(300000, fileSizeMB * 10000); // 10s per MB, min 5min

  const uploadStream = folder.upload({
    name: fileName,
    size,
    maxConnections,
    initialChunkSize,
    chunkSizeIncrement,
    maxChunkSize,
    handleRetries: (tries, error, cb) => {
      if (tries > 12) {
        cb(error);
      } else {
        const delay = 2000 * Math.pow(2, tries);
        setTimeout(cb, delay);
      }
    }
  });

  return { uploadStream, initialChunkSize, timeoutMs };
}

async function waitUploadComplete(uploadStream, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      uploadStream.complete,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("MEGA upload timed out")), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Stream a remote download URL into MEGA (used for "import from URL" uploads).
// MEGA needs the exact size before it creates an upload slot, so unknown-size
// responses must provide `size`; buffering an entire remote file here defeats
// streaming and can exceed the Worker's CPU and memory budgets.
async function uploadFromURL(env, relativePath, url, storage = null, declaredSize = null) {
  const fullPath = filePath(relativePath);
  const storageInstance = storage || await getClient(env);

  let sourceURL;
  try { sourceURL = new URL(String(url)); } catch { throw new Error("Invalid remote URL"); }
  if (!["http:", "https:"].includes(sourceURL.protocol) || sourceURL.username || sourceURL.password) {
    throw new Error("Invalid remote URL");
  }


  const segments = fullPath.split("/").filter(Boolean);
  if (segments.length > 1) {
    const folderPath = segments.slice(0, -1).join("/");
    await getOrCreateFolder(storageInstance, folderPath);
  }

  const fileName = segments.at(-1);
  const folderPath = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  const folder = folderPath ? await getOrCreateFolder(storageInstance, folderPath) : storageInstance.root;

  let fileSize = null;
  if (declaredSize !== null && declaredSize !== undefined && declaredSize !== "") {
    const parsed = Number(declaredSize);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid remote file size");
    fileSize = parsed;
  } else {
    // HEAD is only a size probe; some providers reject it, so the GET headers
    // below remain the fallback.
    try {
      const head = await fetch(sourceURL, { method: "HEAD", redirect: "follow" });
      const value = head.headers.get("content-length");
      const parsed = value === null ? NaN : Number(value);
      if (head.ok && Number.isSafeInteger(parsed) && parsed >= 0) fileSize = parsed;
      try { await head.body?.cancel(); } catch { /* no response body expected */ }
    } catch { /* GET may still provide an exact Content-Length */ }
  }

  const response = await fetch(sourceURL, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`Failed to download from URL: ${response.status}`);
  }
  const contentLength = response.headers.get("content-length");
  const responseSize = contentLength === null ? NaN : Number(contentLength);
  if (fileSize === null && Number.isSafeInteger(responseSize) && responseSize >= 0) fileSize = responseSize;
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    try { await response.body?.cancel(); } catch { /* source can already be closed */ }
    throw new Error("Remote file size is unavailable; provide an exact size to stream this URL");
  }
  if (fileSize > MAX_UPLOAD_BYTES) {
    try { await response.body?.cancel(); } catch { /* source can already be closed */ }
    throw new Error("Remote file exceeds the 64 MiB upload limit");
  }
  if (Number.isSafeInteger(responseSize) && responseSize !== fileSize) {
    try { await response.body?.cancel(); } catch { /* source can already be closed */ }
    throw new Error("Remote file size does not match the declared size");
  }
  if (!response.body) throw new Error("Remote file response has no body");

  const fileSizeMB = fileSize / 1024 / 1024;

  const { uploadStream, timeoutMs } = makeUploadStream(folder, fileName, fileSize, fileSizeMB);
  void uploadStream.complete.catch(() => {});

  const reader = response.body.getReader();
  let totalBytesRead = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        uploadStream.end();
        break;
      }

      if (totalBytesRead + value.length > fileSize) {
        throw new Error("Remote response exceeds its declared size");
      }

      const canContinueWriting = uploadStream.write(Buffer.from(value));

      if (!canContinueWriting) {
        await new Promise(resolve => {
          uploadStream.once('drain', resolve);
        });
      }

      totalBytesRead += value.length;
    }

    if (totalBytesRead !== fileSize) throw new Error("Remote response does not match its declared size");

    const file = await waitUploadComplete(uploadStream, timeoutMs);


    return {
      name: file.name,
      size: file.size,
      nodeId: file.nodeId,
      downloadId: file.downloadId
    };
  } catch (error) {
    try { await reader.cancel(); } catch { /* source can already be closed */ }
    try { uploadStream.destroy(); } catch { /* stream can already be closed */ }
    logError("mega.files.upload_url_failed", { bytes: totalBytesRead, error: errMsg(error) });
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* reader can already be released */ }
  }
}

// Upload a buffer already in memory (FormData / small content)
async function uploadFromBuffer(env, relativePath, fileData, storage = null) {
  const fullPath = filePath(relativePath);
  const storageInstance = storage || await getClient(env);


  const segments = fullPath.split("/").filter(Boolean);
  if (segments.length > 1) {
    const folderPath = segments.slice(0, -1).join("/");
    await getOrCreateFolder(storageInstance, folderPath);
  }

  const fileName = segments.at(-1);
  const folderPath = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  const folder = folderPath ? await getOrCreateFolder(storageInstance, folderPath) : storageInstance.root;

  const fileSizeMB = fileData.length / 1024 / 1024;
  const { uploadStream, initialChunkSize, timeoutMs } = makeUploadStream(folder, fileName, fileData.length, fileSizeMB);

  const chunkSize = initialChunkSize;
  let offset = 0;

  try {
    while (offset < fileData.length) {
      const chunk = fileData.slice(offset, offset + chunkSize);
      const canContinueWriting = uploadStream.write(chunk);

      if (!canContinueWriting) {
        await new Promise(resolve => {
          uploadStream.once('drain', resolve);
        });
      }

      offset += chunkSize;
    }

    uploadStream.end();

    const file = await waitUploadComplete(uploadStream, timeoutMs);


    return {
      name: file.name,
      size: file.size,
      nodeId: file.nodeId,
      downloadId: file.downloadId
    };
  } catch (error) {
    logError("mega.files.upload_buffer_failed", { path: relativePath, error: errMsg(error) });
    throw error;
  }
}

// Stream a raw client upload without parsing multipart data or copying the
// complete file into Worker memory. The declared byte count is required by
// MEGA before it allocates an encrypted upload slot; the actual stream is
// checked against it before the upload is finalized.
export async function uploadFileStream(env, relativePath, readable, declaredSize, storage = null) {
  const fileSize = Number(declaredSize);
  if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > MAX_UPLOAD_BYTES) {
    throw new Error("Invalid upload size");
  }
  if (!readable || typeof readable.getReader !== "function") {
    throw new Error("Upload body is missing");
  }

  const fullPath = filePath(relativePath);
  const storageInstance = storage || await getClient(env);
  const segments = fullPath.split("/").filter(Boolean);
  const fileName = segments.at(-1);
  const folderPath = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  const folder = folderPath ? await getOrCreateFolder(storageInstance, folderPath) : storageInstance.root;
  const fileSizeMB = fileSize / 1024 / 1024;
  const { uploadStream, timeoutMs } = makeUploadStream(folder, fileName, fileSize, fileSizeMB);
  void uploadStream.complete.catch(() => {});
  const reader = readable.getReader();
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > fileSize || total > MAX_UPLOAD_BYTES) {
        throw new Error("Upload body exceeds its declared size");
      }
      const canContinueWriting = uploadStream.write(Buffer.from(value));
      if (!canContinueWriting) {
        await new Promise((resolve, reject) => {
          uploadStream.once("drain", resolve);
          uploadStream.once("error", reject);
        });
      }
    }
    if (total !== fileSize) {
      throw new Error("Upload body does not match its declared size");
    }
    uploadStream.end();
    const file = await waitUploadComplete(uploadStream, timeoutMs);
    return {
      name: file.name,
      size: file.size,
      nodeId: file.nodeId,
      downloadId: file.downloadId,
    };
  } catch (error) {
    try { await reader.cancel(); } catch { /* client may already be gone */ }
    try { uploadStream.destroy(); } catch { /* stream may already be closed */ }
    logError("mega.files.upload_stream_failed", { bytes: total, error: errMsg(error) });
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* reader can already be released */ }
  }
}

async function writeFile(env, relativePath, content = null, url = null, fileData = null, declaredSize = null) {
  const fullPath = filePath(relativePath);
  const storage = await getClient(env);

  // If file data is provided (FormData upload), stream to MEGA
  if (fileData) {
    return await uploadFromBuffer(env, relativePath, fileData, storage);
  }

  // If URL is provided, use streaming upload from URL
  if (url) {
    return await uploadFromURL(env, relativePath, url, storage, declaredSize);
  }

  // Otherwise, use traditional content upload

  // Decode base64 content if it's a data URL
  let actualContent = content;
  if (typeof content === 'string' && content.startsWith('data:')) {
    const base64Data = content.split(',')[1];
    return uploadFromBuffer(env, relativePath, Buffer.from(base64Data, 'base64'), storage);
  }

  const result = await megaWrite(env, fullPath, actualContent, storage);
  return {
    success: true,
    name: result.name,
    size: result.size,
    nodeId: result.nodeId,
    downloadId: result.downloadId
  };
}

async function deleteFile(env, relativePath) {
  const fullPath = filePath(relativePath);
  const { deleted } = await megaDelete(env, fullPath);
  if (!deleted) return { success: false, error: "File not found" };
  return { success: true };
}

async function renameItem(env, oldPath, newName) {
  const fullPath = filePath(oldPath);
  const storage = await getClient(env);


  const segments = fullPath.split("/").filter(Boolean);
  const oldName = segments.at(-1);
  const parentPath = segments.length > 1 ? segments.slice(0, -1).join("/") : "";

  // Get parent folder
  const parent = parentPath ? await getFolderIfExists(storage, parentPath) : storage.root;

  if (!parent) {
    throw new Error("Parent folder not found");
  }

  // Find the item to rename
  const children = await parent.children;
  const item = children.find(child => child.name === oldName);

  if (!item) {
    throw new Error("Item not found");
  }

  // Rename the item
  if (newName.includes("/") || children.some(child=>child !== item && child.name === newName)) throw new Error("Invalid name");
  filePath(newName);
  await item.rename(newName);

  return { success: true };
}

async function createFolder(env, relativePath) {
  const storage = await getClient(env);
  const fullPath = filePath(relativePath);

  await getOrCreateFolder(storage, fullPath);
  return { success: true };
}

export async function FilesFunction(env, path, method, body) {
  switch (method) {
    case "GET":
      if (path === "" || path === "/") {
        // List root directory
        return await listDirectory(env, "");
      }
      if (path.startsWith("list/")) {
        const relativePath = decodeURIComponent(path.slice("list/".length));
        return await listDirectory(env, relativePath);
      }
      if (path.startsWith("read/")) {
        const relativePath = decodeURIComponent(path.slice("read/".length));
        return await readFile(env, relativePath);
      }
      throw new Error("Invalid GET path");

    case "POST":
      if (path === "upload") {
        // Check if body is FormData (multipart)
        if (body instanceof FormData) {
          const file = body.get('file');
          const relativePath = body.get('relativePath');

          if (!relativePath) {
            throw new Error("relativePath is required");
          }
          if (!file) {
            throw new Error("file is required");
          }

          // Convert file to ArrayBuffer then Buffer
          const arrayBuffer = await (file as File).arrayBuffer();
          const fileData = Buffer.from(arrayBuffer);

          return await writeFile(env, relativePath, null, null, fileData);
        } else {
          // Legacy JSON upload
          const { relativePath, content, url, size } = body;
          if (!relativePath) {
            throw new Error("relativePath is required");
          }
          if (!content && !url) {
            throw new Error("content or url is required");
          }
          return await writeFile(env, relativePath, content, url, null, size);
        }
      }
      if (path === "folder") {
        const { relativePath } = body;
        if (!relativePath) {
          throw new Error("relativePath is required");
        }
        return await createFolder(env, relativePath);
      }
      if (path === "rename") {
        const { oldPath, newName } = body;
        if (!oldPath || !newName) {
          throw new Error("oldPath and newName are required");
        }
        return await renameItem(env, oldPath, newName);
      }
      throw new Error("Invalid POST path");

    case "DELETE":
      if (path.startsWith("delete/")) {
        const relativePath = decodeURIComponent(path.slice("delete/".length));
        return await deleteFile(env, relativePath);
      }
      throw new Error("Invalid DELETE path");

    default:
      throw new Error("Method not allowed");
  }
}

// Stream the authenticated file itself. A public mega.nz link points to a
// web page and cannot be used as a File Provider document.
export async function fileContent(env, relativePath: string, storage = null) {
  let fullPath;
  try {
    fullPath = filePath(relativePath);
  } catch {
    return new Response(null, { status: 400 });
  }
  const file = await megaFindFile(env, fullPath, storage);
  if (!file) return new Response(null,{status:404});
  const headers = {"Content-Type":"application/octet-stream","Cache-Control":"private, no-store","Content-Disposition":"attachment"};
  if (file.size === 0) return new Response(new Uint8Array(), {headers});
  const stream = file.download({forceHttps:true, maxConnections:1});
  const source = stream[Symbol.asyncIterator]();
  return new Response(new ReadableStream({
    async pull(controller) {
      const part = await source.next();
      if (part.done) controller.close();
      else controller.enqueue(new Uint8Array(part.value));
    },
    cancel() { stream.destroy(); }
  }), {headers});
}
