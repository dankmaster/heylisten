import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";

const apiBase = (process.env.NEXUSMODS_API_BASE || "https://api.nexusmods.com/v3").trim().replace(/\/+$/, "");
const SINGLE_PART_MAX_BYTES = 100 * 1024 * 1024;
const USER_AGENT = "PartySignals release uploader";

function readEnv(name, required = true) {
  const value = (process.env[name] || "").trim();
  if (required && !value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function readBool(name, defaultValue) {
  const value = (process.env[name] || "").trim().toLowerCase();
  if (!value) {
    return defaultValue;
  }

  if (["1", "true", "yes"].includes(value)) {
    return true;
  }

  if (["0", "false", "no"].includes(value)) {
    return false;
  }

  throw new Error(`${name} must be true or false.`);
}

async function apiFetch(apiKey, route, options = {}) {
  const method = options.method || "GET";
  const headers = {
    Accept: "application/json",
    apikey: apiKey,
    "User-Agent": USER_AGENT,
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };

  const response = await fetch(`${apiBase}${route}`, {
    method,
    headers,
    body: options.body,
  });

  const text = await response.text();
  if (!response.ok && !options.allowStatuses?.includes(response.status)) {
    throw new Error(`${method} ${route} failed: ${response.status} ${text}`);
  }

  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    }
    catch {
      json = null;
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    text,
    json,
  };
}

function buildCompleteMultipartXml(parts) {
  const partXml = parts
    .map((part) => [
      "  <Part>",
      `    <PartNumber>${part.partNumber}</PartNumber>`,
      `    <ETag>${part.etag}</ETag>`,
      "  </Part>",
    ].join("\n"))
    .join("\n");

  return `<CompleteMultipartUpload>\n${partXml}\n</CompleteMultipartUpload>`;
}

async function uploadSinglePart(apiKey, filename, size) {
  const archiveName = path.basename(filename);
  const fileBuffer = await readFile(filename);
  const md5Bytes = createHash("md5").update(fileBuffer).digest();
  const md5Hex = md5Bytes.toString("hex");
  const md5Base64 = md5Bytes.toString("base64");

  console.log(`Requesting Nexus v3 single-part upload for ${archiveName} (${size} bytes, md5=${md5Hex})`);
  const createResp = await apiFetch(apiKey, "/uploads", {
    method: "POST",
    body: JSON.stringify({
      filename: archiveName,
      size_bytes: size,
      md5: md5Hex,
    }),
  });

  const uploadId = createResp.json?.data?.id;
  const presignedUrl = createResp.json?.data?.presigned_url;
  if (!uploadId || !presignedUrl) {
    throw new Error(`Nexus /uploads response missing id or presigned_url: ${createResp.text}`);
  }

  console.log(`Uploading archive to presigned URL for upload ${uploadId}`);
  const putResp = await fetch(presignedUrl, {
    method: "PUT",
    headers: {
      "Content-Disposition": `attachment; filename="${archiveName}"`,
      "Content-MD5": md5Base64,
      "Content-Length": String(fileBuffer.length),
    },
    body: fileBuffer,
  });

  if (!putResp.ok) {
    throw new Error(`Single-part upload PUT failed: ${putResp.status} ${await putResp.text()}`);
  }

  return uploadId;
}

async function uploadPart(fileHandle, url, partNumber, totalParts, partSizeBytes) {
  const buffer = Buffer.alloc(partSizeBytes);
  const offset = (partNumber - 1) * partSizeBytes;
  const { bytesRead } = await fileHandle.read(buffer, 0, partSizeBytes, offset);
  const body = bytesRead === partSizeBytes ? buffer : buffer.subarray(0, bytesRead);

  console.log(`Uploading part ${partNumber}/${totalParts} (${bytesRead} bytes)`);
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytesRead),
    },
    body,
  });

  if (!response.ok) {
    throw new Error(`Part ${partNumber} upload failed: ${response.status} ${await response.text()}`);
  }

  const etag = response.headers.get("ETag");
  if (!etag) {
    throw new Error(`Part ${partNumber} upload did not return an ETag.`);
  }

  return {
    partNumber,
    etag: etag.replaceAll('"', ""),
  };
}

