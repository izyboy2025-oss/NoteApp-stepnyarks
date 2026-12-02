// Tiny safe wrapper around localStorage. Every call is wrapped so a full or
// blocked storage (private mode, quota) can never break the app.
const Store = {
  get(key) {
    try {
      const v = localStorage.getItem(key)
      return v ? JSON.parse(v) : null
    } catch (e) {
      return null
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value))
      return true
    } catch (e) {
      return false
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key)
    } catch (e) {}
  },
}
