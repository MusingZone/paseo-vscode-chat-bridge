#!/usr/bin/env node
/**
 * Repository privacy & secret scanner (`tools/privacy-scan.mjs`).
 *
 * Scans all repository files (excluding ignored build/dependency directories and
 * git-ignored local notes) for:
 *   1. Hardcoded OS user home paths
 *   2. Cloud-sync workspace directory paths
 *   3. Non-public email addresses (only MusingZone public identity & GitHub noreply allowed)
 *   4. RFC 1918 private IPv4 addresses & internal corporate domains/endpoints
 *   5. Corporate/lab machine hostname patterns
 *   6. Expo push tokens, GitHub PATs, API keys, Bearer tokens, and private keys
 *   7. Private note files (`JOURNAL.md`, `HANDOFF.md`) accidentally tracked in Git
 *
 * Also supports `--denylist <file>` (or `PRIVACY_DENYLIST_FILE`) for local maintainer
 * pre-publish sweeps without embedding private terms in the public repository.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".compiled",
  "dist",
  "coverage",
  ".local-archive",
]);

const IGNORED_ROOT_FILES = new Set([
  ".git",
  "JOURNAL.md",
  "HANDOFF.md",
  ".privacy-denylist",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".zip",
  ".gz",
  ".vsix",
]);

const ALLOWED_EMAILS = new Set([
  "musingzone@gmail.com",
  "223556219+copilot@users.noreply.github.com",
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.test",
]);

/** @type {Array<{ id: string; description: string; regex: RegExp; filter?: (match: string, line: string, relPath: string) => boolean }>} */
const BUILTIN_RULES = [
  {
    id: "windows-user-home-path",
    description: "Hardcoded Windows user profile path (C:\\Users\\...)",
    regex: /[A-Za-z]:\\+Users\\+[^\s"'`<>|*?]+/gi,
  },
  {
    id: "file-uri-user-home-path",
    description: "Hardcoded file:// URI pointing into /Users/...",
    regex: /file:\/\/\/[a-zA-Z]?(?:%3A|:)?\/Users\/[^\s"'`<>)]+/gi,
  },
  {
    id: "posix-user-home-path",
    description: "Hardcoded macOS/Linux user home path (/Users/<name> or /home/<name>)",
    regex: /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/(?!runner\b)[A-Za-z0-9._-]{2,}\//g,
  },
  {
    id: "cloud-sync-path",
    description: "Cloud-synced personal workspace path reference",
    regex: new RegExp("\\bOne" + "Drive(?:\\s*-\\s*[^\\s\"'`\\\\/]+|[\\\\/])", "gi"),
  },
  {
    id: "private-ipv4",
    description: "RFC 1918 private IPv4 address (10.x, 172.16-31.x, 192.168.x)",
    regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  },
  {
    id: "corporate-or-internal-url",
    description: "Internal/intranet URL or custom enterprise endpoint identifier",
    regex: new RegExp(
      "https?:\\/\\/[A-Za-z0-9.-]*\\.(?:corp(?:\\.[A-Za-z0-9.-]+)?|internal|intranet|lan)\\b|\\bcustom" +
        "endpoint\\/[^\\s\"'`]+",
      "gi",
    ),
  },
  {
    id: "machine-asset-hostname",
    description: "Corporate serial asset-tag hostname pattern",
    regex: /(?<!-)\b[A-Z]{3}-\d[A-Z0-9]{8,10}\b(?!-)/g,
  },
  {
    id: "lab-host-pattern",
    description: "Numbered lab host naming pattern (<name>-host-0N)",
    regex: /\b[A-Za-z0-9_]{2,}-host-0\d\b/gi,
  },
  {
    id: "email-address",
    description: "Non-allowlisted email address",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    filter(match, _line, relPath) {
      if (relPath === "package-lock.json") return false;
      const lower = match.toLowerCase();
      if (ALLOWED_EMAILS.has(lower)) return false;
      const domain = lower.split("@")[1] || "";
      if (ALLOWED_EMAIL_DOMAINS.has(domain)) return false;
      return true;
    },
  },
  {
    id: "expo-push-token",
    description: "Literal Expo push token",
    regex: /\b(?:Exponent|Expo)PushToken\[[^\]]+\]/g,
  },
  {
    id: "api-or-scm-secret",
    description: "GitHub PAT, OpenAI/Anthropic/Google API key, AWS key, or PEM private key",
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  },
  {
    id: "private-skill-path-in-code",
    description: "Hardcoded personal skill directory path inside runtime code",
    regex: /[\\/]\.copilot[\\/]skills[\\/][A-Za-z0-9._-]+/gi,
    filter(_match, _line, relPath) {
      return /^(?:client|server|shared|cli)\//.test(relPath);
    },
  },
  {
    id: "non-synthetic-test-uuid",
    description: "Non-synthetic random UUID in test or screenshot fixtures",
    regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    filter(match, _line, relPath) {
      if (!/^(?:tests|cli\/test|tools)\//.test(relPath)) return false;
      const lower = match.toLowerCase();
      // Standard RFC 6455 WebSocket GUID
      if (lower === "258eafa5-e914-47da-95ca-c5ab0dc85b11") return false;
      // Allow clearly synthetic test UUIDs (zero-padded tails, repeated digits, sequential demo hex)
      if (/-(?:0{10}[0-9a-f]{2}|1{12}|2{12}|5{12}|444455556666|aabbccddeeff)$/.test(lower)) return false;
      return true;
    },
  },
];

function collectRepoFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
    if (ent.isDirectory()) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      if (rel === "tests/.compiled") continue;
      collectRepoFiles(full, out);
    } else if (ent.isFile()) {
      if (dir === REPO_ROOT && IGNORED_ROOT_FILES.has(ent.name)) continue;
      out.push({ full, rel });
    }
  }
  return out;
}

