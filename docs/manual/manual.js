(function () {
  "use strict";

  var THEME_STORAGE_KEY = "agent-pm-manual-theme";
  var colorSchemeQuery = window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

  /**
   * Complete 14-state metadata aligned with src/domain/state-machine.ts.
   */
  var STATECHART_DATA = {
    backlog: {
      key: "backlog",
      label: "Backlog",
      tone: "neutral",
      description: "Queued for planning before becoming claimable.",
      xstatePath: "running.lifecycle.backlog",
      tags: ["backlog"],
      actors: ["human", "triage_agent"],
      transitions: [
        {
          event: "DEPENDENCY_ADDED",
          targets: ["blocked"],
          guard: "isBlockerUnfinished (blockerStatus !== \"done\")",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["specifying", "ready", "blocked", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
        {
          event: "MARK_MERGED / CANCEL",
          targets: ["done", "canceled"],
          guard: "Allowed from any running state",
        },
      ],
    },
    specifying: {
      key: "specifying",
      label: "Specifying",
      tone: "neutral",
      description: "Spec and acceptance criteria are being written before the item becomes claimable.",
      xstatePath: "running.lifecycle.specifying.{unclaimed,claimed}",
      tags: ["specifying", "hasActiveLease (when claimed)"],
      actors: ["human", "triage_agent"],
      transitions: [
        {
          event: "CLAIM_SPECIFYING / RENEW_SPECIFYING_LEASE",
          targets: ["specifying"],
          guard: "canClaimSpecifyingLease / active holder or expired lease",
        },
        {
          event: "LEASE_EXPIRED",
          targets: ["specifying"],
          guard: "isLeaseExpired (returns to unclaimed)",
        },
        {
          event: "DEPENDENCY_ADDED",
          targets: ["blocked"],
          guard: "isBlockerUnfinished (blockerStatus !== \"done\")",
        },
        {
          event: "UPDATE_STATUS",
          targets: ["awaiting_spec_approval", "ready"],
          guard: "requireSpecComplete; ready also requireHuman (actorRole === \"human\")",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["backlog", "blocked", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
        {
          event: "MARK_MERGED / CANCEL",
          targets: ["done", "canceled"],
          guard: "Allowed from any running state",
        },
      ],
    },
    awaiting_spec_approval: {
      key: "awaiting_spec_approval",
      label: "Awaiting Spec Approval",
      tone: "approval",
      description:
        "Spec and acceptance criteria are waiting for a human to approve them before the item can be claimed.",
      xstatePath: "running.lifecycle.awaiting_spec_approval",
      tags: ["needsHumanAttention"],
      actors: ["human"],
      transitions: [
        {
          event: "UPDATE_STATUS",
          targets: ["ready", "canceled"],
          guard: "requireHuman; ready also requireSpecComplete and requireNoUnfinishedBlockers",
        },
        {
          event: "REQUEST_SPEC_CHANGES",
          targets: ["backlog"],
          guard: "requireHuman and a non-empty trimmed reason stored as specFeedback",
        },
        {
          event: "MARK_MERGED / CANCEL",
          targets: ["done", "canceled"],
          guard: "Allowed from any running state",
        },
      ],
    },
    ready: {
      key: "ready",
      label: "Ready",
      tone: "ready",
      description: "Unblocked and ready for an actor to claim.",
      xstatePath: "running.lifecycle.ready",
      tags: ["claimable"],
      actors: ["builder_agent", "human", "triage_agent"],
      transitions: [
        {
          event: "CLAIM_TASK",
          targets: ["leased"],
          guard: "hasNoUnfinishedBlockers && isAttemptsWithinBudget",
        },
        {
          event: "DEPENDENCY_ADDED",
          targets: ["blocked"],
          guard: "isBlockerUnfinished",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["blocked", "quarantined", "backlog", "leased", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
      ],
    },
    leased: {
      key: "leased",
      label: "Leased",
      tone: "active",
      description: "Claimed by an actor with an active lease and fencing token.",
      xstatePath: "running.lifecycle.active.leased",
      tags: ["hasActiveLease"],
      actors: ["builder_agent", "human", "system"],
      transitions: [
        {
          event: "SAVE_CHECKPOINT",
          targets: ["in_progress"],
          guard: "isActiveLeaseHolder (matching actorId, fencingToken, unexpired TTL)",
        },
        {
          event: "RENEW_LEASE",
          targets: ["leased"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "PAUSE_FOR_EXTERNAL",
          targets: ["awaiting_external"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "SUBMIT_FOR_REVIEW",
          targets: ["awaiting_human_approval", "in_review"],
          guard: "isActiveLeaseHolder && hasTrustBoundaryMatch (routes to approval if matched)",
        },
        {
          event: "REQUEST_HUMAN_APPROVAL",
          targets: ["awaiting_human_approval"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "DECLARE_BLOCKER",
          targets: ["blocked"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "LEASE_EXPIRED / CLAIM_TASK",
          targets: ["ready", "quarantined", "leased"],
          guard: "isLeaseExpired (+ willExhaustAttemptsOnExpiry)",
        },
      ],
    },
    in_progress: {
      key: "in_progress",
      label: "In Progress",
      tone: "active",
      description: "Active execution underway with checkpoint progress recorded.",
      xstatePath: "running.lifecycle.active.in_progress",
      tags: ["hasActiveLease"],
      actors: ["builder_agent", "human", "system"],
      transitions: [
        {
          event: "SAVE_CHECKPOINT",
          targets: ["in_progress"],
          guard: "isActiveLeaseHolder (breaching turns or USD transitions to quarantined)",
        },
        {
          event: "RENEW_LEASE",
          targets: ["in_progress"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "PAUSE_FOR_EXTERNAL",
          targets: ["awaiting_external"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "SUBMIT_FOR_REVIEW",
          targets: ["awaiting_human_approval", "in_review"],
          guard: "isActiveLeaseHolder && hasTrustBoundaryMatch (routes to approval if matched)",
        },
        {
          event: "REQUEST_HUMAN_APPROVAL",
          targets: ["awaiting_human_approval"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "DECLARE_BLOCKER",
          targets: ["blocked"],
          guard: "isActiveLeaseHolder",
        },
        {
          event: "LEASE_EXPIRED",
          targets: ["ready", "quarantined"],
          guard: "isLeaseExpired (+ willExhaustAttemptsOnExpiry)",
        },
      ],
    },
    awaiting_external: {
      key: "awaiting_external",
      label: "Awaiting External",
      tone: "review",
      description: "Paused while waiting for an external process or CI check.",
      xstatePath: "running.lifecycle.awaiting_external",
      tags: ["needsHumanAttention"],
      actors: ["builder_agent", "human", "system"],
      transitions: [
        {
          event: "RESUME_FROM_EXTERNAL",
          targets: ["ready"],
          guard: "Unconditional when awaiting_external; clears externalWait context",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["ready", "leased", "in_review", "blocked", "quarantined", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
      ],
    },
    in_review: {
      key: "in_review",
      label: "In Review",
      tone: "review",
      description: "Submitted for independent review verification.",
      xstatePath: "running.lifecycle.review.in_review.{unclaimed,claimed}",
      tags: ["inReview", "hasActiveLease (when claimed)"],
      actors: ["reviewer_agent", "human", "system"],
      transitions: [
        {
          event: "CLAIM_REVIEW / RENEW_REVIEW / RELEASE_REVIEW / REVIEW_LEASE_EXPIRED",
          targets: ["in_review"],
          guard: "isNotSameNonHumanBuilder / multi-focus lease tracking",
        },
        {
          event: "SUBMIT_REVIEW_VERDICT",
          targets: ["changes_requested", "quarantined", "in_review"],
          guard: "isNotSameNonHumanBuilder; block increments fixRoundsUsed (SHA-deduped) or quarantines if exhausted",
        },
        {
          event: "RECORD_REVIEW_FINDING",
          targets: ["changes_requested", "quarantined", "in_review"],
          guard: "isNotSameNonHumanBuilder && isChangesRequestedFinding (+ willExhaustFixRounds)",
        },
        {
          event: "REQUEST_HUMAN_APPROVAL",
          targets: ["awaiting_human_approval"],
          guard: "Valid directly inside in_review",
        },
        {
          event: "MARK_MERGED / WEBHOOK_TRANSITION",
          targets: ["done", "changes_requested", "awaiting_human_approval", "quarantined"],
          guard: "VCS PR/MR merge or CI reconciliation",
        },
      ],
    },
    changes_requested: {
      key: "changes_requested",
      label: "Changes Requested",
      tone: "approval",
      description: "Review requested fixes before work can complete.",
      xstatePath: "running.lifecycle.changes_requested",
      tags: ["claimable"],
      actors: ["builder_agent", "reviewer_agent", "human"],
      transitions: [
        {
          event: "CLAIM_TASK",
          targets: ["leased"],
          guard: "hasNoUnfinishedBlockers && isAttemptsWithinBudget",
        },
        {
          event: "SUBMIT_REVIEW_VERDICT",
          targets: ["quarantined", "changes_requested"],
          guard: "isNotSameNonHumanBuilder && isSameBlockedReviewSha && isBlockVerdict",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["ready", "blocked", "quarantined", "leased", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
      ],
    },
    awaiting_human_approval: {
      key: "awaiting_human_approval",
      label: "Awaiting Approval",
      tone: "approval",
      description: "Held at a human approval gate before proceeding.",
      xstatePath: "running.lifecycle.review.awaiting_human_approval",
      tags: ["inReview", "needsHumanAttention"],
      actors: ["human", "reviewer_agent", "system"],
      transitions: [
        {
          event: "DECIDE_APPROVAL_GATE (approved)",
          targets: ["in_review", "awaiting_human_approval"],
          guard: "isHumanActor && isApprovedAndLastPendingGate (remainingPendingGates === 0)",
        },
        {
          event: "DECIDE_APPROVAL_GATE (rejected)",
          targets: ["changes_requested"],
          guard: "isHumanActor && isRejectedDecision",
        },
        {
          event: "RECORD_REVIEW_FINDING / SUBMIT_REVIEW_VERDICT",
          targets: ["changes_requested", "quarantined"],
          guard: "isNotSameNonHumanBuilder; supersedes pending gates if blocked",
        },
        {
          event: "MARK_MERGED / WEBHOOK_TRANSITION",
          targets: ["done", "in_review", "changes_requested", "ready", "quarantined"],
          guard: "Supersedes pending gates on regression transitions",
        },
      ],
    },
    blocked: {
      key: "blocked",
      label: "Blocked",
      tone: "neutral",
      description: "Waiting on unresolved dependencies or declared blockers.",
      xstatePath: "running.lifecycle.blocked",
      tags: ["needsHumanAttention"],
      actors: ["human", "triage_agent", "system"],
      transitions: [
        {
          event: "DEPENDENCY_REMOVED",
          targets: ["ready"],
          guard: "hasNoUnfinishedBlockers (unfinishedBlockersCount === 0)",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["ready", "backlog", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
      ],
    },
    quarantined: {
      key: "quarantined",
      label: "Quarantined",
      tone: "danger",
      description: "Halted after hitting a safety or budget limit; needs human reset.",
      xstatePath: "running.lifecycle.quarantined",
      tags: ["needsHumanAttention"],
      actors: ["human"],
      transitions: [
        {
          event: "RESET_QUARANTINE",
          targets: ["ready"],
          guard: "isHumanActor && isValidQuarantineReset (supersedes pending gates, emits READY_NOTIFICATION)",
        },
        {
          event: "UPDATE_STATUS / WEBHOOK_TRANSITION",
          targets: ["ready", "backlog", "canceled"],
          guard: "isUpdateTarget / isWebhookTarget",
        },
      ],
    },
    done: {
      key: "done",
      label: "Done",
      tone: "done",
      description: "Completed and merged.",
      xstatePath: "done",
      tags: ["terminal"],
      actors: ["system", "human"],
      transitions: [],
    },
    canceled: {
      key: "canceled",
      label: "Canceled",
      tone: "neutral",
      description: "Closed without completion.",
      xstatePath: "canceled",
      tags: ["terminal"],
      actors: ["human"],
      transitions: [],
    },
  };

  function readStoredTheme() {
    try {
      var val = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (val === "light" || val === "dark") {
        return val;
      }
    } catch (e) {
      // Ignore storage access errors under strict file:// policies
    }
    return "system";
  }

  function writeStoredTheme(theme) {
    try {
      if (theme === "system") {
        window.localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(THEME_STORAGE_KEY, theme);
      }
    } catch (e) {
      // Ignore storage access errors
    }
  }

  function resolveTheme(preference) {
    if (preference === "light" || preference === "dark") {
      return preference;
    }
    if (colorSchemeQuery && colorSchemeQuery.matches) {
      return "dark";
    }
    return "light";
  }

  var currentThemePreference = readStoredTheme();
  var activeLightboxFigure = null;

  function syncScreenshotSources(resolved) {
    var imgs = document.querySelectorAll("img.annotated-img");
    for (var i = 0; i < imgs.length; i += 1) {
      var img = imgs[i];
      var nextSrc = resolved === "dark" ? img.getAttribute("data-dark") : img.getAttribute("data-light");
      if (nextSrc && img.getAttribute("src") !== nextSrc) {
        img.setAttribute("src", nextSrc);
      }
    }

    var lightbox = document.getElementById("lightbox-dialog");
    var lightboxImg = document.getElementById("lightbox-img");
    if (lightbox && lightbox.open && lightboxImg && activeLightboxFigure) {
      var sourceImg = activeLightboxFigure.querySelector("img.annotated-img");
      if (sourceImg) {
        var nextZoomSrc =
          resolved === "dark"
            ? sourceImg.getAttribute("data-dark")
            : sourceImg.getAttribute("data-light");
        if (nextZoomSrc) {
          lightboxImg.setAttribute("src", nextZoomSrc);
        }
      }
    }
  }

  function applyTheme(preference, persist) {
    currentThemePreference = preference === "light" || preference === "dark" ? preference : "system";
    var meta = document.querySelector('meta[name="color-scheme"]');

    if (currentThemePreference === "system") {
      delete document.documentElement.dataset.theme;
      if (meta) {
        meta.setAttribute("content", "light dark");
      }
    } else {
      document.documentElement.dataset.theme = currentThemePreference;
      if (meta) {
        meta.setAttribute("content", currentThemePreference);
      }
    }

    if (persist) {
      writeStoredTheme(currentThemePreference);
    }

    var buttons = document.querySelectorAll("[data-theme-choice]");
    for (var i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      var isMatch = btn.getAttribute("data-theme-choice") === currentThemePreference;
      btn.classList.toggle("is-active", isMatch);
      btn.setAttribute("aria-pressed", isMatch ? "true" : "false");
    }

    syncScreenshotSources(resolveTheme(currentThemePreference));
  }

  function initThemeControls() {
    applyTheme(currentThemePreference, false);

    document.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-theme-choice]");
      if (!btn) {
        return;
      }
      var choice = btn.getAttribute("data-theme-choice");
      if (choice) {
        applyTheme(choice, true);
      }
    });

    if (colorSchemeQuery && typeof colorSchemeQuery.addEventListener === "function") {
      colorSchemeQuery.addEventListener("change", function () {
        if (currentThemePreference === "system") {
          syncScreenshotSources(resolveTheme("system"));
        }
      });
    }

    window.addEventListener("storage", function (event) {
      if (event.key === THEME_STORAGE_KEY) {
        applyTheme(readStoredTheme(), false);
      }
    });
  }

  function setActiveCallout(figure, calloutId, active) {
    if (!figure || !calloutId) {
      return;
    }
    var pins = figure.querySelectorAll('.callout-pin[data-callout="' + calloutId + '"]');
    var items = figure.querySelectorAll('.callout-legend li[data-callout="' + calloutId + '"]');

    for (var i = 0; i < pins.length; i += 1) {
      pins[i].classList.toggle("is-active", active);
    }
    for (var j = 0; j < items.length; j += 1) {
      items[j].classList.toggle("is-active", active);
    }
  }

  function clearFigureCallouts(figure) {
    if (!figure) {
      return;
    }
    var activeNodes = figure.querySelectorAll(".callout-pin.is-active, .callout-legend li.is-active");
    for (var i = 0; i < activeNodes.length; i += 1) {
      activeNodes[i].classList.remove("is-active");
    }
  }

  function flashPin(pin) {
    if (!pin) {
      return;
    }
    pin.classList.remove("is-flash");
    void pin.offsetWidth;
    pin.classList.add("is-flash");
    window.setTimeout(function () {
      pin.classList.remove("is-flash");
    }, 1400);
  }

  function initAnnotatedFigures() {
    var figures = document.querySelectorAll(".annotated-figure");

    for (var i = 0; i < figures.length; i += 1) {
      (function (figure) {
        var toggleBtn = figure.querySelector("[data-toggle-pins]");
        if (toggleBtn) {
          toggleBtn.addEventListener("click", function () {
            var hidden = figure.classList.toggle("is-pins-hidden");
            toggleBtn.textContent = hidden ? "Show pins" : "Hide pins";
            toggleBtn.setAttribute("aria-pressed", hidden ? "true" : "false");
          });
        }

        var pins = figure.querySelectorAll(".callout-pin");
        for (var p = 0; p < pins.length; p += 1) {
          (function (pin) {
            var id = pin.getAttribute("data-callout");
            pin.addEventListener("mouseenter", function () {
              clearFigureCallouts(figure);
              setActiveCallout(figure, id, true);
            });
            pin.addEventListener("mouseleave", function () {
              setActiveCallout(figure, id, false);
            });
            pin.addEventListener("focus", function () {
              clearFigureCallouts(figure);
              setActiveCallout(figure, id, true);
            });
            pin.addEventListener("blur", function () {
              setActiveCallout(figure, id, false);
            });
            pin.addEventListener("click", function () {
              clearFigureCallouts(figure);
              setActiveCallout(figure, id, true);
              var legendItem = figure.querySelector('.callout-legend li[data-callout="' + id + '"]');
              if (legendItem) {
                legendItem.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }
            });
          })(pins[p]);
        }

        var legendItems = figure.querySelectorAll(".callout-legend li[data-callout]");
        for (var l = 0; l < legendItems.length; l += 1) {
          (function (item) {
            var id = item.getAttribute("data-callout");
            item.setAttribute("tabindex", "0");
            item.addEventListener("mouseenter", function () {
              clearFigureCallouts(figure);
              setActiveCallout(figure, id, true);
            });
            item.addEventListener("mouseleave", function () {
              setActiveCallout(figure, id, false);
            });
            item.addEventListener("focus", function () {
              clearFigureCallouts(figure);
              setActiveCallout(figure, id, true);
            });
            item.addEventListener("blur", function () {
              setActiveCallout(figure, id, false);
            });
            item.addEventListener("click", function () {
              if (figure.classList.contains("is-pins-hidden")) {
                figure.classList.remove("is-pins-hidden");
                if (toggleBtn) {
                  toggleBtn.textContent = "Hide pins";
                  toggleBtn.setAttribute("aria-pressed", "false");
                }
              }
              clearFigureCallouts(figure);
              setActiveCallout(figure, id, true);
              var stage = figure.querySelector(".figure-stage");
              if (stage) {
                stage.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }
              var targetPin = figure.querySelector('.callout-pin[data-callout="' + id + '"]');
              flashPin(targetPin);
            });
            item.addEventListener("keydown", function (event) {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                item.click();
              }
            });
          })(legendItems[l]);
        }
      })(figures[i]);
    }
  }

  function initLightbox() {
    var dialog = document.getElementById("lightbox-dialog");
    var titleEl = document.getElementById("lightbox-title");
    var imgEl = document.getElementById("lightbox-img");
    var captionEl = document.getElementById("lightbox-caption");
    var closeBtn = document.getElementById("lightbox-close");

    if (!dialog || !imgEl) {
      return;
    }

    function openFigureLightbox(figure) {
      if (!figure) {
        return;
      }
      var sourceImg = figure.querySelector("img.annotated-img");
      var figureTitle = figure.querySelector(".figure-title");
      var legendItems = figure.querySelectorAll(".callout-legend li");
      if (!sourceImg) {
        return;
      }

      activeLightboxFigure = figure;
      var resolved = resolveTheme(currentThemePreference);
      var src =
        resolved === "dark"
          ? sourceImg.getAttribute("data-dark") || sourceImg.getAttribute("src")
          : sourceImg.getAttribute("data-light") || sourceImg.getAttribute("src");

      imgEl.setAttribute("src", src || "");
      imgEl.setAttribute("alt", sourceImg.getAttribute("alt") || "");
      if (titleEl) {
        titleEl.textContent = figureTitle ? figureTitle.textContent : "Screenshot Preview";
      }
      if (captionEl) {
        var altText = sourceImg.getAttribute("alt") || "";
        captionEl.textContent =
          altText + (legendItems.length ? " (" + legendItems.length + " annotated callouts)" : "");
      }

      if (typeof dialog.showModal === "function") {
        dialog.showModal();
      } else {
        dialog.setAttribute("open", "open");
      }
    }

    function closeLightbox() {
      activeLightboxFigure = null;
      if (typeof dialog.close === "function" && dialog.open) {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    }

    document.addEventListener("click", function (event) {
      var zoomBtn = event.target.closest("[data-zoom-figure]");
      if (zoomBtn) {
        openFigureLightbox(zoomBtn.closest(".annotated-figure"));
        return;
      }
      var imgTarget = event.target.closest("img.annotated-img");
      if (imgTarget) {
        openFigureLightbox(imgTarget.closest(".annotated-figure"));
      }
    });

    if (closeBtn) {
      closeBtn.addEventListener("click", closeLightbox);
    }

    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) {
        closeLightbox();
      }
    });

    dialog.addEventListener("cancel", function () {
      activeLightboxFigure = null;
    });
  }

  function initMobileDrawer() {
    var sidebar = document.getElementById("manual-sidebar");
    var backdrop = document.getElementById("sidebar-backdrop");
    var toggleBtn = document.getElementById("drawer-toggle-btn");
    var closeBtn = document.getElementById("drawer-close-btn");

    if (!sidebar || !toggleBtn) {
      return function () {};
    }

    function setOpen(open) {
      sidebar.classList.toggle("is-open", open);
      if (backdrop) {
        backdrop.classList.toggle("is-open", open);
      }
      toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
    }

    toggleBtn.addEventListener("click", function () {
      setOpen(!sidebar.classList.contains("is-open"));
    });

    if (closeBtn) {
      closeBtn.addEventListener("click", function () {
        setOpen(false);
      });
    }

    if (backdrop) {
      backdrop.addEventListener("click", function () {
        setOpen(false);
      });
    }

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && sidebar.classList.contains("is-open")) {
        setOpen(false);
      }
    });

    return setOpen;
  }

  function initSidebarSearchAndScrollSpy(closeDrawer) {
    var searchInput = document.getElementById("toc-search");
    var clearBtn = document.getElementById("toc-search-clear");
    var statusEl = document.getElementById("toc-search-status");
    var resultsEl = document.getElementById("search-results");
    var shortcutHint = document.getElementById("search-shortcut-hint");
    var globalIndex = Array.isArray(window.__MANUAL_SEARCH_INDEX__)
      ? window.__MANUAL_SEARCH_INDEX__
      : [];
    var defaultStatusText = statusEl ? statusEl.textContent : "12 chapters · 3 guides";

    function buildGlobalFlatEntries() {
      var list = [];
      for (var i = 0; i < globalIndex.length; i += 1) {
        var page = globalIndex[i];
        var pageHaystack = [
          page.title || "",
          page.num || "",
          page.keywords || "",
          page.text || "",
        ]
          .join(" ")
          .toLowerCase();
        list.push({
          title: (page.num ? page.num + " · " : "") + (page.title || page.id),
          subtitle: page.kind === "guide" ? "Guide" : page.kind === "home" ? "Overview" : "Chapter",
          href: page.href,
          haystack: pageHaystack,
        });

        var secs = Array.isArray(page.sections) ? page.sections : [];
        for (var s = 0; s < secs.length; s += 1) {
          var sec = secs[s];
          list.push({
            title: sec.title || sec.id,
            subtitle: (page.num ? page.num + " · " : "") + (page.title || page.id),
            href: sec.href,
            haystack: [
              sec.title || "",
              sec.keywords || "",
              page.title || "",
              page.num || "",
            ]
              .join(" ")
              .toLowerCase(),
          });
        }
      }
      return list;
    }

    var flatGlobalEntries = buildGlobalFlatEntries();

    function applyFilter() {
      if (!searchInput) {
        return null;
      }
      var rawQuery = searchInput.value.trim().toLowerCase();
      if (clearBtn) {
        clearBtn.classList.toggle("is-visible", rawQuery.length > 0);
      }

      if (!rawQuery) {
        if (resultsEl) {
          resultsEl.hidden = true;
          resultsEl.textContent = "";
        }
        if (statusEl) {
          statusEl.textContent = defaultStatusText;
        }
        return null;
      }

      var terms = rawQuery.split(/\s+/).filter(Boolean);
      function matchesAll(haystack) {
        for (var t = 0; t < terms.length; t += 1) {
          if (haystack.indexOf(terms[t]) === -1) {
            return false;
          }
        }
        return true;
      }

      var matches = [];
      for (var i = 0; i < flatGlobalEntries.length; i += 1) {
        if (matchesAll(flatGlobalEntries[i].haystack)) {
          matches.push(flatGlobalEntries[i]);
        }
      }

      if (resultsEl) {
        resultsEl.textContent = "";
        var maxShown = Math.min(matches.length, 20);
        for (var m = 0; m < maxShown; m += 1) {
          var entry = matches[m];
          var link = document.createElement("a");
          link.className = "search-result-item";
          link.href = entry.href;

          var titleSpan = document.createElement("span");
          titleSpan.className = "search-result-title";
          titleSpan.textContent = entry.title;

          var subSpan = document.createElement("span");
          subSpan.className = "search-result-sub";
          subSpan.textContent = entry.subtitle;

          link.appendChild(titleSpan);
          link.appendChild(subSpan);
          link.addEventListener("click", function () {
            if (window.innerWidth <= 960) {
              closeDrawer(false);
            }
          });
          resultsEl.appendChild(link);
        }
        resultsEl.hidden = maxShown === 0;
      }

      if (statusEl) {
        statusEl.textContent =
          matches.length === 0
            ? "No matching pages"
            : matches.length === 1
              ? "1 match"
              : matches.length + " matches";
      }

      return matches.length > 0 ? matches[0].href : null;
    }

    if (searchInput) {
      searchInput.addEventListener("input", applyFilter);
      searchInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          var firstHref = applyFilter();
          if (firstHref) {
            event.preventDefault();
            window.location.href = firstHref;
          }
        } else if (event.key === "Escape" && searchInput.value) {
          searchInput.value = "";
          applyFilter();
        }
      });
    }

    if (clearBtn && searchInput) {
      clearBtn.addEventListener("click", function () {
        searchInput.value = "";
        applyFilter();
        searchInput.focus();
      });
    }

    if (shortcutHint && searchInput) {
      shortcutHint.addEventListener("click", function () {
        searchInput.focus();
        searchInput.select();
      });
    }

    document.addEventListener("keydown", function (event) {
      if (!searchInput) {
        return;
      }
      var tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : "";
      var isEditable = tag === "input" || tag === "textarea" || tag === "select";
      if ((event.key === "/" && !isEditable) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault();
        searchInput.focus();
        searchInput.select();
      }
    });

    var tocLinks = document.querySelectorAll(".toc-link, .toc-sublink");
    for (var l = 0; l < tocLinks.length; l += 1) {
      tocLinks[l].addEventListener("click", function () {
        if (window.innerWidth <= 960) {
          closeDrawer(false);
        }
      });
    }

    // Scroll-spy for section sublinks on the current page only
    var sections = document.querySelectorAll("[data-toc-section][id^='sec-']");
    var subLinks = document.querySelectorAll(".toc-sublink");
    if (!("IntersectionObserver" in window) || sections.length === 0 || subLinks.length === 0) {
      return;
    }

    function setCurrentSubSection(sectionId) {
      for (var i = 0; i < subLinks.length; i += 1) {
        var link = subLinks[i];
        var href = (link.getAttribute("href") || "").replace(/^#/, "");
        var isCurrent = href === sectionId;
        link.classList.toggle("is-active", isCurrent);
        if (isCurrent) {
          link.setAttribute("aria-current", "location");
        } else {
          link.removeAttribute("aria-current");
        }
      }
    }

    var visibleMap = {};
    var observer = new IntersectionObserver(
      function (entries) {
        for (var i = 0; i < entries.length; i += 1) {
          var id = entries[i].target.getAttribute("id");
          if (id) {
            visibleMap[id] = entries[i].isIntersecting;
          }
        }
        for (var s = 0; s < sections.length; s += 1) {
          var sid = sections[s].getAttribute("id");
          if (sid && visibleMap[sid]) {
            setCurrentSubSection(sid);
            break;
          }
        }
      },
      {
        rootMargin: "-80px 0px -65% 0px",
        threshold: 0.01,
      }
    );

    for (var s = 0; s < sections.length; s += 1) {
      observer.observe(sections[s]);
    }
    setCurrentSubSection(sections[0].getAttribute("id"));
  }

  function renderStateDetail(stateKey) {
    var data = STATECHART_DATA[stateKey];
    var card = document.getElementById("statechart-detail-card");
    if (!data || !card) {
      return;
    }

    var nodes = document.querySelectorAll(".sc-node[data-state]");
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      var selected = node.getAttribute("data-state") === stateKey;
      node.classList.toggle("is-selected", selected);
      node.setAttribute("aria-pressed", selected ? "true" : "false");
    }

    var titleEl = card.querySelector("[data-sc-title]");
    var toneEl = card.querySelector("[data-sc-tone]");
    var descEl = card.querySelector("[data-sc-desc]");
    var pathEl = card.querySelector("[data-sc-path]");
    var tagsEl = card.querySelector("[data-sc-tags]");
    var actorsEl = card.querySelector("[data-sc-actors]");
    var transitionsEl = card.querySelector("[data-sc-transitions]");

    if (titleEl) {
      titleEl.textContent = data.label + " (" + data.key + ")";
    }
    if (toneEl) {
      toneEl.textContent = data.label;
      toneEl.setAttribute("data-tone", data.tone);
    }
    if (descEl) {
      descEl.textContent = data.description;
    }
    if (pathEl) {
      pathEl.textContent = data.xstatePath;
    }

    if (tagsEl) {
      tagsEl.textContent = "";
      for (var t = 0; t < data.tags.length; t += 1) {
        var tagSpan = document.createElement("span");
        tagSpan.className = "pill pill-accent mono";
        tagSpan.textContent = data.tags[t];
        tagsEl.appendChild(tagSpan);
      }
      if (data.key !== "done" && data.key !== "canceled") {
        var budgetHint = document.createElement("span");
        budgetHint.className = "pill pill-neutral mono";
        budgetHint.textContent = "+ budgetWarning / budgetBreached (orthogonal)";
        tagsEl.appendChild(budgetHint);
      }
    }

    if (actorsEl) {
      actorsEl.textContent = "";
      for (var a = 0; a < data.actors.length; a += 1) {
        var actorSpan = document.createElement("span");
        actorSpan.className = "pill pill-neutral mono";
        actorSpan.textContent = data.actors[a];
        actorsEl.appendChild(actorSpan);
      }
    }

    if (transitionsEl) {
      transitionsEl.textContent = "";
      if (data.transitions.length === 0) {
        var emptyLi = document.createElement("li");
        emptyLi.textContent = "Final state. No outgoing lifecycle transitions.";
        transitionsEl.appendChild(emptyLi);
      } else {
        for (var r = 0; r < data.transitions.length; r += 1) {
          var tr = data.transitions[r];
          var li = document.createElement("li");

          var top = document.createElement("div");
          top.className = "sc-tr-top";

          var evCode = document.createElement("code");
          evCode.className = "mono";
          evCode.textContent = tr.event;

          var targetSpan = document.createElement("span");
          targetSpan.className = "pill pill-neutral mono";
          targetSpan.textContent = "-> " + tr.targets.join(" | ");

          top.appendChild(evCode);
          top.appendChild(targetSpan);

          var guardDiv = document.createElement("div");
          guardDiv.className = "sc-tr-guard";
          guardDiv.textContent = "Guard: " + tr.guard;

          li.appendChild(top);
          li.appendChild(guardDiv);
          transitionsEl.appendChild(li);
        }
      }
    }
  }

  function initInteractiveStatechart() {
    var nodes = document.querySelectorAll(".sc-node[data-state]");
    if (nodes.length === 0) {
      return;
    }

    for (var i = 0; i < nodes.length; i += 1) {
      (function (node) {
        var stateKey = node.getAttribute("data-state");
        node.addEventListener("click", function () {
          renderStateDetail(stateKey);
        });
        node.addEventListener("keydown", function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            renderStateDetail(stateKey);
          }
        });
      })(nodes[i]);
    }

    renderStateDetail("in_review");
  }

  function initPrintButton() {
    var printBtn = document.querySelector("[data-print-manual]");
    if (printBtn) {
      printBtn.addEventListener("click", function () {
        window.print();
      });
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    initThemeControls();
    initAnnotatedFigures();
    initLightbox();
    var setDrawerOpen = initMobileDrawer();
    initSidebarSearchAndScrollSpy(setDrawerOpen);
    initInteractiveStatechart();
    initPrintButton();
  });
})();
