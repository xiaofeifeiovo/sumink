import type { GridSpacing, GridStyle, PdfMargin, PdfPaper, PenBarrelAction, PngBackground, PngPadding, PressureFeel } from '../model/preferences';
import type { SettingsGroup, SettingsSection } from '../model/settingsNavigator';
import type { NamedKey, ShortcutGroup, ShortcutId } from './shortcuts';

/**
 * Frozen TypeScript interface for all Chinese UI copy in `cross-platform/web`.
 * Authored and polished by Gemini 4 Neon in `cross-platform/web/src/ui/copy.ts`.
 * Consumed by Claude Opus 5.5 across UI components.
 * Includes Stage 1 + Stage 2 (AI modules, Settings, AutoCheck, Formula/Document conversion, Vector PDF).
 */

export interface AppCopy {
  app: {
    name: string;
    subtitle: string;
    untitledBoard: string;
    pwaDescription: string;
  };
  tools: {
    pen: string;
    eraser: string;
    lasso: string;
    insertSpace: string;
    shortcuts: {
      pen: string;
      eraser: string;
      lasso: string;
      insertSpace: string;
      pan: string;
      deleteSelection: string;
      clearSelection: string;
      undo: string;
      redo: string;
      pasteImage: string;
    };
  };
  penOptions: {
    widthLabel: string;
    fine: string;
    medium: string;
    bold: string;
    colorLabel: string;
    customColor: string;
    colors: {
      black: string;
      blue: string;
      red: string;
      green: string;
      orange: string;
      purple: string;
      gray: string;
    };
  };
  eraserOptions: {
    sizeLabel: string;
    presets: {
      small: string;
      medium: string;
      large: string;
      extraLarge: string;
    };
    radiusUnit: string;
    previewLabel: string;
  };
  lassoOptions: {
    modeLabel: string;
    freeform: string;
    freeformHint: string;
    rectangle: string;
    rectangleHint: string;
  };
  actions: {
    undo: string;
    redo: string;
    newBoard: string;
    openFile: string;
    saveFile: string;
    saveAs: string;
    exportPng: string;
    exportSelectionPng: string;
    exportPdf: string;
    insertImage: string;
    deleteSelected: string;
    clearBoard: string;
    confirmClearBoard: string;
    confirmDiscardChanges: string;
    /** Relaunch: the bound file changed on disk while the cached draft has unsaved edits. */
    confirmDiskConflict: (name: string) => string;
    resetZoom: string;
    zoomIn: string;
    zoomOut: string;
    fitContent: string;
    close: string;
    shortcutsHelp: string;
    /** 设置… (the whole settings window). */
    openSettings: string;
    /** AI 设置… (功能与模型). */
    openAiSettings: string;
    /** Button of an error that a settings page can fix. */
    goToSettings: string;
  };
  view: {
    showDotGrid: string;
    showBlocks: string;
    useAiGroups: string;
    palmRejection: string;
    palmRejectionHint: string;
  };
  blockKinds: {
    text: string;
    formula: string;
    drawing: string;
    diagram: string;
    image: string;
    figure: string;
    aiGroupedBadge: string;
    pageLabel: (index: number) => string;
  };
  status: {
    /** Accessible name of the bottom bar. */
    barLabel: string;
    engineLoading: string;
    engineError: string;
    /** Shown only while the TypeScript engine replaces the WASM core; opens 关于与诊断. */
    engineFallbackChip: string;
    engineFallbackHint: string;
    savedLocal: string;
    savedDraft: string;
    savedDraftHint: string;
    /** The draft of an unbound board when IndexedDB is unavailable. */
    memoryDraft: string;
    memoryDraftHint: string;
    savingLocal: string;
    unsavedChanges: string;
    strokesCount: (count: number) => string;
    imagesCount: (count: number) => string;
    blocksCount: (count: number) => string;
    selectedCount: (count: number) => string;
    zoomPercent: (percent: number) => string;
    insertSpaceHint: string;
    emptyCanvasTitle: string;
    emptyCanvasHint: string;
    /** Under the empty canvas hint, on devices with a mouse and keyboard. */
    emptyCanvasShortcuts: string;
  };
  toasts: {
    openedFile: (name: string) => string;
    savedFile: (name: string) => string;
    exportedPng: string;
    exportedPdf: string;
    insertedImages: (count: number) => string;
    invalidFile: string;
    invalidImage: string;
    /** Nothing on the board at all. */
    emptyExport: string;
    /** Only pinned notes, which 「包含画布便签」 (off) leaves out of exports. */
    notesExcludedExport: string;
    /** There was something to draw, but the browser refused the canvas or its PNG. */
    pngExportFailed: string;
    pdfExportFailed: string;
    autoCheckPreservedHint: string;
    formulaCopied: (preview: string) => string;
    formulaEmptyBox: string;
    documentConverted: string;
    markdownCopied: string;
    markdownDownloaded: (name: string) => string;
    markdownSavedSibling: (name: string) => string;
    labelsApplied: (count: number) => string;
    groupsApplied: (count: number) => string;
    aiNotConfigured: string;
    aiRequestFailed: (message: string) => string;
    bridgeConnected: string;
    bridgeStarted: (url: string) => string;
    bridgeStopped: string;
    tokenCopied: string;
    copyFailed: string;
    /** Relaunch: the bound file is missing or unreadable; its cached copy was restored unbound. */
    boundFileUnavailable: (name: string) => string;
    /** Relaunch: the user kept the local draft of a file that changed on disk. */
    draftKeptUnbound: (name: string) => string;
    /** Reading / writing / deleting in the system keychain failed. */
    secretReadFailed: string;
    secretWriteFailed: string;
    secretDeleteFailed: string;
    palmRejectionOn: string;
    palmRejectionOff: string;
    /** A pen wrote on a touch screen: 防误触 turned on by itself (with 「撤销」). */
    palmRejectionAuto: string;
    pageReset: string;
    providersRemoved: string;
    diagnosticsCopied: string;
  };
  // MARK: - Stage 2 Copy Sections
  ai: {
    menuTitle: string;
    formulaWorking: string;
    convertDocument: string;
    documentWorking: (current: number, total: number) => string;
    labelBlocks: string;
    segmentBlocks: string;
    segmentationWorking: string;
    cancelJob: string;
    documentDialog: {
      title: string;
      copyMarkdown: string;
      downloadMarkdown: string;
      close: string;
      reusedFixedPagesNote: (count: number) => string;
    };
  };
  autoCheck: {
    buttonTitle: string;
    tooltipOff: string;
    tooltipOn: string;
    tooltipBusy: string;
    tooltipError: string;
    turnOn: string;
    turnOff: string;
    /** 检查设置… (the 自动检查 card). */
    openSettings: string;
    autoRecheckToggle: string;
    autoRecheckHint: string;
    pictureContextToggle: string;
    pictureContextHint: string;
    sectionChecking: string;
    sectionQueued: (count: number) => string;
    sectionWriting: string;
    sectionModified: (count: number) => string;
    sectionUnchecked: (count: number) => string;
    checkLatest: string;
    recheckModified: (count: number) => string;
    checkUnchecked: (count: number) => string;
    recheckAll: string;
    fullCheckQueued: string;
    fullCheckRemaining: (count: number) => string;
    fixingPageNote: string;
    recheckingPageNote: string;
    recheckingLaterNote: string;
    emptyMenuHint: string;
    sectionError: string;
    retry: string;
    dismissBanner: string;
    bannerErrorPrefix: string;
    canvasDetailsButton: string;
    blockTitle: (order: number, kindLabel: string) => string;
    detailsPopover: {
      title: (tag: string) => string;
      severityError: string;
      severityWarning: string;
      relatedPrefix: string;
      readingHeading: string;
      noIssues: string;
      dismissButton: string;
      closeButton: string;
    };
  };
  settings: {
    title: string;
    close: string;
    /** Accessible name of the sidebar. */
    navLabel: string;
    autoSavedHint: string;
    resetPage: string;
    groups: Record<SettingsGroup, string>;
    sections: Record<SettingsSection, string>;
    input: {
      touchHeading: string;
      pressureLabel: string;
      pressureFeels: Record<PressureFeel, string>;
      pressureHints: Record<PressureFeel, string>;
      eraserTip: string;
      eraserTipHint: string;
      barrelLabel: string;
      barrelHint: string;
      barrelActions: Record<PenBarrelAction, string>;
      tryHeading: string;
      tryPrompt: string;
      tryNote: string;
      tryClear: string;
      tryIdle: string;
      pointerTypes: { pen: string; touch: string; mouse: string };
      /** Shown instead of 手写笔 when that part of the pen is used. */
      penParts: { eraser: string; barrel: string };
      pressureValue: (pressure: number) => string;
      /** 压感响应 changed the value. */
      pressureBent: (pressure: number, ink: number) => string;
      toolsHeading: string;
      toolsHint: string;
    };
    canvas: {
      gridHeading: string;
      showGrid: string;
      showGridHint: string;
      gridStyleLabel: string;
      gridStyles: Record<GridStyle, string>;
      gridSpacingLabel: string;
      gridSpacings: Record<GridSpacing, string>;
      previewLabel: string;
      blocksHeading: string;
      showBlocks: string;
      showBlocksHint: string;
      segmentationLink: string;
    };
    document: {
      autosaveHeading: string;
      autosaveFile: string;
      autosaveDraft: string;
      autosaveMemoryOnly: string;
      /** Browsers forget which file a board belongs to when the page reloads. */
      autosaveReload: string;
      /** Browsers and mobile apps that can only save copies. */
      autosaveDownloadOnly: string;
      pngHeading: string;
      pngScaleLabel: string;
      pngScale: (scale: number) => string;
      pngPaddingLabel: string;
      pngPaddings: Record<PngPadding, string>;
      pngBackgroundLabel: string;
      pngBackgrounds: Record<PngBackground, string>;
      pdfHeading: string;
      pdfPaperLabel: string;
      pdfPapers: Record<PdfPaper, string>;
      pdfOrientationLabel: string;
      portrait: string;
      landscape: string;
      pdfMarginLabel: string;
      pdfMargins: Record<PdfMargin, string>;
      contentHeading: string;
      includeNotes: string;
      includeNotesHint: string;
      conversionHeading: string;
      siblingMarkdown: string;
      siblingMarkdownHint: string;
    };
    shortcuts: {
      groups: Record<ShortcutGroup, string>;
      items: Record<ShortcutId, string>;
      keys: Record<NamedKey, string>;
      /** Between two alternatives of one shortcut. */
      or: string;
    };
    storage: {
      overviewHeading: string;
      typeLabel: string;
      typeIndexedDb: string;
      typeMemory: string;
      memoryWarning: string;
      unreadable: string;
      usageLabel: string;
      usageHint: string;
      usage: (used: string, quota: string | null) => string;
      unknown: string;
      measuring: string;
      draftsLabel: string;
      drafts: (total: number, unsaved: number) => string;
      draftsHint: string;
      persistLabel: string;
      persistHint: string;
      persistGranted: string;
      persistDenied: string;
      persistUnsupported: string;
      persistRequest: string;
      cleanupHeading: string;
      pdfCacheLabel: string;
      pdfCacheHint: string;
      clearPdfCache: string;
      pdfCacheCleared: (pictures: number) => string;
      copiesLabel: string;
      copiesHint: string;
      cleanCopies: string;
      confirmCleanCopies: (count: number, size: string) => string;
      copiesCleaned: (count: number, size: string) => string;
      copiesNone: string;
      copiesOtherTab: string;
      copiesTabsUnknown: string;
      copiesDraftUnreadable: string;
      cleanupFailed: (message: string) => string;
      authorizedHeading: string;
      authorizedHint: string;
      authorizedEmpty: string;
      revoke: string;
      revokeLabel: (path: string) => string;
      revoked: string;
      /** The change could not be saved. */
      revokedForNow: string;
    };
    about: {
      engineHeading: string;
      engineReady: string;
      engineFallback: string;
      engineFallbackDescription: string;
      fallbackReasonLabel: string;
      environmentHeading: string;
      labels: {
        version: string;
        runtime: string;
        engine: string;
        pressure: string;
        nativePressure: string;
        lowLatency: string;
        storage: string;
        acp: string;
        bridge: string;
        keychain: string;
        userAgent: string;
      };
      version: (version: string, commit: string | null) => string;
      runtimes: { tauriDesktop: string; tauriMobile: string; pwa: string; browser: string };
      systems: Record<'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'web', string>;
      /** Where the last ink pressure came from. */
      pressureSources: { tablet: string; trackpad: string; pointer: string; webkitForce: string; fallback: string };
      pressureNone: string;
      nativePressure: { active: string; idle: string };
      supported: string;
      unsupported: string;
      unknown: string;
      available: string;
      unavailable: string;
      storageIndexedDb: string;
      storageMemory: string;
      acpNative: string;
      acpBridge: string;
      bridgeRunning: string;
      bridgeStopped: string;
      bridgeConnected: string;
      bridgeEnabled: string;
      bridgeOff: string;
      copyDiagnostics: string;
      copyHint: string;
      /** Stands in for anything removed from the diagnostics text. */
      redacted: string;
    };
    modules: {
      ask: { title: string; description: string };
      formula: { title: string; description: string };
      document: { title: string; description: string };
      segmentation: { title: string; description: string };
      check: { title: string; description: string };
      providerLabel: string;
      modelLabel: string;
      modelPlaceholder: string;
      customModelOption: string;
      thoughtLevelLabel: string;
      thoughtLevelDefault: string;
      refreshModels: string;
      refreshingModels: string;
      confirmResetPage: string;
      customPromptToggle: string;
      promptDefaultBadge: string;
      promptCustomBadge: string;
      resetPrompt: string;
      maxImagePixelsLabel: string;
      maxImagePixelsHint: string;
      maxImagePixelsDecrease: string;
      maxImagePixelsIncrease: string;
      segmentationModeLabel: string;
      segmentationModes: {
        geometric: string;
        aiAssisted: string;
        modelDisabled: string;
      };
    };
    providers: {
      listHeading: string;
      addProvider: string;
      removeProvider: string;
      confirmRemoveProvider: (name: string) => string;
      removeAll: string;
      removeAllHint: string;
      confirmRemoveAll: string;
      cannotRemoveLast: string;
      usedByHeading: string;
      notUsed: string;
      nameLabel: string;
      namePlaceholder: string;
      baseUrlLabel: string;
      baseUrlPlaceholder: string;
      apiKeyLabel: string;
      apiKeyPlaceholder: string;
      showApiKey: string;
      hideApiKey: string;
      corsProxyLabel: string;
      corsProxyPlaceholder: string;
      corsProxyHint: string;
      testAndFetchModels: string;
      statusReady: (count: number) => string;
      statusUnchecked: string;
      statusNeedsUrl: string;
      statusError: (message: string) => string;
      privacyNote: string;
      desktopKeychainNote: string;
      acpDesktopOnlyNote: string;
      addOpenAiProvider: string;
      addAcpProvider: string;
      kindBadgeApi: string;
      kindBadgeAcp: string;
      acpCommandLabel: string;
      acpCommandPlaceholder: string;
      acpArgumentsLabel: string;
      acpArgumentsPlaceholder: string;
      acpNpxHint: string;
      acpUnavailableWebHint: string;
      acpBridgeConnectedHint: string;
      acpPresetHints: {
        antigravity: string;
        claudeCode: string;
        codex: string;
      };
    };
    bridge: {
      sectionTitle: string;
      desktopDescription: string;
      remoteDescription: string;
      startServer: string;
      stopServer: string;
      statusRunning: string;
      statusStopped: string;
      portLabel: string;
      lanToggleLabel: string;
      lanToggleHint: string;
      /** Shown while LAN access is on: the connection is plain HTTP. */
      lanSecurityWarning: string;
      allowPrivateOpenaiLabel: string;
      allowPrivateOpenaiHint: string;
      localUrlLabel: string;
      lanUrlLabel: string;
      tokenLabel: string;
      copyToken: string;
      copyUrl: string;
      remoteEnabledLabel: string;
      remoteUrlLabel: string;
      remoteUrlPlaceholder: string;
      remoteTokenLabel: string;
      remoteTokenPlaceholder: string;
      routeOpenAiViaBridge: string;
      routeOpenAiViaBridgeHint: string;
      testConnection: string;
      testingConnection: string;
      connectedBadge: string;
      disconnectedBadge: string;
      connectionFailed: (message: string) => string;
    };
  };
  // MARK: - Local Ask & Pinned Notes Copy Sections
  ask: {
    capsule: {
      ask: string;
      toLatex: string;
      delete: string;
      askTitle: (shortcut: string) => string;
      latexTitle: (shortcut: string) => string;
    };
    composer: {
      title: string;
      placeholder: string;
      quickChips: readonly ['解释这一步', '检查推导', '继续往下推', '只给提示'];
      send: string;
      cancel: string;
      fromAutoCheckHint: (tag: string) => string;
    };
    badge: {
      pending: string;
      answer: string;
      retry: string;
      stale: string;
      interrupted: string;
    };
    popover: {
      title: string;
      questionPrefix: string;
      defaultQuestionLabel: string;
      staleNotice: string;
      interruptedNotice: string;
      followUpPlaceholder: string;
      followUpSend: string;
      followUpThinking: string;
      pinButton: string;
      reaskButton: string;
      copyButton: string;
      dismissButton: string;
      cancelButton: string;
      closeButton: string;
      modelPrefix: string;
      citationsPrefix: string;
    };
    pinnedNote: {
      defaultTitle: string;
      questionPrefix: string;
      followUpPrefix: string;
      collapse: string;
      expand: string;
      copy: string;
      remove: string;
      locateAsk: string;
      /** A note's formulas were drawn as plain text; worded for the format of the export. */
      fallbackRasterNotice: { png: string; pdf: string };
    };
    history: {
      menuItem: string;
      title: string;
      empty: string;
      jump: string;
      restore: string;
      dismissedTag: string;
      pinnedTag: string;
      pendingTag: string;
      errorTag: string;
      interruptedTag: string;
      staleTag: string;
      delete: string;
    };
    latexPreview: {
      title: string;
      copyRaw: string;
      copyInline: string;
      copyDisplay: string;
      copied: string;
      loading: string;
      close: string;
    };
    autoCheckAskButton: string;
    toasts: {
      noSelectionAsk: string;
      noSelectionLatex: string;
      copiedAnswer: string;
      dismissed: string;
      noteDeleted: string;
      undo: string;
      pinned: string;
      askFailed: (msg: string) => string;
      cancelled: string;
    };
  };
  // MARK: - Reference Context & Reader Panel Copy Sections
  reference: {
    newMenu: {
      newBlank: string;
      newInFolder: string;
      newFromReference: string;
    };
    newDialog: {
      title: string;
      pickFiles: string;
      pickFolder: string;
      hint: string;
    };
    chip: {
      addLabel: string;
      missingTitle: (name: string) => string;
      activeTitle: (name: string, page?: number) => string;
      countBadge: (count: number) => string;
    };
    popover: {
      title: string;
      addFiles: string;
      addFolder: string;
      refreshFolder: string;
      openPanel: string;
      closePanel: string;
      relocate: string;
      allowAccess: string;
      reveal: string;
      remove: string;
      clearAll: string;
      dropHint: string;
      empty: string;
      toolsHeading: string;
      toolsHint: string;
      toolsAskLabel: string;
      toolsCheckLabel: string;
      toolsDocumentHint: string;
      missingStatus: string;
    };
    panel: {
      title: string;
      prevPage: string;
      nextPage: string;
      pageLabel: (cur: number, total: number) => string;
      zoomIn: string;
      zoomOut: string;
      fitWidth: string;
      clipMode: string;
      clipModeExit: string;
      clipHint: string;
      switchSide: string;
      collapse: string;
      loading: string;
      unsupported: string;
      insertedClip: string;
      activeAnchorHint: string;
      outlineHeading: string;
      searchPlaceholder: string;
      noOutline: string;
      truncatedNotice: (limit: number) => string;
    };
    toasts: {
      attached: (name: string) => string;
      removed: (name: string) => string;
      missing: (name: string) => string;
      createdFromRef: (name: string) => string;
      folderTruncated: (limit: number) => string;
      refreshed: string;
      folderUnavailable: (names: string) => string;
      readFailed: (name: string, msg: string) => string;
    };
    autoCheckBanner: (names: string) => string;
  };
}