function loadExtraRules(argv) {
  let denylistPath = process.env.PRIVACY_DENYLIST_FILE || "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--denylist" && argv[i + 1]) {
      denylistPath = argv[i + 1];
      i += 1;
    }
  }
  if (!denylistPath) {
    const defaultLocal = path.join(REPO_ROOT, ".privacy-denylist");
    if (fs.existsSync(defaultLocal)) {
      denylistPath = defaultLocal;
    }
  }
  if (!denylistPath) return [];
  const resolved = path.resolve(denylistPath);
  const rawLines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
  const extra = [];
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("re:")) {
      extra.push({
        id: "extra-regex",
        description: `Custom regex (${line.slice(3)})`,
        regex: new RegExp(line.slice(3), "gi"),
      });
    } else {
      const escaped = line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      extra.push({
        id: "extra-term",
        description: "Custom denylist term",
        regex: new RegExp(escaped, "gi"),
      });
    }
  }
  return extra;
}

function checkGitTrackedPrivateFiles() {
  const gitDir = path.join(REPO_ROOT, ".git");
  if (!fs.existsSync(gitDir)) return [];
  try {
    const stdout = execFileSync("git", ["-c", "safe.directory=*", "ls-files"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const tracked = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const violations = [];
    for (const file of tracked) {
      const base = path.posix.basename(file);
      if (
        IGNORED_ROOT_FILES.has(base) ||
        file.startsWith(".local-archive/") ||
        file.startsWith("tests/.compiled/") ||
        file.startsWith("node_modules/")
      ) {
        violations.push({
          rel: file,
          line: 0,
          ruleId: "git-tracked-private-file",
          match: file,
          snippet: `Forbidden file is tracked by git: ${file}`,
        });
      }
    }
    return violations;
  } catch {
    return [];
  }
}

const argv = process.argv.slice(2);
const jsonMode = argv.includes("--json");
const selfPathRel = "tools/privacy-scan.mjs";
const extraRules = loadExtraRules(argv);
const allRules = [...BUILTIN_RULES, ...extraRules];

const files = collectRepoFiles(REPO_ROOT);
const findings = [...checkGitTrackedPrivateFiles()];
let scannedTextFiles = 0;
let skippedBinaryFiles = 0;

for (const { full, rel } of files) {
  const ext = path.extname(rel).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    skippedBinaryFiles += 1;
    continue;
  }
  scannedTextFiles += 1;
  const content = fs.readFileSync(full, "utf8");
  const lines = content.split(/\r?\n/);

  lines.forEach((line, idx) => {
    for (const rule of allRules) {
      // Skip matching builtin regex source lines inside privacy-scan.mjs itself,
      // while still running custom --denylist rules against every file including this one.
      if (rel === selfPathRel && BUILTIN_RULES.includes(rule)) continue;
      if (rel === "package-lock.json" && /^\s*"(?:integrity|resolved)"\s*:/.test(line) && extraRules.includes(rule)) continue;
      rule.regex.lastIndex = 0;
      for (const m of line.matchAll(rule.regex)) {
        const matchText = m[0];
        if (rule.filter && !rule.filter(matchText, line, rel)) continue;
        findings.push({
          rel,
          line: idx + 1,
          ruleId: rule.id,
          match: matchText,
          snippet: line.trim().slice(0, 140),
        });
      }
    }
  });
}

const summary = {
  ok: findings.length === 0,
  scannedTextFiles,
  skippedBinaryFiles,
  builtinRuleCount: BUILTIN_RULES.length,
  extraRuleCount: extraRules.length,
  builtinRules: BUILTIN_RULES.map((r) => ({ id: r.id, description: r.description })),
  findingCount: findings.length,
  findings,
};

if (jsonMode) {
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
} else if (findings.length === 0) {
  process.stdout.write(
    `PASS  privacy-scan: 0 findings across ${scannedTextFiles} text files (${BUILTIN_RULES.length} built-in rules` +
      (extraRules.length > 0 ? ` + ${extraRules.length} custom denylist rules` : "") +
      `, ${skippedBinaryFiles} binary files skipped).\n`,
  );
} else {
  process.stderr.write(`FAIL  privacy-scan: ${findings.length} finding(s) detected:\n`);
  for (const f of findings) {
    process.stderr.write(`  [${f.ruleId}] ${f.rel}:${f.line} -> ${f.match}\n    ${f.snippet}\n`);
  }
}

process.exit(findings.length === 0 ? 0 : 1);
