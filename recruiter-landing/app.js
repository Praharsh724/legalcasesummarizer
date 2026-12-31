(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LegalAssistWake = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var BACKEND_URL = "https://legalcasesummarizer.onrender.com";
  var WAKE_URL = BACKEND_URL + "/api/wake";
  var RETRY_DELAYS_MS = [3000, 5000, 8000, 12000];
  var REQUEST_TIMEOUT_MS = 10000;
  var MAX_WAIT_MS = 120000;
  var REDIRECT_DELAY_MS = 900;

  var STATES = {
    IDLE: "IDLE",
    WAKING: "WAKING",
    CHECKING: "CHECKING",
    READY: "READY",
    FAILED: "FAILED",
  };

  function isValidReadyPayload(payload) {
    return Boolean(
      payload &&
        typeof payload === "object" &&
        payload.status === "ready"
    );
  }

  function getBackoffDelayMs(attemptIndex) {
    if (attemptIndex < 0) return RETRY_DELAYS_MS[0];
    if (attemptIndex < RETRY_DELAYS_MS.length) {
      return RETRY_DELAYS_MS[attemptIndex];
    }
    return RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
  }

  function createWakeController(options) {
    var opts = options || {};
    var fetchImpl = opts.fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    var wakeUrl = opts.wakeUrl || WAKE_URL;
    var backendUrl = opts.backendUrl || BACKEND_URL;
    var requestTimeoutMs = opts.requestTimeoutMs || REQUEST_TIMEOUT_MS;
    var maxWaitMs = opts.maxWaitMs || MAX_WAIT_MS;
    var redirectDelayMs = typeof opts.redirectDelayMs === "number" ? opts.redirectDelayMs : REDIRECT_DELAY_MS;
    var onStateChange = typeof opts.onStateChange === "function" ? opts.onStateChange : function () {};
    var onRedirect = typeof opts.onRedirect === "function" ? opts.onRedirect : function () {};
    var nowFn = opts.nowFn || function () { return Date.now(); };

    var state = STATES.IDLE;
    var isRunning = false;
    var attemptCount = 0;
    var startedAtMs = 0;
    var retryTimerId = null;
    var redirectTimerId = null;
    var activeAbortController = null;
    var destroyed = false;

    function clearTimers() {
      if (retryTimerId !== null) {
        clearTimeout(retryTimerId);
        retryTimerId = null;
      }
      if (redirectTimerId !== null) {
        clearTimeout(redirectTimerId);
        redirectTimerId = null;
      }
      if (activeAbortController) {
        try {
          activeAbortController.abort();
        } catch (_) {
          // Ignore abort cleanup error
        }
        activeAbortController = null;
      }
    }

    function emit(nextState, info) {
      state = nextState;
      var elapsedMs = startedAtMs > 0 ? Math.max(0, nowFn() - startedAtMs) : 0;
      onStateChange({
        state: state,
        attemptCount: attemptCount,
        elapsedMs: elapsedMs,
        maxWaitMs: maxWaitMs,
        reason: (info && info.reason) || null,
      });
    }

    async function probeOnce() {
      if (destroyed || !isRunning) return;

      attemptCount += 1;
      emit(attemptCount === 1 ? STATES.CHECKING : STATES.WAKING, {
        reason: attemptCount === 1 ? "initial_check" : "retrying",
      });

      var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      activeAbortController = controller;
      var timeoutId = setTimeout(function () {
        if (controller) controller.abort();
      }, requestTimeoutMs);

      var succeeded = false;
      var failureReason = "unavailable";

      try {
        if (!fetchImpl) {
          throw new Error("Fetch API unavailable");
        }
        var response = await fetchImpl(wakeUrl, {
          method: "GET",
          cache: "no-store",
          mode: "cors",
          headers: { Accept: "application/json" },
          signal: controller ? controller.signal : undefined,
        });

        if (response && response.ok) {
          var data = null;
          try {
            data = await response.json();
          } catch (_) {
            failureReason = "invalid_json";
          }

          if (isValidReadyPayload(data)) {
            succeeded = true;
          } else if (failureReason !== "invalid_json") {
            failureReason = "not_ready_payload";
          }
        } else {
          failureReason = "http_" + (response ? response.status : "error");
        }
      } catch (err) {
        failureReason =
          err && err.name === "AbortError" ? "timeout" : "network_error";
      } finally {
        clearTimeout(timeoutId);
        if (activeAbortController === controller) {
          activeAbortController = null;
        }
      }

      if (destroyed || !isRunning) return;

      if (succeeded) {
        isRunning = false;
        emit(STATES.READY, { reason: "ready" });
        redirectTimerId = setTimeout(function () {
          if (!destroyed) {
            onRedirect(backendUrl);
          }
        }, redirectDelayMs);
        return;
      }

      var elapsed = nowFn() - startedAtMs;
      if (elapsed >= maxWaitMs) {
        isRunning = false;
        emit(STATES.FAILED, { reason: failureReason });
        return;
      }

      emit(STATES.WAKING, { reason: failureReason });
      var delay = Math.min(getBackoffDelayMs(attemptCount - 1), Math.max(250, maxWaitMs - elapsed));
      retryTimerId = setTimeout(function () {
        retryTimerId = null;
        void probeOnce();
      }, delay);
    }

    function start() {
      if (destroyed || isRunning) return;
      clearTimers();
      isRunning = true;
      attemptCount = 0;
      startedAtMs = nowFn();
      emit(STATES.IDLE, { reason: "starting" });
      void probeOnce();
    }

    function retry() {
      isRunning = false;
      clearTimers();
      start();
    }

    function destroy() {
      destroyed = true;
      isRunning = false;
      clearTimers();
    }

    return {
      start: start,
      retry: retry,
      destroy: destroy,
      getState: function () {
        return state;
      },
    };
  }

  function initBrowserPage() {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    var badgeEl = document.getElementById("wake-badge");
    var stateLabelEl = document.getElementById("wake-state-label");
    var timerEl = document.getElementById("wake-timer");
    var titleEl = document.getElementById("wake-title");
    var messageEl = document.getElementById("wake-message");
    var progressBarEl = document.getElementById("wake-progressbar");
    var progressFillEl = document.getElementById("wake-progress-fill");
    var attemptInfoEl = document.getElementById("wake-attempt-info");
    var retryBtnEl = document.getElementById("wake-retry-btn");

    if (!badgeEl || !titleEl || !messageEl) return;

    var uiIntervalId = null;
    var uiStartMs = Date.now();

    function stopClock() {
      if (uiIntervalId !== null) {
        clearInterval(uiIntervalId);
        uiIntervalId = null;
      }
    }

    function startClock() {
      stopClock();
      uiStartMs = Date.now();
      uiIntervalId = setInterval(function () {
        if (timerEl) {
          var secs = Math.floor((Date.now() - uiStartMs) / 1000);
          timerEl.textContent = secs + "s";
        }
      }, 1000);
    }

    function renderSnapshot(snap) {
      badgeEl.classList.remove("is-ready", "is-failed");
      if (stateLabelEl) stateLabelEl.textContent = snap.state;

      var pct = 12;
      if (snap.state === STATES.IDLE) {
        titleEl.textContent = "Preparing LegalAssist...";
        messageEl.textContent = "Checking application availability...";
        pct = 12;
      } else if (snap.state === STATES.CHECKING) {
        titleEl.textContent = "Preparing LegalAssist...";
        messageEl.textContent = "Checking application availability...";
        pct = 24;
      } else if (snap.state === STATES.WAKING) {
        titleEl.textContent = "Waking AI Workspace...";
        messageEl.textContent =
          "Our AI workspace is starting. This usually takes a little while on the free hosting tier.";
        pct = Math.min(88, 25 + Math.round((snap.elapsedMs / snap.maxWaitMs) * 65));
      } else if (snap.state === STATES.READY) {
        stopClock();
        badgeEl.classList.add("is-ready");
        titleEl.textContent = "LegalAssist is ready.";
        messageEl.textContent = "Redirecting you to the live application now...";
        pct = 100;
        if (retryBtnEl) retryBtnEl.classList.add("hidden");
      } else if (snap.state === STATES.FAILED) {
        stopClock();
        badgeEl.classList.add("is-failed");
        titleEl.textContent = "The application is taking longer than expected.";
        messageEl.textContent =
          "You can retry the automatic wake check or open the application directly.";
        pct = 100;
        if (retryBtnEl) retryBtnEl.classList.remove("hidden");
      }

      if (progressFillEl) progressFillEl.style.width = pct + "%";
      if (progressBarEl) progressBarEl.setAttribute("aria-valuenow", String(pct));
      if (attemptInfoEl) {
        attemptInfoEl.textContent =
          snap.state === STATES.READY
            ? "Connection verified (" + snap.attemptCount + " check" + (snap.attemptCount === 1 ? "" : "s") + ")."
            : snap.state === STATES.FAILED
              ? "Timed out after " + snap.attemptCount + " attempts."
              : "Check attempt " + snap.attemptCount + " • Automatic retry enabled";
      }
    }

    var controller = createWakeController({
      onStateChange: renderSnapshot,
      onRedirect: function (url) {
        window.location.assign(url);
      },
    });

    if (retryBtnEl) {
      retryBtnEl.addEventListener("click", function () {
        retryBtnEl.classList.add("hidden");
        startClock();
        controller.retry();
      });
    }

    window.addEventListener("pagehide", function () {
      stopClock();
      controller.destroy();
    });

    startClock();
    controller.start();
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initBrowserPage);
    } else {
      initBrowserPage();
    }
  }

  return {
    STATES: STATES,
    BACKEND_URL: BACKEND_URL,
    WAKE_URL: WAKE_URL,
    RETRY_DELAYS_MS: RETRY_DELAYS_MS,
    MAX_WAIT_MS: MAX_WAIT_MS,
    isValidReadyPayload: isValidReadyPayload,
    getBackoffDelayMs: getBackoffDelayMs,
    createWakeController: createWakeController,
  };
});
