import { useCallback, useEffect, useId, useState } from "react";
import { isRegistered } from "@tauri-apps/plugin-global-shortcut";
import { useTranslations } from "use-intl";
import {
  cancelTalkKeyCapture,
  captureTalkKey,
  getRecorderShortcuts,
  getTalkSettings,
  setRecorderShortcut,
  setTalkSettings,
  TALK_KEY_CHANGED,
  type RecorderShortcutAction,
  type RecorderShortcutDto,
  type TalkKey,
  type TalkSettingsDto,
} from "../../lib/bridge";
import { formatHotkey, hotkeyKeycaps as keycaps } from "../../lib/hotkey";
import { Icon } from "./ui";

/** Rows in order; label and hint are `desktop.shortcuts.rows.<action>`. */
const ROWS: RecorderShortcutAction[] = [
  "screenshot_area",
  "screenshot_display",
  "annotation",
  "pause",
  "mic",
  "camera",
  "clipboard_history",
];

const NAMED_TALK_KEYS = ["option", "right_option", "control", "fn", "right_shift"] as const;
type NamedTalkKey = (typeof NAMED_TALK_KEYS)[number];

/** Keycaps for a talk key: one key, held or pressed twice. Names from `talk.keys`. */
function talkKeycaps(key: TalkKey, name: (key: NamedTalkKey) => string): string[] {
  if (key === "off") return [];
  return [(NAMED_TALK_KEYS as readonly string[]).includes(key) ? name(key as NamedTalkKey) : key.toUpperCase()];
}

function hotkeyFromEvent(e: KeyboardEvent): string | null {
  if (["Meta", "Control", "Alt", "Shift"].includes(e.key)) return null;
  const parts: string[] = [];
  if (e.metaKey) parts.push("Meta");
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;
  parts.push(e.code);
  return parts.join("+");
}

/**
 * Shortcut rows: label, keycaps, a clear ×. Click the field and press
 * the keys. The start/stop hotkey lives in the same list and reuses the
 * existing update path; the screenshot keys and recording actions go through
 * `set_recorder_shortcut`.
 */
