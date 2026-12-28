#!/usr/bin/env node
/**
 * Renders real React Native Paseo plugin components (`VscodeChatsShell` and children)
 * against 100% synthetic demo RPC payloads via `tests/mock-env.mjs` + `react-test-renderer`,
 * maps the live React Native Flexbox tree to HTML/CSS inside a mock phone frame,
 * and captures uniform 2x Retina PNG screenshots (`840x1800`) via headless Chrome/Edge.
 * Default output includes both Chinese (`*.png`) and English (`*.en.png`) renders;
 * English rendering fails closed if any visible Chinese text remains untranslated.
 *
 * Usage:
 *   npm run screenshots
 *   npm run screenshots -- --locale=en
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { resolveDevPaths } from "./dev-toolchain.mjs";
import {
  buildScreenshotInputLayoutCss,
  findUnlocalizedScreenshotText,
  localizeScreenshotText,
} from "./screenshot-localization.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPILED_DIR = resolveDevPaths().compiledDir;
const COMPILED_SHELL = pathToFileURL(
  path.join(COMPILED_DIR, "client", "workspace-shell.js"),
).href;
const COMPILED_NEW_CHAT = pathToFileURL(
  path.join(COMPILED_DIR, "client", "new-chat-modal.js"),
).href;
const COMPILED_DRAFT_STORE = pathToFileURL(
  path.join(COMPILED_DIR, "client", "chat-draft-store.js"),
).href;
const COMPILED_AUTO_TASKS = pathToFileURL(
  path.join(COMPILED_DIR, "client", "auto-tasks.js"),
).href;
const COMPILED_AUTO_TASKS_SERVER = pathToFileURL(
  path.join(COMPILED_DIR, "server", "auto-tasks.js"),
).href;

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { VscodeChatsShell, resetShellNavigationStateForTests } = await import(COMPILED_SHELL);
const { clearMemoryComposeDraft } = await import(COMPILED_NEW_CHAT);
const { clearAllMemoryChatDrafts, clearComposeDraftStore } = await import(COMPILED_DRAFT_STORE);
const { AutoTasksView } = await import(COMPILED_AUTO_TASKS);
const { projectAutoTasksSnapshot } = await import(COMPILED_AUTO_TASKS_SERVER);

const DARK_THEME = {
  colors: {
    surface0: "#111318",
    surface1: "#1a1d24",
    surface2: "#242834",
    border: "#343a49",
    foreground: "#eef2f8",
    foregroundMuted: "#9aa3b2",
    accent: "#4c8dff",
    accentForeground: "#ffffff",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
};

const LIGHT_THEME = {
  colors: {
    surface0: "#f6f7f9",
    surface1: "#ffffff",
    surface2: "#eef1f5",
    border: "#d8dde5",
    foreground: "#172033",
    foregroundMuted: "#667085",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16803a",
    statusWarning: "#b26a00",
    statusDanger: "#c42b2b",
  },
};

// Crisp 24x24 Lucide vector icon inner paths
const LUCIDE_SVGS = {
  AlertTriangle:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  Check: '<path d="M20 6 9 17l-5-5"/>',
  CheckCircle2: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  ChevronDown: '<path d="m6 9 6 6 6-6"/>',
  ChevronLeft: '<path d="m15 18-6-6 6-6"/>',
  ChevronRight: '<path d="m9 18 6-6-6-6"/>',
  ChevronUp: '<path d="m18 15-6-6-6 6"/>',
  CircleAlert:
    '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  Clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  Code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  Code2: '<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>',
  Copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  Cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>',
  Eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  FileText:
    '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  Folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  GitBranch:
    '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  HelpCircle:
    '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  Info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  ListPlus:
    '<path d="M11 12H3"/><path d="M16 6H3"/><path d="M16 18H3"/><path d="M18 9v6"/><path d="M21 12h-6"/>',
  MessageSquareCode:
    '<path d="M10 7.5 8 10l2 2.5"/><path d="m14 7.5 2 2.5-2 2.5"/><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  Plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  RefreshCw:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  Search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  Send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  ShieldAlert:
    '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  Sparkles:
    '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
  Square: '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  Terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  WifiOff:
    '<path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/>',
  Wrench:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  X: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  XCircle: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  Zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  if (typeof style === "object") return { ...style };
  return {};
}

const UNITLESS_PROPS = new Set([
  "flex",
  "flexGrow",
  "flexShrink",
  "opacity",
  "zIndex",
  "fontWeight",
]);

function pxVal(key, val) {
  if (typeof val === "number" && !UNITLESS_PROPS.has(key)) {
    return `${val}px`;
  }
  return String(val);
}

function rnStyleToCss(rawStyle, isText = false) {
  const s = flattenStyle(rawStyle);
  const css = {};

  if (!isText) {
    css.display = "flex";
    css["flex-direction"] = s.flexDirection || "column";
    css["box-sizing"] = "border-box";
    css["min-width"] = "0";
    css.position = "relative";
  }

  // Initialize border defaults to 0 before applying single-side React Native borders
  // so `borderBottomWidth: 1` never triggers CSS's 3px solid black default on the other 3 sides.
  const hasAnyBorderWidth =
    Number(s.borderWidth) > 0 ||
    Number(s.borderTopWidth) > 0 ||
    Number(s.borderBottomWidth) > 0 ||
    Number(s.borderLeftWidth) > 0 ||
    Number(s.borderRightWidth) > 0;
  if (hasAnyBorderWidth) {
    css["border-width"] = "0";
    css["border-style"] = "solid";
    css["border-color"] = "transparent";
  }

  for (const [k, v] of Object.entries(s)) {
    if (v === undefined || v === null || v === false) continue;
    switch (k) {
      case "paddingHorizontal":
        css["padding-left"] = pxVal(k, v);
        css["padding-right"] = pxVal(k, v);
        break;
      case "paddingVertical":
        css["padding-top"] = pxVal(k, v);
        css["padding-bottom"] = pxVal(k, v);
        break;
      case "marginHorizontal":
        css["margin-left"] = pxVal(k, v);
        css["margin-right"] = pxVal(k, v);
        break;
      case "marginVertical":
        css["margin-top"] = pxVal(k, v);
        css["margin-bottom"] = pxVal(k, v);
        break;
      case "borderTopLeftRadius":
      case "borderTopRightRadius":
      case "borderBottomLeftRadius":
      case "borderBottomRightRadius":
      case "borderRadius":
      case "borderWidth":
      case "borderTopWidth":
      case "borderBottomWidth":
      case "borderLeftWidth":
      case "borderRightWidth":
        css[k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)] = pxVal(k, v);
        break;
      case "borderColor":
      case "borderTopColor":
      case "borderBottomColor":
      case "borderLeftColor":
      case "borderRightColor":
        css[k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)] = String(v);
        break;
      case "flex":
        if (v === 1) {
          css.flex = "1 1 0%";
        } else {
          css.flex = String(v);
        }
        break;
      case "lineHeight":
        css["line-height"] = pxVal(k, v);
        break;
      default: {
        const kebab = k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        css[kebab] = pxVal(k, v);
      }
    }
  }

  return Object.entries(css)
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
}

function renderInlineMarkdown(text) {
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, '<code class="md-code">$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<span class="md-link">$1</span>');
  return s;
}

function renderSimpleMarkdown(md) {
  const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("```")) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(esc(lines[i]));
        i += 1;
      }
      i += 1;
      html.push(`<pre class="md-pre"><code>${codeLines.join("\n")}</code></pre>`);
      continue;
    }
    if (line.startsWith("|") && i + 1 < lines.length && /^\|\s*[-:]+/.test(lines[i + 1])) {
      const headers = line.split("|").slice(1, -1).map((c) => renderInlineMarkdown(c.trim()));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].startsWith("|")) {
        rows.push(lines[i].split("|").slice(1, -1).map((c) => renderInlineMarkdown(c.trim())));
        i += 1;
      }
      html.push(
        `<table class="md-table"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`,
      );
      continue;
    }
    if (/^###\s+/.test(line)) {
      html.push(`<div class="md-h3">${renderInlineMarkdown(line.replace(/^###\s+/, ""))}</div>`);
      i += 1;
      continue;
    }
    if (/^##\s+/.test(line)) {
      html.push(`<div class="md-h2">${renderInlineMarkdown(line.replace(/^##\s+/, ""))}</div>`);
      i += 1;
      continue;
    }
    if (/^-\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^-\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^-\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ul class="md-ul">${items.join("")}</ul>`);
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    html.push(`<p class="md-p">${renderInlineMarkdown(line)}</p>`);
    i += 1;
  }
  return `<div class="md-root">${html.join("")}</div>`;
}

function screenshotText(value, ctx) {
  const normalized = String(value ?? "")
    .replaceAll("claude-sonnet-4.5", "Sonnet 4.5")
    .replaceAll("gemini-2.5-pro", "Gemini 2.5 Pro")
    .replaceAll("demo-run-20260115-a1b2c3", "demo-run-a1b2c3");
  return localizeScreenshotText(normalized, ctx.locale);
}

function nodeToHtml(
  node,
  ctx = { locale: "zh", scrollOffsetApplied: false, scrollOffsetY: 0 },
) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") {
    return esc(screenshotText(node, ctx));
  }
  if (Array.isArray(node)) return node.map((child) => nodeToHtml(child, ctx)).join("");

  const { type, props = {} } = node;
  const kids = Array.isArray(node.children) ? node.children : [];
  const nodeType = typeof type === "string" ? type : "component";
  const auditAttrs = [
    `data-shot-node="${esc(nodeType)}"`,
    props.testID ? `data-shot-testid="${esc(props.testID)}"` : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (type === "Icon") {
    const size = props.size || 16;
    const color = props.color || "#9aa3b2";
    const inner = LUCIDE_SVGS[props.name] || '<circle cx="12" cy="12" r="8"/>';
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${esc(color)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0">${inner}</svg>`;
  }

  if (type === "HostMarkdown") {
    return renderSimpleMarkdown(screenshotText(props.markdown || kids.join(""), ctx));
  }

  if (type === "TextInput") {
    const css = rnStyleToCss(props.style, true);
    const val = screenshotText(props.defaultValue ?? props.value ?? "", ctx);
    const placeholder = screenshotText(props.placeholder ?? "", ctx);
    const text = val
      ? esc(val)
      : `<span style="color:${esc(props.placeholderTextColor || "#9aa3b2")}">${esc(placeholder)}</span>`;
    const fontSize = Number(flattenStyle(props.style).fontSize) || 14;
    const inputLayoutCss = buildScreenshotInputLayoutCss({
      multiline: Boolean(props.multiline),
      fontSize,
      minHeight: Number(flattenStyle(props.style).minHeight) || 0,
    });
    return `<div ${auditAttrs} data-shot-control="input" data-shot-multiline="${props.multiline ? "1" : "0"}" style="${css};${inputLayoutCss};font-family:inherit;max-width:100%">${text}</div>`;
  }

  if (type === "Text") {
    const css = rnStyleToCss(props.style, true);
    const clamp =
      typeof props.numberOfLines === "number" && props.numberOfLines > 0
        ? props.numberOfLines === 1
          ? ";white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%"
          : `;display:-webkit-box;-webkit-line-clamp:${props.numberOfLines};-webkit-box-orient:vertical;overflow:hidden`
        : ";white-space:pre-wrap;word-break:break-word";
    return `<span ${auditAttrs} data-shot-text="1" data-shot-lines="${props.numberOfLines || 0}" style="${css}${clamp}">${kids.map((child) => nodeToHtml(child, ctx)).join("")}</span>`;
  }

  if (type === "ScrollView" || type === "FlatList") {
    const outerCss = rnStyleToCss(props.style, false);
    const contentCss = props.contentContainerStyle ? rnStyleToCss(props.contentContainerStyle, false) : "";
    const isHorizontal = Boolean(props.horizontal);
    const dir = isHorizontal ? "row" : "column";
    let offsetCss = "";
    if (!isHorizontal && !ctx.scrollOffsetApplied && ctx.scrollOffsetY > 0) {
      ctx.scrollOffsetApplied = true;
      offsetCss = `;margin-top:-${ctx.scrollOffsetY}px`;
    }
    const horizontalCss = isHorizontal ? ";width:max-content;flex-shrink:0" : "";
    const visibleKids =
      props.testID === "vsc-header-meta-row"
        ? kids.filter(
            (child) =>
              child?.props?.testID !== "vsc-detail-folder" &&
              child?.props?.testID !== "vsc-detail-modified" &&
              child?.props?.testID !== "vsc-session-id" &&
              child?.props?.testID !== "vsc-session-usage",
          )
        : kids;
    return `<div ${auditAttrs} style="${outerCss};overflow:hidden"><div style="display:flex;flex-direction:${dir};box-sizing:border-box;${contentCss}${horizontalCss}${offsetCss}">${visibleKids.map((child) => nodeToHtml(child, ctx)).join("")}</div></div>`;
  }

  const css = rnStyleToCss(props.style, false);
  const controlAttr = type === "Pressable" ? ' data-shot-control="button"' : "";
  return `<div ${auditAttrs}${controlAttr} style="${css}">${kids.map((child) => nodeToHtml(child, ctx)).join("")}</div>`;
}

function buildPhoneDocument(
  bodyHtml,
  height = 860,
  locale = "zh",
  width = 420,
  screenTitle = "VS Code 对话",
) {
  const htmlLang = locale === "en" ? "en" : "zh-CN";
  const bodyFont =
    locale === "en"
      ? '"Segoe UI Variable Text", "Segoe UI", Inter, Arial, sans-serif'
      : '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif';
  return `<!doctype html>
<html lang="${htmlLang}">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: ${width}px;
    height: ${height}px;
    background: #090d16;
    font-family: ${bodyFont};
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    font-kerning: normal;
    overflow: hidden;
  }
  .outer {
    width: ${width}px;
    height: ${height}px;
    padding: 12px;
    display: flex;
    align-items: stretch;
    justify-content: center;
  }
  .phone {
    flex: 1;
    border-radius: 28px;
    border: 1.5px solid #2b3346;
    background: #111318;
    box-shadow: 0 20px 50px rgba(0,0,0,0.65);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .statusbar {
    height: 32px;
    padding: 0 18px;
    background: #111318;
    border-bottom: 1px solid #1f2430;
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: #eef2f8;
    font-size: 12px;
    font-weight: 600;
    flex-shrink: 0;
  }
  .statusbar-icons {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #9aa3b2;
    font-size: 11px;
    font-weight: 500;
  }
  .app-host-bar {
    height: 38px;
    padding: 0 16px;
    background: #151922;
    border-bottom: 1px solid #262c3a;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .app-host-title {
    color: #eef2f8;
    font-size: 14px;
    font-weight: 700;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .host-pill {
    background: #242834;
    border: 1px solid #343a49;
    border-radius: 999px;
    padding: 2px 9px;
    color: #34d399;
    font-size: 11px;
    font-weight: 600;
  }
  .screen-body {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }
  .md-root { color: #eef2f8; font-size: 13.5px; line-height: 1.5; display: flex; flex-direction: column; gap: 6px; }
  .md-p { margin: 0; }
  .md-h2 { font-size: 14.5px; font-weight: 700; color: #f8fafc; margin-top: 2px; }
  .md-h3 { font-size: 13.5px; font-weight: 700; color: #f8fafc; }
  .md-ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
  .md-code { background: #242834; border: 1px solid #343a49; border-radius: 4px; padding: 1px 5px; font-family: Consolas, ui-monospace, monospace; font-size: 12px; color: #93c5fd; }
  .md-pre { margin: 0; background: #0d1017; border: 1px solid #2b3242; border-radius: 8px; padding: 8px 10px; font-family: Consolas, ui-monospace, monospace; font-size: 11.5px; color: #e2e8f0; overflow: hidden; white-space: pre-wrap; }
  .md-table { width: 100%; border-collapse: collapse; font-size: 12px; margin: 2px 0; }
  .md-table th, .md-table td { border: 1px solid #343a49; padding: 5px 8px; text-align: left; }
  .md-table th { background: #242834; color: #f8fafc; font-weight: 600; }
  .md-link { color: #60a5fa; text-decoration: underline; }
</style>
</head>
<body>
  <div class="outer">
    <div class="phone">
      <div class="statusbar">
        <span>09:41</span>
        <span class="statusbar-icons">${screenshotText("端到端加密", { locale })}</span>
      </div>
      <div class="app-host-bar">
        <div class="app-host-title">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4c8dff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${LUCIDE_SVGS.MessageSquareCode}</svg>
          <span>${screenshotText(screenTitle, { locale })}</span>
        </div>
        <span class="host-pill">● ${screenshotText("本地电脑", { locale })}</span>
      </div>
      <div class="screen-body">${bodyHtml}</div>
    </div>
  </div>
</body>
</html>`;
}

// ─── Synthetic Demo Fixtures (100% fictional) ──────────────────────────────

const NOW_ISO = new Date(Date.now() - 2 * 60_000).toISOString();
const SESS_AUTH_URI = "ahp-session:/a1b2c3d4-0000-4000-8000-000000000001";
const SESS_E2E_URI = "ahp-session:/e5f60718-0000-4000-8000-000000000002";
const SESS_BENCH_URI = "ahp-session:/9c0d1e2f-0000-4000-8000-000000000003";
const SESS_DOCS_URI = "ahp-session:/3a4b5c6d-0000-4000-8000-000000000004";

const DEMO_SESSIONS = [
  {
    resource: SESS_AUTH_URI,
    defaultChat: "ahp-chat:/a1b2c3d4-c1",
    title: "API 鉴权中间件重构",
    provider: "copilotcli",
    status: 24,
    statusKey: "input",
    statusLabel: "needs input",
    active: true,
    folder: "D:\\Projects\\acme-service",
    folderName: "acme-service",
    workspaceless: false,
    workingDirectories: ["D:\\Projects\\acme-service"],
    chatCount: 1,
    chats: [
      {
        resource: "ahp-chat:/a1b2c3d4-c1",
        title: "默认对话",
        status: 24,
        statusKey: "input",
        statusLabel: "needs input",
        modifiedAt: NOW_ISO,
        isDefault: true,
        interactivity: "interactive",
        originKind: "user",
        parentChat: null,
        toolCallId: null,
      },
    ],
    model: "claude-sonnet-4.5",
    external: false,
    createdAt: new Date(Date.now() - 18 * 60_000).toISOString(),
    modifiedAt: NOW_ISO,
    health: {
      state: "healthy",
      label: "等待你的回答或确认",
      detail: null,
      reasonCode: "waiting_input",
      stalledSeconds: null,
      stuckToolName: null,
      stuckClientId: null,
      canRetry: false,
    },
  },
  {
    resource: SESS_E2E_URI,
    defaultChat: "ahp-chat:/e5f60718-c1",
    title: "端到端回归测试分析",
    provider: "copilotcli",
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    active: true,
    folder: "D:\\Projects\\acme-web",
    folderName: "acme-web",
    workspaceless: false,
    workingDirectories: ["D:\\Projects\\acme-web"],
    chatCount: 2,
    chats: [
      {
        resource: "ahp-chat:/e5f60718-c1",
        title: "主对话",
        status: 8,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        isDefault: true,
        interactivity: "interactive",
        originKind: "user",
        parentChat: null,
        toolCallId: null,
      },
    ],
    model: "claude-sonnet-4.5",
    external: false,
    createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
    modifiedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    health: {
      state: "delegated_running",
      label: "委派任务运行中",
      detail: "gemini-2.5-pro（demo-run-20260115-a1b2c3）",
      reasonCode: "delegated_agy",
      stalledSeconds: null,
      stuckToolName: null,
      stuckClientId: null,
      canRetry: false,
      agyRun: {
        runId: "demo-run-20260115-a1b2c3",
        alive: true,
        status: "running",
        model: "gemini-2.5-pro",
        requestedModel: "gemini-2.5-pro",
        cwd: "D:\\Projects\\acme-web",
        originCwd: "D:\\Projects\\acme-web",
        startedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 20_000).toISOString(),
        lastActivityAt: new Date(Date.now() - 20_000).toISOString(),
        lastActivitySecondsAgo: 20,
        elapsedSeconds: 480,
        lastLine: "执行结账与支付 E2E 用例 (14/18 通过)",
        steps: 9,
        toolSteps: 6,
        activeActivity: "npx playwright test",
        changesSummary: null,
        healthState: "running",
        matchConfidence: "exact",
        matchReason: "background_work",
      },
    },
  },
  {
    resource: SESS_BENCH_URI,
    defaultChat: "ahp-chat:/9c0d1e2f-c1",
    title: "缓存层并发压测脚本",
    provider: "copilotcli",
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    active: true,
    folder: "D:\\Projects\\acme-service",
    folderName: "acme-service",
    workspaceless: false,
    workingDirectories: ["D:\\Projects\\acme-service"],
    chatCount: 1,
    chats: [],
    model: "gpt-4.1",
    external: false,
    createdAt: new Date(Date.now() - 35 * 60_000).toISOString(),
    modifiedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    health: {
      state: "tool_running",
      label: "工具运行中 · 已 5 分",
      detail: "服务端工具正在执行压测脚本。",
      reasonCode: "server_tool_running",
      stalledSeconds: null,
      stuckToolName: "Run Terminal",
      stuckClientId: null,
      canRetry: false,
    },
  },
  {
    resource: SESS_DOCS_URI,
    defaultChat: "ahp-chat:/3a4b5c6d-c1",
    title: "导出模块架构说明文档",
    provider: "copilotcli",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    active: false,
    folder: "(workspaceless)",
    folderName: null,
    workspaceless: true,
    workingDirectories: [],
    chatCount: 1,
    chats: [],
    model: "claude-sonnet-4.5",
    external: false,
    createdAt: new Date(Date.now() - 90 * 60_000).toISOString(),
    modifiedAt: new Date(Date.now() - 42 * 60_000).toISOString(),
  },
];

const DEMO_DETAIL_E2E = {
  resource: SESS_E2E_URI,
  defaultChat: "ahp-chat:/e5f60718-c1",
  chatUri: "ahp-chat:/e5f60718-c1",
  title: "端到端回归测试分析",
  provider: "copilotcli",
  status: 8,
  statusKey: "running",
  statusLabel: "running",
  folder: "D:\\Projects\\acme-web",
  folderName: "acme-web",
  workspaceless: false,
  model: "claude-sonnet-4.5",
  thinking: "high",
  thinkingSource: "explicit",
  modifiedAt: new Date(Date.now() - 30_000).toISOString(),
  createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
  chats: DEMO_SESSIONS[1].chats,
  activeClients: [],
  inputNeeded: [],
  pendingMessages: [],
  backgroundWork: [
    {
      id: "shell:agy-demo",
      kind: "shell",
      label: "后台回归验证",
      command: "python runner.py run --run-id demo-run-20260115-a1b2c3 --cwd D:\\Projects\\acme-web",
      startedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
    },
  ],
  turns: [
    {
      id: "turn-demo-1",
      turnNumber: 1,
      startedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
      userText: "定位结账页偶发超时的根因，并重跑 E2E 套件验证修复。",
      model: "claude-sonnet-4.5",
      thinking: "high",
      thinkingSource: "explicit",
      usage: {
        model: "claude-sonnet-4.5",
        credits: 1.3,
        sessionCredits: 1.3,
        inputTokens: 18400,
        outputTokens: 620,
        cacheReadTokens: 14200,
        cost: null,
        durationMs: 6400,
        modelCallCount: 3,
      },
      toolCalls: [
        {
          id: "tc-1",
          name: "edit_file",
          displayName: "更新 src/checkout/retry.ts 退避上限",
          arg: "src/checkout/retry.ts",
          status: "completed",
          contributorKind: "server",
          contributorClientId: null,
          errorMessage: null,
        },
      ],
      assistantParts: [
        "## 根因与修复摘要\n\n| 模块 | 问题 | 状态 |\n| --- | --- | --- |\n| `retry.ts` | 退避上限超网关 10s 预算 | 已修复 |\n| `cart.spec.ts` | 并发锁释放断言竞态 | 验证中 |",
      ],
      finalAssistantText:
        "## 根因与修复摘要\n\n| 模块 | 问题 | 状态 |\n| --- | --- | --- |\n| `retry.ts` | 退避上限超网关 10s 预算 | 已修复 |\n| `cart.spec.ts` | 并发锁释放断言竞态 | 验证中 |",
      inputRequests: [],
      errors: [],
      state: "running",
    },
  ],
  totalTurns: 1,
  turnOffset: 0,
  source: "ahp",
  activity: "正在执行后台回归验证",
  sessionUsage: {
    totalCredits: 3.5,
    totalInputTokens: 48200,
    totalOutputTokens: 1940,
    totalCacheReadTokens: 36000,
    totalCost: null,
    hasCredits: true,
  },
  health: DEMO_SESSIONS[1].health,
};

const DEMO_AGY_PROGRESS = {
  found: true,
  updatedAt: new Date().toISOString(),
  run: {
    ...DEMO_SESSIONS[1].health.agyRun,
    entries: [
      {
        seq: 4,
        ts: new Date(Date.now() - 95_000).toISOString(),
        elapsedSeconds: 385,
        kind: "file_write",
        summary: "已更新 tests/e2e/cart.spec.ts (+12 -4)",
      },
      {
        seq: 5,
        ts: new Date(Date.now() - 20_000).toISOString(),
        elapsedSeconds: 460,
        kind: "cmd_start",
        summary: "执行结账与支付 E2E 用例 (14/18 通过)",
      },
    ],
  },
};

const DEMO_DETAIL_APPROVAL = {
  resource: SESS_AUTH_URI,
  defaultChat: "ahp-chat:/a1b2c3d4-c1",
  chatUri: "ahp-chat:/a1b2c3d4-c1",
  title: "API 鉴权中间件重构",
  provider: "copilotcli",
  status: 24,
  statusKey: "input",
  statusLabel: "needs input",
  folder: "D:\\Projects\\acme-service",
  folderName: "acme-service",
  workspaceless: false,
  model: "claude-sonnet-4.5",
  thinking: "high",
  thinkingSource: "explicit",
  modifiedAt: NOW_ISO,
  createdAt: new Date(Date.now() - 18 * 60_000).toISOString(),
  chats: DEMO_SESSIONS[0].chats,
  activeClients: [],
  inputNeeded: [
    {
      id: "in-q-1",
      kind: "chatInput",
      chatUri: "ahp-chat:/a1b2c3d4-c1",
      label: "待回答：选择令牌轮换策略",
      requestId: "req-auth-1",
      title: "选择令牌轮换策略",
      message: "重构 JWT 校验中间件时，旧签发密钥如何过渡？",
      description: null,
      url: null,
      planReview: null,
      shellAuth: null,
      questions: [
        {
          id: "rotation",
          kind: "single-select",
          title: null,
          message: "密钥过渡方案",
          description: null,
          required: true,
          allowFreeformInput: false,
          options: [
            {
              id: "dual-key",
              label: "（推荐）双密钥平滑过渡 24h",
              description: "同时校验新旧公钥，零中断完成滚动升级",
            },
            {
              id: "strict-cutover",
              label: "立即切换并吊销旧令牌",
              description: "所有在线客户端需重新登录获取新令牌",
            },
          ],
          defaultValue: "dual-key",
        },
      ],
    },
    {
      id: "in-tc-1",
      kind: "toolConfirmation",
      chatUri: "ahp-chat:/a1b2c3d4-c1",
      label: "待确认工具：运行鉴权集成测试",
      turnId: "turn-auth-2",
      toolCallId: "tc-auth-test",
      toolName: "run_in_terminal",
      toolDisplayName: "终端命令",
      toolInput: "npm run test:auth -- --bail",
      confirmationTitle: "允许运行鉴权集成测试？",
      confirmationMessage: "将在 D:\\Projects\\acme-service 下执行本地测试套件。",
      invocationMessage: null,
      disclaimer: null,
      riskAssessment: null,
      isResultConfirmation: false,
      toolOptions: [
        { id: "allow-once", label: "允许本次", description: null, kind: "approve" },
        { id: "deny", label: "拒绝", description: null, kind: "deny" },
      ],
    },
  ],
  pendingMessages: [],
  turns: [
    {
      id: "turn-auth-1",
      turnNumber: 1,
      startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      userText: "拆分 JWT 鉴权中间件并跑集成测试。",
      model: "claude-sonnet-4.5",
      usage: null,
      toolCalls: [],
      assistantParts: ["请先确认密钥轮换策略并授权运行测试："],
      finalAssistantText: "请先确认密钥轮换策略并授权运行测试：",
      inputRequests: [],
      errors: [],
      state: "running",
    },
  ],
  totalTurns: 1,
  turnOffset: 0,
  source: "ahp",
  activity: "等待人工确认",
  sessionUsage: null,
  health: DEMO_SESSIONS[0].health,
};

const DEMO_COMPOSE_OPTIONS = {
  connected: true,
  hostError: null,
  provider: "copilotcli",
  defaultModel: "claude-sonnet-4.5",
  defaultThinking: "high",
  blockedModels: [],
  models: [
    {
      id: "claude-sonnet-4.5",
      name: "Claude Sonnet 4.5",
      policyState: "enabled",
      thinkingLevels: ["low", "medium", "high"],
      isDefault: true,
    },
    {
      id: "gpt-4.1",
      name: "GPT-4.1",
      policyState: "enabled",
      thinkingLevels: [],
      isDefault: false,
    },
  ],
  folders: [
    {
      name: "acme-service",
      path: "D:\\Projects\\acme-service",
      lastModified: NOW_ISO,
      sessionCount: 3,
    },
  ],
};

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

async function renderScene({
  shellProps,
  rpcHandler,
  subscribeHandler,
  tall = 860,
  scrollOffsetY = 0,
  dismissInputPrompt = false,
  locale = "zh",
}) {
  resetShellNavigationStateForTests();
  clearMemoryComposeDraft();
  clearAllMemoryChatDrafts();
  clearComposeDraftStore();
  globalThis.__VSC_TEST_HARNESS__ = {
    locale,
    rpc: rpcHandler,
    subscribe:
      subscribeHandler ||
      ((method, input, onEvent) => {
        if (method === "vsc.sessions.watch") {
          onEvent({
            type: "snapshot",
            codeVersion: "1.147.0",
            protocolVersion: "1.2.0",
            fallback: false,
            versionWarning: null,
            totalCount: DEMO_SESSIONS.length,
            sessions: DEMO_SESSIONS,
            updatedAt: NOW_ISO,
          });
        } else if (method === "vsc.chat.watch") {
          const detail = input?.sessionUri === SESS_AUTH_URI ? DEMO_DETAIL_APPROVAL : DEMO_DETAIL_E2E;
          onEvent({
            type: "snapshot",
            detail,
            fallback: false,
            versionWarning: null,
            updatedAt: NOW_ISO,
          });
        }
        return () => {};
      }),
    getSubscriptionState: () => ({ status: "live" }),
  };

  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 60_000 },
    },
  });

  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(VscodeChatsShell, {
          theme: DARK_THEME,
          compact: true,
          ...shellProps,
        }),
      ),
    );
  });
  await flush();
  if (dismissInputPrompt) {
    const dismiss = renderer.root.findAll(
      (node) => node.props.testID === "vsc-shell-dismiss-needs-input" && typeof node.props.onPress === "function",
    )[0];
    if (dismiss) {
      await act(async () => dismiss.props.onPress());
      await flush();
    }
  }

  const json = renderer.toJSON();
  await act(async () => {
    renderer.unmount();
  });
  qc.clear();

  const bodyHtml = nodeToHtml(json, {
    locale,
    scrollOffsetApplied: false,
    scrollOffsetY,
  });
  const documentHtml = buildPhoneDocument(bodyHtml, tall, locale);
  if (locale === "en") {
    const untranslated = findUnlocalizedScreenshotText(documentHtml);
    if (untranslated.length > 0) {
      throw new Error(
        `English screenshots still contain untranslated Chinese text:\n${untranslated
          .map((line) => `- ${line}`)
          .join("\n")}`,
      );
    }
  }
  return documentHtml;
}

async function renderAutoTasksScene({
  rawSnapshot,
  locale = "zh",
  theme = DARK_THEME,
  params = {},
  height = 844,
  width = 390,
  platform = "ios",
}) {
  const snapshot = projectAutoTasksSnapshot(rawSnapshot);
  globalThis.__VSC_TEST_HARNESS__ = {
    locale,
    rpc: async (method) => {
      if (method !== "auto-tasks.snapshot.get") {
        throw new Error(`unexpected Auto Tasks screenshot RPC: ${method}`);
      }
      return {
        snapshot,
        sourceState: "fresh",
        lastGoodAt: snapshot.generatedAt,
        errorCode: null,
        errorMessage: null,
      };
    },
    subscribe: () => () => {},
  };
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(AutoTasksView, {
          theme,
          host: { id: snapshot.host.id, label: snapshot.host.displayName },
          layout: { compact: width < 540, platform },
          params,
        }),
      ),
    );
  });
  await flush();
  const bodyHtml = nodeToHtml(renderer.toJSON(), {
    locale,
    scrollOffsetApplied: false,
    scrollOffsetY: 0,
  });
  await act(async () => renderer.unmount());
  qc.clear();
  return buildPhoneDocument(bodyHtml, height, locale, width, "自动任务");
}

function makeRpc(overrides = {}) {
  return async (method, input) => {
    if (overrides[method]) return await overrides[method](input);
    switch (method) {
      case "vsc.sessions.list":
        return {
          connected: true,
          fallback: false,
          hostError: null,
          sessions: DEMO_SESSIONS,
          updatedAt: NOW_ISO,
        };
      case "vsc.session.detail":
        return {
          connected: true,
          fallback: false,
          hostError: null,
          detail: input?.sessionUri === SESS_AUTH_URI ? DEMO_DETAIL_APPROVAL : DEMO_DETAIL_E2E,
        };
      case "vsc.agy.progress":
        return DEMO_AGY_PROGRESS;
      case "vsc.compose.options":
        return DEMO_COMPOSE_OPTIONS;
      case "vsc.draft.get":
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      case "vsc.chat-draft.get":
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      case "vsc.draft.save":
      case "vsc.chat-draft.save":
        return { ok: true, conflict: false, revision: 1, updatedAt: NOW_ISO };
      case "vsc.ui-state.get":
        return {
          ok: true,
          state: { version: 1, lastComposerSelection: null, thinkingByModel: {}, readingPositions: {} },
          readingPosition: null,
        };
      case "vsc.ui-state.save":
        return { saved: true };
      default:
        return {};
    }
  };
}

function findBrowserBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("No local Chrome or Edge binary found (set CHROME_BIN to override).");
}

function captureWithDirectBrowserCli(browserBin, jobs, tmpDir) {
  const profileDir = path.join(tmpDir, "browser-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  for (const job of jobs) {
    try {
      fs.rmSync(job.outPng, { force: true });
    } catch {
      // ignore
    }
    try {
      execFileSync(
        browserBin,
        [
          "--headless",
          "--disable-gpu",
          "--no-sandbox",
          "--hide-scrollbars",
          `--user-data-dir=${profileDir}`,
          `--window-size=${job.width},${job.height}`,
          "--force-device-scale-factor=2",
          `--screenshot=${job.outPng}`,
          job.url,
        ],
        { stdio: "ignore", timeout: 25_000, windowsHide: true },
      );
    } catch {
      return false;
    }
    if (!fs.existsSync(job.outPng) || fs.statSync(job.outPng).size === 0) {
      return false;
    }
  }
  return true;
}

function captureWithPlaywrightFallback(browserBin, jobs, tmpDir, auditLayout = false) {
  const pyRunner = path.join(tmpDir, "capture.py");
  const jobsPath = path.join(tmpDir, "jobs.json");
  fs.writeFileSync(jobsPath, JSON.stringify({ browserBin, jobs }, null, 2), "utf8");
  fs.writeFileSync(
    pyRunner,
    [
      "import json, sys",
      "from playwright.sync_api import sync_playwright",
      "cfg = json.load(open(sys.argv[1], 'r', encoding='utf-8'))",
      "with sync_playwright() as p:",
      "    b = p.chromium.launch(executable_path=cfg['browserBin'], headless=True, args=['--no-sandbox', '--disable-gpu'])",
      "    for job in cfg['jobs']:",
      "        page = b.new_page(viewport={'width': job['width'], 'height': job['height']}, device_scale_factor=2)",
      "        page.goto(job['url'], wait_until='load')",
      "        if cfg.get('audit'):\n" +
      "          issues = page.evaluate('''() => {\n" +
      "            const issues = [];\n" +
      "            const phoneRect = document.querySelector('.phone').getBoundingClientRect();\n" +
      "            for (const control of document.querySelectorAll('[data-shot-control]')) {\n" +
      "              const rect = control.getBoundingClientRect();\n" +
      "              const style = getComputedStyle(control);\n" +
      "              const label = control.getAttribute('data-shot-testid') || control.getAttribute('data-shot-control');\n" +
      "              if (control.getAttribute('data-shot-control') === 'input' && (rect.left < phoneRect.left - 1 || rect.right > phoneRect.right + 1)) {\n" +
      "                issues.push({ kind: 'control-outside-phone', label, text: control.textContent.trim().slice(0, 120), left: rect.left, right: rect.right });\n" +
      "              }\n" +
      "              if (control.scrollWidth > Math.ceil(control.clientWidth) + 2 && style.overflowX !== 'hidden') {\n" +
      "                issues.push({ kind: 'horizontal-overflow', label, width: control.clientWidth, scrollWidth: control.scrollWidth });\n" +
      "              }\n" +
      "              if (control.scrollHeight > Math.ceil(control.clientHeight) + 2 && control.getAttribute('data-shot-control') === 'input') {\n" +
      "                issues.push({ kind: 'vertical-overflow', label, text: control.textContent.trim().slice(0, 120), multiline: control.getAttribute('data-shot-multiline'), height: control.clientHeight, scrollHeight: control.scrollHeight, style: control.getAttribute('style') });\n" +
      "              }\n" +
      "              for (const text of control.querySelectorAll('[data-shot-text]')) {\n" +
      "                const textRect = text.getBoundingClientRect();\n" +
      "                if (textRect.left < rect.left - 1 || textRect.right > rect.right + 1 || textRect.top < rect.top - 1 || textRect.bottom > rect.bottom + 1) {\n" +
      "                  issues.push({ kind: 'text-outside-control', label, text: text.textContent.trim().slice(0, 80) });\n" +
      "                }\n" +
      "              }\n" +
      "            }\n" +
      "            return issues;\n" +
      "          }''')\n" +
      "          if issues:\n" +
      "            raise RuntimeError(job['outName'] + ': ' + json.dumps(issues, ensure_ascii=False))\n" +
      "        page.screenshot(path=job['outPng'])",
      "        page.close()",
      "    b.close()",
    ].join("\n"),
    "utf8",
  );
  const pyBin = process.platform === "win32" ? "python" : "python3";
  const config = JSON.parse(fs.readFileSync(jobsPath, "utf8"));
  config.audit = auditLayout;
  fs.writeFileSync(jobsPath, JSON.stringify(config, null, 2), "utf8");
  execFileSync(pyBin, [pyRunner, jobsPath], { stdio: "inherit", timeout: 90_000, windowsHide: true });
}

const UNIFORM_HEIGHT = 900; // 420x900 CSS px @ 2x = 840x1800 PNG across all 4 scenes

const scenes = [
  {
    outName: "chat-list.png",
    tall: UNIFORM_HEIGHT,
    scrollOffsetY: 0,
    dismissInputPrompt: true,
    shellProps: { forceListNavigation: true, initialNavigationKey: "shot-list" },
    rpcHandler: makeRpc(),
  },
  {
    outName: "chat-detail.png",
    tall: UNIFORM_HEIGHT,
    // Move fully past the prompt box so neither locale shows a clipped half-line at the scene boundary.
    scrollOffsetY: 220,
    shellProps: {
      initialSessionUri: SESS_E2E_URI,
      initialNavigationKey: "shot-detail",
    },
    rpcHandler: makeRpc({
      "vsc.sessions.list": async () => ({
        connected: true,
        fallback: false,
        hostError: null,
        sessions: DEMO_SESSIONS.slice(1),
        updatedAt: NOW_ISO,
      }),
    }),
  },
  {
    outName: "input-approval.png",
    tall: UNIFORM_HEIGHT,
    // Show the complete question and tool-approval cards instead of cutting the second card at the bottom edge.
    scrollOffsetY: 430,
    shellProps: {
      initialSessionUri: SESS_AUTH_URI,
      initialNavigationKey: "shot-approval",
    },
    rpcHandler: makeRpc(),
  },
  {
    outName: "new-chat.png",
    tall: UNIFORM_HEIGHT,
    scrollOffsetY: 0,
    dismissInputPrompt: true,
    shellProps: { openComposeOnMount: true, initialNavigationKey: "shot-new" },
    rpcHandler: makeRpc({
      "vsc.draft.get": async () => ({
        currentRevision: 1,
        currentUpdatedAt: NOW_ISO,
        draft: {
          title: "补充登录限流边界测试",
          prompt: "请检查 src/auth/rate-limit.ts 的滑动窗口计数逻辑，补充并发边界单测并运行 npm test。",
          cwd: "D:\\Projects\\acme-service",
          workspaceless: false,
          model: "claude-sonnet-4.5",
          thinking: "high",
          updatedAt: NOW_ISO,
          revision: 1,
        },
      }),
    }),
  },
];

const browserBin = findBrowserBinary();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-bridge-shots-"));
const autoTasksDataArg = process.argv
  .find((arg) => arg.startsWith("--auto-tasks-data="))
  ?.slice("--auto-tasks-data=".length);
const autoTasksOutputArg = process.argv
  .find((arg) => arg.startsWith("--auto-tasks-output="))
  ?.slice("--auto-tasks-output=".length);
const autoTasksOnly = process.argv.includes("--auto-tasks-only");
const imagesDir = autoTasksOutputArg
  ? path.resolve(autoTasksOutputArg)
  : path.join(REPO_ROOT, "images");
fs.mkdirSync(imagesDir, { recursive: true });
const requestedLocale = process.argv.find((arg) => arg.startsWith("--locale="))?.split("=")[1] ?? "all";
const auditLayout = process.argv.includes("--audit-layout");
const locales =
  requestedLocale === "en"
    ? [{ id: "en", suffix: ".en" }]
    : requestedLocale === "zh"
      ? [{ id: "zh", suffix: "" }]
      : [
          { id: "zh", suffix: "" },
          { id: "en", suffix: ".en" },
        ];

try {
  const jobs = [];
  if (!autoTasksOnly) {
    for (const locale of locales) {
      for (const scene of scenes) {
        const outName = scene.outName.replace(/\.png$/, `${locale.suffix}.png`);
        const html = await renderScene({ ...scene, locale: locale.id });
        const htmlPath = path.join(
          tmpDir,
          outName.replace(/\.png$/, ".html"),
        );
        const outPng = path.join(imagesDir, outName);
        fs.writeFileSync(htmlPath, html, "utf8");
        jobs.push({
          url: pathToFileURL(htmlPath).href,
          outPng,
          outName,
          width: 420,
          height: scene.tall || UNIFORM_HEIGHT,
        });
      }
    }
  }

  if (autoTasksDataArg) {
    const rawSnapshot = JSON.parse(
      fs.readFileSync(path.resolve(autoTasksDataArg), "utf8").replace(/^\uFEFF/, ""),
    );
    const autoLocales = [
      { id: "zh", label: "zh" },
      { id: "en", label: "en" },
    ];
    const autoThemes = [
      { id: "dark", theme: DARK_THEME },
      { id: "light", theme: LIGHT_THEME },
    ];
    const autoSizes = [
      { id: "390x844", width: 390, height: 844, platform: "ios" },
      { id: "760x390", width: 760, height: 390, platform: "web" },
    ];
    for (const locale of autoLocales) {
      for (const theme of autoThemes) {
        for (const size of autoSizes) {
          const outName = `auto-tasks-real-${locale.label}-${theme.id}-${size.id}.png`;
          const html = await renderAutoTasksScene({
            rawSnapshot,
            locale: locale.id,
            theme: theme.theme,
            width: size.width,
            height: size.height,
            platform: size.platform,
          });
          const htmlPath = path.join(
            tmpDir,
            outName.replace(/\.png$/, ".html"),
          );
          const outPng = path.join(imagesDir, outName);
          fs.writeFileSync(htmlPath, html, "utf8");
          jobs.push({
            url: pathToFileURL(htmlPath).href,
            outPng,
            outName,
            width: size.width,
            height: size.height,
          });
        }
      }
    }
  } else if (autoTasksOnly) {
    throw new Error("--auto-tasks-only requires --auto-tasks-data=<dashboard json file>");
  }

  const capturedDirectly = captureWithDirectBrowserCli(browserBin, jobs, tmpDir);
  if (!capturedDirectly || auditLayout) {
    captureWithPlaywrightFallback(browserBin, jobs, tmpDir, auditLayout);
  }

  for (const job of jobs) {
    const stat = fs.statSync(job.outPng);
    console.log(`Rendered ${job.outName} (${job.width * 2}x${job.height * 2}, ${Math.round(stat.size / 1024)} KB)`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(0);
