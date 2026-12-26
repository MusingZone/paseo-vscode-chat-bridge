import React, { useEffect, useRef } from "react";
import { Platform, View } from "react-native";

export const PC_HTML_LINK_MESSAGE_TYPE = "vsc-file-preview-link";

export const PC_HTML_LINK_BRIDGE =
  '<script data-vsc-file-preview-link-bridge="1">' +
  '(function(){function send(href,label){window.parent.postMessage({type:"vsc-file-preview-link",href:href,label:label},"*");}' +
  'doc' +
  'ument.addEventListener("click",function(event){var node=event.target;if(node&&node.nodeType!==1)node=node.parentNode;' +
  'while(node&&node.nodeType===1){var name=(node.localName||node.tagName||"").toLowerCase();if(name==="a"||name==="area")break;node=node.parentNode;}' +
  'if(!node||node.nodeType!==1)return;var href=node.getAttribute("href")||node.getAttribute("xlink:href")||"";' +
  'if(!href||href.charAt(0)==="#")return;event.preventDefault();send(href,(node.textContent||"").trim().slice(0,240));},true);})();' +
  "</script>";

export interface WebHtmlFrameProps {
  html: string;
  autoHeight?: { min: number; max: number } | false;
  height?: number;
  fill?: boolean;
  scrollEnabled?: boolean;
  testID?: string;
  onMessage?: (value: unknown) => void;
}

type HtmlIframeLike = {
  contentWindow?: unknown;
};

type MessageEventLike = {
  source?: unknown;
  data?: unknown;
};

type HtmlHostEventTarget = {
  addEventListener?: (
    type: string,
    listener: (event: MessageEventLike) => void,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: (event: MessageEventLike) => void,
  ) => void;
};

export function WebHtmlFrame({
  html,
  height = 620,
  fill = false,
  scrollEnabled = true,
  testID,
  onMessage,
}: WebHtmlFrameProps) {
  const iframeRef = useRef<HtmlIframeLike | null>(null);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const host = globalThis as unknown as HtmlHostEventTarget;
    if (
      typeof host.addEventListener !== "function" ||
      typeof host.removeEventListener !== "function"
    ) {
      return;
    }
    const receive = (event: MessageEventLike) => {
      const source = iframeRef.current?.contentWindow;
      if (!source || source !== event.source) return;
      onMessage?.(event.data);
    };
    host.addEventListener("message", receive);
    return () => host.removeEventListener?.("message", receive);
  }, [onMessage]);

  if (Platform.OS !== "web") return null;
  const frame = React.createElement(
    "iframe" as never,
    {
      ref: iframeRef,
      srcDoc: html,
      sandbox: "allow-scripts",
      referrerPolicy: "no-referrer",
      title: "HTML document preview",
      "data-testid": testID,
      scrolling: scrollEnabled ? "yes" : "no",
      style: {
        display: "block",
        width: "100%",
        height: "100%",
        minHeight: 0,
        border: 0,
        backgroundColor: "#fff",
        colorScheme: "normal",
      },
    },
  );
  return React.createElement(
    View,
    {
      style: {
        width: "100%",
        minHeight: 0,
        overflow: "hidden",
        ...(fill ? { flex: 1, height: "100%" as const } : { height }),
      },
    },
    frame,
  );
}
