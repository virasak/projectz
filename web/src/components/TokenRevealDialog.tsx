import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { ACTOR_ROLE_METADATA, type ActorRecord } from "../api";
import { copyTextToClipboard } from "../lib/clipboard";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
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
    return `npm run worker -- --url ${origin} --project ${resolvedKey} --token ${token}`;
  }
  if (actor.role === "reviewer_agent") {
    return `npm run reviewer -- --url ${origin} --project ${resolvedKey} --token ${token} --focus code`;
  }
  return `curl -fsS -H "Authorization: Bearer ${token}" ${origin}/api/v1/me`;
}

/** Modal displaying a newly issued or rotated bearer token once for safe copying. */
export function TokenRevealDialog(props: TokenRevealDialogProps) {
  const tokenInputId = createUniqueId();
  const [showToken, setShowToken] = createSignal(true);
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "failed">("idle");
  const [snippetCopyState, setSnippetCopyState] = createSignal<"idle" | "copied" | "failed">(
    "idle"
  );

  createEffect(
    () => (props.open && props.revealed?.token ? props.revealed.token : null),
    (tokenVal) => {
      if (tokenVal) {
        setShowToken(true);
        setCopyState("idle");
        setSnippetCopyState("idle");
      }
    }
  );

  const handleCopyToken = async () => {
    const current = props.revealed;
    if (!current) {
      return;
    }
    const ok = await copyTextToClipboard(current.token);
    if (ok) {
      setCopyState("copied");
      toast.success("Token copied", {
        description: `Copied bearer token for ${current.actor.id}.`,
      });
    } else {
      setCopyState("failed");
      toast.error("Copy failed", {
        description: "Select the token field and copy it manually.",
      });
    }
  };

  const handleCopySnippet = async (snippetValue: string) => {
    const ok = await copyTextToClipboard(snippetValue);
    if (ok) {
      setSnippetCopyState("copied");
      toast.success("Command copied", {
        description: "Copied quickstart command to clipboard.",
      });
    } else {
      setSnippetCopyState("failed");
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
          <div class="token-reveal-body">
            <div class="status-banner" data-tone="warning" role="status">
              <span>
                One-time reveal: once you close this dialog, only the prefix{" "}
                <span class="mono">{rev().actor.tokenPrefix ?? rev().token.slice(0, 8)}</span>{" "}
                remains visible.
              </span>
            </div>

            <dl class="token-meta-grid">
              <div>
                <dt>Actor</dt>
                <dd>
                  <strong>{rev().actor.displayName}</strong>{" "}
                  <span class="mono">({rev().actor.id})</span>
                </dd>
              </div>
              <div>
                <dt>Role</dt>
                <dd>
                  <span class="pill pill-role" data-role={rev().actor.role}>
                    {getRoleLabel(rev().actor.role)}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Scopes</dt>
                <dd class="scope-pills">
                  <For each={rev().actor.scopes}>
                    {(scope) => <span class="pill pill-neutral mono">{scope}</span>}
                  </For>
                </dd>
              </div>
            </dl>

            <div class="field-stack">
              <label for={tokenInputId} class="ui-field-label">
                Plaintext Bearer Token
              </label>
              <div class="secret-input-row">
                <input
                  id={tokenInputId}
                  type={showToken() ? "text" : "password"}
                  readonly
                  value={rev().token}
                  aria-label="Plaintext bearer token"
                  class="ui-input mono"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  size="sm"
                  aria-controls={tokenInputId}
                  onClick={() => setShowToken((prev) => !prev)}
                >
                  {showToken() ? "Hide" : "Show"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => void handleCopyToken()}
                >
                  Copy Token
                </Button>
                <Show when={copyState() !== "idle"}>
                  <span
                    class="copy-feedback-status"
                    data-state={copyState()}
                    role="status"
                    aria-live="polite"
                  >
                    {copyState() === "copied" ? "Copied" : "Copy failed"}
                  </span>
                </Show>
              </div>
            </div>

            <div class="token-snippet-box">
              <div class="field-label-row">
                <span class="ui-field-label">Quickstart Command</span>
                <div class="inline-actions">
                  <Button type="button" size="sm" onClick={() => void handleCopySnippet(snippet())}>
                    Copy Command
                  </Button>
                  <Show when={snippetCopyState() !== "idle"}>
                    <span
                      class="copy-feedback-status"
                      data-state={snippetCopyState()}
                      role="status"
                      aria-live="polite"
                    >
                      {snippetCopyState() === "copied" ? "Copied" : "Copy failed"}
                    </span>
                  </Show>
                </div>
              </div>
              <pre class="workers-cli-command mono">
                <code>{snippet()}</code>
              </pre>
            </div>
          </div>
        )}
      </Show>
    </Dialog>
  );
}
