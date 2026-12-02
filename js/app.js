;(function () {
  const root = document.getElementById('root')

  let mainContent = null // null | {type:'editor', noteId} | {type:'settings'}
  let currentDestroy = null // cleanup for whatever is in #main-pane
  let sidebarDestroy = null
  let notesListController = null
  let notesChangeBound = false
  let inDetailHistory = false // is there a browser-history entry for the open note/screen?
  let pendingEditorRestore = null // noteId whose scroll/cursor should be restored on next render

  // If the browser handed us a leftover "detail" history entry, start clean.
  if (history.state && history.state.notesView) history.replaceState(null, '')
  const VIEW_RESTORE_MAX_AGE_MS = 2 * 60 * 60 * 1000 // reopen last screen if left < 2h ago

  function shell() {
    return `
      <div class="app-shell" id="app-shell">
        <div class="sidebar" id="sidebar"></div>
        <div class="main-pane" id="main-pane"></div>
      </div>
    `
  }

  function updateShellState() {
    const shellEl = document.getElementById('app-shell')
    if (!shellEl) return
    shellEl.classList.toggle('detail-open', mainContent !== null)
    // remember where the user is, so a cold restart can put them back
    if (Auth.user) Store.set('notes_view_' + Auth.user.id, { view: mainContent, savedAt: Date.now() })
    if (!mainContent || mainContent.type !== 'editor' || mainContent.noteId !== pendingEditorRestore) {
      pendingEditorRestore = null
    }
    syncHistory()
  }

  // Phone/browser Back should step back inside the app (note -> list) instead
  // of closing it. Opening a note/screen adds one history entry; going back
  // to the list removes it.
  function syncHistory() {
    if (mainContent !== null && !inDetailHistory) {
      history.pushState({ notesView: 'detail' }, '')
      inDetailHistory = true
    } else if (mainContent === null && inDetailHistory) {
      inDetailHistory = false
      history.back()
    }
  }

  window.addEventListener('popstate', () => {
    if (!inDetailHistory) return // we caused this ourselves (in-app Back button)
    inDetailHistory = false
    if (renderedFor !== 'signedin' || mainContent === null) return
    Notes.flushNow()
    mainContent = null
    updateShellState()
    renderMain()
    renderSidebar()
  })

  function restoreView(userId) {
    const saved = Store.get('notes_view_' + userId)
    if (!saved || !saved.view || Date.now() - saved.savedAt > VIEW_RESTORE_MAX_AGE_MS) return
    const v = saved.view
    if (v.type === 'editor' && v.noteId && Notes.get(v.noteId)) {
      mainContent = v
      pendingEditorRestore = v.noteId
    }
    else if (v.type === 'settings' || v.type === 'trash') mainContent = v
  }

  function renderSidebar() {
    if (sidebarDestroy) sidebarDestroy()
    const sidebarEl = document.getElementById('sidebar')
    sidebarEl.innerHTML = `<div class="sidebar-inner"><div id="list-slot" class="list-slot"></div><div id="nav-slot"></div></div>`

    notesListController = renderNotesListView(sidebarEl.querySelector('#list-slot'), {
      onOpenNote: (id) => {
        mainContent = { type: 'editor', noteId: id }
        updateShellState()
        renderMain()
      },
      onCreateNote: async () => {
        const note = await Notes.createNote(Auth.user.id)
        if (note) {
          mainContent = { type: 'editor', noteId: note.id }
          updateShellState()
          renderMain()
        }
      },
    })

    renderBottomNav(sidebarEl.querySelector('#nav-slot'))
  }

  function renderBottomNav(navEl) {
    const activeTab = mainContent && (mainContent.type === 'settings' || mainContent.type === 'trash')
      ? mainContent.type
      : 'notes'
    navEl.innerHTML = `
      <nav class="bottom-nav">
        <button class="nav-btn ${activeTab === 'notes' ? 'active' : ''}" id="nav-notes">
          ${Icon.file}<span>Notes</span>
        </button>
        <button class="nav-btn ${activeTab === 'trash' ? 'active' : ''}" id="nav-trash">
          ${Icon.trash}<span>Trash</span>
        </button>
        <button class="nav-btn ${activeTab === 'settings' ? 'active' : ''}" id="nav-settings">
          ${Icon.settings}<span>Settings</span>
        </button>
      </nav>
    `
    navEl.querySelector('#nav-notes').onclick = () => {
      mainContent = null
      updateShellState()
      renderMain()
      renderSidebar()
    }
    navEl.querySelector('#nav-trash').onclick = () => {
      mainContent = { type: 'trash' }
      updateShellState()
      renderMain()
      renderSidebar()
    }
    navEl.querySelector('#nav-settings').onclick = () => {
      mainContent = { type: 'settings' }
      updateShellState()
      renderMain()
      renderSidebar()
    }
  }

  function renderMain() {
    if (currentDestroy) {
      currentDestroy()
      currentDestroy = null
    }
    const mainEl = document.getElementById('main-pane')

    if (!mainContent) {
      mainEl.innerHTML = `<div class="placeholder-pane">${Icon.file}<div>Select a note, or create a new one.</div></div>`
      return
    }

    if (mainContent.type === 'editor') {
      const note = Notes.get(mainContent.noteId)
      if (!note) {
        mainContent = null
        mainEl.innerHTML = `<div class="placeholder-pane">${Icon.file}<div>Select a note, or create a new one.</div></div>`
        return
      }
      const result = renderNoteEditorView(mainEl, {
        note,
        onBack: () => {
          mainContent = null
          updateShellState()
          renderMain()
          renderSidebar()
        },
        onDelete: async (id) => {
          await Notes.deleteNote(id)
          mainContent = null
          updateShellState()
          renderMain()
          renderSidebar()
        },
        onTogglePin: (id, pinned) => Notes.togglePin(id, pinned),
        restoreState: pendingEditorRestore === note.id,
      })
      currentDestroy = result.destroy
      return
    }

    if (mainContent.type === 'settings') {
      const result = renderSettingsView(mainEl, {
        user: Auth.user,
        onBack: () => {
          mainContent = null
          updateShellState()
          renderMain()
          renderSidebar()
        },
        onSignOut: async () => {
          await Auth.signOut()
        },
      })
      currentDestroy = result.destroy
      return
    }

    if (mainContent.type === 'trash') {
      const result = renderTrashView(mainEl, {
        userId: Auth.user.id,
        onBack: () => {
          mainContent = null
          updateShellState()
          renderMain()
          renderSidebar()
        },
        renderNav: renderBottomNav,
      })
      currentDestroy = result.destroy
    }
  }

  async function renderSignedIn() {
    const userId = Auth.user.id
    root.innerHTML = shell()
    notesListController = null
    mainContent = null

    // 1) Show cached notes (and the last open screen) instantly, no network wait.
    const hydrated = Notes.hydrate(userId)
    restoreView(userId)
    if (hydrated) {
      updateShellState() // first, so the panel is visible/laid out when the editor builds
      renderSidebar()
      renderMain()
    }

    if (!notesChangeBound) {
      notesChangeBound = true
      Notes.onChange(() => {
        // keep the list section fresh (titles/snippets/order can change while
        // editing elsewhere) without tearing down the whole sidebar on every
        // keystroke.
        if (notesListController) notesListController.refresh()
      })
    }

    // 2) Refresh from the server in the background.
    const openBefore = mainContent && mainContent.type === 'editor' ? Notes.get(mainContent.noteId) : null
    const beforeTitle = openBefore ? openBefore.title : null
    const beforeBody = openBefore ? openBefore.body : null
    await Notes.load(userId)
    lastRefreshAt = Date.now()

    if (!hydrated) {
      restoreView(userId)
      updateShellState()
      renderSidebar()
      renderMain()
    } else if (mainContent && mainContent.type === 'editor') {
      const after = Notes.get(mainContent.noteId)
      if (!after) {
        // note was deleted on another device
        mainContent = null
        updateShellState()
        renderMain()
        renderSidebar()
      } else if (
        openBefore &&
        !Notes.hasLocalEdits(after.id) &&
        (after.title !== beforeTitle || after.body !== beforeBody)
      ) {
        // changed elsewhere and the user hasn't typed yet: show the newer text
        renderMain()
      }
    }

    Notes.purgeExpired(userId)
    Notes.recoverDrafts(userId)
  }

  function renderSignedOut() {
    root.innerHTML = `<div class="app-shell single"><div id="auth-slot" class="view-col"></div></div>`
    renderAuthView(document.getElementById('auth-slot'))
  }

  function renderLoading() {
    root.innerHTML = `<div class="app-shell single"></div>`
  }

  let renderedFor = 'loading'
  let renderedUserId = null
  let lastRefreshAt = 0
  Auth.onChange((session) => {
    if (session === undefined) {
      if (renderedFor !== 'loading') {
        renderedFor = 'loading'
        renderLoading()
      }
      return
    }
    if (session === null) {
      renderedFor = 'signedout'
      renderedUserId = null
      renderSignedOut()
      return
    }
    // supabase-js re-announces the session on token refresh and whenever the
    // app regains focus. Same user already on screen? Don't rebuild anything.
    if (renderedFor === 'signedin' && renderedUserId === session.user.id) return
    renderedFor = 'signedin'
    renderedUserId = session.user.id
    renderSignedIn()
  })

  // --- App lifecycle: save on the way out, refresh quietly on the way back ---
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      Notes.flushNow()
      Notes.persistLocal()
    } else if (Auth.user && renderedFor === 'signedin') {
      Notes.flushNow()
      Notes.recoverDrafts(Auth.user.id)
      if (Date.now() - lastRefreshAt > 30000) {
        lastRefreshAt = Date.now()
        Notes.load(Auth.user.id) // list updates in place; open editor is left alone
      }
    }
  })
  window.addEventListener('pagehide', () => {
    Notes.flushNow()
    Notes.persistLocal()
  })
  window.addEventListener('online', () => {
    if (Auth.user && renderedFor === 'signedin') {
      Notes.flushNow()
      Notes.recoverDrafts(Auth.user.id)
    }
  })

  renderLoading()
  Auth.init()
})()
