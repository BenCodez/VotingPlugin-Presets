#!/usr/bin/env node
/**
 * Generate VoteSite/Reward presets from a GitHub issue form body.
 *
 * This script is intended to run inside GitHub Actions.
 *
 * It:
 * - Parses issue form markdown body into fields
 * - Validates the fields and checks for existing presets
 * - Creates preset files under presets/
 *
 * Inputs are passed through env vars by the workflow.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * @param {string} s
 * @returns {string}
 */
function normDomain(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
}

function validateDomain(value, field) {
  const domain = normDomain(value);
  const hostname = domain.replace(/\.$/, "");
  const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (hostname.length > 253 || !hostname.split(".").every((label) => validLabel.test(label))) {
    throw new Error(`${field} must contain a valid hostname: ${JSON.stringify(value)}`);
  }
  return domain;
}

/**
 * Parses GitHub Issue Form markdown (### Field\nvalue) into a map.
 *
 * @param {string} body
 * @returns {Record<string,string>}
 */
function parseIssueForm(body) {
  const text = String(body || "");
  const lines = text.split(/\r?\n/);

  /** @type {Record<string,string>} */
  const out = {};
  let curKey = null;
  let buf = [];

  function flush() {
    if (curKey != null) {
      out[curKey] = buf.join("\n").trim();
    }
    curKey = null;
    buf = [];
  }

  for (const ln of lines) {
    const m = ln.match(/^###\s+(.*)\s*$/);
    if (m) {
      flush();
      curKey = m[1].trim();
      continue;
    }
    if (curKey != null) buf.push(ln);
  }
  flush();

  // GitHub issue forms sometimes include "No response" for empty fields.
  for (const k of Object.keys(out)) {
    const value = out[k].toLowerCase();
    if (value === "no response" || value === "_no response_") out[k] = "";
  }
  return out;
}

/**
 * Writes a file if it does not already exist.
 * @param {string} p
 * @param {string} content
 */
function writeFile(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, { encoding: "utf8", flag: "wx" });
}

function checkOutputPaths(...paths) {
  for (const outputPath of paths) {
    if (fs.existsSync(outputPath)) throw new Error(`Preset file already exists: ${outputPath}`);
  }
}

function domainMatchKey(domain) {
  return normDomain(domain).replace(/\.$/, "");
}

function checkDuplicatePresets(repoRoot, presetId, domains = new Map()) {
  const voteSitesDir = path.join(repoRoot, "presets", "votesites");

  // Use the same ID scope as the registry index, including bundles.
  for (const [directory, suffix] of [["presets", ".meta.json"], ["bundles", ".bundle.json"]]) {
    const root = path.join(repoRoot, directory);
    if (!fs.existsSync(root)) continue;

    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const file = path.join(entry.parentPath, entry.name);
      const existing = JSON.parse(fs.readFileSync(file, "utf8"));
      if (existing.id === presetId) {
        throw new Error(`Duplicate preset ID: ${presetId} (${path.relative(repoRoot, file)})`);
      }

      if (!domains.size || !file.startsWith(voteSitesDir + path.sep) || !Array.isArray(existing.match?.domains)) continue;
      for (const alias of existing.match.domains) {
        if (typeof alias !== "string") continue;
        const domain = domains.get(domainMatchKey(alias));
        if (domain) throw new Error(`Domain ${domain} is already used by ${existing.id}`);
      }
    }
  }
}

function optionalBoolean(value, field) {
  const normalized = value.toLowerCase();
  if (normalized && normalized !== "true" && normalized !== "false") {
    throw new Error(`${field} must be true or false`);
  }
  return normalized;
}

