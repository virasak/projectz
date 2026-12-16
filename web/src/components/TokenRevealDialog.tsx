import { AlertTriangle, Check, Copy, Eye, EyeOff } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { ACTOR_ROLE_METADATA, type ActorRecord } from "../api";
import { copyTextToClipboard } from "../lib/clipboard";
import {
  BANNER_TONE_CLASSES,
  PILL_BASE,
  PILL_NEUTRAL,
  ROLE_PILL_CLASSES,
} from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog } from "./ui/Dialog";
import { INPUT_BASE_CLASS } from "./ui/Field";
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
export function TokenRevealDialog({
  open,
  revealed,
  projectKey = null,
  onClose,
}: TokenRevealDialogProps) {
  const tokenInputId = useId();
  const [showToken, setShowToken] = useState(true);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [snippetCopyState, setSnippetCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const revealedTokenValue = revealed?.token ?? "";

  useEffect(() => {
    if (open && revealedTokenValue) {
      setShowToken(true);
      setCopyState("idle");
      setSnippetCopyState("idle");
    }
  }, [open, revealedTokenValue]);

  const handleCopyToken = async () => {
    if (!revealed) {
      return;
    }
    const ok = await copyTextToClipboard(revealed.token);
    if (ok) {
      setCopyState("copied");
      toast.success("Token copied", {
        description: `Copied bearer token for ${revealed.actor.id}.`,
      });
    } else {
      setCopyState("failed");
      toast.error("Copy failed", {
        description: "Select the token field and copy it manually.",
      });
    }
  };

  const handleCopySnippet = async (snippet: string) => {
    const ok = await copyTextToClipboard(snippet);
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

  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://localhost:8787";
  const snippet = revealed
    ? buildQuickstartSnippet(revealed.actor, revealed.token, origin, projectKey)
    : "";

  return (
    <Dialog
      open={open && revealed !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose();
        }
      }}
      title={revealed?.mode === "rotated" ? "Role Token Rotated" : "Role Token Created"}
      description="Copy this bearer token now. It is hashed with SHA-256 on the server and will not be shown again."
      closeLabel="Close"
      footer={
        <Button type="button" variant="primary" onClick={onClose}>
          I Have Saved This Token
        </Button>
      }
    >
      {revealed ? (
        <div className="flex flex-col gap-4">
          <div
            className={cx(
              "flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed",
              BANNER_TONE_CLASSES.warning
            )}
            data-tone="warning"
            role="status"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>
              One-time reveal: once you close this dialog, only the prefix{" "}
              <span className="font-mono font-semibold">
                {revealed.actor.tokenPrefix ?? revealed.token.slice(0, 8)}
              </span>{" "}
              remains visible.
            </span>
          </div>

          <dl className="m-0 grid grid-cols-1 gap-3 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <dt className="text-xs font-medium text-text-muted">Actor</dt>
              <dd className="m-0 text-text-primary">
                <strong>{revealed.actor.displayName}</strong>{" "}
                <span className="font-mono text-xs text-text-secondary">
                  ({revealed.actor.id})
                </span>
              </dd>
            </div>
            <div className="flex flex-col gap-1">
              <dt className="text-xs font-medium text-text-muted">Role</dt>
              <dd className="m-0">
                <span
                  className={cx(PILL_BASE, ROLE_PILL_CLASSES[revealed.actor.role])}
                  data-role={revealed.actor.role}
                >
                  {getRoleLabel(revealed.actor.role)}
                </span>
              </dd>
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <dt className="text-xs font-medium text-text-muted">Scopes</dt>
              <dd className="m-0 flex flex-wrap gap-1.5">
                {revealed.actor.scopes.map((scope) => (
                  <span key={scope} className={cx(PILL_NEUTRAL, "font-mono")}>
                    {scope}
                  </span>
                ))}
              </dd>
            </div>
          </dl>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={tokenInputId} className="text-xs font-medium text-text-secondary">
              Plaintext Bearer Token
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id={tokenInputId}
                type={showToken ? "text" : "password"}
                readOnly
                value={revealed.token}
                aria-label="Plaintext bearer token"
                className={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono text-xs")}
                onFocus={(e) => e.currentTarget.select()}
              />
              <Button
                type="button"
                size="sm"
                aria-controls={tokenInputId}
                onClick={() => setShowToken((prev) => !prev)}
              >
                {showToken ? (
                  <EyeOff className="size-3.5" aria-hidden="true" />
                ) : (
                  <Eye className="size-3.5" aria-hidden="true" />
                )}
                <span>{showToken ? "Hide" : "Show"}</span>
              </Button>
              <Button type="button" size="sm" variant="primary" onClick={() => void handleCopyToken()}>
                {copyState === "copied" ? (
                  <Check className="size-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                <span>Copy Token</span>
              </Button>
              {copyState !== "idle" ? (
                <span
                  className={cx(
                    "text-xs font-medium",
                    copyState === "copied" ? "text-status-done-fg" : "text-status-quarantine-fg"
                  )}
                  data-state={copyState}
                  role="status"
                  aria-live="polite"
                >
                  {copyState === "copied" ? "Copied" : "Copy failed"}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-secondary">Quickstart Command</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleCopySnippet(snippet)}
                >
                  {snippetCopyState === "copied" ? (
                    <Check className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  <span>Copy Command</span>
                </Button>
                {snippetCopyState !== "idle" ? (
                  <span
                    className={cx(
                      "text-xs font-medium",
                      snippetCopyState === "copied"
                        ? "text-status-done-fg"
                        : "text-status-quarantine-fg"
                    )}
                    data-state={snippetCopyState}
                    role="status"
                    aria-live="polite"
                  >
                    {snippetCopyState === "copied" ? "Copied" : "Copy failed"}
                  </span>
                ) : null}
              </div>
            </div>
            <pre className="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
              <code>{snippet}</code>
            </pre>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
