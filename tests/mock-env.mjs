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
import { resolveDevPaths } from "../tools/dev-toolchain.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, "..");
const DEV_PATHS = resolveDevPaths();
const LOCAL_RESOLVE_PARENT_URL = fs.existsSync(DEV_PATHS.nodeModulesDir)
  ? pathToFileURL(path.join(path.dirname(DEV_PATHS.nodeModulesDir), "__mock_env_resolve__.mjs")).href
  : "";
const COMPILED_DIR_URL_PREFIX = (() => {
  const href = pathToFileURL(DEV_PATHS.compiledDir).href;
  return href.endsWith("/") ? href : `${href}/`;
})();
const IS_WIN32 = process.platform === "win32";
const COMPILED_DIR_URL_PREFIX_LOWER = COMPILED_DIR_URL_PREFIX.toLowerCase();

function isCompiledModuleUrl(url) {
  if (!url.endsWith(".js")) return false;
  if (url.includes("/tests/.compiled/")) return true;
  if (!COMPILED_DIR_URL_PREFIX) return false;
  return IS_WIN32
    ? url.toLowerCase().startsWith(COMPILED_DIR_URL_PREFIX_LOWER)
    : url.startsWith(COMPILED_DIR_URL_PREFIX);
}
const STUB_RN_URL = pathToFileURL(path.join(TESTS_DIR, "__stub_react_native__.mjs")).href;
const STUB_CLIENT_URL = pathToFileURL(path.join(TESTS_DIR, "__stub_paseo_client__.mjs")).href;
const STUB_UI_URL = pathToFileURL(path.join(TESTS_DIR, "__stub_paseo_ui__.mjs")).href;

