import fs from "node:fs/promises";

const apiBase = (process.env.NEXUSMODS_API_BASE || "https://api.nexusmods.com/v3").trim().replace(/\/+$/, "");
const USER_AGENT = "PartySignals release uploader";

const apiKey = readEnv("NEXUSMODS_API_KEY");
const pageCopyPath = readEnv("NEXUS_PAGE_COPY_PATH");
const changelogPath = readEnv("NEXUS_CHANGELOG_PATH", false);
const gameDomain = readEnv("NEXUS_GAME_DOMAIN", false) || "slaythespire2";
const gameScopedModId = readEnv("NEXUS_MOD_ID");
const releaseVersion = readEnv("NEXUS_RELEASE_VERSION", false);
const savePage = readBool("NEXUS_PAGE_SAVE", false);
const syncChangelog = readBool("NEXUS_SYNC_CHANGELOG", true);

const pageCopy = await fs.readFile(pageCopyPath, "utf8");
const shortDescription = extractFencedSection(pageCopy, "Short Description", "text");
const fullDescription = extractFencedSection(pageCopy, "Full Description", "bbcode");

if (!shortDescription || !fullDescription) {
  throw new Error(`Could not read short and full descriptions from ${pageCopyPath}`);
}

let changelogLines = [];
if (syncChangelog) {
  if (!releaseVersion) {
    throw new Error("NEXUS_RELEASE_VERSION is required when Nexus changelog sync is enabled.");
  }

  if (!changelogPath) {
    throw new Error("NEXUS_CHANGELOG_PATH is required when Nexus changelog sync is enabled.");
  }

  const changelog = await fs.readFile(changelogPath, "utf8");
  const section = extractMarkdownVersionSection(changelog, releaseVersion);
  if (!section) {
    throw new Error(`Could not read CHANGELOG.md section for ${releaseVersion}.`);
  }

  changelogLines = section
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

const modResp = await apiFetch(`/games/${encodeURIComponent(gameDomain)}/mods/${encodeURIComponent(gameScopedModId)}`);
const mod = modResp.json?.data;
if (!mod?.id) {
  throw new Error(`Could not resolve Nexus v3 mod ID for ${gameDomain}/mods/${gameScopedModId}.`);
}

const v3ModId = String(mod.id);
const existingDescription = normalizeLineEndings(mod.description || "");
const targetDescription = normalizeLineEndings(fullDescription);
const descriptionChanged = existingDescription !== targetDescription;

let existingChangelogEntries = [];
let missingChangelogLines = [];
if (syncChangelog) {
  existingChangelogEntries = await getExistingChangelogEntriesForVersion(v3ModId, releaseVersion);
  const existingSet = new Set(existingChangelogEntries.map(normalizeChangelogLine));
  missingChangelogLines = changelogLines.filter((line) => !existingSet.has(normalizeChangelogLine(line)));
}

console.log(`Nexus v3 mod page preview (${gameDomain}/mods/${gameScopedModId}, v3 id=${v3ModId}):`);
console.log(`- Current mod version: ${mod.version}`);
console.log(`- Short description (${shortDescription.length} chars): ${shortDescription}`);
console.log(`- Full description: ${descriptionChanged ? "will be updated" : "already matches"} (${targetDescription.length} chars)`);
if (syncChangelog) {
  console.log(`- Changelog ${releaseVersion}: ${existingChangelogEntries.length} existing entries, ${missingChangelogLines.length} new entries to add`);
  for (const line of missingChangelogLines) {
    console.log(`    + ${line}`);
  }
}

if (!savePage) {
  console.log("Preview only (NEXUS_PAGE_SAVE is false). No Nexus changes were submitted.");
  process.exit(0);
}

await apiFetch(`/mods/${encodeURIComponent(v3ModId)}`, {
  method: "PATCH",
  body: JSON.stringify({
    summary: shortDescription,
    description: fullDescription,
  }),
});
console.log(`Updated Nexus mod ${v3ModId} summary and description via v3 PATCH /mods/${v3ModId}.`);

if (syncChangelog && missingChangelogLines.length > 0) {
  await apiFetch(`/mods/${encodeURIComponent(v3ModId)}/changelogs`, {
    method: "POST",
    body: JSON.stringify({
      version: releaseVersion,
      changelog: missingChangelogLines.join("\n"),
    }),
  });
  console.log(`Added ${missingChangelogLines.length} changelog entries for ${releaseVersion} via v3 POST /mods/${v3ModId}/changelogs.`);
}
else if (syncChangelog) {
  console.log(`Changelog ${releaseVersion} is already up to date on Nexus.`);
}

const verifiedMod = (await apiFetch(`/games/${encodeURIComponent(gameDomain)}/mods/${encodeURIComponent(gameScopedModId)}`)).json?.data;
if (!verifiedMod) {
  throw new Error("Could not re-fetch mod after updating description.");
}

const verifiedDescription = normalizeLineEndings(verifiedMod.description || "");
if (!verifiedDescription.includes(releaseVersion)) {
  throw new Error(`Updated mod description on Nexus does not contain expected release version ${releaseVersion}.`);
}

if (syncChangelog) {
  const afterEntries = await getExistingChangelogEntriesForVersion(v3ModId, releaseVersion);
  const afterSet = new Set(afterEntries.map(normalizeChangelogLine));
  const stillMissing = changelogLines.filter((line) => !afterSet.has(normalizeChangelogLine(line)));
  if (stillMissing.length > 0) {
    throw new Error(`Nexus changelog ${releaseVersion} is still missing ${stillMissing.length} entries after POST.`);
  }
}

console.log(`Verified Nexus v3 mod page and changelog update for Party Signals ${releaseVersion}.`);

function readEnv(name, required = true) {
  const value = process.env[name];
  if (required && (!value || !value.trim())) {
    throw new Error(`${name} is required.`);
  }

  return value ? value.trim() : "";
}

function readBool(name, defaultValue) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    return defaultValue;
  }

  return ["1", "true", "yes", "y"].includes(value.trim().toLowerCase());
}

