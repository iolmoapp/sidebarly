import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { afterEach, describe, it } from "node:test";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface FakeElement {
  readonly $$typeof: symbol;
  readonly type: unknown;
  readonly props: Record<string, unknown>;
  readonly key: unknown;
}

const REACT_ELEMENT = Symbol.for("react.transitional.element");

function makeElement(type: unknown, props: Record<string, unknown>, key?: unknown): FakeElement {
  return {
    $$typeof: REACT_ELEMENT,
    type,
    props,
    key: key ?? null,
  };
}

let activeContextValue: unknown = null;
let reorderExecutorCalls: unknown[] = [];

const baseJsx: JsxFn = (type, props, key) => makeElement(type, props, key);
const baseJsxs: JsxFn = (type, props, key) => makeElement(type, props, key);

const mutableRuntime: {
  jsx: JsxFn;
  jsxs: JsxFn;
  Fragment: symbol;
  [key: symbol]: unknown;
} = {
  jsx: baseJsx,
  jsxs: baseJsxs,
  Fragment: Symbol.for("react.fragment"),
};

function resetRuntime(): void {
  mutableRuntime.jsx = baseJsx;
  mutableRuntime.jsxs = baseJsxs;
  for (const sym of Object.getOwnPropertySymbols(mutableRuntime)) {
    delete mutableRuntime[sym];
  }
  activeContextValue = null;
  reorderExecutorCalls = [];
}

const MOCK_MODULES = new Map<string, string>([
  [
    "mock:react/jsx-runtime",
    `
const rt = globalThis.__sidebarlyTestJsxRuntime;
export default rt;
export const jsx = (...args) => rt.jsx(...args);
export const jsxs = (...args) => rt.jsxs(...args);
export const Fragment = rt.Fragment;
`,
  ],
  [
    "mock:react",
    `
export const createContext = (defaultValue) => ({
  Provider: function MockProvider(props) { return props.children; },
  _defaultValue: defaultValue,
});
export const useContext = () => globalThis.__sidebarlyTestGetContext();
export const createElement = (type, props, ...children) => {
  const nextProps = { ...(props || {}) };
  if (children.length === 1) nextProps.children = children[0];
  else if (children.length > 1) nextProps.children = children;
  return globalThis.__sidebarlyTestMakeElement(type, nextProps, nextProps.key);
};
export const cloneElement = (el, props) =>
  globalThis.__sidebarlyTestMakeElement(el.type, { ...(el.props || {}), ...(props || {}) }, el.key);
export const isValidElement = (el) => Boolean(el && typeof el === "object" && "type" in el && "props" in el);
export const useCallback = (fn) => fn;
export const useEffect = () => {};
export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
export const useSyncExternalStore = (_sub, getSnap) => getSnap();
`,
  ],
  [
    "mock:react-native",
    `
export const Platform = { OS: "web" };
export const Alert = { alert: () => {} };
export const Pressable = function MockPressable(props) { return props; };
`,
  ],
  [
    "mock:@getpaseo/plugin/client/ui",
    `
export const Icon = function MockIcon(props) { return props; };
export const copyText = () => {};
`,
  ],
  [
    "mock:mobile-native-tabs",
    `
export const MobileNativeTabRowWrapper = function MobileNativeTabRowWrapper(p) { return p; };
export const MobileNativeTabTrailing = function MobileNativeTabTrailing(p) { return p; };
export const MobileTabSheetScrollLock = function MobileTabSheetScrollLock(p) { return p; };
export const lookupMobileSwitcherTab = () => null;
export const recordMobileSwitcherTabs = () => {};
export const setMobileNativeReorderExecutor = (fn) => globalThis.__sidebarlyTestRecordReorderExecutor(fn);
`,
  ],
  [
    "mock:touch-drag",
    `export const isTouchDevice = () => false;`,
  ],
  [
    "mock:web",
    `
export const installCompactUsageDomSync = () => () => {};
export const installTerminalConfirmBypass = () => () => {};
export const installTerminalTabCloseDomInterceptor = () => () => {};
`,
  ],
]);