function main() {
  const issueNumber = process.env.ISSUE_NUMBER;
  const issueTitle = process.env.ISSUE_TITLE || "";
  const issueBody = process.env.ISSUE_BODY || "";
  const repoRoot = process.cwd();

  if (!issueNumber) {
    throw new Error("Missing ISSUE_NUMBER env var");
  }

  const fields = parseIssueForm(issueBody);

  // Detect type by labels passed in (workflow sets PRESET_KIND), or infer from title.
  const kind = process.env.PRESET_KIND || (issueTitle.toLowerCase().includes("reward") ? "reward" : "votesite");

  if (kind === "votesite") {
    const domainInput = fields["Domain (no protocol)"];
    const extraDomainsRaw = fields["Extra domains (comma separated)"] || "";
    const presetId = (fields["Preset ID"] || "").trim();
    const siteKey = (fields["VoteSite key (siteKey)"] || "").trim();
    const displayName = (fields["Display name (displayName)"] || "").trim();
    const serviceSite = (fields["ServiceSite (required)"] || "").trim();
    const voteUrlDefault = (fields["Default VoteURL placeholder"] || "").trim() || "VOTEURL";

    const voteDelay = (fields["VoteDelay (optional)"] || "").trim();
    const waitUntil = optionalBoolean(fields["WaitUntilVoteDelay (optional)"] || "", "WaitUntilVoteDelay");
    const daily = optionalBoolean(fields["VoteDelayDaily (optional)"] || "", "VoteDelayDaily");
    const dailyHour = (fields["VoteDelayDailyHour (optional)"] || "").trim();

    if (!domainInput) throw new Error("Domain is required");
    if (!presetId.startsWith("votesite:")) throw new Error("Preset ID must start with votesite:");
    if (!siteKey) throw new Error("siteKey is required");
    if (!displayName) throw new Error("displayName is required");
    if (!serviceSite) throw new Error("serviceSite is required");

    if (dailyHour && (!/^\d+$/.test(dailyHour) || Number(dailyHour) > 23)) {
      throw new Error("VoteDelayDailyHour must be a whole number from 0 to 23");
    }
    if (daily === "false" && dailyHour) throw new Error("VoteDelayDailyHour cannot be set when VoteDelayDaily is false");

    const domain = validateDomain(domainInput, "Domain");
    const domains = new Map([[domainMatchKey(domain), domain]]);
    for (const alias of extraDomainsRaw.split(",")) {
      if (!alias.trim()) continue;
      const normalized = validateDomain(alias, "Extra domains");
      const key = domainMatchKey(normalized);
      if (!domains.has(key)) domains.set(key, normalized);
    }
    const slug = domain.replaceAll(".", "_");

    const metaPath = path.join(repoRoot, "presets", "votesites", `${slug}.meta.json`);
    checkOutputPaths(metaPath);
    checkDuplicatePresets(repoRoot, presetId, domains);
    const meta = {
      schemaVersion: 1,
      id: presetId,
      display: {
        name: `${displayName} (generic)`,
        description: `Generic ${displayName} VoteSite preset.`
      },
      match: {
        domains: Array.from(domains.values()),
        keywords: [siteKey.toLowerCase(), displayName.toLowerCase()]
      },
      placeholders: {
        siteKey: { type: "string", label: "VoteSite key", default: siteKey },
        displayName: { type: "string", label: "VoteSite display name", default: displayName },
        serviceSite: { type: "string", label: "ServiceSite", default: serviceSite },
        voteURL: { type: "string", label: "Vote URL", default: voteUrlDefault },

        voteDelay: { type: "string", label: "VoteDelay (blank = omit)", default: voteDelay },
        waitUntilVoteDelay: { type: "string", label: "WaitUntilVoteDelay (true/false, blank = omit)", default: waitUntil },
        voteDelayDaily: { type: "string", label: "VoteDelayDaily (true/false, blank = omit)", default: daily },
        voteDelayDailyHour: { type: "string", label: "VoteDelayDailyHour (0–23, blank = omit)", default: dailyHour }
      },
      fragments: [
        { path: "presets/votesites/generic.votesites.yml", mergeInto: "VoteSites" }
      ],
      verified: false
    };

    writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n");
  } else {
    // reward
    const presetId = (fields["Preset ID"] || "").trim();
    const displayName = (fields["Display name"] || "").trim();
    const rewardType = (fields["Reward type"] || "").trim().toLowerCase();
    const lines = (fields["Default lines (one per line)"] || "").trim();

    if (!presetId.startsWith("reward:")) throw new Error("Preset ID must start with reward:");
    if (!displayName) throw new Error("display name is required");
    if (rewardType !== "commands" && rewardType !== "messages") throw new Error("Reward type must be commands or messages");
    if (!lines) throw new Error("Default lines required");

    const slug = presetId.replaceAll(":", "_").replaceAll("/", "_");
    const metaPath = path.join(repoRoot, "presets", "rewards", `${slug}.meta.json`);
    const ymlPath = path.join(repoRoot, "presets", "rewards", `${slug}.rewardblock.yml`);
    checkOutputPaths(metaPath, ymlPath);
    checkDuplicatePresets(repoRoot, presetId);

    const placeholderKey = rewardType === "commands" ? "commands" : "messages";
    const blockKey = rewardType === "commands" ? "commandsBlock" : "messagesBlock";
    const headerKey = rewardType === "commands" ? "Commands" : "Messages";

    const meta = {
      schemaVersion: 1,
      id: presetId,
      display: { name: displayName, description: `Inline Reward (${rewardType}) merged into VoteSites.<siteKey>.Rewards.` },
      match: { keywords: ["reward", "inline", rewardType] },
      placeholders: {
        [placeholderKey]: { type: "string", label: `${headerKey} (one per line)`, default: lines }
      },
      fragments: [
        { path: `presets/rewards/${path.basename(ymlPath)}`, mergeInto: "VoteSites.<siteKey>.Rewards" }
      ],
      verified: false
    };

    const yml = `${headerKey}:\n<${blockKey}>\n`;

    writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n");
    writeFile(ymlPath, yml);
  }

}

main();