const STUBS = new Map([
  [
    STUB_RN_URL,
    `
      import React, { useImperativeHandle } from "react";
      const make = (name) => React.forwardRef((props, ref) => React.createElement(name, { ...props, ref }, props.children));
      const measure = (testID, cb) => {
        const h = globalThis.__VSC_TEST_HARNESS__ || {};
        if (typeof h.onMeasureInWindow === "function") {
          const rect = h.onMeasureInWindow({ testID }, cb);
          if (rect && typeof cb === "function") {
            cb(rect.x ?? 0, rect.y ?? 0, rect.width ?? 390, rect.height ?? 740);
          }
        }
      };
      export const View = React.forwardRef((props, ref) => {
        useImperativeHandle(ref, () => ({
          measureInWindow(cb) { measure(props.testID, cb); },
        }), [props.testID]);
        return React.createElement("View", props, props.children);
      });
      export const KeyboardAvoidingView = make("KeyboardAvoidingView");
      export const PanResponder = {
        create(config) {
          return {
            panHandlers: {
              onStartShouldSetResponder: (event) => config.onStartShouldSetPanResponder?.(event, event?.gestureState || {}) || false,
              onMoveShouldSetResponder: (event) => config.onMoveShouldSetPanResponder?.(event, event?.gestureState || {}) || false,
              onResponderMove: (event) => config.onPanResponderMove?.(event, event?.gestureState || {}),
              onResponderRelease: (event) => config.onPanResponderRelease?.(event, event?.gestureState || {}),
              onResponderTerminate: (event) => config.onPanResponderTerminate?.(event, event?.gestureState || {}),
            },
          };
        },
      };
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
      export const Image = make("Image");
      export const Linking = {
        async openURL(url) {
          const h = globalThis.__VSC_TEST_HARNESS__ || {};
          if (typeof h.onRnLinkingOpenUrl === "function") await h.onRnLinkingOpenUrl(url);
          else if (typeof h.onOpenUrl === "function") await h.onOpenUrl(url);
        },
        async canOpenURL() {
          return true;
        },
      };
      export const ScrollView = React.forwardRef((props, ref) => {
        useImperativeHandle(ref, () => {
          const h = globalThis.__VSC_TEST_HARNESS__ || {};
          if (h.disableScrollRef) return {};
          const handle = {
            measureInWindow(cb) {
              measure(props.testID, cb);
            },
            scrollToEnd(opts) {
              const cur = globalThis.__VSC_TEST_HARNESS__ || {};
              if (cur.onScrollToEnd) cur.onScrollToEnd({ testID: props.testID, opts });
            },
            scrollTo(opts) {
              const cur = globalThis.__VSC_TEST_HARNESS__ || {};
              if (cur.onScrollTo) cur.onScrollTo({ testID: props.testID, opts });
            },
          };
          if (!h.disableNativeScrollRef) {
            handle.getNativeScrollRef = () => ({
              measureInWindow(cb) { measure(props.testID, cb); },
            });
          }
          return handle;
        }, [props.testID]);
        return React.createElement("ScrollView", props, props.children);
      });
      export const TextInput = React.forwardRef((props, ref) => {
        useImperativeHandle(ref, () => ({
          measureInWindow(cb) { measure(props.testID, cb); },
          focus() {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (typeof h.onInputFocus === "function") h.onInputFocus({ testID: props.testID });
          },
          blur() {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (typeof h.onInputBlur === "function") h.onInputBlur({ testID: props.testID });
          },
          clear() {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (typeof h.onInputClear === "function") h.onInputClear({ testID: props.testID });
          },
          setSelection(start, end) {
            const h = globalThis.__VSC_TEST_HARNESS__ || {};
            if (typeof h.onSetSelection === "function") {
              h.onSetSelection({ testID: props.testID, start, end });
            }
          },
        }), [props.testID]);
        return React.createElement("TextInput", props, props.children);
      });

      const activeAnimations = new Set();
      class AnimatedNode {
        __isAnimatedNode = true;
        __getValue() { return 0; }
        _subscribe() { return () => {}; }
      }
      class AnimatedInterpolation extends AnimatedNode {
        constructor(parent, config) {
          super();
          this._parent = parent;
          this._config = config || {};
        }
        __getValue() {
          const v = Number(this._parent.__getValue());
          const inR = Array.isArray(this._config.inputRange) ? this._config.inputRange : [0, 1];
          const outR = Array.isArray(this._config.outputRange) ? this._config.outputRange : [0, 1];
          if (inR.length === 0 || outR.length === 0) return v;
          const clamp = (this._config.extrapolate || "extend") === "clamp";
          if (v <= inR[0]) {
            if (clamp || inR.length < 2) return outR[0];
          }
          const last = inR.length - 1;
          if (v >= inR[last]) {
            if (clamp || inR.length < 2) return outR[Math.min(last, outR.length - 1)];
          }
          let idx = 0;
          while (idx < inR.length - 2 && v > inR[idx + 1]) idx += 1;
          const x0 = inR[idx];
          const x1 = inR[idx + 1] ?? x0;
          const y0 = outR[idx] ?? outR[0];
          const y1 = outR[idx + 1] ?? y0;
          const span = x1 - x0;
          const t = span === 0 ? 0 : (v - x0) / span;
          return y0 + (y1 - y0) * t;
        }
        _subscribe(fn) {
          return this._parent._subscribe(() => fn(this.__getValue()));
        }
      }
      class AnimatedValue extends AnimatedNode {
        constructor(initial = 0) {
          super();
          this._value = Number(initial);
          this._listeners = new Set();
          this._namedListeners = new Map();
          this._nextListenerId = 1;
          this._activeAnim = null;
        }
        __getValue() {
          return this._value;
        }
        _subscribe(fn) {
          this._listeners.add(fn);
          return () => this._listeners.delete(fn);
        }
        addListener(cb) {
          const id = String(this._nextListenerId++);
          if (typeof cb === "function") {
            const wrapped = (val) => cb({ value: val });
            this._namedListeners.set(id, wrapped);
            this._listeners.add(wrapped);
          }
          return id;
        }
        removeListener(id) {
          const fn = this._namedListeners.get(String(id));
          if (fn) {
            this._namedListeners.delete(String(id));
            this._listeners.delete(fn);
          }
        }
        removeAllListeners() {
          for (const fn of this._namedListeners.values()) {
            this._listeners.delete(fn);
          }
          this._namedListeners.clear();
        }
        _notify() {
          for (const fn of [...this._listeners]) fn(this._value);
        }
        _setFrameValue(next) {
          const n = Number(next);
          if (this._value === n) return;
          this._value = n;
          this._notify();
        }
        setValue(next) {
          if (this._activeAnim) {
            this._activeAnim.stop();
          }
          this._setFrameValue(next);
        }
        stopAnimation(cb) {
          if (this._activeAnim) {
            this._activeAnim.stop();
          }
          if (typeof cb === "function") cb(this._value);
        }
        interpolate(config) {
          return new AnimatedInterpolation(this, config);
        }
      }
      function collectAnimatedNodes(input, out = new Set()) {
        if (!input || typeof input !== "object") return out;
        if (input.__isAnimatedNode) {
          out.add(input);
          return out;
        }
        if (Array.isArray(input)) {
          for (const item of input) collectAnimatedNodes(item, out);
          return out;
        }
        for (const val of Object.values(input)) collectAnimatedNodes(val, out);
        return out;
      }
      function resolveAnimatedStyle(input) {
        if (!input || typeof input !== "object") return input;
        if (input.__isAnimatedNode) return input.__getValue();
        if (Array.isArray(input)) return input.map((item) => resolveAnimatedStyle(item));
        const resolved = {};
        for (const [k, v] of Object.entries(input)) {
          resolved[k] = resolveAnimatedStyle(v);
        }
        return resolved;
      }
      const AnimatedView = React.forwardRef((props, ref) => {
        const [, forceTick] = React.useState(0);
        React.useEffect(() => {
          const nodes = [...collectAnimatedNodes(props.style)];
          if (nodes.length === 0) return undefined;
          const unsubs = nodes.map((n) => n._subscribe(() => forceTick((c) => c + 1)));
          return () => {
            for (const u of unsubs) u();
          };
        }, [props.style]);
        const resolvedStyle = resolveAnimatedStyle(props.style);
        return React.createElement(View, { ...props, style: resolvedStyle, ref }, props.children);
      });
      function createTimingAnimation(val, config = {}) {
        let entry = null;
        return {
          start(cb) {
            if (val._activeAnim) {
              val._activeAnim.stop();
            }
            const toValue = Number(config.toValue ?? 0);
            const duration = Math.max(0, Number(config.duration ?? 180));
            const easing = typeof config.easing === "function" ? config.easing : (t) => t;
            if (duration <= 0) {
              val._setFrameValue(toValue);
              if (typeof cb === "function") cb({ finished: true });
              return;
            }
            const currentEntry = {
              val,
              fromValue: val.__getValue(),
              toValue,
              duration,
              elapsed: 0,
              easing,
              cb,
              done: false,
              stop() {
                if (currentEntry.done) return;
                currentEntry.done = true;
                activeAnimations.delete(currentEntry);
                if (val._activeAnim === currentEntry) val._activeAnim = null;
                if (typeof cb === "function") cb({ finished: false });
              },
            };
            entry = currentEntry;
            val._activeAnim = currentEntry;
            activeAnimations.add(currentEntry);
          },
          stop() {
            if (entry) entry.stop();
          },
        };
      }
      export const Easing = {
        linear: (t) => t,
        ease: (t) => t * (2 - t),
        quad: (t) => t * t,
        cubic: (t) => t * t * t,
        out: (fn) => (t) => 1 - fn(1 - t),
        in: (fn) => (t) => fn(t),
        inOut: (fn) => (t) => (t < 0.5 ? fn(t * 2) / 2 : 1 - fn((1 - t) * 2) / 2),
        bezier: () => (t) => t,
      };
      export const Animated = {
        Value: AnimatedValue,
        View: AnimatedView,
        timing: createTimingAnimation,
        spring(value, config = {}) {
          return createTimingAnimation(value, { ...config, duration: 180 });
        },
        parallel(anims) {
          let stopped = false;
          return {
            start(cb) {
              if (!Array.isArray(anims) || anims.length === 0) {
                if (typeof cb === "function") cb({ finished: true });
                return;
              }
              let remaining = anims.length;
              let allFinished = true;
              for (const anim of anims) {
                anim.start((res) => {
                  if (!res?.finished) allFinished = false;
                  remaining -= 1;
                  if (remaining === 0 && typeof cb === "function") {
                    cb({ finished: !stopped && allFinished });
                  }
                });
              }
            },
            stop() {
              stopped = true;
              if (Array.isArray(anims)) {
                for (const anim of anims) anim.stop();
              }
            },
          };
        },
      };
      globalThis.__VSC_ADVANCE_ANIMATIONS__ = (deltaMs = 16) => {
        const step = Math.max(0, Number(deltaMs) || 0);
        for (const entry of [...activeAnimations]) {
          if (entry.done) continue;
          entry.elapsed = Math.min(entry.duration, entry.elapsed + step);
          if (entry.elapsed >= entry.duration) {
            entry.done = true;
            activeAnimations.delete(entry);
            if (entry.val._activeAnim === entry) entry.val._activeAnim = null;
            entry.val._setFrameValue(entry.toValue);
            if (typeof entry.cb === "function") entry.cb({ finished: true });
          } else {
            const rawT = entry.elapsed / entry.duration;
            const eased = entry.easing(Math.max(0, Math.min(1, rawT)));
            entry.val._setFrameValue(entry.fromValue + (entry.toValue - entry.fromValue) * eased);
          }
        }
      };
      globalThis.__VSC_GET_ACTIVE_ANIMATION_COUNT__ = () => activeAnimations.size;
      globalThis.__VSC_RESET_ANIMATIONS__ = () => {
        for (const entry of [...activeAnimations]) entry.stop();
        activeAnimations.clear();
      };

      let reduceMotionState = false;
      const reduceMotionListeners = new Set();
      export const AccessibilityInfo = {
        async isReduceMotionEnabled() {
          return reduceMotionState;
        },
        addEventListener(type, fn) {
          if (type === "reduceMotionChanged") reduceMotionListeners.add(fn);
          return { remove: () => reduceMotionListeners.delete(fn) };
        },
      };
      globalThis.__VSC_SET_REDUCE_MOTION__ = (next) => {
        reduceMotionState = Boolean(next);
        for (const fn of [...reduceMotionListeners]) fn(reduceMotionState);
      };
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
      export const Platform = { OS: "ios", select: (obj) => obj[Platform.OS] ?? obj.default };
      export const Dimensions = {
        get(dim = "window") {
          const h = globalThis.__VSC_TEST_HARNESS__ || {};
          const w = typeof h.windowWidth === "number" ? h.windowWidth : 390;
          const ht = typeof h.windowHeight === "number" ? h.windowHeight : 844;
          return { width: w, height: ht, scale: 3, fontScale: 1 };
        },
        addEventListener() {
          return { remove: () => {} };
        },
      };
      export function useWindowDimensions() {
        return Dimensions.get("window");
      }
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
      export function useWorkspaces(query = {}) {
        const h = getHarness();
        const snapshots = Array.isArray(h.workspaceSnapshots) ? h.workspaceSnapshots : [];
        const hostsFilter = Array.isArray(query?.hosts) ? query.hosts : null;
        const filtered = snapshots.filter((ws) => {
          if (!ws) return false;
          if (hostsFilter && !hostsFilter.includes(ws.hostId)) return false;
          if (typeof query?.where === "function" && !query.where(ws)) return false;
          return true;
        });
        return filtered.map((ws) => ws.ref || {
          kind: "workspace",
          key: String(ws.hostId || "") + ":" + String(ws.id || ""),
          hostId: String(ws.hostId || ""),
          id: String(ws.id || ""),
        });
      }
      export function usePaseo() {
        const h = getHarness();
        return h.paseo || null;
      }
      export async function openExternalUrl(url) {
        const h = getHarness();
        if (typeof h.onOpenExternalUrl === "function") await h.onOpenExternalUrl(url);
        else if (typeof h.onOpenUrl === "function") await h.onOpenUrl(url);
      }
      function lookupNested(obj, key) {
        let cur = obj;
        for (const part of String(key).split(".")) {
          if (!cur || typeof cur !== "object") return undefined;
          cur = cur[part];
        }
        return typeof cur === "string" ? cur : undefined;
      }
      function interpolate(template, options) {
        if (!options || typeof options !== "object") return template;
        return String(template).replace(/\\{\\{\\s*([^},\\s]+)\\s*\\}\\}/g, (_, name) =>
          options[name] !== undefined && options[name] !== null ? String(options[name]) : ""
        );
      }
      function resolveLocaleKey(resources, locale) {
        if (resources[locale]) return locale;
        const base = String(locale || "en").split("-")[0];
        if (resources[base]) return base;
        return "en";
      }
      export function defineTranslations(definition) {
        const resources = definition?.resources || { en: {} };
        return {
          resources,
          message(key, options) {
            return Object.freeze({ __pluginMessage: true, resources, key, options });
          },
        };
      }
      export function resolveStubPluginText(text, localeOverride) {
        if (typeof text === "string") return text;
        if (text && typeof text === "object" && text.__pluginMessage) {
          const h = getHarness();
          const locale = localeOverride || h.locale || "zh";
          const lang = resolveLocaleKey(text.resources, locale);
          const raw =
            lookupNested(text.resources[lang], text.key) ??
            lookupNested(text.resources.en, text.key) ??
            text.key;
          return interpolate(raw, text.options);
        }
        return String(text ?? "");
      }
      export function useTranslation(messages) {
        const h = getHarness();
        const locale = h.locale || "zh";
        const lang = resolveLocaleKey(messages.resources, locale);
        return {
          locale,
          t(key, options) {
            const raw =
              lookupNested(messages.resources[lang], key) ??
              lookupNested(messages.resources.en, key) ??
              key;
            return interpolate(raw, options);
          },
        };
      }
    `,
  ],
  [
    STUB_UI_URL,
    `
      import React, { useImperativeHandle, useRef, useState } from "react";
      const make = (name) => React.forwardRef((props, ref) => React.createElement(name, { ...props, ref }, props.children));
      export const Icon = (props) => React.createElement("Icon", props);
      export const HtmlFrame = (props) => React.createElement("HtmlFrame", props);
      export const Markdown = ({ children }) => React.createElement("HostMarkdown", { markdown: children }, children);
      export const ScrollView = make("ScrollView");
      export const TextInput = make("TextInput");
      export const Loading = () => React.createElement("Loading");
      export const SidebarRow = (props) => React.createElement("SidebarRow", props);
      export const ExternalLink = ({ href, children, onError, ...rest }) =>
        React.createElement("ExternalLink", { href, onError, ...rest }, children);
      export const SettingsSection = ({ title, info, trailing, children, testID }) =>
        React.createElement("SettingsSection", { title, info, trailing, testID }, children);
      export const SettingsCard = ({ children, testID }) =>
        React.createElement("SettingsCard", { testID }, children);
      export const SettingsRow = ({ label, hint, error, children, testID }) =>
        React.createElement("SettingsRow", { label, hint, error, testID }, children);
      export const SettingsSwitch = (props) => React.createElement("SettingsSwitch", props);
      export const SettingsSelect = (props) => React.createElement("SettingsSelect", props);
      export const SettingsInput = React.forwardRef((props, ref) => {
        const textRef = useRef(props.initialValue ?? "");
        const [, forceRender] = useState(0);
        useImperativeHandle(ref, () => ({
          focus() {},
          blur() {},
          getText() { return textRef.current; },
          replaceText(next) { textRef.current = String(next ?? ""); forceRender((n) => n + 1); },
        }), []);
        return React.createElement("SettingsInput", {
          ...props,
          currentText: textRef.current,
          onChangeText(next) {
            textRef.current = String(next ?? "");
            props.onChangeText?.(next);
          },
        });
      });
      export const SettingsAction = (props) => React.createElement("SettingsAction", props);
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
    if (specifier.startsWith("#bridge/")) {
      const subPath = specifier.slice("#bridge/".length);
      const targetRel = /\.[cm]?js$/i.test(subPath) ? subPath : `${subPath}.mjs`;
      return {
        url: pathToFileURL(path.join(REPO_ROOT, "server", "lib", targetRel)).href,
        shortCircuit: true,
      };
    }

    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.(?:[cm]?js|json|node)$/i.test(specifier)) {
      try {
        return nextResolve(specifier + ".js", context);
      } catch {
        return nextResolve(specifier, context);
      }
    }

    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const isBarePackage =
        !specifier.startsWith(".") &&
        !specifier.startsWith("#") &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("file:") &&
        !path.isAbsolute(specifier);
      if (isBarePackage && LOCAL_RESOLVE_PARENT_URL) {
        return nextResolve(specifier, { ...context, parentURL: LOCAL_RESOLVE_PARENT_URL });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (STUBS.has(url)) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS.get(url),
      };
    }
    if (isCompiledModuleUrl(url)) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(fileURLToPath(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});
