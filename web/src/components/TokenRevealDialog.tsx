import { createMemo, createUniqueId, For, Show } from "solid-js";
import { ACTOR_ROLE_METADATA, type ActorRecord } from "../api";
import { type CopyFeedbackState, copyTextToClipboard } from "../lib/clipboard";
import { createKeyedStore } from "../lib/stores";
import { BANNER_TONE_CLASSES, PILL_BASE, PILL_NEUTRAL, ROLE_PILL_CLASSES } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog } from "./ui/Dialog";
import { INPUT_BASE_CLASS } from "./ui/Field";
import { AlertTriangle, Check, Copy, Eye, EyeOff } from "./ui/icons";
import { toast } from "./ui/Toast";

export interface RevealedActorToken {
  actor: ActorRecord;
  token: string;
  mode: "created" | "rotated";
}

export interface TokenRevealDialogProps {
  open: boolean;
  revealed: RevealedActorToken | null;
  projectKey?: string | null;
  onClose: () => void;
}

interface TokenRevealState {
  showToken: boolean;
  copyState: CopyFeedbackState;
  snippetCopyState: CopyFeedbackState;
}

function getRoleLabel(role: ActorRecord["role"]): string {
  return ACTOR_ROLE_METADATA.find((item) => item.role === role)?.label ?? role;
}

function buildQuickstartSnippet(
  actor: ActorRecord,
  token: string,
  origin: string,
  projectKey?: string | null
): string {
  const resolvedKey = projectKey?.trim() || "<PROJECT_KEY>";
  if (actor.role === "builder_agent") {
    return `npm run builder -- --url ${origin} --project ${resolvedKey} --token ${token}`;
  }
  if (actor.role === "reviewer_agent") {
    return `npm run reviewer -- --url ${origin} --project ${resolvedKey} --token ${token} --focus code`;
  }
  return `curl -fsS -H "Authorization: Bearer ${token}" ${origin}/api/v1/me`;
}