function normalizeLineEndings(text) {
  return String(text || "").replace(/\r\n/g, "\n").trim();
}

function normalizeChangelogLine(line) {
  return String(line || "")
    .replace(/^[-*]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractFencedSection(markdown, heading, language) {
  const escapedHeading = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedLanguage = language.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = markdown.match(new RegExp(`##\\s+${escapedHeading}\\s+\`\`\`${escapedLanguage}\\s*([\\s\\S]*?)\\r?\\n\`\`\``, "i"));
  return match ? match[1].trim() : "";
}

function extractMarkdownVersionSection(markdown, version) {
  const escapedVersion = version.trim().replace(/^v/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = markdown.match(new RegExp(`^##\\s+v?${escapedVersion}\\s*\\r?\\n(?<body>[\\s\\S]*?)(?=^##\\s+|$(?![\\s\\S]))`, "m"));
  return match?.groups?.body?.trim() || "";
}

async function apiFetch(route, options = {}) {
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
  if (!response.ok) {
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

async function getExistingChangelogEntriesForVersion(v3ModId, version) {
  let page = 1;
  while (page <= 10) {
    const resp = await apiFetch(`/mods/${encodeURIComponent(v3ModId)}/changelogs?page=${page}&page_size=100`);
    const items = Array.isArray(resp.json?.data) ? resp.json.data : [];
    const match = items.find((item) => String(item.version || "").trim() === version.trim());
    if (match) {
      return Array.isArray(match.entries) ? match.entries.map(String) : [];
    }

    const totalPages = Number(resp.json?.meta?.total_pages || 1);
    if (page >= totalPages || items.length === 0) {
      break;
    }

    page += 1;
  }

  return [];
}