async function uploadMultipart(apiKey, filename, size) {
  const archiveName = path.basename(filename);
  console.log(`Requesting Nexus v3 multipart upload for ${archiveName} (${size} bytes)`);
  const multipartResp = await apiFetch(apiKey, "/uploads/multipart", {
    method: "POST",
    body: JSON.stringify({
      filename: archiveName,
      size_bytes: size,
    }),
  });

  const data = multipartResp.json?.data;
  const uploadId = data?.id;
  const partUrls = data?.part_presigned_urls;
  const partSizeBytes = Number(data?.part_size_bytes);
  const completeUrl = data?.complete_presigned_url;

  console.log(`Created multipart upload: ${uploadId} (${partUrls.length} parts)`);
  const fileHandle = await open(filename, "r");
  const parts = [];
  try {
    for (let index = 0; index < partUrls.length; index += 1) {
      parts.push(await uploadPart(fileHandle, partUrls[index], index + 1, partUrls.length, partSizeBytes));
    }
  }
  finally {
    await fileHandle.close();
  }

  const completeResp = await fetch(completeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/xml" },
    body: buildCompleteMultipartXml(parts),
  });
  if (!completeResp.ok) {
    throw new Error(`Completing multipart upload failed: ${completeResp.status} ${await completeResp.text()}`);
  }

  return uploadId;
}

async function waitForUpload(apiKey, uploadId) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await apiFetch(apiKey, `/uploads/${encodeURIComponent(uploadId)}`, { method: "GET" });
    const state = response.json?.data?.state;
    console.log(`Polling upload ${uploadId}: state = ${state}`);
    if (state === "available") {
      return response.json.data;
    }

    const delayMs = Math.min(2000 * (1.5 ** attempt), 30000);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  throw new Error(`Upload processing timed out: ${uploadId}`);
}

async function waitForModFileVersion(apiKey, versionUid) {
  let latest = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await apiFetch(apiKey, `/mod-file-versions/${encodeURIComponent(versionUid)}`, {
      method: "GET",
      allowStatuses: [404],
    });
    if (response.ok && response.json?.data) {
      latest = response.json.data;
      if (latest.security_scan_status && latest.security_scan_status !== "pending") {
        return latest;
      }
      console.log(`Mod file version ${versionUid} scan status: ${latest.security_scan_status} (attempt ${attempt + 1}/8)`);
    }

    if (attempt < 7) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
  }

  return latest;
}

async function verifyV3DownloadLink(apiKey, gameDomain, fileId) {
  if (!gameDomain || !fileId) {
    return;
  }

  const route = `/games/${encodeURIComponent(gameDomain)}/mod-file-versions/${encodeURIComponent(fileId)}/download-link`;
  const response = await apiFetch(apiKey, route, {
    method: "GET",
    allowStatuses: [403, 404],
  });

  if (response.ok) {
    const links = response.json?.data;
    if (Array.isArray(links) && links.length > 0) {
      console.log(`Verified Nexus v3 download link for file ${fileId} (${links.length} CDN mirrors).`);
      return;
    }
  }

  if (response.status === 403) {
    console.log(`Skipped direct v3 CDN download-link fetch for file ${fileId} (account is not Nexus Premium; v3 metadata checks are authoritative).`);
    return;
  }

  console.log(`Nexus v3 download-link endpoint returned HTTP ${response.status} for file ${fileId}: ${response.text}`);
}