(globalThis as Record<string, unknown>).__sidebarlyTestJsxRuntime = mutableRuntime;
(globalThis as Record<string, unknown>).__sidebarlyTestGetContext = () => activeContextValue;
(globalThis as Record<string, unknown>).__sidebarlyTestMakeElement = makeElement;
(globalThis as Record<string, unknown>).__sidebarlyTestRecordReorderExecutor = (fn: unknown) => {
  reorderExecutorCalls.push(fn);
};

type RegisterHooksFn = (hooks: {
  resolve?: (
    specifier: string,
    context: unknown,
    nextResolve: (specifier: string, context: unknown) => unknown,
  ) => unknown;
  load?: (
    url: string,
    context: unknown,
    nextLoad: (url: string, context: unknown) => unknown,
  ) => unknown;
}) => unknown;

const registerHooks = (nodeModule as unknown as { registerHooks: RegisterHooksFn }).registerHooks;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react/jsx-runtime") return { shortCircuit: true, url: "mock:react/jsx-runtime" };
    if (specifier === "react") return { shortCircuit: true, url: "mock:react" };
    if (specifier === "react-native") return { shortCircuit: true, url: "mock:react-native" };
    if (specifier === "@getpaseo/plugin/client/ui") {
      return { shortCircuit: true, url: "mock:@getpaseo/plugin/client/ui" };
    }
    if (specifier === "./mobile-native-tabs") return { shortCircuit: true, url: "mock:mobile-native-tabs" };
    if (specifier === "./touch-drag") return { shortCircuit: true, url: "mock:touch-drag" };
    if (specifier === "./web") return { shortCircuit: true, url: "mock:web" };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const source = MOCK_MODULES.get(url);
    if (source !== undefined) {
      return { shortCircuit: true, format: "module", source };
    }
    return nextLoad(url, context);
  },
});

const { installWorkspaceLauncher } = await import("../client/workspace-launcher.ts");

const fakeClient = {
  paseo: {
    hosts: {
      list: async () => ({ self: { serverId: "srv_local_v5" } }),
    },
  },
} as never;

/**
 * Exact simulation of Sidebarly v1.5.0–v1.5.2 (`workspaceLauncherPatch.v3`) multi-host bundle
 * including its flat-spread `TerminalTabCloseButtonWrapper` that crashed when paired with v1.5.3/v1.5.4.
 */
function installLegacyV3Launcher(): { cleanup: () => void; wrapperFn: unknown } {
  const V3_KEY = Symbol.for("sidebarly.workspaceLauncherPatch.v3");
  let installedWrapper: unknown = null;

  function TerminalTabCloseButtonWrapper(rawProps: Record<string, unknown>) {
    const {
      __sidebarlyOrigType: origType,
      __sidebarlyOrigJsx: origJsx,
      __sidebarlyHub: _hub,
      onPress: origOnPress,
      ...rest
    } = rawProps as {
      __sidebarlyOrigType: unknown;
      __sidebarlyOrigJsx: JsxFn;
      __sidebarlyHub: unknown;
      onPress?: (ev?: unknown) => void;
      [key: string]: unknown;
    };
    return origJsx(origType, { ...rest, onPress: origOnPress });
  }

  let state = mutableRuntime[V3_KEY] as
    | {
        origJsx: JsxFn;
        origJsxs: JsxFn;
        wrappedJsx: JsxFn;
        wrappedJsxs: JsxFn;
        refCount: number;
      }
    | undefined;

  if (!state) {
    const origJsx = mutableRuntime.jsx;
    const origJsxs = mutableRuntime.jsxs;
    const nextState = {
      origJsx,
      origJsxs,
      wrappedJsx: origJsx,
      wrappedJsxs: origJsxs,
      refCount: 0,
    };
    const wrapCall = (orig: JsxFn): JsxFn =>
      function legacyV3SidebarlyJsx(type, props, key) {
        if (
          nextState.refCount > 0 &&
          props &&
          typeof props === "object" &&
          type !== TerminalTabCloseButtonWrapper &&
          typeof props.onPress === "function" &&
          typeof props.accessibilityLabel === "string" &&
          /^close\b/i.test(props.accessibilityLabel)
        ) {
          return origJsx(
            TerminalTabCloseButtonWrapper,
            {
              ...props,
              __sidebarlyOrigType: type,
              __sidebarlyOrigJsx: origJsx,
              __sidebarlyHub: {},
            },
            key,
          );
        }
        return orig(type, props, key);
      };
    nextState.wrappedJsx = wrapCall(origJsx);
    nextState.wrappedJsxs = wrapCall(origJsxs);
    installedWrapper = nextState.wrappedJsx;
    mutableRuntime.jsx = nextState.wrappedJsx;
    mutableRuntime.jsxs = nextState.wrappedJsxs;
    mutableRuntime[V3_KEY] = nextState;
    state = nextState;
  }

  state.refCount += 1;
  return {
    wrapperFn: installedWrapper,
    cleanup: () => {
      state!.refCount = Math.max(0, state!.refCount - 1);
      if (state!.refCount === 0 && mutableRuntime[V3_KEY] === state) {
        reorderExecutorCalls.push("legacy-v3-cleared-reorder");
        if (mutableRuntime.jsx === state!.wrappedJsx) mutableRuntime.jsx = state!.origJsx;
        if (mutableRuntime.jsxs === state!.wrappedJsxs) mutableRuntime.jsxs = state!.origJsxs;
        delete mutableRuntime[V3_KEY];
      }
    },
  };
}

