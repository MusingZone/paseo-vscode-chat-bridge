/**
 * Node ESM hook for running React Native + Paseo plugin component tests
 * without a browser or native runtime. Uses `module.registerHooks` (Node 22.15+/26)
 * with file:// virtual URLs so transitive package resolution (`react`) works cleanly.
 */
import "./hermetic-env.mjs";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const STUB_RN_URL = pathToFileURL(path.join(TESTS_DIR, "__stub_react_native__.mjs")).href;
const STUB_CLIENT_URL = pathToFileURL(path.join(TESTS_DIR, "__stub_paseo_client__.mjs")).href;
const STUB_UI_URL = pathToFileURL(path.join(TESTS_DIR, "__stub_paseo_ui__.mjs")).href;

const STUBS = new Map([
  [
    STUB_RN_URL,
    `
      import React, { useImperativeHandle } from "react";
      const make = (name) => React.forwardRef((props, ref) => React.createElement(name, { ...props, ref }, props.children));
      export const View = React.forwardRef((props, ref) => {
        useImperativeHandle(ref, () => ({
          measureInWindow(cb) {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (typeof h.onMeasureInWindow === "function") {
              const rect = h.onMeasureInWindow({ testID: props.testID });
              if (rect && typeof cb === "function") {
                cb(rect.x ?? 0, rect.y ?? 0, rect.width ?? 390, rect.height ?? 740);
              }
            }
          },
        }), [props.testID]);
        return React.createElement("View", props, props.children);
      });
      export const KeyboardAvoidingView = make("KeyboardAvoidingView");
      export const LayoutAnimation = {
        Types: { easeInEaseOut: "easeInEaseOut", linear: "linear", spring: "spring", keyboard: "keyboard" },
        Properties: { opacity: "opacity", scaleXY: "scaleXY", scaleY: "scaleY" },
        Presets: { easeInEaseOut: { duration: 180, update: { type: "easeInEaseOut" } } },
        configureNext(config) {
          const h = globalThis.__VSC_TEST_HARNESS__ || {};
          if (typeof h.onLayoutAnimation === "function") h.onLayoutAnimation(config);
        },
      };
      export const Text = make("Text");
      export const Pressable = make("Pressable");
      export const ScrollView = React.forwardRef((props, ref) => {
        useImperativeHandle(ref, () => ({
          scrollToEnd(opts) {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (h.onScrollToEnd) h.onScrollToEnd({ testID: props.testID, opts });
          },
          scrollTo(opts) {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (h.onScrollTo) h.onScrollTo({ testID: props.testID, opts });
          },
        }), [props.testID]);
        return React.createElement("ScrollView", props, props.children);
      });
      export const TextInput = make("TextInput");
      export const FlatList = React.forwardRef(({ data = [], renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ...rest }, ref) => {
        useImperativeHandle(ref, () => ({
          scrollToOffset(opts) {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (typeof h.onFlatListScrollToOffset === "function") {
              h.onFlatListScrollToOffset({ testID: rest.testID, opts });
            }
          },
        }), [rest.testID]);
        const items = Array.isArray(data)
          ? data.map((item, index) => React.createElement(
              React.Fragment,
              { key: keyExtractor ? keyExtractor(item, index) : String(index) },
              renderItem({ item, index })
            ))
          : null;
        return React.createElement("FlatList", rest, ListHeaderComponent || null, items && items.length ? items : (ListEmptyComponent || null));
      });
      export const StyleSheet = { create: (s) => s };
      export const Platform = { OS: "ios", select: (obj) => obj.ios ?? obj.default };
      const appStateListeners = new Set();
      export const AppState = {
        currentState: "active",
        addEventListener(type, fn) {
          if (type === "change") appStateListeners.add(fn);
          return { remove: () => appStateListeners.delete(fn) };
        },
      };
      globalThis.__VSC_EMIT_APPSTATE__ = (next) => {
        AppState.currentState = next;
        for (const fn of [...appStateListeners]) fn(next);
      };
      const keyboardListeners = new Map();
      let keyboardOpenState = false;
      let keyboardMetricsState = null;
      export const Keyboard = {
        addListener(type, fn) {
          if (!keyboardListeners.has(type)) keyboardListeners.set(type, new Set());
          keyboardListeners.get(type).add(fn);
          return { remove: () => keyboardListeners.get(type)?.delete(fn) };
        },
        dismiss() {
          keyboardOpenState = false;
          keyboardMetricsState = null;
          const h = globalThis.__VSC_TEST_HARNESS__ || {};
          if (typeof h.onKeyboardDismiss === "function") h.onKeyboardDismiss();
        },
        isVisible() {
          return keyboardOpenState;
        },
        metrics() {
          return keyboardMetricsState;
        },
      };
      globalThis.__VSC_EMIT_KEYBOARD__ = (type, ev = {}) => {
        if (type === "keyboardWillShow" || type === "keyboardDidShow" || type === "keyboardDidChangeFrame") {
          const height = ev?.endCoordinates?.height;
          if (typeof height === "number" && height > 0) {
            keyboardOpenState = true;
            keyboardMetricsState = ev.endCoordinates;
          } else if (type !== "keyboardDidChangeFrame") {
            keyboardOpenState = true;
          }
        } else if (type === "keyboardWillHide" || type === "keyboardDidHide") {
          keyboardOpenState = false;
          keyboardMetricsState = null;
        }
        for (const fn of [...(keyboardListeners.get(type) || [])]) fn(ev);
      };
      globalThis.__VSC_RESET_KEYBOARD__ = () => {
        keyboardOpenState = false;
        keyboardMetricsState = null;
      };
      const backListeners = new Set();
      export const BackHandler = {
        addEventListener(type, fn) {
          if (type === "hardwareBackPress") backListeners.add(fn);
          return { remove: () => backListeners.delete(fn) };
        },
      };
      globalThis.__VSC_EMIT_BACK__ = () => {
        for (const fn of [...backListeners]) {
          if (fn()) return true;
        }
        return false;
      };
    `,
  ],
  [
    STUB_CLIENT_URL,
    `
      import { useEffect, useRef } from "react";
      function getHarness() {
        return globalThis.__VSC_TEST_HARNESS__ || {};
      }
      export function useRpc(contract) {
        return async (input) => {
          const h = getHarness();
          if (!h.rpc) throw new Error("No rpc handler registered in test harness for " + contract.name);
          return await h.rpc(contract.name, input);
        };
      }
      export function useSubscription(contract, input, onEvent) {
        const onEventRef = useRef(onEvent);
        onEventRef.current = onEvent;
        const key = JSON.stringify(input);
        useEffect(() => {
          const h = getHarness();
          if (!h.subscribe) return undefined;
          return h.subscribe(contract.name, input, (ev) => onEventRef.current(ev));
        }, [contract.name, key]);
        const h = getHarness();
        return h.getSubscriptionState ? h.getSubscriptionState(contract.name, input) : { status: "live" };
      }
      export function useWorkspace(workspaceId, selector) {
        const h = getHarness();
        const ws = h.workspaces ? h.workspaces[workspaceId] : null;
        return ws ? selector(ws) : null;
      }
    `,
  ],
  [
    STUB_UI_URL,
    `
      import React from "react";
      const make = (name) => React.forwardRef((props, ref) => React.createElement(name, { ...props, ref }, props.children));
      export const Icon = (props) => React.createElement("Icon", props);
      export const Markdown = ({ children }) => React.createElement("HostMarkdown", { markdown: children }, children);
      export const ScrollView = make("ScrollView");
      export const TextInput = make("TextInput");
      export const Loading = () => React.createElement("Loading");
      export const SidebarRow = (props) => React.createElement("SidebarRow", props);
      export const Modal = Object.assign(
        ({ open, title, children, onOpenChange }) => open ? React.createElement("Modal", { title, onOpenChange }, children) : null,
        { Content: ({ children, ...rest }) => React.createElement("ModalContent", rest, children) }
      );
      export async function copyText(text) {
        const h = globalThis.__VSC_TEST_HARNESS__ || {};
        if (h.onCopy) await h.onCopy(text);
      }
      export function useToast() {
        const h = globalThis.__VSC_TEST_HARNESS__ || {};
        return {
          show: (msg, opts) => h.onToast && h.onToast({ level: "show", msg, opts }),
          error: (msg) => h.onToast && h.onToast({ level: "error", msg }),
        };
      }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") return { url: STUB_RN_URL, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client") return { url: STUB_CLIENT_URL, shortCircuit: true };
    if (specifier === "@getpaseo/plugin/client/ui") return { url: STUB_UI_URL, shortCircuit: true };

    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.(?:[cm]?js|json|node)$/i.test(specifier)) {
      try {
        return nextResolve(specifier + ".js", context);
      } catch {
        return nextResolve(specifier, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (STUBS.has(url)) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS.get(url),
      };
    }
    if (url.includes("/tests/.compiled/") && url.endsWith(".js")) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(fileURLToPath(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});
