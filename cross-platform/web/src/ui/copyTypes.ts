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
    shortcutsHelp: string;
    openSettings: string;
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
    engineReady: string;
    engineFallback: string;
    engineLoading: string;
    engineError: string;
    savedLocal: string;
    savedDraft: string;
    savedDraftHint: string;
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
  };
  toasts: {
    openedFile: (name: string) => string;
    savedFile: (name: string) => string;
    exportedPng: string;
    exportedPdf: string;
    insertedImages: (count: number) => string;
    invalidFile: string;
    invalidImage: string;
    emptyExport: string;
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
    /** Reading / writing the system keychain failed. */
    secretReadFailed: string;
    secretWriteFailed: string;
    palmRejectionOn: string;
    palmRejectionOff: string;
  };
  shortcutsDialog: {
    title: string;
    close: string;
    groups: {
      tools: string;
      navigation: string;
      editing: string;
      files: string;
      ai: string;
    };
    items: Array<{
      group: 'tools' | 'navigation' | 'editing' | 'files' | 'ai';
      keys: string;
      description: string;
    }>;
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
    autoSavedHint: string;
    resetDefaults: string;
    confirmResetDefaults: string;
    tabs: {
      modules: string;
      providers: string;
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
      fallbackRasterNotice: string;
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