function renderTreeOnce(el: FakeElement): FakeElement {
  let cur = el;
  let guard = 0;
  while (typeof cur.type === "function" && cur.type.name !== "MockButton" && guard < 10) {
    cur = (cur.type as (p: Record<string, unknown>) => FakeElement)(cur.props);
    guard += 1;
  }
  return cur;
}

afterEach(() => {
  resetRuntime();
});

describe("workspaceLauncherPatch v5 cross-version multi-host interop", () => {
  it("prevents legacy v3 remote host connecting AFTER v5 from stacking a duplicate wrapper or crashing", () => {
    const stopV5 = installWorkspaceLauncher(fakeClient);
    const jsxAfterV5 = mutableRuntime.jsx;

    // Remote host running Sidebarly v1.5.2 (v3) connects 10s later over relay.
    const v3 = installLegacyV3Launcher();
    assert.equal(v3.wrapperFn, null, "legacy v3 must skip installing a duplicate wrapper");
    assert.equal(mutableRuntime.jsx, jsxAfterV5, "runtime.jsx must remain v5's wrapper");

    const MockButton = function MockButton(p: Record<string, unknown>) {
      return p;
    };
    const pressed: string[] = [];
    const el = mutableRuntime.jsx(MockButton, {
      accessibilityLabel: "Close search match bar",
      onPress: () => pressed.push("orig"),
    }) as FakeElement;

    // Wrapper props are nested (not flat), so no sibling/legacy matcher can match Close button props on the wrapper.
    assert.equal(typeof el.props.onPress, "undefined");
    assert.equal(typeof el.props.accessibilityLabel, "undefined");
    assert.ok(el.props.origProps && typeof el.props.origProps === "object");

    const rendered = renderTreeOnce(el);
    assert.equal(rendered.type, MockButton);
    (rendered.props.onPress as () => void)();
    assert.deepEqual(pressed, ["orig"]);

    // Disconnecting the legacy v3 host must not clear v5's reorder executor or remove the sentinel.
    v3.cleanup();
    assert.ok(!reorderExecutorCalls.includes("legacy-v3-cleared-reorder"));
    assert.ok(mutableRuntime[Symbol.for("sidebarly.workspaceLauncherPatch.v3")]);

    stopV5();
    assert.equal(mutableRuntime.jsx, baseJsx);
    assert.equal(mutableRuntime[Symbol.for("sidebarly.workspaceLauncherPatch.v3")], undefined);
  });

  it("deactivates legacy v3 installed BEFORE v5 and keeps subsequent v3 hosts neutralized", () => {
    const v3First = installLegacyV3Launcher();
    assert.notEqual(v3First.wrapperFn, null);

    const stopV5 = installWorkspaceLauncher(fakeClient);
    const jsxAfterV5 = mutableRuntime.jsx;

    // A second v3 host connecting later must hit the inert sentinel, not re-activate v3First.
    const v3Second = installLegacyV3Launcher();
    assert.equal(v3Second.wrapperFn, null);
    assert.equal(mutableRuntime.jsx, jsxAfterV5);

    const MockButton = function MockButton(p: Record<string, unknown>) {
      return p;
    };
    const el = mutableRuntime.jsx(MockButton, {
      accessibilityLabel: "Close panel",
      onPress: () => {},
    }) as FakeElement;

    // Must render cleanly without ever throwing `TypeError: origJsx is not a function`.
    const rendered = renderTreeOnce(el);
    assert.equal(rendered.type, MockButton);

    // First v3 unmounting must not disrupt v5.
    v3First.cleanup();
    assert.equal(mutableRuntime.jsx, jsxAfterV5);

    v3Second.cleanup();
    stopV5();
  });

  it("never double-wraps or clobbers a legacy flat-prop TerminalTabCloseButtonWrapper if one ever runs above v5", () => {
    const stopV5 = installWorkspaceLauncher(fakeClient);
    const MockButton = function MockButton(p: Record<string, unknown>) {
      return p;
    };

    function TerminalTabCloseButtonWrapper(rawProps: Record<string, unknown>) {
      const {
        __sidebarlyOrigType: origType,
        __sidebarlyOrigJsx: origJsx,
        __sidebarlyHub: _hub,
        ...rest
      } = rawProps as {
        __sidebarlyOrigType: unknown;
        __sidebarlyOrigJsx: JsxFn;
        __sidebarlyHub: unknown;
        [key: string]: unknown;
      };
      return origJsx(origType, rest);
    }

    // Feed a legacy flat-prop wrapper element directly through v5's jsx wrapper.
    const el = mutableRuntime.jsx(TerminalTabCloseButtonWrapper, {
      accessibilityLabel: "Close terminal",
      onPress: () => {},
      __sidebarlyOrigType: MockButton,
      __sidebarlyOrigJsx: baseJsx,
      __sidebarlyHub: {},
    }) as FakeElement;

    // v5 must pass it straight through untouched so __sidebarlyOrigJsx stays intact.
    assert.equal(el.type, TerminalTabCloseButtonWrapper);
    assert.equal(el.props.__sidebarlyOrigJsx, baseJsx);
    const rendered = renderTreeOnce(el);
    assert.equal(rendered.type, MockButton);

    stopV5();
  });

  it("forwards cloned props and falls back safely if origFn is missing on v5 TerminalTabCloseButtonWrapper", () => {
    const stopV5 = installWorkspaceLauncher(fakeClient);
    const MockButton = function MockButton(p: Record<string, unknown>) {
      return p;
    };

    const el = mutableRuntime.jsx(MockButton, {
      accessibilityLabel: "Close dialog",
      onPress: () => {},
    }) as FakeElement;

    const Wrapper = el.type as (p: Record<string, unknown>) => FakeElement;
    // Simulate a parent cloning hover handlers AND stripping/omitting origFn.
    const rendered = Wrapper({
      ...el.props,
      origFn: undefined,
      onMouseEnter: () => {},
    });
    assert.equal(rendered.type, MockButton);
    assert.equal(typeof rendered.props.onMouseEnter, "function");
    assert.equal(typeof rendered.props.onPress, "function");

    stopV5();
  });

  it("supports multiple v5 hosts and restores runtime cleanly on full unmount", () => {
    const stop1 = installWorkspaceLauncher(fakeClient);
    const jsx1 = mutableRuntime.jsx;
    const stop2 = installWorkspaceLauncher(fakeClient);
    assert.equal(mutableRuntime.jsx, jsx1, "second v5 host reuses single wrapper slot");

    stop1();
    assert.equal(mutableRuntime.jsx, jsx1, "first unmount keeps second host active");
    assert.ok(mutableRuntime[Symbol.for("sidebarly.workspaceLauncherPatch.v3")]);

    stop2();
    assert.equal(mutableRuntime.jsx, baseJsx, "final unmount restores original jsx");
    assert.equal(mutableRuntime[Symbol.for("sidebarly.workspaceLauncherPatch.v5")], undefined);
    assert.equal(mutableRuntime[Symbol.for("sidebarly.workspaceLauncherPatch.v3")], undefined);
  });
});
