import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  StorageCleanupReport,
  StorageCleanupSettings,
} from "@t3tools/contracts";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type SaveOptions = Parameters<ReturnType<typeof useUpdateScopedSettings>>[1];

function RetentionControl({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null, onFailed: () => void) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(value);
  const [savedValue, setSavedValue] = useState(value);
  // Saving an age can start a cleanup sweep, so turning a rule on only opens a draft.
  // While its first save is in flight this holds that submission.
  const [enabling, setEnabling] = useState<"draft" | "edited" | { days: number } | null>(null);
  // Holds an age until Enter or focus leaves the row: one edited before focus moved to the
  // switch, so switching off never saves it first, or one stepped toward a rule's first age,
  // so raising it from 8 never saves a shorter age on the way.
  const [held, setHeld] = useState(false);
  // Hides a saved rule's age once it is switched off, so no blur can save it after null.
  const [switchedOff, setSwitchedOff] = useState(false);
  const [edited, setEdited] = useState(false);
  // Base UI NumberField keeps unparseable text (""/"+") internally, so Escape remounts it.
  const [resetKey, setResetKey] = useState(0);
  if (savedValue !== value) {
    setSavedValue(value);
    setDraft(value);
    setEnabling(null);
    setHeld(false);
    setSwitchedOff(false);
  }
  const pending = typeof enabling === "object" ? enabling : null;
  const on = (value !== null && !switchedOff) || enabling !== null;
  if (!on && edited) setEdited(false);
  const row = useRef<HTMLDivElement>(null);
  const refocusInput = useRef(false);

  const commit = (next: number) => {
    const days = Math.min(3650, Math.max(1, Math.round(next)));
    setDraft(days);
    setHeld(false);
    if (days === pending?.days) return;
    if (value !== null) {
      onChange(days, () => {});
      return;
    }
    const submission = { days };
    setEnabling(submission);
    onChange(days, () => setEnabling((current) => (current === submission ? null : current)));
  };

  const switchOff = () => {
    setDraft(value);
    setHeld(false);
    setEnabling(null);
    if (value === null && pending === null) return;
    setSwitchedOff(true);
    onChange(null, () => setSwitchedOff(false));
  };

  return (
    <div
      ref={row}
      className="flex items-center gap-3"
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (held && draft !== null) commit(draft);
        else setEnabling((current) => (typeof current === "string" ? null : current));
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          (!held && !edited && typeof enabling !== "string")
        ) {
          return;
        }
        // An unhandled Escape closes the settings page.
        event.preventDefault();
        event.stopPropagation();
        setDraft(pending?.days ?? value);
        setHeld(false);
        setEdited(false);
        setEnabling((current) => (typeof current === "string" ? null : current));
        if (edited && typeof enabling !== "string") {
          refocusInput.current = event.target instanceof HTMLInputElement;
          setResetKey((current) => current + 1);
        }
      }}
    >
      {on ? (
        <NumberField
          key={resetKey}
          value={draft}
          min={1}
          max={3650}
          step={1}
          size="sm"
          className="w-auto"
          onValueChange={(next, { reason }) => {
            setDraft(next);
            if (reason === "input-paste") setEdited(true);
            setEnabling((current) => (current === "draft" ? "edited" : current));
          }}
          onValueCommitted={(next, { reason, event }) => {
            setEdited(false);
            if (next === null) setDraft(value);
            else if (
              reason === "input-blur"
                ? event instanceof FocusEvent &&
                  event.relatedTarget instanceof Node &&
                  row.current?.contains(event.relatedTarget)
                : value === null
            ) {
              setDraft(next);
              setHeld(true);
            } else commit(next);
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Decrease ${{ label }}`} />
            <NumberFieldInput
              ref={(node) => {
                if (!node || !refocusInput.current) return;
                refocusInput.current = false;
                node.focus();
                node.select();
              }}
              aria-label={gt`${{ label }} in days`}
              autoFocus={value === null}
              size={5}
              className="w-auto grow-0 text-right"
              // Any typed or pasted edit replaces a held age: NumberField commits it on blur itself,
              // and text it cannot parse yet must not leave the held age to be saved.
              onChange={() => {
                setHeld(false);
                setEdited(true);
              }}
              onPaste={() => setHeld(false)}
              onBlur={() => setEdited(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  // Base UI's Escape dismiss skips isComposing, not a bare keyCode 229 from an IME.
                  if (event.key === "Escape") event.stopPropagation();
                  return;
                }
                if (event.key === "Enter") {
                  // Blurring lets NumberField parse the visible text and commit it once. It
                  // skips an unedited value, so an untouched draft is committed here.
                  const input = event.currentTarget;
                  const shown =
                    draft !== null && input.value === new Intl.NumberFormat().format(draft);
                  if (enabling === "draft" && shown) commit(draft);
                  commitNumberFieldOnEnter(event);
                }
              }}
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              {gt`${plural({ count: draft ?? 0 }, { one: "day", other: "days" })}`}
            </span>
            <NumberFieldIncrement aria-label={gt`Increase ${{ label }}`} />
          </NumberFieldGroup>
        </NumberField>
      ) : (
        <span className="text-xs text-muted-foreground">
          <T>Off</T>
        </span>
      )}
      <Switch
        aria-label={label}
        checked={on}
        // Keeps focus in the age field, so switching off never commits an edited age first.
        onMouseDown={(event) => event.preventDefault()}
        onCheckedChange={(enabled) => {
          if (enabled) {
            setDraft(8);
            setEnabling("draft");
          } else switchOff();
        }}
      />
    </div>
  );
}

function CleanupResults({ report }: { report: StorageCleanupReport }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <>
      {report.entries.map((entry, index) => {
        const name = entry.kind === "logs" ? gt`Rotated logs` : gt`Browser artifacts`;
        return (
          <SettingsRow
            key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
            title={<span className="wrap-anywhere select-text">{name}</span>}
            description={
              <span className="block space-y-2 wrap-anywhere select-text">
                <span className={`block ${entry.outcome === "failed" ? "text-destructive" : ""}`}>
                  {entry.reason}
                </span>
                <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-l border-border/60 pl-3">
                  {entry.projectPath && (
                    <>
                      <span>
                        <T>Project</T>
                      </span>
                      <code className="text-foreground/80">{entry.projectPath}</code>
                    </>
                  )}
                  {entry.path && (
                    <>
                      <span>
                        <T>Folder</T>
                      </span>
                      <code className="text-foreground/80">{entry.path}</code>
                    </>
                  )}
                  {entry.threadTitle && (
                    <>
                      <span>
                        <T>Thread</T>
                      </span>
                      <span>{entry.threadTitle}</span>
                    </>
                  )}
                </span>
              </span>
            }
            control={
              (entry.outcome === "removed" ||
                (entry.outcome === "kept" && entry.bytes !== null)) && (
                <span className="text-xs text-muted-foreground">
                  {[
                    entry.files !== null
                      ? gt`${plural(
                          { count: entry.files },
                          {
                            one: part`${{ formatted: entry.files.toLocaleString(locale) }} file`,
                            other: part`${{ formatted: entry.files.toLocaleString(locale) }} files`,
                          },
                        )}`
                      : null,
                    entry.bytes !== null ? formatBytes(entry.bytes) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )
            }
          />
        );
      })}
      {report.omittedCount > 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {gt`${plural(
            { omitted: report.omittedCount },
            {
              one: part`${{ count: report.omittedCount.toLocaleString(locale) }} more result.`,
              other: part`${{ count: report.omittedCount.toLocaleString(locale) }} more results.`,
            },
          )}`}
        </p>
      )}
      {report.entries.length === 0 && report.omittedCount === 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>Nothing needed cleanup.</T>
        </p>
      )}
    </>
  );
}

function CleanupSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const [pending, setPending] = useState(false);
  const run = useAtomCommand(serverEnvironment.runStorageCleanup);
  const query = useAtomValue(serverEnvironment.storageCleanupReport({ environmentId, input: {} }));
  const allowed = useAtomValue(serverEnvironment.runStorageCleanup.permissionAtom(environmentId));
  const report = query._tag === "Success" ? query.value : null;
  const { browserArtifactsAfterDays, logsAfterDays } = useScopedSettings().storageCleanup;
  const hasRules = browserArtifactsAfterDays !== null || logsAfterDays !== null;
  const description = report
    ? report.counts.failed > 0
      ? gt`${plural(
          { count: report.counts.failed },
          {
            one: part`Last run ${{ when: formatRelativeTimeLabel(report.finishedAt, nowMs, messages) }}. ${{ bytes: formatBytes(report.bytesFreed) }} recovered. ${{ count: report.counts.failed }} item couldn't be removed.`,
            other: part`Last run ${{ when: formatRelativeTimeLabel(report.finishedAt, nowMs, messages) }}. ${{ bytes: formatBytes(report.bytesFreed) }} recovered. ${{ count: report.counts.failed }} items couldn't be removed.`,
          },
        )}`
      : gt`Last run ${{ when: formatRelativeTimeLabel(report.finishedAt, nowMs, messages) }}. ${{ bytes: formatBytes(report.bytesFreed) }} recovered.`
    : query._tag === "Failure"
      ? gt`Could not load the last run.`
      : query.waiting
        ? gt`Loading last run…`
        : gt`Cleanup hasn't run yet.`;
  const deleteNow = async () => {
    if (pending) return;
    setPending(true);
    const result = await run({ environmentId, input: {} }).finally(() => setPending(false));
    if (result._tag === "Success") {
      const failure = result.value.entries.find((entry) => entry.outcome === "failed");
      if (failure)
        toastManager.add({
          type: "error",
          title: gt`Some files could not be deleted`,
          description: failure.reason,
        });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not run cleanup`,
        description: atomCommandFailureMessage(result, messages),
      });
    }
  };
  return (
    <SettingsSection id="storage-cleanup" title={gt`Cleanup`} variant="plain">
      <SettingsGroup>
        <SettingsRow
          {...setting("storage-delete-now")}
          description={hasRules ? description : gt`Turn on a cleanup rule to use this.`}
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={pending || !hasRules || !allowed}
              onClick={() => void deleteNow()}
            >
              {pending ? gt`Deleting…` : gt`Delete now`}
            </Button>
          }
        />
      </SettingsGroup>
      {report === null ? null : (
        <FoldedSettingsSection
          id="storage-cleanup-last-run"
          title={gt`Last run`}
          headerPlacement="inside"
          summary={
            report.counts.failed > 0
              ? gt`${{ removed: report.counts.removed }} removed, ${{ kept: report.counts.kept }} kept, ${{ failed: report.counts.failed }} failed`
              : gt`${{ removed: report.counts.removed }} removed, ${{ kept: report.counts.kept }} kept`
          }
        >
          <CleanupResults report={report} />
        </FoldedSettingsSection>
      )}
    </SettingsSection>
  );
}

/** Retention for logs and browser screenshots, a manual cleanup run, and the database size. */
export function StorageSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const settings = useScopedSettings().storageCleanup;
  const updateSettings = useUpdateScopedSettings();
  const update = (patch: Partial<StorageCleanupSettings>, options: SaveOptions) =>
    updateSettings({ storageCleanup: patch }, options);

  // The database reports after the page renders, so its notice goes last to push nothing down.
  return (
    <SettingsPageContainer>
      <SettingsSection id="storage-artifacts" title={gt`Artifacts and logs`}>
        <SettingsRow
          title={gt`Delete old browser artifacts`}
          description={gt`Delete saved browser screenshots after this many days. Older links to them will no longer open.`}
          serverScoped
          control={
            <RetentionControl
              label={gt`Delete old browser artifacts`}
              value={settings.browserArtifactsAfterDays}
              onChange={(browserArtifactsAfterDays, onFailed) =>
                update({ browserArtifactsAfterDays }, { onFailed })
              }
            />
          }
        />
        <SettingsRow
          title={gt`Delete old rotated logs`}
          description={gt`Delete inactive rotated log files after this many days. Current logs are kept.`}
          serverScoped
          control={
            <RetentionControl
              label={gt`Delete old rotated logs`}
              value={settings.logsAfterDays}
              onChange={(logsAfterDays, onFailed) => update({ logsAfterDays }, { onFailed })}
            />
          }
        />
      </SettingsSection>
      {environment === null ? null : (
        <>
          <CleanupSection environmentId={environment.environmentId} />
          <DatabaseStorageNotice environmentId={environment.environmentId} />
        </>
      )}
    </SettingsPageContainer>
  );
}