export function ShortcutsEditor({
  stopHotkey,
  onStopHotkeyChange,
  clipboardEnabled = true,
  onChange,
}: {
  stopHotkey: string;
  onStopHotkeyChange: (hotkey: string) => Promise<void>;
  /** Whether clipboard history is enabled (when false, its key is dormant, not clashed). */
  clipboardEnabled?: boolean;
  /** Called with the fresh rows after any change. */
  onChange?: (rows: RecorderShortcutDto[]) => void;
}) {
  const t = useTranslations("desktop.shortcuts");
  const idPrefix = useId();
  const [rows, setRows] = useState<RecorderShortcutDto[]>([]);
  const [stopRegistered, setStopRegistered] = useState(true);
  const [listening, setListening] = useState<RecorderShortcutAction | "stop" | "talk" | null>(null);
  const [talk, setTalk] = useState<TalkSettingsDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    getRecorderShortcuts()
      .then((next) => {
        setRows(next);
        onChange?.(next);
      })
      .catch((err) => setError(String(err)));
  }, [onChange]);
  useEffect(refresh, [refresh, clipboardEnabled]);

  useEffect(() => {
    if (!stopHotkey) {
      setStopRegistered(true);
      return;
    }
    let cancelled = false;
    isRegistered(stopHotkey)
      .then((ok) => {
        if (!cancelled) setStopRegistered(ok);
      })
      .catch(() => {
        if (!cancelled) setStopRegistered(true);
      });
    return () => {
      cancelled = true;
    };
  }, [stopHotkey]);

  const refreshTalk = useCallback(() => {
    getTalkSettings()
      .then(setTalk)
      .catch(() => setTalk(null));
  }, []);
  useEffect(refreshTalk, [refreshTalk]);

  const talkChanged = useCallback(() => {
    refreshTalk();
    window.dispatchEvent(new Event(TALK_KEY_CHANGED));
  }, [refreshTalk]);

  // The talk key is read by the app itself, so Fn and left or right
  // modifiers can be told apart; the page only shows that it is listening.
  const recordTalkKey = useCallback(async () => {
    setError(null);
    setListening("talk");
    try {
      await captureTalkKey();
    } catch (err) {
      setError(String(err));
    } finally {
      // A newer field may have taken over; leave it listening.
      setListening((current) => (current === "talk" ? null : current));
      talkChanged();
    }
  }, [talkChanged]);

  // Leaving the Talk field (another field, another tab, closing Settings)
  // stops the native capture, so a later key press elsewhere is not saved.
  useEffect(() => {
    if (listening !== "talk") return;
    return () => {
      void cancelTalkKeyCapture();
    };
  }, [listening]);

  const clearTalkKey = useCallback(async () => {
    setError(null);
    try {
      await setTalkSettings({ key: "off" });
    } catch (err) {
      setError(String(err));
    } finally {
      talkChanged();
    }
  }, [talkChanged]);

  const commit = useCallback(
    async (target: RecorderShortcutAction | "stop", hotkey: string) => {
      setBusy(true);
      setError(null);
      try {
        if (target === "stop") {
          if (!hotkey) throw new Error(t("stopNeedsKey"));
          await onStopHotkeyChange(hotkey);
        } else {
          await setRecorderShortcut(target, hotkey);
        }
        refresh();
      } catch (err) {
        setError(String(err));
      } finally {
        setBusy(false);
        setListening(null);
      }
    },
    [onStopHotkeyChange, refresh, t],
  );

  useEffect(() => {
    if (!listening || listening === "talk") return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setListening(null);
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && listening !== "stop") {
        void commit(listening, "");
        return;
      }
      const hotkey = hotkeyFromEvent(e);
      if (hotkey) void commit(listening, hotkey);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, commit]);

  const keyField = ({
    active,
    caps,
    label,
    onClick,
    onClear,
    pressText,
    warning,
    warningId,
  }: {
    active: boolean;
    caps: string[];
    label: string;
    onClick: () => void;
    onClear?: () => void;
    pressText: string;
    warning?: string;
    warningId?: string;
  }) => (
    <>
      <div
        className={`flex h-11 w-full items-center gap-2 rounded-xl border bg-surface px-2.5 transition-colors ${
          active ? "border-flash-500 ring-2 ring-flash-500/25" : "border-subtle"
        }`}
      >
        <button
          type="button"
          disabled={busy}
          onClick={onClick}
          aria-label={label}
          aria-describedby={warning ? warningId : undefined}
          className="flex h-full min-w-0 flex-1 items-center text-left"
        >
          {active ? (
            <span className="text-[12px] text-ink-secondary">{pressText}</span>
          ) : caps.length === 0 ? (
            <span className="text-[12px] text-ink-secondary">{t("clickToSet")}</span>
          ) : (
            <span className="flex items-center gap-1">
              {caps.map((cap, i) => (
                <kbd
                  key={`${cap}-${i}`}
                  className="inline-flex h-7 min-w-[26px] items-center justify-center whitespace-nowrap rounded-md border border-strong bg-row px-1.5 font-sans text-[12px] font-semibold text-ink-text"
                >
                  {cap}
                </kbd>
              ))}
            </span>
          )}
        </button>
        {onClear && caps.length > 0 && !active && (
          <button
            type="button"
            disabled={busy}
            onClick={onClear}
            aria-label={t("clearLabel")}
            title={t("clear")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-ink-text text-canvas hover:bg-ink-text/80"
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
      {warning && (
        <p id={warningId} className="mt-1 text-[12px] leading-snug text-flash-600">
          {warning}
        </p>
      )}
    </>
  );

  const field = (target: RecorderShortcutAction | "stop", hotkey: string, clearable: boolean, registered = true) => {
    const name = target === "stop" ? t("stopName") : t(`rows.${target}.label`);
    const unregistered = Boolean(hotkey) && !registered;
    return keyField({
      active: listening === target,
      caps: keycaps(hotkey),
      label: hotkey ? t("fieldLabelSet", { name, hotkey: formatHotkey(hotkey) }) : t("fieldLabel", { name }),
      onClick: () => setListening(listening === target ? null : target),
      onClear: clearable ? () => void commit(target as RecorderShortcutAction, "") : undefined,
      pressText: t("pressKeys"),
      warning: unregistered ? t("notRegistered") : undefined,
      warningId: `${idPrefix}-${target}-warning`,
    });
  };

  return (
    <div>
      <Row label={t("startStop")} hint={t("worksAnywhere")}>
        {field("stop", stopHotkey, false, stopRegistered)}
      </Row>
      {talk?.supported && (
        <Row label={t("talk.label")} hint={t("talk.hint")}>
          {keyField({
            active: listening === "talk",
            caps: talkKeycaps(talk.key, (key) => t(`talk.keys.${key}`)),
            label:
              talk.key === "off"
                ? t("fieldLabel", { name: t("talk.label") })
                : t("fieldLabelSet", {
                    name: t("talk.label"),
                    hotkey: talkKeycaps(talk.key, (key) => t(`talk.keys.${key}`)).join(" "),
                  }),
            onClick: () => (listening === "talk" ? void cancelTalkKeyCapture() : void recordTalkKey()),
            onClear: () => void clearTalkKey(),
            pressText: t("talk.press"),
          })}
        </Row>
      )}
      {ROWS.map((action) => {
        const current = rows.find((r) => r.action === action);
        const dormant = action === "clipboard_history" && !clipboardEnabled;
        return (
          <Row key={action} label={t(`rows.${action}.label`)} hint={t(`rows.${action}.hint`)}>
            {field(action, current?.hotkey ?? "", true, dormant ? true : (current?.registered ?? true))}
          </Row>
        );
      })}
      {error && <p className="px-5 pb-2 text-[12px] text-flash-600">{error}</p>}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-5 py-2">
      <div className="w-[96px] shrink-0">
        <div className="text-[14px] font-semibold leading-tight text-ink-text">{label}</div>
        <div className="text-[11px] leading-snug text-ink-secondary">{hint}</div>
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