/** Modal displaying a newly issued or rotated bearer token once for safe copying. */
export function TokenRevealDialog(props: TokenRevealDialogProps) {
  const tokenInputId = createUniqueId();
  const revealKey = createMemo(() =>
    props.open && props.revealed?.token ? props.revealed.token : null
  );

  const [revealUi, setRevealUi] = createKeyedStore<TokenRevealState>(revealKey, () => ({
    showToken: true,
    copyState: "idle",
    snippetCopyState: "idle",
  }));

  const handleCopyToken = async () => {
    const current = props.revealed;
    if (!current) {
      return;
    }
    const ok = await copyTextToClipboard(current.token);
    setRevealUi((draft) => {
      draft.copyState = ok ? "copied" : "failed";
    });
    if (ok) {
      toast.success("Token copied", {
        description: `Copied bearer token for ${current.actor.id}.`,
      });
    } else {
      toast.error("Copy failed", {
        description: "Select the token field and copy it manually.",
      });
    }
  };

  const handleCopySnippet = async (snippetValue: string) => {
    const ok = await copyTextToClipboard(snippetValue);
    setRevealUi((draft) => {
      draft.snippetCopyState = ok ? "copied" : "failed";
    });
    if (ok) {
      toast.success("Command copied", {
        description: "Copied quickstart command to clipboard.",
      });
    } else {
      toast.error("Copy failed", {
        description: "Select the command snippet and copy it manually.",
      });
    }
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost:8787";
  const snippet = createMemo(() =>
    props.revealed
      ? buildQuickstartSnippet(props.revealed.actor, props.revealed.token, origin, props.projectKey)
      : ""
  );

  return (
    <Dialog
      open={props.open && props.revealed !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          props.onClose();
        }
      }}
      title={props.revealed?.mode === "rotated" ? "Role Token Rotated" : "Role Token Created"}
      description="Copy this bearer token now. It is hashed with SHA-256 on the server and will not be shown again."
      closeLabel="Close"
      footer={
        <Button type="button" variant="primary" onClick={() => props.onClose()}>
          I Have Saved This Token
        </Button>
      }
    >
      <Show when={props.revealed}>
        {(rev) => (
          <div class="flex flex-col gap-4">
            <div
              class={cx(
                "flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed",
                BANNER_TONE_CLASSES.warning
              )}
              data-tone="warning"
              role="status"
            >
              <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>
                One-time reveal: once you close this dialog, only the prefix{" "}
                <span class="font-mono">{rev().actor.tokenPrefix ?? rev().token.slice(0, 8)}</span>{" "}
                remains visible.
              </span>
            </div>

            <dl class="grid grid-cols-1 gap-3 rounded-lg border border-border-subtle bg-canvas p-3.5 text-xs sm:grid-cols-2">
              <div class="flex flex-col gap-1">
                <dt class="text-xs font-medium text-text-muted">Actor</dt>
                <dd class="m-0">
                  <strong class="font-semibold text-text-primary">{rev().actor.displayName}</strong>{" "}
                  <span class="font-mono text-text-secondary">({rev().actor.id})</span>
                </dd>
              </div>
              <div class="flex flex-col gap-1">
                <dt class="text-xs font-medium text-text-muted">Role</dt>
                <dd class="m-0">
                  <span
                    class={cx(PILL_BASE, ROLE_PILL_CLASSES[rev().actor.role])}
                    data-role={rev().actor.role}
                  >
                    {getRoleLabel(rev().actor.role)}
                  </span>
                </dd>
              </div>
              <div class="flex flex-col gap-1.5 sm:col-span-2">
                <dt class="text-xs font-medium text-text-muted">Scopes</dt>
                <dd class="m-0 flex flex-wrap gap-1.5">
                  <For each={rev().actor.scopes}>
                    {(scope) => <span class={cx(PILL_NEUTRAL, "font-mono")}>{scope}</span>}
                  </For>
                </dd>
              </div>
            </dl>

            <div class="flex flex-col gap-1.5">
              <label for={tokenInputId} class="text-xs font-medium text-text-secondary">
                Plaintext Bearer Token
              </label>
              <div class="flex flex-wrap items-center gap-2">
                <input
                  id={tokenInputId}
                  type={revealUi.showToken ? "text" : "password"}
                  readonly
                  value={rev().token}
                  aria-label="Plaintext bearer token"
                  class={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono text-xs")}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  size="sm"
                  aria-controls={tokenInputId}
                  onClick={() =>
                    setRevealUi((draft) => {
                      draft.showToken = !draft.showToken;
                    })
                  }
                >
                  <Show
                    when={revealUi.showToken}
                    fallback={<Eye class="size-3.5" aria-hidden="true" />}
                  >
                    <EyeOff class="size-3.5" aria-hidden="true" />
                  </Show>
                  <span>{revealUi.showToken ? "Hide" : "Show"}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => void handleCopyToken()}
                >
                  <Show
                    when={revealUi.copyState === "copied"}
                    fallback={<Copy class="size-3.5" aria-hidden="true" />}
                  >
                    <Check class="size-3.5" aria-hidden="true" />
                  </Show>
                  <span>Copy Token</span>
                </Button>
                <Show when={revealUi.copyState !== "idle"}>
                  <span
                    class={cx(
                      "text-xs font-medium",
                      revealUi.copyState === "copied"
                        ? "text-status-done-fg"
                        : "text-status-quarantine-fg"
                    )}
                    data-state={revealUi.copyState}
                    role="status"
                    aria-live="polite"
                  >
                    {revealUi.copyState === "copied" ? "Copied" : "Copy failed"}
                  </span>
                </Show>
              </div>
            </div>

            <div class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-medium text-text-secondary">Quickstart Command</span>
                <div class="flex items-center gap-2">
                  <Button type="button" size="sm" onClick={() => void handleCopySnippet(snippet())}>
                    <Show
                      when={revealUi.snippetCopyState === "copied"}
                      fallback={<Copy class="size-3.5" aria-hidden="true" />}
                    >
                      <Check class="size-3.5" aria-hidden="true" />
                    </Show>
                    <span>Copy Command</span>
                  </Button>
                  <Show when={revealUi.snippetCopyState !== "idle"}>
                    <span
                      class={cx(
                        "text-xs font-medium",
                        revealUi.snippetCopyState === "copied"
                          ? "text-status-done-fg"
                          : "text-status-quarantine-fg"
                      )}
                      data-state={revealUi.snippetCopyState}
                      role="status"
                      aria-live="polite"
                    >
                      {revealUi.snippetCopyState === "copied" ? "Copied" : "Copy failed"}
                    </span>
                  </Show>
                </div>
              </div>
              <pre class="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
                <code>{snippet()}</code>
              </pre>
            </div>
          </div>
        )}
      </Show>
    </Dialog>
  );
}
