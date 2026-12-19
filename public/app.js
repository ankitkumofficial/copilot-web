import {
  inlineMarkdownToHtml,
  parseMarkdownList,
  splitTableRow,
  tableDelimiter,
  tableDelimiterAlignments
} from "./prompt-editor.js";
import { initChangesPanel } from "./changes-panel.js";
import { fileReference, initFilesPanel } from "./files-panel.js";
import { initTerminalPanel } from "./terminal-panel.js";
import { initEyeCare } from "./eye-care.js";

const defaultBrandName = "Copilot Web";
const defaultBrandInitial = "C";
const contextStorageKey = "copilot-web-context";
const activeSessionStorageKey = "copilot-web-active-session";
const pendingSendsStorageKey = "copilot-web-pending-sends";
const selectionMessageMetadataStorageKey = "copilot-web-selection-messages";
const screenWakeLockStorageKey = "copilot-web-keep-awake";
const cloudSpeechStorageKey = "copilot-web-cloud-speech";
const messageSelectionHighlightName = "copilot-web-source-selection";
const selectionQuestionHighlightName = "copilot-web-selection-question";
const selectionPromptHeading = "Selected passages from the conversation:\n";
const selectionQuestionPrefix = "Question: ";
const maximumSelectionMessageMetadataEntries = 500;
const selectionNoticeDurationMs = 4000;
const contextPreferences = ["default", "long_context"];
const creditLimitStopReason = "credit_limit_reached";
const creditLimitStatus = "Session credit limit reached";
const restoreBeforeSendingMessage = "Restore this conversation before sending a message";
const maximumAttachmentCount = 10;
const maximumAttachmentBytes = 8 * 1024 * 1024;
const maximumAttachmentTotalBytes = 16 * 1024 * 1024;
const quotaUnavailableMessage =
  "GitHub CLI (gh) not available or not authenticated; quota could not be retrieved.";
const messagesBottomThreshold = 80;
const maximumInitialHistoryPages = 32;
const messagePanelPositions = new WeakMap();
const imageMimeTypesByExtension = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp"
};

function readContextPreference() {
  try {
    const stored = window.localStorage.getItem(contextStorageKey);
    return contextPreferences.includes(stored) ? stored : "default";
  } catch {
    return "default";
  }
}

function hasStoredContextPreference() {
  try {
    return contextPreferences.includes(window.localStorage.getItem(contextStorageKey));
  } catch {
    return false;
  }
}

function readActiveSessionId() {
  try {
    const sessionId = window.localStorage.getItem(activeSessionStorageKey);
    return sessionId && /^[A-Za-z0-9_-]+$/.test(sessionId) ? sessionId : null;
  } catch {
    return null;
  }
}

function saveActiveSessionId(sessionId) {
  try {
    window.localStorage.setItem(activeSessionStorageKey, sessionId);
  } catch {
    // Session restoration is a convenience; continue if storage is unavailable.
  }
}

function clearActiveSessionId() {
  try {
    window.localStorage.removeItem(activeSessionStorageKey);
  } catch {
    // Session restoration is a convenience; continue if storage is unavailable.
  }
}

function validPendingSend(entry) {
  return Boolean(entry) && typeof entry.id === "string" && typeof entry.scope === "string" &&
    (entry.sessionId === null || entry.sessionId === undefined || typeof entry.sessionId === "string") &&
    (Boolean(entry.sessionId) || (typeof entry.creation?.id === "string" && Boolean(entry.creation.body))) &&
    typeof entry.text === "string" && typeof entry.displayText === "string" &&
    Array.isArray(entry.attachments) && Array.isArray(entry.selections);
}

function readPendingSends() {
  const raw = window.sessionStorage.getItem(pendingSendsStorageKey);
  if (raw === null) {
    return [];
  }
  let stored = null;
  try {
    stored = JSON.parse(raw);
  } catch {
    // Handled below with other unreadable records.
  }
  const entries = Array.isArray(stored) ? stored.filter(validPendingSend) : [];
  if (!Array.isArray(stored) || entries.length !== stored.length) {
    // Unreadable records cannot be restored; drop them so later sends can still be saved.
    if (entries.length > 0) {
      window.sessionStorage.setItem(pendingSendsStorageKey, JSON.stringify(entries));
    } else {
      window.sessionStorage.removeItem(pendingSendsStorageKey);
    }
    showError(new Error("Some saved pending messages could not be read and were discarded."));
  }
  return entries;
}

function savePendingSend(pending) {
  const entries = readPendingSends();
  const index = entries.findIndex((entry) => entry.id === pending.id);
  if (index >= 0) {
    entries[index] = pending;
  } else {
    entries.push(pending);
  }
  window.sessionStorage.setItem(pendingSendsStorageKey, JSON.stringify(entries));
  renderPendingSendReviews(entries);
}

function forgetPendingSend(id, conversation = currentComposerConversation()) {
  try {
    const entries = readPendingSends().filter((entry) => entry.id !== id);
    if (entries.length > 0) {
      window.sessionStorage.setItem(pendingSendsStorageKey, JSON.stringify(entries));
    } else {
      window.sessionStorage.removeItem(pendingSendsStorageKey);
    }
    renderPendingSendReviews(entries);
  } catch (error) {
    showError(new Error(`Unable to clear the saved pending message: ${error.message}`), conversation);
  }
}

function submissionHeaders(id, scope) {
  return {
    "X-Copilot-Request-Id": id,
    "X-Copilot-Request-Scope": scope
  };
}

function retainPendingSendForReview(pending, conversation = currentComposerConversation()) {
  try {
    const latest = readPendingSends().find((candidate) => candidate.id === pending.id);
    if (typeof latest?.nativeMessageId === "string") {
      forgetPendingSend(pending.id, conversation);
    } else {
      savePendingSend({ ...pending, ...latest, reviewRequired: true });
    }
  } catch (error) {
    showError(new Error(`Unable to keep the unsent message for review: ${error.message}`), conversation);
  }
}

function renderPendingSendReviews(entries) {
  elements.pendingSendReviews.replaceChildren();
  const reviews = entries.filter((entry) => entry.reviewRequired === true && !entry.nativeMessageId);
  elements.pendingSendReviews.hidden = reviews.length === 0;
  for (const pending of reviews) {
    const row = document.createElement("div");
    row.className = "pending-send-review";
    const text = document.createElement("span");
    const preview = pending.displayText.trim() ||
      pending.selections.find((selection) => selection.question)?.question ||
      pending.attachments.map((attachment) => attachment.name).join(", ");
    text.textContent = `Delivery unconfirmed. Review history before resending: ${preview.slice(0, 160)}`;
    row.append(text);
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "secondary-button";
    restore.textContent = "Restore draft";
    restore.addEventListener("click", () => {
      void restoreReviewedDraft(pending).catch((error) => showError(error));
    });
    row.append(restore);
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "secondary-button";
    dismiss.textContent = "Dismiss";
    dismiss.addEventListener("click", () => forgetPendingSend(pending.id));
    row.append(dismiss);
    elements.pendingSendReviews.append(row);
  }
}

async function restoreReviewedDraft(pending) {
  const hasDraft = () => elements.input.value.length > 0 ||
    currentComposerConversation().attachments.length > 0 ||
    currentComposerConversation().selections.length > 0;
  if (hasDraft()) {
    showSelectionNotice("Send or clear your current draft before restoring another message.");
    return;
  }
  let targetConversation;
  if (state.sessions.some((session) => session.sessionId === pending.sessionId)) {
    targetConversation = conversationState(pending.sessionId);
    const loaded = await loadConversation(pending.sessionId);
    if (!loaded) {
      return;
    }
  } else {
    await startNewConversation();
    if (state.activeSessionId) {
      return;
    }
    targetConversation = state.composer;
  }
  if (currentComposerConversation() !== targetConversation) {
    return;
  }
  if (hasDraft()) {
    showSelectionNotice("This conversation already has a draft. Send or clear it before restoring another message.");
    return;
  }
  const conversation = currentComposerConversation();
  conversation.draft = pending.displayText;
  conversation.attachments = pending.attachments;
  conversation.selections = pending.selections;
  conversation.nextSelectionNumber = Math.max(0,
    ...pending.selections.map((selection) => selection.number)) + 1;
  conversation.failedPendingSendId = pending.id;
  elements.input.value = conversation.draft;
  resizePromptInput();
  renderAttachmentList();
  renderSelectionList();
  elements.input.focus();
}

function createConversationState(sessionId = null) {
  return {
    sessionId,
    loaded: sessionId === null,
    messages: [],
    messageKeys: new Map(),
    nativeMessagesActive: false,
    nativeModeKnown: false,
    nativeEventIds: new Set(),
    pendingNativeMessages: [],
    pendingSessionUpdates: [],
    renderedSessionUpdates: new Set(),
    attachments: [],
    selections: [],
    nextSelectionNumber: 1,
    draft: "",
    draftRevision: 0,
    promptQueue: [],
    pendingSubmissions: [],
    startingPromptKeys: new Set(),
    creationRequest: null,
    failedPendingSendId: null,
    syntheticMessageCounter: 0,
    lastStreamRole: null,
    currentTurnKey: null,
    currentAssistantMessageKey: null,
    currentAssistantTurnKey: null,
    currentToolGroupKey: null,
    toolGroupCounter: 0,
    configOptions: [],
    agentHints: {},
    agentFileErrors: [],
    configOverrides: {},
    sessionContext: null,
    creditLimit: null,
    activeSessionIsNew: false,
    activeSessionTitleOverride: null,
    usage: {
      aicNano: null,
      aicLimit: null,
      sessionAicNano: null,
      inheritedAicNano: null
    },
    contextUsage: {
      used: null,
      size: null
    },
    usageRevision: 0,
    status: "Ready",
    busy: false,
    activePromptKey: null,
    cancelRequested: false,
    pauseRequest: null,
    recoveredPrompt: false,
    recoveredPromptId: null,
    recoveredPromptPollTimer: null,
    promptRunId: 0,
    promptRequestController: null,
    loading: false,
    history: null,
    historyLoading: false,
    historyLoadPromise: null,
    historyError: "",
    historyWarning: "",
    historyGeneration: 0,
    newerHistoryHidden: false,
    lastScrollTop: 0,
    lastScrollAtBottom: true,
    configurationBusy: false,
    attachmentBusy: false,
    pendingPermission: null,
    drainPromise: null
  };
}

function copySelectionReference(selection) {
  if (selection.kind === "diff") {
    return { ...selection, segments: selection.segments.map((segment) => ({ ...segment })) };
  }
  return {
    ...selection,
    startPath: [...selection.startPath],
    endPath: [...selection.endPath]
  };
}

function isStoredSelectionReference(value) {
  if (value?.question !== undefined && typeof value.question !== "string") {
    return false;
  }
  if (value?.kind === "diff") {
    return isStoredDiffSelectionReference(value);
  }
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    Number.isInteger(value.number) &&
    value.number > 0 &&
    typeof value.text === "string" &&
    (value.sessionId === null || typeof value.sessionId === "string") &&
    Number.isInteger(value.messageIndex) &&
    value.messageIndex >= 0 &&
    Array.isArray(value.startPath) &&
    value.startPath.every((index) => Number.isInteger(index) && index >= 0) &&
    Number.isInteger(value.startOffset) &&
    value.startOffset >= 0 &&
    Array.isArray(value.endPath) &&
    value.endPath.every((index) => Number.isInteger(index) && index >= 0) &&
    Number.isInteger(value.endOffset) &&
    value.endOffset >= 0 &&
    (value.sourceMessageId === undefined || typeof value.sourceMessageId === "string") &&
    (value.sourceKey === undefined || value.sourceKey === null || typeof value.sourceKey === "string") &&
    (
      value.sourceOrdinal === undefined ||
      (Number.isInteger(value.sourceOrdinal) && value.sourceOrdinal >= 0)
    )
  );
}

function isStoredDiffSelectionReference(value) {
  return Boolean(
    typeof value.id === "string" &&
    Number.isInteger(value.number) &&
    value.number > 0 &&
    typeof value.text === "string" &&
    typeof value.repository === "string" &&
    typeof value.path === "string" &&
    (value.section === "staged" || value.section === "unstaged") &&
    (value.tab === "current" || value.tab === "all") &&
    typeof value.full === "boolean" &&
    Array.isArray(value.segments) &&
    value.segments.length > 0 &&
    value.segments.every((segment) => (
      Number.isInteger(segment?.hunkIndex) && segment.hunkIndex >= 0 &&
      Number.isInteger(segment.lineIndex) && segment.lineIndex >= 0 &&
      Number.isInteger(segment.start) && segment.start >= 0 &&
      Number.isInteger(segment.end) && segment.end >= segment.start &&
      typeof segment.text === "string"
    ))
  );
}

function compactSelectionText(text) {
  return text.replace(/\s+/g, "");
}

function readSelectionMessageMetadata() {
  try {
    const stored = window.localStorage.getItem(selectionMessageMetadataStorageKey);
    if (!stored) {
      return Object.create(null);
    }
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.create(null);
    }
    const metadata = Object.create(null);
    for (const [sessionId, entries] of Object.entries(parsed)) {
      if (!/^[A-Za-z0-9_-]+$/.test(sessionId) || !Array.isArray(entries)) {
        continue;
      }
      metadata[sessionId] = entries.filter((entry) => (
        entry &&
        typeof entry === "object" &&
        typeof entry.promptText === "string" &&
        typeof entry.displayText === "string" &&
        Array.isArray(entry.selections) &&
        entry.selections.length > 0 &&
        entry.selections.every(isStoredSelectionReference)
      )).map((entry) => ({
        promptText: entry.promptText,
        displayText: entry.displayText,
        selections: entry.selections.map(copySelectionReference),
        ...(typeof entry.messageId === "string" ? { messageId: entry.messageId } : {}),
        ...(typeof entry.clientPromptId === "string" ? { clientPromptId: entry.clientPromptId } : {}),
        createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0
      }));
      if (metadata[sessionId].length === 0) {
        delete metadata[sessionId];
      }
    }
    return metadata;
  } catch (error) {
    console.warn("Unable to restore selected-message formatting", error);
    return Object.create(null);
  }
}

let selectionMessageMetadata = readSelectionMessageMetadata();
const selectionMessageRestorationCounts = new Map();

function selectionMessageMetadataEntries() {
  return Object.entries(selectionMessageMetadata).flatMap(([sessionId, entries]) => (
    entries.map((entry) => ({ sessionId, entry }))
  ));
}

function removeOldestSelectionMessageMetadata(count, protectedEntry = null) {
  const oldest = selectionMessageMetadataEntries()
    .filter(({ entry }) => entry !== protectedEntry)
    .sort((left, right) => left.entry.createdAt - right.entry.createdAt)
    .slice(0, count);
  for (const { sessionId, entry } of oldest) {
    const entries = selectionMessageMetadata[sessionId];
    const index = entries?.indexOf(entry) ?? -1;
    if (index >= 0) {
      entries.splice(index, 1);
    }
    if (entries?.length === 0) {
      delete selectionMessageMetadata[sessionId];
    }
  }
  return oldest.length;
}

function writeSelectionMessageMetadata(protectedEntry = null) {
  const overflow = selectionMessageMetadataEntries().length - maximumSelectionMessageMetadataEntries;
  if (overflow > 0) {
    removeOldestSelectionMessageMetadata(overflow, protectedEntry);
  }
  while (true) {
    try {
      if (Object.keys(selectionMessageMetadata).length === 0) {
        window.localStorage.removeItem(selectionMessageMetadataStorageKey);
      } else {
        window.localStorage.setItem(
          selectionMessageMetadataStorageKey,
          JSON.stringify(selectionMessageMetadata)
        );
      }
      return true;
    } catch (error) {
      const evictable = selectionMessageMetadataEntries()
        .filter(({ entry }) => entry !== protectedEntry)
        .length;
      if (evictable === 0) {
        console.warn("Unable to persist selected-message formatting", error);
        return false;
      }
      removeOldestSelectionMessageMetadata(Math.max(1, Math.ceil(evictable / 4)), protectedEntry);
    }
  }
}

function persistSelectionMessageMetadata(sessionId, promptText, displayText, selections, clientPromptId = null) {
  const entries = selectionMessageMetadata[sessionId] ?? [];
  if (clientPromptId && entries.some((entry) => entry.clientPromptId === clientPromptId)) {
    return true;
  }
  selectionMessageMetadata[sessionId] = entries;
  const entry = {
    promptText,
    displayText,
    selections: selections.map(copySelectionReference),
    ...(clientPromptId ? { clientPromptId } : {}),
    createdAt: Date.now()
  };
  entries.push(entry);
  if (writeSelectionMessageMetadata(entry)) {
    return true;
  }
  const index = entries.indexOf(entry);
  if (index >= 0) {
    entries.splice(index, 1);
  }
  if (entries.length === 0) {
    delete selectionMessageMetadata[sessionId];
  }
  return false;
}

function pruneSelectionMessageMetadata(listedSessionIds, requestStartedAt) {
  let changed = false;
  for (const [sessionId, entries] of Object.entries(selectionMessageMetadata)) {
    if (
      listedSessionIds.has(sessionId) ||
      state.conversations.has(sessionId) ||
      entries.some((entry) => entry.createdAt >= requestStartedAt)
    ) {
      continue;
    }
    delete selectionMessageMetadata[sessionId];
    selectionMessageRestorationCounts.delete(sessionId);
    changed = true;
  }
  if (changed) {
    writeSelectionMessageMetadata();
  }
}

function parseSelectionPrompt(text) {
  const marker = `\n\n${selectionPromptHeading}`;
  const markerIndex = text.lastIndexOf(marker);
  if (markerIndex < 0 && !text.startsWith(selectionPromptHeading)) {
    return null;
  }
  const selectionText = text.slice(markerIndex < 0 ? selectionPromptHeading.length : markerIndex + marker.length);
  const headers = Array.from(
    selectionText.matchAll(/(?:^|\n\n)Selection (\d+):\n/g)
  );
  if (headers.length === 0 || headers[0].index !== 0) {
    return null;
  }

  const selections = [];
  for (const [index, header] of headers.entries()) {
    const nextHeader = headers[index + 1];
    const contentStart = header.index + header[0].length;
    const contentEnd = nextHeader?.index ?? selectionText.length;
    const lines = selectionText.slice(contentStart, contentEnd).split("\n");
    const questionLines = [];
    let excerptStart = 0;
    if (lines[0]?.startsWith(selectionQuestionPrefix)) {
      questionLines.push(lines[excerptStart++].slice(selectionQuestionPrefix.length));
      while (lines[excerptStart]?.startsWith("  ")) {
        questionLines.push(lines[excerptStart++].slice(2));
      }
    }
    const question = questionLines.join("\n");
    const excerpt = lines.slice(excerptStart);
    if (!excerpt.every((line) => line.startsWith("> "))) {
      return null;
    }
    const selectedText = excerpt.map((line) => line.slice(2)).join("\n").trim();
    const number = Number(header[1]);
    if (!selectedText || !Number.isInteger(number) || number < 1) {
      return null;
    }
    selections.push({ number, text: selectedText, ...(question ? { question } : {}) });
  }
  return {
    displayText: markerIndex < 0 ? "" : text.slice(0, markerIndex),
    selections
  };
}

function messageSelectionSearchText(message) {
  if (message.role !== "assistant" && message.role !== "user") {
    return message.text;
  }
  const rendered = document.createElement("div");
  rendered.innerHTML = renderMarkdown(message.text);
  return rendered.textContent ?? "";
}

function findSelectionSourceMessageIndex(conversation, beforeIndex, selectedText) {
  const compactSelection = compactSelectionText(selectedText);
  if (!compactSelection) {
    return -1;
  }
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const message = conversation.messages[index];
    if (!message || (message.role !== "user" && message.role !== "assistant")) {
      continue;
    }
    if (compactSelectionText(messageSelectionSearchText(message)).includes(compactSelection)) {
      return index;
    }
  }
  return -1;
}

function restoreSelectionMessageMetadata(message, conversation) {
  if (
    !conversation.loading ||
    !conversation.sessionId ||
    message.role !== "user" ||
    message.selectionMetadataRestored
  ) {
    return;
  }
  const promptText = message.rawSelectionPromptText ?? message.text;
  const { hasWorkingDirectoryNote, text: unprefixedText } = splitWorkingDirectoryNote(promptText);
  const storedEntries = selectionMessageMetadata[conversation.sessionId] ?? [];
  const recoveredPrompt = parseSelectionPrompt(unprefixedText);
  const identified = storedEntries.find((entry) => (
    (message.nativeMessageId && entry.messageId === message.nativeMessageId) ||
    (message.clientPromptId && entry.clientPromptId === message.clientPromptId)
  ));
  let entries = identified ? [identified] : storedEntries.filter((entry) => entry.promptText === promptText);
  if (entries.length === 0 && !recoveredPrompt) {
    entries = storedEntries.filter((entry) => (
      entry.displayText === promptText &&
      entry.selections.every((selection) => !selection.question)
    ));
  }
  const sessionCounts = selectionMessageRestorationCounts.get(conversation.sessionId) ?? new Map();
  const matchingIndex = identified
    ? 0
    : Math.min(sessionCounts.get(promptText) ?? 0, entries.length - 1);
  const entry = entries[matchingIndex];
  if (entry) {
    if (!identified) {
      sessionCounts.set(promptText, matchingIndex + 1);
      selectionMessageRestorationCounts.set(conversation.sessionId, sessionCounts);
    }
    message.text = entry.displayText;
    message.selections = entry.selections.map(copySelectionReference);
    message.selectionMetadataRestored = true;
    return;
  }

  const recovered = recoveredPrompt;
  if (!recovered) {
    if (hasWorkingDirectoryNote) {
      message.text = unprefixedText;
    }
    return;
  }
  const messageIndex = conversation.messages.indexOf(message);
  const selections = recovered.selections.map((selection) => {
    const sourceIndex = findSelectionSourceMessageIndex(
      conversation,
      messageIndex,
      selection.text
    );
    return {
      id: `selection-${selection.number}`,
      ...selection,
      sessionId: conversation.sessionId,
      messageIndex: Math.max(0, sourceIndex),
      ...(sourceIndex >= 0 && conversation.messages[sourceIndex].nativeMessageId
        ? { sourceMessageId: conversation.messages[sourceIndex].nativeMessageId } : {}),
      startPath: [],
      startOffset: 0,
      endPath: [],
      endOffset: 0
    };
  });
  message.text = recovered.displayText;
  message.selections = selections;
  message.selectionMetadataRestored = true;
}

function moveSelectionMessageMetadata(previousSessionId, nextSessionId) {
  const entries = selectionMessageMetadata[previousSessionId];
  if (entries) {
    selectionMessageMetadata[nextSessionId] = [
      ...(selectionMessageMetadata[nextSessionId] ?? []),
      ...entries.map((entry) => ({
        ...entry,
        selections: entry.selections.map((selection) => ({
          ...copySelectionReference(selection),
          sessionId: selection.sessionId === previousSessionId
            ? nextSessionId
            : selection.sessionId
        }))
      }))
    ];
    delete selectionMessageMetadata[previousSessionId];
    writeSelectionMessageMetadata();
  }
  selectionMessageRestorationCounts.delete(previousSessionId);
  selectionMessageRestorationCounts.delete(nextSessionId);
}

function clearSelectionMessageMetadata(sessionId) {
  delete selectionMessageMetadata[sessionId];
  selectionMessageRestorationCounts.delete(sessionId);
  writeSelectionMessageMetadata();
}

const state = {
  brandName: defaultBrandName,
  brandInitial: defaultBrandInitial,
  sessions: [],
  conversations: new Map(),
  composer: createConversationState(),
  activeSessionId: null,
  requestScope: null,
  capabilities: {
    promptCapabilities: {
      image: false,
      audio: false,
      embeddedContext: false
    },
    sessionCapabilities: {
      delete: false
    }
  },
  projectsDirectory: "",
  newSessionDefaults: null,
  nativeMessageHistoryAvailable: false,
  branchingAvailable: false,
  quota: {
    status: "loading",
    used: null,
    total: null,
    today: null,
    pace: null
  },
  selectedContext: readContextPreference(),
  deletingSessionIds: new Set(),
  archivingSessionIds: new Set(),
  archivedSectionExpanded: false,
  renamingSessionId: null,
  permissionDialogSessionId: null,
  connectionStatus: "connecting",
  connectionLabel: "Connecting..."
};
const conversationCreationPromises = new WeakMap();
let pendingSendsRestored = false;

function conversationState(sessionId, create = true) {
  if (!sessionId) {
    return state.composer;
  }
  let conversation = state.conversations.get(sessionId);
  if (!conversation && create) {
    conversation = createConversationState(sessionId);
    conversation.nativeMessagesActive = state.nativeMessageHistoryAvailable;
    conversation.nativeModeKnown = !state.nativeMessageHistoryAvailable;
    state.conversations.set(sessionId, conversation);
  }
  return conversation ?? null;
}

function activeConversation() {
  return conversationState(state.activeSessionId, false);
}

function messageIdentity(message) {
  if (message.nativeMessageId) {
    return `native:${message.role}:${message.nativeMessageId}`;
  }
  if (message.role === "tool") {
    return message.toolActivities?.length > 0
      ? `tool:${message.toolActivities[0].id}`
      : message.toolGroupKey;
  }
  return message.displayKey ?? message.localMessageKey ?? null;
}

function reindexMessages(conversation) {
  conversation.messageKeys.clear();
  const indexes = new Map();
  conversation.messages.forEach((message, index) => {
    for (const key of [
      messageIdentity(message),
      message.displayKey,
      message.localMessageKey
    ]) {
      if (key) {
        conversation.messageKeys.set(key, index);
        indexes.set(key, index);
      }
    }
  });
  if (isActiveConversation(conversation)) {
    for (const article of elements.messages.querySelectorAll(".message")) {
      const index = indexes.get(article.dataset.messageKey);
      if (index !== undefined) {
        article.dataset.messageIndex = String(index);
      }
    }
  }
  conversation.nativeEventIds = new Set(conversation.messages
    .map((message) => message.nativeEventId)
    .filter(Boolean));
}

function currentComposerConversation() {
  return activeConversation() ?? state.composer;
}

function isActiveConversation(conversation) {
  return conversation === activeConversation();
}
let defaultsRequestId = 0;
let quotaRequestId = 0;
const eventReconnectInitialDelayMs = 1000;
const eventReconnectMaximumDelayMs = 5000;
let eventSource = null;
let eventReconnectTimer = null;
let eventReconnectDelayMs = eventReconnectInitialDelayMs;
let eventReconnectInProgress = false;
const pendingPromptCompletions = new Map();
const serverPromptStates = new Map();
let serverPromptRevision = 0;
let serverPromptRequestId = 0;
let lastSessionListRequestId = 0;
let pendingMessageSelection = null;
let selectionQuestion = null;
let pointerSelectionInProgress = false;
let keyboardSelectionInProgress = false;
let messageSelectionHighlightTimer = null;
let activeMessageSelectionHighlight = null;
let selectionNoticeTimer = null;
let renderedMessagesConversation = null;
let changesPanel = null;
let terminalPanel = null;
let filesPanel = null;

const elements = {
  statusFavicon: document.querySelector("#app-favicon"),
  brandMark: document.querySelector("#brand-mark"),
  brandName: document.querySelector("#brand-name"),
  newChat: document.querySelector("#new-chat"),
  search: document.querySelector("#session-search"),
  sessionList: document.querySelector("#session-list"),
  connectionStatus: document.querySelector("#connection-status"),
  connectionLabel: document.querySelector("#connection-label"),
  themeToggle: document.querySelector("#theme-toggle"),
  sidebarToggle: document.querySelector("#sidebar-toggle"),
  appShell: document.querySelector(".app-shell"),
  sidebarResizer: document.querySelector("#sidebar-resizer"),
  modelSelect: document.querySelector("#model-select"),
  agentToggle: document.querySelector("#agent-toggle"),
  agentCurrent: document.querySelector("#agent-current"),
  agentOptions: document.querySelector("#agent-options"),
  agentOptionTemplate: document.querySelector("#agent-option-template"),
  contextSelect: document.querySelector("#context-select"),
  reasoningSelect: document.querySelector("#reasoning-select"),
  modelOptionsButton: document.querySelector("#model-options-button"),
  modelOptions: document.querySelector("#model-options"),
  modelCurrent: document.querySelector("#model-current"),
  modelOptionsSummary: document.querySelector("#model-options-summary"),
  sessionLimitButton: document.querySelector("#session-limit-button"),
  sessionLimitDialog: document.querySelector("#session-limit-dialog"),
  sessionLimitForm: document.querySelector("#session-limit-form"),
  sessionLimitInput: document.querySelector("#session-limit-input"),
  sessionLimitRemove: document.querySelector("#session-limit-remove"),
  sessionLimitCancel: document.querySelector("#session-limit-cancel"),
  sessionLimitSave: document.querySelector("#session-limit-save"),
  sessionLimitError: document.querySelector("#session-limit-error"),
  sessionUsageButton: document.querySelector("#session-usage-button"),
  sessionUsageDetails: document.querySelector("#session-usage-details"),
  sessionUsageValue: document.querySelector("#session-usage-value"),
  usageButton: document.querySelector("#usage-button"),
  usageSummary: document.querySelector("#usage-summary"),
  usageAic: document.querySelector("#usage-aic"),
  usageContextMetric: document.querySelector("#usage-context-metric"),
  usageContext: document.querySelector("#usage-context"),
  usageContextWarning: document.querySelector("#usage-context-warning"),
  usageLimitWarning: document.querySelector("#usage-limit-warning"),
  usageAicDetails: document.querySelector("#usage-aic-details"),
  usageQuotaValue: document.querySelector("#usage-quota-value"),
  usageQuotaStatus: document.querySelector("#usage-quota-status"),
  usageQuotaDetails: document.querySelector("#usage-quota-details"),
  usageQuotaDetailsTitle: document.querySelector("#usage-quota-details-title"),
  usageQuotaDetailsRows: document.querySelector("#usage-quota-details-rows"),
  messages: document.querySelector("#messages"),
  scrollToBottom: document.querySelector("#scroll-to-bottom"),
  selectionActions: document.querySelector("#selection-actions"),
  askSelection: document.querySelector("#ask-selection"),
  selectionQuestion: document.querySelector("#selection-question"),
  selectionQuestionInput: document.querySelector("#selection-question-input"),
  selectionQuestionHint: document.querySelector("#selection-question-hint"),
  selectionQuestionSendModifier: document.querySelector("#selection-question-send-modifier"),
  selectionQuestionMic: document.querySelector("#selection-question-mic"),
  selectionQuestionSourceStatus: document.querySelector("#selection-question-source-status"),
  selectionQuestionVoiceStatus: document.querySelector("#selection-question-voice-status"),
  addSelectionQuestion: document.querySelector("#add-selection-question"),
  askBranchSelection: document.querySelector("#ask-branch-selection"),
  speakSelectionButtons: Array.from(document.querySelectorAll("#selection-actions .speak-selection")),
  selectionList: document.querySelector("#selection-list"),
  selectionStatus: document.querySelector("#selection-status"),
  emptyState: document.querySelector("#empty-state"),
  loadingState: document.querySelector("#loading-state"),
  composer: document.querySelector("#composer"),
  composerArchiveNotice: document.querySelector("#composer-archive-notice"),
  composerSettings: document.querySelector(".composer-settings"),
  pendingSendReviews: document.querySelector("#pending-send-reviews"),
  input: document.querySelector("#prompt-input"),
  attachmentList: document.querySelector("#attachment-list"),
  dropHint: document.querySelector("#drop-hint"),
  attachFiles: document.querySelector("#attach-files"),
  fileInput: document.querySelector("#file-input"),
  voiceInput: document.querySelector("#voice-input"),
  voiceInputStatus: document.querySelector("#voice-input-status"),
  keepAwake: document.querySelector("#keep-awake"),
  keepAwakeStatus: document.querySelector("#keep-awake-status"),
  voicesOpen: document.querySelector("#voices-open"),
  voicesDialog: document.querySelector("#voices-dialog"),
  quotaConfigOpen: document.querySelector("#quota-config-open"),
  quotaConfigDialog: document.querySelector("#quota-config-dialog"),
  quotaConfigForm: document.querySelector("#quota-config-form"),
  quotaCalendar: document.querySelector("#quota-calendar"),
  quotaDaysOffSummary: document.querySelector("#quota-days-off-summary"),
  quotaConfigError: document.querySelector("#quota-config-error"),
  quotaConfigCancel: document.querySelector("#quota-config-cancel"),
  quotaConfigSave: document.querySelector("#quota-config-save"),
  voicesCloudToggle: document.querySelector("#voices-cloud-toggle"),
  voicesCloudEnabled: document.querySelector("#voices-cloud-enabled"),
  voicesTabs: document.querySelector("#voices-tabs"),
  voicesSections: document.querySelector("#voices-sections"),
  voicesStatus: document.querySelector("#voices-status"),
  voicesReset: document.querySelector("#voices-reset"),
  voicesDone: document.querySelector("#voices-done"),
  reconnectTools: document.querySelector("#reconnect-tools"),
  moreActions: document.querySelector("#composer-more-button"),
  moreActionsMenu: document.querySelector("#composer-more-menu"),
  send: document.querySelector("#send-prompt"),
  cancel: document.querySelector("#cancel-prompt"),
  pause: document.querySelector("#pause-prompt"),
  permissionDialog: document.querySelector("#permission-dialog"),
  permissionTitle: document.querySelector("#permission-title"),
  permissionDescription: document.querySelector("#permission-description"),
  permissionOptions: document.querySelector("#permission-options"),
  permissionCancel: document.querySelector("#permission-cancel"),
  deleteDialog: document.querySelector("#delete-dialog"),
  deleteForm: document.querySelector("#delete-form"),
  deleteConfirm: document.querySelector("#delete-confirm"),
  deleteTitle: document.querySelector("#delete-title"),
  deleteDescription: document.querySelector("#delete-description"),
  archiveDialog: document.querySelector("#archive-dialog"),
  serverRestart: document.querySelector("#server-restart"),
  serverStop: document.querySelector("#server-stop"),
  serverStatus: document.querySelector("#server-status"),
  serverDialog: document.querySelector("#server-dialog"),
  serverForm: document.querySelector("#server-form"),
  serverDialogTitle: document.querySelector("#server-dialog-title"),
  serverDialogDescription: document.querySelector("#server-dialog-description"),
  serverDialogConfirm: document.querySelector("#server-dialog-confirm"),
  archiveTitle: document.querySelector("#archive-title"),
  renameDialog: document.querySelector("#rename-dialog"),
  renameForm: document.querySelector("#rename-form"),
  renameTitle: document.querySelector("#rename-title"),
  renameInput: document.querySelector("#rename-input"),
  renameConfirm: document.querySelector("#rename-confirm"),
  imagePreviewDialog: document.querySelector("#image-preview-dialog"),
  imagePreviewImage: document.querySelector("#image-preview-image"),
  filePreviewTitle: document.querySelector("#file-preview-title"),
  filePreviewViewToggle: document.querySelector("#file-preview-view-toggle"),
  filePreviewToolbar: document.querySelector("#file-preview-toolbar"),
  filePreviewEdit: document.querySelector("#file-preview-edit"),
  filePreviewSave: document.querySelector("#file-preview-save"),
  filePreviewCancel: document.querySelector("#file-preview-cancel"),
  filePreviewFormatted: document.querySelector("#file-preview-view-formatted"),
  filePreviewRaw: document.querySelector("#file-preview-view-raw"),
  filePreviewContent: document.querySelector("#file-preview-content")
};

const speechRecognitionConstructor = window.SpeechRecognition ?? window.webkitSpeechRecognition;
const serverControlState = {
  available: true,
  unavailableMessage: "",
  busy: false,
  stopped: false
};
const serverStopTimeoutMs = 30_000;
const serverRestartTimeoutMs = 180_000;
let pendingServerConfirmation = null;

const voiceInputState = {
  supported: Boolean(window.isSecureContext) && typeof speechRecognitionConstructor === "function",
  unavailableReason: window.isSecureContext
    ? "Speech recognition is not supported by this browser."
    : "Voice input requires HTTPS or localhost.",
  session: null,
  owner: null,
  notice: null
};
let pendingVoiceSubmit = null;

const selectionSpeechLanguages = {
  en: { name: "English", locale: "en-US" },
  de: { name: "German", locale: "de-DE" }
};
// macOS novelty, legacy MacInTalk, and Eloquence voices are poor defaults for reading text aloud.
const noveltySpeechVoiceNames = new Set([
  "Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos", "Deranged", "Fred",
  "Good News", "Hysterical", "Jester", "Junior", "Kathy", "Organ", "Pipe Organ", "Princess",
  "Ralph", "Superstar", "Trinoids", "Whisper", "Wobble", "Zarvox"
]);
const eloquenceSpeechVoiceNames = new Set([
  "Eddy", "Flo", "Grandma", "Grandpa", "Reed", "Rocko", "Sandy", "Shelley"
]);
const speechSynthesisApi = window.speechSynthesis &&
  typeof window.speechSynthesis.speak === "function" &&
  typeof window.SpeechSynthesisUtterance === "function"
  ? window.speechSynthesis
  : null;
const speechVoiceLoadTimeoutMs = 3000;
const speechStartTimeoutMs = 5000;
const speechGoogleTimeoutMs = 90_000;
let selectionSpeechProvider = "browser";
let cloudSpeechSupported = false;
let cloudSpeechEnabled = readCloudSpeechPreference();
let speechAudioContext = null;
const cloudSpeechNotSetTitle = "Cloud TTS is not set. Set COPILOT_WEB_GOOGLE_TTS_CREDENTIALS to a service account key file, then restart copilot-web.";
const cloudSpeechOnTitle = "Turn off to read aloud with local system voices.";
const cloudVoiceStorageKey = "copilot-web-cloud-voices";
const cloudVoiceSampleLimit = 40;
const cloudVoiceSampleTimeoutMs = 30_000;
const cloudVoiceSampleFailedMessage = "The sample could not be played. Check the server log for details.";
const cloudVoiceLanguageNames = { en: "English", de: "German" };
const cloudVoiceSampleText = {
  en: "Here is how I will read your selected text aloud.",
  de: "So klinge ich, wenn ich markierten Text für dich vorlese."
};
const cloudVoiceSamples = new Map();
let cloudVoiceOptions = [];
let cloudVoiceDefaults = null;
let cloudVoiceStyleMaxLength = 210;
let cloudVoiceSampleController = null;
let cloudVoiceSampleSource = null;
let cloudVoiceSampleGeneration = 0;
const selectionSpeech = {
  generation: 0,
  language: null,
  status: "idle",
  utterance: null,
  playback: null,
  startTimer: null,
  voicesSettled: false
};

const screenWakeLock = {
  enabled: typeof navigator.wakeLock?.request === "function" && readScreenWakeLockPreference(),
  sentinel: null,
  busy: false,
  pageActive: true,
  error: null
};

function readScreenWakeLockPreference() {
  try {
    return window.localStorage.getItem(screenWakeLockStorageKey) === "true";
  } catch (error) {
    console.warn("Unable to restore the keep-awake preference", error);
    return false;
  }
}

function setScreenWakeLockEnabled(enabled) {
  screenWakeLock.enabled = enabled;
  try {
    window.localStorage.setItem(screenWakeLockStorageKey, String(enabled));
  } catch (error) {
    console.warn("Unable to save the keep-awake preference; it may reset after a refresh", error);
  }
}

function shouldKeepScreenAwake() {
  return screenWakeLock.enabled && screenWakeLock.pageActive &&
    document.visibilityState === "visible";
}

function renderScreenWakeLock() {
  const supported = typeof navigator.wakeLock?.request === "function";
  const active = screenWakeLock.sentinel !== null && !screenWakeLock.sentinel.released;
  const status = screenWakeLock.error ? "error"
    : active ? "on" : screenWakeLock.enabled ? "paused" : "off";
  const label = !supported ? "Keep awake: Unavailable in this browser"
    : screenWakeLock.error ? `Keep awake: ${screenWakeLock.error}`
    : screenWakeLock.busy ? "Keep awake: Updating..."
    : active ? "Keep awake: On"
    : screenWakeLock.enabled ? "Keep awake: On (paused)" : "Keep awake: Off";
  const hint = !supported ? "Prevent display from sleeping (needs a supported browser and HTTPS or localhost)"
    : screenWakeLock.error ? `Prevent display from sleeping. ${screenWakeLock.error}`
    : screenWakeLock.busy ? "Prevent display from sleeping (updating...)"
    : active ? "Keeping the display awake while this tab is visible"
    : screenWakeLock.enabled ? "Paused: the display can sleep until this tab is visible again"
    : "Prevent display from sleeping while this tab is visible";
  const message = !supported ? "Screen Wake Lock requires a supported browser and HTTPS or localhost."
    : screenWakeLock.error ?? (screenWakeLock.busy ? "Updating screen wake lock..."
      : active ? "Keep awake is on while this tab is visible."
      : screenWakeLock.enabled
        ? "Keep awake is paused. Return to this tab to resume, or toggle Off and On to retry."
        : "Keep awake is off.");
  elements.keepAwake.disabled = !supported || screenWakeLock.busy;
  elements.keepAwake.dataset.status = status;
  elements.keepAwake.setAttribute("aria-pressed", String(screenWakeLock.enabled));
  elements.keepAwake.setAttribute("aria-label", label);
  elements.keepAwake.title = hint;
  elements.keepAwakeStatus.textContent = message;
  elements.keepAwakeStatus.dataset.error = String(screenWakeLock.error !== null);
  elements.keepAwakeStatus.classList.toggle(
    "visually-hidden",
    !screenWakeLock.error && (status !== "paused" || screenWakeLock.busy)
  );
}

async function updateScreenWakeLock() {
  if (screenWakeLock.busy) {
    return;
  }
  const shouldHold = shouldKeepScreenAwake();
  const active = screenWakeLock.sentinel !== null && !screenWakeLock.sentinel.released;
  if (shouldHold === active) {
    renderScreenWakeLock();
    return;
  }
  screenWakeLock.busy = true;
  screenWakeLock.error = null;
  renderScreenWakeLock();
  try {
    if (shouldHold) {
      const sentinel = await navigator.wakeLock.request("screen");
      screenWakeLock.sentinel = sentinel;
      sentinel.addEventListener("release", () => {
        if (screenWakeLock.sentinel === sentinel) {
          screenWakeLock.sentinel = null;
          renderScreenWakeLock();
        }
      });
    } else {
      await screenWakeLock.sentinel.release();
      screenWakeLock.sentinel = null;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    screenWakeLock.error = `Unable to ${shouldHold ? "enable" : "disable"} keep awake: ${detail}`;
  } finally {
    screenWakeLock.busy = false;
    renderScreenWakeLock();
    if (!screenWakeLock.error && shouldHold !== shouldKeepScreenAwake()) {
      void updateScreenWakeLock();
    }
  }
}

function initialFromBrandName(name) {
  const firstCharacter = Array.from(name)[0] ?? defaultBrandInitial;
  return Array.from(firstCharacter.toUpperCase())[0] ?? defaultBrandInitial;
}

function applyBranding(value, initial) {
  const name = typeof value === "string" ? value.trim() : "";
  state.brandName = name || defaultBrandName;
  const configuredInitial = typeof initial === "string" ? initial.trim() : "";
  state.brandInitial = configuredInitial
    ? initialFromBrandName(configuredInitial)
    : initialFromBrandName(state.brandName);
  elements.brandName.textContent = state.brandName;
  elements.brandMark.textContent = state.brandInitial;
  document.title = state.brandName;
}

const statusFaviconColors = {
  connected: "#51d68a",
  connecting: "#e5b75c",
  error: "#f2788b",
  stopped: "#9aa2af"
};

function renderStatusFavicon(status) {
  if (!elements.statusFavicon) {
    return;
  }
  const color = statusFaviconColors[status] ?? statusFaviconColors.connecting;
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
      <circle cx="16" cy="16" r="9" fill="${color}"/>
      <circle cx="16" cy="16" r="14" fill="none" stroke="${color}" stroke-opacity=".2" stroke-width="3"/>
    </svg>
  `;
  elements.statusFavicon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const themeStorageKey = "copilot-web-theme";
const sidebarCollapsedStorageKey = "copilot-web-sidebar-collapsed";
const sidebarWidthStorageKey = "copilot-web-sidebar-width";
const defaultSidebarWidth = 320;
const minimumSidebarWidth = 220;
const themePreferenceNames = ["system", "light", "dark"];
let themePreference = readThemePreference();
let sidebarCollapsed = readSidebarCollapsed();
let preferredSidebarWidth = readSidebarWidth();
let sidebarWidth = clampSidebarWidth(preferredSidebarWidth);
const systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");

function readThemePreference() {
  try {
    const stored = window.localStorage.getItem(themeStorageKey);
    return themePreferenceNames.includes(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

function systemTheme() {
  return systemThemeQuery.matches ? "dark" : "light";
}

function readSidebarCollapsed() {
  try {
    return window.localStorage.getItem(sidebarCollapsedStorageKey) === "true";
  } catch {
    return false;
  }
}

function readSidebarWidth() {
  try {
    const storedWidth = window.localStorage.getItem(sidebarWidthStorageKey);
    const width = Number(storedWidth);
    return storedWidth && Number.isFinite(width) && width >= minimumSidebarWidth
      ? width
      : defaultSidebarWidth;
  } catch {
    return defaultSidebarWidth;
  }
}

function maximumSidebarWidth() {
  return Math.max(
    minimumSidebarWidth,
    Math.floor(document.documentElement.clientWidth / 2)
  );
}

function clampSidebarWidth(width) {
  return Math.min(
    maximumSidebarWidth(),
    Math.max(minimumSidebarWidth, Math.round(width))
  );
}

function applySidebarWidth(width) {
  sidebarWidth = clampSidebarWidth(width);
  elements.appShell.style.setProperty("--sidebar-width", `${sidebarWidth}px`);
  elements.sidebarResizer.setAttribute("aria-valuenow", String(sidebarWidth));
  elements.sidebarResizer.setAttribute("aria-valuemax", String(maximumSidebarWidth()));
  elements.sidebarResizer.setAttribute("aria-valuetext", `${sidebarWidth} pixels`);
}

function saveSidebarWidth() {
  preferredSidebarWidth = sidebarWidth;
  try {
    window.localStorage.setItem(sidebarWidthStorageKey, String(sidebarWidth));
  } catch {
    setStatus("Sidebar width could not be saved");
  }
}

let sidebarResizeStart = null;

function startSidebarResize(event) {
  if (sidebarCollapsed || event.button !== 0 || event.isPrimary === false) {
    return;
  }

  event.preventDefault();
  sidebarResizeStart = {
    pointerId: event.pointerId,
    x: event.clientX,
    width: sidebarWidth
  };
  elements.appShell.classList.add("sidebar-resizing");
  elements.sidebarResizer.setPointerCapture(event.pointerId);
}

function updateSidebarResize(event) {
  if (!sidebarResizeStart || event.pointerId !== sidebarResizeStart.pointerId) {
    return;
  }
  applySidebarWidth(
    sidebarResizeStart.width + event.clientX - sidebarResizeStart.x
  );
}

function finishSidebarResize(event) {
  if (
    !sidebarResizeStart ||
    (event?.pointerId !== undefined && event.pointerId !== sidebarResizeStart.pointerId)
  ) {
    return;
  }
  sidebarResizeStart = null;
  elements.appShell.classList.remove("sidebar-resizing");
  saveSidebarWidth();
}

function handleSidebarResizerKeydown(event) {
  let nextWidth;
  switch (event.key) {
    case "ArrowLeft":
      nextWidth = sidebarWidth - 16;
      break;
    case "ArrowRight":
      nextWidth = sidebarWidth + 16;
      break;
    case "Home":
      nextWidth = minimumSidebarWidth;
      break;
    case "End":
      nextWidth = maximumSidebarWidth();
      break;
    default:
      return;
  }

  event.preventDefault();
  applySidebarWidth(nextWidth);
  saveSidebarWidth();
}

function applySidebarState(collapsed) {
  sidebarCollapsed = collapsed;
  elements.appShell.classList.toggle("sidebar-collapsed", collapsed);
  elements.sidebarToggle.textContent = collapsed ? "›" : "‹";
  elements.sidebarToggle.title = collapsed ? "Expand sidebar" : "Collapse sidebar";
  elements.sidebarToggle.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
  elements.sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
  document.documentElement.dataset.sidebarCollapsed = String(collapsed);
}

function saveSidebarState(collapsed) {
  try {
    if (collapsed) {
      window.localStorage.setItem(sidebarCollapsedStorageKey, "true");
    } else {
      window.localStorage.removeItem(sidebarCollapsedStorageKey);
    }
  } catch {
    setStatus("Sidebar preference could not be saved");
  }
}

function themeLabel(preference) {
  return preference.charAt(0).toUpperCase() + preference.slice(1);
}

function nextThemePreference(preference) {
  const currentIndex = themePreferenceNames.indexOf(preference);
  return themePreferenceNames[(currentIndex + 1) % themePreferenceNames.length];
}

function applyTheme(preference) {
  const resolvedTheme = preference === "system" ? systemTheme() : preference;
  document.documentElement.dataset.theme = resolvedTheme;
  document.documentElement.dataset.themePreference = preference;
  const nextPreference = nextThemePreference(preference);
  elements.themeToggle.textContent = preference === "system"
    ? "◐"
    : preference === "light"
      ? "☼"
      : "☾";
  elements.themeToggle.title = `Theme: ${themeLabel(preference)}. Switch to ${themeLabel(nextPreference)}.`;
  elements.themeToggle.setAttribute(
    "aria-label",
    `Theme: ${themeLabel(preference)}. Switch to ${themeLabel(nextPreference)}.`
  );
}

function saveThemePreference(preference) {
  try {
    if (preference === "system") {
      window.localStorage.removeItem(themeStorageKey);
    } else {
      window.localStorage.setItem(themeStorageKey, preference);
    }
  } catch {
    setStatus("Theme preference could not be saved");
  }
}

function saveContextPreference(preference) {
  try {
    window.localStorage.setItem(contextStorageKey, preference);
  } catch {
    setStatus("Context preference could not be saved");
  }
}

const workingDirectoryNoteStorageKey = (sessionId) => `copilot-web:working-directory-note:${sessionId}`;

// Conversations whose working directory is changing; their messages wait until the change finishes.
const workingDirectoryChangesInFlight = new Set();

function pendingWorkingDirectoryNote(sessionId) {
  try {
    return window.localStorage.getItem(workingDirectoryNoteStorageKey(sessionId));
  } catch {
    return null;
  }
}

function savePendingWorkingDirectoryNote(sessionId, directory) {
  try {
    window.localStorage.setItem(workingDirectoryNoteStorageKey(sessionId), directory);
  } catch {
    setStatus("The working directory change could not be saved, so Copilot may not learn about it");
  }
}

function clearPendingWorkingDirectoryNote(sessionId) {
  try {
    window.localStorage.removeItem(workingDirectoryNoteStorageKey(sessionId));
  } catch {
    // Without storage no note was saved, so there is nothing to clear.
  }
}

// Reloads the conversation in another directory; the next normal message tells Copilot about the change once.
async function changeWorkingDirectory(sessionId, directory, { announce = true } = {}) {
  workingDirectoryChangesInFlight.add(sessionId);
  let result;
  try {
    result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/working-directory`, {
      method: "POST",
      body: JSON.stringify({ repository: directory })
    });
  } finally {
    workingDirectoryChangesInFlight.delete(sessionId);
  }
  upsertSession(result.session);
  savePendingWorkingDirectoryNote(sessionId, result.session.cwd);
  const conversation = conversationState(sessionId, false);
  if (conversation && Array.isArray(result.configOptions)) {
    conversation.configOptions = result.configOptions;
    conversation.agentHints = result.agentHints ?? {};
    conversation.agentFileErrors = result.agentFileErrors ?? [];
    if (isActiveConversation(conversation)) {
      renderConfigurationControls();
    }
  }
  if (announce && conversation && isActiveConversation(conversation)) {
    addMessage(
      "system",
      `Working directory changed to ${result.session.cwd}. Relative paths and shell commands now run there. Copilot will be told in your next message, and files outside this directory may require permission.`,
      null,
      [],
      conversation
    );
  }
  return result.session;
}

function findConfigOption(ids, category, conversation = activeConversation() ?? state.composer) {
  return conversation.configOptions.find((option) => ids.includes(option.id)) ??
    conversation.configOptions.find((option) => option.category === category) ??
    null;
}

function configOptionValues(option) {
  if (!option || !Array.isArray(option.options)) {
    return [];
  }

  return option.options.flatMap((item) => {
    if (item && typeof item === "object" && Array.isArray(item.options)) {
      return item.options;
    }
    return [item];
  }).filter((item) => (
    item &&
    typeof item === "object" &&
    typeof item.value === "string" &&
    typeof item.name === "string"
  ));
}

function renderConfigSelect(select, option, emptyLabel, conversation = activeConversation()) {
  select.replaceChildren();
  const values = configOptionValues(option);
  if (!option || values.length === 0) {
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = emptyLabel;
    select.append(empty);
    select.disabled = true;
    return;
  }

  for (const value of values) {
    const entry = document.createElement("option");
    entry.value = value.value;
    entry.textContent = value.name;
    if (typeof value.description === "string") {
      entry.title = value.description;
    }
    select.append(entry);
  }
  select.value = String(option.currentValue);
  select.disabled = !conversation ||
    conversation.busy ||
    conversation.loading ||
    conversation.configurationBusy;
}

function applyNewSessionDefaults(configOptions, defaults) {
  if (!defaults || !Array.isArray(configOptions)) {
    return configOptions;
  }
  return configOptions.map((option) => {
    if (
      option.id === "model" &&
      typeof defaults.model === "string" &&
      configOptionValues(option).some((value) => value.value === defaults.model)
    ) {
      return { ...option, currentValue: defaults.model };
    }
    if (
      option.id === "reasoning_effort" &&
      typeof defaults.reasoningEffort === "string" &&
      configOptionValues(option).some((value) => value.value === defaults.reasoningEffort)
    ) {
      return { ...option, currentValue: defaults.reasoningEffort };
    }
    return option;
  });
}

function applyNewSessionConfigOverrides(configOptions, overrides) {
  return configOptions.map((option) => {
    const value = overrides[option.id];
    if (
      value !== undefined &&
      configOptionValues(option).some((candidate) => candidate.value === value)
    ) {
      return { ...option, currentValue: value };
    }
    return option;
  });
}

function selectedNewSessionConfigOverrides(conversation) {
  const overrides = Object.fromEntries(
    [
      ["model", elements.modelSelect],
      ["reasoning_effort", elements.reasoningSelect]
    ].flatMap(([configId, select]) => {
      const value = select.value;
      const option = conversation.configOptions.find((candidate) => (
        candidate.id === configId
      ));
      return typeof value === "string" &&
        configOptionValues(option).some((candidate) => candidate.value === value)
        ? [[configId, value]]
        : [];
    })
  );
  // Only a named agent is sent, so the default agent needs no override.
  const agent = conversation.configOptions.find((candidate) => candidate.id === "agent");
  if (
    typeof agent?.currentValue === "string" &&
    agent.currentValue.length > 0 &&
    configOptionValues(agent).some((candidate) => candidate.value === agent.currentValue)
  ) {
    overrides.agent = agent.currentValue;
  }
  return overrides;
}

function beginServerPromptStateRequest() {
  return {
    revision: serverPromptRevision,
    requestId: ++serverPromptRequestId
  };
}

function applyServerPromptState(sessionId, result, request = null) {
  const previous = serverPromptStates.get(sessionId);
  // Preserve newer events and responses from later requests.
  if (
    request &&
    previous &&
    (
      previous.revision > request.revision ||
      previous.requestId > request.requestId
    )
  ) {
    return previous;
  }
  const promptState = {
    busy: result.busy === true,
    promptId: result.busy === true && typeof result.promptId === "string"
      ? result.promptId
      : null,
    paused: typeof result.paused === "boolean" ? result.paused : previous?.paused === true,
    pauseAvailable: result.busy === true && result.pauseAvailable === true,
    revision: request ? previous?.revision ?? 0 : ++serverPromptRevision,
    requestId: request?.requestId ?? previous?.requestId ?? 0
  };
  serverPromptStates.set(sessionId, promptState);
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  if (session) {
    session.busy = promptState.busy;
    session.promptId = promptState.promptId;
  }
  return promptState;
}

function canReloadMcp(conversation) {
  return Boolean(conversation) &&
    !conversationIsArchived(conversation) &&
    !conversationIsPaused(conversation) &&
    !conversation.loading &&
    !conversation.configurationBusy &&
    !conversation.attachmentBusy &&
    conversation.pendingSubmissions.length === 0 &&
    !conversationCreationPromises.has(conversation) &&
    !promptIsActive(conversation) &&
    conversation.promptQueue.length === 0 &&
    ![...serverPromptStates.values()].some((promptState) => promptState.busy) &&
    ![...state.conversations.values()].some((candidate) => (
      promptIsActive(candidate) || candidate.promptQueue.length > 0
    ));
}

function renderAgentMenu(option, conversation) {
  const values = configOptionValues(option);
  const errors = conversation?.agentFileErrors ?? [];
  elements.agentToggle.hidden = values.length === 0 && errors.length === 0;
  if (elements.agentToggle.hidden) {
    elements.agentOptions.replaceChildren();
    setAgentOptionsExpanded(false);
    return;
  }
  const selected = option ? String(option.currentValue) : "";
  const locked = !conversation || conversation.busy || conversation.loading || conversation.configurationBusy;
  elements.agentCurrent.textContent = values.find((value) => value.value === selected)?.name ?? (selected || "Copilot");
  elements.agentToggle.disabled = locked;
  const choices = values.map((value) => {
    const button = elements.agentOptionTemplate.content.firstElementChild.cloneNode(true);
    button.dataset.value = value.value;
    button.setAttribute("aria-pressed", String(value.value === selected));
    button.disabled = locked;
    button.querySelector("span").textContent = value.name;
    if (typeof value.description === "string") {
      button.title = value.description;
    }
    return button;
  });
  const unavailable = errors.map(({ file, message }) => {
    const row = document.createElement("span");
    row.className = "composer-more-agent-error";
    row.title = message;
    const button = elements.agentOptionTemplate.content.firstElementChild.cloneNode(true);
    button.disabled = true;
    button.setAttribute("aria-label", `${file}: ${message}`);
    button.querySelector("span").textContent = file;
    row.append(button);
    return row;
  });
  elements.agentOptions.replaceChildren(...choices, ...unavailable);
}

function renderConfigurationControls() {
  const conversation = activeConversation() ?? state.composer;
  const configuration = conversation;
  const model = findConfigOption(["model"], "model", configuration);
  const reasoning = findConfigOption(["reasoning_effort"], "thought_level", configuration);
  renderConfigSelect(elements.modelSelect, model, "Unavailable", conversation);
  renderConfigSelect(elements.reasoningSelect, reasoning, "Unavailable", conversation);
  renderAgentMenu(findConfigOption(["agent"], "_agent", configuration), conversation);
  renderPromptPlaceholder(conversation);
  elements.contextSelect.value = conversation?.messages.length === 0
    ? state.selectedContext
    : conversation?.sessionContext ?? state.selectedContext;
  elements.contextSelect.disabled = Boolean(
    conversation &&
    (conversation.busy || conversation.loading || conversation.configurationBusy)
  );
  const contextLabel = elements.contextSelect.selectedOptions[0]?.textContent;
  const reasoningLabel = elements.reasoningSelect.value && elements.reasoningSelect.selectedOptions[0]?.textContent;
  const modelLabel = (elements.modelSelect.value && elements.modelSelect.selectedOptions[0]?.textContent) || "Model";
  const optionsLabel = [contextLabel, reasoningLabel].filter(Boolean).join(" · ");
  elements.modelCurrent.textContent = modelLabel;
  elements.modelOptionsSummary.textContent = optionsLabel;
  renderSessionUsage(conversation);
  const reloadDisabled = !canReloadMcp(conversation);
  elements.reconnectTools.disabled = reloadDisabled;
}

function hasReachedSessionCreditLimit(conversation) {
  return conversation.creditLimit !== null &&
    Number.isFinite(conversation.usage.aicNano) &&
    conversation.usage.aicNano / 1_000_000_000 >= conversation.creditLimit;
}

function renderSessionUsage(conversation) {
  const limit = conversation.creditLimit;
  const { aicNano, aicLimit, sessionAicNano, inheritedAicNano } = conversation.usage;
  const hasAicUsage = Number.isFinite(aicNano);
  const cap = limit === null ? "" : `${limit.toLocaleString()} cr`;
  const spent = hasAicUsage ? formatAic(aicNano) : "—";
  const showBranchBreakdown = !cap && Number.isFinite(sessionAicNano) && Number.isFinite(aicLimit);
  const shownLimit = cap || (hasAicUsage && !showBranchBreakdown && Number.isFinite(aicLimit)
    ? `${formatAic(aicLimit)} cr`
    : "");
  const summary = shownLimit ? `${spent} / ${shownLimit}` : hasAicUsage ? `${spent} cr` : spent;
  const reached = hasReachedSessionCreditLimit(conversation);
  const supported = state.capabilities.sessionCapabilities.creditLimit === true;
  elements.sessionUsageValue.textContent = summary;
  elements.usageAic.textContent = !hasAicUsage
    ? cap ? `Limit: ${cap}` : "No usage reported yet."
    : showBranchBreakdown
      ? `${summary} · session ${formatAic(sessionAicNano)} / ${formatAic(aicLimit)} cr`
      : summary;
  const usageDetails = reached
    ? `${creditLimitStatus}. Raise or remove the limit to continue.`
    : cap
      ? "Reported AI credits used in this conversation against its Copilot Web limit."
      : Number.isFinite(sessionAicNano)
        ? branchUsageDetails(inheritedAicNano, sessionAicNano, aicLimit)
        : "";
  elements.usageAicDetails.textContent = usageDetails;
  elements.usageAicDetails.hidden = !hasAicUsage || !usageDetails;
  elements.sessionUsageButton.dataset.reached = String(reached);
  elements.usageLimitWarning.textContent = reached ? creditLimitStatus : "";
  elements.sessionLimitButton.textContent = cap ? "Edit limit" : "Set limit";
  elements.sessionLimitButton.dataset.reached = String(reached);
  elements.sessionLimitButton.setAttribute("aria-label", limit === null
    ? "Set the session credit limit"
    : `Edit session credit limit: ${cap}`);
  elements.sessionLimitButton.title = !supported
    ? "Restart Copilot Web to enable session credit limits."
    : reached
      ? `${creditLimitStatus}. Raise or remove the limit to continue.`
      : limit === null ? "Set the session credit limit" : "Change the session credit limit";
  elements.sessionLimitButton.disabled = !supported || conversation.loading ||
    conversation.configurationBusy || promptIsActive(conversation);
}

async function changeSessionCreditLimit(limit) {
  const conversation = currentComposerConversation();
  if (!conversation.sessionId) {
    if (conversationCreationPromises.has(conversation)) {
      elements.sessionLimitError.textContent = "Wait for the conversation to finish starting before changing the limit.";
      elements.sessionLimitError.hidden = false;
      return;
    }
    conversation.creditLimit = limit;
    conversation.creationRequest = null;
    renderSessionUsage(conversation);
    elements.sessionLimitDialog.close();
    return;
  }

  if (conversation.configurationBusy) {
    return;
  }
  elements.sessionLimitSave.disabled = true;
  elements.sessionLimitRemove.disabled = true;
  elements.sessionLimitError.hidden = true;
  const revision = conversation.usageRevision;
  setConfigurationBusy(true, conversation);
  let saved = false;
  try {
    const { usage } = await api(`/api/sessions/${encodeURIComponent(conversation.sessionId)}/credit-limit`, {
      method: "POST",
      body: JSON.stringify({ creditLimit: limit })
    });
    applySessionUsage(usage, conversation, revision);
    if (conversation.status?.startsWith(creditLimitStatus) && !hasReachedSessionCreditLimit(conversation)) {
      setStatus("Ready", conversation);
    }
    saved = true;
  } catch (error) {
    if (elements.sessionLimitDialog.open) {
      elements.sessionLimitError.textContent = error.message;
      elements.sessionLimitError.hidden = false;
    } else {
      showError(error, conversation);
    }
  } finally {
    setConfigurationBusy(false, conversation);
    elements.sessionLimitSave.disabled = false;
    elements.sessionLimitRemove.disabled = false;
  }
  if (saved) {
    elements.sessionLimitDialog.close();
  }
}

function applySessionSetup(result, context, conversation = activeConversation() ?? state.composer) {
  conversation.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
  conversation.agentHints = result.agentHints ?? conversation.agentHints;
  conversation.agentFileErrors = result.agentFileErrors ?? conversation.agentFileErrors;
  conversation.sessionContext = typeof result.context === "string" ? result.context : context;
  renderConfigurationControls();
}

// A new conversation lists the agents of the repository its first message will use.
function refreshComposerAgents() {
  if (!state.composer || state.activeSessionId) {
    return;
  }
  const repository = changesPanel?.repositoryForPrompt(null) ?? null;
  if (repository !== (state.composer.configRepository ?? null)) {
    void loadContextDefaults(state.selectedContext, false, { repositoryChanged: true });
  }
}

async function loadContextDefaults(context, resetToCopilotDefaults = false, { repositoryChanged = false } = {}) {
  const requestId = ++defaultsRequestId;
  const composer = state.composer;
  const previousConfigOptions = composer.configOptions;
  // A repository change leaves the composer usable unless another settings load is already blocking it.
  const loadingComposerDefaults = !state.activeSessionId && (!repositoryChanged || composer.configurationBusy);
  // Agents belong to a folder, so the previous folder's agents stay hidden until the new folder's list loads.
  const retainedConfigOptions = repositoryChanged
    ? previousConfigOptions.filter((option) => option.id !== "agent")
    : [];
  const selectedModel = composer.configOverrides.model ?? state.newSessionDefaults?.model;
  const repository = changesPanel?.repositoryForPrompt(null) ?? null;
  const params = new URLSearchParams();
  if (!resetToCopilotDefaults) {
    params.set("context", context);
    if (typeof selectedModel === "string" && selectedModel.length > 0) {
      params.set("model", selectedModel);
    }
  }
  if (repository) {
    params.set("repository", repository);
  }
  const query = params.toString() ? `?${params}` : "";
  composer.configOptions = loadingComposerDefaults ? [] : retainedConfigOptions;
  if (repositoryChanged) {
    composer.agentHints = {};
    composer.agentFileErrors = [];
  }
  composer.configRepository = repository;
  if (loadingComposerDefaults) {
    composer.configurationBusy = true;
    renderPromptControls(composer);
  }
  renderConfigurationControls();
  try {
    const result = await api(`/api/config${query}`);
    if (
      requestId !== defaultsRequestId ||
      state.activeSessionId ||
      (!resetToCopilotDefaults && state.selectedContext !== context)
    ) {
      return false;
    }
    state.newSessionDefaults = result.newSessionDefaults ?? state.newSessionDefaults;
    const effectiveContext = resetToCopilotDefaults ? result.context : context;
    if (!contextPreferences.includes(effectiveContext)) {
      throw new Error("Copilot returned an invalid context profile");
    }
    composer.sessionContext = effectiveContext;
    if (resetToCopilotDefaults) {
      state.selectedContext = effectiveContext;
      saveContextPreference(effectiveContext);
    }
    const configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    for (const configId of ["model", "reasoning_effort", "agent"]) {
      const value = composer.configOverrides[configId];
      const option = configOptions.find((candidate) => candidate.id === configId);
      if (
        typeof value === "string" &&
        !configOptionValues(option).some((candidate) => candidate.value === value)
      ) {
        delete composer.configOverrides[configId];
      }
    }
    composer.configOptions = applyNewSessionConfigOverrides(
      applyNewSessionDefaults(
        configOptions,
        state.newSessionDefaults
      ),
      composer.configOverrides
    );
    composer.agentHints = result.agentHints ?? {};
    composer.agentFileErrors = result.agentFileErrors ?? [];
    renderConfigurationControls();
    return true;
  } catch (error) {
    if (requestId === defaultsRequestId && !state.activeSessionId) {
      composer.configOptions = repositoryChanged ? retainedConfigOptions : previousConfigOptions;
      renderConfigurationControls();
      showError(error);
      // A picked repository the server no longer allows is dropped, so the composer falls back to the projects folder.
      if (repository && error.code === "repository_not_allowed") {
        changesPanel?.forgetComposerRepository();
      }
    }
    return false;
  } finally {
    if (
      loadingComposerDefaults &&
      requestId === defaultsRequestId &&
      state.composer === composer
    ) {
      composer.configurationBusy = false;
      if (currentComposerConversation() === composer) {
        renderPromptControls(composer);
      }
      renderConfigurationControls();
    }
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

const localFilePreviewRoute = "/api/file-preview";

function localFileReference(target) {
  if (/^file:/i.test(target)) {
    try {
      const url = new URL(target);
      return url.protocol === "file:" && (!url.hostname || url.hostname === "localhost")
        ? target
        : null;
    } catch {
      return null;
    }
  }

  const filePath = target.split(/[?#]/, 1)[0] ?? "";
  if (!filePath || filePath.startsWith("//")) {
    return null;
  }
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(filePath);
  const hasNoScheme = !/^[a-z][a-z0-9+.-]*:/i.test(target);
  const hasFileExtension = /(?:^|\/)[^/]*\.[A-Za-z0-9_-]+$/i.test(filePath);
  const isRelativePath = /^(?:\.{1,2}\/|~\/)/.test(filePath) ||
    filePath.includes("/") ||
    /^[A-Za-z0-9_-]+$/.test(filePath);

  return isWindowsPath || (
    hasNoScheme &&
    (filePath.startsWith("/") || hasFileExtension || isRelativePath)
  )
    ? target
    : null;
}

function localFileLineRange(reference) {
  const fragment = reference.split("#", 2)[1];
  const match = fragment?.match(/^L(\d+)(?:-L?(\d+))?$/);
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  return start >= 1 && end >= start ? { start, end } : null;
}

function previewLineRangeFromUrl(url) {
  const params = new URL(url, window.location.origin).searchParams;
  const start = Number(params.get("line"));
  const end = Number(params.get("lineEnd") ?? start);
  return Number.isInteger(start) && start >= 1 && Number.isInteger(end) && end >= start
    ? { start, end }
    : null;
}

function localFilePreviewUrl(reference) {
  let filePath = reference;
  if (/^file:/i.test(reference)) {
    const url = new URL(reference);
    url.search = "";
    url.hash = "";
    filePath = url.href;
  } else {
    filePath = reference.split(/[?#]/, 1)[0] ?? reference;
  }
  const params = new URLSearchParams({ path: filePath });
  const lineRange = localFileLineRange(reference);
  if (lineRange) {
    params.set("line", String(lineRange.start));
    params.set("lineEnd", String(lineRange.end));
  }
  return `${localFilePreviewRoute}?${params}`;
}

function safeLink(value) {
  const target = value.trim().replace(/^<|>$/g, "");
  if (!target) {
    return null;
  }

  const fileReference = localFileReference(target);
  if (fileReference) {
    return localFilePreviewUrl(fileReference);
  }

  try {
    const url = new URL(target, window.location.origin);
    if (!["http:", "https:", "mailto:"].includes(url.protocol)) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function renderInlineMarkdown(value) {
  return inlineMarkdownToHtml(value, {
    resolveLink: safeLink,
    linkAttributes: (href) => href.startsWith(`${localFilePreviewRoute}?`)
      ? ' data-local-file-preview=""'
      : ' target="_blank" rel="noopener noreferrer"',
    preserveDelimiters: false,
    strikeTag: "del"
  });
}

function renderTable(header, alignments, rows) {
  const columnCount = header.length;
  const renderCell = (cell, index, tagName) => {
    const alignment = alignments[index];
    const alignAttribute = alignment === "left" || alignment === "center" || alignment === "right"
      ? ` data-align="${alignment}"`
      : "";
    return `<${tagName}${alignAttribute}>${renderInlineMarkdown(cell ?? "")}</${tagName}>`;
  };
  const headerCells = header
    .slice(0, columnCount)
    .map((cell, index) => renderCell(cell, index, "th"))
    .join("");
  const bodyRows = rows.map((row) => {
    const cells = Array.from({ length: columnCount }, (_, index) => row[index] ?? "");
    return `<tr>${cells.map((cell, index) => renderCell(cell, index, "td")).join("")}</tr>`;
  }).join("");

  return `
    <div class="markdown-table">
      <div class="block-toolbar">${tableCopyButtonMarkup}</div>
      <div class="markdown-table-wrap">
        <table>
          <thead><tr>${headerCells}</tr></thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function splitAttachedBoldTitle(line) {
  const match = line.match(/^(.+[.!?])(\*\*|__)([A-Z][^*\n]*?)\2[ \t]*$/);
  if (!match) {
    return null;
  }

  return {
    paragraph: match[1],
    title: `${match[2]}${match[3]}${match[2]}`
  };
}

function renderMarkdown(value) {
  const lines = String(value).replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push(`<p>${renderInlineMarkdown(paragraph.join("\n"))}</p>`);
      paragraph = [];
    }
  };

  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (!line.trim()) {
      flushParagraph();
      index += 1;
      continue;
    }

    const fence = line.match(/^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]+)?\s*$/);
    if (fence) {
      flushParagraph();
      const fenceCharacter = fence[1][0];
      const fenceLength = fence[1].length;
      const codeLines = [];
      index += 1;
      while (index < lines.length) {
        const closingFence = lines[index].match(/^ {0,3}(`{3,}|~{3,})\s*$/);
        if (
          closingFence &&
          closingFence[1][0] === fenceCharacter &&
          closingFence[1].length >= fenceLength
        ) {
          index += 1;
          break;
        }
        codeLines.push(lines[index]);
        index += 1;
      }
      const language = fence[2] ? ` class="language-${escapeHtml(fence[2])}"` : "";
      blocks.push(
        `<div class="code-block"><div class="block-toolbar">${codeCopyButtonMarkup}</div><pre><code${language}>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`
      );
      continue;
    }

    if (index + 1 < lines.length && line.includes("|")) {
      const alignments = tableDelimiterAlignments(lines[index + 1]);
      if (alignments) {
        flushParagraph();
        const header = splitTableRow(line);
        const rows = [];
        index += 2;
        while (index < lines.length) {
          const tableLine = lines[index];
          if (!tableLine.trim() || !tableLine.includes("|")) {
            break;
          }
          rows.push(splitTableRow(tableLine));
          index += 1;
        }
        blocks.push(renderTable(header, alignments, rows));
        continue;
      }
    }

    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph();
      blocks.push("<hr>");
      index += 1;
      continue;
    }

    const quote = line.match(/^ {0,3}>\s?(.*)$/);
    if (quote) {
      flushParagraph();
      const quoteLines = [];
      while (index < lines.length) {
        const quoteLine = lines[index].match(/^ {0,3}>\s?(.*)$/);
        if (!quoteLine) {
          break;
        }
        quoteLines.push(quoteLine[1]);
        index += 1;
      }
      blocks.push(`<blockquote>${renderMarkdown(quoteLines.join("\n"))}</blockquote>`);
      continue;
    }

    if (/^ *([-+*]|\d{1,9}[.)]) +/.test(line)) {
      flushParagraph();
      const list = parseMarkdownList(lines, index, renderInlineMarkdown);
      blocks.push(list.html);
      index = list.next;
      continue;
    }

    const attachedTitle = splitAttachedBoldTitle(line);
    if (attachedTitle) {
      paragraph.push(attachedTitle.paragraph);
      flushParagraph();
      blocks.push(`<p>${renderInlineMarkdown(attachedTitle.title)}</p>`);
      index += 1;
      continue;
    }

    paragraph.push(line);
    index += 1;
  }

  flushParagraph();
  return blocks.join("");
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers ?? {});
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin"
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof body.error === "string" ? body.error : `Request failed (${response.status})`);
    error.status = response.status;
    if (typeof body.code === "string") {
      error.code = body.code;
    }
    throw error;
  }
  return body;
}

function selectedSession() {
  return state.sessions.find((session) => session.sessionId === state.activeSessionId) ?? null;
}

function relativeTime(value) {
  if (!value) {
    return "No activity time";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Unknown time";
  }
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) {
    return "just now";
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m ago`;
  }
  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)}h ago`;
  }
  if (seconds < 2_592_000) {
    return `${Math.floor(seconds / 86_400)}d ago`;
  }
  return date.toLocaleDateString();
}

function timestampValue(value) {
  if (typeof value !== "string") {
    return Number.NaN;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NaN;
}

function latestTimestamp(...values) {
  const validValues = values
    .filter((value) => typeof value === "string")
    .map((value) => ({ value, timestamp: timestampValue(value) }))
    .filter((entry) => Number.isFinite(entry.timestamp));
  if (validValues.length === 0) {
    return undefined;
  }
  return validValues.reduce((latest, entry) => (
    entry.timestamp > latest.timestamp ? entry : latest
  )).value;
}

function touchSessionActivity(sessionId, activityAt = new Date().toISOString()) {
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  if (!session) {
    return;
  }
  session.lastActivityAt = latestTimestamp(
    session.lastActivityAt,
    activityAt
  ) ?? activityAt;
}

function renderConnectionStatus() {
  const conversation = activeConversation();
  const loading = conversation?.loading === true && state.connectionStatus === "connected";
  const promptActive = conversation?.busy === true || conversation?.recoveredPrompt === true;
  const backgroundPromptCount = state.sessions
    .filter((session) => {
      if (session.sessionId === state.activeSessionId) {
        return false;
      }
      const backgroundConversation = state.conversations.get(session.sessionId);
      return session.busy === true ||
        backgroundConversation?.busy === true ||
        backgroundConversation?.recoveredPrompt === true;
    })
    .length;
  const anyPromptActive = promptActive || backgroundPromptCount > 0;
  const status = (promptActive || loading) && state.connectionStatus === "connected"
    ? "connecting"
    : state.connectionStatus;
  const faviconStatus = state.connectionStatus === "connected" && (anyPromptActive || loading)
    ? "connecting"
    : state.connectionStatus;
  const label = loading
    ? "Loading conversation..."
    : promptActive && state.connectionStatus === "connected"
      ? "Copilot is working..."
      : backgroundPromptCount > 0 && state.connectionStatus === "connected"
        ? `${backgroundPromptCount} other conversation${backgroundPromptCount === 1 ? "" : "s"} working`
      : state.connectionLabel;
  elements.connectionStatus.classList.remove("status-connected", "status-error", "status-connecting", "status-stopped");
  elements.connectionStatus.classList.add(`status-${status}`);
  elements.connectionLabel.textContent = label;
  renderStatusFavicon(faviconStatus);
}

function setConnection(status, label) {
  state.connectionStatus = status;
  state.connectionLabel = label;
  renderConnectionStatus();
}

function renderServerControls() {
  const unavailable = serverControlState.available === false;
  const locked = serverControlState.busy || serverControlState.stopped;
  for (const button of [elements.serverRestart, elements.serverStop]) {
    button.setAttribute("aria-disabled", String(unavailable || locked));
  }
}

function showServerStatus(message, tone) {
  elements.serverStatus.textContent = message;
  elements.serverStatus.dataset.tone = tone;
  elements.serverStatus.hidden = false;
}

function clearServerStatus() {
  elements.serverStatus.textContent = "";
  elements.serverStatus.hidden = true;
}

async function loadServerControlAvailability() {
  try {
    const response = await fetch("/api/cpw", { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) {
      return;
    }
    const body = await response.json();
    serverControlState.available = body.available === true;
    serverControlState.unavailableMessage = typeof body.message === "string" ? body.message : "";
    renderServerControls();
  } catch {
    // An unreachable server is already shown by the connection status.
  }
}

function confirmServerAction(action) {
  const restarting = action === "restart";
  const title = restarting ? "Restart copilot-web?" : "Stop copilot-web?";
  const description = restarting
    ? "Running prompts and open terminals will end. This page reloads when copilot-web is back."
    : "Running prompts and open terminals will end. Start copilot-web again with cpw start in a terminal.";
  if (typeof elements.serverDialog.showModal !== "function") {
    return Promise.resolve(window.confirm(`${title}\n\n${description}`));
  }

  elements.serverDialogTitle.textContent = title;
  elements.serverDialogDescription.textContent = description;
  elements.serverDialogConfirm.textContent = restarting ? "Restart" : "Stop";
  elements.serverDialogConfirm.className = restarting ? "send-button" : "danger-button";
  return new Promise((resolve) => {
    pendingServerConfirmation?.(false);
    pendingServerConfirmation = resolve;
    elements.serverDialog.showModal();
  });
}

// Any HTTP answer, even an authorization failure, means the server is up; only a failed connection means it is down.
async function serverResponds() {
  try {
    await fetch("/api/cpw", { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition, timeoutMs, intervalMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return true;
    }
    await new Promise((resolve) => window.setTimeout(resolve, intervalMs));
  }
  return false;
}

async function runServerAction(action) {
  if (serverControlState.busy || serverControlState.stopped) {
    return;
  }
  if (serverControlState.available === false) {
    showServerStatus(serverControlState.unavailableMessage, "info");
    return;
  }
  if (!await confirmServerAction(action)) {
    return;
  }

  serverControlState.busy = true;
  renderServerControls();
  try {
    await performServerAction(action);
  } finally {
    serverControlState.busy = false;
    renderServerControls();
  }
}

async function performServerAction(action) {
  const restarting = action === "restart";
  showServerStatus(restarting ? "Restarting copilot-web…" : "Stopping copilot-web…", "info");
  try {
    const response = await fetch(`/api/cpw/${action}`, { method: "POST", cache: "no-store", credentials: "same-origin" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      showServerStatus(body.error ?? "copilot-web did not accept the request.", ["cpw_unavailable", "not_managed"].includes(body.code) ? "info" : "error");
      return;
    }
  } catch {
    // The server can end before it answers; the checks below decide the outcome.
  }

  const wentDown = await waitUntil(async () => !await serverResponds(), serverStopTimeoutMs, 500);
  if (!wentDown) {
    showServerStatus("copilot-web is still running. Check ~/Library/Logs/copilot-web/cpw.log for details.", "error");
    return;
  }
  if (!restarting) {
    serverControlState.stopped = true;
    setConnection("stopped", "Stopped");
    showServerStatus("copilot-web stopped. Run cpw start in a terminal to bring it back; this page reconnects automatically.", "info");
    return;
  }
  setConnection("connecting", "Restarting…");
  const cameBack = await waitUntil(serverResponds, serverRestartTimeoutMs, 1_000);
  if (cameBack) {
    window.location.reload();
    return;
  }
  showServerStatus("copilot-web hasn't come back yet. Check ~/Library/Logs/copilot-web/cpw.log for details.", "error");
}

function promptIsActive(conversation = activeConversation()) {
  return Boolean(conversation && (conversation.busy || conversation.recoveredPrompt));
}

function conversationIsArchived(conversation) {
  return Boolean(conversation?.sessionId) && state.sessions.some((session) => (
    session.sessionId === conversation.sessionId && session.archivedAt
  ));
}

function conversationIsPaused(conversation) {
  return serverPromptStates.get(conversation?.sessionId)?.paused === true;
}

// The working directory cannot change while a conversation loads or a reply runs.
function conversationIsReplying(conversation = activeConversation()) {
  return Boolean(conversation) && (conversation.loading === true || promptIsActive(conversation));
}

function renderPromptControls(conversation = currentComposerConversation()) {
  const prompt = serverPromptStates.get(conversation.sessionId);
  const active = promptIsActive(conversation);
  const archived = conversationIsArchived(conversation);
  const paused = prompt?.paused === true;
  const label = active && !paused
    ? "Interrupt current prompt and send"
    : "Send prompt";
  elements.composerArchiveNotice.hidden = !archived;
  if (archived && !elements.composerSettings.hidden) {
    elements.composerSettings.querySelector(":popover-open")?.hidePopover();
  }
  elements.composerSettings.hidden = archived;
  elements.input.disabled = archived || conversation.loading;
  elements.send.title = label;
  elements.send.setAttribute("aria-label", label);
  elements.send.disabled = archived || conversation.loading || conversation.configurationBusy ||
    conversation.attachmentBusy || paused || conversation.pauseRequest !== null;
  elements.cancel.disabled = !active || paused || conversation.pauseRequest !== null;
  const pauseLabel = paused ? "Resume conversation" : "Pause conversation";
  elements.pause.dataset.paused = String(paused);
  elements.pause.title = pauseLabel;
  elements.pause.setAttribute("aria-label", pauseLabel);
  elements.pause.disabled = archived || conversation.loading || conversation.configurationBusy ||
    conversation.pauseRequest !== null || conversation.cancelRequested ||
    (paused ? active || prompt.busy : !prompt?.pauseAvailable);
}

function setStatus(message, conversation = activeConversation() ?? state.composer) {
  if (message === "Ready" && conversationIsPaused(conversation)) {
    message = "Conversation paused";
  }
  if (conversation) {
    conversation.status = message;
  }
  if (conversation !== activeConversation() && conversation !== state.composer) {
    return;
  }
  const hint = elements.composer.querySelector("#composer-hint");
  const hidden = message === "Ready" || message.length === 0;
  hint.textContent = hidden ? "" : message;
  hint.hidden = hidden;
}

function renderVoiceInputControl() {
  const conversation = currentComposerConversation();
  const ready = !conversation.loading && !conversationIsArchived(conversation);
  renderDictationControl(elements.voiceInput, elements.voiceInputStatus, elements.input, ready);
  renderDictationControl(
    elements.selectionQuestionMic,
    elements.selectionQuestionVoiceStatus,
    selectionQuestion,
    ready && Boolean(selectionQuestion)
  );
}

function renderDictationControl(button, status, owner, ready) {
  const ownsVoiceInput = owner !== null && voiceInputState.owner === owner;
  const session = ownsVoiceInput ? voiceInputState.session : null;
  const active = Boolean(session);
  const notice = ownsVoiceInput ? voiceInputState.notice : null;
  const iconName = active ? "stop" : "microphone";
  if (button.dataset.icon !== iconName) {
    button.innerHTML = iconName === "stop"
      ? '<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"></path></svg>'
      : '<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2m7 9v3m-4 0h8"></path></svg>';
    button.dataset.icon = iconName;
  }

  const label = active
    ? session.status === "starting" ? "Cancel voice input" : "Stop voice input"
    : voiceInputState.supported ? "Start voice input" : "Voice input unavailable";
  button.disabled = !voiceInputState.supported || (!active && (!ready || Boolean(voiceInputState.session)));
  button.title = !voiceInputState.supported ? voiceInputState.unavailableReason : label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-pressed", String(active));
  button.dataset.state = session?.status ?? (notice?.type === "error" ? "error" : "idle");
  status.textContent = notice?.message ?? "";
  status.hidden = !notice;
  status.dataset.state = notice?.type ?? "";
}

function appendSpeechSegment(current, segment) {
  if (
    current &&
    segment &&
    !/\s$/.test(current) &&
    !/^[,.;:!?%)\]}]/.test(segment)
  ) {
    return `${current} ${segment}`;
  }
  return `${current}${segment}`;
}

function transcriptFromSpeechResults(results) {
  let finalTranscript = "";
  let interimTranscript = "";
  for (const result of Array.from(results ?? [])) {
    const transcript = result?.[0]?.transcript;
    if (typeof transcript !== "string" || transcript.length === 0) {
      continue;
    }
    if (result.isFinal) {
      finalTranscript = appendSpeechSegment(finalTranscript, transcript);
    } else {
      interimTranscript = appendSpeechSegment(interimTranscript, transcript);
    }
  }
  return appendSpeechSegment(finalTranscript, interimTranscript).trim();
}

function formatVoiceTranscript(transcript, prefix, suffix) {
  let formatted = transcript.trim();
  if (!formatted) {
    return "";
  }
  if (
    prefix &&
    !/\s$/.test(prefix) &&
    !/^[,.;:!?%)\]}]/.test(formatted)
  ) {
    formatted = ` ${formatted}`;
  }
  if (
    suffix &&
    !/^\s/.test(suffix) &&
    !/[ \t\n]$/.test(formatted) &&
    !/^[,.;:!?%)\]}]/.test(suffix)
  ) {
    formatted += " ";
  }
  return formatted;
}

function updateVoiceInputRangeAfterEdit(session, nextValue) {
  const previousValue = session.lastDraftValue;
  if (previousValue === nextValue) {
    return true;
  }

  let changedStart = 0;
  while (
    changedStart < previousValue.length &&
    changedStart < nextValue.length &&
    previousValue[changedStart] === nextValue[changedStart]
  ) {
    changedStart += 1;
  }
  let unchangedSuffix = 0;
  while (
    unchangedSuffix < previousValue.length - changedStart &&
    unchangedSuffix < nextValue.length - changedStart &&
    previousValue[previousValue.length - unchangedSuffix - 1] ===
      nextValue[nextValue.length - unchangedSuffix - 1]
  ) {
    unchangedSuffix += 1;
  }

  const changedEnd = previousValue.length - unchangedSuffix;
  const nextChangedEnd = nextValue.length - unchangedSuffix;
  if (changedEnd <= session.start) {
    const change = nextChangedEnd - changedEnd;
    session.start += change;
    session.end += change;
  } else if (changedStart < session.end) {
    return false;
  }
  session.lastDraftValue = nextValue;
  return true;
}

function trackVoiceInputEdit(input) {
  const session = voiceInputState.session;
  if (session?.input === input && session.conversation === currentComposerConversation() &&
      !updateVoiceInputRangeAfterEdit(session, input.value)) {
    void stopVoiceInput(session, {
      discardResults: true,
      notice: "Voice input stopped because the dictated text was edited."
    });
  }
}

function voiceDraftFor(conversation) {
  return currentComposerConversation() === conversation
    ? elements.input.value
    : conversation.draft;
}

function updateVoiceDraft(conversation, value, selectionEnd) {
  conversation.draft = value;
  if (currentComposerConversation() !== conversation) {
    return;
  }
  elements.input.value = value;
  elements.input.setSelectionRange(selectionEnd, selectionEnd);
  resizePromptInput();
}

function updateVoiceTranscript(session, results) {
  if (voiceInputState.session !== session || !session.acceptResults) {
    return;
  }
  const inComposer = session.input === elements.input;
  const currentValue = inComposer ? voiceDraftFor(session.conversation) : session.input.value;
  if (currentValue.slice(session.start, session.end) !== session.renderedText) {
    void stopVoiceInput(session, {
      discardResults: true,
      notice: "Voice input stopped because the dictated text was edited."
    });
    return;
  }

  const transcript = transcriptFromSpeechResults(results);
  const replacement = transcript
    ? formatVoiceTranscript(
      transcript,
      currentValue.slice(0, session.start),
      currentValue.slice(session.end)
    )
    : session.originalText;
  const nextValue = currentValue.slice(0, session.start) +
    replacement +
    currentValue.slice(session.end);
  session.end = session.start + replacement.length;
  session.renderedText = replacement;
  session.lastDraftValue = nextValue;
  if (inComposer) {
    updateVoiceDraft(session.conversation, nextValue, session.end);
  } else {
    session.input.value = nextValue;
    session.input.setSelectionRange(session.end, session.end);
    resizeSelectionQuestion();
  }
}

function voiceStartErrorMessage(error) {
  const name = error && typeof error === "object" && "name" in error
    ? String(error.name)
    : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow microphone access in your browser and try again.";
  }
  return "Unable to start voice input. Check your microphone and browser permissions, then try again.";
}

function voiceRecognitionErrorMessage(error) {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access or speech recognition was denied. Check your browser permissions and try again.";
    case "audio-capture":
      return "No microphone is available. Connect or enable a microphone and try again.";
    case "network":
      return "Speech recognition could not connect. Check your network and try again.";
    case "no-speech":
      return "No speech was detected. Click the microphone to try again.";
    case "language-not-supported":
      return "This browser does not support speech recognition for the selected language.";
    case "aborted":
      return "Voice input was interrupted.";
    default:
      return "Voice input failed. Check your microphone and browser permissions, then try again.";
  }
}

function finishVoiceInput(session) {
  if (session.finished) {
    return;
  }
  session.finished = true;
  if (voiceInputState.session === session) {
    voiceInputState.session = null;
    if (session.errorMessage) {
      voiceInputState.notice = { message: session.errorMessage, type: "error" };
    } else if (session.stopNotice) {
      voiceInputState.notice = { message: session.stopNotice, type: "status" };
    } else if (!session.stopRequested) {
      voiceInputState.notice = {
        message: "Voice input ended. Click the microphone to start again.",
        type: "status"
      };
    } else {
      voiceInputState.notice = null;
    }
    renderVoiceInputControl();
  }
  session.resolveEnded();
}

function stopVoiceInput(session = voiceInputState.session, {
  discardResults = false,
  notice = null
} = {}) {
  if (!session) {
    return Promise.resolve();
  }
  if (discardResults) {
    session.acceptResults = false;
  }
  if (notice) {
    session.stopNotice = notice;
  }
  if (session.stopRequested) {
    return session.endedPromise;
  }

  session.stopRequested = true;
  session.status = "stopping";
  voiceInputState.notice = notice
    ? { message: notice, type: "status" }
    : { message: "Stopping voice input…", type: "status" };
  renderVoiceInputControl();
  try {
    if (session.started) {
      session.recognition.stop();
    } else {
      session.recognition.abort();
    }
  } catch (error) {
    session.acceptResults = false;
    session.errorMessage = "Unable to stop voice input. The browser could not stop microphone access.";
    voiceInputState.notice = { message: session.errorMessage, type: "error" };
    renderVoiceInputControl();
    try {
      session.recognition.abort();
    } catch {
      finishVoiceInput(session);
    }
  }
  return session.endedPromise;
}

function toggleVoiceInput(input) {
  const session = voiceInputState.session;
  if (session?.input === input) {
    void stopVoiceInput(session);
  } else {
    startVoiceInput(input);
  }
}

function startVoiceInput(input) {
  if (!voiceInputState.supported || voiceInputState.session) {
    return;
  }
  const conversation = currentComposerConversation();
  const owner = input === elements.input ? input : selectionQuestion;
  if (!owner || conversation.loading || conversationIsArchived(conversation)) {
    return;
  }
  stopSelectionSpeech();
  voiceInputState.owner = owner;

  let recognition;
  try {
    recognition = new speechRecognitionConstructor();
  } catch (error) {
    voiceInputState.notice = { message: voiceStartErrorMessage(error), type: "error" };
    renderVoiceInputControl();
    return;
  }

  const draft = input.value;
  const start = input.selectionStart ?? draft.length;
  const end = input.selectionEnd ?? start;
  let resolveEnded;
  const endedPromise = new Promise((resolve) => {
    resolveEnded = resolve;
  });
  const session = {
    recognition,
    input,
    conversation,
    start,
    end,
    originalText: draft.slice(start, end),
    renderedText: draft.slice(start, end),
    lastDraftValue: draft,
    status: "starting",
    started: false,
    stopRequested: false,
    stopNotice: null,
    acceptResults: true,
    errorMessage: null,
    finished: false,
    endedPromise,
    resolveEnded
  };
  voiceInputState.session = session;
  voiceInputState.notice = { message: "Starting voice input…", type: "status" };

  recognition.lang = navigator.language || "en-US";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.onstart = () => {
    if (session.finished) {
      return;
    }
    session.started = true;
    if (session.stopRequested) {
      try {
        recognition.stop();
      } catch (error) {
        session.errorMessage = "Unable to stop voice input. The browser could not stop microphone access.";
        voiceInputState.notice = { message: session.errorMessage, type: "error" };
        finishVoiceInput(session);
      }
      return;
    }
    session.status = "recording";
    voiceInputState.notice = {
      message: "Listening… Click the cross button to stop.",
      type: "listening"
    };
    renderVoiceInputControl();
  };
  recognition.onresult = (event) => {
    updateVoiceTranscript(session, event.results);
  };
  recognition.onerror = (event) => {
    if (voiceInputState.session !== session || (event.error === "aborted" && session.stopRequested)) {
      return;
    }
    session.errorMessage = voiceRecognitionErrorMessage(event.error);
    voiceInputState.notice = { message: session.errorMessage, type: "error" };
    renderVoiceInputControl();
  };
  recognition.onend = () => {
    finishVoiceInput(session);
  };
  renderVoiceInputControl();
  try {
    recognition.start();
  } catch (error) {
    session.acceptResults = false;
    session.errorMessage = voiceStartErrorMessage(error);
    finishVoiceInput(session);
  }
}

function resizePromptInput() {
  const styles = window.getComputedStyle(elements.input);
  const minHeight = Number.parseFloat(styles.minHeight) || 36;
  const maxHeight = Number.parseFloat(styles.maxHeight) || 130;
  elements.input.style.height = "auto";
  const nextHeight = Math.min(
    Math.max(elements.input.scrollHeight, minHeight),
    maxHeight
  );
  elements.input.style.height = `${nextHeight}px`;
  elements.input.style.overflowY = elements.input.scrollHeight > maxHeight
    ? "auto"
    : "hidden";
}

function formatAic(nanoAiu) {
  const credits = nanoAiu / 1_000_000_000;
  if (credits > 0 && credits < 0.01) {
    return "<0.01";
  }
  return credits.toFixed(2).replace(/\.?0+$/, "");
}

const contextTokenFormatter = new Intl.NumberFormat();

const quotaNumberFormatter = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2
});

const quotaPercentFormatter = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1
});

const usagePercentFormatter = new Intl.NumberFormat(undefined, { style: "percent" });
const contextUsageWarningThreshold = 0.9;

function renderQuotaDetails(quota) {
  const { used, total, pace } = quota;
  const rows = [["Overall", used, total]];
  if (quota.today) {
    rows.push(["Today", quota.today.used, pace?.dailyBudget ?? null]);
  }
  if (pace) {
    rows.push(["To date", used, pace.limitToDate]);
  }
  elements.usageQuotaDetailsTitle.textContent = `Account quota${
    total > 0 ? ` · ${quotaPercentFormatter.format(used / total)} used` : ""
  }`;
  elements.usageQuotaDetailsRows.replaceChildren(...rows.map(([label, spent, budget]) => {
    const row = document.createElement("tr");
    const header = document.createElement("th");
    header.scope = "row";
    header.textContent = label;
    const cells = [spent, budget, budget === null ? null : budget - spent].map((value) => {
      const cell = document.createElement("td");
      cell.textContent = value === null ? "—" : quotaNumberFormatter.format(value);
      return cell;
    });
    row.replaceChildren(header, ...cells);
    return row;
  }));
}

function renderQuota() {
  const quota = state.quota;
  const available = quota.status === "available";
  const unavailable = quota.status === "unavailable";
  elements.usageButton.dataset.quotaUnavailable = String(unavailable);
  elements.usageQuotaStatus.hidden = available;
  elements.usageQuotaStatus.textContent = available ? "" : unavailable ? quotaUnavailableMessage : "Loading quota...";
  elements.usageQuotaDetails.hidden = !available;
  if (available) {
    renderQuotaDetails(quota);
  }
  elements.usageQuotaValue.textContent = available && quota.total > 0
    ? usagePercentFormatter.format(quota.used / quota.total)
    : quota.status === "loading" ? "…" : "—";
}

function parseQuotaPace(value) {
  const numericFields = ["offDays", "workingDays", "workingDay", "dailyBudget", "limitToDate"];
  if (
    !value ||
    typeof value !== "object" ||
    !numericFields.every((field) => typeof value[field] === "number" && Number.isFinite(value[field])) ||
    !Array.isArray(value.daysOff) ||
    !value.daysOff.every((day) => typeof day?.date === "string" && (day.amount === 1 || day.amount === 0.5))
  ) {
    return null;
  }
  return {
    ...Object.fromEntries(numericFields.map((field) => [field, value[field]])),
    daysOff: value.daysOff.map((day) => ({ date: day.date, amount: day.amount }))
  };
}

function parseQuotaToday(value) {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.used !== "number" ||
    !Number.isFinite(value.used) ||
    value.used < 0 ||
    (value.since !== null && (typeof value.since !== "string" || Number.isNaN(Date.parse(value.since))))
  ) {
    return null;
  }
  return { used: value.used, since: value.since };
}

const quotaWeekdayLabels = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function selectedQuotaDaysOff() {
  return [...elements.quotaCalendar.querySelectorAll('button[aria-pressed="true"]')]
    .map((button) => ({ date: button.dataset.date, amount: Number(button.dataset.amount) }));
}

function renderQuotaDaysOffSummary() {
  const total = selectedQuotaDaysOff().reduce((sum, day) => sum + day.amount, 0);
  elements.quotaDaysOffSummary.textContent = `${total} ${total === 1 ? "day" : "days"} selected`;
}

// Holding H while clicking a weekday marks it as a half day.
let quotaHalfDayKeyHeld = false;
document.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() === "h") {
    quotaHalfDayKeyHeld = true;
  }
});
document.addEventListener("keyup", (event) => {
  if (event.key.toLowerCase() === "h") {
    quotaHalfDayKeyHeld = false;
  }
});
window.addEventListener("blur", () => {
  quotaHalfDayKeyHeld = false;
});

// Weekends are shown but disabled, so only weekdays of the current month can be picked.
function renderQuotaCalendar(daysOff) {
  const now = new Date();
  const year = now.getFullYear();
  const monthIndex = now.getMonth();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const selected = new Map(daysOff.map((day) => [day.date, day.amount]));
  const cells = quotaWeekdayLabels.map((label) => {
    const heading = document.createElement("span");
    heading.className = "quota-calendar-heading";
    heading.textContent = label;
    return heading;
  });
  // Weeks start on Monday, so the 1st is offset by its position in that week.
  const leadingBlanks = (new Date(year, monthIndex, 1).getDay() + 6) % 7;
  for (let index = 0; index < leadingBlanks; index += 1) {
    cells.push(document.createElement("span"));
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const weekday = new Date(year, monthIndex, day).getDay();
    const isoDate = `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const weekend = weekday === 0 || weekday === 6;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "quota-day";
    button.dataset.date = isoDate;
    button.textContent = String(day);
    button.disabled = weekend;
    const amount = selected.get(isoDate);
    button.setAttribute("aria-pressed", String(!weekend && amount !== undefined));
    if (!weekend && amount !== undefined) {
      button.dataset.amount = String(amount);
      button.classList.toggle("quota-day-half", amount === 0.5);
    }
    cells.push(button);
  }
  elements.quotaCalendar.replaceChildren(...cells);
  renderQuotaDaysOffSummary();
}

async function saveQuotaConfig() {
  elements.quotaConfigSave.disabled = true;
  try {
    await api("/api/quota/settings", {
      method: "PUT",
      body: JSON.stringify({ daysOff: selectedQuotaDaysOff() })
    });
    elements.quotaConfigDialog.close();
    await refreshQuota();
  } catch (error) {
    elements.quotaConfigError.textContent = error.message || "Days off could not be saved.";
    elements.quotaConfigError.hidden = false;
  } finally {
    elements.quotaConfigSave.disabled = false;
  }
}

async function refreshQuota() {
  const requestId = ++quotaRequestId;
  try {
    const result = await api("/api/quota");
    if (requestId !== quotaRequestId) {
      return;
    }
    if (
      typeof result.used !== "number" ||
      !Number.isFinite(result.used) ||
      result.used < 0 ||
      typeof result.total !== "number" ||
      !Number.isFinite(result.total) ||
      result.total < 0
    ) {
      throw new Error("Quota response contains invalid values");
    }
    state.quota = {
      status: "available",
      used: result.used,
      total: result.total,
      today: parseQuotaToday(result.today),
      pace: parseQuotaPace(result.pace)
    };
  } catch {
    if (requestId !== quotaRequestId) {
      return;
    }
    state.quota = {
      status: "unavailable",
      used: null,
      total: null,
      today: null,
      pace: null
    };
  }
  renderUsage();
}

function renderUsage(conversation = activeConversation()) {
  if (conversation !== activeConversation()) {
    return;
  }
  const { used, size } = conversation?.contextUsage ?? {};
  const hasContextUsage = Number.isFinite(used) &&
    used >= 0 &&
    Number.isFinite(size) &&
    size > 0;
  const contextRatio = hasContextUsage ? used / size : 0;
  const warnContext = contextRatio >= contextUsageWarningThreshold;
  elements.usageContextMetric.hidden = !hasContextUsage;
  elements.usageContextWarning.hidden = !warnContext;
  elements.usageContextWarning.textContent = warnContext
    ? `Context ${usagePercentFormatter.format(contextRatio)}`
    : "";
  elements.usageContext.textContent = hasContextUsage
    ? `${contextTokenFormatter.format(used)} / ${contextTokenFormatter.format(size)} tokens`
    : "";
  renderQuota();
  renderSessionUsage(conversation ?? state.composer);
}

function branchUsageDetails(inheritedNano, sessionNano, limitNano) {
  const parts = ["Credits used in this branch since it was created."];
  if (Number.isFinite(inheritedNano) && inheritedNano > 0) {
    parts.push(`Excludes ${formatAic(inheritedNano)} cr of history from the conversation it branched from.`);
  }
  if (Number.isFinite(limitNano)) {
    parts.push(`The session limit counts all ${formatAic(sessionNano)} cr used in the session.`);
  }
  return parts.join(" ");
}

function resetContextUsage(conversation) {
  conversation.contextUsage = {
    used: null,
    size: null
  };
}

function resetUsage(conversation = activeConversation() ?? state.composer) {
  conversation.usage = {
    aicNano: null,
    aicLimit: null,
    sessionAicNano: null,
    inheritedAicNano: null
  };
  resetContextUsage(conversation);
  conversation.usageRevision += 1;
  if (conversation === activeConversation()) {
    renderUsage(conversation);
  }
}

function applySessionUsage(value, conversation, expectedRevision) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return;
  }
  if (
    expectedRevision !== undefined &&
    conversation.usageRevision !== expectedRevision
  ) {
    return;
  }
  const previousUsage = conversation.usage;
  const usage = {
    aicNano: typeof value.aicNano === "number" && Number.isFinite(value.aicNano)
      ? value.aicNano
      : null,
    aicLimit: typeof value.aicLimit === "number" && Number.isFinite(value.aicLimit)
      ? value.aicLimit
      : null,
    sessionAicNano: typeof value.sessionAicNano === "number" && Number.isFinite(value.sessionAicNano)
      ? value.sessionAicNano
      : null,
    inheritedAicNano: typeof value.inheritedAicNano === "number" && Number.isFinite(value.inheritedAicNano)
      ? value.inheritedAicNano
      : null
  };
  conversation.usage = usage;
  conversation.creditLimit = Number.isSafeInteger(value.creditLimit) && value.creditLimit >= 30
    ? value.creditLimit
    : null;
  if (usage.aicNano !== previousUsage.aicNano || usage.aicLimit !== previousUsage.aicLimit) {
    void refreshQuota();
  }
  if (conversation === activeConversation()) {
    renderUsage(conversation);
  }
}

function applyContextUsage(update, conversation) {
  const used = update.used;
  const size = update.size;
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof size !== "number" ||
    !Number.isFinite(size) ||
    size <= 0
  ) {
    return;
  }

  conversation.contextUsage = { used, size };
  if (conversation === activeConversation()) {
    renderUsage(conversation);
  }
}

function formatFileSize(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

function attachmentId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function fileMimeType(file) {
  const declared = String(file.type ?? "").toLowerCase().split(";", 1)[0].trim();
  if (declared && declared !== "application/octet-stream") {
    return declared;
  }

  const name = String(file.name ?? "").toLowerCase();
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
  return imageMimeTypesByExtension[extension] ??
    (extension === ".pdf" ? "application/pdf" : "application/octet-stream");
}

function fileKey(file) {
  return [
    String(file.name ?? ""),
    String(file.size ?? 0),
    String(file.lastModified ?? 0),
    String(file.type ?? "")
  ].join(":");
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("error", () => {
      reject(new Error(`Unable to read ${file.name || "the attachment"}`));
    });
    reader.addEventListener("load", () => {
      if (typeof reader.result !== "string") {
        reject(new Error(`Unable to read ${file.name || "the attachment"}`));
        return;
      }
      const separator = reader.result.indexOf(",");
      if (separator < 0 || separator === reader.result.length - 1) {
        reject(new Error(`Attachment ${file.name || "file"} is empty`));
        return;
      }
      resolve(reader.result.slice(separator + 1));
    });
    reader.readAsDataURL(file);
  });
}

function attachmentInputBlocked(conversation) {
  return conversationIsArchived(conversation) || conversation.loading ||
    conversation.configurationBusy ||
    conversation.attachmentBusy;
}

function updateAttachmentControls() {
  const disabled = attachmentInputBlocked(currentComposerConversation());
  elements.attachFiles.disabled = disabled;
  elements.fileInput.disabled = disabled;
  renderVoiceInputControl();
  renderConfigurationControls();
}

function attachmentDataUrl(attachment) {
  return `data:${attachment.mimeType};base64,${attachment.data}`;
}

function renderAttachmentList() {
  elements.attachmentList.replaceChildren();
  const conversation = currentComposerConversation();
  for (const attachment of conversation.attachments) {
    const chip = document.createElement("div");
    chip.className = "attachment-chip";

    const isImage = attachment.mimeType.startsWith("image/");
    const preview = document.createElement(isImage ? "button" : "div");
    preview.className = "attachment-chip-preview";
    if (isImage) {
      preview.type = "button";
      preview.classList.add("attachment-chip-image-preview");
      preview.title = `Preview ${attachment.name}`;
      preview.setAttribute("aria-label", `Preview ${attachment.name}`);
      const source = attachmentDataUrl(attachment);
      preview.addEventListener("click", () => {
        openImagePreview(source, attachment.name);
      });
      const image = document.createElement("img");
      image.src = source;
      image.alt = "";
      preview.append(image);
    } else {
      preview.textContent = attachment.mimeType === "application/pdf" ? "PDF" : "FILE";
    }

    const copy = document.createElement("div");
    copy.className = "attachment-chip-copy";
    const name = document.createElement("span");
    name.className = "attachment-chip-name";
    name.textContent = attachment.name;
    const size = document.createElement("span");
    size.className = "attachment-chip-size";
    size.textContent = formatFileSize(attachment.size);
    copy.append(name, size);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.textContent = "×";
    remove.title = `Remove ${attachment.name}`;
    remove.setAttribute("aria-label", `Remove ${attachment.name}`);
    remove.addEventListener("click", () => removeAttachment(attachment.id));

    chip.append(preview, copy, remove);
    elements.attachmentList.append(chip);
  }
  updateAttachmentControls();
}

function renderSelectionPassage(selection) {
  const passage = document.createDocumentFragment();
  if (selection.question) {
    const question = document.createElement("span");
    question.className = "selection-card-question";
    question.textContent = selection.question;
    passage.append(question);
  }
  const text = document.createElement("span");
  text.className = "selection-card-text";
  text.textContent = selection.text;
  passage.append(text);
  return passage;
}

function renderSelectionList() {
  const conversation = currentComposerConversation();
  elements.selectionList.replaceChildren();
  for (const selection of conversation.selections) {
    const card = document.createElement("div");
    card.className = "selection-card";

    const open = document.createElement("button");
    open.type = "button";
    open.className = "selection-card-open";
    open.title = `Jump to Selection ${selection.number}`;
    open.setAttribute("aria-label", `Jump to Selection ${selection.number} at its source`);
    open.addEventListener("click", () => {
      jumpToSelection(selection);
    });

    const label = document.createElement("span");
    label.className = "selection-card-label";
    label.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-5 4v-4a2 2 0 0 1-3-2V6a2 2 0 0 1 2-2Z"></path><path d="M9 8h6m-6 3h4"></path></svg>';
    const number = document.createElement("span");
    number.textContent = `Selection ${selection.number}`;
    label.append(number);
    open.append(renderSelectionPassage(selection), label);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "selection-card-remove";
    remove.textContent = "×";
    remove.title = `Remove Selection ${selection.number}`;
    remove.setAttribute("aria-label", `Remove Selection ${selection.number}`);
    remove.addEventListener("click", () => {
      removeSelection(selection.id);
    });

    card.append(open, remove);
    elements.selectionList.append(card);
  }
  renderPromptPlaceholder(conversation);
}

function renderPromptPlaceholder(conversation) {
  const agent = findConfigOption(["agent"], "_agent", conversation);
  const selected = typeof agent?.currentValue === "string" && agent.currentValue !== ""
    ? configOptionValues(agent).find((option) => option.value === agent.currentValue)
    : undefined;
  const hint = selected && Object.hasOwn(conversation.agentHints, selected.value)
    ? conversation.agentHints[selected.value]
    : undefined;
  const placeholder = conversation.selections.some((selection) => !selection.question)
    ? "Ask Copilot about these selections..."
    : conversation.selections.length > 0 ? "Add a message (optional)..."
    : typeof hint === "string" ? hint : "Message Copilot...";
  if (elements.input.placeholder !== placeholder) {
    elements.input.placeholder = placeholder;
  }
  if (elements.input.getAttribute("aria-placeholder") !== placeholder) {
    elements.input.setAttribute("aria-placeholder", placeholder);
  }
}

function removeSelection(id) {
  const conversation = currentComposerConversation();
  conversation.selections = conversation.selections.filter((selection) => selection.id !== id);
  renderSelectionList();
}

function removeAttachment(id) {
  const conversation = currentComposerConversation();
  conversation.attachments = conversation.attachments.filter((attachment) => attachment.id !== id);
  renderAttachmentList();
  setStatus(conversation.attachments.length > 0 ? "Attachments ready" : "Ready", conversation);
}

function filesFromTransfer(dataTransfer) {
  if (!dataTransfer) {
    return [];
  }
  const itemFiles = [];
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== "file") {
      continue;
    }
    const file = item.getAsFile();
    if (file) {
      itemFiles.push(file);
    }
  }

  // Clipboard data can expose the same file through both collections. Use one
  // representation instead of merging them.
  return itemFiles.length > 0
    ? itemFiles
    : Array.from(dataTransfer.files ?? []);
}

function reportAttachmentErrors(errors, conversation = currentComposerConversation()) {
  for (const error of errors) {
    addMessage("system", error, null, [], conversation);
  }
}

async function addFiles(fileList) {
  const conversation = currentComposerConversation();
  if (attachmentInputBlocked(conversation)) {
    return;
  }
  const files = Array.from(fileList ?? []);
  if (files.length === 0) {
    return;
  }

  conversation.attachmentBusy = true;
  updateAttachmentControls();
  const errors = [];
  let added = 0;
  try {
    for (const file of files) {
      const name = file.name || "attachment";
      const mimeType = fileMimeType(file);
      if (file.size > maximumAttachmentBytes) {
        errors.push(`${name} is too large. Files must be 8 MB or smaller.`);
        continue;
      }
      if (conversation.attachments.length >= maximumAttachmentCount) {
        errors.push(`A message can include at most ${maximumAttachmentCount} attachments.`);
        break;
      }
      if (
        conversation.attachments.reduce((total, attachment) => total + attachment.size, 0) +
          file.size >
        maximumAttachmentTotalBytes
      ) {
        errors.push("Attachments exceed the 16 MB total size limit.");
        break;
      }
      const key = fileKey(file);
      if (conversation.attachments.some((attachment) => attachment.key === key)) {
        errors.push(`${name} is already attached.`);
        continue;
      }

      setStatus(`Reading ${name}...`, conversation);
      try {
        const data = await readFileAsBase64(file);
        conversation.attachments.push({
          id: attachmentId(),
          key,
          name,
          mimeType,
          size: file.size,
          data
        });
        added += 1;
        if (isActiveConversation(conversation) || conversation === state.composer) {
          renderAttachmentList();
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : `Unable to read ${name}`);
      }
    }
  } finally {
    conversation.attachmentBusy = false;
    if (isActiveConversation(conversation) || conversation === state.composer) {
      updateAttachmentControls();
    }
  }

  if (errors.length > 0) {
    reportAttachmentErrors(errors, conversation);
  }
  if (added > 0) {
    setStatus(
      `${conversation.attachments.length} attachment${conversation.attachments.length === 1 ? "" : "s"} ready`,
      conversation
    );
  } else if (errors.length > 0) {
    setStatus("No attachments added", conversation);
  }
}

function insertTextAtCursor(text, html = "") {
  const input = elements.input;
  if (typeof input.insertClipboard === "function") {
    input.insertClipboard({ text, html });
    return;
  }
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(text, start, end, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function handlePaste(event) {
  const files = filesFromTransfer(event.clipboardData);
  if (files.length === 0) {
    return;
  }
  event.preventDefault();
  const text = event.clipboardData?.getData("text/plain") ?? "";
  const html = event.clipboardData?.getData("text/html") ?? "";
  if (text || html) {
    insertTextAtCursor(text, html);
  }
  void addFiles(files);
}

function hasFileTransfer(dataTransfer) {
  if (!dataTransfer) {
    return false;
  }
  return Array.from(dataTransfer.types ?? []).includes("Files") ||
    (dataTransfer.files?.length ?? 0) > 0;
}

let dragDepth = 0;

function clearDropTarget() {
  dragDepth = 0;
  elements.composer.classList.remove("drop-target");
  elements.dropHint.hidden = true;
}

function attachmentCapabilityError(attachments) {
  const promptCapabilities = state.capabilities.promptCapabilities ?? {};
  if (
    attachments.some((attachment) => attachment.mimeType.startsWith("image/")) &&
    promptCapabilities.image !== true
  ) {
    return "This Copilot agent does not support image attachments.";
  }
  if (
    attachments.some((attachment) => !attachment.mimeType.startsWith("image/")) &&
    promptCapabilities.embeddedContext !== true
  ) {
    return "This Copilot agent does not support file attachments.";
  }
  return null;
}

applyTheme(themePreference);
applySidebarWidth(preferredSidebarWidth);
applySidebarState(sidebarCollapsed);

function cleanGeneratedConversationTitle(value) {
  if (typeof value !== "string") {
    return "";
  }
  const title = value
    .replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*\n/, "")
    .replace(/\n {0,3}(?:`{3,}|~{3,})\s*$/, "")
    .replace(/^ {0,3}(?:`{3,}|~{3,})[ \t]*/, "")
    .replace(/[ \t]*(?:`{3,}|~{3,})$/, "");
  return title
    .replace(/\s+/g, " ")
    .trim();
}

function conversationTitleForDisplay(session) {
  const title = typeof session.customTitle === "string"
    ? session.customTitle
    : cleanGeneratedConversationTitle(session.title);
  return title || "Untitled conversation";
}

function renderSessionList() {
  const filter = elements.search.value.trim().toLowerCase();
  const sessions = state.sessions
    .filter((session) => {
      if (!filter) {
        return true;
      }
      return [
        conversationTitleForDisplay(session),
        session.cwd,
        session.sessionId
      ].filter(Boolean).join(" ").toLowerCase().includes(filter);
    })
    .sort((left, right) => {
      const rightActivity = timestampValue(right.lastActivityAt);
      const leftActivity = timestampValue(left.lastActivityAt);
      const byActivity = Number.isFinite(rightActivity) && Number.isFinite(leftActivity)
        ? rightActivity - leftActivity
        : String(right.lastActivityAt ?? "").localeCompare(String(left.lastActivityAt ?? ""));
      return byActivity || left.sessionId.localeCompare(right.sessionId);
    });
  const activeSessions = sessions.filter((session) => !session.archivedAt);
  const archivedSessions = sessions.filter((session) => session.archivedAt);

  elements.sessionList.replaceChildren();
  if (sessions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "session-empty";
    empty.textContent = filter ? "No matching conversations." : "No saved conversations found.";
    elements.sessionList.append(empty);
    return;
  }

  appendSessionRows(activeSessions, Boolean(filter));
  if (archivedSessions.length > 0) {
    elements.sessionList.append(createArchivedSessionSection(archivedSessions));
  }
}

// Branches sit under the reply they came from. Searching lists matches flat, so no match is hidden.
function appendSessionRows(sessions, flat) {
  const visibleIds = new Set(sessions.map((session) => session.sessionId));
  const childrenByParent = new Map();
  const nestedIds = new Set();
  if (!flat) {
    for (const session of sessions) {
      const parentId = session.branchOf?.sessionId;
      if (!parentId || parentId === session.sessionId || !visibleIds.has(parentId)) {
        continue;
      }
      childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), session]);
      nestedIds.add(session.sessionId);
    }
  }
  const appended = new Set();
  const appendTree = (session, depth) => {
    if (appended.has(session.sessionId)) {
      return;
    }
    appended.add(session.sessionId);
    elements.sessionList.append(createSessionRow(session, { nested: depth > 0, depth }));
    for (const child of (childrenByParent.get(session.sessionId) ?? []).sort(compareBranchCreation)) {
      appendTree(child, depth + 1);
    }
  };
  for (const session of sessions) {
    if (!nestedIds.has(session.sessionId)) {
      appendTree(session, 0);
    }
  }
  // Branch links that form a cycle leave their sessions unreached; list them flat rather than hide them.
  for (const session of sessions) {
    appendTree(session, 0);
  }
}

function compareBranchCreation(left, right) {
  return String(left.branchOf?.createdAt ?? "").localeCompare(String(right.branchOf?.createdAt ?? "")) ||
    left.sessionId.localeCompare(right.sessionId);
}

function createArchivedSessionSection(sessions) {
  const section = document.createElement("section");
  section.className = "session-archive-section";
  section.setAttribute("aria-label", "Archived conversations");
  const expanded = state.archivedSectionExpanded;

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "session-archive-toggle";
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.setAttribute("aria-controls", "session-archive-list");
  toggle.innerHTML = `
    <span class="session-archive-chevron" aria-hidden="true">›</span>
    <span class="session-archive-label">Archived</span>
    <span class="session-archive-count">${sessions.length}</span>
  `;
  toggle.addEventListener("click", () => {
    state.archivedSectionExpanded = !state.archivedSectionExpanded;
    renderSessionList();
    elements.sessionList.querySelector(".session-archive-toggle")?.focus();
  });

  const list = document.createElement("div");
  list.id = "session-archive-list";
  list.className = "session-archive-list";
  list.hidden = !expanded;
  if (expanded) {
    for (const session of sessions) {
      list.append(createSessionRow(session, { archived: true }));
    }
  }
  section.append(toggle, list);
  return section;
}

function createSessionRow(session, { archived = false, nested = false, depth = 0 } = {}) {
  const row = document.createElement("div");
  const conversation = conversationState(session.sessionId, false);
  const title = conversationTitleForDisplay(session);
  const working = session.busy === true ||
    conversation?.busy ||
    conversation?.recoveredPrompt;
  const queued = conversation?.promptQueue?.length ?? 0;
  const deleting = state.deletingSessionIds.has(session.sessionId);
  const archiving = state.archivingSessionIds.has(session.sessionId);
  const canDelete = state.capabilities.sessionCapabilities.delete;
  row.className = `session-item-row has-actions${nested ? " is-nested" : ""}`;
  if (nested) {
    row.style.setProperty("--branch-depth", String(depth));
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = `session-item${session.sessionId === state.activeSessionId ? " active" : ""}`;
  button.dataset.sessionId = session.sessionId;
  button.disabled = deleting;
  button.innerHTML = `
    <span class="session-title" title="${escapeHtml(title)}">${session.branchOf && !nested ? branchIconMarkup : ""}${escapeHtml(title)}</span>
    <span class="session-meta">${escapeHtml(relativeTime(session.lastActivityAt))}</span>
    ${deleting
      ? `<span class="session-status session-status-deleting" role="status">Deleting</span>`
      : working
        ? `<span class="session-status">Working${queued > 0 ? ` · ${queued} queued` : ""}</span>`
        : queued > 0
          ? `<span class="session-status">${queued} queued</span>`
          : ""}
  `;
  row.append(button);

  const archiveButton = document.createElement("button");
  archiveButton.type = "button";
  if (archived) {
    archiveButton.className = "session-action session-restore";
    archiveButton.disabled = deleting || archiving;
    archiveButton.title = `Restore ${title}`;
    archiveButton.setAttribute("aria-label", `Restore ${title}`);
    archiveButton.innerHTML = restoreSessionIconMarkup;
    archiveButton.addEventListener("click", (event) => {
      event.stopPropagation();
      void restoreConversation(session.sessionId);
    });
  } else {
    archiveButton.className = "session-action session-archive";
    archiveButton.disabled = conversationArchiveBlocked(session.sessionId);
    archiveButton.title = archiveButton.disabled && !deleting && !archiving
      ? "Can't archive while the conversation is in progress"
      : `Archive ${title}`;
    archiveButton.setAttribute("aria-label", `Archive ${title}`);
    archiveButton.innerHTML = archiveSessionIconMarkup;
    archiveButton.addEventListener("click", (event) => {
      event.stopPropagation();
      void archiveConversation(session.sessionId);
    });
  }
  const renameButton = document.createElement("button");
  renameButton.type = "button";
  renameButton.className = "session-action session-rename";
  renameButton.title = `Rename ${title}`;
  renameButton.setAttribute(
    "aria-label",
    `Rename ${title}`
  );
  renameButton.disabled =
    deleting ||
    state.renamingSessionId !== null;
  renameButton.innerHTML = renameSessionIconMarkup;
  renameButton.addEventListener("click", (event) => {
    event.stopPropagation();
    void renameConversation(session.sessionId);
  });
  row.append(renameButton);
  row.append(archiveButton);

  if (canDelete) {
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "session-action session-delete";
    deleteButton.disabled = conversationDeletionBlocked(session.sessionId);
    deleteButton.title = deleteButton.disabled && working
      ? "Can't delete while the conversation is in progress"
      : `Delete ${title}`;
    deleteButton.setAttribute(
      "aria-label",
      `Delete ${title}`
    );
    deleteButton.innerHTML = deleteSessionIconMarkup;
    deleteButton.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteConversation(session.sessionId);
    });
    row.append(deleteButton);
  }
  return row;
}

function renderConversationControls() {
  const conversation = currentComposerConversation();
  const archived = conversationIsArchived(conversation);
  if (selectionQuestion && (archived || selectionQuestion.conversation !== conversation)) {
    closeSelectionQuestion();
  }
  elements.askSelection.hidden = archived;
  if (archived && voiceInputState.session?.input === elements.input) {
    void stopVoiceInput(voiceInputState.session, { discardResults: true });
  }
  updateAttachmentControls();
  renderPromptControls(conversation);
  syncChangesPanelSession();
  renderComposerStartingState();
}

function syncChangesPanelSession() {
  if (!changesPanel) {
    return;
  }
  const sessionId = state.activeSessionId;
  changesPanel.setSession(sessionId
    ? { sessionId, cwd: selectedSession()?.cwd ?? state.projectsDirectory }
    : null);
  changesPanel.setReplyBusy(conversationIsReplying(activeConversation()));
}

function insertIntoComposer(text) {
  if (conversationIsArchived(currentComposerConversation())) {
    showSelectionNotice(restoreBeforeSendingMessage);
    return;
  }
  if (elements.input.disabled) {
    setStatus("The message box is busy; try again in a moment");
    return;
  }
  elements.input.focus();
  const needsSeparator = elements.input.value.trim().length > 0 && !/\s$/.test(elements.input.value);
  elements.input.insertMarkdown(`${needsSeparator ? " " : ""}${text}`);
  elements.input.focus();
}

const copyIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="8" y="8" width="11" height="12" rx="2"></rect>
    <path d="M16 8V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1"></path>
  </svg>
`;
const branchIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="6" cy="5" r="2.2"></circle>
    <circle cx="6" cy="19" r="2.2"></circle>
    <circle cx="18" cy="7" r="2.2"></circle>
    <path d="M6 7.2v9.6"></path>
    <path d="M18 9.2c0 5-6 4.2-12 7.4"></path>
  </svg>
`;
const branchLabel = "Ask in a separate conversation";
const branchCreatingLabel = "Creating a separate conversation";
const codeCopyButtonMarkup =
  `<button type="button" class="block-copy code-copy" title="Copy code" aria-label="Copy code">${copyIconMarkup.trim()}</button>`;
const tableCopyButtonMarkup =
  `<button type="button" class="block-copy table-copy" title="Copy table" aria-label="Copy table">${copyIconMarkup.trim()}</button>`;
const copiedIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="m5 12 4 4L19 6"></path>
  </svg>
`;
const deleteSessionIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7l1-3h4l1 3"></path>
  </svg>
`;
const archiveSessionIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3.5 7.5h17v-2a1 1 0 0 0-1-1h-15a1 1 0 0 0-1 1v2Z"></path>
    <path d="M5 7.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19V7.5"></path>
    <path d="M10 12h4"></path>
  </svg>
`;
const restoreSessionIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 12a8 8 0 1 0 2.3-5.6"></path>
    <path d="M4 4v4h4"></path>
  </svg>
`;
const renameSessionIconMarkup = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="m4 16.5-.8 3.3 3.3-.8L18.8 6.7a1.8 1.8 0 0 0 0-2.5l-1-1a1.8 1.8 0 0 0-2.5 0L4 16.5Z"></path>
    <path d="m13.8 4.2 6 6"></path>
  </svg>
`;

function messageClipboardText(message) {
  const pairs = message.selections?.filter((selection) => selection.question) ?? [];
  const text = [
    message.text,
    ...pairs.map((selection) => `${selection.question}\n${quoteSelectionText(selection.text)}`)
  ].filter(Boolean).join("\n\n");
  const attachmentNames = Array.isArray(message.attachments)
    ? message.attachments
      .filter((attachment) => attachment && typeof attachment.name === "string")
      .map((attachment) => attachment.name)
    : [];
  if (attachmentNames.length === 0) {
    return text;
  }
  const attachmentText = `Attachments: ${attachmentNames.join(", ")}`;
  return text ? `${text}\n\n${attachmentText}` : attachmentText;
}

function removeBlockToolbars(html) {
  const container = document.createElement("div");
  container.innerHTML = html;
  container.querySelectorAll(".block-toolbar").forEach((toolbar) => toolbar.remove());
  return container.innerHTML;
}

function messageSelectionClipboardContent(range) {
  const container = document.createElement("div");
  container.append(range.cloneContents());
  container.querySelectorAll(".block-toolbar").forEach((toolbar) => toolbar.remove());
  for (const element of container.querySelectorAll("[style], [bgcolor], [background]")) {
    for (const property of Array.from(element.style)) {
      if (property.startsWith("background")) {
        element.style.removeProperty(property);
      }
    }
    if (element.style.length === 0) {
      element.removeAttribute("style");
    }
    element.removeAttribute("bgcolor");
    element.removeAttribute("background");
  }

  container.setAttribute("aria-hidden", "true");
  container.style.position = "fixed";
  container.style.top = "0";
  container.style.left = "-9999px";
  document.body.append(container);
  try {
    return {
      text: container.innerText || container.textContent || "",
      html: container.innerHTML
    };
  } finally {
    container.remove();
  }
}

function handleMessageCopy(event) {
  if (!event.clipboardData) {
    return;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return;
  }
  const range = selection.getRangeAt(0);
  const body = messageBodyForSelectionNode(range.startContainer);
  if (!body || messageBodyForSelectionNode(range.endContainer) !== body) {
    return;
  }

  const { text, html } = messageSelectionClipboardContent(range);
  event.clipboardData.setData("text/plain", text);
  event.clipboardData.setData("text/html", html);
  event.preventDefault();
}

function messageClipboardContent(message, button) {
  const fallbackText = messageClipboardText(message);
  if (message.role !== "assistant") {
    const html = message.role === "user"
      ? renderMarkdown(fallbackText)
      : `<div>${escapeHtml(fallbackText).replaceAll("\n", "<br>")}</div>`;
    return {
      text: fallbackText,
      html: removeBlockToolbars(html)
    };
  }

  const body = button.closest(".message")?.querySelector(".message-body");
  const html = body?.innerHTML ?? renderMarkdown(fallbackText);
  const text = body?.innerText || body?.textContent || fallbackText;
  return { text, html: removeBlockToolbars(html) };
}

async function copyRichMarkupWithLegacyApi(html) {
  const helper = document.createElement("div");
  helper.innerHTML = html;
  helper.setAttribute("contenteditable", "true");
  helper.setAttribute("aria-hidden", "true");
  helper.style.position = "fixed";
  helper.style.top = "0";
  helper.style.left = "-9999px";
  document.body.append(helper);

  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(helper);
  selection?.removeAllRanges();
  selection?.addRange(range);
  try {
    if (!document.execCommand("copy")) {
      throw new Error("Clipboard access is unavailable");
    }
  } finally {
    selection?.removeAllRanges();
    helper.remove();
  }
}

async function copyToClipboard({ text, html }) {
  if (
    navigator.clipboard &&
    typeof navigator.clipboard.write === "function" &&
    typeof ClipboardItem === "function"
  ) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([text], { type: "text/plain" })
        })
      ]);
      return;
    } catch {
      // Fall back to the legacy API when rich clipboard access is unavailable.
    }
  }

  try {
    await copyRichMarkupWithLegacyApi(html);
    return;
  } catch {
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error("Clipboard access is unavailable");
  }
}

async function copyBlock(button, content, noun) {
  try {
    await copyToClipboard(content);
    button.classList.add("copied");
    button.innerHTML = copiedIconMarkup;
    button.title = `${noun} copied`;
    button.setAttribute("aria-label", `${noun} copied`);
    window.setTimeout(() => {
      button.classList.remove("copied");
      button.innerHTML = copyIconMarkup;
      button.title = `Copy ${noun.toLowerCase()}`;
      button.setAttribute("aria-label", `Copy ${noun.toLowerCase()}`);
    }, 1400);
  } catch {
    setStatus(`Could not copy ${noun.toLowerCase()}`);
    button.title = `Could not copy ${noun.toLowerCase()}`;
    button.setAttribute("aria-label", `Could not copy ${noun.toLowerCase()}`);
  }
}

async function copyCodeBlock(button) {
  const code = button.closest(".code-block")?.querySelector("pre code");
  if (!code) {
    return;
  }

  const text = code.textContent ?? "";
  await copyBlock(button, { text, html: `<pre><code>${escapeHtml(text)}</code></pre>` }, "Code");
}

function tableMarkdown(table) {
  const cellText = (cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
  const rows = Array.from(table.rows).map((row) => `| ${Array.from(row.cells).map(cellText).join(" | ")} |`);
  const header = table.rows[0];
  if (header) {
    const delimiters = Array.from(header.cells).map((cell) => tableDelimiter(cell.dataset.align));
    rows.splice(1, 0, `| ${delimiters.join(" | ")} |`);
  }
  return rows.join("\n");
}

async function copyTable(button) {
  const table = button.closest(".markdown-table")?.querySelector("table");
  if (!table) {
    return;
  }

  // Rich targets (including the composer) paste the HTML table; plain-text
  // targets get equivalent Markdown.
  await copyBlock(button, { text: tableMarkdown(table), html: table.outerHTML }, "Table");
}

async function branchConversationFromReply(message, button) {
  const conversation = activeConversation();
  if (!conversation || button.classList.contains("is-busy")) {
    return;
  }
  button.classList.add("is-busy");
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.title = branchCreatingLabel;
  button.setAttribute("aria-label", branchCreatingLabel);
  try {
    await openConversationBranch(conversation, { messageId: message.nativeMessageId });
  } catch (error) {
    showError(error, conversation);
  } finally {
    button.classList.remove("is-busy");
    button.disabled = false;
    button.title = branchLabel;
    button.setAttribute("aria-label", branchLabel);
    button.removeAttribute("aria-busy");
  }
}

async function openConversationBranch(conversation, target, reference = undefined) {
  const result = await api(`/api/sessions/${encodeURIComponent(conversation.sessionId)}/branch`, {
    method: "POST",
    body: JSON.stringify(target)
  });
  upsertSession(result.session);
  const branch = conversationState(result.session.sessionId);
  if (reference) {
    addComposerSelection(reference, branch);
  }
  if (await loadConversation(branch.sessionId)) {
    setStatus("Created a separate conversation", branch);
    if (isActiveConversation(branch)) {
      elements.input.focus();
    }
  }
}

function selectionBranchAnchor(conversation, reference) {
  const index = conversation.messages.findIndex((message) => messageIdentity(message) === reference.sourceKey);
  // An optimistic prompt or a streaming reply can provide a quotation, but only earlier saved messages supply history.
  for (let candidate = index; candidate >= 0; candidate -= 1) {
    const message = conversation.messages[candidate];
    if (message.nativeMessageId && message.completed && (message.role === "user" || message.role === "assistant")) {
      return { messageId: message.nativeMessageId, role: message.role };
    }
  }
  return undefined;
}

async function askSelectionInSeparateConversation() {
  const conversation = activeConversation();
  const reference = pendingMessageSelection?.reference;
  if (!conversation || reference?.sessionId !== conversation.sessionId || elements.askBranchSelection.disabled) {
    return;
  }
  const anchor = selectionBranchAnchor(conversation, reference);
  elements.askBranchSelection.disabled = true;
  try {
    await openConversationBranch(conversation, { selection: { anchor } }, reference);
  } catch (error) {
    showError(error, conversation);
  } finally {
    elements.askBranchSelection.disabled = false;
  }
}

function renderBranchOrigin(conversation) {
  const session = state.sessions.find((item) => item.sessionId === conversation?.sessionId);
  if (!session?.branchOf) {
    return;
  }
  const inherited = session.branchOf.inheritedNanoAiu;
  const hasInherited = Number.isFinite(inherited) && inherited > 0;
  const note = hasInherited ? ` · ${formatAic(inherited)} cr of earlier history not counted here` : "";
  const origin = document.createElement("div");
  origin.className = "branch-origin";
  if (hasInherited) {
    origin.title = `Credits in this branch count from when it was created. The ${formatAic(inherited)} cr used before the reply stays with the original conversation.`;
  }
  const text = document.createElement("span");
  const parent = state.sessions.find((item) => item.sessionId === session.branchOf.sessionId);
  if (parent) {
    const parentTitle = document.createElement("strong");
    parentTitle.textContent = conversationTitleForDisplay(parent);
    text.append("↳ Branched from ", parentTitle, " after this reply", note);
    const link = document.createElement("button");
    link.type = "button";
    link.className = "branch-origin-link";
    link.textContent = "Go to original";
    link.addEventListener("click", () => {
      void loadConversation(parent.sessionId);
    });
    origin.append(text, link);
  } else {
    text.textContent = `↳ Branched from a conversation that was deleted${note}`;
    origin.append(text);
  }
  elements.messages.append(origin);
}

async function copyMessage(message, button) {
  try {
    await copyToClipboard(messageClipboardContent(message, button));
    button.classList.add("copied");
    button.innerHTML = copiedIconMarkup;
    button.title = "Copied";
    button.setAttribute("aria-label", "Copied");
    window.setTimeout(() => {
      button.classList.remove("copied");
      button.innerHTML = copyIconMarkup;
      button.title = "Copy message";
      button.setAttribute("aria-label", "Copy message");
    }, 1400);
  } catch {
    setStatus("Could not copy message");
    button.title = "Could not copy message";
    button.setAttribute("aria-label", "Could not copy message");
  }
}

function nextSyntheticMessageKey(role, conversation = activeConversation() ?? state.composer) {
  conversation.syntheticMessageCounter += 1;
  return `${role}:synthetic:${conversation.syntheticMessageCounter}`;
}

function resetStreamTracking(conversation = activeConversation() ?? state.composer) {
  conversation.renderedSessionUpdates.clear();
  conversation.syntheticMessageCounter = 0;
  conversation.lastStreamRole = null;
  conversation.currentTurnKey = null;
  conversation.currentAssistantMessageKey = null;
  conversation.currentAssistantTurnKey = null;
  conversation.currentToolGroupKey = null;
  conversation.toolGroupCounter = 0;
}

function startUserMessageTurn(key, conversation) {
  conversation.currentToolGroupKey = `tool-group:${key}`;
  conversation.currentTurnKey = key;
  conversation.currentAssistantMessageKey = null;
  conversation.currentAssistantTurnKey = null;
  conversation.lastStreamRole = "user";
}

function streamMessageKey(
  role,
  update,
  conversation = activeConversation() ?? state.composer
) {
  const messageId = update && update.messageId;
  if (typeof messageId === "string" || typeof messageId === "number") {
    const key = `${role}:${messageId}`;
    if (role === "user") {
      startUserMessageTurn(key, conversation);
    } else if (role === "assistant") {
      if (conversation.lastStreamRole !== "assistant") {
        conversation.currentToolGroupKey = null;
      }
      conversation.currentAssistantMessageKey = key;
      conversation.currentAssistantTurnKey = conversation.currentTurnKey;
    }
    conversation.lastStreamRole = role;
    return key;
  }

  if (role === "user") {
    const key = nextSyntheticMessageKey("user", conversation);
    startUserMessageTurn(key, conversation);
    return key;
  }

  if (
    role === "assistant" &&
    conversation.lastStreamRole === "assistant" &&
    conversation.currentAssistantMessageKey &&
    conversation.currentAssistantTurnKey === conversation.currentTurnKey
  ) {
    conversation.lastStreamRole = role;
    return conversation.currentAssistantMessageKey;
  }

  if (role === "assistant") {
    conversation.currentToolGroupKey = null;
  }
  const key = nextSyntheticMessageKey(role, conversation);
  if (role === "assistant") {
    conversation.currentAssistantMessageKey = key;
    conversation.currentAssistantTurnKey = conversation.currentTurnKey;
  }
  conversation.lastStreamRole = role;
  return key;
}

function toolStatusLabel(status) {
  switch (status) {
    case "in_progress":
      return "Running";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "pending":
      return "Queued";
    default:
      return status ? String(status) : "Updated";
  }
}

function toolStatusClass(status) {
  return String(status ?? "updated")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
}

function createToolGroup(toolGroupKey) {
  return {
    role: "tool",
    displayKey: toolGroupKey,
    text: "",
    toolGroupKey,
    toolActivities: [],
    toolActivitiesExpanded: false,
    thinkingText: "",
    thinkingExpanded: false
  };
}

function thinkingTextOverlap(older, newer) {
  const length = Math.min(older.length, newer.length);
  if (length === 0) {
    return 0;
  }
  // Match a suffix to a prefix in linear time, including long repeated text.
  const prefix = newer.slice(0, length);
  const fallback = new Uint32Array(length);
  for (let index = 1, matched = 0; index < length; index += 1) {
    while (matched > 0 && prefix[index] !== prefix[matched]) {
      matched = fallback[matched - 1];
    }
    if (prefix[index] === prefix[matched]) {
      matched += 1;
    }
    fallback[index] = matched;
  }
  let matched = 0;
  for (let index = older.length - length; index < older.length; index += 1) {
    while (matched > 0 && older[index] !== prefix[matched]) {
      matched = fallback[matched - 1];
    }
    if (older[index] === prefix[matched]) {
      matched += 1;
    }
  }
  return matched;
}

function mergeThinkingText(older, newer) {
  if (!older) {
    return newer;
  }
  if (!newer || older.includes(newer)) {
    return older;
  }
  if (newer.includes(older)) {
    return newer;
  }
  const overlap = thinkingTextOverlap(older, newer);
  return overlap > 0 ? `${older}${newer.slice(overlap)}` : `${older}\n\n${newer}`;
}

function mergeToolGroupContents(older, newer, target) {
  const olderThinking = typeof older.thinkingText === "string" ? older.thinkingText : "";
  const newerThinking = typeof newer.thinkingText === "string" ? newer.thinkingText : "";
  target.thinkingText = mergeThinkingText(olderThinking, newerThinking);

  const activities = [];
  const activitiesById = new Map();
  const mergeActivities = (source, isNewer) => {
    for (const activity of Array.isArray(source.toolActivities) ? source.toolActivities : []) {
      const existing = activitiesById.get(activity.id);
      if (!existing) {
        const copy = { ...activity };
        activities.push(copy);
        activitiesById.set(copy.id, copy);
        continue;
      }
      if (!isNewer) {
        continue;
      }
      if (
        typeof activity.title === "string" &&
        activity.title.length > 0 &&
        (activity.title !== "Copilot tool" || existing.title === "Copilot tool")
      ) {
        existing.title = activity.title;
      }
      if (typeof activity.status === "string" && activity.status.length > 0) {
        existing.status = activity.status;
      }
      if (typeof activity.detail === "string" && activity.detail.length > 0) {
        existing.detail = activity.detail;
      }
    }
  };
  mergeActivities(older, false);
  mergeActivities(newer, true);
  target.toolActivities = activities;
  target.thinkingExpanded = older.thinkingExpanded === true || newer.thinkingExpanded === true;
  target.toolActivitiesExpanded =
    older.toolActivitiesExpanded === true || newer.toolActivitiesExpanded === true;
  target.acpThinking = older.acpThinking === true || newer.acpThinking === true;
  target.lastPart = newer.lastPart ?? older.lastPart;
}

// Page boundaries can split one uninterrupted Thinking panel into adjacent tool groups.
function mergeAdjacentToolGroups(messages, conversation) {
  for (let index = 0; index < messages.length - 1;) {
    const older = messages[index];
    const newer = messages[index + 1];
    if (older?.role !== "tool" || newer?.role !== "tool") {
      index += 1;
      continue;
    }
    mergeToolGroupContents(older, newer, older);
    if (conversation.currentToolGroupKey === newer.toolGroupKey) {
      conversation.currentToolGroupKey = older.toolGroupKey;
    }
    messages.splice(index + 1, 1);
  }
}

function ensureToolGroup(conversation = activeConversation() ?? state.composer) {
  conversation.lastStreamRole = "tool";
  let group = conversation.currentToolGroupKey
    ? conversation.messages.find((message) => (
      message.role === "tool" &&
      message.toolGroupKey === conversation.currentToolGroupKey
    ))
    : null;
  if (group) {
    return group;
  }

  // Thinking and tool activity with no visible message in between stay in one panel.
  const previous = conversation.messages.at(-1);
  if (previous?.role === "tool") {
    conversation.currentToolGroupKey = previous.toolGroupKey;
    previous.lastPart = null;
    return previous;
  }

  if (!conversation.currentToolGroupKey) {
    conversation.toolGroupCounter += 1;
    conversation.currentToolGroupKey = `tool-group:orphan:${conversation.toolGroupCounter}`;
  }
  group = createToolGroup(conversation.currentToolGroupKey);
  conversation.messages.push(group);
  return group;
}

function updateContentText(update) {
  const content = contentText(update.content);
  if (content.length > 0) {
    return content;
  }
  return typeof update.text === "string" ? update.text : "";
}

function appendThinkingText(group, text) {
  const separator = group.thinkingText && group.lastPart !== "thinking" ? "\n\n" : "";
  group.thinkingText = `${group.thinkingText ?? ""}${separator}${text}`;
  group.lastPart = "thinking";
}

function upsertThinking(update, conversation = activeConversation() ?? state.composer) {
  const thought = updateContentText(update);
  if (thought.length === 0) {
    return;
  }
  const group = ensureToolGroup(conversation);
  appendThinkingText(group, thought);
  group.acpThinking = true;
  scheduleMessagesRender(conversation, group);
}

// ACP plan updates carry the complete plan, so each turn keeps one plan message and replaces it.
function upsertPlan(update, conversation = activeConversation() ?? state.composer) {
  const entries = normalizePlanEntries(update.entries);
  const key = `plan:${conversation.currentTurnKey ?? "session"}`;
  const index = conversation.messageKeys.get(key);
  let message = Number.isInteger(index) ? conversation.messages[index] : null;
  if (!message) {
    if (entries.length === 0) {
      return;
    }
    addMessage("system", planSummaryText(entries), key, [], conversation);
    message = conversation.messages[conversation.messageKeys.get(key)];
  }
  message.plan = entries;
  message.text = planSummaryText(entries);
  scheduleMessagesRender(conversation, message);
}

function upsertToolActivity(update, conversation = activeConversation() ?? state.composer) {
  const toolCallId = typeof update.toolCallId === "string" ||
    typeof update.toolCallId === "number"
    ? String(update.toolCallId)
    : null;
  let group = null;
  if (toolCallId !== null) {
    for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
      const message = conversation.messages[index];
      if (message.role === "user") {
        break;
      }
      if (message.role === "tool" && message.toolActivities.some((item) => item.id === toolCallId)) {
        group = message;
        break;
      }
    }
  }
  group ??= ensureToolGroup(conversation);
  const activityId = toolCallId ?? `anonymous-${group.toolActivities.length + 1}`;
  let activity = group.toolActivities.find((item) => item.id === activityId);
  if (!activity) {
    activity = {
      id: activityId,
      title: "Copilot tool",
      status: "pending",
      detail: ""
    };
    group.toolActivities.push(activity);
  }

  if (typeof update.title === "string" && update.title.length > 0) {
    activity.title = update.title;
  } else if (typeof update.name === "string" && update.name.length > 0) {
    activity.title = update.name;
  }
  if (typeof update.status === "string" && update.status.length > 0) {
    activity.status = update.status;
  }
  const detail = updateContentText(update).trim();
  if (detail.length > 0) {
    activity.detail = detail;
  }
  group.lastPart = "tool";
  scheduleMessagesRender(conversation, group);
}

const renderedThinkingText = new WeakMap();

function updateScrollableContent(element, update) {
  const previousScrollTop = element.scrollTop;
  const previousScrollLeft = element.scrollLeft;
  const stickToBottom = element.clientHeight > 0 &&
    element.scrollHeight - previousScrollTop - element.clientHeight <= 8;
  update();
  element.scrollLeft = previousScrollLeft;
  element.scrollTop = stickToBottom ? element.scrollHeight : previousScrollTop;
}

function toolActivitySummary(activities, activeCount) {
  const latest = activities.findLast((activity) => (
    activity.status === "pending" || activity.status === "in_progress"
  )) ?? activities.at(-1);
  const title = typeof latest.title === "string" && latest.title.length > 0 ? latest.title : "Tool call";
  const others = activities.length - 1;
  const text = others > 0
    ? `${title} and ${others} other tool call${others === 1 ? "" : "s"}`
    : title;
  return activeCount > 0 ? `${text} · In progress` : text;
}

function renderToolActivities(body, message) {
  const activities = Array.isArray(message.toolActivities) ? message.toolActivities : [];
  const thinkingText = typeof message.thinkingText === "string"
    ? message.thinkingText
    : "";
  if (
    !body.querySelector(".thinking-content, .tool-activity-panel") &&
    (thinkingText.length > 0 || activities.length > 0)
  ) {
    body.replaceChildren();
  }

  let thinking = body.querySelector(".thinking-content");
  if (thinkingText.length > 0) {
    if (!thinking) {
      thinking = document.createElement("details");
      thinking.className = "thinking-content";
      thinking.open = message.thinkingExpanded === true;
      const thinkingSummary = document.createElement("summary");
      thinkingSummary.textContent = "Reasoning";
      const thinkingBody = document.createElement("div");
      thinkingBody.className = "thinking-content-text";
      thinking.append(thinkingSummary, thinkingBody);
      thinking.addEventListener("toggle", () => {
        message.thinkingExpanded = thinking.open;
      });
      const activityPanel = body.querySelector(".tool-activity-panel");
      body.insertBefore(thinking, activityPanel);
    }
    const thinkingBody = thinking.querySelector(".thinking-content-text");
    if (
      thinkingBody &&
      renderedThinkingText.get(thinkingBody) !== thinkingText
    ) {
      updateScrollableContent(thinkingBody, () => {
        thinkingBody.innerHTML = renderMarkdown(thinkingText);
      });
      renderedThinkingText.set(thinkingBody, thinkingText);
    }
  } else {
    thinking?.remove();
  }

  let activityPanel = body.querySelector(".tool-activity-panel");
  if (activities.length > 0) {
    if (!activityPanel) {
      activityPanel = document.createElement("details");
      activityPanel.className = "tool-activity-panel";
      activityPanel.open = message.toolActivitiesExpanded === true;
      const summary = document.createElement("summary");
      const list = document.createElement("ul");
      list.className = "tool-activity-list";
      activityPanel.append(summary, list);
      activityPanel.addEventListener("toggle", () => {
        message.toolActivitiesExpanded = activityPanel.open;
      });
      body.append(activityPanel);
    }

    const activeCount = activities.filter((activity) => (
      activity.status === "pending" || activity.status === "in_progress"
    )).length;
    const summary = activityPanel.querySelector("summary");
    const summaryText = toolActivitySummary(activities, activeCount);
    if (summary.textContent !== summaryText) {
      const text = document.createElement("span");
      text.className = "tool-activity-summary-text";
      text.textContent = summaryText;
      summary.replaceChildren(text);
      summary.title = summaryText;
    }

    const list = activityPanel.querySelector(".tool-activity-list");
    updateScrollableContent(list, () => {
      const existingItems = new Map(
        Array.from(list.children).map((item) => [item.dataset.activityId, item])
      );
      activities.forEach((activity, index) => {
        let item = existingItems.get(activity.id);
        if (!item) {
          item = document.createElement("li");
          item.dataset.activityId = activity.id;
          const status = document.createElement("span");
          status.className = "tool-activity-status";
          const title = document.createElement("span");
          title.className = "tool-activity-title";
          item.append(status, title);
        }
        const itemClass = `tool-activity-item tool-status-${toolStatusClass(activity.status)}`;
        if (item.className !== itemClass) {
          item.className = itemClass;
        }
        const status = item.querySelector(".tool-activity-status");
        const statusText = toolStatusLabel(activity.status);
        if (status.textContent !== statusText) {
          status.textContent = statusText;
        }
        const title = item.querySelector(".tool-activity-title");
        if (title.textContent !== activity.title) {
          title.textContent = activity.title;
        }

        let detail = item.querySelector(".tool-activity-detail");
        if (typeof activity.detail === "string" && activity.detail.length > 0) {
          if (!detail) {
            detail = document.createElement("span");
            detail.className = "tool-activity-detail";
            item.append(detail);
          }
          if (detail.textContent !== activity.detail) {
            updateScrollableContent(detail, () => {
              detail.textContent = activity.detail;
            });
          }
        } else {
          detail?.remove();
        }

        const currentItem = list.children[index];
        if (currentItem !== item) {
          list.insertBefore(item, currentItem ?? null);
        }
        existingItems.delete(activity.id);
      });
      for (const item of existingItems.values()) {
        item.remove();
      }
    });
  } else {
    activityPanel?.remove();
  }

  if (!body.querySelector(".thinking-content, .tool-activity-panel")) {
    body.textContent = "Copilot is working...";
  }
}

function renderMessageBody(body, message) {
  if (message.role === "tool") {
    renderToolActivities(body, message);
    return;
  }

  body.replaceChildren();
  if (Array.isArray(message.plan)) {
    renderPlanEntries(body, message.plan);
  } else if (message.role === "assistant") {
    body.innerHTML = renderMarkdown(message.text);
  } else {
    if (message.text) {
      const text = document.createElement("div");
      text.className = "message-text";
      if (message.role === "user") {
        text.innerHTML = renderMarkdown(message.text);
      } else {
        text.textContent = message.text;
      }
      if (text.hasChildNodes()) {
        body.append(text);
      }
    }
    renderMessageAttachments(body, message.attachments);
  }
}

const planStatusLabels = {
  pending: "Pending",
  in_progress: "In progress",
  completed: "Completed"
};
const planStatusMarkers = { pending: "○", in_progress: "◐", completed: "✓" };

function normalizePlanEntries(entries) {
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries
    .filter((entry) => typeof entry?.content === "string" && entry.content.trim())
    .map((entry) => ({
      content: entry.content.trim(),
      status: Object.hasOwn(planStatusLabels, entry.status) ? entry.status : "pending"
    }));
}

function planSummaryText(entries) {
  if (entries.length === 0) {
    return "Plan cleared.";
  }
  const completed = entries.filter((entry) => entry.status === "completed").length;
  return `${completed} of ${entries.length} ${entries.length === 1 ? "task" : "tasks"} completed`;
}

function renderPlanEntries(body, entries) {
  const summary = document.createElement("div");
  summary.className = "plan-summary";
  summary.textContent = planSummaryText(entries);
  body.append(summary);
  if (entries.length === 0) {
    return;
  }
  const list = document.createElement("ol");
  list.className = "plan-entries";
  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = `plan-entry plan-status-${entry.status}`;
    const marker = document.createElement("span");
    marker.className = "plan-entry-marker";
    marker.textContent = planStatusMarkers[entry.status];
    marker.title = planStatusLabels[entry.status];
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", planStatusLabels[entry.status]);
    const content = document.createElement("span");
    content.className = "plan-entry-content";
    content.textContent = entry.content;
    item.append(marker, content);
    list.append(item);
  }
  body.append(list);
}

// Chat-style labels: "10:03", "Yesterday, 10:03", "Mon 10:03", "Oct 27, 10:03", "Oct 27, 2025, 10:03".
function formatMessageTimestamp(date, now = new Date()) {
  const time = { hour: "numeric", minute: "2-digit" };
  const startOfDay = (value) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const daysAgo = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (daysAgo === 0) {
    return date.toLocaleTimeString(undefined, time);
  }
  if (daysAgo === 1) {
    return `Yesterday, ${date.toLocaleTimeString(undefined, time)}`;
  }
  if (daysAgo > 1 && daysAgo < 7) {
    return date.toLocaleString(undefined, { weekday: "short", ...time });
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    ...time
  });
}

function renderMessageTimestamp(article, message) {
  let timestamp = article.querySelector("time.message-timestamp");
  const date = (message.role === "assistant" || message.role === "user") &&
    message.completed === true &&
    typeof message.timestamp === "string"
    ? new Date(message.timestamp)
    : null;
  if (!date || !Number.isFinite(date.getTime())) {
    timestamp?.remove();
    return;
  }
  if (!timestamp) {
    timestamp = document.createElement("time");
    timestamp.className = "message-timestamp";
  }
  timestamp.dateTime = date.toISOString();
  timestamp.textContent = formatMessageTimestamp(date);
  timestamp.title = date.toLocaleString(undefined, {
    dateStyle: "full",
    timeStyle: "long"
  });
  article.querySelector(".message-body")?.after(timestamp);
}

let messagesRenderScheduled = false;
const pendingMessageUpdates = new Map();

function scheduleMessagesRender(conversation = activeConversation(), message = null) {
  if (!isActiveConversation(conversation)) {
    return;
  }
  let pending = pendingMessageUpdates.get(conversation);
  if (!pending) {
    pending = { fullRender: false, messages: new Set() };
    pendingMessageUpdates.set(conversation, pending);
  }
  if (message) {
    pending.messages.add(message);
  } else {
    pending.fullRender = true;
  }
  if (!messagesRenderScheduled) {
    messagesRenderScheduled = true;
    const render = () => {
      messagesRenderScheduled = false;
      const updates = Array.from(pendingMessageUpdates.entries());
      pendingMessageUpdates.clear();
      for (const [targetConversation, update] of updates) {
        if (!isActiveConversation(targetConversation)) {
          continue;
        }
        if (
          update.fullRender ||
          !updateMessagesInPlace(targetConversation, update.messages)
        ) {
          renderMessages(targetConversation);
        }
      }
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(render);
    } else {
      window.setTimeout(render, 0);
    }
  }
}

let filePreviewRequestSequence = 0;
let filePreviewObjectUrl = null;
let filePreviewTextView = null;
let filePreviewEditSession = null;

function revokeFilePreviewObjectUrl() {
  if (filePreviewObjectUrl) {
    URL.revokeObjectURL(filePreviewObjectUrl);
    filePreviewObjectUrl = null;
  }
}

function clearFilePreviewTextView() {
  filePreviewTextView = null;
  filePreviewEditSession = null;
  renderFilePreviewToolbar();
}

function renderFilePreviewToolbar() {
  const view = filePreviewTextView;
  const session = filePreviewEditSession;
  const showToggle = Boolean(view?.markdown) && !session;
  elements.filePreviewViewToggle.hidden = !showToggle;
  elements.filePreviewToolbar.hidden = !view || (!showToggle && !view.editable);
  elements.filePreviewEdit.hidden = !view?.editable || Boolean(session);
  elements.filePreviewSave.hidden = !session;
  elements.filePreviewCancel.hidden = !session;
  elements.filePreviewSave.disabled = !session || session.saving || !filePreviewEditDirty();
  elements.filePreviewCancel.disabled = !session || session.saving;
}

function resetFilePreviewContent() {
  filePreviewRequestSequence += 1;
  revokeFilePreviewObjectUrl();
  clearFilePreviewTextView();
  elements.imagePreviewImage.removeAttribute("src");
  elements.imagePreviewImage.alt = "";
  elements.imagePreviewImage.hidden = false;
  elements.filePreviewTitle.textContent = "";
  elements.filePreviewTitle.hidden = true;
  elements.filePreviewContent.replaceChildren();
  elements.filePreviewContent.hidden = true;
}

function showFilePreviewDialog() {
  if (elements.imagePreviewDialog.open) {
    return;
  }
  if (typeof elements.imagePreviewDialog.showModal === "function") {
    elements.imagePreviewDialog.showModal();
  } else {
    elements.imagePreviewDialog.setAttribute("open", "");
  }
}

function openImagePreview(source, alt) {
  filePreviewRequestSequence += 1;
  revokeFilePreviewObjectUrl();
  clearFilePreviewTextView();
  elements.filePreviewTitle.textContent = alt;
  elements.filePreviewTitle.hidden = !alt;
  elements.filePreviewContent.replaceChildren();
  elements.filePreviewContent.hidden = true;
  elements.imagePreviewImage.hidden = false;
  elements.imagePreviewImage.src = source;
  elements.imagePreviewImage.alt = alt;
  showFilePreviewDialog();
}

function previewBlob(data, mimeType) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

function filePreviewDownloadLink(name, objectUrl) {
  const link = document.createElement("a");
  link.className = "file-preview-download";
  link.href = objectUrl;
  link.download = name;
  link.textContent = `Download ${name}`;
  return link;
}

const filePreviewLanguageByExtension = new Map([
  ["js", "javascript"], ["jsx", "javascript"], ["mjs", "javascript"], ["cjs", "javascript"],
  ["ts", "javascript"], ["tsx", "javascript"], ["java", "java"],
  ["css", "css"], ["scss", "css"], ["sass", "css"], ["less", "css"],
  ["py", "python"], ["pyw", "python"], ["sh", "shell"], ["bash", "shell"], ["zsh", "shell"],
  ["rb", "ruby"], ["yml", "yaml"], ["yaml", "yaml"], ["sql", "sql"],
  ["html", "html"], ["htm", "html"], ["xml", "html"], ["svg", "html"]
]);

const filePreviewKeywordSets = new Map([
  ["javascript", new Set(
    "as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield".split(" ")
  )],
  ["java", new Set(
    "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public record return short static strictfp super switch synchronized this throw throws transient try var void volatile while".split(" ")
  )],
  ["css", new Set(
    "auto block bold center currentcolor flex grid important inherit initial inline none normal revert revert-layer unset".split(" ")
  )],
  ["python", new Set(
    "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(" ")
  )],
  ["shell", new Set(
    "case do done elif else esac fi for function if in select then time until while".split(" ")
  )],
  ["ruby", new Set(
    "alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield".split(" ")
  )],
  ["sql", new Set(
    "all alter and as asc begin by case commit create cross database default delete desc distinct drop else end except exists fetch from full grant group having in index inner insert intersect into is join left limit not null offset on or order outer primary references right rollback select set table then true union unique update using values view when where with".split(" ")
  )],
  ["generic", new Set(
    "abstract async await break case catch class const continue def else enum export extends false final finally for function if implements import in interface let new null package private protected public return static struct super switch this throw true try type var void while yield".split(" ")
  )]
]);

const filePreviewHashCommentLanguages = new Set(["python", "shell", "ruby", "yaml"]);
const filePreviewSlashLineCommentLanguages = new Set(["javascript", "java", "generic"]);
const filePreviewBlockCommentLanguages = new Set(["javascript", "java", "css", "generic", "sql"]);

function filePreviewLanguage(name) {
  const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return extension ? filePreviewLanguageByExtension.get(extension) ?? "generic" : "generic";
}

function filePreviewStringEnd(source, start, language) {
  const quote = source[start];
  const delimiterLength = language === "python" && source.startsWith(quote.repeat(3), start) ? 3 : 1;
  const delimiter = quote.repeat(delimiterLength);
  let index = start + delimiterLength;
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2;
    } else if (source.startsWith(delimiter, index)) {
      return index + delimiterLength;
    } else {
      index += 1;
    }
  }
  return source.length;
}

function filePreviewNextNonWhitespace(source, index) {
  while (index < source.length && /\s/.test(source[index])) {
    index += 1;
  }
  return source[index] ?? "";
}

function filePreviewPreviousNonWhitespace(source, index) {
  index -= 1;
  while (index >= 0 && /\s/.test(source[index])) {
    index -= 1;
  }
  return source[index] ?? "";
}

function appendFilePreviewToken(fragment, source, start, end, tokenType) {
  if (start === end) {
    return;
  }
  const value = source.slice(start, end);
  if (!tokenType) {
    fragment.append(document.createTextNode(value));
    return;
  }
  const token = document.createElement("span");
  token.className = `file-preview-token-${tokenType}`;
  token.textContent = value;
  fragment.append(token);
}

function appendFilePreviewLineNumbers(element, normalizedSource) {
  const lineCount = normalizedSource.split("\n").length;
  element.textContent = Array.from({ length: lineCount }, (_, index) => index + 1).join("\n");
}

function createHighlightedFilePreview(name, rawSource) {
  const source = rawSource.replace(/\r\n?/g, "\n");
  const language = filePreviewLanguage(name);
  const keywords = filePreviewKeywordSets.get(language) ?? filePreviewKeywordSets.get("generic");
  const identifierPattern = language === "css"
    ? /(?:--|-)?[A-Za-z_][A-Za-z0-9_-]*/y
    : /[A-Za-z_$][A-Za-z0-9_$]*/y;
  const numberPattern = /(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[bB][01](?:_?[01])*|0[oO][0-7](?:_?[0-7])*|(?:\d(?:_?\d)*(?:\.\d(?:_?\d)*)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?n?)/y;
  const operatorPattern = /(?:===|!==|=>|==|!=|<=|>=|\+\+|--|\+=|-=|\*=|\/=|&&|\|\||\?\?|\?\.|\*\*|\.\.\.|[=+\-*\/%&|!<>^~?:])/y;
  const cssAtRulePattern = /@[A-Za-z_-][A-Za-z0-9_-]*/y;
  const cssHexPattern = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![A-Za-z0-9_-])/iy;
  const cssSelectorPattern = /[.#][A-Za-z_][A-Za-z0-9_-]*/y;
  const htmlTagPattern = /<\/?[A-Za-z][A-Za-z0-9:-]*/y;
  const fragment = document.createDocumentFragment();
  const code = document.createElement("code");
  code.className = `file-preview-code language-${language}`;
  let index = 0;
  let plainTextStart = 0;

  const matchAt = (pattern) => {
    pattern.lastIndex = index;
    return pattern.exec(source);
  };
  const addToken = (end, tokenType) => {
    appendFilePreviewToken(fragment, source, plainTextStart, index, null);
    appendFilePreviewToken(fragment, source, index, end, tokenType);
    index = end;
    plainTextStart = end;
  };

  while (index < source.length) {
    let tokenEnd = index;
    let tokenType;
    if (language === "html" && source.startsWith("<!--", index)) {
      const end = source.indexOf("-->", index + 4);
      tokenEnd = end < 0 ? source.length : end + 3;
      tokenType = "comment";
    } else if (
      filePreviewBlockCommentLanguages.has(language) &&
      source.startsWith("/*", index)
    ) {
      const end = source.indexOf("*/", index + 2);
      tokenEnd = end < 0 ? source.length : end + 2;
      tokenType = "comment";
    } else if (
      filePreviewSlashLineCommentLanguages.has(language) &&
      source.startsWith("//", index)
    ) {
      const end = source.indexOf("\n", index + 2);
      tokenEnd = end < 0 ? source.length : end;
      tokenType = "comment";
    } else if (language === "sql" && source.startsWith("--", index)) {
      const end = source.indexOf("\n", index + 2);
      tokenEnd = end < 0 ? source.length : end;
      tokenType = "comment";
    } else if (filePreviewHashCommentLanguages.has(language) && source[index] === "#") {
      const end = source.indexOf("\n", index + 1);
      tokenEnd = end < 0 ? source.length : end;
      tokenType = "comment";
    } else if (["'", "\"", "`"].includes(source[index])) {
      tokenEnd = filePreviewStringEnd(source, index, language);
      tokenType = "string";
    } else if (language === "css" && source[index] === "@") {
      const match = matchAt(cssAtRulePattern);
      if (match) {
        tokenEnd = match.index + match[0].length;
        tokenType = "keyword";
      }
    } else if (language === "css" && source[index] === "#") {
      const color = matchAt(cssHexPattern);
      const selector = color ? null : matchAt(cssSelectorPattern);
      const match = color ?? selector;
      if (match) {
        tokenEnd = match.index + match[0].length;
        tokenType = color ? "number" : "selector";
      }
    } else if (language === "css" && source[index] === ".") {
      const match = matchAt(cssSelectorPattern);
      if (match && match[0].length > 1) {
        tokenEnd = match.index + match[0].length;
        tokenType = "selector";
      }
    } else if (language === "html" && source[index] === "<") {
      const match = matchAt(htmlTagPattern);
      if (match) {
        tokenEnd = match.index + match[0].length;
        tokenType = "tag";
      }
    }

    if (tokenEnd === index) {
      const identifier = matchAt(identifierPattern);
      if (identifier) {
        const word = identifier[0];
        const end = index + word.length;
        const next = filePreviewNextNonWhitespace(source, end);
        const previous = filePreviewPreviousNonWhitespace(source, index);
        const lowerWord = word.toLowerCase();
        if (/^(?:true|false|null|undefined|nan|infinity|none|nil)$/.test(lowerWord)) {
          tokenType = "literal";
        } else if (
          keywords?.has(word) ||
          ((language === "css" || language === "sql") && keywords?.has(lowerWord))
        ) {
          tokenType = "keyword";
        } else if (
          language === "css" &&
          next === ":" &&
          previous !== ":" &&
          previous !== "." &&
          previous !== "#"
        ) {
          tokenType = "property";
        } else if (
          (language === "java" || language === "generic") &&
          /^[A-Z]/.test(word)
        ) {
          tokenType = "type";
        } else if (next === "(") {
          tokenType = "function";
        }
        tokenEnd = end;
      } else {
        const number = matchAt(numberPattern);
        if (number) {
          tokenEnd = index + number[0].length;
          tokenType = "number";
        } else if (language === "css" && source[index] === ".") {
          const selector = matchAt(cssSelectorPattern);
          if (selector && selector[0].length > 1) {
            tokenEnd = index + selector[0].length;
            tokenType = "selector";
          }
        }
      }
    }

    if (tokenEnd === index) {
      const operator = matchAt(operatorPattern);
      if (operator) {
        tokenEnd = index + operator[0].length;
        tokenType = "operator";
      }
    }

    if (tokenEnd > index) {
      addToken(tokenEnd, tokenType);
    } else {
      index += 1;
    }
  }

  appendFilePreviewToken(fragment, source, plainTextStart, source.length, null);
  code.append(fragment);
  const lineNumbers = document.createElement("span");
  lineNumbers.className = "file-preview-line-numbers";
  lineNumbers.setAttribute("aria-hidden", "true");
  appendFilePreviewLineNumbers(lineNumbers, source);
  const preview = document.createElement("pre");
  preview.className = "file-preview-text";
  preview.append(lineNumbers, code);
  return preview;
}

function createMarkdownFilePreview(text) {
  const markdown = document.createElement("div");
  markdown.className = "file-preview-markdown message-body";
  markdown.innerHTML = renderMarkdown(text);
  return markdown;
}

function highlightFilePreviewLines(preview, { start, end }, text) {
  const lineCount = text.replace(/\r\n?/g, "\n").split("\n").length;
  if (start > lineCount) {
    return;
  }
  const lastLine = Math.min(end, lineCount);
  const style = getComputedStyle(preview);
  const lineHeight = parseFloat(style.lineHeight);
  const highlight = document.createElement("div");
  highlight.className = "file-preview-line-highlight";
  highlight.dataset.lineStart = String(start);
  highlight.dataset.lineEnd = String(lastLine);
  highlight.style.top = `${parseFloat(style.paddingTop) + (start - 1) * lineHeight}px`;
  highlight.style.height = `${(lastLine - start + 1) * lineHeight}px`;
  highlight.style.width = `${preview.scrollWidth}px`;
  preview.append(highlight);
  highlight.scrollIntoView({ block: "center", inline: "nearest" });
}

function setFilePreviewViewMode(mode) {
  const view = filePreviewTextView;
  if (!view) {
    return;
  }
  const formatted = view.markdown && mode === "formatted";
  view.mode = formatted ? "formatted" : "raw";
  elements.filePreviewFormatted.setAttribute("aria-pressed", String(formatted));
  elements.filePreviewRaw.setAttribute("aria-pressed", String(!formatted));
  if (formatted) {
    elements.filePreviewContent.replaceChildren(createMarkdownFilePreview(view.text));
    return;
  }
  const preview = createHighlightedFilePreview(view.name, view.text);
  elements.filePreviewContent.replaceChildren(preview);
  if (view.lineRange) {
    highlightFilePreviewLines(preview, view.lineRange, view.text);
  }
}

function showTextFilePreview(name, text, lineRange, editable = null, mode = null) {
  const markdown = /\.md$/i.test(name);
  filePreviewTextView = { name, text, lineRange, markdown, editable };
  renderFilePreviewToolbar();
  setFilePreviewViewMode(mode ?? (markdown && !lineRange ? "formatted" : "raw"));
}

function filePreviewEditDirty() {
  return filePreviewEditSession !== null &&
    filePreviewEditSession.textarea.value !== filePreviewEditSession.baseline;
}

// Returns false when the user keeps the unsaved edits open.
function confirmDiscardFilePreviewEdits() {
  return !filePreviewEditDirty() || window.confirm("Discard unsaved changes to this file?");
}

function startFilePreviewEdit() {
  const view = filePreviewTextView;
  if (!view?.editable || filePreviewEditSession) {
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.className = "file-preview-editor";
  textarea.setAttribute("aria-label", `Edit ${view.name}`);
  textarea.spellcheck = false;
  textarea.wrap = "off";
  textarea.value = view.text;
  const error = document.createElement("p");
  error.className = "file-preview-edit-error";
  error.setAttribute("role", "alert");
  error.hidden = true;
  filePreviewEditSession = { textarea, error, baseline: textarea.value, saving: false };
  textarea.addEventListener("input", renderFilePreviewToolbar);
  elements.filePreviewContent.replaceChildren(textarea, error);
  renderFilePreviewToolbar();
  textarea.focus();
}

async function saveFilePreviewEdit() {
  const session = filePreviewEditSession;
  const view = filePreviewTextView;
  if (!session || !view?.editable || session.saving || !filePreviewEditDirty()) {
    return;
  }
  const requestSequence = filePreviewRequestSequence;
  session.saving = true;
  session.error.hidden = true;
  renderFilePreviewToolbar();
  try {
    const saved = await api(localFilePreviewRoute, {
      method: "PUT",
      body: JSON.stringify({
        path: view.editable.reference,
        content: session.textarea.value,
        version: view.editable.version
      })
    });
    if (requestSequence !== filePreviewRequestSequence || filePreviewEditSession !== session) {
      return;
    }
    if (typeof saved?.name !== "string" || typeof saved.text !== "string" || typeof saved.version !== "string") {
      throw new Error("The server returned an invalid file preview");
    }
    filePreviewEditSession = null;
    showTextFilePreview(
      saved.name,
      saved.text,
      view.lineRange,
      { reference: view.editable.reference, version: saved.version },
      view.mode
    );
    elements.filePreviewEdit.focus();
    changesPanel?.notifyFileSaved();
  } catch (error) {
    if (requestSequence !== filePreviewRequestSequence || filePreviewEditSession !== session) {
      return;
    }
    session.saving = false;
    session.error.textContent = `Not saved: ${error instanceof Error ? error.message : String(error)}`;
    session.error.hidden = false;
    renderFilePreviewToolbar();
  }
}

function cancelFilePreviewEdit() {
  const session = filePreviewEditSession;
  const view = filePreviewTextView;
  if (!session || session.saving || !confirmDiscardFilePreviewEdits()) {
    return;
  }
  filePreviewEditSession = null;
  showTextFilePreview(view.name, view.text, view.lineRange, view.editable, view.mode);
  elements.filePreviewEdit.focus();
}

async function openLocalFilePreview(url, fallbackName, { edit = false } = {}) {
  const requestSequence = ++filePreviewRequestSequence;
  const lineRange = previewLineRangeFromUrl(url);
  revokeFilePreviewObjectUrl();
  clearFilePreviewTextView();
  elements.imagePreviewImage.removeAttribute("src");
  elements.imagePreviewImage.alt = "";
  elements.imagePreviewImage.hidden = true;
  elements.filePreviewTitle.textContent = fallbackName || "File preview";
  elements.filePreviewTitle.hidden = false;
  elements.filePreviewContent.hidden = false;
  const loading = document.createElement("p");
  loading.className = "file-preview-status";
  loading.textContent = "Loading preview...";
  elements.filePreviewContent.replaceChildren(loading);
  showFilePreviewDialog();

  try {
    const preview = await api(url);
    if (requestSequence !== filePreviewRequestSequence || !elements.imagePreviewDialog.open) {
      return;
    }
    if (
      !preview ||
      typeof preview.name !== "string" ||
      typeof preview.mimeType !== "string"
    ) {
      throw new Error("The server returned an invalid file preview");
    }

    elements.filePreviewTitle.textContent = preview.name;
    if (typeof preview.text === "string") {
      const reference = new URL(url, window.location.origin).searchParams.get("path") ?? "";
      const editable = typeof preview.version === "string" && reference !== ""
        ? { reference, version: preview.version }
        : null;
      showTextFilePreview(preview.name, preview.text, lineRange, editable);
      if (edit) {
        startFilePreviewEdit();
      }
      return;
    }
    if (typeof preview.data !== "string") {
      throw new Error("The file preview did not contain readable content");
    }

    const blob = previewBlob(preview.data, preview.mimeType);
    filePreviewObjectUrl = URL.createObjectURL(blob);
    if (preview.mimeType.startsWith("image/")) {
      elements.filePreviewContent.replaceChildren();
      elements.filePreviewContent.hidden = true;
      elements.imagePreviewImage.src = filePreviewObjectUrl;
      elements.imagePreviewImage.alt = preview.name;
      elements.imagePreviewImage.hidden = false;
      return;
    }

    const downloadLink = filePreviewDownloadLink(preview.name, filePreviewObjectUrl);
    if (preview.mimeType === "application/pdf") {
      const frame = document.createElement("iframe");
      frame.className = "file-preview-frame";
      frame.title = `Preview ${preview.name}`;
      frame.src = filePreviewObjectUrl;
      elements.filePreviewContent.replaceChildren(frame, downloadLink);
      return;
    }

    const unavailable = document.createElement("div");
    unavailable.className = "file-preview-unavailable";
    const message = document.createElement("p");
    message.textContent = `This file type cannot be previewed: ${preview.mimeType}`;
    unavailable.append(message, downloadLink);
    elements.filePreviewContent.replaceChildren(unavailable);
  } catch (error) {
    if (requestSequence !== filePreviewRequestSequence || !elements.imagePreviewDialog.open) {
      return;
    }
    const message = document.createElement("p");
    message.className = "file-preview-status";
    message.textContent = `Unable to preview ${fallbackName || "file"}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    elements.filePreviewContent.replaceChildren(message);
  }
}

function closeImagePreview() {
  if (!confirmDiscardFilePreviewEdits()) {
    return;
  }
  if (elements.imagePreviewDialog.open && typeof elements.imagePreviewDialog.close === "function") {
    elements.imagePreviewDialog.close();
  } else {
    elements.imagePreviewDialog.removeAttribute("open");
    resetFilePreviewContent();
  }
}

function renderMessageAttachments(body, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return;
  }
  const list = document.createElement("div");
  list.className = "message-attachments";
  for (const attachment of attachments) {
    if (
      !attachment ||
      typeof attachment.name !== "string" ||
      typeof attachment.mimeType !== "string" ||
      typeof attachment.data !== "string"
    ) {
      continue;
    }
    const item = document.createElement("div");
    item.className = "message-attachment";
    if (attachment.mimeType.startsWith("image/")) {
      const source = attachmentDataUrl(attachment);
      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "message-attachment-image-button";
      preview.title = `Open ${attachment.name}`;
      preview.setAttribute("aria-label", `View ${attachment.name}`);
      preview.addEventListener("click", () => {
        openImagePreview(source, attachment.name);
      });
      const image = document.createElement("img");
      image.className = "message-attachment-image";
      image.src = source;
      image.alt = attachment.name;
      image.loading = "lazy";
      image.decoding = "async";
      preview.append(image);
      item.append(preview);
    } else {
      const link = document.createElement("a");
      link.className = "message-attachment-file";
      link.href = attachmentDataUrl(attachment);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.download = attachment.name;
      link.textContent = `${attachment.mimeType === "application/pdf" ? "PDF" : "File"}: ${attachment.name}`;
      item.append(link);
    }
    list.append(item);
  }
  if (list.childElementCount > 0) {
    body.append(list);
  }
}

function messagePanelScrollKey(panel) {
  if (panel.classList.contains("thinking-content-text")) {
    return "thinking";
  }
  if (panel.classList.contains("tool-activity-list")) {
    return "activities";
  }
  if (panel.classList.contains("tool-activity-detail")) {
    const activityId = panel.closest(".tool-activity-item")?.dataset.activityId;
    return typeof activityId === "string" ? `activity-detail:${activityId}` : null;
  }
  return null;
}

function captureMessagePanelScroll(conversation) {
  const positions = new Map();
  const messageElements = elements.messages.querySelectorAll(".message");
  messageElements.forEach((article) => {
    const index = Number(article.dataset.messageIndex);
    const message = conversation.messages[index];
    if (!message) {
      return;
    }
    const panels = article.querySelectorAll(
      ".thinking-content-text, .tool-activity-list, .tool-activity-detail"
    );
    if (panels.length === 0) {
      return;
    }
    const panelPositions = new Map();
    panels.forEach((panel) => {
      const key = messagePanelScrollKey(panel);
      if (key) {
        panelPositions.set(key, {
          scrollLeft: panel.scrollLeft,
          scrollTop: panel.scrollTop,
          stickToBottom: panel.clientHeight > 0 &&
            panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 8
        });
      }
    });
    positions.set(message, panelPositions);
    messagePanelPositions.set(message, panelPositions);
  });
  return positions;
}

function restoreMessagePanelScroll(article, message, positions) {
  const savedPositions = positions.get(message) ?? messagePanelPositions.get(message);
  if (!savedPositions) {
    return;
  }
  const panels = article.querySelectorAll(
    ".thinking-content-text, .tool-activity-list, .tool-activity-detail"
  );
  panels.forEach((panel) => {
    const key = messagePanelScrollKey(panel);
    const saved = key ? savedPositions.get(key) : null;
    if (!saved) {
      return;
    }
    panel.scrollLeft = saved.scrollLeft;
    panel.scrollTop = saved.stickToBottom
      ? panel.scrollHeight
      : saved.scrollTop;
  });
}

function hideAskSelection() {
  pendingMessageSelection = null;
  elements.selectionActions.hidden = true;
  elements.selectionActions.style.removeProperty("left");
  elements.selectionActions.style.removeProperty("top");
  elements.selectionActions.style.removeProperty("visibility");
}

function selectionMatchesRange(selection, range) {
  if (!selection || selection.rangeCount !== 1) {
    return false;
  }
  const currentRange = selection.getRangeAt(0);
  return currentRange.startContainer === range.startContainer &&
    currentRange.startOffset === range.startOffset &&
    currentRange.endContainer === range.endContainer &&
    currentRange.endOffset === range.endOffset;
}

function clearMessageSelectionHighlight() {
  if (messageSelectionHighlightTimer !== null) {
    window.clearTimeout(messageSelectionHighlightTimer);
    messageSelectionHighlightTimer = null;
  }
  const highlight = activeMessageSelectionHighlight;
  activeMessageSelectionHighlight = null;
  if (!highlight) {
    return;
  }
  highlight.body.classList.remove("selection-flash");
  if (highlight.custom) {
    window.CSS?.highlights?.delete(messageSelectionHighlightName);
  }
  const selection = window.getSelection();
  if (selection && selectionMatchesRange(selection, highlight.range)) {
    selection.removeAllRanges();
  }
}

function messageBodyForSelectionNode(node) {
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  return element?.closest(".message-body") ?? null;
}

function selectionNodePath(root, node) {
  const path = [];
  let current = node;
  while (current && current !== root) {
    const parent = current.parentNode;
    if (!parent) {
      return null;
    }
    const index = Array.prototype.indexOf.call(parent.childNodes, current);
    if (index < 0) {
      return null;
    }
    path.unshift(index);
    current = parent;
  }
  return current === root ? path : null;
}

function selectableMessageArticles() {
  return Array.from(elements.messages.querySelectorAll(".message.user, .message.assistant"));
}

function selectionRangeWithinBody(range, body, text) {
  if (body.contains(range.endContainer)) {
    return range;
  }
  // A triple-click selects the trailing line break, ending the range at the start of the next block.
  const clamped = range.cloneRange();
  clamped.setEnd(body, body.childNodes.length);
  return compactSelectionText(clamped.toString()) === compactSelectionText(text) ? clamped : null;
}

function messageSelectionReference(selection) {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const text = selection.toString().trim();
  const selectedRange = selection.getRangeAt(0);
  const body = messageBodyForSelectionNode(selectedRange.startContainer);
  const range = body ? selectionRangeWithinBody(selectedRange, body, text) : null;
  const message = body?.closest(".message");
  if (
    !text ||
    !body ||
    !range ||
    !elements.messages.contains(body) ||
    !message ||
    (!message.classList.contains("user") && !message.classList.contains("assistant"))
  ) {
    return null;
  }

  const conversation = currentComposerConversation();
  const messageIndex = Number(message.dataset.messageIndex);
  const startPath = selectionNodePath(body, range.startContainer);
  const endPath = selectionNodePath(body, range.endContainer);
  if (
    !Number.isInteger(messageIndex) ||
    !conversation.messages[messageIndex] ||
    startPath === null ||
    endPath === null
  ) {
    return null;
  }
  return {
    range,
    reference: {
      text,
      sessionId: conversation.sessionId,
      messageIndex,
      sourceMessageId: conversation.messages[messageIndex].nativeMessageId,
      sourceKey: messageIdentity(conversation.messages[messageIndex]),
      sourceOrdinal: selectableMessageArticles().indexOf(message),
      startPath,
      startOffset: range.startOffset,
      endPath,
      endOffset: range.endOffset
    }
  };
}

function updateAskSelection() {
  if (pointerSelectionInProgress || keyboardSelectionInProgress) {
    hideAskSelection();
    return;
  }
  const selection = window.getSelection();
  if (
    selection &&
    activeMessageSelectionHighlight &&
    !activeMessageSelectionHighlight.custom &&
    selectionMatchesRange(selection, activeMessageSelectionHighlight.range)
  ) {
    hideAskSelection();
    return;
  }
  const selected = messageSelectionReference(selection);
  if (!selected) {
    hideAskSelection();
    return;
  }

  const selectionBounds = selected.range.getBoundingClientRect();
  if (
    (selectionBounds.width === 0 && selectionBounds.height === 0) ||
    selectionBounds.bottom < 0 ||
    selectionBounds.top > window.innerHeight
  ) {
    hideAskSelection();
    return;
  }

  pendingMessageSelection = selected;
  elements.askBranchSelection.hidden = !state.branchingAvailable || !selected.reference.sessionId;
  placeSelectionControl(elements.selectionActions, selectionBounds);
}

function placeSelectionControl(control, selectionBounds) {
  control.hidden = false;
  control.style.visibility = "hidden";
  const actionBounds = control.getBoundingClientRect();
  const edge = 8;
  const gap = 9;
  const maxLeft = Math.max(edge, window.innerWidth - actionBounds.width - edge);
  const left = Math.min(
    Math.max(selectionBounds.left + selectionBounds.width / 2 - actionBounds.width / 2, edge),
    maxLeft
  );
  let top = selectionBounds.top - actionBounds.height - gap;
  if (top < edge) {
    top = selectionBounds.bottom + gap;
  }
  const maxTop = Math.max(edge, window.innerHeight - actionBounds.height - edge);
  top = Math.min(Math.max(top, edge), maxTop);
  control.style.left = `${Math.round(left)}px`;
  control.style.top = `${Math.round(top)}px`;
  control.style.visibility = "";
}

function addComposerSelection(reference, conversation = currentComposerConversation()) {
  const number = conversation.nextSelectionNumber;
  conversation.nextSelectionNumber += 1;
  conversation.selections.push({
    ...copySelectionReference(reference),
    id: `selection-${number}`,
    number
  });
  if (conversation === currentComposerConversation()) {
    renderSelectionList();
    elements.input.focus({ preventScroll: true });
  }
}

function showSelectionQuestion({ range, reference }, beforeAttach) {
  const conversation = currentComposerConversation();
  if (conversationIsArchived(conversation)) {
    showSelectionNotice(restoreBeforeSendingMessage);
    return;
  }
  if (selectionQuestion) {
    closeSelectionQuestion();
  }
  selectionQuestion = {
    range: range.cloneRange(),
    reference,
    beforeAttach,
    conversation
  };
  elements.selectionQuestionInput.value = "";
  elements.selectionQuestionSourceStatus.hidden = true;
  elements.selectionQuestion.hidden = false;
  resizeSelectionQuestion();
  renderVoiceInputControl();
  window.getSelection()?.removeAllRanges();
  elements.selectionQuestionInput.focus({ preventScroll: true });
}

function resizeSelectionQuestion() {
  if (!selectionQuestion) {
    return;
  }
  const { selectionQuestion: popup, selectionQuestionInput: input } = elements;
  const scrollTop = input.scrollTop;
  popup.removeAttribute("data-expanded");
  input.style.height = "0px";
  popup.toggleAttribute("data-expanded", input.scrollHeight > input.clientHeight);
  input.style.height = `${input.scrollHeight}px`;
  input.scrollTop = scrollTop;
  updateSelectionQuestion();
}

function updateSelectionQuestion() {
  if (!selectionQuestion) {
    return;
  }
  let { range } = selectionQuestion;
  if (range?.collapsed && selectionQuestion.reference.kind !== "diff") {
    range = locateSelectionReference(selectionQuestion.reference, { exactOnly: true })?.range;
  }
  if (!range || range.collapsed) {
    window.CSS?.highlights?.delete(selectionQuestionHighlightName);
    return;
  }
  selectionQuestion.range = range;
  if (typeof window.Highlight === "function" && window.CSS?.highlights) {
    window.CSS.highlights.set(selectionQuestionHighlightName, new window.Highlight(range));
  }
  placeSelectionControl(elements.selectionQuestion, range.getBoundingClientRect());
  elements.selectionQuestion.dataset.hintBelow = String(
    elements.addSelectionQuestion.getBoundingClientRect().top < elements.selectionQuestionHint.offsetHeight
  );
}

function restoreDiffSelectionQuestion() {
  if (selectionQuestion?.reference.kind !== "diff") {
    return;
  }
  selectionQuestion.range = changesPanel.findSelectionRange(selectionQuestion.reference);
  elements.selectionQuestionSourceStatus.hidden = Boolean(selectionQuestion.range);
  updateSelectionQuestion();
}

function closeSelectionQuestion() {
  const draft = selectionQuestion;
  selectionQuestion = null;
  elements.selectionQuestion.hidden = true;
  window.CSS?.highlights?.delete(selectionQuestionHighlightName);
  if (voiceInputState.owner === draft) {
    voiceInputState.owner = null;
    void stopVoiceInput(voiceInputState.session, { discardResults: true });
  }
}

async function commitSelectionQuestion(send) {
  const draft = selectionQuestion;
  if (!draft || draft.committing) {
    return;
  }
  draft.committing = true;
  if (voiceInputState.owner === draft && voiceInputState.session) {
    await stopVoiceInput();
  }
  if (selectionQuestion !== draft) {
    return;
  }
  const { reference, beforeAttach, conversation } = draft;
  const question = elements.selectionQuestionInput.value.trim();
  closeSelectionQuestion();
  if (conversation !== currentComposerConversation()) {
    return;
  }
  beforeAttach?.();
  addComposerSelection(question ? { ...reference, question } : reference, conversation);
  if (send) {
    if (elements.send.disabled) {
      showSelectionNotice("Selection attached. Send it when the composer is ready.");
    } else {
      elements.composer.requestSubmit();
    }
  }
}

function selectionNodeAtPath(root, path) {
  let node = root;
  for (const index of path) {
    node = node.childNodes[index];
    if (!node) {
      return null;
    }
  }
  return node;
}

function validSelectionOffset(node, offset) {
  const length = node.nodeType === Node.TEXT_NODE
    ? node.textContent.length
    : node.childNodes.length;
  return Number.isInteger(offset) && offset >= 0 && offset <= length;
}

function findSelectionTextRange(body, text) {
  const target = compactSelectionText(text);
  if (!target) {
    return null;
  }
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const positions = [];
  let content = "";
  let node;
  while ((node = walker.nextNode())) {
    const value = node.textContent ?? "";
    for (let offset = 0; offset < value.length; offset += 1) {
      const character = value[offset];
      if (!/\s/.test(character)) {
        content += character;
        positions.push({ node, offset });
      }
    }
  }

  const start = content.indexOf(target);
  if (start < 0) {
    return null;
  }
  const first = positions[start];
  const last = positions[start + target.length - 1];
  const range = document.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset + 1);
  return range;
}

function selectionRangeForReference(body, reference) {
  const startNode = selectionNodeAtPath(body, reference.startPath);
  const endNode = selectionNodeAtPath(body, reference.endPath);
  if (
    startNode &&
    endNode &&
    validSelectionOffset(startNode, reference.startOffset) &&
    validSelectionOffset(endNode, reference.endOffset)
  ) {
    const range = document.createRange();
    range.setStart(startNode, reference.startOffset);
    range.setEnd(endNode, reference.endOffset);
    if (
      !range.collapsed &&
      compactSelectionText(range.toString()) === compactSelectionText(reference.text)
    ) {
      return range;
    }
  }
  return findSelectionTextRange(body, reference.text);
}

function preferredSelectionMessageIndex(reference, articles) {
  const conversation = currentComposerConversation();
  if (reference.sourceMessageId || reference.sourceKey) {
    const index = conversation.messages.findIndex((message) => (
      (reference.sourceMessageId && message.nativeMessageId === reference.sourceMessageId) ||
      (reference.sourceKey && messageIdentity(message) === reference.sourceKey)
    ));
    if (index >= 0) {
      return index;
    }
  }
  if (Number.isInteger(reference.sourceOrdinal)) {
    const article = articles[reference.sourceOrdinal];
    const index = Number(article?.dataset.messageIndex);
    if (Number.isInteger(index)) {
      return index;
    }
  }
  return reference.messageIndex;
}

function locateSelectionReference(reference, { exactOnly = false } = {}) {
  const conversation = currentComposerConversation();
  if (reference.sessionId && reference.sessionId !== conversation.sessionId) {
    return null;
  }
  const articles = selectableMessageArticles();
  const preferredIndex = preferredSelectionMessageIndex(reference, articles);
  const candidates = articles
    .map((article) => ({ article, index: Number(article.dataset.messageIndex) }))
    .filter(({ index }) => Number.isInteger(index))
    .filter(({ index }) => !exactOnly || index === preferredIndex)
    .sort((left, right) => (
      Math.abs(left.index - preferredIndex) - Math.abs(right.index - preferredIndex) ||
      left.index - right.index
    ));
  for (const { article, index } of candidates) {
    const body = article.querySelector(".message-body");
    if (!body) {
      continue;
    }
    const range = index === preferredIndex
      ? selectionRangeForReference(body, reference)
      : findSelectionTextRange(body, reference.text);
    if (range) {
      return { article, body, range };
    }
  }
  return null;
}

function showSelectionNotice(message) {
  if (selectionNoticeTimer !== null) {
    window.clearTimeout(selectionNoticeTimer);
  }
  elements.selectionStatus.textContent = message;
  elements.selectionStatus.hidden = false;
  selectionNoticeTimer = window.setTimeout(() => {
    selectionNoticeTimer = null;
    elements.selectionStatus.hidden = true;
    elements.selectionStatus.textContent = "";
  }, selectionNoticeDurationMs);
}

function canonicalSpeechLocale(tag) {
  if (typeof tag !== "string" || !tag.trim()) {
    return null;
  }
  try {
    return Intl.getCanonicalLocales(tag.trim().replaceAll("_", "-"))[0] ?? null;
  } catch {
    return null;
  }
}

function speechVoiceQualityRank(voice) {
  const name = voice.name ?? "";
  const baseName = name.replace(/\s*\(.*\)\s*$/, "");
  if (/\bpremium\b/i.test(name)) {
    return 0;
  }
  if (/\benhanced\b/i.test(name)) {
    return 1;
  }
  if (noveltySpeechVoiceNames.has(baseName)) {
    return 4;
  }
  return eloquenceSpeechVoiceNames.has(baseName) ? 3 : 2;
}

function selectionSpeechVoice(languageKey) {
  const language = selectionSpeechLanguages[languageKey];
  if (!speechSynthesisApi || !language) {
    return null;
  }
  const candidates = [];
  speechSynthesisApi.getVoices().forEach((voice, index) => {
    const locale = canonicalSpeechLocale(voice.lang);
    if (!voice.localService || !locale || locale.split("-")[0].toLowerCase() !== languageKey) {
      return;
    }
    candidates.push({
      voice,
      locale,
      key: [
        locale === language.locale ? 0 : 1,
        speechVoiceQualityRank(voice),
        voice.default ? 0 : 1,
        index
      ]
    });
  });
  candidates.sort((left, right) => {
    for (let index = 0; index < left.key.length; index += 1) {
      if (left.key[index] !== right.key[index]) {
        return left.key[index] - right.key[index];
      }
    }
    return 0;
  });
  return candidates[0] ?? null;
}

function renderSelectionSpeechControls() {
  for (const button of elements.speakSelectionButtons) {
    const languageKey = button.dataset.speechLanguage;
    const language = selectionSpeechLanguages[languageKey];
    const active = selectionSpeech.language === languageKey && selectionSpeech.status !== "idle";
    let state = active ? selectionSpeech.status : "idle";
    let label = `Read selected text aloud in ${language.name}`;
    let title = label;
    if (active) {
      label = `Stop reading aloud in ${language.name}`;
      title = label;
    } else if (selectionSpeechProvider === "google") {
      label = `${label} (Google Cloud voice; sends selected text to Google)`;
      title = label;
    } else if (!speechSynthesisApi) {
      state = "unavailable";
      title = "Reading aloud is not supported by this browser.";
      label = `${label} (unavailable)`;
    } else {
      const selected = selectionSpeechVoice(languageKey);
      if (selected) {
        title = `${label} (${selected.voice.name}, ${selected.locale})`;
      } else if (selectionSpeech.voicesSettled) {
        state = "unavailable";
        title = `No local ${language.name} voice is available on this device.`;
        label = `${label} (unavailable)`;
      }
    }
    button.dataset.state = state;
    button.dataset.provider = selectionSpeechProvider;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.title = title;
  }
}

function clearSelectionSpeechStartTimer() {
  if (selectionSpeech.startTimer !== null) {
    window.clearTimeout(selectionSpeech.startTimer);
    selectionSpeech.startTimer = null;
  }
}

function resetSelectionSpeech() {
  clearSelectionSpeechStartTimer();
  selectionSpeech.generation += 1;
  selectionSpeech.language = null;
  selectionSpeech.status = "idle";
  selectionSpeech.utterance = null;
  selectionSpeech.playback = null;
  renderSelectionSpeechControls();
}

function stopSelectionSpeech() {
  if (selectionSpeech.status === "idle") {
    return;
  }
  const playback = selectionSpeech.playback;
  resetSelectionSpeech();
  playback?.controller.abort();
  playback?.source?.stop();
  speechSynthesisApi?.cancel();
}

function selectionSpeechErrorMessage(error, language) {
  switch (error) {
    case "not-allowed":
      return "The browser blocked reading aloud. Click the speaker again to retry.";
    case "language-unavailable":
    case "voice-unavailable":
      return `The ${language.name} voice is unavailable. Install a ${language.name} system voice and try again.`;
    case "text-too-long":
      return "The selected text is too long to read aloud. Select a shorter passage.";
    case "audio-busy":
    case "audio-hardware":
      return "Audio output is unavailable. Check your audio device and try again.";
    default:
      return "Reading aloud failed. Click the speaker to retry.";
  }
}

function speakSelectedText(languageKey) {
  const language = selectionSpeechLanguages[languageKey];
  if (!language) {
    return;
  }
  if (selectionSpeech.language === languageKey && selectionSpeech.status !== "idle") {
    stopSelectionSpeech();
    return;
  }
  const text = pendingMessageSelection?.reference.text;
  if (!text) {
    return;
  }
  if (selectionSpeechProvider !== "google" && !speechSynthesisApi) {
    showSelectionNotice("Reading aloud is not supported by this browser.");
    return;
  }
  if (voiceInputState.session) {
    void stopVoiceInput(voiceInputState.session, {
      notice: "Voice input stopped so it does not record speech. Click the speaker again to listen."
    });
    return;
  }
  stopCloudVoiceSample();
  if (selectionSpeechProvider === "google") {
    speakWithGoogle(languageKey, text);
    return;
  }
  speakWithLocalVoice(languageKey, text);
}

function speakWithGoogle(languageKey, text) {
  const AudioContextConstructor = window.AudioContext ?? window.webkitAudioContext;
  if (typeof AudioContextConstructor !== "function") {
    speakWithLocalVoice(languageKey, text);
    return;
  }
  stopSelectionSpeech();
  // Created inside the click handler, which browsers require before audio can play.
  try {
    speechAudioContext ??= new AudioContextConstructor();
  } catch {
    speakWithLocalVoice(languageKey, text);
    return;
  }
  if (speechAudioContext.state === "suspended") {
    void speechAudioContext.resume();
  }
  const audioContext = speechAudioContext;
  const generation = selectionSpeech.generation;
  const isCurrent = () => selectionSpeech.generation === generation;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), speechGoogleTimeoutMs);
  const playback = { controller, source: null };
  selectionSpeech.language = languageKey;
  selectionSpeech.status = "starting";
  selectionSpeech.playback = playback;
  renderSelectionSpeechControls();
  fetch("/api/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, language: languageKey, ...readCloudVoiceChoice(languageKey) }),
    signal: controller.signal
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Speech request failed with status ${response.status}`);
      }
      return response.arrayBuffer();
    })
    .then((bytes) => audioContext.decodeAudioData(bytes))
    .then((buffer) => {
      if (!isCurrent()) {
        return;
      }
      const source = audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(audioContext.destination);
      source.onended = () => {
        if (isCurrent()) {
          resetSelectionSpeech();
        }
      };
      source.start();
      playback.source = source;
      selectionSpeech.status = "speaking";
      renderSelectionSpeechControls();
    })
    .catch((error) => {
      if (!isCurrent()) {
        return;
      }
      console.error("Google Cloud speech failed; reading aloud with the local voice", error);
      resetSelectionSpeech();
      speakWithLocalVoice(languageKey, text);
    })
    .finally(() => window.clearTimeout(timer));
}

function speakWithLocalVoice(languageKey, text) {
  const language = selectionSpeechLanguages[languageKey];
  if (!speechSynthesisApi) {
    showSelectionNotice("Reading aloud is not supported by this browser.");
    return;
  }
  const selected = selectionSpeechVoice(languageKey);
  if (!selected) {
    showSelectionNotice(
      selectionSpeech.voicesSettled || speechSynthesisApi.getVoices().length > 0
        ? `No local ${language.name} voice is available. Install a ${language.name} system voice and try again.`
        : "Loading voices. Click the speaker again when ready."
    );
    renderSelectionSpeechControls();
    return;
  }

  stopSelectionSpeech();
  const generation = selectionSpeech.generation;
  const isCurrent = () => selectionSpeech.generation === generation;
  const utterance = new window.SpeechSynthesisUtterance(text);
  utterance.voice = selected.voice;
  utterance.lang = selected.locale;
  utterance.onstart = () => {
    if (!isCurrent()) {
      return;
    }
    clearSelectionSpeechStartTimer();
    selectionSpeech.status = "speaking";
    renderSelectionSpeechControls();
  };
  utterance.onend = () => {
    if (isCurrent()) {
      resetSelectionSpeech();
    }
  };
  utterance.onerror = (event) => {
    if (!isCurrent()) {
      return;
    }
    resetSelectionSpeech();
    if (event.error !== "canceled" && event.error !== "interrupted") {
      showSelectionNotice(selectionSpeechErrorMessage(event.error, language));
    }
  };
  selectionSpeech.language = languageKey;
  selectionSpeech.status = "starting";
  // Chrome may garbage-collect an unreferenced utterance and never fire its end/error events.
  selectionSpeech.utterance = utterance;
  renderSelectionSpeechControls();
  selectionSpeech.startTimer = window.setTimeout(() => {
    if (isCurrent() && selectionSpeech.status === "starting") {
      stopSelectionSpeech();
      showSelectionNotice("Reading aloud could not start. Click the speaker to retry.");
    }
  }, speechStartTimeoutMs);
  try {
    speechSynthesisApi.cancel();
    speechSynthesisApi.speak(utterance);
  } catch (error) {
    console.error("Unable to read selected text aloud", error);
    stopSelectionSpeech();
    showSelectionNotice("Reading aloud could not start. Click the speaker to retry.");
  }
}

function initializeSelectionSpeech() {
  if (speechSynthesisApi) {
    const settleVoices = () => {
      selectionSpeech.voicesSettled = true;
      renderSelectionSpeechControls();
    };
    speechSynthesisApi.addEventListener?.("voiceschanged", settleVoices);
    window.setTimeout(settleVoices, speechVoiceLoadTimeoutMs);
  }
  renderSelectionSpeechControls();
}

function applySpeechCapability() {
  const speech = state.capabilities.speech;
  cloudSpeechSupported = speech?.provider === "google";
  cloudVoiceOptions = Array.isArray(speech?.voices) ? speech.voices : [];
  cloudVoiceDefaults = speech?.defaults ?? null;
  cloudVoiceStyleMaxLength = speech?.styleMaxLength ?? 210;
  if (elements.voicesDialog.open && elements.voicesTabs.childElementCount === 0) {
    renderCloudVoicesDialog();
  }
  updateSelectionSpeechProvider();
}

function updateSelectionSpeechProvider() {
  selectionSpeechProvider = cloudSpeechSupported && cloudSpeechEnabled ? "google" : "browser";
  renderSelectionSpeechControls();
  renderCloudSpeechControls();
}

function renderCloudSpeechControls() {
  const checkbox = elements.voicesCloudEnabled;
  checkbox.checked = cloudSpeechSupported && cloudSpeechEnabled;
  checkbox.disabled = !cloudSpeechSupported;
  elements.voicesCloudToggle.title = cloudSpeechSupported ? cloudSpeechOnTitle : cloudSpeechNotSetTitle;
  elements.voicesCloudToggle.classList.toggle("is-disabled", !cloudSpeechSupported);
  for (const control of elements.voicesSections.querySelectorAll("input")) {
    control.disabled = !cloudSpeechSupported;
  }
  for (const sample of elements.voicesSections.querySelectorAll(".voice-sample")) {
    sample.disabled = !(cloudSpeechSupported && cloudSpeechEnabled);
  }
  elements.voicesReset.disabled = !cloudSpeechSupported;
}

function readCloudSpeechPreference() {
  try {
    return window.localStorage.getItem(cloudSpeechStorageKey) !== "false";
  } catch (error) {
    console.warn("Unable to restore the Cloud TTS preference", error);
    return true;
  }
}

function setCloudSpeechEnabled(enabled) {
  cloudSpeechEnabled = enabled;
  try {
    window.localStorage.setItem(cloudSpeechStorageKey, String(enabled));
  } catch (error) {
    console.warn("Unable to save the Cloud TTS preference; it may reset after a refresh", error);
  }
}

// Only the choices the user changes are saved, so server defaults still apply to everything else.
function readCloudVoiceOverrides() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(cloudVoiceStorageKey) ?? "null");
    return stored !== null && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch (error) {
    console.warn("Unable to restore the Voices choice", error);
    return {};
  }
}

function readCloudVoicePreferences() {
  const overrides = readCloudVoiceOverrides();
  return Object.fromEntries(Object.entries(cloudVoiceDefaults ?? {}).map(([language, defaults]) => {
    const saved = overrides[language] ?? {};
    const voice = cloudVoiceOptions.some((option) => option.name === saved.voice) ? saved.voice : defaults.voice;
    const style = isValidCloudVoiceStyle(saved.style) ? saved.style : defaults.style;
    return [language, { voice, style }];
  }));
}

function isValidCloudVoiceStyle(value) {
  return typeof value === "string" &&
    [...value].length <= cloudVoiceStyleMaxLength &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function readCloudVoiceChoice(language) {
  return readCloudVoicePreferences()[language];
}

function saveCloudVoiceOverrides(overrides) {
  try {
    window.localStorage.setItem(cloudVoiceStorageKey, JSON.stringify(overrides));
  } catch (error) {
    console.warn("Unable to save the Voices choice; it may reset after a refresh", error);
    setVoicesStatus("This choice could not be saved, so it may reset after a refresh.", true);
  }
}

function updateCloudVoiceChoice(language, changes) {
  const overrides = readCloudVoiceOverrides();
  overrides[language] = { ...overrides[language], ...changes };
  saveCloudVoiceOverrides(overrides);
}

function normalizeCloudVoiceStyle(value) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
}

function renderCloudVoicesDialog() {
  setVoicesStatus("");
  const preferences = readCloudVoicePreferences();
  const languages = Object.keys(preferences);
  elements.voicesTabs.replaceChildren(...languages.map((language) => renderCloudVoiceTab(language)));
  elements.voicesSections.replaceChildren(
    ...languages.map((language) => renderCloudVoicePanel(language, preferences[language]))
  );
  selectCloudVoiceTab(languages[0]);
  renderCloudSpeechControls();
}

function renderCloudVoiceTab(language) {
  const tab = document.createElement("button");
  tab.type = "button";
  tab.id = `voices-tab-${language}`;
  tab.className = "voices-tab";
  tab.dataset.language = language;
  tab.setAttribute("role", "tab");
  tab.setAttribute("aria-controls", `voices-panel-${language}`);
  tab.textContent = cloudVoiceLanguageNames[language];
  return tab;
}

function selectCloudVoiceTab(language, { focus = false } = {}) {
  for (const tab of elements.voicesTabs.querySelectorAll('[role="tab"]')) {
    const selected = tab.dataset.language === language;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected && focus) {
      tab.focus();
    }
  }
  for (const panel of elements.voicesSections.querySelectorAll('[role="tabpanel"]')) {
    panel.hidden = panel.dataset.language !== language;
  }
}

function renderCloudVoicePanel(language, choice) {
  const panel = document.createElement("div");
  panel.id = `voices-panel-${language}`;
  panel.className = "voices-panel";
  panel.dataset.language = language;
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-labelledby", `voices-tab-${language}`);
  const list = document.createElement("div");
  list.className = "voices-list";
  list.append(...cloudVoiceOptions.map((voiceOption) => renderCloudVoiceRow(language, voiceOption, choice)));
  const toneTitle = document.createElement("span");
  toneTitle.textContent = "Tone (optional)";
  const tone = document.createElement("input");
  tone.type = "text";
  tone.maxLength = cloudVoiceStyleMaxLength;
  tone.placeholder = "for example, calm and warm";
  tone.value = choice.style;
  tone.dataset.language = language;
  const toneLabel = document.createElement("label");
  toneLabel.className = "voice-style";
  toneLabel.append(toneTitle, tone);
  panel.append(list, toneLabel);
  return panel;
}

function renderCloudVoiceRow(language, voiceOption, choice) {
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = `voice-${language}`;
  radio.value = voiceOption.name;
  radio.checked = voiceOption.name === choice.voice;
  radio.dataset.language = language;
  const name = document.createElement("span");
  name.className = "voice-name";
  name.textContent = voiceOption.name;
  const character = document.createElement("span");
  character.className = "voice-character";
  character.textContent = voiceOption.character;
  const label = document.createElement("label");
  label.append(radio, name, character);
  const sample = document.createElement("button");
  sample.type = "button";
  sample.className = "secondary-button voice-sample";
  sample.textContent = "Play";
  sample.dataset.language = language;
  sample.dataset.voice = voiceOption.name;
  sample.setAttribute("aria-label", `Play ${cloudVoiceLanguageNames[language]} sample with ${voiceOption.name}`);
  const line = document.createElement("div");
  line.className = "voice-option";
  line.append(label, sample);
  const feedback = document.createElement("p");
  feedback.className = "voice-feedback";
  feedback.setAttribute("role", "status");
  const row = document.createElement("div");
  row.className = "voice-row";
  row.append(line, feedback);
  return row;
}

function setVoicesStatus(message, isError = false) {
  elements.voicesStatus.textContent = message;
  elements.voicesStatus.classList.toggle("is-error", isError);
}

function setVoiceFeedback(feedback, message, isError = false) {
  feedback.textContent = message;
  feedback.classList.toggle("is-error", isError);
}

function clearVoiceFeedback() {
  for (const feedback of elements.voicesSections.querySelectorAll(".voice-feedback")) {
    setVoiceFeedback(feedback, "");
  }
}

async function playCloudVoiceSample(language, voice, style, feedback) {
  const AudioContextConstructor = window.AudioContext ?? window.webkitAudioContext;
  if (typeof AudioContextConstructor !== "function") {
    setVoiceFeedback(feedback, "Samples need a browser with Web Audio support.", true);
    return;
  }
  stopSelectionSpeech();
  stopCloudVoiceSample();
  const generation = cloudVoiceSampleGeneration;
  // Created inside the click handler, which browsers require before audio can play.
  try {
    speechAudioContext ??= new AudioContextConstructor();
  } catch {
    setVoiceFeedback(feedback, cloudVoiceSampleFailedMessage, true);
    return;
  }
  if (speechAudioContext.state === "suspended") {
    void speechAudioContext.resume();
  }
  const audioContext = speechAudioContext;
  const key = JSON.stringify([language, voice, style]);
  let buffer = cloudVoiceSamples.get(key);
  if (!buffer) {
    const controller = new AbortController();
    cloudVoiceSampleController = controller;
    const timer = window.setTimeout(() => controller.abort(), cloudVoiceSampleTimeoutMs);
    setVoiceFeedback(feedback, "Loading the sample…");
    try {
      const response = await fetch("/api/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: cloudVoiceSampleText[language], language, voice, style }),
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(`Speech request failed with status ${response.status}`);
      }
      buffer = await audioContext.decodeAudioData(await response.arrayBuffer());
    } catch (error) {
      if (generation === cloudVoiceSampleGeneration) {
        console.error("Voice sample failed", error);
        setVoiceFeedback(feedback, cloudVoiceSampleFailedMessage, true);
      }
      return;
    } finally {
      window.clearTimeout(timer);
    }
    if (generation !== cloudVoiceSampleGeneration) {
      return;
    }
    rememberCloudVoiceSample(key, buffer);
  }
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(audioContext.destination);
  source.onended = () => {
    if (cloudVoiceSampleSource === source) {
      cloudVoiceSampleSource = null;
      setVoiceFeedback(feedback, "");
    }
  };
  source.start();
  cloudVoiceSampleSource = source;
  setVoiceFeedback(feedback, "");
}

function stopCloudVoiceSample() {
  cloudVoiceSampleGeneration += 1;
  cloudVoiceSampleController?.abort();
  cloudVoiceSampleController = null;
  const source = cloudVoiceSampleSource;
  cloudVoiceSampleSource = null;
  if (source) {
    source.onended = null;
    try {
      source.stop();
    } catch {
      // The sample already ended.
    }
  }
  clearVoiceFeedback();
}

function rememberCloudVoiceSample(key, buffer) {
  cloudVoiceSamples.set(key, buffer);
  if (cloudVoiceSamples.size > cloudVoiceSampleLimit) {
    cloudVoiceSamples.delete(cloudVoiceSamples.keys().next().value);
  }
}

function paintMessageSelectionHighlight(body, range) {
  if (typeof window.Highlight === "function" && window.CSS?.highlights) {
    window.CSS.highlights.set(messageSelectionHighlightName, new window.Highlight(range));
    return true;
  }
  const selection = window.getSelection();
  if (!selection) {
    return null;
  }
  selection.removeAllRanges();
  selection.addRange(range);
  body.classList.add("selection-flash");
  return false;
}

function messageSelectionHighlightIsCurrent(highlight) {
  return highlight.body.isConnected &&
    !highlight.range.collapsed &&
    compactSelectionText(highlight.range.toString()) ===
      compactSelectionText(highlight.reference.text) &&
    (
      highlight.custom ||
      selectionMatchesRange(window.getSelection(), highlight.range)
    );
}

function restoreMessageSelectionHighlight() {
  const highlight = activeMessageSelectionHighlight;
  if (!highlight || messageSelectionHighlightIsCurrent(highlight)) {
    return;
  }
  const located = locateSelectionReference(highlight.reference);
  highlight.body.classList.remove("selection-flash");
  if (!located) {
    clearMessageSelectionHighlight();
    return;
  }
  const custom = paintMessageSelectionHighlight(located.body, located.range);
  if (custom === null) {
    clearMessageSelectionHighlight();
    return;
  }
  highlight.body = located.body;
  highlight.range = located.range;
  highlight.custom = custom;
}

async function jumpToSelection(reference) {
  if (reference.kind === "diff") {
    const notice = await changesPanel.revealSelection(reference);
    if (notice) {
      showSelectionNotice(notice);
    }
    return;
  }
  const conversation = currentComposerConversation();
  if (reference.sessionId && reference.sessionId !== conversation.sessionId) {
    if (!state.sessions.some((session) => session.sessionId === reference.sessionId)) {
      showSelectionNotice("The selected text's conversation is no longer available.");
      return;
    }
    const loaded = await loadConversation(reference.sessionId);
    if (loaded) {
      await jumpToSelection(reference);
    } else {
      showSelectionNotice("The selected text's conversation could not be opened.");
    }
    return;
  }

  let index = conversation.messages.findIndex((message) => (
    (reference.sourceMessageId && message.nativeMessageId === reference.sourceMessageId) ||
    (reference.sourceKey && messageIdentity(message) === reference.sourceKey)
  ));
  if (index < 0 && reference.sourceMessageId && conversation.history) {
    if (conversation.busy || conversation.recoveredPrompt) {
      showSelectionNotice("Wait for the current activity to finish before opening an unloaded passage.");
      return;
    }
    while (conversation.historyLoading) {
      const pendingHistoryLoad = conversation.historyLoadPromise;
      if (!pendingHistoryLoad) {
        showSelectionNotice("Wait for the current history load to finish before opening an unloaded passage.");
        return;
      }
      await pendingHistoryLoad;
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      if (conversation.busy || conversation.recoveredPrompt) {
        showSelectionNotice("Wait for the current activity to finish before opening an unloaded passage.");
        return;
      }
    }
    const generation = ++conversation.historyGeneration;
    conversation.historyLoading = true;
    try {
      const page = await api(`/api/sessions/${encodeURIComponent(conversation.sessionId)}/history?${
        new URLSearchParams({ around: reference.sourceMessageId })
      }`);
      if (generation !== conversation.historyGeneration || !isActiveConversation(conversation)) {
        return;
      }
      if (conversation.busy || conversation.recoveredPrompt ||
          serverPromptStates.get(conversation.sessionId)?.busy) {
        showSelectionNotice("Open this passage after the current reply finishes.");
        return;
      }
      applyHistoryPage(page, conversation, true);
      index = conversation.messages.findIndex((message) => message.nativeMessageId === reference.sourceMessageId);
    } catch (error) {
      showSelectionNotice(error.message);
      return;
    } finally {
      if (generation === conversation.historyGeneration) {
        conversation.historyLoading = false;
        renderMessages(conversation);
      }
    }
  }
  if (index < 0) {
    const compact = compactSelectionText(reference.text);
    index = conversation.messages.findIndex((message) => (
      (message.role === "user" || message.role === "assistant") &&
      compactSelectionText(messageSelectionSearchText(message)).includes(compact)
    ));
    if (!reference.sourceMessageId && conversation.history && !conversation.historyLoading && !conversation.busy &&
        !conversation.recoveredPrompt) {
      for (let pages = 0; index < 0 && pages < 10_000 && conversation.history.hasMore; pages += 1) {
        await loadOlderHistory(conversation);
        if (!isActiveConversation(conversation) || conversation.historyError) {
          return;
        }
        index = conversation.messages.findIndex((message) => (
          (message.role === "user" || message.role === "assistant") &&
          compactSelectionText(messageSelectionSearchText(message)).includes(compact)
        ));
      }
    }
  }
  if (index >= 0) {
    mountMessageAtIndex(conversation, index);
  }
  const located = locateSelectionReference(reference);
  if (!located) {
    showSelectionNotice("The selected text is no longer available in this conversation.");
    return;
  }

  clearMessageSelectionHighlight();
  const { body, range } = located;
  const selectedBounds = range.getBoundingClientRect();
  const messagesBounds = elements.messages.getBoundingClientRect();
  const top = elements.messages.scrollTop +
    selectedBounds.top -
    messagesBounds.top -
    (elements.messages.clientHeight - selectedBounds.height) / 2;
  elements.messages.scrollTop = top;
  const custom = paintMessageSelectionHighlight(body, range);
  if (custom === null) {
    showSelectionNotice("Text highlighting is not supported by this browser.");
    return;
  }
  activeMessageSelectionHighlight = {
    body,
    range,
    custom,
    reference: copySelectionReference(reference)
  };
  messageSelectionHighlightTimer = window.setTimeout(clearMessageSelectionHighlight, 2000);
}

function preserveMessageTextSelection(conversation) {
  if (renderedMessagesConversation !== conversation || pointerSelectionInProgress) {
    return null;
  }
  const selection = window.getSelection();
  const highlight = activeMessageSelectionHighlight;
  if (selection && highlight && !highlight.custom && selectionMatchesRange(selection, highlight.range)) {
    return null;
  }
  const selected = messageSelectionReference(selection);
  if (!selected) {
    return null;
  }
  return {
    reference: selected.reference,
    askVisible: !elements.selectionActions.hidden
  };
}

function restoreMessageTextSelection(preserved) {
  updateSelectionQuestion();
  if (!preserved) {
    if (!elements.selectionActions.hidden) {
      updateAskSelection();
    }
    return;
  }
  const selection = window.getSelection();
  const current = messageSelectionReference(selection);
  if (
    !current ||
    compactSelectionText(current.reference.text) !== compactSelectionText(preserved.reference.text)
  ) {
    const located = locateSelectionReference(preserved.reference, { exactOnly: true });
    if (!located || !selection) {
      hideAskSelection();
      return;
    }
    selection.removeAllRanges();
    selection.addRange(located.range);
  }
  if (preserved.askVisible) {
    updateAskSelection();
  }
}

function scheduleAskSelectionUpdate() {
  window.setTimeout(updateAskSelection, 0);
}

function handleMessageSelectionKeydown(event) {
  const selectionKeys = ["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp", "End", "Home"];
  if (event.key === "Shift" || (event.shiftKey && selectionKeys.includes(event.key))) {
    keyboardSelectionInProgress = true;
    hideAskSelection();
    clearMessageSelectionHighlight();
  }
}

function handleMessageSelectionKeyup(event) {
  if (
    keyboardSelectionInProgress &&
    (event.key === "Shift" || !event.shiftKey)
  ) {
    keyboardSelectionInProgress = false;
    scheduleAskSelectionUpdate();
  }
}

function quoteSelectionText(text) {
  return text.split(/\r\n?|\n/).map((line) => `> ${line}`).join("\n");
}

function promptWithSelections(text, selections) {
  if (selections.length === 0) {
    return text;
  }
  const excerpts = selections.map((selection) => {
    const question = selection.question
      ? `${selectionQuestionPrefix}${selection.question.replaceAll("\n", "\n  ")}\n`
      : "";
    return `Selection ${selection.number}:\n${question}${quoteSelectionText(selection.text)}`;
  }).join("\n\n");
  return `${text.trim() ? `${text}\n\n` : ""}${selectionPromptHeading}${excerpts}`;
}

// A working-directory change reaches Copilot once, as the first line of the next message; the transcript shows only the typed text.
const workingDirectoryNotePattern = /^Your working directory changed to [^\n]+?\. Relative paths and shell commands now run there\. Files outside it may require permission\.\n\n/;

function workingDirectoryNote(directory) {
  return `Your working directory changed to ${directory}. Relative paths and shell commands now run there. Files outside it may require permission.`;
}

function splitWorkingDirectoryNote(text) {
  const match = workingDirectoryNotePattern.exec(text);
  return match
    ? { hasWorkingDirectoryNote: true, text: text.slice(match[0].length) }
    : { hasWorkingDirectoryNote: false, text };
}

function messagesAreAtBottom() {
  return elements.messages.scrollHeight -
    elements.messages.scrollTop -
    elements.messages.clientHeight < messagesBottomThreshold;
}

function mountMessageAtIndex(conversation, index) {
  const article = elements.messages.querySelector(`[data-message-index="${index}"]`);
  article?.scrollIntoView({ block: "center" });
  conversation.lastScrollTop = elements.messages.scrollTop;
  conversation.lastScrollAtBottom = messagesAreAtBottom();
}

function createHistoryControl(conversation, newer = false) {
  if (newer ? !conversation.newerHistoryHidden
    : !conversation.historyLoading && !conversation.historyError) {
    return null;
  }
  const row = document.createElement("div");
  row.className = "history-control";
  if (!newer) {
    if (conversation.historyLoading) {
      row.id = "history-loading";
      row.setAttribute("role", "status");
      row.textContent = "Loading earlier messages...";
      return row;
    }
    row.id = "history-error";
    const error = document.createElement("span");
    error.setAttribute("role", "status");
    error.textContent = conversation.historyError;
    row.append(error);
    if (conversation.history?.hasMore) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "secondary-button";
      retry.id = "retry-history";
      retry.setAttribute("aria-label", "Retry loading earlier messages");
      retry.textContent = "Retry";
      retry.addEventListener("click", () => {
        void loadOlderHistory(conversation);
      });
      row.append(retry);
    }
    return row;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary-button";
  button.id = "load-latest-messages";
  button.disabled = conversation.historyLoading || conversation.loading;
  button.textContent = "Return to latest messages";
  button.addEventListener("click", () => {
    void loadConversation(conversation.sessionId, undefined, true);
  });
  row.append(button);
  return row;
}

function renderHistoryControl(conversation, newer = false) {
  const row = createHistoryControl(conversation, newer);
  if (row) {
    elements.messages.append(row);
  }
}

function captureMessageScrollAnchor() {
  const viewportTop = elements.messages.getBoundingClientRect().top;
  const article = [...elements.messages.querySelectorAll(".message")]
    .find((message) => message.getBoundingClientRect().bottom > viewportTop + 1);
  return {
    scrollTop: elements.messages.scrollTop,
    scrollLeft: elements.messages.scrollLeft,
    article,
    offset: article?.getBoundingClientRect().top - viewportTop
  };
}

function restoreMessageScrollAnchor(conversation, anchor) {
  elements.messages.scrollLeft = anchor.scrollLeft;
  if (anchor.article && elements.messages.contains(anchor.article) &&
      Number.isFinite(anchor.offset)) {
    const viewportTop = elements.messages.getBoundingClientRect().top;
    elements.messages.scrollTop +=
      anchor.article.getBoundingClientRect().top - viewportTop - anchor.offset;
  } else {
    elements.messages.scrollTop = anchor.scrollTop;
  }
  conversation.lastScrollTop = elements.messages.scrollTop;
  conversation.lastScrollAtBottom = messagesAreAtBottom();
}

function syncMessageEmptyState(conversation) {
  if (conversation.messages.length > 0 || conversation.history?.hasMore) {
    elements.emptyState.hidden = true;
    if (elements.emptyState.parentElement === elements.messages) {
      elements.emptyState.remove();
    }
    return;
  }
  elements.emptyState.hidden = false;
  if (elements.emptyState.parentElement !== elements.messages) {
    elements.messages.append(elements.emptyState);
  }
}

function syncOlderHistoryControl(conversation) {
  elements.messages.querySelector("#history-loading, #history-error")?.remove();
  const row = createHistoryControl(conversation);
  if (row) {
    const firstMessage = elements.messages.querySelector(".message");
    const emptyState = elements.emptyState.parentElement === elements.messages
      ? elements.emptyState
      : null;
    const latestControl = elements.messages.querySelector("#load-latest-messages")
      ?.closest(".history-control");
    const before = firstMessage ?? emptyState ?? latestControl;
    if (before) {
      elements.messages.insertBefore(row, before);
    } else {
      elements.messages.append(row);
    }
  }
  const latestButton = elements.messages.querySelector("#load-latest-messages");
  if (latestButton) {
    latestButton.disabled = conversation.historyLoading || conversation.loading;
  }
  elements.messages.setAttribute("aria-busy", String(conversation.historyLoading === true));
  syncMessageEmptyState(conversation);
}

function renderHistoryStatusInPlace(conversation) {
  if (!isActiveConversation(conversation)) {
    return;
  }
  if (
    renderedMessagesConversation !== conversation ||
    conversation.renderedMessageCount !== conversation.messages.length ||
    elements.messages.querySelectorAll(".message").length !== conversation.messages.length
  ) {
    renderMessages(conversation);
    return;
  }
  const anchor = captureMessageScrollAnchor();
  syncOlderHistoryControl(conversation);
  restoreMessageScrollAnchor(conversation, anchor);
  updateScrollToBottomButton();
}

function updateScrollToBottomButton() {
  const conversation = activeConversation();
  const visible = conversation?.loading === false &&
    conversation.messages.length > 0 &&
    (!messagesAreAtBottom() || conversation.newerHistoryHidden);
  elements.scrollToBottom.hidden = !visible;
  elements.scrollToBottom.disabled = !visible;
}

function updateMessagesInPlace(conversation, messages) {
  if (conversation.renderedMessageCount !== conversation.messages.length) {
    return false;
  }
  const articlesByIndex = new Map();
  elements.messages.querySelectorAll(".message").forEach((article) => {
    const index = Number(article.dataset.messageIndex);
    if (Number.isInteger(index)) {
      articlesByIndex.set(index, article);
    }
  });
  const updates = Array.from(messages, (message) => {
    const index = conversation.messages.indexOf(message);
    const article = articlesByIndex.get(index);
    const body = article?.querySelector(".message-body");
    if (!body || !article) {
      return null;
    }
    return { article, body, message };
  });
  if (updates.some((update) => !update)) {
    return false;
  }

  const wasAtBottom = messagesAreAtBottom() && !conversation.preserveHistoryAnchor;
  const previousScrollTop = elements.messages.scrollTop;
  const previousScrollLeft = elements.messages.scrollLeft;
  const preservedSelection = preserveMessageTextSelection(conversation);
  for (const update of updates) {
    renderMessageBody(update.body, update.message);
    renderMessageTimestamp(update.article, update.message);
    syncMessageBranchButton(update.article, update.message);
  }
  if (wasAtBottom) {
    elements.messages.scrollTop = elements.messages.scrollHeight;
  } else {
    elements.messages.scrollTop = previousScrollTop;
    elements.messages.scrollLeft = previousScrollLeft;
  }
  restoreMessageSelectionHighlight();
  restoreMessageTextSelection(preservedSelection);
  updateScrollToBottomButton();
  conversation.lastScrollTop = elements.messages.scrollTop;
  return true;
}

function renderMessageSelectionSummary(message, messageIndex) {
  const selections = message.selections ?? [];
  if (message.role !== "user" || selections.length === 0) {
    return null;
  }

  const row = document.createElement("div");
  row.className = "message-selection-row";

  for (const selection of selections) {
    if (!selection.question) {
      continue;
    }
    const pair = document.createElement("button");
    pair.type = "button";
    pair.className = "message-selection-pair";
    pair.title = `Jump to Selection ${selection.number}`;
    pair.append(renderSelectionPassage(selection));
    pair.addEventListener("click", () => jumpToSelection(selection));
    row.append(pair);
  }
  const quotes = selections.filter((selection) => !selection.question);
  if (quotes.length === 0) {
    return row;
  }

  const summary = document.createElement("button");
  summary.type = "button";
  summary.className = "message-selection-summary";
  summary.title = quotes.length === 1
    ? "Jump to the selected text"
    : "Choose a selected passage";
  summary.setAttribute(
    "aria-label",
    quotes.length === 1
      ? "Jump to selected text in this message"
      : `Show ${quotes.length} selections attached to this message`
  );
  summary.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-5 4v-4a2 2 0 0 1-3-2V6a2 2 0 0 1 2-2Z"></path><path d="M9 8h6m-6 3h4"></path></svg>';
  const label = document.createElement("span");
  label.textContent = `${quotes.length} selection${quotes.length === 1 ? "" : "s"}`;
  summary.append(label);

  let menu = null;
  if (quotes.length > 1) {
    menu = document.createElement("div");
    menu.className = "message-selection-menu";
    menu.id = `message-selection-menu-${messageIndex}`;
    menu.setAttribute("role", "group");
    menu.setAttribute("aria-label", "Selections attached to this message");
    menu.hidden = true;
    summary.setAttribute("aria-controls", menu.id);
    summary.setAttribute("aria-expanded", "false");
    for (const selection of quotes) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "message-selection-option";
      option.setAttribute(
        "aria-label",
        `Jump to Selection ${selection.number} at its source`
      );
      const optionLabel = document.createElement("span");
      optionLabel.className = "message-selection-option-label";
      optionLabel.textContent = `Selection ${selection.number}`;
      const optionText = document.createElement("span");
      optionText.className = "message-selection-option-text";
      optionText.textContent = selection.text;
      option.append(optionLabel, optionText);
      option.addEventListener("click", () => {
        menu.hidden = true;
        summary.setAttribute("aria-expanded", "false");
        jumpToSelection(selection);
      });
      menu.append(option);
    }
  }

  summary.addEventListener("click", () => {
    if (quotes.length === 1) {
      jumpToSelection(quotes[0]);
      return;
    }
    menu.hidden = !menu.hidden;
    summary.setAttribute("aria-expanded", String(!menu.hidden));
  });
  row.append(summary);
  if (menu) {
    row.append(menu);
  }
  return row;
}

function messageCanBranch(message) {
  return state.branchingAvailable &&
    message.role === "assistant" &&
    message.completed === true &&
    typeof message.nativeMessageId === "string" &&
    message.nativeMessageId.length > 0;
}

function createBranchButton(message) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-copy message-branch";
  button.innerHTML = branchIconMarkup;
  button.title = branchLabel;
  button.setAttribute("aria-label", branchLabel);
  button.addEventListener("click", () => {
    void branchConversationFromReply(message, button);
  });
  return button;
}

function syncMessageBranchButton(article, message) {
  const button = article.querySelector(".message-branch");
  if (messageCanBranch(message)) {
    if (!button) {
      article.querySelector(".message-header").append(createBranchButton(message));
    }
  } else {
    button?.remove();
  }
}

function createMessageArticle(message, index) {
  const article = document.createElement("article");
  article.className = `message ${message.role}`;
  if (Array.isArray(message.plan)) {
    article.classList.add("plan");
  }
  article.dataset.messageIndex = String(index);
  article.dataset.messageKey = messageIdentity(message) ?? "";
  const header = document.createElement("div");
  header.className = "message-header";
  const label = document.createElement("div");
  label.className = "message-label";
  label.textContent = message.role === "user"
    ? "You"
    : message.role === "tool"
      ? "Thinking"
      : Array.isArray(message.plan)
        ? "Plan"
        : "Copilot";
  header.append(label);
  if (message.role === "user" || message.role === "assistant") {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "message-copy";
    copy.innerHTML = copyIconMarkup;
    copy.title = "Copy message";
    copy.setAttribute(
      "aria-label",
      message.role === "user" ? "Copy your message" : "Copy Copilot response"
    );
    copy.addEventListener("click", () => {
      void copyMessage(message, copy);
    });
    header.append(copy);
    if (messageCanBranch(message)) {
      header.append(createBranchButton(message));
    }
  }
  const body = document.createElement("div");
  body.className = "message-body";
  renderMessageBody(body, message);
  article.append(header);
  const selectionSummary = renderMessageSelectionSummary(message, index);
  if (selectionSummary) {
    article.append(selectionSummary);
  }
  article.append(body);
  renderMessageTimestamp(article, message);
  return article;
}

function updateMessageArticleIndex(article, index) {
  article.dataset.messageIndex = String(index);
  const menu = article.querySelector(".message-selection-menu");
  if (menu) {
    menu.id = `message-selection-menu-${index}`;
    article.querySelector(".message-selection-summary")
      ?.setAttribute("aria-controls", menu.id);
  }
}

function renderHistoryPageInPlace(
  conversation,
  addedMessages,
  modifiedMessages,
  panelScrollPositions,
  existingArticleIndexes
) {
  if (!isActiveConversation(conversation)) {
    return;
  }
  const existingArticles = [...elements.messages.querySelectorAll(".message")];
  const previousMessageCount = conversation.messages.length - addedMessages.length;
  if (
    renderedMessagesConversation !== conversation ||
    conversation.renderedMessageCount !== previousMessageCount ||
    existingArticles.length !== previousMessageCount
  ) {
    renderMessages(conversation);
    return;
  }

  const anchor = captureMessageScrollAnchor();
  const preservedSelection = preserveMessageTextSelection(conversation);
  for (const article of existingArticles) {
    const previousIndex = existingArticleIndexes.get(article);
    if (!Number.isInteger(previousIndex)) {
      renderMessages(conversation);
      return;
    }
    const index = previousIndex + addedMessages.length;
    const message = conversation.messages[index];
    if (!message) {
      renderMessages(conversation);
      return;
    }
    updateMessageArticleIndex(article, index);
    if (modifiedMessages.has(message)) {
      const body = article.querySelector(".message-body");
      if (body) {
        renderMessageBody(body, message);
        renderMessageTimestamp(article, message);
        syncMessageBranchButton(article, message);
        restoreMessagePanelScroll(article, message, panelScrollPositions);
      }
    }
  }

  const fragment = document.createDocumentFragment();
  const newArticles = [];
  addedMessages.forEach((message, index) => {
    const article = createMessageArticle(message, index);
    fragment.append(article);
    newArticles.push({ article, message });
  });
  if (conversation.messages.length > 0) {
    elements.emptyState.hidden = true;
    if (elements.emptyState.parentElement === elements.messages) {
      elements.emptyState.remove();
    }
  }
  const latestControl = elements.messages.querySelector("#load-latest-messages")
    ?.closest(".history-control");
  elements.messages.insertBefore(fragment, existingArticles[0] ?? latestControl ?? null);
  for (const { article, message } of newArticles) {
    restoreMessagePanelScroll(article, message, panelScrollPositions);
  }
  syncMessageEmptyState(conversation);
  elements.messages.setAttribute("aria-busy", String(conversation.historyLoading === true));
  const latestButton = elements.messages.querySelector("#load-latest-messages");
  if (latestButton) {
    latestButton.disabled = conversation.historyLoading || conversation.loading;
  }
  conversation.renderedMessageCount = conversation.messages.length;
  restoreMessageScrollAnchor(conversation, anchor);
  restoreMessageSelectionHighlight();
  restoreMessageTextSelection(preservedSelection);
  updateScrollToBottomButton();
}

function renderMessages(conversation = activeConversation()) {
  if (conversation !== activeConversation()) {
    return;
  }
  const isRenderedConversation = renderedMessagesConversation === conversation;
  const preservedSelection = preserveMessageTextSelection(conversation);
  if (!isRenderedConversation) {
    clearMessageSelectionHighlight();
  }
  const wasAtBottom = conversation?.scrollToLatest ||
    (isRenderedConversation
      ? messagesAreAtBottom() && !conversation?.preserveHistoryAnchor
      : conversation?.lastScrollAtBottom === true);
  const previousScrollTop = isRenderedConversation
    ? elements.messages.scrollTop
    : conversation?.lastScrollTop ?? 0;
  const previousScrollLeft = isRenderedConversation ? elements.messages.scrollLeft : 0;
  const viewportTop = elements.messages.getBoundingClientRect().top;
  const anchorArticle = isRenderedConversation
    ? [...elements.messages.querySelectorAll(".message")]
      .find((article) => article.getBoundingClientRect().bottom > viewportTop + 1)
    : null;
  const anchorKey = anchorArticle?.dataset.messageKey;
  const anchorOffset = anchorArticle?.getBoundingClientRect().top - viewportTop;
  const panelScrollPositions = captureMessagePanelScroll(conversation);
  elements.messages.replaceChildren();
  renderedMessagesConversation = conversation;
  if (conversation) {
    conversation.renderedMessageCount = conversation.messages.length;
  }
  if (conversation?.loading === true) {
    clearMessageSelectionHighlight();
    hideAskSelection();
    elements.loadingState.hidden = false;
    elements.messages.append(elements.loadingState);
    elements.emptyState.hidden = true;
    elements.messages.setAttribute("aria-busy", "true");
    updateScrollToBottomButton();
    return;
  }

  elements.loadingState.hidden = true;
  elements.messages.setAttribute("aria-busy", String(conversation?.historyLoading === true));
  if (conversation?.historyWarning) {
    const warning = document.createElement("div");
    warning.className = "history-control";
    warning.setAttribute("role", "status");
    warning.textContent = conversation.historyWarning;
    elements.messages.append(warning);
  }
  renderBranchOrigin(conversation);
  if (!conversation || conversation.messages.length === 0) {
    clearMessageSelectionHighlight();
    hideAskSelection();
    if (conversation?.history?.hasMore) {
      renderHistoryControl(conversation);
      elements.emptyState.hidden = true;
      updateScrollToBottomButton();
      return;
    }
    elements.messages.append(elements.emptyState);
    elements.emptyState.hidden = false;
    updateScrollToBottomButton();
    return;
  }

  elements.emptyState.hidden = true;
  renderHistoryControl(conversation);
  for (let index = 0; index < conversation.messages.length; index += 1) {
    const message = conversation.messages[index];
    const article = createMessageArticle(message, index);
    elements.messages.append(article);
    restoreMessagePanelScroll(article, message, panelScrollPositions);
  }
  renderHistoryControl(conversation, true);
  if (wasAtBottom) {
    elements.messages.scrollTop = elements.messages.scrollHeight;
  } else {
    elements.messages.scrollTop = previousScrollTop;
    elements.messages.scrollLeft = previousScrollLeft;
    const anchor = anchorKey ? [...elements.messages.querySelectorAll(".message")]
      .find((article) => article.dataset.messageKey === anchorKey) : null;
    if (anchor && Number.isFinite(anchorOffset)) {
      elements.messages.scrollTop += anchor.getBoundingClientRect().top - viewportTop - anchorOffset;
    }
  }
  restoreMessageSelectionHighlight();
  restoreMessageTextSelection(preservedSelection);
  updateScrollToBottomButton();
  conversation.lastScrollTop = elements.messages.scrollTop;
  conversation.lastScrollAtBottom = messagesAreAtBottom();
  conversation.scrollToLatest = false;
}

function setBusy(value, conversation = activeConversation()) {
  if (!conversation) {
    return;
  }
  conversation.busy = value;
  if (!value) {
    conversation.activePromptKey = null;
    conversation.cancelRequested = false;
    stopRecoveredPromptPolling(conversation);
    scheduleMessagesRender(conversation);
  } else {
    scheduleRecoveredPromptPolling(conversation);
  }
  renderSessionList();
  renderConnectionStatus();
  renderConversationControls();
}

function stopRecoveredPromptPolling(conversation = activeConversation()) {
  if (conversation?.recoveredPromptPollTimer !== null) {
    window.clearTimeout(conversation.recoveredPromptPollTimer);
    conversation.recoveredPromptPollTimer = null;
  }
}

function resetRecoveredPrompt(conversation = activeConversation()) {
  if (!conversation) {
    return;
  }
  stopRecoveredPromptPolling(conversation);
  conversation.recoveredPrompt = false;
  conversation.recoveredPromptId = null;
}

function clearStalePrompt(conversation, status = "Ready") {
  if (!conversation) {
    return;
  }

  const drainPromise = conversation.drainPromise;
  conversation.promptRunId += 1;
  if (conversation.promptRequestController) {
    conversation.promptRequestController.abort();
    conversation.promptRequestController = null;
  }
  resetRecoveredPrompt(conversation);
  setBusy(false, conversation);
  setStatus(status, conversation);

  if (conversation.promptQueue.length === 0) {
    return;
  }
  const restart = () => {
    if (!conversation.busy && conversation.promptQueue.length > 0) {
      void drainPromptQueue(conversation);
    }
  };
  if (drainPromise) {
    void drainPromise.then(restart, restart);
  } else {
    restart();
  }
}

function finishRecoveredPrompt(
  completion,
  conversation = conversationState(completion?.sessionId, false)
) {
  if (
    !conversation ||
    !conversation.recoveredPrompt ||
    completion.sessionId !== conversation.sessionId ||
    (
      conversation.recoveredPromptId &&
      completion.promptId !== conversation.recoveredPromptId
    )
  ) {
    return false;
  }

  resetRecoveredPrompt(conversation);
  setBusy(false, conversation);
  if (typeof completion.error === "string" && completion.error.length > 0) {
    showError(new Error(completion.error), conversation);
  } else {
    setStatus(conversationIsPaused(conversation) ? "Conversation paused" : promptCompletionStatus(completion.stopReason), conversation);
  }
  void refreshSessions().catch((error) => showError(error, conversation));
  if (conversation.promptQueue.length > 0) {
    void drainPromptQueue(conversation);
  }
  return true;
}

function promptCompletionStatus(reason) {
  if (reason === creditLimitStopReason) {
    return creditLimitStatus;
  }
  return reason === "paused" ? "Conversation paused" : reason === "cancelled" ? "Cancelled" : "Ready";
}

function scheduleRecoveredPromptPolling(conversation = activeConversation()) {
  if (
    !conversation ||
    conversation.recoveredPromptPollTimer !== null ||
    (!conversation.busy && !conversation.recoveredPrompt) ||
    !conversation.sessionId
  ) {
    return;
  }

  const sessionId = conversation.sessionId;
  const promptId = conversation.recoveredPromptId;
  conversation.recoveredPromptPollTimer = window.setTimeout(async () => {
    conversation.recoveredPromptPollTimer = null;
    if (
      (!conversation.busy && !conversation.recoveredPrompt) ||
      conversation.sessionId !== sessionId
    ) {
      return;
    }
    try {
      const request = beginServerPromptStateRequest();
      const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/status`);
      if (
        (!conversation.busy && !conversation.recoveredPrompt) ||
        conversation.sessionId !== sessionId
      ) {
        return;
      }
      const promptState = applyServerPromptState(sessionId, result, request);
      if (
        !promptState.busy ||
        (promptId && promptState.promptId !== promptId)
      ) {
        if (conversation.recoveredPrompt) {
          finishRecoveredPrompt({ sessionId, promptId }, conversation);
        } else {
          clearStalePrompt(conversation);
        }
        return;
      }
    } catch {
      // The SSE connection remains the primary completion signal; retry status
      // checks while it is temporarily unavailable.
    }
    scheduleRecoveredPromptPolling(conversation);
  }, 1000);
}

function setLoading(value, conversation = activeConversation()) {
  if (!conversation) {
    return;
  }
  conversation.loading = value;
  renderSessionList();
  if (isActiveConversation(conversation)) {
    renderConnectionStatus();
    renderConversationControls();
    if (!value) {
      pendingMessageUpdates.delete(conversation);
    }
    renderMessages(conversation);
  }
}

function setConfigurationBusy(value, conversation = activeConversation()) {
  if (!conversation) {
    return;
  }
  conversation.configurationBusy = value;
  renderSessionList();
  if (isActiveConversation(conversation)) {
    renderConversationControls();
  }
}

function addMessage(
  role,
  text,
  key = null,
  attachments = [],
  conversation = activeConversation() ?? state.composer,
  selections = []
) {
  if (!text && attachments.length === 0 && selections.length === 0) {
    return;
  }
  if (key && conversation.messageKeys.has(key)) {
    const message = conversation.messages[conversation.messageKeys.get(key)];
    if (message) {
      if (role === "user" && conversation.loading) {
        message.rawSelectionPromptText = (message.rawSelectionPromptText ?? message.text) + text;
        if (!message.selectionMetadataRestored) {
          message.text = message.rawSelectionPromptText;
          restoreSelectionMessageMetadata(message, conversation);
        }
      } else {
        message.text += text;
      }
      if (attachments.length > 0) {
        message.attachments = [...(message.attachments ?? []), ...attachments];
      }
      if (selections.length > 0) {
        message.selections = [
          ...(message.selections ?? []),
          ...selections.map(copySelectionReference)
        ];
      }
      scheduleMessagesRender(conversation, message);
      return;
    }
  }

  const message = {
    role,
    text: role === "user" ? splitWorkingDirectoryNote(text).text : text,
    attachments: [...attachments],
    displayKey: key ?? nextSyntheticMessageKey(role, conversation)
  };
  const restoreSelectionMetadata = selections.length === 0 &&
    role === "user" &&
    conversation.loading;
  if (selections.length > 0) {
    message.selections = selections.map(copySelectionReference);
    message.selectionMetadataRestored = true;
  } else if (restoreSelectionMetadata) {
    message.rawSelectionPromptText = text;
  }
  const index = conversation.messages.length;
  conversation.messages.push(message);
  if (key) {
    conversation.messageKeys.set(key, index);
  }
  if (restoreSelectionMetadata) {
    restoreSelectionMessageMetadata(message, conversation);
  }
  scheduleMessagesRender(conversation, message);
}

function contentText(content) {
  if (Array.isArray(content)) {
    return content.map((item) => contentText(item)).filter(Boolean).join("\n");
  }
  if (!content || typeof content !== "object") {
    return "";
  }
  if (typeof content.text === "string") {
    return content.text;
  }
  if (content.content && typeof content.content === "object") {
    return contentText(content.content);
  }
  return "";
}

function contentAttachment(content) {
  if (!content || typeof content !== "object") {
    return [];
  }
  const block = content.content && typeof content.content === "object"
    ? content.content
    : content;
  if (
    block.type === "image" &&
    typeof block.data === "string" &&
    typeof block.mimeType === "string"
  ) {
    return [{
      name: typeof block.name === "string" ? block.name : "Image",
      mimeType: block.mimeType,
      data: block.data
    }];
  }
  if (
    block.type === "resource" &&
    block.resource &&
    typeof block.resource === "object" &&
    typeof block.resource.blob === "string" &&
    typeof block.resource.mimeType === "string"
  ) {
    return [{
      name: typeof block.resource.name === "string"
        ? block.resource.name
        : "PDF attachment",
      mimeType: block.resource.mimeType,
      data: block.resource.blob
    }];
  }
  return [];
}

function nativeMessageKey(message) {
  return `native:${message.role}:${message.messageId}`;
}

function nativeMessageIsNewer(incoming, current) {
  const incomingComplete = incoming.completion === "completed";
  if (incomingComplete !== (current.completed === true)) {
    return incomingComplete;
  }
  const incomingTimestamp = typeof incoming.updatedAt === "string"
    ? Date.parse(incoming.updatedAt)
    : Number.NaN;
  const currentTimestamp = typeof current.nativeUpdatedAt === "string"
    ? Date.parse(current.nativeUpdatedAt)
    : Number.NaN;
  if (Number.isFinite(incomingTimestamp) && Number.isFinite(currentTimestamp)) {
    if (incomingTimestamp !== currentTimestamp) {
      return incomingTimestamp > currentTimestamp;
    }
    if (incoming.updatedAt !== current.nativeUpdatedAt) {
      return incoming.updatedAt > current.nativeUpdatedAt;
    }
  } else if (Number.isFinite(incomingTimestamp) || Number.isFinite(currentTimestamp)) {
    return Number.isFinite(incomingTimestamp);
  }
  return Number(incoming.revision) > Number(current.nativeRevision ?? 0);
}

function updateNativeMessageTurn(message, conversation) {
  const key = nativeMessageKey(message);
  if (message.role === "user") {
    startUserMessageTurn(key, conversation);
    return;
  }
  if (message.role === "assistant") {
    conversation.currentAssistantMessageKey = key;
    conversation.currentAssistantTurnKey = conversation.currentTurnKey;
    conversation.lastStreamRole = "assistant";
    // A visible reply ends the current Thinking panel; later reasoning starts a new one.
    conversation.currentToolGroupKey = null;
  }
}

const nativeReasoningApplied = new WeakMap();

// Session loads replay no ACP thought chunks, so persisted reasoning fills in loaded history.
function upsertNativeReasoning(record, conversation, assistantMessage) {
  const reasoningText = typeof record.reasoningText === "string"
    ? record.reasoningText
    : "";
  if (!conversation.loading || reasoningText.length === 0) {
    return;
  }
  let applied = nativeReasoningApplied.get(conversation.messages);
  if (!applied) {
    applied = new Set();
    nativeReasoningApplied.set(conversation.messages, applied);
  }
  if (applied.has(record.messageId)) {
    return;
  }

  const insertionIndex = assistantMessage
    ? conversation.messages.indexOf(assistantMessage)
    : conversation.messages.length;
  if (insertionIndex < 0) {
    return;
  }
  let group = conversation.messages[insertionIndex - 1]?.role === "tool"
    ? conversation.messages[insertionIndex - 1]
    : null;
  applied.add(record.messageId);
  // Cached thought chunks may be only a tail after replay-cache eviction.
  if (group?.acpThinking) {
    const cached = group.thinkingText ?? "";
    const merged = thinkingTextOverlap(reasoningText, cached) > 0
      ? mergeThinkingText(reasoningText, cached)
      : mergeThinkingText(cached, reasoningText);
    if (merged !== group.thinkingText) {
      group.thinkingText = merged;
      scheduleMessagesRender(conversation, group);
    }
    return;
  }

  let inserted = false;
  if (!group) {
    group = createToolGroup(`tool-group:native:${record.messageId}`);
    conversation.messages.splice(insertionIndex, 0, group);
    for (const [key, index] of conversation.messageKeys) {
      if (index >= insertionIndex) {
        conversation.messageKeys.set(key, index + 1);
      }
    }
    inserted = true;
  }
  group.lastPart = null;
  appendThinkingText(group, reasoningText);
  // Inserting shifts message indexes, so in-place article updates would target the wrong rows.
  scheduleMessagesRender(conversation, inserted ? null : group);
}

function ingestNativeMessage(record, conversation) {
  if (
    !record ||
    typeof record !== "object" ||
    (record.role !== "user" && record.role !== "assistant") ||
    typeof record.messageId !== "string" ||
    !record.messageId ||
    typeof record.eventId !== "string" ||
    !record.eventId
  ) {
    return;
  }
  if (conversation.nativeEventIds.has(record.eventId)) {
    return;
  }
  conversation.nativeEventIds.add(record.eventId);
  if (record.role === "user" && record.completion === "completed" &&
      typeof record.clientPromptId === "string") {
    try {
      const pending = readPendingSends().find((entry) => (
        entry.id === record.clientPromptId && entry.sessionId === conversation.sessionId
      ));
      if (pending && pending.nativeMessageId !== record.messageId) {
        pending.nativeMessageId = record.messageId;
        savePendingSend(pending);
      }
    } catch (error) {
      showError(new Error(`Unable to record message acceptance in browser storage: ${error.message}`), conversation);
    }
  }

  const key = nativeMessageKey(record);
  let index = conversation.messageKeys.get(key);
  let message = Number.isInteger(index) ? conversation.messages[index] : null;
  if (!message && record.role === "user" && typeof record.clientPromptId === "string") {
    index = conversation.messages.findIndex((candidate) => (
      candidate.role === "user" &&
      candidate.clientPromptId === record.clientPromptId
    ));
    message = index >= 0 ? conversation.messages[index] : null;
  }
  if (
    !message &&
    record.role === "assistant" &&
    hasNativeContent(record) &&
    typeof record.clientPromptId === "string"
  ) {
    const isFallback = (candidate) => (
      candidate.role === "assistant" &&
      candidate.clientPromptId === record.clientPromptId &&
      candidate.legacyFallback === true
    );
    if (record.historyRecovered === true) {
      const matches = conversation.messages.filter((candidate) => (
        isFallback(candidate) && candidate.text === record.content
      ));
      index = matches.length === 1 ? conversation.messages.indexOf(matches[0]) : -1;
    } else {
      index = conversation.messages.findIndex(isFallback);
    }
    message = index >= 0 ? conversation.messages[index] : null;
  }
  const attachments = Array.isArray(record.attachments)
    ? record.attachments.filter((attachment) => (
      attachment &&
      typeof attachment.name === "string" &&
      typeof attachment.mimeType === "string" &&
      typeof attachment.data === "string"
    )).map((attachment) => ({ ...attachment }))
    : [];
  const content = typeof record.content === "string" ? record.content : "";

  if (message) {
    const current = message.nativeMessageId
      ? message
      : { ...message, nativeRevision: 0 };
    if (!message.nativeMessageId || nativeMessageIsNewer(record, current)) {
      delete message.nativeHistoryFragment;
      const preserveOptimisticUser = record.role === "user" &&
        message.optimisticPrompt === true;
      if (!preserveOptimisticUser) {
        message.text = record.role === "assistant" &&
          record.completion === "completed" &&
          content.length === 0 &&
          typeof message.text === "string"
          ? message.text
          : content;
        if (attachments.length > 0 || !Array.isArray(message.attachments)) {
          message.attachments = attachments;
        }
      } else if (
        (!Array.isArray(message.attachments) || message.attachments.length === 0) &&
        attachments.length > 0
      ) {
        message.attachments = attachments;
      }
      message.completed = record.completion === "completed";
      if (typeof record.updatedAt === "string") {
        message.nativeUpdatedAt = record.updatedAt;
      }
      message.nativeRevision = Number(record.revision) || 0;
      if (
        message.completed &&
        typeof record.timestamp === "string" &&
        Number.isFinite(Date.parse(record.timestamp))
      ) {
        message.timestamp = record.timestamp;
      } else {
        delete message.timestamp;
      }
    }
    message.nativeMessageId = record.messageId;
    message.nativeEventId = record.eventId;
    message.legacyFallback = false;
    if (typeof record.clientPromptId === "string") {
      message.clientPromptId = record.clientPromptId;
      const metadata = (selectionMessageMetadata[conversation.sessionId] ?? [])
        .find((entry) => entry.clientPromptId === record.clientPromptId);
      if (record.role === "user" && metadata && metadata.messageId !== record.messageId) {
        metadata.messageId = record.messageId;
        writeSelectionMessageMetadata(metadata);
      }
    }
    if (Number.isInteger(index) && index >= 0) {
      conversation.messageKeys.set(key, index);
    }
    // A recovered completion can arrive after the next reply or tool group has started.
    if (record.historyRecovered !== true) {
      updateNativeMessageTurn(record, conversation);
    }
    if (record.role === "assistant") {
      upsertNativeReasoning(record, conversation, message);
    }
    scheduleMessagesRender(conversation, message);
    return;
  }

  if (!content && attachments.length === 0) {
    if (record.role === "assistant") {
      upsertNativeReasoning(record, conversation, null);
    }
    return;
  }
  message = {
    role: record.role,
    text: content,
    attachments,
    nativeMessageId: record.messageId,
    nativeEventId: record.eventId,
    nativeRevision: Number(record.revision) || 0,
    completed: record.completion === "completed"
  };
  if (typeof record.updatedAt === "string") {
    message.nativeUpdatedAt = record.updatedAt;
  }
  if (
    message.completed &&
    typeof record.timestamp === "string" &&
    Number.isFinite(Date.parse(record.timestamp))
  ) {
    message.timestamp = record.timestamp;
  }
  if (typeof record.clientPromptId === "string") {
    message.clientPromptId = record.clientPromptId;
  }
  if (record.role === "user") {
    message.rawSelectionPromptText = content;
    message.text = splitWorkingDirectoryNote(content).text;
  }
  index = conversation.messages.length;
  conversation.messages.push(message);
  conversation.messageKeys.set(key, index);
  if (record.role === "user") {
    restoreSelectionMessageMetadata(message, conversation);
  }
  updateNativeMessageTurn(record, conversation);
  if (record.role === "assistant") {
    upsertNativeReasoning(record, conversation, message);
  }
  scheduleMessagesRender(conversation, message);
}

function handleNativeMessage(params) {
  if (!params || typeof params.sessionId !== "string") {
    return;
  }
  const conversation = conversationState(params.sessionId);
  if (conversation.newerHistoryHidden) {
    return;
  }
  conversation.nativeMessagesActive = true;
  conversation.nativeModeKnown = true;
  if (!conversation.history) {
    conversation.history = { hasMore: !conversation.loaded, cursor: null, oversized: false };
  }
  if (conversation.loading) {
    if (Number.isSafeInteger(params.updateSequence)) {
      const indexes = [];
      conversation.pendingNativeMessages.forEach((message, index) => {
        if (message.role === params.role && message.messageId === params.messageId) {
          indexes.push(index);
        }
      });
      const firstIndex = indexes[0];
      const latestIndex = indexes.at(-1);
      const latest = conversation.pendingNativeMessages[latestIndex];
      if (latest?.completion === "completed" && params.completion !== "completed") {
        return;
      }
      // Keep the first visible position and latest cumulative text, not every growing snapshot.
      if (indexes.length > 1 || (firstIndex !== undefined &&
          !hasNativeContent(conversation.pendingNativeMessages[firstIndex]))) {
        conversation.pendingNativeMessages[latestIndex] = params;
      } else {
        conversation.pendingNativeMessages.push(params);
      }
      return;
    }
    const previous = conversation.pendingNativeMessages.findIndex((message) => (
      message.role === params.role && message.messageId === params.messageId
    ));
    if (previous >= 0) {
      if (params.completion === "completed" ||
          conversation.pendingNativeMessages[previous].completion !== "completed") {
        conversation.pendingNativeMessages[previous] = params;
      }
    } else {
      conversation.pendingNativeMessages.push(params);
    }
    return;
  }
  ingestNativeMessage(params, conversation);
}

function replayChatRole(update) {
  if (update?.sessionUpdate === "user_message_chunk") {
    return "user";
  }
  if (update?.sessionUpdate === "agent_message_chunk") {
    return "assistant";
  }
  return null;
}

function hasNativeContent(message) {
  return Boolean(
    message &&
    (
      (typeof message.content === "string" && message.content.length > 0) ||
      (Array.isArray(message.attachments) && message.attachments.length > 0)
    )
  );
}

function splitReplayTurns(replayUpdates) {
  const turns = [{ entries: [], clientPromptId: null }];
  let previousMarker = null;
  for (const params of replayUpdates) {
    const update = params?.update;
    if (!update) {
      continue;
    }
    const role = replayChatRole(update);
    let startsGroup = false;
    if (role) {
      const messageId = typeof update.messageId === "string" ||
        typeof update.messageId === "number"
        ? String(update.messageId)
        : null;
      startsGroup = !previousMarker ||
        previousMarker.role !== role ||
        (
          messageId !== null &&
          previousMarker.messageId !== null &&
          messageId !== previousMarker.messageId
        );
      previousMarker = { role, messageId };
    } else {
      previousMarker = null;
    }
    if (role === "user" && startsGroup) {
      turns.push({
        entries: [],
        clientPromptId: typeof params.clientPromptId === "string" ? params.clientPromptId : null,
        command: params.nativeCommand === true
      });
    }
    turns[turns.length - 1].entries.push({ params, role, startsGroup });
  }
  return turns;
}

function splitNativeTurns(nativeMessages) {
  const turns = [{ user: null, assistants: [] }];
  for (const message of nativeMessages) {
    if (message?.role === "user") {
      turns.push({ user: message, assistants: [] });
    } else if (message?.role === "assistant") {
      turns[turns.length - 1].assistants.push(message);
    }
  }
  return turns;
}

// ACP text groups are separated by tool calls, whose IDs match native toolRequests.
function matchTurnAssistants(replayTurn, nativeTurn) {
  const matches = new Map();
  if (!nativeTurn) {
    return matches;
  }
  const replayToolIds = new Set(replayTurn.entries
    .filter((entry) => !entry.role && entry.params.update.sessionUpdate === "tool_call")
    .map((entry) => entry.params.update.toolCallId)
    .filter((toolCallId) => typeof toolCallId === "string"));

  const nativeSlots = [[]];
  const anchorByToolId = new Map();
  for (const message of nativeTurn.assistants) {
    if (hasNativeContent(message)) {
      nativeSlots[nativeSlots.length - 1].push(message);
    }
    const anchors = (Array.isArray(message.toolCallIds) ? message.toolCallIds : [])
      .filter((toolCallId) => replayToolIds.has(toolCallId));
    if (anchors.length > 0) {
      for (const toolCallId of anchors) {
        anchorByToolId.set(toolCallId, nativeSlots.length - 1);
      }
      nativeSlots.push([]);
    }
  }

  const replaySlots = [[]];
  let groupIndex = -1;
  for (const entry of replayTurn.entries) {
    if (entry.role === "assistant" && entry.startsGroup) {
      groupIndex += 1;
      replaySlots[replaySlots.length - 1].push(groupIndex);
      continue;
    }
    const toolCallId = entry.params.update.toolCallId;
    if (entry.role || entry.params.update.sessionUpdate !== "tool_call") {
      continue;
    }
    const nativeSlot = anchorByToolId.get(toolCallId);
    if (nativeSlot === undefined || nativeSlot < replaySlots.length - 1) {
      continue;
    }
    if (nativeSlot !== replaySlots.length - 1) {
      return new Map();
    }
    replaySlots.push([]);
  }
  if (replaySlots.length !== nativeSlots.length) {
    return new Map();
  }

  for (const [slotIndex, groups] of replaySlots.entries()) {
    const natives = nativeSlots[slotIndex];
    if (groups.length === 1 && natives.length > 0) {
      matches.set(groups[0], natives);
    } else if (groups.length === natives.length) {
      groups.forEach((group, index) => matches.set(group, [natives[index]]));
    }
  }
  return matches;
}

function alignReplayTurns(replayTurns, nativeTurns) {
  const pairs = new Map([[0, nativeTurns[0]]]);
  // Commands such as /mcp reload are never recorded natively, so they take no native turn.
  const candidates = replayTurns
    .map((turn, index) => index)
    .filter((index) => index > 0 && !replayTurns[index].command);
  const anchors = [];
  let lastNativeIndex = 0;
  for (const [position, replayIndex] of candidates.entries()) {
    const clientPromptId = replayTurns[replayIndex].clientPromptId;
    if (!clientPromptId) {
      continue;
    }
    const nativeIndex = nativeTurns.findIndex((turn, index) => (
      index > lastNativeIndex && turn.user?.clientPromptId === clientPromptId
    ));
    if (nativeIndex > 0) {
      anchors.push([position, nativeIndex]);
      lastNativeIndex = nativeIndex;
    }
  }
  anchors.push([candidates.length, nativeTurns.length]);

  let previousPosition = -1;
  let previousNativeIndex = 0;
  for (const [position, nativeIndex] of anchors) {
    const replayCount = position - previousPosition - 1;
    const nativeCount = nativeIndex - previousNativeIndex - 1;
    if (replayCount === nativeCount) {
      for (let offset = 1; offset <= replayCount; offset += 1) {
        pairs.set(candidates[previousPosition + offset], nativeTurns[previousNativeIndex + offset]);
      }
    }
    if (position < candidates.length) {
      pairs.set(candidates[position], nativeTurns[nativeIndex]);
    }
    previousPosition = position;
    previousNativeIndex = nativeIndex;
  }
  return pairs;
}

function replayNativeHistory(replayUpdates, nativeMessages, conversation) {
  if (!conversation.nativeMessagesActive) {
    for (const replayUpdate of replayUpdates) {
      handleSessionUpdate(replayUpdate, conversation.sessionId, conversation);
    }
    return;
  }
  if (!replayUpdates.some((params) => replayChatRole(params?.update))) {
    for (const replayUpdate of replayUpdates) {
      handleSessionUpdate(replayUpdate, conversation.sessionId, conversation);
    }
    for (const nativeMessage of nativeMessages) {
      ingestNativeMessage(nativeMessage, conversation);
    }
    return;
  }

  const replayTurns = splitReplayTurns(replayUpdates);
  const nativeTurns = splitNativeTurns(nativeMessages);
  const pairs = alignReplayTurns(replayTurns, nativeTurns);
  // Tool-round messages usually have no text, so their reasoning is placed with their tool calls.
  const reasoningByToolCall = new Map();
  for (const message of nativeMessages) {
    if (message?.role !== "assistant" || !Array.isArray(message.toolCallIds)) {
      continue;
    }
    for (const toolCallId of message.toolCallIds) {
      reasoningByToolCall.set(toolCallId, message);
    }
  }
  let fallbackMessageNumber = 0;

  for (const [turnIndex, replayTurn] of replayTurns.entries()) {
    const nativeTurn = pairs.get(turnIndex) ?? null;
    const userMatched = Boolean(nativeTurn?.user && hasNativeContent(nativeTurn.user));
    const assistantMatches = matchTurnAssistants(replayTurn, nativeTurn);
    let groupIndex = -1;
    let fallbackMessageId = null;

    for (const entry of replayTurn.entries) {
      const { params, role, startsGroup } = entry;
      if (role === "assistant" && startsGroup) {
        groupIndex += 1;
      }
      const matched = role === "user" ? userMatched : assistantMatches.has(groupIndex);
      if (!role || matched) {
        handleSessionUpdate(params, conversation.sessionId, conversation);
        const nativeToolMessage = !role && params.update.sessionUpdate === "tool_call"
          ? reasoningByToolCall.get(params.update.toolCallId)
          : undefined;
        if (nativeToolMessage) {
          upsertNativeReasoning(nativeToolMessage, conversation, null);
        }
        if (role === "user" && startsGroup) {
          ingestNativeMessage(nativeTurn.user, conversation);
        } else if (role === "assistant" && startsGroup) {
          for (const nativeMessage of assistantMatches.get(groupIndex)) {
            ingestNativeMessage(nativeMessage, conversation);
          }
        }
        continue;
      }
      // Unmatched chat stays as untimed ACP text instead of shifting or duplicating native messages.
      if (startsGroup) {
        fallbackMessageNumber += 1;
        fallbackMessageId = `history-fallback:${role}:${fallbackMessageNumber}`;
      }
      const update = params.update;
      handleSessionUpdate({
        ...params,
        ...(replayTurn.command ? { nativeCommand: true } : { nativeFallback: true }),
        update: {
          ...update,
          ...(typeof update.messageId === "string" || typeof update.messageId === "number"
            ? {}
            : { messageId: fallbackMessageId })
        }
      }, conversation.sessionId, conversation);
    }
  }
}

function replayPagedNativeHistory(replayUpdates, nativeMessages, conversation) {
  const messagesByKey = new Map(nativeMessages.map((message) => [
    `${message.role}:${message.messageId}`,
    message
  ]));
  const cachedReasoning = new Map();
  for (const params of replayUpdates) {
    const update = params?.update;
    if (
      update?.sessionUpdate !== "agent_thought_chunk" ||
      (typeof update.messageId !== "string" && typeof update.messageId !== "number")
    ) {
      continue;
    }
    const messageId = String(update.messageId);
    const text = contentText(update.content);
    if (text) {
      cachedReasoning.set(messageId, `${cachedReasoning.get(messageId) ?? ""}${text}`);
    }
  }
  for (const [messageId, text] of cachedReasoning) {
    const message = messagesByKey.get(`assistant:${messageId}`);
    if (message && !message.reasoningText) {
      message.reasoningText = text;
    }
  }
  const ingested = new Set();
  for (const params of replayUpdates) {
    const update = params?.update;
    if (!update) {
      continue;
    }
    const role = replayChatRole(update);
    const messageId = typeof update.messageId === "string" ||
      typeof update.messageId === "number"
      ? String(update.messageId)
      : undefined;
    if (role && messageId) {
      const key = `${role}:${messageId}`;
      const message = messagesByKey.get(key);
      if (message) {
        if (!ingested.has(key)) {
          ingestNativeMessage(message, conversation);
          ingested.add(key);
        }
      } else if (params.nativeCommand === true || params.nativeFallback === true) {
        handleSessionUpdate(params, conversation.sessionId, conversation);
      }
      continue;
    }
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (typeof params.afterMessageId === "string") {
        handleSessionUpdate(params, conversation.sessionId, conversation);
      }
      continue;
    }
    if (params.nativeCommand === true || params.nativeFallback === true || !role) {
      handleSessionUpdate(params, conversation.sessionId, conversation);
    }
  }
  for (const [key, message] of messagesByKey) {
    if (!ingested.has(key)) {
      ingestNativeMessage(message, conversation);
    }
  }
  for (const record of nativeMessages) {
    if (record?.role !== "assistant" || record.completion !== "streaming") {
      continue;
    }
    const index = conversation.messageKeys.get(nativeMessageKey(record));
    const message = Number.isInteger(index) ? conversation.messages[index] : null;
    if (message?.completed === false) {
      message.nativeHistoryFragment = true;
    }
  }
}

function handleSessionUpdate(params, expectedSessionId = null, targetConversation = null) {
  if (
    !params ||
    params._replay === true ||
    !params.update
  ) {
    return;
  }
  const sessionId = typeof params.sessionId === "string"
    ? params.sessionId
    : expectedSessionId;
  if (!sessionId || (expectedSessionId && sessionId !== expectedSessionId)) {
    return;
  }
  const conversation = targetConversation ?? conversationState(sessionId);
  const update = params.update;
  if (!targetConversation && conversation.loading && Number.isSafeInteger(params.updateSequence) && [
    "user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call",
    "tool_call_update", "plan"
  ].includes(update.sessionUpdate)) {
    conversation.pendingSessionUpdates.push(params);
    return;
  }
  if (conversation.newerHistoryHidden && [
    "user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call",
    "tool_call_update", "plan"
  ].includes(update.sessionUpdate)) {
    return;
  }
  const acpOnly = params.nativeFallback === true || params.nativeCommand === true;
  const chatRole = update.sessionUpdate === "user_message_chunk"
    ? "user"
    : update.sessionUpdate === "agent_message_chunk"
      ? "assistant"
      : null;
  if (acpOnly) {
    conversation.nativeModeKnown = true;
  } else if (
    chatRole &&
    !conversation.nativeModeKnown &&
    state.nativeMessageHistoryAvailable
  ) {
    streamMessageKey(chatRole, update, conversation);
    return;
  }
  const appendsText = update.sessionUpdate === "agent_thought_chunk" ||
    (chatRole && (!conversation.nativeMessagesActive || acpOnly));
  const sourceSequence = params.sourceUpdateSequence ?? params.updateSequence;
  if (appendsText && Number.isSafeInteger(sourceSequence)) {
    const identity = `${params.updateScope ?? state.requestScope}:${sourceSequence}`;
    if (conversation.renderedSessionUpdates.has(identity)) {
      return;
    }
    conversation.renderedSessionUpdates.add(identity);
    if (conversation.renderedSessionUpdates.size > 1000) {
      conversation.renderedSessionUpdates.delete(conversation.renderedSessionUpdates.values().next().value);
    }
  }
  switch (update.sessionUpdate) {
    case "user_message_chunk": {
      const optimisticMessage = typeof params.clientPromptId === "string"
        ? conversation.messages.find((message) => (
          message.role === "user" &&
          message.clientPromptId === params.clientPromptId
        ))
        : null;
      if (optimisticMessage) {
        startUserMessageTurn(
          optimisticMessage.localMessageKey ??
            `local-user:${params.clientPromptId}`,
          conversation
        );
        break;
      }
      const key = streamMessageKey("user", update, conversation);
      if (!conversation.nativeMessagesActive || acpOnly) {
        addMessage(
          "user",
          contentText(update.content),
          key,
          contentAttachment(update.content),
          conversation
        );
        if (acpOnly) {
          const index = conversation.messageKeys.get(key);
          const fallbackMessage = Number.isInteger(index)
            ? conversation.messages[index]
            : null;
          if (fallbackMessage) {
            fallbackMessage.legacyFallback = true;
            if (typeof params.clientPromptId === "string") {
              fallbackMessage.clientPromptId = params.clientPromptId;
            }
          }
        }
      }
      break;
    }
    case "agent_message_chunk": {
      const key = streamMessageKey("assistant", update, conversation);
      if (!conversation.nativeMessagesActive || acpOnly) {
        addMessage("assistant", contentText(update.content), key, [], conversation);
        if (acpOnly) {
          const index = conversation.messageKeys.get(key);
          const fallbackMessage = Number.isInteger(index)
            ? conversation.messages[index]
            : null;
          if (fallbackMessage) {
            fallbackMessage.legacyFallback = true;
            if (typeof params.clientPromptId === "string") {
              fallbackMessage.clientPromptId = params.clientPromptId;
            }
          }
        }
      }
      break;
    }
    case "agent_thought_chunk":
      upsertThinking(update, conversation);
      break;
    case "tool_call":
    case "tool_call_update":
      upsertToolActivity(update, conversation);
      break;
    case "plan":
      conversation.lastStreamRole = "system";
      upsertPlan(update, conversation);
      break;
    case "usage_update":
      applyContextUsage(update, conversation);
      if (promptIsActive(conversation)) {
        setStatus("Copilot is working...", conversation);
      }
      break;
    case "config_option_update":
      conversation.configOptions = Array.isArray(update.configOptions)
        ? update.configOptions
        : [];
      if (isActiveConversation(conversation)) {
        renderConfigurationControls();
      }
      break;
    case "session_info_update": {
      const session = state.sessions.find((item) => item.sessionId === sessionId);
      if (session) {
        const customTitle = conversation.activeSessionTitleOverride ||
          (typeof session.customTitle === "string" ? session.customTitle : "");
        if (typeof update.title === "string") {
          if (customTitle) {
            session.title = customTitle;
          } else if (update.title !== "New conversation") {
            session.title = update.title;
            conversation.activeSessionTitleOverride = update.title;
            conversation.activeSessionIsNew = false;
          } else if (!conversation.activeSessionTitleOverride) {
            session.title = update.title;
          }
        }
        if (isActiveConversation(conversation)) {
          renderConversationControls();
        }
        renderSessionList();
      }
      break;
    }
    default:
      break;
  }
}

function handleRawSessionEvent(params) {
  if (
    !params ||
    typeof params.sessionId !== "string" ||
    typeof params.type !== "string" ||
    !params.data ||
    typeof params.data !== "object"
  ) {
    return;
  }
  const conversation = conversationState(params.sessionId);
  let usageChanged = false;

  if (params.type === "assistant.usage") {
    const totalNanoAiu = params.data.copilotUsage &&
      typeof params.data.copilotUsage === "object"
      ? params.data.copilotUsage.totalNanoAiu
      : undefined;
    if (typeof totalNanoAiu === "number" && Number.isFinite(totalNanoAiu)) {
      conversation.usage.aicNano = (conversation.usage.aicNano ?? 0) + totalNanoAiu;
      usageChanged = true;
    }
  } else if (params.type === "session.usage_checkpoint") {
    if (
      typeof params.data.totalNanoAiu === "number" &&
      Number.isFinite(params.data.totalNanoAiu)
    ) {
      conversation.usage.aicNano = params.data.totalNanoAiu;
      usageChanged = true;
    }
  } else if (params.type === "session.session_limits_changed") {
    const maxAiCredits = params.data.sessionLimits &&
      typeof params.data.sessionLimits === "object"
      ? params.data.sessionLimits.maxAiCredits
      : undefined;
    conversation.usage.aicLimit = typeof maxAiCredits === "number" &&
      Number.isFinite(maxAiCredits)
      ? maxAiCredits * 1_000_000_000
      : null;
    usageChanged = true;
  }
  if (usageChanged) {
    conversation.usageRevision += 1;
    void refreshQuota();
  }
  renderUsage(conversation);
}

function permissionOptionLabel(option) {
  if (!option || typeof option !== "object") {
    return "Choose";
  }
  return typeof option.name === "string" ? option.name : String(option.optionId ?? "Choose");
}

function showPermissionRequest(event) {
  const params = event.params ?? {};
  const toolCall = params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {};
  const options = Array.isArray(params.options) ? params.options : [];
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : null;
  if (!sessionId) {
    return;
  }
  const conversation = conversationState(sessionId);
  conversation.pendingPermission = {
    requestId: event.requestId,
    sessionId,
    context: event.context,
    options
  };
  state.permissionDialogSessionId = sessionId;

  elements.permissionTitle.textContent = "Permission requested";
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  const toolDescription = typeof toolCall.title === "string"
    ? toolCall.title
    : "Copilot wants permission to use a tool.";
  elements.permissionDescription.textContent = session && sessionId !== state.activeSessionId
    ? `${conversationTitleForDisplay(session)}: ${toolDescription}`
    : toolDescription;
  elements.permissionOptions.replaceChildren();
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "permission-option";
    button.textContent = permissionOptionLabel(option);
    button.addEventListener("click", () => choosePermission(option.optionId));
    elements.permissionOptions.append(button);
  }
  if (typeof elements.permissionDialog.showModal === "function") {
    elements.permissionDialog.showModal();
  } else {
    elements.permissionDialog.setAttribute("open", "");
  }
}

async function choosePermission(optionId) {
  const sessionId = state.permissionDialogSessionId;
  const conversation = conversationState(sessionId, false);
  if (!conversation?.pendingPermission || typeof optionId !== "string") {
    return;
  }
  const pending = conversation.pendingPermission;
  conversation.pendingPermission = null;
  state.permissionDialogSessionId = null;
  elements.permissionDialog.close();
  try {
    await api(`/api/sessions/${encodeURIComponent(pending.sessionId)}/permissions`, {
      method: "POST",
      body: JSON.stringify({
        requestId: pending.requestId,
        optionId,
        context: pending.context
      })
    });
  } catch (error) {
    showError(error);
  }
}

async function cancelPermission() {
  const conversation = conversationState(state.permissionDialogSessionId, false);
  if (!conversation?.pendingPermission) {
    return;
  }
  const pending = conversation.pendingPermission;
  conversation.pendingPermission = null;
  state.permissionDialogSessionId = null;
  try {
    await api(`/api/sessions/${encodeURIComponent(pending.sessionId)}/permissions`, {
      method: "POST",
      body: JSON.stringify({
        requestId: pending.requestId,
        cancelled: true,
        context: pending.context
      })
    });
  } catch (error) {
    showError(error);
  }
}

function showError(error, conversation = activeConversation() ?? state.composer) {
  const message = error instanceof Error ? error.message : String(error);
  addMessage("system", message, null, [], conversation);
  setStatus("Something went wrong", conversation);
}

function confirmRenameConversation(session) {
  const currentTitle = conversationTitleForDisplay(session);
  if (typeof elements.renameDialog.showModal !== "function") {
    const title = window.prompt("Rename conversation", currentTitle);
    return Promise.resolve(title === null ? null : title);
  }

  elements.renameTitle.textContent = `Rename "${currentTitle || "conversation"}"`;
  elements.renameInput.value = currentTitle;
  elements.renameDialog.showModal();
  window.requestAnimationFrame(() => {
    elements.renameInput.focus();
    elements.renameInput.select();
  });
  return new Promise((resolve) => {
    elements.renameDialog.addEventListener("close", () => {
      resolve(
        elements.renameDialog.returnValue === "confirm"
          ? elements.renameInput.value
          : null
      );
    }, { once: true });
  });
}

async function renameConversation(sessionId) {
  if (
    state.renamingSessionId ||
    state.deletingSessionIds.has(sessionId)
  ) {
    return;
  }
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  if (!session || elements.renameDialog.open) {
    return;
  }

  const requestedTitle = await confirmRenameConversation(session);
  if (requestedTitle === null) {
    return;
  }
  const title = requestedTitle.replace(/\s+/g, " ").trim();
  if (title.length === 0) {
    showError(
      new Error("Conversation title cannot be empty"),
      conversationState(sessionId, false) ?? state.composer
    );
    return;
  }

  state.renamingSessionId = sessionId;
  renderSessionList();
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/title`, {
      method: "POST",
      body: JSON.stringify({ title })
    });
    const renamedTitle = typeof result.title === "string" ? result.title : title;
    const renamedSession = state.sessions.find((item) => item.sessionId === sessionId);
    if (renamedSession) {
      renamedSession.title = renamedTitle;
      renamedSession.customTitle = renamedTitle;
    }
    const conversation = conversationState(sessionId);
    conversation.activeSessionTitleOverride = renamedTitle;
    conversation.activeSessionIsNew = false;
    if (sessionId === state.activeSessionId) {
      setStatus("Ready", conversation);
    }
    await refreshSessions();
  } catch (error) {
    showError(error, conversationState(sessionId, false) ?? state.composer);
  } finally {
    state.renamingSessionId = null;
    renderSessionList();
  }
}

function confirmDeleteConversation(session) {
  const title = conversationTitleForDisplay(session);
  if (typeof elements.deleteDialog.showModal !== "function") {
    return Promise.resolve(window.confirm(
      `Delete "${title}"? This removes its saved session data.`
    ));
  }

  elements.deleteTitle.textContent = `Delete "${title}"?`;
  elements.deleteDescription.textContent =
    "This permanently removes the saved conversation data and cannot be undone.";
  elements.deleteDialog.showModal();
  return new Promise((resolve) => {
    elements.deleteDialog.addEventListener("close", () => {
      resolve(elements.deleteDialog.returnValue === "confirm");
    }, { once: true });
  });
}

function conversationDeletionBlocked(sessionId) {
  const conversation = conversationState(sessionId, false);
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  return Boolean(
    state.deletingSessionIds.has(sessionId) ||
    state.archivingSessionIds.has(sessionId) ||
    state.renamingSessionId ||
    session?.busy ||
    conversation?.busy ||
    conversation?.recoveredPrompt ||
    conversation?.loading ||
    conversation?.configurationBusy
  );
}

function conversationArchiveBlocked(sessionId) {
  const conversation = conversationState(sessionId, false);
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  return Boolean(
    state.deletingSessionIds.has(sessionId) ||
    state.archivingSessionIds.has(sessionId) ||
    session?.busy ||
    conversation?.busy ||
    conversation?.recoveredPrompt ||
    conversation?.loading ||
    conversation?.configurationBusy ||
    (conversation?.promptQueue?.length ?? 0) > 0
  );
}

function confirmArchiveConversation(session) {
  const title = conversationTitleForDisplay(session);
  if (typeof elements.archiveDialog.showModal !== "function") {
    return Promise.resolve(window.confirm(
      `Archive "${title}"? You can restore it later from Archived.`
    ));
  }

  elements.archiveTitle.textContent = `Archive "${title}"?`;
  elements.archiveDialog.showModal();
  return new Promise((resolve) => {
    elements.archiveDialog.addEventListener("close", () => {
      resolve(elements.archiveDialog.returnValue === "confirm");
    }, { once: true });
  });
}

async function archiveConversation(sessionId) {
  if (conversationArchiveBlocked(sessionId)) {
    return;
  }
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  if (!session || elements.archiveDialog.open || !(await confirmArchiveConversation(session))) {
    return;
  }
  if (conversationArchiveBlocked(sessionId)) {
    return;
  }
  await changeConversationArchive(sessionId, true);
}

function restoreConversation(sessionId) {
  if (state.deletingSessionIds.has(sessionId) || state.archivingSessionIds.has(sessionId)) {
    return Promise.resolve();
  }
  return changeConversationArchive(sessionId, false);
}

async function changeConversationArchive(sessionId, archived) {
  state.archivingSessionIds.add(sessionId);
  renderSessionList();
  try {
    const result = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/${archived ? "archive" : "restore"}`,
      { method: "POST" }
    );
    applySessionArchive(sessionId, typeof result.archivedAt === "string" ? result.archivedAt : null);
  } catch (error) {
    showError(error, conversationState(sessionId, false) ?? state.composer);
  } finally {
    state.archivingSessionIds.delete(sessionId);
    renderSessionList();
  }
}

function applySessionArchive(sessionId, archivedAt) {
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  if (session) {
    session.archivedAt = archivedAt;
  }
  renderSessionList();
  if (sessionId === state.activeSessionId) {
    renderConversationControls();
  }
}

async function deleteConversation(sessionId) {
  if (conversationDeletionBlocked(sessionId)) {
    return;
  }
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  if (!session || elements.deleteDialog.open || !(await confirmDeleteConversation(session))) {
    return;
  }
  if (conversationDeletionBlocked(sessionId)) {
    return;
  }

  state.deletingSessionIds.add(sessionId);
  renderSessionList();
  if (sessionId === state.activeSessionId) {
    void startNewConversation({ discardDraft: true });
  }
  let deleteError;
  let persistenceWarnings = [];
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE"
    });
    persistenceWarnings = Array.isArray(result.persistenceWarnings)
      ? result.persistenceWarnings.filter((warning) => typeof warning === "string")
      : [];
    state.conversations.delete(sessionId);
    clearSelectionMessageMetadata(sessionId);
    state.sessions = state.sessions.filter((item) => item.sessionId !== sessionId);
    renderSessionList();
    await refreshSessions();
  } catch (error) {
    deleteError = error;
  } finally {
    state.deletingSessionIds.delete(sessionId);
    renderSessionList();
  }

  const errorConversation = activeConversation() ?? state.composer;
  if (deleteError) {
    showError(deleteError, errorConversation);
  }
  if (persistenceWarnings.length > 0) {
    showError(new Error(
      `Conversation deleted, but metadata cleanup was incomplete: ${
        persistenceWarnings.join("; ")
      }`
    ), errorConversation);
  }
}

async function refreshSessions() {
  const request = beginServerPromptStateRequest();
  const requestStartedAt = Date.now();
  const result = await api("/api/sessions");
  if (request.requestId < lastSessionListRequestId) {
    return;
  }
  lastSessionListRequestId = request.requestId;
  const sessions = Array.isArray(result.sessions) ? result.sessions : [];
  // The server omits in-progress deletions; keep their rows until the DELETE settles.
  const listedSessionIds = new Set(sessions.map((session) => session.sessionId));
  sessions.push(...state.sessions.filter((session) => (
    state.deletingSessionIds.has(session.sessionId) &&
    !listedSessionIds.has(session.sessionId)
  )));
  state.sessions = sessions.map((session) => {
    const previousSession = state.sessions.find((item) => item.sessionId === session.sessionId);
    const conversation = conversationState(session.sessionId, false);
    const promptState = applyServerPromptState(session.sessionId, session, request);
    if (typeof session.customTitle === "string" && session.customTitle.length > 0) {
      if (conversation) {
        conversation.activeSessionTitleOverride = session.customTitle;
        conversation.activeSessionIsNew = false;
      }
    }
    return {
      ...session,
      busy: promptState.busy,
      promptId: promptState.promptId,
      lastActivityAt: latestTimestamp(
        previousSession?.lastActivityAt,
        session.lastActivityAt
      ) ?? null,
      ...(conversation?.activeSessionTitleOverride
        ? { title: conversation.activeSessionTitleOverride }
        : conversation?.activeSessionIsNew
          ? { title: "New conversation" }
          : {})
    };
  });
  const listedSessions = new Set(sessions.map((session) => session.sessionId));
  if (Array.isArray(result.sessions)) {
    pruneSelectionMessageMetadata(listedSessions, requestStartedAt);
  }
  for (const sessionId of serverPromptStates.keys()) {
    if (!listedSessions.has(sessionId)) {
      applyServerPromptState(sessionId, { busy: false, paused: false }, request);
    }
  }
  state.capabilities = result.capabilities ?? state.capabilities;
  applySpeechCapability();
  applyTerminalCapability();
  state.newSessionDefaults = result.newSessionDefaults ?? state.newSessionDefaults;
  state.nativeMessageHistoryAvailable =
    result.nativeMessageHistoryAvailable === true;
  state.branchingAvailable = result.branchingAvailable === true;
  renderSessionList();
  renderConversationControls();
  renderConnectionStatus();
}

async function restoreActiveConversation() {
  const sessionId = readActiveSessionId();
  if (!sessionId) {
    return;
  }
  const conversation = conversationState(sessionId, false);
  if (conversation?.loaded) {
    await reconcileConversationStatus(conversation);
  }
  await loadConversation(sessionId);
}

async function restorePendingSends(entries, initialComposer = state.composer) {
  if (pendingSendsRestored) {
    return;
  }
  pendingSendsRestored = true;
  const sessionsByCreation = new Map(entries.filter((entry) => (
    entry.sessionId && entry.creation?.id
  )).map((entry) => [entry.creation.id, entry.sessionId]));
  const queues = new Map();
  for (const entry of entries) {
    const key = entry.sessionId ?? sessionsByCreation.get(entry.creation?.id) ?? entry.creation.id;
    const queue = queues.get(key) ?? [];
    queue.push(entry);
    queues.set(key, queue);
  }
  await Promise.all([...queues.values()].map((queue) => (
    restorePendingSendQueue(queue, initialComposer)
  )));
}

async function restorePendingSendQueue(entries, initialComposer) {
  for (const entry of entries) {
    const pending = readPendingSends().find((candidate) => candidate.id === entry.id);
    if (!pending) {
      continue;
    }
    const restarted = pending.scope !== state.requestScope;
    try {
      if ((restarted || pending.reviewRequired === true) &&
          typeof pending.nativeMessageId === "string") {
        forgetPendingSend(pending.id);
        continue;
      }
      if (pending.reviewRequired === true) {
        renderPendingSendReviews(readPendingSends());
        continue;
      }
      if (restarted) {
        throw new Error("The server restarted. Review conversation history before resending the pending message.");
      }
      if (!pending.sessionId) {
        const created = await api("/api/sessions", {
          method: "POST",
          headers: submissionHeaders(pending.creation.id, pending.scope),
          body: JSON.stringify(pending.creation.body)
        });
        confirmCreatedCreditLimit(pending.creation.body, created);
        pending.sessionId = created.session.sessionId;
        savePendingSend(pending);
      }
      conversationState(pending.sessionId);
      if (pending.selections.length > 0) {
        const persisted = persistSelectionMessageMetadata(
          pending.sessionId, pending.text, pending.displayText, pending.selections, pending.id
        );
        if (!persisted) {
          showSelectionNotice("Selected-message formatting could not be restored in browser storage.");
        }
      }
      const completion = api(`/api/sessions/${encodeURIComponent(pending.sessionId)}/messages`, {
        method: "POST",
        headers: submissionHeaders(pending.id, pending.scope),
        body: JSON.stringify(promptRequestBody(pending))
      }).then(
        (result) => ({ result }),
        (error) => ({ error })
      );
      await refreshSessions();
      if (state.composer === initialComposer &&
          (!state.activeSessionId || state.activeSessionId === pending.sessionId)) {
        saveActiveSessionId(pending.sessionId);
        await loadConversation(pending.sessionId, undefined, true);
      }
      const outcome = await completion;
      if (outcome.error) {
        throw outcome.error;
      }
      await refreshSessions();
      if (state.composer === initialComposer &&
          (!state.activeSessionId || state.activeSessionId === pending.sessionId)) {
        const conversation = conversationState(pending.sessionId);
        await reconcileConversationStatus(conversation);
        if (!conversation.loaded || !conversation.nativeMessagesActive) {
          await loadConversation(pending.sessionId, undefined, true);
        }
      }
      forgetPendingSend(pending.id);
    } catch (error) {
      if (restarted || error.status) {
        retainPendingSendForReview(pending);
      }
      showError(error, currentComposerConversation());
    }
  }
}

async function reconcileConversationStatus(conversation) {
  if (
    !conversation?.sessionId ||
    (!conversation.busy && !conversation.recoveredPrompt)
  ) {
    return;
  }
  const sessionId = conversation.sessionId;
  try {
    const request = beginServerPromptStateRequest();
    const result = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/status`
    );
    if (conversation.sessionId !== sessionId) {
      return;
    }
    const promptState = applyServerPromptState(sessionId, result, request);
    if (promptState.busy) {
      if (conversation.recoveredPrompt) {
        conversation.recoveredPromptId = promptState.promptId !== null
          ? promptState.promptId
          : conversation.recoveredPromptId;
        scheduleRecoveredPromptPolling(conversation);
      }
      return;
    }
    if (conversation.recoveredPrompt) {
      finishRecoveredPrompt({
        sessionId: conversation.sessionId,
        promptId: conversation.recoveredPromptId
      }, conversation);
      return;
    }
    clearStalePrompt(conversation);
  } catch {
    // The normal prompt request and SSE completion remain the primary signals.
  }
}

async function reconcileKnownConversationStatuses(excludeSessionId = null) {
  const conversations = [...state.conversations.values()].filter((conversation) => (
    conversation.sessionId !== excludeSessionId &&
    (conversation.busy || conversation.recoveredPrompt)
  ));
  await Promise.all(conversations.map((conversation) => (
    reconcileConversationStatus(conversation)
  )));
}

function persistComposerDraft() {
  const conversation = currentComposerConversation();
  if (conversation.draft !== elements.input.value) {
    conversation.draft = elements.input.value;
    conversation.draftRevision += 1;
  }
}

function saveActiveConversationScroll() {
  const conversation = currentComposerConversation();
  if (renderedMessagesConversation !== conversation) {
    return;
  }
  conversation.lastScrollTop = elements.messages.scrollTop;
  conversation.lastScrollAtBottom = messagesAreAtBottom();
}

function activateConversation(sessionId) {
  saveActiveConversationScroll();
  persistComposerDraft();
  void stopVoiceInput();
  stopSelectionSpeech();
  const conversation = conversationState(sessionId);
  state.activeSessionId = sessionId;
  saveActiveSessionId(sessionId);
  elements.input.value = conversation.draft;
  resizePromptInput();
  renderSessionList();
  renderConversationControls();
  renderAttachmentList();
  renderSelectionList();
  renderUsage(conversation);
  renderMessages(conversation);
  setStatus(conversation.status ?? "Ready", conversation);
  if (promptIsActive(conversation)) {
    scheduleRecoveredPromptPolling(conversation);
  }
  renderConnectionStatus();
}

function activateComposerConversation(conversation = state.composer) {
  saveActiveConversationScroll();
  stopSelectionSpeech();
  state.activeSessionId = null;
  clearActiveSessionId();
  elements.input.value = conversation.draft;
  resizePromptInput();
  renderSessionList();
  renderConversationControls();
  renderAttachmentList();
  renderSelectionList();
  renderUsage(conversation);
  renderMessages(conversation);
  setStatus(conversation.status ?? "Ready", conversation);
  renderConnectionStatus();
}

async function startNewConversation({ discardDraft = false } = {}) {
  const voiceSession = voiceInputState.session;
  if (voiceSession?.input === elements.input) {
    if (discardDraft) {
      void stopVoiceInput(voiceSession, { discardResults: true });
    } else {
      await stopVoiceInput(voiceSession);
    }
  }
  if (!discardDraft) {
    persistComposerDraft();
  }

  const pendingDraft = discardDraft
    ? ""
    : state.activeSessionId
      ? state.composer.draft
      : elements.input.value;
  const pendingAttachments = discardDraft
    ? []
    : state.composer.attachments.map((attachment) => ({ ...attachment }));
  const pendingSelections = discardDraft
    ? []
    : state.composer.selections.map(copySelectionReference);
  const pendingSelectionNumber = discardDraft ? 1 : state.composer.nextSelectionNumber;
  // Settings stay with a composer once it is promoted, or being promoted, to a session.
  const pendingContext = state.composer.sessionContext;
  const pendingConfigOverrides = { ...state.composer.configOverrides };
  const pendingCreditLimit = state.composer.creditLimit;
  const preserveSettings = !discardDraft &&
    state.composer.sessionId === null &&
    !conversationCreationPromises.has(state.composer) &&
    contextPreferences.includes(pendingContext);
  if (preserveSettings) {
    state.selectedContext = pendingContext;
    saveContextPreference(pendingContext);
  }
  state.composer = createConversationState();
  state.composer.draft = pendingDraft;
  state.composer.attachments = pendingAttachments;
  state.composer.selections = pendingSelections;
  state.composer.nextSelectionNumber = pendingSelectionNumber;
  state.composer.loaded = true;
  state.composer.sessionContext = state.selectedContext;
  state.composer.activeSessionIsNew = true;
  if (preserveSettings) {
    state.composer.configOverrides = pendingConfigOverrides;
    state.composer.creditLimit = pendingCreditLimit;
  } else {
    changesPanel?.forgetComposerRepository();
  }
  activateComposerConversation();
  void loadContextDefaults(state.selectedContext, !preserveSettings);
  elements.input.focus();
}

function applyFallbackConversationTitle(queuedPrompt, conversation) {
  if (
    !conversation.activeSessionIsNew ||
    conversation.activeSessionTitleOverride ||
    (queuedPrompt.reconnect && queuedPrompt.text.trim() === "/mcp reload")
  ) {
    return;
  }
  const attachmentNames = queuedPrompt.attachments
    .filter((attachment) => typeof attachment.name === "string")
    .map((attachment) => attachment.name);
  const source = queuedPrompt.displayText.trim() ||
    queuedPrompt.selections.find((selection) => selection.question)?.question ||
    splitWorkingDirectoryNote(queuedPrompt.text).text.trim() ||
    (attachmentNames.length > 0 ? attachmentNames.join(", ") : "");
  const compact = cleanGeneratedConversationTitle(source);
  if (!compact) {
    return;
  }
  const title = compact.length > 64
    ? `${compact.slice(0, 63).trimEnd()}…`
    : compact;
  conversation.activeSessionTitleOverride = title;
  conversation.activeSessionIsNew = false;
  const session = state.sessions.find((item) => item.sessionId === conversation.sessionId);
  if (session) {
    session.title = title;
  }
  renderSessionList();
}

function ensureNewConversationRequest(conversation) {
  if (!conversation.creationRequest) {
    const repository = changesPanel?.repositoryForPrompt(null) ?? null;
    conversation.creationRequest = {
      id: crypto.randomUUID(),
      body: {
        context: state.selectedContext,
        configOverrides: selectedNewSessionConfigOverrides(conversation),
        ...(conversation.creditLimit === null ? {} : { creditLimit: conversation.creditLimit }),
        ...(repository ? { repository } : {})
      }
    };
  }
}

function confirmCreatedCreditLimit(body, result) {
  if (body.creditLimit != null && result.usage?.creditLimit !== body.creditLimit) {
    throw new Error("The server did not apply the session credit limit. Restart Copilot Web before sending.");
  }
}

function createServerConversation(sourceConversation = currentComposerConversation()) {
  const existingCreation = conversationCreationPromises.get(sourceConversation);
  if (existingCreation) {
    return existingCreation;
  }
  const creationPromise = createServerConversationInternal(sourceConversation).finally(() => {
    if (conversationCreationPromises.get(sourceConversation) === creationPromise) {
      conversationCreationPromises.delete(sourceConversation);
    }
  });
  conversationCreationPromises.set(sourceConversation, creationPromise);
  return creationPromise;
}

async function createServerConversationInternal(sourceConversation) {
  const previousConversation = sourceConversation;
  const previousSessionId = sourceConversation.sessionId ?? null;
  const promoteComposer = sourceConversation.sessionId === null;
  const configOverrides = promoteComposer
    ? selectedNewSessionConfigOverrides(sourceConversation)
    : {};
  const context = state.selectedContext;
  // Replacing an existing conversation is a new creation, not a retry of the original one.
  const creationRequest = promoteComposer ? sourceConversation.creationRequest : null;
  // Replacing an empty conversation keeps the repository picked for it.
  const repository = promoteComposer ? null : changesPanel?.repositoryForPrompt(previousSessionId) ?? null;
  const body = creationRequest?.body ?? {
    context,
    configOverrides,
    ...(sourceConversation.creditLimit === null ? {} : { creditLimit: sourceConversation.creditLimit }),
    ...(repository ? { repository } : {})
  };
  try {
    const result = await api("/api/sessions", {
      method: "POST",
      ...(creationRequest ? {
        headers: submissionHeaders(creationRequest.id, state.requestScope)
      } : {}),
      body: JSON.stringify(body)
    });
    confirmCreatedCreditLimit(body, result);
    sourceConversation.creationRequest = null;
    if (currentComposerConversation() === sourceConversation) {
      persistComposerDraft();
    }
    const session = result.session;
    upsertSession(session);
    const conversation = promoteComposer ? sourceConversation : conversationState(session.sessionId);
    conversation.sessionId = session.sessionId;
    state.conversations.set(session.sessionId, conversation);
    conversation.loaded = true;
    conversation.draft = sourceConversation.draft;
    conversation.draftRevision = sourceConversation.draftRevision;
    conversation.attachments = sourceConversation.attachments;
    conversation.selections = sourceConversation.selections;
    conversation.nextSelectionNumber = sourceConversation.nextSelectionNumber;
    conversation.configurationBusy = false;
    conversation.activeSessionIsNew = true;
    conversation.activeSessionTitleOverride = null;
    conversation.messages = [];
    conversation.messageKeys.clear();
    conversation.nativeMessagesActive = result.nativeMessageHistoryAvailable === true;
    conversation.history = conversation.nativeMessagesActive
      ? { hasMore: false, cursor: null, oversized: false } : null;
    conversation.nativeModeKnown = true;
    conversation.nativeEventIds.clear();
    conversation.pendingNativeMessages = [];
    conversation.pendingSessionUpdates = [];
    conversation.promptQueue = [];
    resetRecoveredPrompt(conversation);
    resetStreamTracking(conversation);
    resetUsage(conversation);
    applySessionUsage(result.usage, conversation);
    state.newSessionDefaults = result.newSessionDefaults ?? state.newSessionDefaults;
    state.nativeMessageHistoryAvailable =
      result.nativeMessageHistoryAvailable === true;
    applySessionSetup(result, context, conversation);
    if (currentComposerConversation() === sourceConversation) {
      state.composer = createConversationState();
      changesPanel?.carryRepositoryChoice(previousSessionId, session.sessionId);
      state.activeSessionId = session.sessionId;
      activateConversation(session.sessionId);
      setStatus("Ready", conversation);
      elements.input.focus();
    }
    return conversation;
  } catch (error) {
    if (error.status) {
      sourceConversation.creationRequest = null;
    }
    showError(error, previousConversation ?? state.composer);
    return null;
  }
}

function upsertSession(session) {
  if (
    !session ||
    typeof session !== "object" ||
    typeof session.sessionId !== "string"
  ) {
    return false;
  }
  const conversation = conversationState(session.sessionId, false);
  const promptState = serverPromptStates.get(session.sessionId);
  const previousSession = state.sessions.find((item) => item.sessionId === session.sessionId);
  const lastActivityAt = latestTimestamp(
    previousSession?.lastActivityAt,
    session.lastActivityAt
  ) ?? null;
  state.sessions = [
    {
      // Load and other partial session responses omit archive metadata.
      archivedAt: previousSession?.archivedAt,
      ...session,
      lastActivityAt,
      ...(promptState ? {
        busy: promptState.busy,
        promptId: promptState.promptId
      } : {}),
      ...(conversation?.activeSessionTitleOverride
        ? { title: conversation.activeSessionTitleOverride }
        : {})
    },
    ...state.sessions.filter((item) => item.sessionId !== session.sessionId)
  ];
  renderSessionList();
  return true;
}

function applySessionReplacement(result, previousSessionId) {
  const session = result.session;
  if (!session || typeof session.sessionId !== "string" || session.sessionId === previousSessionId) {
    return;
  }
  applyServerPromptState(previousSessionId, { busy: false, paused: false });
  const conversation = conversationState(previousSessionId, false);
  const wasActive = state.activeSessionId === previousSessionId;
  if (wasActive) {
    persistComposerDraft();
  }
  if (conversation) {
    state.conversations.delete(previousSessionId);
    conversation.sessionId = session.sessionId;
    conversation.nativeEventIds.clear();
    conversation.pendingNativeMessages = [];
    conversation.pendingSessionUpdates = [];
    conversation.renderedSessionUpdates.clear();
    if (typeof result.nativeMessageHistoryAvailable === "boolean") {
      conversation.nativeMessagesActive = result.nativeMessageHistoryAvailable;
      conversation.nativeModeKnown = true;
    }
    for (const selection of conversation.selections) {
      if (selection.sessionId === previousSessionId) {
        selection.sessionId = session.sessionId;
      }
    }
    for (const message of conversation.messages) {
      for (const selection of message.selections ?? []) {
        if (selection.sessionId === previousSessionId) {
          selection.sessionId = session.sessionId;
        }
      }
    }
    state.conversations.set(session.sessionId, conversation);
    for (const prompt of conversation.promptQueue) {
      prompt.sessionId = session.sessionId;
    }
    applySessionSetup(result, result.context, conversation);
  }
  moveSelectionMessageMetadata(previousSessionId, session.sessionId);
  const previousArchivedAt = state.sessions.find((item) => item.sessionId === previousSessionId)?.archivedAt;
  state.sessions = state.sessions.filter((item) => item.sessionId !== previousSessionId);
  pendingPromptCompletions.delete(previousSessionId);
  if (wasActive) {
    state.activeSessionId = session.sessionId;
    saveActiveSessionId(session.sessionId);
  }
  upsertSession(previousArchivedAt ? { ...session, archivedAt: previousArchivedAt } : session);
  renderConversationControls();
  if (Array.isArray(result.persistenceWarnings) && result.persistenceWarnings.length > 0) {
    showError(new Error(
      `Conversation settings changed, but metadata persistence was incomplete: ${
        result.persistenceWarnings.join("; ")
      }`
    ), conversation ?? activeConversation() ?? state.composer);
  }
}

function mergeOlderAssistantHistoryFragment(current, older) {
  if (
    current?.role !== "assistant" ||
    older?.role !== "assistant" ||
    current.completed !== false ||
    older.completed !== false ||
    current.nativeHistoryFragment !== true ||
    older.nativeHistoryFragment !== true
  ) {
    return false;
  }

  const currentText = typeof current.text === "string" ? current.text : "";
  const olderText = typeof older.text === "string" ? older.text : "";
  if (!olderText) {
    return false;
  }

  current.text = `${olderText}${currentText}`;
  return true;
}

function applyHistoryPage(page, conversation, replace = false) {
  if (!page.history || !Array.isArray(page.nativeMessages) || !Array.isArray(page.replayUpdates)) {
    throw new Error("The server returned an invalid conversation history page");
  }
  const canUpdateInPlace = !replace && isActiveConversation(conversation);
  const panelScrollPositions = canUpdateInPlace
    ? captureMessagePanelScroll(conversation)
    : new Map();
  const existingArticleIndexes = new Map();
  if (canUpdateInPlace) {
    elements.messages.querySelectorAll(".message").forEach((article) => {
      existingArticleIndexes.set(article, Number(article.dataset.messageIndex));
    });
  }
  const temporary = createConversationState(conversation.sessionId);
  temporary.loading = true;
  temporary.nativeMessagesActive = true;
  temporary.nativeModeKnown = true;
  replayPagedNativeHistory(page.replayUpdates, page.nativeMessages, temporary);
  mergeAdjacentToolGroups(temporary.messages, temporary);
  let addedMessages = [];
  const modifiedMessages = new Set();
  if (replace) {
    conversation.messages = temporary.messages;
    conversation.newerHistoryHidden = true;
  } else {
    const existing = new Map(
      conversation.messages
        .map((message) => [messageIdentity(message), message])
        .filter(([identity]) => identity)
    );
    addedMessages = temporary.messages.filter((message) => {
      const identity = messageIdentity(message);
      if (message.role !== "tool" && identity && existing.has(identity)) {
        const current = existing.get(identity);
        if (current && mergeOlderAssistantHistoryFragment(current, message)) {
          modifiedMessages.add(current);
        }
        return false;
      }
      if (message.role === "tool") {
        let continuation = null;
        for (const current of conversation.messages) {
          if (current.role !== "tool") {
            continue;
          }
          message.toolActivities = message.toolActivities.filter((activity) => {
            const newer = current.toolActivities.find((item) => item.id === activity.id);
            if (!newer) {
              return true;
            }
            continuation = current;
            if (newer.title === "Copilot tool") {
              newer.title = activity.title;
              modifiedMessages.add(current);
            }
            if (activity.detail && !newer.detail) {
              newer.detail = activity.detail;
              modifiedMessages.add(current);
            }
            return false;
          });
        }
        if (continuation && message.thinkingText) {
          if (!continuation.thinkingText.includes(message.thinkingText)) {
            continuation.thinkingText = `${message.thinkingText}\n\n${continuation.thinkingText}`.trim();
            modifiedMessages.add(continuation);
          }
          message.thinkingText = "";
        }
        if (message.toolActivities.length === 0 && !message.thinkingText) {
          return false;
        }
      }
      return true;
    });
    const olderGroup = addedMessages.at(-1);
    const newerGroup = conversation.messages[0];
    if (olderGroup?.role === "tool" && newerGroup?.role === "tool") {
      mergeToolGroupContents(olderGroup, newerGroup, newerGroup);
      if (conversation.currentToolGroupKey === olderGroup.toolGroupKey) {
        conversation.currentToolGroupKey = newerGroup.toolGroupKey;
      }
      addedMessages.pop();
      modifiedMessages.add(newerGroup);
    }
    conversation.messages.unshift(...addedMessages);
  }
  conversation.history = page.history;
  conversation.historyError = "";
  if (page.historyWarning) {
    conversation.historyWarning = page.historyWarning;
  }
  reindexMessages(conversation);
  if (isActiveConversation(conversation)) {
    if (replace) {
      conversation.preserveHistoryAnchor = true;
      renderMessages(conversation);
      delete conversation.preserveHistoryAnchor;
    } else {
      renderHistoryPageInPlace(
        conversation,
        addedMessages,
        modifiedMessages,
        panelScrollPositions,
        existingArticleIndexes
      );
    }
  }
}

async function loadOlderHistory(conversation = activeConversation()) {
  if (!conversation?.history?.hasMore || conversation.loading) {
    return;
  }
  if (conversation.historyLoading) {
    await conversation.historyLoadPromise;
    return;
  }
  const generation = conversation.historyGeneration;
  const before = conversation.messages.find((message) => message.nativeMessageId)?.nativeMessageId;
  const cursor = conversation.history.cursor;
  if (typeof cursor !== "string" || cursor.length === 0) {
    conversation.historyError = "Reload the latest messages to continue browsing history.";
    renderHistoryStatusInPlace(conversation);
    return;
  }
  const query = { cursor };
  const messageCount = conversation.messages.length;
  let continuePastEmptyPage = false;
  conversation.historyLoading = true;
  conversation.historyError = "";
  renderHistoryStatusInPlace(conversation);
  const pendingHistoryLoad = (async () => {
    try {
      const messageCount = conversation.messages.length;
      let nextQuery = query;
      for (let pageCount = 0; pageCount < 4; pageCount += 1) {
        let page;
        try {
          page = await api(`/api/sessions/${encodeURIComponent(conversation.sessionId)}/history?${
            new URLSearchParams(nextQuery)
          }`);
        } catch (error) {
          if (error.status !== 410 || !before || nextQuery.before) {
            throw error;
          }
          page = await api(`/api/sessions/${encodeURIComponent(conversation.sessionId)}/history?${
            new URLSearchParams({ before })
          }`);
        }
        if (generation !== conversation.historyGeneration) {
          return;
        }
        applyHistoryPage(page, conversation);
        if (
          conversation.messages.length > messageCount ||
          !conversation.history?.hasMore ||
          !conversation.history.cursor
        ) {
          break;
        }
        nextQuery = { cursor: conversation.history.cursor };
      }
    } catch (error) {
      if (generation === conversation.historyGeneration) {
        conversation.historyError = error.message;
      }
    } finally {
      if (generation === conversation.historyGeneration) {
        conversation.historyLoading = false;
        renderHistoryStatusInPlace(conversation);
        continuePastEmptyPage = conversation.messages.length === messageCount &&
          conversation.history?.hasMore === true &&
          !conversation.historyError &&
          isActiveConversation(conversation) &&
          elements.messages.scrollTop < 160;
      }
    }
  })();
  conversation.historyLoadPromise = pendingHistoryLoad;
  try {
    await pendingHistoryLoad;
  } finally {
    if (conversation.historyLoadPromise === pendingHistoryLoad) {
      conversation.historyLoadPromise = null;
    }
  }
  if (continuePastEmptyPage && generation === conversation.historyGeneration) {
    window.setTimeout(() => {
      void loadOlderHistory(conversation);
    }, 0);
  }
}

function hasVisibleConversationMessages(conversation) {
  const viewport = elements.messages.getBoundingClientRect();
  const visibleMessage = (role) => [...elements.messages.querySelectorAll(`.message.${role}`)]
    .some((article) => {
      const bounds = article.getBoundingClientRect();
      if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) {
        return false;
      }
      const message = conversation.messages[Number(article.dataset.messageIndex)];
      return Boolean(message) &&
        ((typeof message.text === "string" && message.text.trim().length > 0) ||
          (Array.isArray(message.attachments) && message.attachments.length > 0));
    });
  const hasUserMessage = visibleMessage("user");
  const hasAssistantMessage = visibleMessage("assistant");
  return hasUserMessage || hasAssistantMessage;
}

function replayBufferedSessionEvents(conversation, snapshotSequence = null) {
  const updates = [
    ...conversation.pendingSessionUpdates,
    ...conversation.pendingNativeMessages
  ].filter((event) => (
    !Number.isSafeInteger(snapshotSequence) ||
    !Number.isSafeInteger(event.updateSequence) ||
    event.updateSequence > snapshotSequence
  )).sort((left, right) => (left.updateSequence ?? 0) - (right.updateSequence ?? 0));
  conversation.pendingSessionUpdates = [];
  conversation.pendingNativeMessages = [];
  for (const event of updates) {
    if (event.update) {
      handleSessionUpdate(event, conversation.sessionId, conversation);
    } else if (conversation.nativeMessagesActive) {
      ingestNativeMessage(event, conversation);
    }
  }
}

// Without a requested context, the server reuses the conversation's last context.
async function loadConversation(sessionId, requestedContext = undefined, force = false, throwOnError = false) {
  if (state.deletingSessionIds.has(sessionId)) {
    return false;
  }
  const session = state.sessions.find((item) => item.sessionId === sessionId);
  const conversation = conversationState(sessionId);
  if (typeof session?.customTitle === "string" && session.customTitle.length > 0) {
    conversation.activeSessionTitleOverride = session.customTitle;
    conversation.activeSessionIsNew = false;
  }
  if (conversation.loading) {
    activateConversation(sessionId);
    return true;
  }
  if (conversation.loaded && (conversation.busy || conversation.recoveredPrompt)) {
    if (force) {
      return false;
    }
    activateConversation(sessionId);
    return true;
  }
  if (
    !force &&
    conversation.loaded &&
    (requestedContext === undefined || conversation.sessionContext === requestedContext)
  ) {
    activateConversation(sessionId);
    return true;
  }

  activateConversation(sessionId);
  const previousLoadState = {
    sessionId: conversation.sessionId,
    loaded: conversation.loaded,
    messages: conversation.messages,
    messageKeys: new Map(conversation.messageKeys),
    nativeMessagesActive: conversation.nativeMessagesActive,
    nativeModeKnown: conversation.nativeModeKnown,
    nativeEventIds: new Set(conversation.nativeEventIds),
    pendingNativeMessages: [...conversation.pendingNativeMessages],
    pendingSessionUpdates: [...conversation.pendingSessionUpdates],
    renderedSessionUpdates: new Set(conversation.renderedSessionUpdates),
    history: conversation.history,
    historyError: conversation.historyError,
    newerHistoryHidden: conversation.newerHistoryHidden,
    historyWarning: conversation.historyWarning,
    scrollToLatest: conversation.scrollToLatest,
    usage: conversation.usage,
    contextUsage: conversation.contextUsage,
    usageRevision: conversation.usageRevision,
    sessionContext: conversation.sessionContext,
    configOptions: conversation.configOptions,
    agentHints: conversation.agentHints,
    agentFileErrors: conversation.agentFileErrors
  };
  selectionMessageRestorationCounts.delete(sessionId);
  conversation.loaded = false;
  conversation.scrollToLatest = true;
  conversation.historyGeneration += 1;
  conversation.history = null;
  conversation.historyLoading = false;
  conversation.historyLoadPromise = null;
  conversation.historyError = "";
  conversation.newerHistoryHidden = false;
  conversation.historyWarning = "";
  conversation.activeSessionIsNew = false;
  conversation.messages = [];
  conversation.messageKeys.clear();
  conversation.nativeMessagesActive = state.nativeMessageHistoryAvailable;
  conversation.nativeModeKnown = false;
  conversation.nativeEventIds.clear();
  conversation.pendingNativeMessages = [];
  conversation.pendingSessionUpdates = [];
  conversation.promptQueue = [];
  resetStreamTracking(conversation);
  resetUsage(conversation);
  const usageRevision = conversation.usageRevision;
  conversation.configOptions = [];
  conversation.agentFileErrors = [];
  setLoading(true, conversation);
  setStatus("Loading conversation...", conversation);

  try {
    const request = beginServerPromptStateRequest();
    const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/load`, {
      method: "POST",
      body: JSON.stringify(
        requestedContext === undefined
          ? { fallbackContext: state.selectedContext, historyPaging: true }
          : { context: requestedContext, historyPaging: true }
      )
    });
    applySessionReplacement(result, sessionId);
    upsertSession(result.session);
    const promptState = applyServerPromptState(conversation.sessionId, result, request);
    conversation.loaded = true;
    applySessionSetup(result, requestedContext ?? state.selectedContext, conversation);
    if (
      typeof result.session?.customTitle === "string" &&
      result.session.customTitle.length > 0
    ) {
      conversation.activeSessionTitleOverride = result.session.customTitle;
      conversation.activeSessionIsNew = false;
      result.session.title = result.session.customTitle;
    }
    applySessionUsage(result.usage, conversation, usageRevision);
    const replayUpdates = Array.isArray(result.replayUpdates)
      ? result.replayUpdates
      : [];
    const liveReplayUpdates = Array.isArray(result.liveReplayUpdates)
      ? result.liveReplayUpdates
      : [];
    conversation.nativeMessagesActive = result.nativeMessagesActive === true;
    conversation.nativeModeKnown = true;
    if (conversation.nativeMessagesActive || replayUpdates.length > 0) {
      conversation.messages = [];
      conversation.messageKeys.clear();
      resetStreamTracking(conversation);
    }
    const nativeMessages = Array.isArray(result.nativeMessages)
      ? result.nativeMessages
      : [];
    const replayMessages = new Map(nativeMessages.map((message) => [nativeMessageKey(message), message]));
    for (const message of [
      ...(Array.isArray(result.liveNativeMessages) ? result.liveNativeMessages : []),
      ...conversation.pendingNativeMessages.filter((message) => (
        !Number.isSafeInteger(result.updateSequence) ||
        !Number.isSafeInteger(message.updateSequence) ||
        message.updateSequence <= result.updateSequence
      ))
    ]) {
      const current = replayMessages.get(nativeMessageKey(message));
      if (!current || nativeMessageIsNewer(message, {
        completed: current.completion === "completed",
        nativeUpdatedAt: current.updatedAt,
        nativeRevision: current.revision
      })) {
        replayMessages.set(nativeMessageKey(message), {
          ...message,
          ...(message.reasoningText === undefined && current?.reasoningText !== undefined
            ? { reasoningText: current.reasoningText } : {})
        });
      } else if (message.clientPromptId && !current.clientPromptId) {
        replayMessages.set(nativeMessageKey(message), { ...current, clientPromptId: message.clientPromptId });
      }
    }
    const replayNativeMessages = [...replayMessages.values()];
    if (result.history?.replayMode === "acp") {
      replayNativeHistory([...replayUpdates, ...liveReplayUpdates], replayNativeMessages, conversation);
      const renderedChat = conversation.messages.some((message) => (
        (message.role === "user" || message.role === "assistant") &&
        ((typeof message.text === "string" && message.text.trim().length > 0) ||
          (Array.isArray(message.attachments) && message.attachments.length > 0))
      ));
      if (!renderedChat && replayNativeMessages.some(hasNativeContent)) {
        conversation.messages = [];
        conversation.messageKeys.clear();
        conversation.nativeEventIds.clear();
        resetStreamTracking(conversation);
        pendingMessageUpdates.delete(conversation);
        replayPagedNativeHistory(replayUpdates, replayNativeMessages, conversation);
        for (const params of liveReplayUpdates) {
          handleSessionUpdate(params, conversation.sessionId, conversation);
        }
      }
    } else if (result.history) {
      replayPagedNativeHistory(replayUpdates, replayNativeMessages, conversation);
      for (const params of liveReplayUpdates) {
        handleSessionUpdate(params, conversation.sessionId, conversation);
      }
    } else {
      replayNativeHistory([...replayUpdates, ...liveReplayUpdates], replayNativeMessages, conversation);
    }
    conversation.history = result.history ?? null;
    conversation.historyWarning = result.historyWarning ?? "";
    if (conversation.nativeMessagesActive) {
      for (const nativeMessage of result.liveNativeMessages ?? []) {
        ingestNativeMessage(nativeMessage, conversation);
      }
    }
    replayBufferedSessionEvents(conversation, result.updateSequence);
    const pendingCompletion = pendingPromptCompletions.get(conversation.sessionId);
    pendingPromptCompletions.delete(conversation.sessionId);
    let completionHandled = false;
    if (promptState.busy) {
      conversation.recoveredPrompt = true;
      conversation.recoveredPromptId = promptState.promptId;
      setBusy(true, conversation);
      setStatus("Copilot is working...", conversation);
      completionHandled = pendingCompletion
        ? finishRecoveredPrompt(pendingCompletion, conversation)
        : false;
      if (!completionHandled) {
        scheduleRecoveredPromptPolling(conversation);
      }
    } else {
      resetRecoveredPrompt(conversation);
      if (conversation.busy) {
        setBusy(false, conversation);
      }
    }
    if (
      !conversation.recoveredPrompt &&
      !(completionHandled && typeof pendingCompletion?.error === "string")
    ) {
      setStatus("Ready", conversation);
    }
    return true;
  } catch (error) {
    const pendingNativeMessages = conversation.pendingNativeMessages;
    const pendingSessionUpdates = conversation.pendingSessionUpdates;
    if (
      previousLoadState.loaded &&
      conversation.sessionId === previousLoadState.sessionId
    ) {
      conversation.loaded = previousLoadState.loaded;
      conversation.messages = previousLoadState.messages;
      conversation.messageKeys = previousLoadState.messageKeys;
      conversation.nativeMessagesActive = previousLoadState.nativeMessagesActive;
      conversation.nativeModeKnown = previousLoadState.nativeModeKnown;
      conversation.nativeEventIds = previousLoadState.nativeEventIds;
      conversation.pendingNativeMessages = [
        ...previousLoadState.pendingNativeMessages, ...pendingNativeMessages
      ];
      conversation.pendingSessionUpdates = [
        ...previousLoadState.pendingSessionUpdates, ...pendingSessionUpdates
      ];
      conversation.renderedSessionUpdates = previousLoadState.renderedSessionUpdates;
      conversation.history = previousLoadState.history;
      conversation.historyError = previousLoadState.historyError;
      conversation.newerHistoryHidden = previousLoadState.newerHistoryHidden;
      conversation.historyWarning = previousLoadState.historyWarning;
      conversation.scrollToLatest = previousLoadState.scrollToLatest;
      conversation.usage = previousLoadState.usage;
      conversation.contextUsage = previousLoadState.contextUsage;
      conversation.usageRevision = previousLoadState.usageRevision;
      conversation.sessionContext = previousLoadState.sessionContext;
      conversation.configOptions = previousLoadState.configOptions;
      conversation.agentHints = previousLoadState.agentHints;
      conversation.agentFileErrors = previousLoadState.agentFileErrors;
      conversation.historyLoading = false;
      conversation.historyLoadPromise = null;
      renderUsage(conversation);
      renderConversationControls();
    }
    replayBufferedSessionEvents(conversation);
    // Other failures keep the saved selection for retry; a missing conversation can never load.
    if (error.status === 404 && readActiveSessionId() === sessionId) {
      clearActiveSessionId();
    }
    if (throwOnError) {
      throw error;
    }
    showError(error, conversation);
    return false;
  } finally {
    setLoading(false, conversation);
    if (
      conversation.loaded &&
      conversation.history?.hasMore &&
      isActiveConversation(conversation)
    ) {
      const generation = conversation.historyGeneration;
      let page = 0;
      for (; page < maximumInitialHistoryPages; page += 1) {
        if (
          generation !== conversation.historyGeneration ||
          !isActiveConversation(conversation) ||
          !conversation.history?.hasMore ||
          conversation.historyError ||
          (hasVisibleConversationMessages(conversation) &&
            elements.messages.scrollHeight > elements.messages.clientHeight + 1)
        ) {
          break;
        }
        await loadOlderHistory(conversation);
      }
      if (
        page === maximumInitialHistoryPages &&
        conversation.messages.length === 0 &&
        conversation.history?.hasMore &&
        !conversation.historyError
      ) {
        conversation.historyError = "No chat messages found in the recent history pages. Retry to continue searching.";
        renderMessages(conversation);
      }
    }
  }
}

async function changeContext(value) {
  if (!contextPreferences.includes(value)) {
    return;
  }
  const previousContext = state.selectedContext;
  state.selectedContext = value;
  saveContextPreference(value);
  const conversation = activeConversation();
  if (!conversation.sessionId) {
    state.composer.sessionContext = value;
    setStatus("The selected context will apply to your first message", conversation);
    const updated = await loadContextDefaults(value);
    if (!updated && state.composer === conversation && !state.activeSessionId) {
      state.selectedContext = previousContext;
      saveContextPreference(previousContext);
      conversation.sessionContext = previousContext;
      renderConfigurationControls();
    }
    return;
  }
  if (conversation.sessionContext === value) {
    renderConfigurationControls();
    return;
  }
  const loaded = await loadConversation(conversation.sessionId, value, true);
  if (!loaded) {
    state.selectedContext = previousContext;
    saveContextPreference(previousContext);
    renderConfigurationControls();
  }
}

async function changeConfigOption(configId, value) {
  const conversation = activeConversation() ?? state.composer;
  if (
    !conversation ||
    conversation.busy ||
    conversation.loading ||
    conversation.configurationBusy ||
    typeof value !== "string" ||
    // The default agent is the empty value.
    (value.length === 0 && configId !== "agent")
  ) {
    return;
  }

  if (!conversation.sessionId) {
    const previousConfigOptions = conversation.configOptions;
    const previousConfigOverrides = { ...conversation.configOverrides };
    const option = conversation.configOptions.find((candidate) => candidate.id === configId);
    if (
      !option ||
      !configOptionValues(option).some((candidate) => candidate.value === value)
    ) {
      return;
    }
    conversation.configOverrides[configId] = value;
    conversation.configOptions = conversation.configOptions.map((candidate) => (
      candidate.id === configId
        ? { ...candidate, currentValue: value }
        : candidate
    ));
    renderConfigurationControls();
    if (configId === "model") {
      setStatus("Updating settings for the selected model...", conversation);
      const updated = await loadContextDefaults(state.selectedContext);
      if (updated && state.composer === conversation && !state.activeSessionId) {
        setStatus("This setting will apply to your first message", conversation);
      } else if (state.composer === conversation && !state.activeSessionId) {
        conversation.configOptions = previousConfigOptions;
        conversation.configOverrides = previousConfigOverrides;
        renderConfigurationControls();
      }
    } else {
      setStatus("This setting will apply to your first message", conversation);
    }
    return;
  }

  setConfigurationBusy(true, conversation);
  setStatus("Updating conversation settings...", conversation);
  const previousSessionId = conversation.sessionId;
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(previousSessionId)}/config`, {
      method: "POST",
      body: JSON.stringify({ configId, value })
    });
    applySessionReplacement(result, previousSessionId);
    conversation.configOptions = Array.isArray(result.configOptions)
      ? result.configOptions
      : [];
    if (configId === "model") {
      resetContextUsage(conversation);
      renderUsage(conversation);
    }
    setStatus("Ready", conversation);
  } catch (error) {
    showError(error, conversation);
  } finally {
    setConfigurationBusy(false, conversation);
  }
}

async function drainPromptQueue(conversation = activeConversation()) {
  if (!conversation || !conversation.sessionId) {
    return;
  }
  if (conversation.drainPromise) {
    return conversation.drainPromise;
  }

  conversation.drainPromise = (async () => {
    if (conversation.busy || conversation.promptQueue.length === 0 ||
      (conversationIsPaused(conversation) && !conversation.promptQueue[0].resume)) {
      return;
    }

    const runId = conversation.promptRunId + 1;
    conversation.promptRunId = runId;
    setBusy(true, conversation);
    let finalStatus = "Ready";
    while (conversation.promptQueue.length > 0) {
      if (conversation.pauseRequest) {
        await conversation.pauseRequest;
      }
      if (conversation.promptRunId !== runId) {
        return;
      }
      if (conversationIsPaused(conversation) && !conversation.promptQueue[0]?.resume) {
        finalStatus = "Conversation paused";
        break;
      }
      const queuedPrompt = conversation.promptQueue.shift();
      renderSessionList();
      if (!queuedPrompt) {
        continue;
      }

      conversation.currentTurnKey = queuedPrompt.messageKey;
      conversation.activePromptKey = queuedPrompt.messageKey;
      conversation.currentToolGroupKey = `tool-group:${queuedPrompt.messageKey}`;
      conversation.lastStreamRole = "user";
      conversation.currentAssistantMessageKey = null;
      setStatus(
        queuedPrompt.resume ? "Resuming conversation..."
          : queuedPrompt.reconnect
          ? "Reloading MCP connections..."
          : conversation.promptQueue.length > 0
            ? `Copilot is working... ${conversation.promptQueue.length} queued`
            : "Copilot is working...",
        conversation
      );
      const controller = new AbortController();
      conversation.promptRequestController = controller;
      try {
        const action = queuedPrompt.resume ? "resume" : "messages";
        const result = await api(`/api/sessions/${encodeURIComponent(queuedPrompt.sessionId)}/${action}`, {
          method: "POST",
          signal: controller.signal,
          ...(queuedPrompt.pendingSend ? {
            headers: submissionHeaders(queuedPrompt.pendingSend.id, queuedPrompt.pendingSend.scope)
          } : {}),
          body: JSON.stringify(queuedPrompt.resume
            ? { clientPromptId: queuedPrompt.messageKey }
            : promptRequestBody(queuedPrompt))
        });
        if (queuedPrompt.pendingSend) {
          forgetPendingSend(queuedPrompt.pendingSend.id, conversation);
        }
        if (conversation.promptRunId !== runId) {
          return;
        }
        finalStatus = promptCompletionStatus(result.stopReason);
        if (result.stopReason !== "cancelled" && result.stopReason !== "paused" && !queuedPrompt.resume) {
          applyFallbackConversationTitle(queuedPrompt, conversation);
        }
        await refreshSessions();
        if (conversation.promptRunId !== runId) {
          return;
        }
        conversation.cancelRequested = false;
        if (result.stopReason === "paused") {
          break;
        }
      } catch (error) {
        if (queuedPrompt.pendingSend && ["server-restarted", creditLimitStopReason, "session_paused", "session_archived"].includes(error.code)) {
          // These rejections did not send this message to Copilot.
          retainPendingSendForReview(queuedPrompt.pendingSend, conversation);
        } else if (queuedPrompt.pendingSend && error.status) {
          forgetPendingSend(queuedPrompt.pendingSend.id, conversation);
        }
        if (conversation.promptRunId !== runId) {
          return;
        }
        finalStatus = error.code === creditLimitStopReason ? creditLimitStatus : "Something went wrong";
        showError(error, conversation);
        conversation.cancelRequested = false;
        if (queuedPrompt.resume && conversationIsPaused(conversation)) {
          break;
        }
      } finally {
        if (conversation.promptRequestController === controller) {
          conversation.promptRequestController = null;
        }
      }
    }
    if (conversation.promptRunId !== runId) {
      return;
    }
    setBusy(false, conversation);
    pendingPromptCompletions.delete(conversation.sessionId);
    setStatus(finalStatus, conversation);
  })();

  try {
    await conversation.drainPromise;
  } finally {
    conversation.drainPromise = null;
  }
}

function promptRequestBody(prompt) {
  return {
    text: prompt.text,
    clientPromptId: prompt.messageKey ?? prompt.id,
    reconnect: prompt.reconnect === true,
    attachments: prompt.attachments.map(({ name, mimeType, size, data }) => ({
      name, mimeType, size, data
    }))
  };
}

async function sendPrompt(event) {
  event.preventDefault();
  if (pendingVoiceSubmit) {
    await pendingVoiceSubmit;
    return;
  }
  const voiceSession = voiceInputState.session;
  if (voiceSession?.input === elements.input) {
    const conversation = currentComposerConversation();
    pendingVoiceSubmit = (async () => {
      await stopVoiceInput(voiceSession);
      if (currentComposerConversation() !== conversation) {
        return;
      }
      await submitPrompt();
    })();
    try {
      await pendingVoiceSubmit;
    } finally {
      pendingVoiceSubmit = null;
    }
    return;
  }
  await submitPrompt();
}

function samePendingSubmission(left, right) {
  return left.text === right.text &&
    left.attachments.length === right.attachments.length &&
    left.attachments.every((attachment, index) => (
      attachment === right.attachments[index]
    )) &&
    left.selections.length === right.selections.length &&
    left.selections.every((selection, index) => (
      selection === right.selections[index]
    ));
}

async function submitPrompt() {
  let conversation = currentComposerConversation();
  if (conversationIsArchived(conversation)) {
    setStatus(restoreBeforeSendingMessage, conversation);
    return;
  }
  persistComposerDraft();
  if (conversationIsPaused(conversation) || conversation.pauseRequest) {
    setStatus("Resume the conversation before sending another prompt", conversation);
    return;
  }
  const text = elements.input.value;
  const selectionReferences = [...conversation.selections];
  const attachmentReferences = [...conversation.attachments];
  const selections = selectionReferences.map(copySelectionReference);
  if (
    (!text.trim() && attachmentReferences.length === 0 && selections.length === 0) ||
    conversation.loading ||
    conversation.configurationBusy ||
    conversation.attachmentBusy
  ) {
    return;
  }
  if (conversation.sessionId && workingDirectoryChangesInFlight.has(conversation.sessionId)) {
    setStatus("Wait for the working directory to change before sending", conversation);
    return;
  }
  if (hasReachedSessionCreditLimit(conversation)) {
    setStatus(`${creditLimitStatus}. Raise or remove it to send.`, conversation);
    elements.sessionLimitButton.focus();
    return;
  }
  const displayText = text.trim()
    ? text
    : selections.length > 0 && !selections.some((selection) => selection.question)
      ? "Please explain these selected passages."
      : text;
  const attachments = attachmentReferences.map((attachment) => ({ ...attachment }));
  const capabilityError = attachmentCapabilityError(attachments);
  if (capabilityError) {
    addMessage("system", capabilityError, null, [], conversation);
    setStatus("Attachments are not supported", conversation);
    return;
  }
  if (!state.requestScope) {
    showError(new Error("Copilot is still connecting. Wait for the connection before sending."), conversation);
    return;
  }

  const submissionConversation = conversation;
  const submission = {
    text,
    draftRevision: conversation.draftRevision,
    attachments: attachmentReferences,
    selections: selectionReferences
  };
  if (submissionConversation.pendingSubmissions.some((pending) => (
    samePendingSubmission(pending, submission)
  ))) {
    return;
  }
  submissionConversation.pendingSubmissions.push(submission);
  let pendingSend = null;
  let pendingSendWarning = null;
  // An unsent first message is shown in the conversation and cleared from the composer until it is queued.
  let firstPromptHeld = false;
  try {
    if (!conversation.sessionId) {
      ensureNewConversationRequest(conversation);
    }
    // A pending working-directory note goes with the first normal message after a change, never with a slash command.
    const pendingDirectory = conversation.sessionId ? pendingWorkingDirectoryNote(conversation.sessionId) : null;
    const attachNote = Boolean(pendingDirectory) && !text.trimStart().startsWith("/");
    const selectedPrompt = promptWithSelections(displayText, selections);
    const promptText = attachNote
      ? `${workingDirectoryNote(pendingDirectory)}\n\n${selectedPrompt}`
      : selectedPrompt;
    if (attachNote) {
      clearPendingWorkingDirectoryNote(conversation.sessionId);
    }
    pendingSend = {
      id: crypto.randomUUID(),
      scope: state.requestScope,
      creation: conversation.creationRequest,
      sessionId: conversation.sessionId,
      text: promptText,
      displayText,
      attachments,
      selections
    };
    try {
      savePendingSend(pendingSend);
      if (conversation.failedPendingSendId) {
        forgetPendingSend(conversation.failedPendingSendId);
        conversation.failedPendingSendId = null;
      }
    } catch (error) {
      pendingSendWarning = new Error(
        `Unable to preserve this message across a refresh. Keep this page open until sending finishes: ${error.message}`
      );
      showError(pendingSendWarning, conversation);
      pendingSend = null;
    }
    if (!conversation.sessionId) {
      // The message moves from the composer into the conversation while its conversation is created behind it.
      if (pendingSend) {
        beginFirstPromptPending(conversation, pendingSend, displayText, attachments, selections);
        clearSentDraft(submissionConversation, submission);
        firstPromptHeld = true;
      }
      try {
        conversation = await createServerConversation(submissionConversation);
      } finally {
        if (pendingSend) {
          endFirstPromptPending(submissionConversation, pendingSend.id);
          discardFirstPrompt(submissionConversation, pendingSend.id);
        }
      }
    }
    if (!conversation?.sessionId) {
      if (pendingSend) {
        // A refresh can abort the response after the server accepted creation.
        submissionConversation.failedPendingSendId = pendingSend.id;
      }
      return;
    }
    if (conversation.newerHistoryHidden) {
      const loaded = await loadConversation(conversation.sessionId, undefined, true, true);
      if (!loaded || currentComposerConversation() !== conversation || conversationIsArchived(conversation)) {
        if (pendingSend) {
          forgetPendingSend(pendingSend.id, submissionConversation);
        }
        return;
      }
    }
    if (currentComposerConversation() === conversation &&
        conversation.activeSessionIsNew && conversation.messages.length === 0 &&
        conversation.sessionContext !== state.selectedContext) {
      conversation = await createServerConversation(conversation);
    }
    if (!conversation?.sessionId) {
      if (pendingSend) {
        submissionConversation.failedPendingSendId = pendingSend.id;
      }
      return;
    }
    if (pendingSend) {
      pendingSend.sessionId = conversation.sessionId;
      savePendingSend(pendingSend);
    } else if (pendingSendWarning && !conversation.messages.some((message) => (
      message.role === "system" && message.text === pendingSendWarning.message
    ))) {
      showError(pendingSendWarning, conversation);
    }

    if (selections.length > 0) {
      const persisted = persistSelectionMessageMetadata(
        conversation.sessionId,
        promptText,
        displayText,
        selections,
        pendingSend?.id
      );
      if (!persisted) {
        showSelectionNotice(
          "Selections were sent, but browser storage is unavailable; their chips may expand after a refresh."
        );
      }
    }
    if (currentComposerConversation() === conversation) {
      persistComposerDraft();
    }
    clearSentDraft(conversation, submission);
    firstPromptHeld = false;
    enqueuePrompt(conversation, promptText, attachments, { displayText, selections, pendingSend });
  } catch (error) {
    if (pendingSend) {
      if (error.status) {
        forgetPendingSend(pendingSend.id, submissionConversation);
      } else {
        (conversation ?? submissionConversation).failedPendingSendId = pendingSend.id;
      }
    }
    showError(error, conversation ?? submissionConversation);
  } finally {
    if (firstPromptHeld) {
      restoreUnsentFirstPrompt(submissionConversation, submission, pendingSend);
    }
    const submissionIndex = submissionConversation.pendingSubmissions.indexOf(submission);
    if (submissionIndex >= 0) {
      submissionConversation.pendingSubmissions.splice(submissionIndex, 1);
    }
  }
}

function beginFirstPromptPending(conversation, pendingSend, displayText, attachments, selections) {
  addMessage("user", displayText, pendingSend.id, attachments, conversation, selections);
  conversation.startingPromptKeys.add(pendingSend.id);
  setStatus("Starting conversation...", conversation);
  renderComposerStartingState();
}

function endFirstPromptPending(conversation, key) {
  conversation.startingPromptKeys.delete(key);
  renderComposerStartingState();
}

// A promoted conversation already holds its own messages, so only an unsent first message is removed.
function discardFirstPrompt(conversation, key) {
  if (conversation.sessionId !== null || !conversation.messageKeys.has(key)) {
    return;
  }
  conversation.messages.splice(conversation.messageKeys.get(key), 1);
  reindexMessages(conversation);
  scheduleMessagesRender(conversation);
}

function renderComposerStartingState(conversation = currentComposerConversation()) {
  const starting = conversation.sessionId === null && conversation.startingPromptKeys.size > 0;
  elements.composer.classList.toggle("is-starting", starting);
}

function renderComposerDraft(conversation) {
  if (currentComposerConversation() !== conversation) {
    return;
  }
  elements.input.value = conversation.draft;
  resizePromptInput();
  renderAttachmentList();
  renderSelectionList();
}

// Newer edits stay in place: the draft is cleared only while it is still the text that was sent.
function clearSentDraft(conversation, submission) {
  if (conversation.draftRevision === submission.draftRevision && conversation.draft === submission.text) {
    conversation.draft = "";
    conversation.draftRevision += 1;
  }
  const sentAttachmentIds = new Set(submission.attachments.map((attachment) => attachment.id));
  const sentSelectionIds = new Set(submission.selections.map((selection) => selection.id));
  conversation.attachments = conversation.attachments.filter((attachment) => !sentAttachmentIds.has(attachment.id));
  conversation.selections = conversation.selections.filter((selection) => !sentSelectionIds.has(selection.id));
  if (conversation.selections.length === 0) {
    conversation.nextSelectionNumber = 1;
  }
  renderComposerDraft(conversation);
}

// An unsent first message returns to its composer. If that composer already has new input, or was replaced,
// the message stays in the review list above the composer instead.
function restoreUnsentFirstPrompt(conversation, submission, pendingSend) {
  const canRestoreInPlace = conversation === state.composer || conversation.sessionId !== null;
  const composerIsEmpty = conversation.draft === "" &&
    conversation.attachments.length === 0 &&
    conversation.selections.length === 0;
  if (!canRestoreInPlace || !composerIsEmpty) {
    if (conversation.failedPendingSendId === pendingSend.id) {
      conversation.failedPendingSendId = null;
    }
    retainPendingSendForReview(pendingSend, conversation);
    return;
  }
  conversation.draft = submission.text;
  conversation.draftRevision += 1;
  conversation.attachments = [...submission.attachments];
  conversation.selections = [...submission.selections];
  conversation.nextSelectionNumber = Math.max(0, ...conversation.selections.map((selection) => selection.number)) + 1;
  // A refresh can abort the response after the server accepted creation.
  conversation.failedPendingSendId = pendingSend.id;
  renderComposerDraft(conversation);
}

function enqueuePrompt(
  conversation,
  text,
  attachments,
  { reconnect = false, displayText = text, selections = [], pendingSend = null, resume = false } = {}
) {
  const messageKey = pendingSend?.id ?? nextSyntheticMessageKey("local-user", conversation);
  const queuedPrompt = {
    sessionId: conversation.sessionId,
    text,
    displayText,
    attachments,
    selections,
    messageKey,
    reconnect,
    resume,
    pendingSend
  };
  touchSessionActivity(conversation.sessionId);
  addMessage("user", displayText, messageKey, attachments, conversation, selections);
  const messageIndex = conversation.messageKeys.get(messageKey);
  const optimisticMessage = Number.isInteger(messageIndex)
    ? conversation.messages[messageIndex]
    : null;
  if (optimisticMessage) {
    optimisticMessage.clientPromptId = messageKey;
    optimisticMessage.localMessageKey = messageKey;
    optimisticMessage.optimisticPrompt = true;
    if (selections.length > 0) {
      const metadata = [...(selectionMessageMetadata[conversation.sessionId] ?? [])]
        .reverse().find((entry) => entry.promptText === text && !entry.clientPromptId);
      if (metadata) {
        metadata.clientPromptId = messageKey;
        writeSelectionMessageMetadata(metadata);
      }
    }
  }
  if (resume) {
    conversation.promptQueue.unshift(queuedPrompt);
  } else {
    conversation.promptQueue.push(queuedPrompt);
  }
  renderSessionList();
  if (!resume && (conversationIsPaused(conversation) || conversation.pauseRequest)) {
    return;
  }
  if (promptIsActive(conversation)) {
    if (conversation.cancelRequested) {
      setStatus(
        `${conversation.promptQueue.length} prompt${
          conversation.promptQueue.length === 1 ? "" : "s"
        } waiting for the current prompt to stop`,
        conversation
      );
    } else {
      void cancelPrompt("Stopping current prompt...", conversation);
    }
    return;
  }
  void drainPromptQueue(conversation);
}

async function reconnectTools() {
  let conversation = activeConversation();
  if (!canReloadMcp(conversation)) {
    return;
  }
  if (!conversation.sessionId) {
    if (!state.requestScope) {
      showError(new Error("Copilot is still connecting. Wait for the connection before reconnecting tools."), conversation);
      return;
    }
    // The reload runs as a prompt, so a new conversation must first get a session.
    ensureNewConversationRequest(conversation);
    const creation = createServerConversation(conversation);
    renderConfigurationControls();
    conversation = await creation;
    // Nothing else re-renders the button when creation fails.
    renderConfigurationControls();
    if (!conversation || !canReloadMcp(conversation)) {
      return;
    }
  }
  if (conversation.newerHistoryHidden) {
    const loaded = await loadConversation(conversation.sessionId, undefined, true);
    if (!loaded || activeConversation() !== conversation || !canReloadMcp(conversation)) {
      return;
    }
  }
  enqueuePrompt(conversation, "/mcp reload", [], { reconnect: true });
}

async function togglePromptPause(conversation = activeConversation()) {
  if (!conversation?.sessionId || elements.pause.disabled) {
    return;
  }
  if (conversationIsPaused(conversation)) {
    if (hasReachedSessionCreditLimit(conversation)) {
      showError(new Error("Raise or remove the session credit limit before resuming."), conversation);
      return;
    }
    enqueuePrompt(conversation, "Resume paused work", [], { resume: true });
    return;
  }
  const sessionId = conversation.sessionId;
  const promptId = serverPromptStates.get(sessionId)?.promptId;
  if (!promptId) {
    return;
  }
  const request = beginServerPromptStateRequest();
  const pauseRequest = api(`/api/sessions/${encodeURIComponent(sessionId)}/pause`, {
    method: "POST",
    body: JSON.stringify({ promptId })
  }).then((result) => {
    const prompt = applyServerPromptState(sessionId, result, request);
    if (prompt.paused) {
      setStatus(prompt.busy ? "Pausing conversation..." : "Conversation paused", conversation);
    }
  }).catch((error) => {
    showError(error, conversation);
  }).finally(() => {
    conversation.pauseRequest = null;
    renderConversationControls();
  });
  conversation.pauseRequest = pauseRequest;
  setStatus("Pausing conversation...", conversation);
  renderConversationControls();
  await pauseRequest;
}

async function cancelPrompt(statusMessage = "Cancelling...", conversation = activeConversation()) {
  if (!conversation?.sessionId || !promptIsActive(conversation)) {
    return;
  }
  if (conversation.cancelRequested || conversationIsPaused(conversation) || conversation.pauseRequest) {
    return;
  }
  const promptId = conversation.recoveredPrompt
    ? conversation.recoveredPromptId
    : conversation.activePromptKey;
  conversation.cancelRequested = true;
  setStatus(statusMessage, conversation);
  renderPromptControls();
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(conversation.sessionId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(promptId ? { promptId } : {})
    });
    if (result.cancelled !== true) {
      if (
        promptId === (conversation.recoveredPrompt
          ? conversation.recoveredPromptId
          : conversation.activePromptKey)
      ) {
        conversation.cancelRequested = false;
        setStatus("The current prompt has already finished", conversation);
        renderPromptControls();
      }
    }
  } catch (error) {
    conversation.cancelRequested = false;
    showError(error, conversation);
    renderPromptControls();
  }
}

function scheduleEventReconnect() {
  if (eventReconnectTimer !== null) {
    return;
  }
  eventReconnectTimer = window.setTimeout(() => {
    eventReconnectTimer = null;
    void reconnectEvents();
  }, eventReconnectDelayMs);
  eventReconnectDelayMs = Math.min(
    eventReconnectDelayMs * 2,
    eventReconnectMaximumDelayMs
  );
}

async function refreshBrowserSession() {
  const response = await fetch("/", {
    cache: "no-store",
    credentials: "same-origin"
  });
  if (!response.ok) {
    throw new Error(`Browser session refresh failed (${response.status})`);
  }
  await response.text();
}

async function reconnectEvents() {
  if (eventReconnectInProgress) {
    return;
  }
  eventReconnectInProgress = true;
  try {
    await refreshBrowserSession();
  } catch {
    eventReconnectInProgress = false;
    scheduleEventReconnect();
    return;
  }
  eventReconnectInProgress = false;
  connectEvents();
}

function connectEvents() {
  const initialComposer = state.composer;
  let pendingSends = [];
  if (!pendingSendsRestored) {
    try {
      pendingSends = readPendingSends();
    } catch (error) {
      showError(new Error(`Unable to restore pending messages: ${error.message}`));
    }
  }
  const source = new EventSource("/api/events");
  eventSource = source;
  source.addEventListener("ready", (event) => {
    if (eventSource !== source) {
      return;
    }
    eventReconnectDelayMs = eventReconnectInitialDelayMs;
    const data = JSON.parse(event.data);
    state.requestScope = data.requestScope;
    applyBranding(data.brandName, data.brandInitial);
    state.capabilities = data.capabilities ?? state.capabilities;
    applySpeechCapability();
    applyTerminalCapability();
    state.projectsDirectory = data.projectsDirectory ?? "";
    state.newSessionDefaults = data.newSessionDefaults ?? state.newSessionDefaults;
    state.nativeMessageHistoryAvailable =
      data.nativeMessageHistoryAvailable === true;
    changesPanel?.setEditorUrlTemplate(data.editorUrlTemplate);
    if (!hasStoredContextPreference() && state.newSessionDefaults?.context) {
      state.selectedContext = state.newSessionDefaults.context;
    }
    setConnection("connected", "Connected");
    serverControlState.stopped = false;
    clearServerStatus();
    renderServerControls();
    void loadContextDefaults(state.selectedContext);
    void (async () => {
      try {
        await refreshSessions();
        await reconcileKnownConversationStatuses(state.activeSessionId);
        await restoreActiveConversation();
        await restorePendingSends(pendingSends, initialComposer);
      } catch (error) {
        showError(error);
      }
    })();
    renderConversationControls();
  });
  source.addEventListener("session-update", (event) => {
    const params = JSON.parse(event.data);
    handleSessionUpdate(params);
    const update = params?.update;
    if (
      typeof params?.sessionId === "string" &&
      update?.sessionUpdate === "tool_call_update" &&
      (update.status === "completed" || update.status === "failed")
    ) {
      changesPanel?.notifyToolCompletion(params.sessionId);
    }
  });
  source.addEventListener("native-message", (event) => {
    handleNativeMessage(JSON.parse(event.data));
  });
  source.addEventListener("session-event", (event) => {
    handleRawSessionEvent(JSON.parse(event.data));
  });
  source.addEventListener("permission-request", (event) => {
    showPermissionRequest(JSON.parse(event.data));
  });
  source.addEventListener("server-error", (event) => {
    const data = JSON.parse(event.data);
    showError(new Error(data.message ?? "The local Copilot bridge reported an error"));
  });
  source.addEventListener("session-activity", (event) => {
    const data = JSON.parse(event.data);
    if (
      !data ||
      typeof data.sessionId !== "string" ||
      typeof data.lastActivityAt !== "string"
    ) {
      return;
    }
    const session = state.sessions.find((item) => item.sessionId === data.sessionId);
    if (!session) {
      void refreshSessions().catch(showError);
      return;
    }
    session.lastActivityAt = latestTimestamp(
      session.lastActivityAt,
      data.lastActivityAt
    ) ?? data.lastActivityAt;
    renderSessionList();
  });
  source.addEventListener("session-created", (event) => {
    if (!upsertSession(JSON.parse(event.data))) {
      void refreshSessions().catch(showError);
    }
  });
  source.addEventListener("session-archive-updated", (event) => {
    const data = JSON.parse(event.data);
    if (typeof data?.sessionId === "string") {
      applySessionArchive(
        data.sessionId,
        typeof data.archivedAt === "string" ? data.archivedAt : null
      );
    }
  });
  source.addEventListener("session-usage", (event) => {
    const data = JSON.parse(event.data);
    if (typeof data?.sessionId === "string") {
      const conversation = conversationState(data.sessionId);
      conversation.usageRevision += 1;
      applySessionUsage(data.usage, conversation);
    }
  });
  source.addEventListener("session-replaced", (event) => {
    const data = JSON.parse(event.data);
    if (typeof data.previousSessionId === "string") {
      applySessionReplacement(data, data.previousSessionId);
    }
  });
  for (const eventName of ["terminal-created", "terminal-updated", "terminal-removed"]) {
    source.addEventListener(eventName, (event) => {
      terminalPanel?.handleServerEvent(eventName, JSON.parse(event.data));
    });
  }
  source.addEventListener("session-deleted", (event) => {
    const data = JSON.parse(event.data);
    if (typeof data?.sessionId === "string") {
      applyServerPromptState(data.sessionId, { busy: false, paused: false });
      changesPanel?.forgetSession(data.sessionId);
      clearPendingWorkingDirectoryNote(data.sessionId);
      renderConversationControls();
    }
    void refreshSessions().catch(showError);
  });
  source.addEventListener("session-renamed", (event) => {
    const data = JSON.parse(event.data);
    if (
      !data ||
      typeof data.sessionId !== "string" ||
      typeof data.title !== "string"
    ) {
      return;
    }
    const session = state.sessions.find((item) => item.sessionId === data.sessionId);
    if (session) {
      session.title = data.title;
      session.customTitle = data.title;
    }
    const conversation = conversationState(data.sessionId);
    conversation.activeSessionTitleOverride = data.title;
    conversation.activeSessionIsNew = false;
    renderSessionList();
  });
  source.addEventListener("session-prompt-started", (event) => {
    const data = JSON.parse(event.data);
    if (
      !data ||
      typeof data.sessionId !== "string" ||
      typeof data.promptId !== "string"
    ) {
      return;
    }
    applyServerPromptState(data.sessionId, { busy: true, promptId: data.promptId });
    const session = state.sessions.find((item) => item.sessionId === data.sessionId);
    if (!session) {
      renderConversationControls();
      void refreshSessions().catch(showError);
      return;
    }
    renderSessionList();
    renderConversationControls();
    renderConnectionStatus();
  });
  source.addEventListener("session-pause-state", (event) => {
    const data = JSON.parse(event.data);
    if (typeof data?.sessionId !== "string") {
      return;
    }
    const prompt = applyServerPromptState(data.sessionId, data);
    const conversation = conversationState(data.sessionId, false);
    if (conversation && prompt.paused) {
      setStatus(prompt.busy ? "Pausing conversation..." : "Conversation paused", conversation);
    } else if (conversation?.status === "Conversation paused") {
      setStatus(prompt.busy ? "Copilot is working..." : "Ready", conversation);
    }
    renderPromptControls();
  });
  source.addEventListener("session-prompt-complete", (event) => {
    const data = JSON.parse(event.data);
    if (
      !data ||
      typeof data.sessionId !== "string" ||
      typeof data.promptId !== "string"
    ) {
      return;
    }
    const promptState = serverPromptStates.get(data.sessionId);
    if (!promptState?.promptId || promptState.promptId === data.promptId) {
      applyServerPromptState(data.sessionId, { busy: false, paused: data.paused });
    }
    renderSessionList();
    renderConversationControls();
    renderConnectionStatus();
    changesPanel?.notifyPromptComplete(data.sessionId);
    const conversation = conversationState(data.sessionId);
    if (finishRecoveredPrompt(data, conversation)) {
      return;
    }
    if (conversation.busy) {
      return;
    }
    if (conversation.loaded) {
      return;
    }
    pendingPromptCompletions.set(data.sessionId, data);
  });
  source.onerror = () => {
    if (eventSource !== source) {
      return;
    }
    source.close();
    setConnection("error", "Disconnected; retrying...");
    scheduleEventReconnect();
  };
}

elements.newChat.addEventListener("click", () => {
  startNewConversation();
});
elements.messages.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  const filePreviewLink = target.closest("a[data-local-file-preview]");
  if (filePreviewLink instanceof HTMLAnchorElement && elements.messages.contains(filePreviewLink)) {
    event.preventDefault();
    void openLocalFilePreview(
      filePreviewLink.href,
      filePreviewLink.textContent?.trim() ?? "File preview"
    );
    return;
  }
  const button = target.closest("button.block-copy");
  if (button?.classList.contains("code-copy")) {
    void copyCodeBlock(button);
  } else if (button?.classList.contains("table-copy")) {
    void copyTable(button);
  }
});
elements.messages.addEventListener("scroll", updateScrollToBottomButton, { passive: true });
elements.filePreviewFormatted.addEventListener("click", () => setFilePreviewViewMode("formatted"));
elements.filePreviewRaw.addEventListener("click", () => setFilePreviewViewMode("raw"));
elements.filePreviewEdit.addEventListener("click", startFilePreviewEdit);
elements.filePreviewSave.addEventListener("click", () => void saveFilePreviewEdit());
elements.filePreviewCancel.addEventListener("click", cancelFilePreviewEdit);
elements.filePreviewContent.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  const filePreviewLink = target.closest("a[data-local-file-preview]");
  if (filePreviewLink instanceof HTMLAnchorElement) {
    event.preventDefault();
    void openLocalFilePreview(
      filePreviewLink.href,
      filePreviewLink.textContent?.trim() ?? "File preview"
    );
    return;
  }
  const button = target.closest("button.block-copy");
  if (button?.classList.contains("code-copy")) {
    void copyCodeBlock(button);
  } else if (button?.classList.contains("table-copy")) {
    void copyTable(button);
  }
});
elements.messages.addEventListener("scroll", () => {
  const conversation = activeConversation();
  if (!conversation || conversation.loading) {
    return;
  }
  const top = elements.messages.scrollTop;
  const movedUp = top < conversation.lastScrollTop - 1;
  conversation.lastScrollTop = top;
  conversation.lastScrollAtBottom = messagesAreAtBottom();
  if (movedUp && top < 160 && !conversation.historyError) {
    void loadOlderHistory(conversation);
  }
}, { passive: true });
elements.messages.addEventListener("keydown", handleMessageSelectionKeydown);
document.addEventListener("copy", handleMessageCopy);
elements.messages.addEventListener("scroll", updateAskSelection, { passive: true });
elements.messages.addEventListener("load", updateScrollToBottomButton, true);
elements.messages.addEventListener("toggle", updateScrollToBottomButton, true);
elements.selectionActions.addEventListener("mousedown", (event) => {
  event.preventDefault();
});
elements.askSelection.addEventListener("click", () => {
  const selected = pendingMessageSelection;
  if (selected) {
    hideAskSelection();
    showSelectionQuestion(selected);
  }
});
elements.selectionQuestion.addEventListener("submit", (event) => {
  event.preventDefault();
  void commitSelectionQuestion(false);
});
elements.selectionQuestionMic.addEventListener("click", () => {
  elements.selectionQuestionInput.focus({ preventScroll: true });
  toggleVoiceInput(elements.selectionQuestionInput);
});
elements.selectionQuestionInput.addEventListener("input", () => {
  trackVoiceInputEdit(elements.selectionQuestionInput);
  resizeSelectionQuestion();
});
if (/Mac|iPhone|iPad|iPod/.test(navigator.platform)) {
  elements.selectionQuestionSendModifier.textContent = "\u2318";
  elements.selectionQuestionSendModifier.setAttribute("aria-label", "Command");
}
elements.selectionQuestion.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeSelectionQuestion();
    elements.input.focus({ preventScroll: true });
  } else if (event.key === "Enter" && event.target === elements.selectionQuestionInput &&
      (!event.shiftKey || event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    if (!event.repeat) {
      void commitSelectionQuestion(event.metaKey || event.ctrlKey);
    }
  }
});
document.addEventListener("scroll", updateSelectionQuestion, { passive: true, capture: true });
window.addEventListener("resize", resizeSelectionQuestion);
elements.askBranchSelection.innerHTML = branchIconMarkup;
elements.askBranchSelection.addEventListener("click", askSelectionInSeparateConversation);
for (const button of elements.speakSelectionButtons) {
  button.addEventListener("click", () => speakSelectedText(button.dataset.speechLanguage));
}
document.addEventListener("pointerdown", (event) => {
  if (elements.selectionQuestion.contains(event.target)) {
    return;
  }
  if (selectionQuestion) {
    closeSelectionQuestion();
  }
  keyboardSelectionInProgress = false;
  for (const row of elements.messages.querySelectorAll(".message-selection-row")) {
    const menu = row.querySelector(".message-selection-menu");
    if (menu && !row.contains(event.target)) {
      menu.hidden = true;
      row.querySelector(".message-selection-summary").setAttribute("aria-expanded", "false");
    }
  }
  if (elements.selectionActions.contains(event.target)) {
    return;
  }
  if (elements.messages.contains(event.target)) {
    pointerSelectionInProgress = true;
    hideAskSelection();
    clearMessageSelectionHighlight();
  } else {
    pointerSelectionInProgress = false;
    hideAskSelection();
  }
});
document.addEventListener("pointerup", () => {
  if (!pointerSelectionInProgress) {
    return;
  }
  pointerSelectionInProgress = false;
  scheduleAskSelectionUpdate();
});
document.addEventListener("pointercancel", () => {
  pointerSelectionInProgress = false;
  hideAskSelection();
});
document.addEventListener("keyup", handleMessageSelectionKeyup);
window.addEventListener("resize", updateAskSelection);
elements.scrollToBottom.addEventListener("click", () => {
  const conversation = activeConversation();
  if (conversation?.newerHistoryHidden) {
    void loadConversation(conversation.sessionId, undefined, true);
    return;
  }
  elements.messages.scrollTo({
    top: elements.messages.scrollHeight,
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
  });
  updateScrollToBottomButton();
});
const messagesResizeObserver = new ResizeObserver(() => {
  updateScrollToBottomButton();
  const conversation = activeConversation();
  if (conversation && conversation.renderWidth !== elements.messages.clientWidth) {
    conversation.renderWidth = elements.messages.clientWidth;
    scheduleMessagesRender(conversation);
  }
});
messagesResizeObserver.observe(elements.messages);
elements.renameInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") {
    return;
  }
  event.preventDefault();
  if (!event.isComposing) {
    elements.renameForm.requestSubmit(elements.renameConfirm);
  }
});
elements.deleteDialog.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) {
    return;
  }
  event.preventDefault();
  elements.deleteForm.requestSubmit(elements.deleteConfirm);
});
elements.sessionList.addEventListener("click", (event) => {
  const button = event.target.closest("button.session-item");
  if (!button || !elements.sessionList.contains(button)) {
    return;
  }
  const sessionId = button.dataset.sessionId;
  if (sessionId) {
    void loadConversation(sessionId);
  }
});
elements.themeToggle.addEventListener("click", () => {
  themePreference = nextThemePreference(themePreference);
  saveThemePreference(themePreference);
  applyTheme(themePreference);
});
elements.sidebarToggle.addEventListener("click", () => {
  applySidebarState(!sidebarCollapsed);
  saveSidebarState(sidebarCollapsed);
});
elements.sidebarResizer.addEventListener("pointerdown", startSidebarResize);
elements.sidebarResizer.addEventListener("pointermove", updateSidebarResize);
elements.sidebarResizer.addEventListener("pointerup", finishSidebarResize);
elements.sidebarResizer.addEventListener("pointercancel", finishSidebarResize);
elements.sidebarResizer.addEventListener("lostpointercapture", finishSidebarResize);
elements.sidebarResizer.addEventListener("keydown", handleSidebarResizerKeydown);
window.addEventListener("resize", () => {
  applySidebarWidth(preferredSidebarWidth);
});
for (const [trigger, popover] of [
  [elements.modelOptionsButton, elements.modelOptions],
  [elements.sessionUsageButton, elements.sessionUsageDetails],
  [elements.usageButton, elements.usageSummary]
]) {
  const position = () => {
    const { left, top } = trigger.getBoundingClientRect();
    popover.style.setProperty("--popover-left", `${left}px`);
    popover.style.setProperty("--popover-bottom", `${window.innerHeight - top + 6}px`);
  };
  const autofocus = popover.matches("[autofocus]") ? popover : popover.querySelector("[autofocus]");
  let openedOnHover = false;
  let hoverCloseTimer;
  const scheduleHoverClose = () => {
    if (!openedOnHover) {
      return;
    }
    clearTimeout(hoverCloseTimer);
    // Leave time to cross the gap between the button and the interactive popover.
    hoverCloseTimer = setTimeout(() => {
      if (!trigger.matches(":hover") && !popover.matches(":hover") && !popover.contains(document.activeElement)) {
        popover.hidePopover();
      }
    }, 180);
  };
  trigger.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse") {
      return;
    }
    clearTimeout(hoverCloseTimer);
    if (!popover.matches(":popover-open")) {
      openedOnHover = true;
      // Hover must not move focus out of the prompt or another control.
      autofocus?.removeAttribute("autofocus");
      try {
        popover.showPopover({ source: trigger });
      } finally {
        autofocus?.setAttribute("autofocus", "");
      }
    }
  });
  trigger.addEventListener("pointerleave", scheduleHoverClose);
  trigger.addEventListener("click", (event) => {
    if (openedOnHover) {
      event.preventDefault();
      openedOnHover = false;
      clearTimeout(hoverCloseTimer);
      autofocus?.focus({ preventScroll: true });
    }
  });
  popover.addEventListener("pointerenter", () => clearTimeout(hoverCloseTimer));
  popover.addEventListener("pointerleave", scheduleHoverClose);
  popover.addEventListener("focusout", scheduleHoverClose);
  const observer = new ResizeObserver(position);
  popover.addEventListener("beforetoggle", (event) => {
    if (event.newState === "open") {
      position();
      observer.observe(elements.composer);
      observer.observe(elements.composer.parentElement);
      observer.observe(elements.modelOptionsButton);
      observer.observe(elements.sessionUsageButton);
      observer.observe(elements.usageButton);
    } else {
      openedOnHover = false;
      clearTimeout(hoverCloseTimer);
      observer.disconnect();
    }
  });
}
elements.modelSelect.addEventListener("change", () => {
  void changeConfigOption("model", elements.modelSelect.value);
});
elements.contextSelect.addEventListener("change", () => {
  void changeContext(elements.contextSelect.value);
});
elements.reasoningSelect.addEventListener("change", () => {
  void changeConfigOption("reasoning_effort", elements.reasoningSelect.value);
});
elements.sessionLimitButton.addEventListener("click", () => {
  const limit = currentComposerConversation().creditLimit;
  elements.sessionLimitInput.value = limit ?? "";
  elements.sessionLimitRemove.hidden = limit === null;
  elements.sessionLimitError.hidden = true;
  elements.sessionUsageDetails.hidePopover();
  elements.sessionUsageButton.focus();
  elements.sessionLimitDialog.showModal();
});
elements.sessionLimitForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void changeSessionCreditLimit(elements.sessionLimitInput.valueAsNumber);
});
elements.sessionLimitRemove.addEventListener("click", () => {
  void changeSessionCreditLimit(null);
});
elements.sessionLimitCancel.addEventListener("click", () => {
  elements.sessionLimitDialog.close();
});
elements.agentToggle.addEventListener("click", () => {
  setAgentOptionsExpanded(elements.agentToggle.getAttribute("aria-expanded") !== "true");
});
elements.agentOptions.addEventListener("click", (event) => {
  const option = event.target.closest("button[data-value]");
  if (option) {
    void changeConfigOption("agent", option.dataset.value);
  }
});
elements.search.addEventListener("input", renderSessionList);
elements.imagePreviewDialog.addEventListener("click", (event) => {
  if (event.target === elements.imagePreviewDialog) {
    closeImagePreview();
  }
});
elements.imagePreviewDialog.addEventListener("close", () => {
  if (!elements.imagePreviewDialog.open) {
    resetFilePreviewContent();
  }
});
// Escape and the close button both close the dialog natively, so they need the same unsaved-edits check.
elements.imagePreviewDialog.addEventListener("cancel", (event) => {
  if (!confirmDiscardFilePreviewEdits()) {
    event.preventDefault();
  }
});
elements.imagePreviewDialog.querySelector("form").addEventListener("submit", (event) => {
  if (!confirmDiscardFilePreviewEdits()) {
    event.preventDefault();
  }
});
function setMoreActionsOpen(open, { focusTrigger = false } = {}) {
  elements.moreActionsMenu.hidden = !open;
  elements.moreActions.setAttribute("aria-expanded", String(open));
  if (!open) {
    setAgentOptionsExpanded(false);
  }
  if (open) {
    elements.moreActionsMenu.querySelector("button:not(:disabled):not([hidden])")?.focus();
  } else if (focusTrigger) {
    elements.moreActions.focus();
  }
}

function setAgentOptionsExpanded(expanded) {
  elements.agentToggle.setAttribute("aria-expanded", String(expanded));
  elements.agentOptions.hidden = !expanded;
}

// The more-actions button signals a repository decision that is waiting in the Repository panel.
function setMoreActionsDecisionAttention(pending) {
  const label = pending ? "More actions, repository decision pending" : "More actions";
  elements.moreActions.classList.toggle("has-decision", pending);
  elements.moreActions.setAttribute("aria-label", label);
  elements.moreActions.title = label;
}

elements.moreActions.addEventListener("click", () => {
  setMoreActionsOpen(elements.moreActionsMenu.hidden);
});
elements.moreActionsMenu.addEventListener("click", (event) => {
  if (event.target.closest("button:not(:disabled):not([data-keep-menu-open])")) {
    setMoreActionsOpen(false);
  }
});
elements.moreActionsMenu.addEventListener("keydown", (event) => {
  // Options inside a collapsed agent list are not focusable.
  const items = Array.from(elements.moreActionsMenu.querySelectorAll("button:not(:disabled):not([hidden])"))
    .filter((item) => !item.closest("[hidden]"));
  const index = items.indexOf(document.activeElement);
  const target = {
    ArrowDown: items[(index + 1) % items.length],
    ArrowUp: items[(index - 1 + items.length) % items.length],
    Home: items[0],
    End: items.at(-1)
  }[event.key];
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    setMoreActionsOpen(false, { focusTrigger: true });
  } else if (event.key === "Tab") {
    setMoreActionsOpen(false);
  } else if (target) {
    event.preventDefault();
    target.focus();
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!elements.moreActionsMenu.hidden && !event.target.closest(".composer-more")) {
    setMoreActionsOpen(false);
  }
});
elements.attachFiles.addEventListener("click", () => {
  if (!elements.attachFiles.disabled) {
    elements.fileInput.click();
  }
});
elements.fileInput.addEventListener("change", () => {
  void addFiles(elements.fileInput.files);
  elements.fileInput.value = "";
});
elements.voiceInput.addEventListener("click", () => toggleVoiceInput(elements.input));
elements.input.addEventListener("input", () => {
  const conversation = currentComposerConversation();
  conversation.draft = elements.input.value;
  conversation.draftRevision += 1;
  trackVoiceInputEdit(elements.input);
  resizePromptInput();
});
elements.input.addEventListener("paste", handlePaste);
elements.composer.addEventListener("dragenter", (event) => {
  const conversation = currentComposerConversation();
  if (!hasFileTransfer(event.dataTransfer) || attachmentInputBlocked(conversation)) {
    return;
  }
  event.preventDefault();
  dragDepth += 1;
  elements.composer.classList.add("drop-target");
  elements.dropHint.hidden = false;
});
elements.composer.addEventListener("dragover", (event) => {
  const conversation = currentComposerConversation();
  if (!hasFileTransfer(event.dataTransfer)) {
    return;
  }
  if (conversationIsArchived(conversation)) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "none";
  } else if (!attachmentInputBlocked(conversation)) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }
});
elements.composer.addEventListener("dragleave", (event) => {
  if (!elements.composer.classList.contains("drop-target")) {
    return;
  }
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    clearDropTarget();
  }
});
elements.composer.addEventListener("drop", (event) => {
  const conversation = currentComposerConversation();
  const files = filesFromTransfer(event.dataTransfer);
  clearDropTarget();
  if (files.length === 0) {
    return;
  }
  if (conversationIsArchived(conversation)) {
    event.preventDefault();
  } else if (!attachmentInputBlocked(conversation)) {
    event.preventDefault();
    void addFiles(files);
  }
});
elements.composer.addEventListener("submit", (event) => {
  void sendPrompt(event);
});
elements.pause.addEventListener("click", () => {
  void togglePromptPause();
});
elements.cancel.addEventListener("click", () => {
  void cancelPrompt();
});
elements.reconnectTools.addEventListener("click", reconnectTools);
elements.serverRestart.addEventListener("click", () => runServerAction("restart"));
elements.serverStop.addEventListener("click", () => runServerAction("stop"));
elements.serverDialog.addEventListener("close", () => {
  // A close queued before the dialog reopened must not answer the newer confirmation.
  if (elements.serverDialog.open || pendingServerConfirmation === null) {
    return;
  }
  const resolve = pendingServerConfirmation;
  pendingServerConfirmation = null;
  resolve(elements.serverDialog.returnValue === "confirm");
});
elements.serverDialog.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) {
    return;
  }
  event.preventDefault();
  elements.serverForm.requestSubmit(elements.serverDialogConfirm);
});
elements.keepAwake.addEventListener("click", () => {
  setScreenWakeLockEnabled(!screenWakeLock.enabled);
  screenWakeLock.error = null;
  void updateScreenWakeLock();
});
elements.voicesOpen.addEventListener("click", () => {
  renderCloudVoicesDialog();
  elements.voicesDialog.showModal();
});
elements.quotaConfigOpen.addEventListener("click", () => {
  renderQuotaCalendar(state.quota.pace?.daysOff ?? []);
  elements.quotaConfigError.hidden = true;
  elements.quotaConfigDialog.showModal();
});
elements.quotaCalendar.addEventListener("click", (event) => {
  const day = event.target.closest("button[data-date]");
  if (!day || day.disabled) {
    return;
  }
  const amount = quotaHalfDayKeyHeld ? 0.5 : 1;
  // The same amount clicked again clears the day; the other amount switches it.
  const clearing = day.getAttribute("aria-pressed") === "true" && Number(day.dataset.amount) === amount;
  day.setAttribute("aria-pressed", String(!clearing));
  day.dataset.amount = String(amount);
  day.classList.toggle("quota-day-half", !clearing && amount === 0.5);
  renderQuotaDaysOffSummary();
});
elements.quotaConfigCancel.addEventListener("click", () => {
  elements.quotaConfigDialog.close();
});
elements.quotaConfigForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void saveQuotaConfig();
});
elements.voicesCloudEnabled.addEventListener("change", () => {
  // Stopping first also aborts a request already sent to Google.
  stopSelectionSpeech();
  stopCloudVoiceSample();
  setCloudSpeechEnabled(elements.voicesCloudEnabled.checked);
  updateSelectionSpeechProvider();
});
elements.voicesTabs.addEventListener("click", (event) => {
  const tab = event.target.closest('[role="tab"]');
  if (tab) {
    selectCloudVoiceTab(tab.dataset.language);
  }
});
elements.voicesTabs.addEventListener("keydown", (event) => {
  const tabs = Array.from(elements.voicesTabs.querySelectorAll('[role="tab"]'));
  const index = tabs.indexOf(event.target);
  const next = {
    ArrowRight: (index + 1) % tabs.length,
    ArrowLeft: (index - 1 + tabs.length) % tabs.length,
    Home: 0,
    End: tabs.length - 1
  }[event.key];
  if (index < 0 || next === undefined) {
    return;
  }
  event.preventDefault();
  selectCloudVoiceTab(tabs[next].dataset.language, { focus: true });
});
elements.voicesSections.addEventListener("change", (event) => {
  if (event.target.matches('input[type="radio"]')) {
    updateCloudVoiceChoice(event.target.dataset.language, { voice: event.target.value });
  }
});
elements.voicesSections.addEventListener("input", (event) => {
  if (event.target.matches('input[type="text"]')) {
    updateCloudVoiceChoice(event.target.dataset.language, { style: normalizeCloudVoiceStyle(event.target.value) });
  }
});
elements.voicesSections.addEventListener("click", (event) => {
  const sample = event.target.closest(".voice-sample");
  if (!sample || sample.disabled) {
    return;
  }
  const tone = sample.closest(".voices-panel").querySelector('input[type="text"]');
  void playCloudVoiceSample(
    sample.dataset.language,
    sample.dataset.voice,
    normalizeCloudVoiceStyle(tone.value),
    sample.closest(".voice-row").querySelector(".voice-feedback")
  );
});
elements.voicesReset.addEventListener("click", () => {
  stopCloudVoiceSample();
  saveCloudVoiceOverrides({});
  renderCloudVoicesDialog();
});
elements.voicesDone.addEventListener("click", () => {
  elements.voicesDialog.close();
});
elements.voicesDialog.addEventListener("close", () => {
  stopCloudVoiceSample();
  setVoicesStatus("");
});
renderVoiceInputControl();
initializeSelectionSpeech();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    stopSelectionSpeech();
    stopCloudVoiceSample();
    void stopVoiceInput(voiceInputState.session, {
      notice: "Voice input stopped because this tab was hidden."
    });
  }
  void updateScreenWakeLock();
});
window.addEventListener("pagehide", () => {
  void stopVoiceInput();
  stopSelectionSpeech();
  screenWakeLock.pageActive = false;
  void updateScreenWakeLock();
});
window.addEventListener("pageshow", () => {
  screenWakeLock.pageActive = true;
  void updateScreenWakeLock();
});
elements.permissionCancel.addEventListener("click", (event) => {
  event.preventDefault();
  elements.permissionDialog.close();
  void cancelPermission();
});
elements.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!event.repeat) {
      elements.composer.requestSubmit();
    }
  }
});

const handleSystemThemeChange = () => {
  if (themePreference === "system") {
    applyTheme("system");
  }
};
if (typeof systemThemeQuery.addEventListener === "function") {
  systemThemeQuery.addEventListener("change", handleSystemThemeChange);
} else {
  systemThemeQuery.addListener(handleSystemThemeChange);
}

terminalPanel = initTerminalPanel({ api });
filesPanel = initFilesPanel({
  api,
  openFile: (reference, name) => void openLocalFilePreview(localFilePreviewUrl(reference), name)
});
changesPanel = initChangesPanel({
  api,
  terminal: terminalPanel,
  filesPanel,
  openFileEditor: (absolutePath, name) => void openLocalFilePreview(
    localFilePreviewUrl(fileReference(absolutePath)),
    name,
    { edit: true }
  ),
  insertIntoComposer,
  askAboutSelection: showSelectionQuestion,
  onDiffRendered: restoreDiffSelectionQuestion,
  changeWorkingDirectory,
  onDecisionChange: setMoreActionsDecisionAttention,
  onRepositoryChange: refreshComposerAgents,
  attachFiles: async (files) => {
    const conversation = currentComposerConversation();
    const before = conversation.attachments.length;
    await addFiles(files);
    return conversation.attachments.length > before;
  },
  notify: (message) => setStatus(message, currentComposerConversation())
});
initEyeCare();
// The terminal entries are hidden only when the server could not start the terminal, and the reason is in its capability.
function applyTerminalCapability() {
  changesPanel?.setTerminalEnabled(state.capabilities.terminal?.enabled === true);
  terminalPanel?.setDefaultDirectory(state.capabilities.terminal?.defaultDirectory ?? null);
}
applyTerminalCapability();
renderSessionList();
renderConversationControls();
renderAttachmentList();
renderSelectionList();
renderUsage();
void refreshQuota();
resizePromptInput();
renderMessages();
renderConnectionStatus();
void updateScreenWakeLock();
void loadServerControlAvailability();
connectEvents();