async function main() {
  const apiKey = readEnv("NEXUSMODS_API_KEY");
  const modFileId = readEnv("NEXUS_FILE_GROUP_ID");
  const filename = readEnv("NEXUS_UPLOAD_FILENAME");
  const version = readEnv("NEXUS_UPLOAD_VERSION");
  const displayName = readEnv("NEXUS_UPLOAD_DISPLAY_NAME", false) || path.basename(filename);
  const description = readEnv("NEXUS_UPLOAD_DESCRIPTION", false) || undefined;
  const fileCategory = readEnv("NEXUS_UPLOAD_FILE_CATEGORY", false) || "main";
  const archiveExistingFile = readBool("NEXUS_ARCHIVE_EXISTING_FILE", false);
  const primaryModManagerDownload = readBool("NEXUS_PRIMARY_MOD_MANAGER_DOWNLOAD", fileCategory === "main");
  const allowModManagerDownload = readBool("NEXUS_ALLOW_MOD_MANAGER_DOWNLOAD", true);
  const showRequirementsPopUp = readBool("NEXUS_SHOW_REQUIREMENTS_POP_UP", false);
  const updateModVersion = readBool("NEXUS_UPDATE_MOD_VERSION", fileCategory === "main");
  const verifyModManagerDownloadLink = readBool("NEXUS_VERIFY_MOD_MANAGER_DOWNLOAD", allowModManagerDownload);
  const gameDomain = readEnv("NEXUS_GAME_DOMAIN", false) || "slaythespire2";
  const modId = readEnv("NEXUS_MOD_ID", false);

  const { size } = await stat(filename);
  const uploadId = size <= SINGLE_PART_MAX_BYTES
    ? await uploadSinglePart(apiKey, filename, size)
    : await uploadMultipart(apiKey, filename, size);

  const finaliseResp = await apiFetch(apiKey, `/uploads/${encodeURIComponent(uploadId)}/finalise`, { method: "POST" });
  console.log(`Finalised upload: ${finaliseResp.json?.data?.id} (state: ${finaliseResp.json?.data?.state})`);
  await waitForUpload(apiKey, uploadId);

  const createPayload = {
    upload_id: uploadId,
    name: displayName,
    description,
    version,
    file_category: fileCategory,
    archive_existing_file: archiveExistingFile,
    primary_mod_manager_download: primaryModManagerDownload,
    allow_mod_manager_download: allowModManagerDownload,
    show_requirements_pop_up: showRequirementsPopUp,
    update_mod_version: updateModVersion,
  };

  const createResp = await apiFetch(apiKey, `/mod-files/${encodeURIComponent(modFileId)}/versions`, {
    method: "POST",
    body: JSON.stringify(createPayload),
  });

  const versionUid = createResp.json?.data?.version?.id;
  if (!versionUid) {
    throw new Error(`Nexus v3 createModFileVersion did not return version.id: ${createResp.text}`);
  }

  console.log(`Created Nexus v3 mod file version: ${versionUid} (mod_file=${modFileId}, position=${createResp.json?.data?.version?.position})`);

  const versionDetail = await waitForModFileVersion(apiKey, versionUid);
  if (!versionDetail) {
    throw new Error(`Mod file version ${versionUid} was created, but v3 metadata lookup failed. Inspect before retrying.`);
  }

  const fileId = versionDetail.game_scoped_id;
  console.log(`file_id=${fileId}`);
  console.log(`file_uid=${versionUid}`);
  console.log(`Nexus v3 file verification:`);
  console.log(`- Name: ${versionDetail.name}`);
  console.log(`- Version: ${versionDetail.version}`);
  console.log(`- Category: ${versionDetail.category}`);
  console.log(`- supports_mod_managers: ${versionDetail.supports_mod_managers}`);
  console.log(`- is_primary: ${versionDetail.is_primary}`);
  console.log(`- security_scan_status: ${versionDetail.security_scan_status}`);

  const mismatches = [];
  if (versionDetail.name !== displayName) mismatches.push(`name (${versionDetail.name} != ${displayName})`);
  if (versionDetail.version !== version) mismatches.push(`version (${versionDetail.version} != ${version})`);
  if (description && (versionDetail.description || "").trim() !== description.trim()) {
    mismatches.push("description");
  }
  if (Boolean(versionDetail.supports_mod_managers) !== allowModManagerDownload) {
    mismatches.push(`supports_mod_managers (${versionDetail.supports_mod_managers} != ${allowModManagerDownload})`);
  }
  if (primaryModManagerDownload && !versionDetail.is_primary) {
    mismatches.push("is_primary (expected true)");
  }
  if (versionDetail.security_scan_status === "quarantined") {
    mismatches.push("security_scan_status (quarantined)");
  }

  if (mismatches.length > 0) {
    throw new Error(`File ${fileId} (${versionUid}) was created, but v3 verification found mismatches: ${mismatches.join(", ")}. Repair the existing file instead of uploading again.`);
  }

  if (modId) {
    const modResp = await apiFetch(apiKey, `/games/${encodeURIComponent(gameDomain)}/mods/${encodeURIComponent(modId)}`, {
      method: "GET",
    });
    const modData = modResp.json?.data;
    if (modData) {
      console.log(`Verified mod ${modData.game_scoped_id} (v3 id=${modData.id}): version=${modData.version}, main_file_version=${modData.main_file_version?.id || "none"}`);
    }
  }

  if (verifyModManagerDownloadLink && versionDetail.security_scan_status === "cleared") {
    await verifyV3DownloadLink(apiKey, gameDomain, fileId);
  }
  else if (versionDetail.security_scan_status === "pending") {
    console.log(`File ${fileId} is still awaiting Nexus security scan; metadata and mod-manager flags are verified.`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
