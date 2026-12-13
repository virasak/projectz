import { useEffect, useId, useState } from "react";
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
        <div className="token-reveal-body">
          <div className="status-banner" data-tone="warning" role="status">
            <span>
              One-time reveal: once you close this dialog, only the prefix{" "}
              <span className="mono">{revealed.actor.tokenPrefix ?? revealed.token.slice(0, 8)}</span>{" "}
              remains visible.
            </span>
          </div>

          <dl className="token-meta-grid">
            <div>
              <dt>Actor</dt>
              <dd>
                <strong>{revealed.actor.displayName}</strong>{" "}
                <span className="mono">({revealed.actor.id})</span>
              </dd>
            </div>
            <div>
              <dt>Role</dt>
              <dd>
                <span className="pill pill-role" data-role={revealed.actor.role}>
                  {getRoleLabel(revealed.actor.role)}
                </span>
              </dd>
            </div>
            <div>
              <dt>Scopes</dt>
              <dd className="scope-pills">
                {revealed.actor.scopes.map((scope) => (
                  <span key={scope} className="pill pill-neutral mono">
                    {scope}
                  </span>
                ))}
              </dd>
            </div>
          </dl>

          <div className="field-stack">
            <label htmlFor={tokenInputId} className="ui-field-label">
              Plaintext Bearer Token
            </label>
            <div className="secret-input-row">
              <input
                id={tokenInputId}
                type={showToken ? "text" : "password"}
                readOnly
                value={revealed.token}
                aria-label="Plaintext bearer token"
                className="ui-input mono"
                onFocus={(e) => e.currentTarget.select()}
              />
              <Button
                type="button"
                size="sm"
                aria-controls={tokenInputId}
                onClick={() => setShowToken((prev) => !prev)}
              >
                {showToken ? "Hide" : "Show"}
              </Button>
              <Button type="button" size="sm" variant="primary" onClick={() => void handleCopyToken()}>
                Copy Token
              </Button>
              {copyState !== "idle" ? (
                <span
                  className="copy-feedback-status"
                  data-state={copyState}
                  role="status"
                  aria-live="polite"
                >
                  {copyState === "copied" ? "Copied" : "Copy failed"}
                </span>
              ) : null}
            </div>
          </div>

          <div className="token-snippet-box">
            <div className="field-label-row">
              <span className="ui-field-label">Quickstart Command</span>
              <div className="inline-actions">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleCopySnippet(snippet)}
                >
                  Copy Command
                </Button>
                {snippetCopyState !== "idle" ? (
                  <span
                    className="copy-feedback-status"
                    data-state={snippetCopyState}
                    role="status"
                    aria-live="polite"
                  >
                    {snippetCopyState === "copied" ? "Copied" : "Copy failed"}
                  </span>
                ) : null}
              </div>
            </div>
            <pre className="workers-cli-command mono">
              <code>{snippet}</code>
            </pre>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
