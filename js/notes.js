const AUTOSAVE_DELAY_MS = 700
const TRASH_RETENTION_DAYS = 60

const Notes = {
  items: [],
  trashItems: [],
  loading: true,
  trashLoading: true,
  syncStatus: 'idle', // idle | saving | saved | error
  lastSyncedAt: null,
  listeners: [],

  _timers: new Map(),
  _pending: new Map(),
  _inFlight: 0,

  userId: null,
  _base: new Map(), // noteId -> server updated_at (ms) this device last saw
  _draftStamp: new Map(), // noteId -> stamp of latest locally-saved draft
  _inflightIds: new Set(),
  _retries: new Map(),
  _cacheTimer: null,
  _recovering: false,

  // ---- local persistence (cache + unsaved-edit drafts) -------------------
  _cacheKey() { return 'notes_cache_' + this.userId },
  _draftKey() { return 'notes_drafts_' + this.userId },
  _drafts() { return (this.userId && Store.get(this._draftKey())) || {} },

  _saveCacheNow() {
    clearTimeout(this._cacheTimer)
    this._cacheTimer = null
    if (!this.userId || this.loading) return
    Store.set(this._cacheKey(), {
      items: this.items,
      base: Object.fromEntries(this._base),
      savedAt: Date.now(),
    })
  },
  _saveCacheSoon() {
    if (!this.userId || this._cacheTimer) return
    this._cacheTimer = setTimeout(() => this._saveCacheNow(), 400)
  },
  persistLocal() { this._saveCacheNow() },

  _writeDraft(noteId, fields) {
    if (!this.userId) return
    const drafts = this._drafts()
    const prev = drafts[noteId]
    const savedAt = Date.now()
    drafts[noteId] = {
      fields: { ...(prev ? prev.fields : {}), ...fields },
      // the server version these edits are based on (used to detect conflicts)
      base: prev ? prev.base : this._base.has(noteId) ? this._base.get(noteId) : null,
      savedAt,
    }
    Store.set(this._draftKey(), drafts)
    this._draftStamp.set(noteId, savedAt)
  },
  _clearDraft(noteId) {
    if (!this.userId) return
    const drafts = this._drafts()
    if (drafts[noteId]) {
      delete drafts[noteId]
      if (Object.keys(drafts).length) Store.set(this._draftKey(), drafts)
      else Store.remove(this._draftKey())
    }
    this._draftStamp.delete(noteId)
  },
  _rebaseDraft(noteId, base) {
    const drafts = this._drafts()
    if (drafts[noteId]) {
      drafts[noteId].base = base
      Store.set(this._draftKey(), drafts)
    }
  },
  hasLocalEdits(noteId) {
    return (
      this._pending.has(noteId) ||
      this._timers.has(noteId) ||
      this._inflightIds.has(noteId) ||
      !!this._drafts()[noteId]
    )
  },

  // Show cached notes instantly (before any network). Returns true if there
  // was a cache. Unsynced edits from last session are layered on top.
  hydrate(userId) {
    this.userId = userId
    const cached = Store.get(this._cacheKey())
    if (!cached || !Array.isArray(cached.items)) return false
    this._base = new Map(Object.entries(cached.base || {}))
    const drafts = this._drafts()
    this.items = cached.items.map((n) => (drafts[n.id] ? { ...n, ...drafts[n.id].fields } : n))
    this.loading = false
    return true
  },

  // Called on explicit sign-out: wipe the readable cache from this device.
  // (Unsynced drafts are kept so they can still be recovered on next sign-in.)
  clearLocal() {
    clearTimeout(this._cacheTimer)
    this._cacheTimer = null
    if (this.userId) Store.remove(this._cacheKey())
    this.items = []
    this.trashItems = []
    this._base = new Map()
    this.userId = null
  },

  // Server data wins, except for notes with edits this device hasn't synced yet.
  _mergeServer(serverItems) {
    const drafts = this._drafts()
    return serverItems.map((n) => {
      this._base.set(n.id, new Date(n.updated_at).getTime())
      const local = this._pending.get(n.id) || (drafts[n.id] && drafts[n.id].fields)
      return local ? { ...n, ...local } : n
    })
  },

  onChange(fn) {
    this.listeners.push(fn)
    return () => {
      this.listeners = this.listeners.filter((f) => f !== fn)
    }
  },

  _notify() {
    this.listeners.forEach((fn) => fn())
    this._saveCacheSoon()
  },

  async load(userId) {
    this.userId = userId
    if (this.items.length === 0) {
      this.loading = true
      this._notify()
    }
    try {
      const { data, error } = await db
        .from('notes')
        .select('*')
        .eq('is_deleted', false)
        .order('pinned', { ascending: false })
        .order('updated_at', { ascending: false })

      // On any failure (offline, etc.) we simply keep what we already have.
      if (!error && data) this.items = this._mergeServer(data)
    } catch (e) {
      console.warn('Could not refresh notes (offline?):', e)
    }
    this.loading = false
    this._notify()
  },

  async loadTrash(userId) {
    this.trashLoading = true
    this._notify()
    const { data, error } = await db
      .from('notes')
      .select('*')
      .eq('is_deleted', true)
      .order('deleted_at', { ascending: false })

    if (!error) this.trashItems = data || []
    this.trashLoading = false
    this._notify()
  },

  // Permanently removes anything that's been in the trash longer than the
  // retention window. Runs quietly whenever the app loads or Trash is opened.
  async purgeExpired(userId) {
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - TRASH_RETENTION_DAYS)
    await db
      .from('notes')
      .delete()
      .eq('user_id', userId)
      .eq('is_deleted', true)
      .lt('deleted_at', cutoff.toISOString())
  },

  async _writeToServer(noteId) {
    const fields = this._pending.get(noteId)
    if (!fields) return
    this._pending.delete(noteId)

    const stamp = this._draftStamp.get(noteId)
    this._inFlight += 1
    this._inflightIds.add(noteId)
    this.syncStatus = 'saving'
    this._notify()

    let error = null
    let saved = null
    try {
      const res = await db.from('notes').update(fields).eq('id', noteId).select('updated_at').maybeSingle()
      error = res.error
      saved = res.data
    } catch (e) {
      error = e
    }
    this._inFlight -= 1
    this._inflightIds.delete(noteId)

    if (error) {
      // Nothing is lost: re-queue the edit (newer edits win) and retry shortly.
      // A copy also stays in the local draft until the server confirms it.
      this._pending.set(noteId, { ...fields, ...(this._pending.get(noteId) || {}) })
      this.syncStatus = 'error'
      this._notify()
      const tries = (this._retries.get(noteId) || 0) + 1
      this._retries.set(noteId, tries)
      if (tries <= 5 && !this._timers.has(noteId)) {
        const t = setTimeout(() => {
          this._timers.delete(noteId)
          this._writeToServer(noteId)
        }, 8000)
        this._timers.set(noteId, t)
      }
      return
    }

    this._retries.delete(noteId)
    const newBase = saved && saved.updated_at ? new Date(saved.updated_at).getTime() : null
    if (newBase) this._base.set(noteId, newBase)
    if (this._draftStamp.get(noteId) === stamp) {
      this._clearDraft(noteId) // server confirmed, nothing newer typed meanwhile
    } else if (newBase) {
      this._rebaseDraft(noteId, newBase) // newer edits exist; they build on this save
    }
    if (this._inFlight === 0 && this._pending.size === 0) {
      this.syncStatus = 'saved'
      this.lastSyncedAt = new Date()
      this._notify()
    }
  },

  _scheduleSave(noteId, fields) {
    this._writeDraft(noteId, fields) // survives the app being killed mid-typing
    const existing = this._pending.get(noteId) || {}
    this._pending.set(noteId, { ...existing, ...fields })

    const existingTimer = this._timers.get(noteId)
    if (existingTimer) clearTimeout(existingTimer)

    const timer = setTimeout(() => {
      this._timers.delete(noteId)
      this._writeToServer(noteId)
    }, AUTOSAVE_DELAY_MS)
    this._timers.set(noteId, timer)
  },

  // Used by the Settings "Back Up Now" button and when leaving the editor.
  async flushNow() {
    const ids = Array.from(this._timers.keys())
    ids.forEach((id) => {
      clearTimeout(this._timers.get(id))
      this._timers.delete(id)
    })
    const pendingIds = Array.from(this._pending.keys())
    await Promise.all(pendingIds.map((id) => this._writeToServer(id)))
    if (pendingIds.length === 0) {
      this.syncStatus = 'saved'
      this.lastSyncedAt = new Date()
      this._notify()
    }
  },

  async createNote(userId) {
    const now = new Date().toISOString()
    const { data, error } = await db
      .from('notes')
      .insert({ user_id: userId, title: '', body: '', created_at: now, updated_at: now })
      .select()
      .single()

    if (error || !data) return null
    this._base.set(data.id, new Date(data.updated_at).getTime())
    this.items = [data, ...this.items]
    this.syncStatus = 'saved'
    this.lastSyncedAt = new Date()
    this._notify()
    return data
  },

  updateNote(noteId, fields) {
    this.items = this.items.map((n) =>
      n.id === noteId ? { ...n, ...fields, updated_at: new Date().toISOString() } : n
    )
    this._notify()
    this._scheduleSave(noteId, fields)
  },

  // Soft delete: moves the note to Trash, where it stays for 60 days.
  async deleteNote(noteId) {
    const timer = this._timers.get(noteId)
    if (timer) clearTimeout(timer)
    this._timers.delete(noteId)
    this._pending.delete(noteId)
    this._clearDraft(noteId)

    const note = this.items.find((n) => n.id === noteId)
    this.items = this.items.filter((n) => n.id !== noteId)

    const deletedAt = new Date().toISOString()
    if (note) this.trashItems = [{ ...note, is_deleted: true, deleted_at: deletedAt }, ...this.trashItems]
    this._notify()

    const { error } = await db
      .from('notes')
      .update({ is_deleted: true, deleted_at: deletedAt })
      .eq('id', noteId)

    if (error) {
      console.error('Failed to move note to trash:', error)
      // Roll back — the delete didn't actually happen, so put it back.
      this.trashItems = this.trashItems.filter((n) => n.id !== noteId)
      if (note) this.items = [note, ...this.items]
      this._notify()
      alert(
        "Couldn't move that note to Trash (" +
          error.message +
          "). If you added the Trash feature after first setting up Supabase, make sure you've re-run the latest supabase/schema.sql in the SQL Editor."
      )
    }
  },

  // Brings a note back out of Trash.
  async restoreNote(noteId) {
    const note = this.trashItems.find((n) => n.id === noteId)
    this.trashItems = this.trashItems.filter((n) => n.id !== noteId)
    if (note) {
      this.items = [{ ...note, is_deleted: false, deleted_at: null }, ...this.items].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return new Date(b.updated_at) - new Date(a.updated_at)
      })
    }
    this._notify()

    const { error } = await db.from('notes').update({ is_deleted: false, deleted_at: null }).eq('id', noteId)

    if (error) {
      console.error('Failed to restore note:', error)
      this.items = this.items.filter((n) => n.id !== noteId)
      if (note) this.trashItems = [note, ...this.trashItems]
      this._notify()
      alert("Couldn't restore that note (" + error.message + ').')
    }
  },

  // Deletes a note for good — no more recovery after this.
  async deleteForever(noteId) {
    const note = this.trashItems.find((n) => n.id === noteId)
    this.trashItems = this.trashItems.filter((n) => n.id !== noteId)
    this._notify()

    const { error } = await db.from('notes').delete().eq('id', noteId)

    if (error) {
      console.error('Failed to permanently delete note:', error)
      if (note) this.trashItems = [note, ...this.trashItems]
      this._notify()
      alert("Couldn't permanently delete that note (" + error.message + ').')
    }
  },

  async emptyTrash(userId) {
    const previousTrash = this.trashItems
    this.trashItems = []
    this._notify()

    if (previousTrash.length) {
      const { error } = await db.from('notes').delete().eq('user_id', userId).eq('is_deleted', true)

      if (error) {
        console.error('Failed to empty trash:', error)
        this.trashItems = previousTrash
        this._notify()
        alert("Couldn't empty Trash (" + error.message + ').')
      }
    }
  },

  async togglePin(noteId, pinned) {
    this.items = this.items
      .map((n) => (n.id === noteId ? { ...n, pinned } : n))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return new Date(b.updated_at) - new Date(a.updated_at)
      })
    this._notify()
    const { data, error } = await db.from('notes').update({ pinned }).eq('id', noteId).select('updated_at').maybeSingle()
    if (error) console.error('Failed to update pin:', error)
    else if (data && data.updated_at) {
      const b = new Date(data.updated_at).getTime()
      this._base.set(noteId, b)
      this._rebaseDraft(noteId, b)
    }
  },

  get(noteId) {
    return this.items.find((n) => n.id === noteId)
  },

  // Re-sends edits that never reached the server (app was killed, offline...).
  // Never overwrites someone else's newer change: if the note changed on the
  // server since this device last saw it (or was deleted), the unsaved text is
  // saved as a separate "(recovered)" note instead. Either way nothing is lost.
  async recoverDrafts(userId) {
    if (this._recovering || !userId) return
    this._recovering = true
    try {
      const drafts = this._drafts()
      for (const id of Object.keys(drafts)) {
        if (this.hasLocalEditsInMemory(id)) continue
        const d = drafts[id]
        const { data: server, error } = await db.from('notes').select('*').eq('id', id).maybeSingle()
        if (error) continue // offline: keep the draft, try again later

        const f = d.fields || {}
        if (server && !server.is_deleted) {
          const same =
            (f.title === undefined || f.title === server.title) &&
            (f.body === undefined || f.body === server.body)
          if (same) {
            this._clearDraft(id)
            continue
          }
          const unchanged = d.base != null && new Date(server.updated_at).getTime() === d.base
          if (unchanged) {
            const { data: saved, error: e2 } = await db
              .from('notes')
              .update(f)
              .eq('id', id)
              .select('updated_at')
              .maybeSingle()
            if (!e2) {
              if (saved) this._base.set(id, new Date(saved.updated_at).getTime())
              this._clearDraft(id)
              this.items = this.items.map((n) => (n.id === id ? { ...n, ...f } : n))
              this._notify()
            }
            continue
          }
        }

        // Conflict, or the note was deleted/trashed elsewhere: keep a copy.
        const baseTitle = f.title !== undefined ? f.title : server ? server.title : ''
        const now = new Date().toISOString()
        const { data: created, error: e3 } = await db
          .from('notes')
          .insert({
            user_id: userId,
            title: (baseTitle || 'Untitled') + ' (recovered)',
            body: f.body !== undefined ? f.body : server ? server.body : '',
            created_at: now,
            updated_at: now,
          })
          .select()
          .single()
        if (!e3 && created) {
          this._base.set(created.id, new Date(created.updated_at).getTime())
          this._clearDraft(id)
          this.items = [created, ...this.items]
          this._notify()
        }
      }
    } catch (e) {
      console.warn('Draft recovery paused:', e)
    }
    this._recovering = false
  },

  hasLocalEditsInMemory(noteId) {
    return this._pending.has(noteId) || this._timers.has(noteId) || this._inflightIds.has(noteId)
  },

  // Bulk-imports notes from an array of {title, body, pinned?, updated_at?}
  // objects (used by the Settings → Import Notes feature). Inserts in small
  // batches and reports progress via onProgress(done, total).
  async importNotes(userId, notesArray, onProgress) {
    const BATCH_SIZE = 25
    let done = 0

    for (let i = 0; i < notesArray.length; i += BATCH_SIZE) {
      const batch = notesArray.slice(i, i + BATCH_SIZE).map((n) => {
        const timestamp = n.updated_at || new Date().toISOString()
        return {
          user_id: userId,
          title: (n.title || '').toString(),
          body: (n.body || '').toString(),
          pinned: !!n.pinned,
          created_at: timestamp,
          updated_at: timestamp,
        }
      })

      const { data, error } = await db.from('notes').insert(batch).select()
      if (error) throw error

      if (data) {
        data.forEach((d) => this._base.set(d.id, new Date(d.updated_at).getTime()))
        this.items = [...data, ...this.items]
      }
      done += batch.length
      if (onProgress) onProgress(done, notesArray.length)
      this._notify()
    }

    this.items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return new Date(b.updated_at) - new Date(a.updated_at)
    })
    this._notify()
  },

  daysRemaining(note) {
    if (!note.deleted_at) return TRASH_RETENTION_DAYS
    const deletedAt = new Date(note.deleted_at)
    const expiresAt = new Date(deletedAt)
    expiresAt.setDate(expiresAt.getDate() + TRASH_RETENTION_DAYS)
    const msLeft = expiresAt - new Date()
    return Math.max(0, Math.ceil(msLeft / (1000 * 60 * 60 * 24)))
  },
}
